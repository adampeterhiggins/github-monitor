//! Saving exports through the system save dialog.
//!
//! The page supplies a suggested name and the contents; the user chooses where the
//! file goes. The page never passes a path, so it cannot write anywhere the user
//! did not pick. A chart an agent saves goes where the agent said, which only the
//! socket's side of the app is told.
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri_plugin_dialog::DialogExt;

/// A suggested file name: no directories, no hidden files, nothing empty.
pub(crate) fn safe_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty()
        || name.starts_with('.')
        || name.contains(['/', '\\', '\0'])
        || name.len() > 200
    {
        return Err("Invalid file name".into());
    }
    Ok(name.to_owned())
}

/// Show a save dialog and write `contents` where the user chooses. Resolves to
/// the saved path, or `None` when the dialog is cancelled.
#[tauri::command]
pub async fn save_text_file(
    app: tauri::AppHandle,
    default_name: String,
    contents: String,
    filter_name: String,
    extensions: Vec<String>,
) -> Result<Option<String>, String> {
    save_where_chosen(app, default_name, contents.into_bytes(), filter_name, extensions).await
}

/// The same for a picture, sent as base64.
#[tauri::command]
pub async fn save_png_file(app: tauri::AppHandle, default_name: String, png: String) -> Result<Option<String>, String> {
    let png = decode_png(&png)?;
    save_where_chosen(app, default_name, png, "PNG image".into(), vec!["png".into()]).await
}

async fn save_where_chosen(
    app: tauri::AppHandle,
    default_name: String,
    contents: Vec<u8>,
    filter_name: String,
    extensions: Vec<String>,
) -> Result<Option<String>, String> {
    let name = safe_name(&default_name)?;
    tauri::async_runtime::spawn_blocking(move || {
        let extensions: Vec<&str> = extensions
            .iter()
            .map(String::as_str)
            .filter(|e| !e.is_empty() && e.chars().all(|c| c.is_ascii_alphanumeric()))
            .collect();
        let mut dialog = app.dialog().file().set_file_name(&name);
        if !extensions.is_empty() {
            dialog = dialog.add_filter(&filter_name, &extensions);
        }
        let Some(chosen) = dialog.blocking_save_file() else {
            return Ok(None);
        };
        let path = chosen.into_path().map_err(|e| e.to_string())?;
        std::fs::write(&path, contents)
            .map_err(|e| format!("Could not save {}: {e}", path.display()))?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn decode_png(encoded: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    let png = base64::engine::general_purpose::STANDARD.decode(encoded).map_err(|e| e.to_string())?;
    if png.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok(png)
    } else {
        Err("The app drew no picture".into())
    }
}

/// Where an agent asked for a chart to go.
pub struct ChartFile {
    path: PathBuf,
    overwrite: bool,
}

impl ChartFile {
    /// Checked before the chart is drawn, so a mistake costs nothing.
    pub fn from_params(params: &Value) -> Result<Self, String> {
        let file = params["file"].as_str().ok_or("Give a file to save the chart to")?;
        let path = PathBuf::from(file);
        if !path.is_absolute() || !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("png")) {
            return Err("Give the file a full path ending in .png, such as /Users/you/Desktop/chart.png".into());
        }
        if !path.parent().is_some_and(Path::is_dir) {
            return Err(format!("There is no folder for {}", path.display()));
        }
        let chart = ChartFile { path, overwrite: params["overwrite"] == true };
        if !chart.overwrite && chart.path.exists() {
            return Err(chart.taken());
        }
        Ok(chart)
    }

    fn taken(&self) -> String {
        format!("{} already exists. Choose another name, or pass overwrite.", self.path.display())
    }

    /// Swap the picture in `drawn` for the file it was written to.
    pub fn save(&self, mut drawn: Value) -> Result<Value, String> {
        let png = drawn.as_object_mut().and_then(|o| o.remove("png"));
        let png = decode_png(png.as_ref().and_then(Value::as_str).unwrap_or_default())?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true);
        if self.overwrite {
            options.create(true).truncate(true);
        } else {
            options.create_new(true);
        }
        options.open(&self.path).and_then(|mut file| file.write_all(&png)).map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                self.taken()
            } else {
                format!("Could not save {}: {e}", self.path.display())
            }
        })?;
        drawn["file"] = Value::from(self.path.to_string_lossy());
        Ok(drawn)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_chart_goes_only_where_it_was_sent() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("chart.PNG");
        let png = "iVBORw0KGgo=";
        let to = |file: &Path, overwrite: bool| ChartFile::from_params(&json!({ "file": file, "overwrite": overwrite }));

        let first = to(&file, false).unwrap();
        let saved = first.save(json!({ "png": png, "width": 2 })).unwrap();
        assert_eq!(saved, json!({ "file": file, "width": 2 }));
        assert_eq!(std::fs::read(&file).unwrap(), b"\x89PNG\r\n\x1a\n");
        // Taken by the time it was drawn, and taken before.
        assert!(first.save(json!({ "png": png })).unwrap_err().contains("already exists"));
        assert!(to(&file, false).err().unwrap().contains("already exists"));
        to(&file, true).unwrap().save(json!({ "png": png })).unwrap();

        assert!(to(&file, true).unwrap().save(json!({ "png": "AAAA" })).is_err());
        for bad in [Path::new("chart.png"), &dir.path().join("chart.txt"), &dir.path().join("none/chart.png")] {
            assert!(to(bad, true).is_err(), "{}", bad.display());
        }
        assert!(ChartFile::from_params(&json!({})).is_err());
    }

    #[test]
    fn suggested_names_cannot_choose_a_directory() {
        assert_eq!(safe_name(" mappings.json ").unwrap(), "mappings.json");
        for bad in ["", "../x.json", "a/b.json", ".hidden", "a\\b.json"] {
            assert!(safe_name(bad).is_err(), "{bad}");
        }
    }
}
