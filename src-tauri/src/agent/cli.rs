//! `github-monitor <command>`: what the app's binary does when given arguments.
use super::client::Client;
use super::tools::{self, Tool};
use super::{install, mcp};
use serde_json::{json, Map, Value};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::Duration;

/// Whether these arguments ask for the command line rather than the window.
///
/// Launch Services runs the binary by its full path with no arguments (or, on
/// older systems, a process number), so a bare `github-monitor` typed in a shell
/// can be told apart and shows help instead of opening a second copy.
pub fn wants(args: &[String]) -> bool {
    match args.get(1) {
        Some(first) => !first.starts_with("-psn_"),
        None => args.first().is_some_and(|name| !name.contains('/')),
    }
}

/// Run a command and return the exit status.
pub fn run(identifier: &str, version: &str, args: &[String]) -> i32 {
    match dispatch(identifier, version, args.get(1..).unwrap_or_default()) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

fn dispatch(identifier: &str, version: &str, args: &[String]) -> Result<(), String> {
    let tools = tools::all();
    let (command, rest) = match args.split_first() {
        None => return print(&help(&tools)),
        Some((c, _)) if matches!(c.as_str(), "help" | "--help" | "-h") => {
            return match args.get(1).and_then(|name| tools.iter().find(|t| &t.command == name)) {
                Some(tool) => print(&tool_help(tool)),
                None => print(&help(&tools)),
            }
        }
        Some((c, _)) if matches!(c.as_str(), "version" | "--version" | "-V") => return print(version),
        Some((c, rest)) => (c.as_str(), rest),
    };
    let asks_help = rest.iter().any(|a| a == "--help" || a == "-h");
    match command {
        "mcp" if !asks_help => return mcp::serve(&Client::new(identifier)?, version),
        "install" if !asks_help => {
            let dir = match rest {
                [] => None,
                [flag, dir] if flag == "--dir" => Some(dir.as_str()),
                _ => return Err("Usage: github-monitor install [--dir <folder>]".into()),
            };
            return print_json(&install::report(&install::install(dir)?));
        }
        "mcp" | "install" => return print(&help(&tools)),
        _ => {}
    }
    let tool = tools
        .iter()
        .find(|t| t.command == command)
        .ok_or_else(|| format!("Unknown command: {command}. Run github-monitor help."))?;
    if asks_help {
        return print(&tool_help(tool));
    }

    let mut rest = rest.to_vec();
    // Two options that belong to the terminal rather than to the app.
    let out = if tool.name == "screenshot" { take_option(&mut rest, "--out")? } else { None };
    let wait = tool.name == "sync" && take_flag(&mut rest, "--wait");
    let mut params = parse(tool, &rest)?;
    // Text too long or too awkward to quote can come through a pipe.
    for key in ["sql", "json"] {
        if params.get(key).and_then(Value::as_str) == Some("-") {
            let mut text = String::new();
            std::io::stdin().read_to_string(&mut text).map_err(|e| e.to_string())?;
            params.insert(key.into(), text.into());
        }
    }
    if matches!(tool.name.as_str(), "backup" | "restore" | "save_chart") {
        // The app has its own working directory.
        if let Some(file) = params.get("file").and_then(Value::as_str) {
            let file = std::path::absolute(file).map_err(|e| e.to_string())?;
            params.insert("file".into(), file.to_string_lossy().into());
        }
    }

    let client = Client::new(identifier)?;
    let mut result = client.call(&tool.name, Value::Object(params))?;
    if tool.name == "screenshot" {
        result = save_screenshot(result, out)?;
    }
    if wait {
        result = wait_for_sync(&client)?;
    }
    print_json(&result)
}

fn save_screenshot(mut result: Value, out: Option<String>) -> Result<Value, String> {
    let png = decode_png(&mut result)?;
    let path = match out {
        Some(path) => PathBuf::from(path),
        None => std::env::temp_dir().join(format!("github-monitor-{}.png", std::process::id())),
    };
    std::fs::write(&path, png).map_err(|e| format!("Could not save {}: {e}", path.display()))?;
    result["file"] = json!(std::path::absolute(&path).unwrap_or(path));
    Ok(result)
}

fn decode_png(result: &mut Value) -> Result<Vec<u8>, String> {
    use base64::Engine;
    let encoded = result.as_object_mut().and_then(|o| o.remove("png"));
    let encoded = encoded.as_ref().and_then(Value::as_str).ok_or("The app sent no image")?;
    base64::engine::general_purpose::STANDARD.decode(encoded).map_err(|e| e.to_string())
}

fn wait_for_sync(client: &Client) -> Result<Value, String> {
    let mut last = String::new();
    loop {
        std::thread::sleep(Duration::from_secs(2));
        let sync = client.call("status", json!({}))?["sync"].take();
        if sync["running"] != json!(true) {
            return match sync["failed"].as_str() {
                Some(e) => Err(format!("The sync failed: {e}")),
                None => Ok(sync),
            };
        }
        let line = format!("{} {}/{}", sync["label"].as_str().unwrap_or("Starting"), sync["done"], sync["total"]);
        if line != last {
            eprintln!("{line}");
            last = line;
        }
    }
}

fn take_flag(args: &mut Vec<String>, flag: &str) -> bool {
    let before = args.len();
    args.retain(|a| a != flag);
    args.len() != before
}

fn take_option(args: &mut Vec<String>, flag: &str) -> Result<Option<String>, String> {
    let Some(i) = args.iter().position(|a| a == flag) else { return Ok(None) };
    args.remove(i);
    if i < args.len() {
        Ok(Some(args.remove(i)))
    } else {
        Err(format!("{flag} needs a value"))
    }
}

/// Turn arguments into the tool's parameters, as its schema types them.
fn parse(tool: &Tool, args: &[String]) -> Result<Map<String, Value>, String> {
    let usage = |problem: String| format!("{problem}\n\n{}", tool_help(tool));
    let mut params = Map::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let (key, inline) = match arg.strip_prefix("--") {
            Some(flag) => {
                let (name, value) = match flag.split_once('=') {
                    Some((name, value)) => (name, Some(value.to_owned())),
                    None => (flag, None),
                };
                (name.replace('-', "_"), value)
            }
            None => match tool.positional.iter().find(|key| !params.contains_key(*key)) {
                Some(key) => (key.clone(), Some(arg.clone())),
                None => return Err(usage(format!("Unexpected argument: {arg}"))),
            },
        };
        let schema = tool.properties().get(&key).ok_or_else(|| usage(format!("Unknown option: {arg}")))?;
        let kind = schema["type"].as_str().unwrap_or("string");
        if kind == "boolean" {
            let value = match inline.as_deref() {
                None | Some("true") => true,
                Some("false") => false,
                Some(other) => return Err(usage(format!("--{key} is true or false, not {other}"))),
            };
            params.insert(key, value.into());
            continue;
        }
        let text = match inline {
            Some(value) => value,
            None => args.next().cloned().ok_or_else(|| usage(format!("{arg} needs a value")))?,
        };
        let value = match kind {
            "integer" => text.parse::<i64>().map(Value::from).map_err(|_| usage(format!("{arg} needs a whole number")))?,
            "array" => {
                // Repeatable, and commas work too: no login or repository has one.
                let mut list = params.remove(&key).and_then(|v| v.as_array().cloned()).unwrap_or_default();
                list.extend(text.split(',').map(str::trim).filter(|s| !s.is_empty()).map(Value::from));
                Value::Array(list)
            }
            _ => Value::from(text),
        };
        params.insert(key, value);
    }
    for key in tool.required() {
        if !params.contains_key(key) {
            return Err(usage(format!("Missing {key}")));
        }
    }
    Ok(params)
}

