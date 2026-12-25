//! Adding the MCP server to the coding agents on this Mac, through their own
//! command lines, so they stay the ones that write their settings.
use super::install::{self, COMMAND};
use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const SHELL_TIMEOUT: Duration = Duration::from_secs(8);
const CLIENT_TIMEOUT: Duration = Duration::from_secs(30);
const MARK: &str = "__GITHUB_MONITOR_ENV__";
/// What the clients read to find their settings, besides the PATH.
const CONFIG_VARS: [&str; 2] = ["CLAUDE_CONFIG_DIR", "CODEX_HOME"];
/// Where they are usually installed, should the shell not say.
const USUAL_FOLDERS: [&str; 4] = [".local/bin", ".claude/local", ".bun/bin", ".volta/bin"];

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Client {
    ClaudeCode,
    Codex,
}

impl Client {
    const ALL: [Client; 2] = [Client::ClaudeCode, Client::Codex];

    fn id(self) -> &'static str {
        match self {
            Client::ClaudeCode => "claude-code",
            Client::Codex => "codex",
        }
    }

    pub fn from_id(id: &str) -> Result<Client, String> {
        Self::ALL.into_iter().find(|c| c.id() == id).ok_or_else(|| format!("Unknown agent: {id}"))
    }

    fn name(self) -> &'static str {
        match self {
            Client::ClaudeCode => "Claude Code",
            Client::Codex => "Codex",
        }
    }

    fn binary(self) -> &'static str {
        match self {
            Client::ClaudeCode => "claude",
            Client::Codex => "codex",
        }
    }

    /// The options that make it apply in every project.
    fn scope(self) -> &'static [&'static str] {
        match self {
            Client::ClaudeCode => &["--scope", "user"],
            Client::Codex => &[],
        }
    }
}

/// The environment the user's terminal has. An app opened from Finder is given
/// almost none of it, so neither client would be on its PATH.
pub struct Env {
    home: PathBuf,
    path: String,
    config: Vec<(String, String)>,
}

impl Env {
    pub fn load() -> Result<Env, String> {
        let home = PathBuf::from(std::env::var_os("HOME").ok_or("HOME is not set")?);
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut command = Command::new(shell);
        command.args(["-ilc", &format!("echo {MARK}; /usr/bin/env -0")]).current_dir(&home);
        // A shell that fails or hangs leaves the usual folders to look in.
        let printed = run(command, SHELL_TIMEOUT).map(|r| r.stdout).unwrap_or_default();
        Ok(Env::from_shell(home, &printed))
    }

    fn from_shell(home: PathBuf, printed: &str) -> Env {
        let vars: Vec<(&str, &str)> = printed
            .rsplit_once(MARK)
            .map(|(_, env)| env.trim_start().split('\0').filter_map(|v| v.split_once('=')).collect())
            .unwrap_or_default();
        let get = |key: &str| {
            let ours = std::env::var(key).ok();
            vars.iter().find(|(k, _)| *k == key).map(|(_, v)| (*v).to_owned()).or(ours).filter(|v| !v.is_empty())
        };
        let mut path = get("PATH").unwrap_or_default();
        let usual = USUAL_FOLDERS.iter().map(|dir| home.join(dir).to_string_lossy().into_owned());
        for dir in usual.chain(["/opt/homebrew/bin".into(), "/usr/local/bin".into()]) {
            path.push(':');
            path.push_str(&dir);
        }
        let config = CONFIG_VARS.iter().filter_map(|key| Some((key.to_string(), get(key)?))).collect();
        Env { home, path, config }
    }

