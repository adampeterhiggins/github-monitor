//! The app's side of the socket.
use super::{connect, screenshot, socket_path, sql, Request, Response};
use crate::save_file::ChartFile;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Condvar, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const REQUEST_EVENT: &str = "agent-request";
/// The page opens the database and lists repositories before it can answer.
const READY_TIMEOUT: Duration = Duration::from_secs(30);
/// All-time line ownership over a large organisation is the slowest answer.
const PAGE_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_REQUEST_BYTES: u64 = 1024 * 1024;

/// Requests waiting for the page, and whether it has said it is listening.
#[derive(Default)]
pub struct AgentState {
    ready: Mutex<bool>,
    became_ready: Condvar,
    next_id: AtomicU64,
    waiting: Mutex<HashMap<u64, SyncSender<Result<Value, String>>>>,
    /// Set once this instance owns the socket.
    socket: Mutex<Option<PathBuf>>,
}

/// The page calls this once its request listener is in place.
#[tauri::command]
pub fn agent_ready(state: tauri::State<'_, AgentState>) {
    *state.ready.lock().unwrap() = true;
    state.became_ready.notify_all();
}

#[tauri::command]
pub fn agent_respond(state: tauri::State<'_, AgentState>, id: u64, result: Option<Value>, error: Option<String>) {
    // Absent when the request already timed out.
    if let Some(reply) = state.waiting.lock().unwrap().remove(&id) {
        let _ = reply.send(match error {
            Some(error) => Err(error),
            None => Ok(result.unwrap_or(Value::Null)),
        });
    }
}

#[tauri::command]
pub fn agent_info(state: tauri::State<'_, AgentState>) -> Value {
    let listening = state.socket.lock().unwrap().is_some();
    super::install::describe(listening)
}

#[tauri::command]
pub fn agent_install_command(state: tauri::State<'_, AgentState>) -> Result<Value, String> {
    super::install::install(None)?;
    Ok(agent_info(state))
}

/// Off the main thread: it asks the login shell and the clients themselves.
async fn with_clients(
    work: impl FnOnce(&connect::Env) -> Result<(), String> + Send + 'static,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let env = connect::Env::load()?;
        work(&env)?;
        connect::clients(&env)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The coding agents that can be connected from here, and which are.
#[tauri::command]
pub async fn agent_clients() -> Result<Value, String> {
    with_clients(|_| Ok(())).await
}

#[tauri::command]
pub async fn agent_set_connected(client: String, connected: bool) -> Result<Value, String> {
    let client = connect::Client::from_id(&client)?;
    with_clients(move |env| connect::set(env, client, connected)).await
}

/// Listen for agents. Failing to is logged rather than fatal: the app is fully
/// usable without it.
pub fn start(app: &AppHandle) {
    let listener = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())
        .and_then(|dir| {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let path = socket_path(&dir);
            bind(&path).map(|listener| (listener, path))
        });
    let (listener, path) = match listener {
        Ok(bound) => bound,
        Err(e) => {
            eprintln!("Agent access is off: {e}");
            return;
        }
    };
    *app.state::<AgentState>().socket.lock().unwrap() = Some(path);
    let app = app.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            std::thread::spawn(move || serve(&app, stream));
        }
    });
}

/// Take over a socket nobody answers on, which is what a crash leaves behind, but
/// never one another running copy of the app is serving.
fn bind(path: &Path) -> Result<UnixListener, String> {
    let failed = |e: std::io::Error| format!("could not listen on {}: {e}", path.display());
    let listener = match UnixListener::bind(path) {
        Err(e) if e.kind() == ErrorKind::AddrInUse => {
            if UnixStream::connect(path).is_ok() {
                return Err(format!("another copy of the app is already serving {}", path.display()));
            }
            std::fs::remove_file(path).map_err(failed)?;
            UnixListener::bind(path).map_err(failed)?
        }
        other => other.map_err(failed)?,
    };
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(failed)?;
    Ok(listener)
}

fn serve(app: &AppHandle, stream: UnixStream) {
    let Ok(mut out) = stream.try_clone() else { return };
    let mut reader = BufReader::new(stream);
    loop {
        let mut line = String::new();
        match reader.by_ref().take(MAX_REQUEST_BYTES).read_line(&mut line) {
            Ok(n) if n > 0 => {}
            _ => return,
        }
        let answer = Response::from(match serde_json::from_str::<Request>(&line) {
            Ok(request) => handle(app, request),
            Err(e) => Err(format!("Not a request: {e}")),
        });
        let Ok(mut bytes) = serde_json::to_vec(&answer) else { return };
        bytes.push(b'\n');
        if out.write_all(&bytes).is_err() {
            return;
        }
    }
}

