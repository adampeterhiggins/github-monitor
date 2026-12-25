//! The other end of the socket: used by the command line and the MCP server.
use super::{socket_path, Request, Response};
use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant};

const START_TIMEOUT: Duration = Duration::from_secs(30);
/// Longer than the app gives itself, so its own explanation arrives first.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(150);

pub struct Client {
    socket: PathBuf,
}

impl Client {
    pub fn new(identifier: &str) -> Result<Self, String> {
        // Tauri's app_config_dir, worked out without starting Tauri.
        let home = std::env::var_os("HOME").ok_or("HOME is not set")?;
        let dir = PathBuf::from(home).join("Library/Application Support").join(identifier);
        Ok(Self { socket: socket_path(&dir) })
    }

    pub fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let stream = self.connect()?;
        stream.set_read_timeout(Some(ANSWER_TIMEOUT)).map_err(|e| e.to_string())?;
        let mut line = serde_json::to_vec(&Request { method: method.into(), params }).map_err(|e| e.to_string())?;
        line.push(b'\n');
        (&stream).write_all(&line).map_err(|e| format!("Could not reach the app: {e}"))?;
        let mut answer = String::new();
        BufReader::new(&stream).read_line(&mut answer).map_err(|e| format!("The app did not answer: {e}"))?;
        if answer.is_empty() {
            return Err("The app closed before answering".into());
        }
        serde_json::from_str::<Response>(&answer).map_err(|e| format!("Unreadable answer from the app: {e}"))?.into_result()
    }

    /// Connect, starting the app in the background when nothing is listening.
    fn connect(&self) -> Result<UnixStream, String> {
        if let Ok(stream) = UnixStream::connect(&self.socket) {
            return Ok(stream);
        }
        let bundle = super::install::bundle().ok_or(
            "GitHub Monitor is not running, and this copy is not inside an app that could be opened. Start it first.",
        )?;
        // -g: an agent asking a question should not take the user's focus.
        let opened = Command::new("/usr/bin/open").arg("-g").arg(&bundle).status().map_err(|e| e.to_string())?;
        if !opened.success() {
            return Err(format!("Could not open {}", bundle.display()));
        }
        let deadline = Instant::now() + START_TIMEOUT;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(200));
            if let Ok(stream) = UnixStream::connect(&self.socket) {
                return Ok(stream);
            }
        }
        Err(format!(
            "GitHub Monitor is open but not listening on {}. A copy from before agent access may still be running: quit it and try again.",
            self.socket.display()
        ))
    }
}