fn help(tools: &[Tool]) -> String {
    let mut out = String::from(
        "GitHub Monitor from the command line. Commands talk to the running app, start it\n\
         in the background if needed, and print JSON.\n\n\
         Usage: github-monitor <command> [options]\n\nCommands:\n",
    );
    for tool in tools {
        out.push_str(&format!("  {:<12} {}\n", tool.command, tool.title));
    }
    out.push_str(
        "  mcp          Serve these commands to an agent as MCP tools, over stdio\n  \
         install      Put github-monitor on the PATH, and print how to add the MCP server\n  \
         version      Print the version\n\n\
         Run github-monitor help <command> for its options.\n\n\
         Examples:\n  \
         github-monitor status\n  \
         github-monitor page scorecard --period 3m --limit 20\n  \
         github-monitor page contributors --repos 'my-org/api-*' --exclude-bots\n  \
         github-monitor query \"SELECT full_name, pushed_at FROM repos WHERE archived = 0 LIMIT 5\"\n  \
         github-monitor screenshot pulse --out pulse.png\n  \
         github-monitor save-chart pulse \"Most active authors\" authors.png\n  \
         github-monitor set appearance dark",
    );
    out
}

fn tool_help(tool: &Tool) -> String {
    let required = |key: &str| tool.required().any(|r| r == key);
    let mut usage = format!("Usage: github-monitor {}", tool.command);
    for key in &tool.positional {
        usage.push_str(&if required(key) { format!(" <{key}>") } else { format!(" [{key}]") });
    }
    let mut out = format!("{}\n\n{usage} [options]\n", tool.description);
    let mut option = |name: String, about: &str| out.push_str(&format!("\n  {name}\n      {about}\n"));
    for (key, schema) in tool.properties() {
        let flag = key.replace('_', "-");
        let positional = tool.positional.contains(key);
        let name = match schema["type"].as_str() {
            _ if positional => format!("<{key}>"),
            Some("boolean") => format!("--{flag}"),
            Some("integer") => format!("--{flag} <n>"),
            Some("array") => format!("--{flag} <a,b>"),
            _ => format!("--{flag} <text>"),
        };
        let mut about = schema["description"].as_str().unwrap_or_default().to_owned();
        if let Some(values) = schema["enum"].as_array() {
            let values: Vec<_> = values.iter().filter_map(Value::as_str).collect();
            about.push_str(&format!("\n      One of: {}", values.join(", ")));
        }
        option(name, &about);
    }
    match tool.name.as_str() {
        "screenshot" => option("--out <file>".into(), "Where to save the PNG. Default: a temporary file, whose path is printed."),
        "sync" => option("--wait".into(), "Stay until the sync finishes, with progress on stderr."),
        "query" => out.push_str("\nUse - as the SQL to read it from standard input.\n"),
        "themes" => out.push_str("\nUse --json - to read the theme from standard input.\n"),
        _ => {}
    }
    out.trim_end().to_owned()
}

