//! Moving the local database between machines.
//!
//! A backup is a SQLite snapshot of the live database (written by the page with
//! `VACUUM INTO`) plus a `backup_meta` table of settings and preferences. The
//! page never names a path: these commands own the two staging files in the
//! app's config directory, and the system dialogs, or an agent's `backup` or
//! `restore`, choose everything else.
//!
//! A restore cannot replace the database while the SQL plugin holds it open, so
//! it is staged next to it and swapped in by [`apply_pending_restore`] at the
//! next launch, before the page connects. The database it replaces is kept as
//! `github-monitor.db.before-restore`.
use std::path::{Path, PathBuf};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

const DB_FILE: &str = "github-monitor.db";
const EXPORT_STAGING: &str = "backup-export.db";
const IMPORT_STAGING: &str = "backup-import.db";
const PENDING_RESTORE: &str = "github-monitor.db.restore";
const BEFORE_RESTORE: &str = "github-monitor.db.before-restore";
/// SQLite keeps a database's journal beside it under these suffixes.
const SIDECARS: [&str; 2] = ["-wal", "-shm"];
const EXTENSION: &str = "ghmbackup";

fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn remove_if_present(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Could not remove {}: {e}", path.display())),
    }
}

/// Remove a database file and its journal.
fn remove_database(path: &Path) -> Result<(), String> {
    remove_if_present(path)?;
    for suffix in SIDECARS {
        remove_if_present(&with_suffix(path, suffix))?;
    }
    Ok(())
}

/// A closed database holds everything in its main file. A journal with content
/// means the connection was not closed, and copying the main file alone would
/// lose what is in it.
fn ensure_closed(path: &Path) -> Result<(), String> {
    let wal = with_suffix(path, "-wal");
    if std::fs::metadata(&wal).map(|m| m.len() > 0).unwrap_or(false) {
        return Err("The backup is still open. Try again.".into());
    }
    for suffix in SIDECARS {
        remove_if_present(&with_suffix(path, suffix))?;
    }
    Ok(())
}

/// Clear the export staging file and return its absolute path, for `VACUUM INTO`.
#[tauri::command]
pub fn backup_export_path(app: tauri::AppHandle) -> Result<String, String> {
    let path = config_dir(&app)?.join(EXPORT_STAGING);
    remove_database(&path)?;
    Ok(path.to_string_lossy().into_owned())
}