    fn find(&self, client: Client) -> Option<PathBuf> {
        use std::os::unix::fs::PermissionsExt;
        std::env::split_paths(&self.path)
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join(client.binary()))
            .find(|p| p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0))
    }

    fn run(&self, client: Client, args: &[&str]) -> Result<Output, String> {
        let binary = self.find(client).ok_or_else(|| format!("{} was not found on this Mac", client.name()))?;
        let mut command = Command::new(binary);
        command.args(args).current_dir(&self.home).env("PATH", &self.path).envs(self.config.iter().cloned());
        run(command, CLIENT_TIMEOUT).map_err(|e| format!("{}: {e}", client.name()))
    }

    /// The command it has for our server, if it has one.
    fn registered(&self, client: Client) -> Option<PathBuf> {
        let command = match client {
            // Its own `mcp get` starts the server to test it, which takes seconds.
            Client::ClaudeCode => {
                let dir = self.config.iter().find(|(k, _)| k == "CLAUDE_CONFIG_DIR").map(|(_, v)| PathBuf::from(v));
                let file = std::fs::read(dir.unwrap_or_else(|| self.home.clone()).join(".claude.json")).ok()?;
                let settings: Value = serde_json::from_slice(&file).ok()?;
                settings["mcpServers"].get(COMMAND)?["command"].clone()
            }
            Client::Codex => {
                let found = self.run(client, &["mcp", "get", COMMAND, "--json"]).ok().filter(|r| r.ok)?;
                serde_json::from_str::<Value>(&found.stdout).ok()?["transport"]["command"].clone()
            }
        };
        // One with no command is a remote server of the same name: there, but not ours.
        Some(PathBuf::from(command.as_str().unwrap_or_default()))
    }

    fn describe(&self, client: Client, ours: &Path) -> Value {
        let found = self.find(client);
        let registered = found.as_ref().and_then(|_| self.registered(client));
        json!({
            "id": client.id(),
            "name": client.name(),
            "found": found.is_some(),
            "state": match &registered {
                None => "none",
                Some(command) if install::links_to(command, ours) => "connected",
                Some(_) => "elsewhere",
            },
            "command": registered,
        })
    }

    fn connect(&self, client: Client, ours: &Path, command: &Path) -> Result<(), String> {
        match self.registered(client) {
            Some(existing) if install::links_to(&existing, ours) => return Ok(()),
            // Claude Code refuses to replace one.
            Some(_) => self.disconnect(client)?,
            None => {}
        }
        let command = command.to_string_lossy();
        let args = [&["mcp", "add"], client.scope(), &[COMMAND, "--", &command, "mcp"]].concat();
        self.run(client, &args)?.checked(client)
    }

    fn disconnect(&self, client: Client) -> Result<(), String> {
        let args = [&["mcp", "remove"], client.scope(), &[COMMAND]].concat();
        self.run(client, &args)?.checked(client)
    }
}

/// Each client, whether it is on this Mac, and whether it has this app.
pub fn clients(env: &Env) -> Result<Value, String> {
    let ours = install::executable()?;
    Ok(Client::ALL.iter().map(|client| env.describe(*client, &ours)).collect())
}

pub fn set(env: &Env, client: Client, connected: bool) -> Result<(), String> {
    if !connected {
        return env.disconnect(client);
    }
    let ours = install::executable()?;
    install::refuse_translocated(&ours)?;
    env.connect(client, &ours, &install::command(&ours))
}

struct Output {
    ok: bool,
    stdout: String,
    stderr: String,
}

impl Output {
    fn checked(self, client: Client) -> Result<(), String> {
        if self.ok {
            return Ok(());
        }
        let said = if self.stderr.trim().is_empty() { self.stdout } else { self.stderr };
        Err(format!("{} said: {}", client.name(), said.trim()))
    }
}

/// Run to the end, or stop it when it takes too long.
fn run(mut command: Command, timeout: Duration) -> Result<Output, String> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let (stdout, stderr) = (collect(child.stdout.take()), collect(child.stderr.take()));
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("no answer after {} seconds", timeout.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    // Something the shell left running can hold the pipe open, so not for ever.
    let rest = Duration::from_secs(1);
    let text = |from: std::sync::mpsc::Receiver<Vec<u8>>| {
        let mut all = Vec::new();
        while let Ok(part) = from.recv_timeout(rest) {
            all.extend(part);
        }
        String::from_utf8_lossy(&all).into_owned()
    };
    Ok(Output { ok: status.success(), stdout: text(stdout), stderr: text(stderr) })
}

