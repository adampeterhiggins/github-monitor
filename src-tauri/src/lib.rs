mod agent;
mod backup;
mod line_ownership;
mod save_file;

/// The binary's entry point: a command line when given a command, otherwise the app.
pub fn main() {
    let context = tauri::generate_context!();
    let args: Vec<String> = std::env::args_os().map(|a| a.to_string_lossy().into_owned()).collect();
    if agent::cli::wants(&args) {
        let version = context.package_info().version.to_string();
        std::process::exit(agent::cli::run(&context.config().identifier, &version, &args));
    }
    run(context);
}

fn run(context: tauri::Context) {
    tauri::Builder::default()
        .manage(agent::bridge::AgentState::default())
        .manage(line_ownership::ScanControl::default())
        .invoke_handler(tauri::generate_handler![
            line_ownership::prepare_line_ownership,
            line_ownership::line_ownership_account_samples,
            line_ownership::sync_line_ownership,
            line_ownership::advance_line_ownership_history,
            line_ownership::cancel_line_ownership,
            line_ownership::line_ownership_breakdown,
            save_file::save_text_file,
            save_file::save_png_file,
            backup::backup_export_path,
            backup::save_backup,
            backup::open_backup,
            backup::discard_backup,
            backup::stage_restore,
            agent::bridge::agent_ready,
            agent::bridge::agent_respond,
            agent::bridge::agent_info,
            agent::bridge::agent_install_command,
            agent::bridge::agent_clients,
            agent::bridge::agent_set_connected,
        ])
        // Before the page loads, so a staged restore is in place before the SQL
        // plugin opens the database.
        .setup(|app| {
            backup::apply_pending_restore_for(app.handle());
            agent::bridge::start(app.handle());
            Ok(())
        })
        .plugin(tauri_plugin_opener::init())
        // Used only from Rust, by save_file: the page never chooses a path.
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_sql::Builder::new().build())
        // Updates are driven entirely from TypeScript: the plugin's JS `check()`
        // and `downloadAndInstall()` both accept request headers, which is what
        // lets a private repository serve the manifest and binary.
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Needed to relaunch after an update is installed.
        .plugin(tauri_plugin_process::init())
        .run(context)
        .expect("error while running tauri application");
}