/// Ask where to save the staged export and move it there. Resolves to the saved
/// path, or `None` when the dialog is cancelled; the staging file goes either way.
#[tauri::command]
pub async fn save_backup(app: tauri::AppHandle, default_name: String) -> Result<Option<String>, String> {
    let staged = config_dir(&app)?.join(EXPORT_STAGING);
    tauri::async_runtime::spawn_blocking(move || {
        let result = (|| {
            ensure_closed(&staged)?;
            if !staged.exists() {
                return Err("Nothing to save: the backup was not written.".to_string());
            }
            let Some(chosen) = app
                .dialog()
                .file()
                .set_file_name(crate::save_file::safe_name(&default_name)?)
                .add_filter("GitHub Monitor backup", &[EXTENSION])
                .blocking_save_file()
            else {
                return Ok(None);
            };
            let path = chosen.into_path().map_err(|e| e.to_string())?;
            std::fs::copy(&staged, &path).map_err(|e| format!("Could not save {}: {e}", path.display()))?;
            Ok(Some(path.to_string_lossy().into_owned()))
        })();
        remove_database(&staged)?;
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Where an agent may save a backup: a new file in a folder that exists.
pub fn check_destination(file: &Path) -> Result<PathBuf, String> {
    if !file.is_absolute() || file.file_name().is_none() {
        return Err("Give the backup a full path, such as /Users/you/Desktop/today.ghmbackup".into());
    }
    let named = file.extension().is_some_and(|e| e.eq_ignore_ascii_case(EXTENSION));
    let file = if named { file.to_path_buf() } else { with_suffix(file, &format!(".{EXTENSION}")) };
    if file.exists() {
        return Err(format!("{} already exists. Choose another name.", file.display()));
    }
    if !file.parent().is_some_and(Path::is_dir) {
        return Err(format!("There is no folder for {}", file.display()));
    }
    Ok(file)
}

/// Move the staged export to `file`, which `check_destination` has passed.
pub fn save_staged_to(app: &tauri::AppHandle, file: &Path) -> Result<(), String> {
    let staged = config_dir(app)?.join(EXPORT_STAGING);
    let saved = ensure_closed(&staged)
        .and_then(|()| std::fs::copy(&staged, file).map_err(|e| format!("Could not save {}: {e}", file.display())));
    remove_database(&staged)?;
    saved.map(|_| ())
}

/// A backup an agent named. What is inside is checked by the page.
pub fn check_source(file: &Path) -> Result<(), String> {
    if !file.is_absolute() {
        return Err("Give the backup's full path, such as /Users/you/Desktop/today.ghmbackup".into());
    }
    if !file.is_file() {
        return Err(format!("There is no file at {}", file.display()));
    }
    Ok(())
}

/// Copy a backup to the import staging file, for the page to open.
pub fn stage_import(app: &tauri::AppHandle, file: &Path) -> Result<(), String> {
    let staged = config_dir(app)?.join(IMPORT_STAGING);
    remove_database(&staged)?;
    std::fs::copy(file, &staged).map_err(|e| format!("Could not read {}: {e}", file.display()))?;
    Ok(())
}

/// Ask for a backup and copy it to the import staging file, where the page can
/// open it as `sqlite:backup-import.db`. Resolves to the chosen file's name, or
/// `None` when the dialog is cancelled.
#[tauri::command]
pub async fn open_backup(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(chosen) = app
            .dialog()
            .file()
            .add_filter("GitHub Monitor backup", &[EXTENSION])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = chosen.into_path().map_err(|e| e.to_string())?;
        stage_import(&app, &path)?;
        Ok(Some(
            path.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Drop a backup that was opened but not restored.
#[tauri::command]
pub fn discard_backup(app: tauri::AppHandle) -> Result<(), String> {
    remove_database(&config_dir(&app)?.join(IMPORT_STAGING))
}

/// Mark the opened backup to replace the database at the next launch.
#[tauri::command]
pub fn stage_restore(app: tauri::AppHandle) -> Result<(), String> {
    let dir = config_dir(&app)?;
    let staged = dir.join(IMPORT_STAGING);
    ensure_closed(&staged)?;
    if !staged.exists() {
        return Err("No backup is open.".into());
    }
    std::fs::rename(&staged, dir.join(PENDING_RESTORE)).map_err(|e| e.to_string())
}

/// Swap a staged restore in, keeping the database it replaces. Runs at launch,
/// before anything opens the database.
pub fn apply_pending_restore(dir: &Path) -> Result<bool, String> {
    let pending = dir.join(PENDING_RESTORE);
    if !pending.exists() {
        return Ok(false);
    }
    let live = dir.join(DB_FILE);
    let before = dir.join(BEFORE_RESTORE);
    remove_database(&before)?;
    // Kept with its journal, so it opens with everything it held.
    for suffix in ["", SIDECARS[0], SIDECARS[1]] {
        let from = with_suffix(&live, suffix);
        if from.exists() {
            std::fs::rename(&from, with_suffix(&before, suffix)).map_err(|e| e.to_string())?;
        }
    }
    std::fs::rename(&pending, &live).map_err(|e| e.to_string())?;
    Ok(true)
}

/// [`apply_pending_restore`] for the app's own config directory.
pub fn apply_pending_restore_for(app: &tauri::AppHandle) {
    let Ok(dir) = app.path().app_config_dir() else { return };
    if let Err(e) = apply_pending_restore(&dir) {
        eprintln!("Could not restore the backup: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, contents: &str) {
        std::fs::write(path, contents).unwrap();
    }

    fn read(path: &Path) -> String {
        std::fs::read_to_string(path).unwrap()
    }

    #[test]
    fn nothing_staged_leaves_the_database_alone() {
        let dir = tempfile::tempdir().unwrap();
        write(&dir.path().join(DB_FILE), "live");
        assert!(!apply_pending_restore(dir.path()).unwrap());
        assert_eq!(read(&dir.path().join(DB_FILE)), "live");
    }

    #[test]
    fn a_staged_restore_replaces_the_database_and_keeps_the_old_one_whole() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        write(&d.join(DB_FILE), "live");
        write(&d.join("github-monitor.db-wal"), "live-wal");
        write(&d.join("github-monitor.db-shm"), "live-shm");
        write(&d.join(BEFORE_RESTORE), "older");
        write(&d.join("github-monitor.db.before-restore-wal"), "older-wal");
        write(&d.join(PENDING_RESTORE), "backup");

        assert!(apply_pending_restore(d).unwrap());

        assert_eq!(read(&d.join(DB_FILE)), "backup");
        assert!(!d.join("github-monitor.db-wal").exists());
        assert!(!d.join("github-monitor.db-shm").exists());
        assert!(!d.join(PENDING_RESTORE).exists());
        assert_eq!(read(&d.join(BEFORE_RESTORE)), "live");
        assert_eq!(read(&d.join("github-monitor.db.before-restore-wal")), "live-wal");
        assert_eq!(read(&d.join("github-monitor.db.before-restore-shm")), "live-shm");
    }

    #[test]
    fn a_restore_onto_a_new_machine_needs_no_existing_database() {
        let dir = tempfile::tempdir().unwrap();
        write(&dir.path().join(PENDING_RESTORE), "backup");
        assert!(apply_pending_restore(dir.path()).unwrap());
        assert_eq!(read(&dir.path().join(DB_FILE)), "backup");
        assert!(!dir.path().join(BEFORE_RESTORE).exists());
    }

    #[test]
    fn an_agent_must_name_a_file_that_exists() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.ghmbackup");
        assert!(check_source(&file).unwrap_err().contains("no file"));
        assert!(check_source(dir.path()).unwrap_err().contains("no file"));
        assert!(check_source(Path::new("a.ghmbackup")).unwrap_err().contains("full path"));
        write(&file, "backup");
        check_source(&file).unwrap();
    }

    #[test]
    fn an_open_backup_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join(IMPORT_STAGING);
        write(&db, "backup");
        write(&with_suffix(&db, "-wal"), "pages");
        assert!(ensure_closed(&db).is_err());
        write(&with_suffix(&db, "-wal"), "");
        assert!(ensure_closed(&db).is_ok());
        assert!(!with_suffix(&db, "-wal").exists());
    }
}
