//! `arcflare serve`: start llama-server and leave it running. As in lib/serve.js and lib/engine.js.

use crate::backend::{self, SERVER};
use crate::{engine, env, fail, home, models, ui, user_home};
use serde_json::{json, Value};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Why the server is not running, with the end of its log when that says more.
pub struct Down { pub why: String, pub log: String }

/// The text for the terminal, or None when this is still the Node version's to do: LM Studio's copy of llama.cpp is
/// used, or there is none yet and it offers to download one.
pub fn serve(cfg: &Value, args: &[String]) -> Option<String> {
    let port = match args.iter().position(|a| a == "--port") {
        Some(i) => {
            let given = args.get(i + 1).map_or("", String::as_str);
            given.parse().ok().filter(|&p: &u16| p > 0).unwrap_or_else(|| fail(&format!("not a port: \"{given}\"")))
        }
        None => engine::port(cfg),
    };
    let exe = find_server(cfg).ok()??;
    let mut spin: Option<ui::Spinner> = None;
    let up = bring_up(cfg, &exe, port, args.iter().any(|a| a == "--restart"), &mut |seconds| {
        let text = format!("starting llama-server… {seconds}s");
        match &spin { Some(s) => s.update(text), None => spin = Some(ui::Spinner::new(&text)) }
    });
    match (up, spin) {
        (Ok(()), Some(s)) => s.stop(&format!("{} llama-server ready on {}", ui::green(ui::sym().ok), ui::accent(&format!("127.0.0.1:{port}")))),
        (Ok(()), None) => {}
        (Err(down), None) => fail(&down.why),
        (Err(down), Some(s)) => {
            s.stop(&ui::red(&format!("✗ {}", down.why)));
            if !down.log.is_empty() { println!("{}", ui::dim(&down.log)); }
            std::process::exit(1);
        }
    }
    Some(format!("  {} http://127.0.0.1:{port}/v1\n", ui::dim("OpenAI endpoint:")))
}

