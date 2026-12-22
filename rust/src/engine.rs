//! The llama-server ArcFlare runs: is it up, what has it loaded, stop it. As in lib/engine.js.

use crate::{fail, home, read_json, ui};
use serde_json::Value;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpStream};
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

/// The whole reply of the local server, with its head.
/// HTTP/1.0, so the reply ends when the server closes it.
fn fetch(port: u16, route: &str, timeout: Duration) -> std::io::Result<Vec<u8>> {
    // Windows tries a closed port for two seconds before it says so.
    let mut s = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), timeout.max(Duration::from_secs(4)))?;
    s.set_read_timeout(Some(timeout))?;
    s.set_write_timeout(Some(timeout))?;
    // In one piece: write! on a socket sends every part by itself, and a server may answer and close after the first.
    s.write_all(format!("GET {route} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").as_bytes())?;
    let mut reply = Vec::new();
    s.read_to_end(&mut reply)?;
    Ok(reply)
}

/// Who answers on this port, if anyone. Only a refused connection means that it is free.
pub fn port_holder(port: u16) -> Option<&'static str> {
    match fetch(port, "/", Duration::from_millis(1500)) {
        Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => None,
        Ok(reply) if String::from_utf8_lossy(&reply).to_lowercase().contains("ollama") => Some("Ollama"),
        _ => Some("another program"),
    }
}

/// A JSON page from the local server; None on any failure.
fn get(port: u16, route: &str, timeout: Duration) -> Option<Value> {
    let reply = fetch(port, route, timeout).ok()?;
    let split = reply.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&reply[..split]).ok()?.to_lowercase();
    let status: u16 = head.split(' ').nth(1)?.parse().ok()?;
    if status >= 400 { return None; }
    let body = &reply[split + 4..];
    // Not allowed in a reply to HTTP/1.0, but some servers do it.
    let chunked = head.lines().any(|l| l.starts_with("transfer-encoding:") && l.contains("chunked"));
    if chunked { serde_json::from_slice(&unchunk(body)?).ok() } else { serde_json::from_slice(body).ok() }
}

/// "5\r\nhello\r\n0\r\n\r\n" -> "hello"
fn unchunk(mut b: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line = b.windows(2).position(|w| w == b"\r\n")?;
        let size = usize::from_str_radix(std::str::from_utf8(&b[..line]).ok()?.split(';').next()?.trim(), 16).ok()?;
        if size == 0 { return Some(out); }
        b = &b[line + 2..];
        out.extend_from_slice(b.get(..size)?);
        b = b.get(size.checked_add(2)?..)?;
    }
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

/// Is `pid` still llama-server? After a crash or a restart, server.json can name a process that now belongs
/// to another program, which must not be killed.
fn owns(pid: u64, exe: &str) -> bool {
    if cfg!(target_os = "linux") {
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

pub fn stop() -> bool {
    let file = home().join("server.json");
    let run = read_json(&file);
    let Some(pid) = run["pid"].as_u64().filter(|&p| p > 0) else { return false };
    let default = if cfg!(windows) { "llama-server.exe" } else { "llama-server" };
    let exe = run["exe"].as_str().unwrap_or(default);
    let exe = exe.rsplit(if cfg!(windows) { &['/', '\\'][..] } else { &['/'][..] }).next().unwrap_or(default).to_lowercase();
    let ours = owns(pid, &exe);
    if ours {
        // An error means that it is gone already.
        #[cfg(windows)]
        let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output();
        #[cfg(unix)]
        if let Some(p) = i32::try_from(pid).ok().and_then(rustix::process::Pid::from_raw) {
            let _ = rustix::process::kill_process(p, rustix::process::Signal::TERM);
        }
    }
    let _ = std::fs::remove_file(file);
    ours
}

pub fn stop_message() -> String {
    if stop() { format!("  {} stopped\n", ui::green(ui::sym().ok)) } else { format!("  {}\n", ui::dim("nothing to stop")) }
}
