//! Agent access: a command line and an MCP server for the running app.
//!
//! The app listens on a Unix socket in its data directory. The same binary, run
//! with arguments, is the client: `github-monitor <command>` sends one request,
//! and `github-monitor mcp` serves those same commands as MCP tools over stdio.
//! Both start the app when it is not running.
//!
//! Answers come from the page rather than from a second implementation here, so
//! an agent reads the numbers the charts are drawn from. Only two things are
//! done natively: read-only SQL, because the page's connection can write, and
//! screenshots.
//!
//! A socket rather than a local port: file permissions keep other accounts out,
//! and no web page can reach it, so it needs no token of its own.
pub mod bridge;
pub mod cli;
mod client;
mod connect;
mod install;
mod mcp;
mod screenshot;
mod sql;
mod tools;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

const SOCKET_FILE: &str = "agent.sock";
/// Points the app and the command line at another socket, for running a
/// development build beside the installed app.
const SOCKET_ENV: &str = "GITHUB_MONITOR_SOCKET";

/// One request per line, answered by one line.
#[derive(Debug, Serialize, Deserialize)]
struct Request {
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize, Deserialize)]
struct Response {
    ok: bool,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    result: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl Response {
    fn from(result: Result<Value, String>) -> Self {
        match result {
            Ok(result) => Self { ok: true, result, error: None },
            Err(error) => Self { ok: false, result: Value::Null, error: Some(error) },
        }
    }

    fn into_result(self) -> Result<Value, String> {
        if self.ok {
            Ok(self.result)
        } else {
            Err(self.error.unwrap_or_else(|| "The app reported an error without saying what".into()))
        }
    }
}

fn socket_path(data_dir: &Path) -> PathBuf {
    std::env::var_os(SOCKET_ENV)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| data_dir.join(SOCKET_FILE))
}