fn print_json(value: &Value) -> Result<(), String> {
    print(&serde_json::to_string_pretty(value).map_err(|e| e.to_string())?)
}

/// Unlike println!, survives the reader closing early, as `| head` does.
fn print(text: &str) -> Result<(), String> {
    match writeln!(std::io::stdout(), "{text}") {
        Err(e) if e.kind() != std::io::ErrorKind::BrokenPipe => Err(e.to_string()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|s| s.to_string()).collect()
    }

    fn parsed(command: &str, args: &[&str]) -> Result<Value, String> {
        let tools = tools::all();
        let tool = tools.iter().find(|t| t.command == command).unwrap();
        parse(tool, &strings(args)).map(Value::Object)
    }

    #[test]
    fn opening_the_app_is_not_a_command() {
        assert!(!wants(&strings(&["/Applications/GitHub Monitor.app/Contents/MacOS/github-monitor"])));
        assert!(!wants(&strings(&["/x/github-monitor", "-psn_0_12345"])));
        assert!(wants(&strings(&["github-monitor"])));
        assert!(wants(&strings(&["/x/github-monitor", "status"])));
    }

    #[test]
    fn arguments_follow_the_schema() {
        assert_eq!(
            parsed("page", &["pulse", "--repos", "a/b, c/d", "--repos=e/f", "--limit", "5", "--exclude-bots", "--pr-only=false"]).unwrap(),
            json!({ "page": "pulse", "repos": ["a/b", "c/d", "e/f"], "limit": 5, "exclude_bots": true, "pr_only": false }),
        );
        for (args, problem) in [
            (&[][..], "Missing page"),
            (&["pulse", "extra"], "Unexpected argument"),
            (&["pulse", "--nope"], "Unknown option"),
            (&["pulse", "--limit", "many"], "whole number"),
            (&["pulse", "--limit"], "needs a value"),
        ] {
            assert!(parsed("page", args).unwrap_err().contains(problem), "{args:?}");
        }
    }

    #[test]
    fn bare_arguments_fill_in_order() {
        assert_eq!(parsed("set", &["theme", "nord"]).unwrap(), json!({ "name": "theme", "value": "nord" }));
        assert_eq!(parsed("set", &["pr-only", "--how", "reset"]).unwrap(), json!({ "name": "pr-only", "how": "reset" }));
        assert!(parsed("set", &["theme", "nord", "extra"]).unwrap_err().contains("Unexpected argument"));
    }

    #[test]
    fn every_tool_is_well_formed() {
        let tools = tools::all();
        let mut commands = std::collections::HashSet::new();
        for tool in &tools {
            assert!(commands.insert(tool.command.clone()), "{} is there twice", tool.command);
            assert!(!["mcp", "install", "help", "version"].contains(&tool.command.as_str()));
            for key in tool.required().chain(tool.positional.iter().map(String::as_str)) {
                assert!(tool.properties().contains_key(key), "{}: {key}", tool.name);
            }
            assert!(tool_help(tool).contains(&tool.command));
        }
        assert!(help(&tools).contains("find-people"));
    }
}
