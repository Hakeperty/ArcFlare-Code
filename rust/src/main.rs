//! ArcFlare in Rust, moved over one command at a time (rust/README.md has the plan).
//! What is not here yet goes to the Node version, so every command works from the first day.

mod arcproof;
mod arcs;
mod ask;
mod backend;
mod chat;
mod engine;
mod gguf;
mod http;
mod load;
mod modelfile;
mod models;
mod net;
mod pull;
mod request;
mod serve;
mod ui;

use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    let args: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    let cfg = read_json(&home().join("config.json"));
    // With LM Studio, Strata or Basalt as the engine these are still the Node version's.
    let other = ["lmstudio", "strata", "basalt"].iter().any(|e| cfg["engine"] == *e);
    // Help, and answers as JSON, are still the Node version's.
    if args.iter().skip(1).any(|a| a == "--help" || a == "-h" || a == "--json") { node() }
    match args.first().map(String::as_str) {
        Some("ls" | "list" | "models") => print(&models::list(&models::discover())),
        Some("pull") => if !pull::pull(&cfg, &args) { node() },
        Some("ps" | "status") if !other => print(&engine::status(engine::port(&cfg))),
        Some("stop") if !other => print(engine::stop_message().as_str()),
        Some("run") if !other => if !ask::run(&cfg, &args) { node() },
        Some("serve") if !other => match serve::serve(&cfg, &args) {
            Some(text) => print(&text),
            None => node(),
        },
        _ => node(),
    }
}

/// Written in one go. `arcflare ls | head -1` closes the pipe early, which is not an error.
fn print(text: &str) {
    if let Err(e) = std::io::stdout().write_all(text.as_bytes()) {
        if e.kind() != std::io::ErrorKind::BrokenPipe { std::process::exit(1) }
    }
}

/// Hand the whole command line, untouched, to bin/arcflare.js.
fn node() -> ! {
    let exe = std::env::current_exe().map(|exe| exe.canonicalize().unwrap_or(exe)).unwrap_or_default();
    // `arcflare rust` puts this program in a folder of its own, and writes down where the rest is.
    let known = read_json(&exe.with_file_name("node.json"));
    let known = |key: &str| known[key].as_str().map(PathBuf::from).filter(|p| p.is_file());
    let script = known("script").or_else(|| exe.ancestors().map(|d| d.join("bin").join("arcflare.js")).find(|p| p.is_file()));
    let Some(script) = script else { fail("the rest of ArcFlare (bin/arcflare.js) was not found. `arcflare rust` puts that right") };
    // Windows' long-path form (\\?\C:\... or \\?\UNC\server\...) is not a path Node accepts for a script.
    let script = script.to_string_lossy();
    let script = match script.strip_prefix(r"\\?\UNC\") {
        Some(rest) => format!(r"\\{rest}"),
        None => script.trim_start_matches(r"\\?\").to_string(),
    };
    let mut cmd = Command::new(known("node").unwrap_or_else(|| "node".into()));
    cmd.arg(script).args(std::env::args_os().skip(1));
    #[cfg(unix)]
    let error = std::os::unix::process::CommandExt::exec(&mut cmd); // only returns if it could not start
    #[cfg(not(unix))]
    let error = match cmd.status() {
        Ok(s) => std::process::exit(s.code().unwrap_or(1)),
        Err(e) => e,
    };
    fail(&if error.kind() == std::io::ErrorKind::NotFound {
        "this command still needs Node.js 18 or later: https://nodejs.org".to_string()
    } else {
        format!("could not start Node.js: {error}")
    })
}

pub fn fail(msg: &str) -> ! {
    eprintln!("  {} {msg}", ui::red(ui::sym().fail));
    std::process::exit(1)
}

/// An environment variable, where empty counts as not set (as in the Node version).
pub fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

pub fn user_home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}

/// ArcFlare's own folder.
pub fn home() -> PathBuf {
    env("ARCFLARE_HOME").map(PathBuf::from).unwrap_or_else(|| user_home().join(".arcflare"))
}

/// A JSON file, or null when it is missing or broken.
pub fn read_json(path: &Path) -> Value {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
}