fn collect(pipe: Option<impl Read + Send + 'static>) -> std::sync::mpsc::Receiver<Vec<u8>> {
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let Some(mut pipe) = pipe else { return };
        let mut buffer = [0; 8192];
        while let Ok(n) = pipe.read(&mut buffer) {
            if n == 0 || send.send(buffer[..n].to_vec()).is_err() {
                return;
            }
        }
    });
    receive
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_terminals_environment_past_whatever_the_shell_prints() {
        let printed = format!("welcome\nPATH=no\n{MARK}\nPATH=/a:/b\0MULTI=x\nCODEX_HOME=no\0CODEX_HOME=/x y\0");
        let env = Env::from_shell("/home/me".into(), &printed);
        assert!(env.path.starts_with("/a:/b:/home/me/.local/bin:"), "{}", env.path);
        assert!(env.config.contains(&("CODEX_HOME".into(), "/x y".into())));
        assert!(Env::from_shell("/home/me".into(), "").path.contains("/home/me/.local/bin"));
    }

    #[test]
    fn a_command_that_hangs_is_stopped() {
        let mut command = Command::new("/bin/sleep");
        command.arg("30");
        let started = Instant::now();
        assert!(run(command, Duration::from_millis(100)).is_err());
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    /// Both ends of an app and a link to it, and settings of its own for each client.
    fn setup(dir: &Path, clients: &Path) -> (Env, PathBuf, PathBuf) {
        let (ours, link) = (dir.join("My App"), dir.join("link"));
        std::fs::write(&ours, "").unwrap();
        std::os::unix::fs::symlink(&ours, &link).unwrap();
        let mut config = Vec::new();
        for key in CONFIG_VARS {
            std::fs::create_dir(dir.join(key)).unwrap();
            config.push((key.to_owned(), dir.join(key).to_string_lossy().into_owned()));
        }
        let path = format!("{}:/usr/bin:/bin", clients.display());
        (Env { home: dir.to_path_buf(), path, config }, ours.canonicalize().unwrap(), link)
    }

    fn round_trip(env: &Env, client: Client, ours: &Path, link: &Path) {
        let state = || env.describe(client, ours)["state"].as_str().unwrap().to_owned();
        assert_eq!(state(), "none");
        env.connect(client, ours, link).unwrap();
        assert_eq!(state(), "connected");
        env.connect(client, ours, link).unwrap();
        env.disconnect(client).unwrap();
        assert_eq!(state(), "none");
        assert!(env.connect(client, ours, Path::new("/old/github-monitor")).is_ok());
        assert_eq!(state(), "elsewhere");
        env.connect(client, ours, ours).unwrap();
        assert_eq!(state(), "connected");
    }

    #[test]
    fn connects_replaces_and_disconnects() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        // Stands in for Claude Code: it too refuses to add one twice.
        let script = r#"#!/bin/sh
file="$CLAUDE_CONFIG_DIR/.claude.json"
[ "$3 $4 $5" = "--scope user github-monitor" ] || exit 2
case "$2" in
  add) [ -e "$file" ] && { echo "already exists" >&2; exit 1; }
       printf '{"mcpServers":{"github-monitor":{"command":"%s","args":["%s"]}}}' "$7" "$8" > "$file" ;;
  remove) rm "$file" ;;
esac
"#;
        std::fs::write(bin.join("claude"), script).unwrap();
        std::fs::set_permissions(bin.join("claude"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let (env, ours, link) = setup(dir.path(), &bin);
        round_trip(&env, Client::ClaudeCode, &ours, &link);

        assert_eq!(env.describe(Client::Codex, &ours)["found"], false);
        assert!(env.connect(Client::Codex, &ours, &link).unwrap_err().contains("not found"));
        env.disconnect(Client::ClaudeCode).unwrap();
        assert!(env.disconnect(Client::ClaudeCode).unwrap_err().starts_with("Claude Code said:"));
    }

    /// `cargo test real_clients -- --ignored`, with both installed. Writes only to temporary settings.
    #[test]
    #[ignore]
    fn real_clients_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let (mut env, ours, link) = setup(dir.path(), dir.path());
        env.path = Env::load().unwrap().path;
        for client in Client::ALL {
            round_trip(&env, client, &ours, &link);
        }
    }
}
