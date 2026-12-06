#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() -> std::process::ExitCode {
    if std::env::args_os().nth(1).is_some_and(|arg| arg == "--headless") {
        return match lumine_play_studio_lib::run_headless() {
            Ok(status) => std::process::ExitCode::from(status.code().unwrap_or(1) as u8),
            Err(error) => {
                eprintln!("{error}");
                std::process::ExitCode::FAILURE
            }
        };
    }
    lumine_play_studio_lib::run();
    std::process::ExitCode::SUCCESS
}
