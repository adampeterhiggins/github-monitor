//! Putting `github-monitor` on the PATH, and saying how to add the MCP server.
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub const COMMAND: &str = "github-monitor";

/// The real binary, with the symlink on the PATH followed back into the app.
pub fn executable() -> Result<PathBuf, String> {
    std::env::current_exe().and_then(|p| p.canonicalize()).map_err(|e| e.to_string())
}

/// The `.app` this binary is in, or none for a bare development build.
pub fn bundle() -> Option<PathBuf> {
    let app = executable().ok()?.ancestors().nth(3)?.to_path_buf();
    app.extension().is_some_and(|e| e == "app").then_some(app)
}

fn default_link() -> Option<PathBuf> {
    Some(PathBuf::from(std::env::var_os("HOME")?).join(".local/bin").join(COMMAND))
}

pub fn links_to(link: &Path, target: &Path) -> bool {
    link.canonicalize().is_ok_and(|p| p == target)
}

/// The first `github-monitor` on the PATH that is this app.
fn on_path(target: &Path) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|dir| dir.join(COMMAND)).find(|p| links_to(p, target))
}

pub fn install(dir: Option<&str>) -> Result<PathBuf, String> {
    let link = match dir {
        Some(dir) => PathBuf::from(dir).join(COMMAND),
        None => default_link().ok_or("HOME is not set")?,
    };
    link_to(&executable()?, &link)?;
    Ok(link)
}

/// macOS runs a quarantined app from a random read-only path that is gone after
/// it quits.
pub fn refuse_translocated(target: &Path) -> Result<(), String> {
    if target.components().any(|c| c.as_os_str() == "AppTranslocation") {
        return Err("Move GitHub Monitor to Applications and open it from there first".into());
    }
    Ok(())
}

fn link_to(target: &Path, link: &Path) -> Result<(), String> {
    refuse_translocated(target)?;
    let failed = |e: std::io::Error| format!("Could not install {}: {e}", link.display());
    std::fs::create_dir_all(link.parent().ok_or("No folder to install into")?).map_err(failed)?;
    match std::fs::symlink_metadata(link) {
        // Ours from before, or left by a copy that has moved.
        Ok(m) if m.file_type().is_symlink() => std::fs::remove_file(link).map_err(failed)?,
        Ok(_) => return Err(format!("{} already exists and is not a link. Move it first.", link.display())),
        Err(_) => {}
    }
    std::os::unix::fs::symlink(target, link).map_err(failed)
}

/// Single-quoted when the shell would split or expand it.
fn quoted(path: &Path) -> String {
    let text = path.to_string_lossy();
    if text.chars().all(|c| c.is_ascii_alphanumeric() || "/._-".contains(c)) {
        text.into_owned()
    } else {
        format!("'{}'", text.replace('\'', r"'\''"))
    }
}

fn installed(target: &Path) -> Option<PathBuf> {
    // The app opened from Finder has a bare PATH, so look where it installs too.
    on_path(target).or_else(|| default_link().filter(|link| links_to(link, target)))
}

/// What an agent should run: the installed command, or else the app itself.
pub fn command(target: &Path) -> PathBuf {
    installed(target).unwrap_or_else(|| target.to_path_buf())
}

pub fn describe(listening: bool) -> Value {
    let target = executable().unwrap_or_default();
    let installed = installed(&target);
    let command = command(&target);
    let shell = quoted(&command);
    json!({
        "listening": listening,
        "executable": target,
        "installed": installed,
        "mcp": {
            "command": command,
            "args": ["mcp"],
            "claudeCode": format!("claude mcp add --scope user {COMMAND} -- {shell} mcp"),
            "codex": format!("codex mcp add {COMMAND} -- {shell} mcp"),
        },
    })
}

/// What `github-monitor install` prints.
pub fn report(link: &Path) -> Value {
    let mut out = describe(true);
    out.as_object_mut().unwrap().remove("listening");
    out["installed"] = json!(link);
    let dir = link.parent().unwrap_or(link);
    let found = std::env::var_os("PATH").is_some_and(|path| std::env::split_paths(&path).any(|p| p == dir));
    if !found {
        out["note"] = json!(format!("{} is not on your PATH. Add it to run {COMMAND} by name.", dir.display()));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_its_own_link_but_never_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let (one, two) = (dir.path().join("one"), dir.path().join("two"));
        std::fs::write(&one, "").unwrap();
        std::fs::write(&two, "").unwrap();
        let link = dir.path().join("bin/github-monitor");
        link_to(&one, &link).unwrap();
        link_to(&two, &link).unwrap();
        assert_eq!(std::fs::read_link(&link).unwrap(), two);
        std::fs::remove_file(&link).unwrap();
        std::fs::write(&link, "someone else's").unwrap();
        assert!(link_to(&one, &link).is_err());
        assert_eq!(std::fs::read_to_string(&link).unwrap(), "someone else's");
        assert!(link_to(Path::new("/private/var/x/AppTranslocation/y"), &dir.path().join("z")).is_err());
    }

    #[test]
    fn quotes_paths_the_shell_would_split() {
        assert_eq!(quoted(Path::new("/a/github-monitor")), "/a/github-monitor");
        assert_eq!(quoted(Path::new("/A/GitHub Monitor.app/x")), "'/A/GitHub Monitor.app/x'");
        assert_eq!(quoted(Path::new("/it's")), r"'/it'\''s'");
    }
}