fn handle(app: &AppHandle, Request { method, params }: Request) -> Result<Value, String> {
    match method.as_str() {
        "query" => {
            // The page creates and migrates the database, so wait for it once.
            wait_until_ready(app)?;
            let sql = params.get("sql").and_then(Value::as_str).unwrap_or_default().to_owned();
            let limit = params.get("limit").and_then(Value::as_u64);
            let db = app.path().app_config_dir().map_err(|e| e.to_string())?.join("github-monitor.db");
            tauri::async_runtime::block_on(sql::query(&db, &sql, limit))
        }
        "screenshot" => {
            // The page opens what was asked for and says when it has settled.
            let shown = ask_page(app, "prepare_screenshot", params)?;
            let side = |key: &str| shown[key].as_f64().ok_or("The page did not say how big it is");
            let mut shot = screenshot::capture(app, side("width")?, side("height")?)?;
            shot["showing"] = shown["showing"].clone();
            Ok(shot)
        }
        // Without a chart, the page lists what there is.
        "save_chart" if params.get("chart").is_some_and(|c| !c.is_null()) => {
            let file = ChartFile::from_params(&params)?;
            file.save(ask_page(app, "prepare_chart", params)?)
        }
        "save_chart" => ask_page(app, "prepare_chart", params),
        "backup" => {
            // The page writes the snapshot to a staging file and never learns where it goes.
            let file = PathBuf::from(params.get("file").and_then(Value::as_str).unwrap_or_default());
            let file = crate::backup::check_destination(&file)?;
            ask_page(app, "prepare_backup", json!({}))?;
            crate::backup::save_staged_to(app, &file)?;
            Ok(json!({ "file": file, "bytes": std::fs::metadata(&file).map_err(|e| e.to_string())?.len() }))
        }
        "restore" => {
            // Copied to a staging file, which the page checks, describes and, once confirmed, puts in place.
            let file = PathBuf::from(params.get("file").and_then(Value::as_str).unwrap_or_default());
            crate::backup::check_source(&file)?;
            wait_until_ready(app)?;
            crate::backup::stage_import(app, &file)?;
            let mut params = params;
            params["file"] = json!(file.file_name().unwrap_or_default().to_string_lossy());
            let result = ask_page(app, "prepare_restore", params);
            // Already moved on if it is being restored.
            crate::backup::discard_backup(app.clone())?;
            result
        }
        _ => ask_page(app, &method, params),
    }
}

fn wait_until_ready(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AgentState>();
    let ready = state.ready.lock().unwrap();
    let (ready, _) = state.became_ready.wait_timeout_while(ready, READY_TIMEOUT, |ready| !*ready).unwrap();
    if *ready {
        Ok(())
    } else {
        Err("The app has not finished starting. Look at its window, then try again.".into())
    }
}

fn ask_page(app: &AppHandle, method: &str, params: Value) -> Result<Value, String> {
    wait_until_ready(app)?;
    let state = app.state::<AgentState>();
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    let (reply, answer) = mpsc::sync_channel(1);
    state.waiting.lock().unwrap().insert(id, reply);
    let sent = app.emit(REQUEST_EVENT, json!({ "id": id, "method": method, "params": params }));
    let result = match sent {
        Ok(()) => answer
            .recv_timeout(PAGE_TIMEOUT)
            .unwrap_or_else(|_| Err(format!("The app did not answer {method} within {} seconds", PAGE_TIMEOUT.as_secs()))),
        Err(e) => Err(e.to_string()),
    };
    state.waiting.lock().unwrap().remove(&id);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stale_socket_is_replaced_but_a_live_one_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.sock");
        let live = bind(&path).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(bind(&path).unwrap_err().contains("already serving"));
        // Dropping the listener leaves the file, as a crash does.
        drop(live);
        assert!(path.exists());
        // Other tests start processes, which hold a copy of it until they exec.
        for _ in 0..200 {
            if UnixStream::connect(&path).is_err() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        bind(&path).unwrap();
    }
}
