//! Windows session actuator for the Control JSONL worker.

#[cfg(windows)]
use lumine_play_studio_lib::native::enable_dpi_awareness;

#[cfg(windows)]
#[path = "../actuator/mod.rs"]
mod actuator;

#[cfg(windows)]
fn run_daemon() -> Result<(), String> {
    enable_dpi_awareness();
    actuator::run()
}

#[cfg(not(windows))]
fn run_daemon() -> Result<(), String> {
    Err("lumine-win 仅支持 Windows".to_string())
}

fn main() {
    if let Err(err) = run_daemon() {
        eprintln!("{err}");
        std::process::exit(1);
    }
}
