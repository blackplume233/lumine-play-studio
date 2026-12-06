//! Independent Windows observation and recording process.

#[cfg(windows)]
#[path = "../obs/runtime.rs"]
mod runtime;

fn main() {
    #[cfg(windows)]
    let result = {
        let mut args = std::env::args_os().skip(1);
        match (args.next(), args.next()) {
            (None, None) => runtime::run(),
            (Some(option), None) if option == "--list-targets" => runtime::enumerate(),
            _ => Err("Usage: lumine-obs [--list-targets]".into()),
        }
    };
    #[cfg(not(windows))]
    let result: Result<(), String> = Err("lumine-obs requires Windows".into());

    if let Err(error) = result {
        eprintln!("lumine-obs: {error}");
        std::process::exit(1);
    }
}
