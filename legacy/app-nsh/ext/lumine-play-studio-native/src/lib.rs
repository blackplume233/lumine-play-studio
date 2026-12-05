use nsh_core::prelude::*;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};

#[native_module("lumine-play-studio-native")]
fn native(registry: &mut Registry) {
    registry.class::<Service>();
}

/// Owns one local UTF-8 JSONL subprocess connection.
#[class]
pub struct Service {
    child: Option<Child>,
    input: Option<ChildStdin>,
    output: Option<Receiver<String>>,
}

#[class]
impl Service {
    pub fn new() -> Self {
        Self { child: None, input: None, output: None }
    }

    /// Start a packaged service or use the explicitly configured development root.
    pub fn start(&mut self, name: String) -> String {
        if self.child.is_some() {
            return "服务已启动".into();
        }
        let root = std::env::var_os("LUMINE_STUDIO_ROOT").map(PathBuf::from).or_else(|| {
            std::env::current_exe().ok()?.parent().map(PathBuf::from)
        });
        let Some(root) = root else { return "无法确定应用目录".into() };
        let (runtime, script) = match name.as_str() {
            "session" => ("python", "services/session/main.py"),
            "planner" => ("node", "services/planner/main.mjs"),
            _ => return "未知服务".into(),
        };
        let bundled = root.join("runtime").join(format!("{runtime}.exe"));
        let executable = if bundled.is_file() { bundled } else { PathBuf::from(runtime) };
        let mut command = Command::new(executable);
        command.current_dir(&root).arg(root.join(script)).env("PYTHONUTF8", "1")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit());
        match command.spawn() {
            Ok(mut child) => {
                self.input = child.stdin.take();
                self.output = child.stdout.take().map(|stdout| {
                    let (tx, rx) = mpsc::sync_channel(128);
                    std::thread::spawn(move || {
                        for line in BufReader::new(stdout).lines() {
                            let Ok(line) = line else { break };
                            if tx.send(line).is_err() { break; }
                        }
                    });
                    rx
                });
                self.child = Some(child);
                String::new()
            }
            Err(error) => error.to_string(),
        }
    }

    pub fn send(&mut self, line: String) -> bool {
        if line.contains(['\n', '\r']) { return false; }
        self.input.as_mut().is_some_and(|input| writeln!(input, "{line}").is_ok())
    }

    pub fn receive(&self) -> String {
        self.output.as_ref().and_then(|output| output.try_recv().ok()).unwrap_or_default()
    }

    pub fn running(&mut self) -> bool {
        self.child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        self.input.take();
        self.output.take();
        if let Some(mut child) = self.child.take() {
            std::thread::spawn(move || { let _ = child.wait(); });
        }
    }
}