/// Sees to it that the server runs. `tick` gets the seconds waited, from the moment that it has to be started.
pub fn bring_up(cfg: &Value, exe: &Path, port: u16, restart: bool, tick: &mut dyn FnMut(f64)) -> Result<(), Down> {
    let down = |why: String| Down { why, log: String::new() };
    if !restart && engine::healthy(port) { return Ok(()); }
    let _lock = Lock::take(tick).map_err(down)?;
    if engine::healthy(port) {
        if !restart { return Ok(()); }
        engine::stop_and_wait();
        // A server that ArcFlare did not start is not ArcFlare's to stop: it stays, as in the Node version.
        if engine::healthy(port) { tick(0.0); return Ok(()); }
    } else if let Some(who) = engine::port_holder(port) {
        // It may be ArcFlare's own server that began to listen between the two questions: serve ran twice at once.
        if engine::healthy(port) { return Ok(()); }
        return Err(down(format!("port {port} is already in use by {who}, so llama-server cannot start on it. Either\n      {}, or\n      \
            keep both: set \"port\": {} in {}",
            if who == "Ollama" { "stop Ollama (quit it from its tray or menu bar icon; on Linux: sudo systemctl stop ollama)" } else { "stop that program" },
            u32::from(port) + 1, home().join("config.json").display())));
    }
    let (mut child, run) = start(cfg, exe, port).map_err(|e| down(format!("could not start {}: {e}", exe.display())))?;
    let t0 = Instant::now();
    tick(0.0);
    loop {
        let alive = matches!(child.try_wait(), Ok(None));
        if engine::healthy(port) {
            // Again, for when another that started at the same time wrote itself down and then did not get the port.
            if alive { let _ = engine::record(&run); }
            return Ok(());
        }
        if !alive || t0.elapsed() > Duration::from_secs(600) { return Err(Down { why: "llama-server did not come up".into(), log: log_tail(25) }); }
        tick(t0.elapsed().as_secs_f64().round());
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// One command starts a server at a time, of either version: see startLock in lib/serve.js. Dropping it lets the next one in.
struct Lock(PathBuf);

impl Lock {
    fn take(tick: &mut dyn FnMut(f64)) -> Result<Lock, String> {
        let file = home().join("serve.lock");
        let _ = fs::create_dir_all(home());
        let t0 = Instant::now();
        loop {
            match fs::OpenOptions::new().write(true).create_new(true).open(&file) {
                Ok(mut f) => { let _ = write!(f, "{}", std::process::id()); return Ok(Lock(file)); }
                Err(e) if e.kind() == ErrorKind::AlreadyExists || (cfg!(windows) && e.kind() == ErrorKind::PermissionDenied) => {}
                Err(e) => return Err(format!("could not write {}: {e}", file.display())),
            }
            let pid = fs::read_to_string(&file).ok().and_then(|p| p.trim().parse::<u32>().ok());
            let age = fs::metadata(&file).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).map_or(0, |a| a.as_secs());
            if age > if pid.is_some() { 660 } else { 5 } || pid.is_some_and(|p| !engine::alive(p)) { let _ = fs::remove_file(&file); continue; }
            if t0.elapsed() > Duration::from_secs(600) {
                return Err(format!("another arcflare command has been starting the server for 10 minutes. If none is running, delete {}", file.display()));
            }
            tick(t0.elapsed().as_secs_f64().round());
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        // Only its own: when starting took so long that the lock expired, it may be another's by now.
        if fs::read_to_string(&self.0).is_ok_and(|p| p == std::process::id().to_string()) { let _ = fs::remove_file(&self.0); }
    }
}

/// The last lines of server.log.
pub fn log_tail(n: usize) -> String {
    let text = fs::read(log_file()).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let lines: Vec<&str> = text.split('\n').map(|l| l.trim_end_matches('\r')).collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

fn log_file() -> PathBuf { home().join("server.log") }

/// llama-server: the one that was set, the chosen or best build, the one on PATH, or one in a usual place.
/// Err when LM Studio's copy is to be used, which is still the Node version's to find.
pub fn find_server(cfg: &Value) -> Result<Option<PathBuf>, ()> {
    let configured = cfg["llamaServer"].as_str().filter(|s| !s.is_empty());
    if configured == Some("lmstudio-runtime") { return Err(()); }
    if configured.is_none() && cfg.get("backend").is_some() {
        if let Some(build) = backend::choose(cfg) { return Ok(Some(build.server)); }
    }
    for set in [configured.map(String::from), env("ARCFLARE_LLAMA_SERVER")].into_iter().flatten() {
        let p = models::resolve(Path::new(&set));
        if p.is_file() { return Ok(Some(p)); }
        if p.join(SERVER).exists() { return Ok(Some(p.join(SERVER))); }
    }
    let user = user_home();
    let usual = ["llamacpp/vulkan", "llamacpp/cuda", "llamacpp/rocm", "llamacpp", "llama.cpp/build/bin"].map(|d| user.join(d));
    Ok(backend::on_path().or_else(|| {
        usual.into_iter().chain(["/usr/local/bin", "/opt/homebrew/bin"].map(PathBuf::from)).map(|d| d.join(SERVER)).find(|p| p.exists())
    }))
}

/// Starts it apart from this terminal, writing to server.log, and records it in server.json.
fn start(cfg: &Value, exe: &Path, port: u16) -> std::io::Result<(Child, Value)> {
    // llama-server's own defaults keep 8 GB of prompts and four models in memory.
    let (cache_mib, models_max, sleep_seconds) = match cfg["memoryProfile"].as_str() {
        Some("lean") => (512, 1, 300),
        Some("max") => (8192, 4, -1),
        _ => (2048, 1, 900),
    };
    let mut args: Vec<String> = ["--host", "127.0.0.1", "--port", &port.to_string()].map(String::from).into();
    let preset = home().join("models.ini");
    if preset.exists() { args.extend(["--models-preset".into(), preset.to_string_lossy().into_owned()]); }
    args.extend(["--fit", "on", "--jinja", "--cache-ram", &cache_mib.to_string(), "--models-max", &models_max.to_string(),
        "--sleep-idle-seconds", &sleep_seconds.to_string()].map(String::from));

    fs::create_dir_all(home())?;
    let mut out = fs::OpenOptions::new().create(true).append(true).open(log_file())?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    writeln!(out, "\n=== {} {} {}", iso(now), exe.display(), args.join(" "))?;

    let mut cmd = Command::new(exe);
    cmd.args(&args).stdin(Stdio::null()).stdout(out.try_clone()?).stderr(out.try_clone()?);
    // Where the models are. An LLAMA_CACHE that is set already goes along by itself.
    if env("LLAMA_CACHE").is_none() {
        let root = cfg["modelsRoot"].as_str().filter(|r| !r.is_empty()).map(PathBuf::from).or_else(|| models::roots().into_iter().next());
        if let Some(root) = root { cmd.env("LLAMA_CACHE", root); }
    }
    // No calls from websites (lib/engine.js says why), unless the user set which ones may.
    if env("LLAMA_ARG_CORS_ORIGINS").is_none() { cmd.env("LLAMA_ARG_CORS_ORIGINS", "localhost"); }
    detach(&mut cmd);
    let child = cmd.spawn().inspect_err(|e| { let _ = writeln!(out, "could not start {}: {e}", exe.display()); })?;
    let run = json!({ "pid": child.id(), "port": port, "exe": exe.to_string_lossy(), "args": args, "log": log_file().to_string_lossy(), "started": now });
    engine::record(&run)?;
    Ok((child, run))
}

/// Its own session, so that closing the terminal or Ctrl-C does not end the server.
#[cfg(unix)]
fn detach(cmd: &mut Command) {
    // SAFETY: setsid is one system call, which is allowed between fork and exec.
    unsafe { std::os::unix::process::CommandExt::pre_exec(cmd, || { rustix::process::setsid()?; Ok(()) }); }
}

#[cfg(windows)]
fn detach(cmd: &mut Command) {
    extern "system" {
        fn GetStdHandle(which: u32) -> *mut std::ffi::c_void;
        fn SetHandleInformation(handle: *mut std::ffi::c_void, mask: u32, flags: u32) -> i32;
    }
    // Otherwise the server also gets this program's own output, and `arcflare serve | more` never ends.
    // SAFETY: both calls take any value; a bad handle only makes the second one fail. 1 is HANDLE_FLAG_INHERIT.
    for which in [-10i32, -11, -12] { unsafe { SetHandleInformation(GetStdHandle(which as u32), 1, 0); } }
    // CREATE_NEW_PROCESS_GROUP and CREATE_NO_WINDOW
    std::os::windows::process::CommandExt::creation_flags(cmd, 0x200 | 0x0800_0000);
}

/// Milliseconds since 1970 -> "2026-12-22T00:45:12.173Z"
pub fn iso(ms: u64) -> String {
    let (day, s) = (ms / 86_400_000, ms / 1000 % 86_400);
    // Howard Hinnant's days-to-date method: years start in March, so that the leap day comes last.
    let z = day + 719_468;
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + z / 146_097 * 400 + u64::from(month <= 2);
    format!("{year:04}-{month:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", doy - (153 * mp + 2) / 5 + 1, s / 3600, s / 60 % 60, s % 60, ms % 1000)
}

#[cfg(test)]
mod tests {
    #[test]
    fn dates_are_written_as_javascript_does() {
        assert_eq!(super::iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(super::iso(1_709_210_096_007), "2024-02-29T12:34:56.007Z");
        assert_eq!(super::iso(1_798_761_599_999), "2026-12-31T23:59:59.999Z");
        assert_eq!(super::iso(1_798_761_600_000), "2027-01-01T00:00:00.000Z");
    }
}
