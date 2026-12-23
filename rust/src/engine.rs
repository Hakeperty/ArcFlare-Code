//! The llama-server ArcFlare runs: is it up, what has it loaded, stop it. As in lib/engine.js.

use crate::{fail, home, http, models, read_json, ui};
use serde_json::Value;
use std::io::Read;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

/// The configured port, or Ollama's, which existing tools already know.
pub fn port(cfg: &Value) -> u16 {
    let set = &cfg["port"];
    if set.is_null() || set == 0 || set == "" || set == false { return 11434; }
    let n = set.as_u64().or_else(|| set.as_str()?.trim().parse().ok());
    n.and_then(|p| u16::try_from(p).ok()).filter(|&p| p > 0).unwrap_or_else(|| {
        fail(&format!("not a port: {set}. Change \"port\" in {}", home().join("config.json").display()))
    })
}

fn fetch(port: u16, route: &str, timeout: Duration) -> std::io::Result<(u16, Vec<u8>)> {
    let mut reply = http::send(port, "GET", route, "", Some(timeout))?;
    let mut body = Vec::new();
    reply.read_to_end(&mut body)?;
    Ok((reply.status, body))
}

/// Who answers on this port, if anyone. Only a refused connection means that it is free.
pub fn port_holder(port: u16) -> Option<&'static str> {
    match fetch(port, "/", Duration::from_millis(1500)) {
        Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => None,
        Ok((_, body)) if String::from_utf8_lossy(&body).to_lowercase().contains("ollama") => Some("Ollama"),
        _ => Some("another program"),
    }
}

/// A JSON page from the local server; None on any failure.
fn get(port: u16, route: &str, timeout: Duration) -> Option<Value> {
    let (status, body) = fetch(port, route, timeout).ok()?;
    if status >= 400 { return None; }
    serde_json::from_slice(&body).ok()
}

pub fn healthy(port: u16) -> bool {
    get(port, "/health", Duration::from_millis(1500)).is_some_and(|h| h["status"] == "ok" || h["status"] == "no slot available")
}

pub fn status(port: u16) -> String {
    if !healthy(port) { return format!("  {}\n", ui::dim("not running")); }
    let run = read_json(&home().join("server.json"));
    let pid = run["pid"].as_u64().filter(|&p| p > 0).map_or(String::new(), |p| ui::dim(&format!("  pid {p}")));
    let mut out = format!("  {} llama-server on {}{pid}\n", ui::green("●"), ui::accent(&format!("127.0.0.1:{port}")));
    let served = get(port, "/v1/models", Duration::from_secs(4)).unwrap_or_default();
    for m in served["data"].as_array().into_iter().flatten() {
        out += &format!("    {} {}\n", ui::dim("·"), m["id"].as_str().unwrap_or("undefined"));
    }
    out
}

/// The name the running server gives this model file. It renames what models.ini says, so the file decides.
pub fn served_id(port: u16, file: &Path) -> Option<String> {
    let served = get(port, "/v1/models", Duration::from_secs(4))?;
    let entries: Vec<(&str, Vec<&str>)> = served["data"].as_array()?.iter().filter_map(|m| {
        Some((m["id"].as_str()?, m["status"]["args"].as_array().into_iter().flatten().filter_map(Value::as_str).collect()))
    }).collect();
    let low = |p: &Path| models::resolve(p).to_string_lossy().to_lowercase();
    let want = low(file);
    let exact = entries.iter().find(|(_, args)| {
        args.iter().skip_while(|a| **a != "--model").nth(1).is_some_and(|p| low(Path::new(p)) == want)
    });
    let name = file.file_name()?.to_string_lossy().to_lowercase();
    exact.or_else(|| entries.iter().find(|(_, args)| args.iter().any(|a| a.to_lowercase().ends_with(&name)))).map(|(id, _)| id.to_string())
}

/// The context that a running model was loaded with, when the server says it.
pub fn served_context(port: u16, id: &str) -> Option<u64> {
    let name: String = id.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
    get(port, &format!("/props?model={name}"), Duration::from_millis(1500))?["default_generation_settings"]["n_ctx"].as_u64().filter(|n| *n > 0)
}

/// Is `pid` still llama-server? After a crash or a restart, server.json can name a process that now belongs
/// to another program, which must not be killed.
fn owns(pid: u64, exe: &str) -> bool {
    if cfg!(target_os = "linux") {
        // One that ended but was not cleaned up by its parent yet has a name and no program.
        if std::fs::read_link(format!("/proc/{pid}/exe")).is_err() { return false; }
        // The kernel keeps only the first 15 characters of a name.
        return std::fs::read_to_string(format!("/proc/{pid}/comm")).is_ok_and(|n| exe.starts_with(&n.trim().to_lowercase()));
    }
    let out = if cfg!(windows) {
        Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"]).output()
    } else {
        Command::new("ps").args(["-p", &pid.to_string(), "-o", "comm="]).output()
    };
    let Ok(out) = out else { return true }; // no way to tell: go by server.json
    let out = String::from_utf8_lossy(&out.stdout).trim().to_lowercase();
    if cfg!(windows) { out.contains(&format!("\"{exe}\"")) }
    else { !out.is_empty() && exe.starts_with(out.rsplit('/').next().unwrap_or("")) }
}

/// The server that server.json names, if it still runs: its process number and program name.
fn recorded() -> Option<(u64, String)> {
    let run = read_json(&home().join("server.json"));
    let pid = run["pid"].as_u64().filter(|&p| p > 0)?;
    let default = if cfg!(windows) { "llama-server.exe" } else { "llama-server" };
    let exe = run["exe"].as_str().unwrap_or(default);
    let exe = exe.rsplit(if cfg!(windows) { &['/', '\\'][..] } else { &['/'][..] }).next().unwrap_or(default).to_lowercase();
    owns(pid, &exe).then_some((pid, exe))
}

/// Writes down the server that was started. Of two that start at once only one gets the port, and the other must
/// not take its place here: a record of a server that runs on this port stays.
pub fn record(run: &Value) -> std::io::Result<()> {
    let file = home().join("server.json");
    if read_json(&file)["port"] == run["port"] && recorded().is_some() { return Ok(()); }
    std::fs::write(file, serde_json::to_string_pretty(run)?)
}

/// Is there a program with this number?
pub fn alive(pid: u32) -> bool {
    #[cfg(unix)]
    return i32::try_from(pid).ok().and_then(rustix::process::Pid::from_raw)
        .is_some_and(|p| rustix::process::test_kill_process(p) != Err(rustix::io::Errno::SRCH));
    #[cfg(not(unix))]
    Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"]).output()
        .map_or(true, |o| String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\"")))
}

/// Stops it and waits until it is gone, because until then it holds the port.
pub fn stop_and_wait() {
    let Some((pid, exe)) = recorded() else { stop(); return };
    stop();
    for _ in 0..100 { if !owns(pid, &exe) { break; } std::thread::sleep(Duration::from_millis(100)); }
}

fn stop() -> bool {
    let ours = recorded();
    if let Some((pid, _)) = ours {
        // An error means that it is gone already.
        #[cfg(windows)]
        let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output();
        #[cfg(unix)]
        if let Some(p) = i32::try_from(pid).ok().and_then(rustix::process::Pid::from_raw) {
            let _ = rustix::process::kill_process(p, rustix::process::Signal::TERM);
        }
    }
    let _ = std::fs::remove_file(home().join("server.json"));
    ours.is_some()
}

pub fn stop_message() -> String {
    if stop() { format!("  {} stopped\n", ui::green(ui::sym().ok)) } else { format!("  {}\n", ui::dim("nothing to stop")) }
}
