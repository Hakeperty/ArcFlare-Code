//! Which llama.cpp build to use, and how much memory its device has free. As in lib/backend.js.
//! A build made for a graphics card is not always able to use it, so each one is asked.

use crate::{env, home, models, read_json, user_home};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const SERVER: &str = if cfg!(windows) { "llama-server.exe" } else { "llama-server" };
const CLI: &str = if cfg!(windows) { "llama-cli.exe" } else { "llama-cli" };
const PREFERENCE: [&str; 8] = ["cuda", "hip", "rocm", "vulkan", "sycl", "metal", "opencl", "cpu"];
const MIB: f64 = 1024.0 * 1024.0;

pub struct Build { id: String, kind: &'static str, dir: PathBuf, pub server: PathBuf, found: Value }

impl Build {
    fn ok(&self) -> bool { self.found["ok"] == true }
    fn mib(&self, what: &str) -> Option<f64> { self.found["devices"][0][what].as_f64() }
}

fn kind_of(dir: &Path) -> &'static str {
    let name = dir.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
    let by_name = [("rocm", "rocm"), ("hip", "rocm"), ("cuda", "cuda"), ("vulkan", "vulkan"), ("sycl", "sycl"), ("metal", "metal"), ("opencl", "opencl"), ("cpu", "cpu")];
    if let Some((_, kind)) = by_name.iter().find(|(part, _)| name.contains(part)) { return kind; }
    let files: Vec<String> = models::entries(dir).into_iter().map(|(n, _)| n.to_lowercase()).collect();
    let by_library = [("ggml-hip", "rocm"), ("amdhip", "rocm"), ("ggml-cuda", "cuda"), ("cudart", "cuda"), ("ggml-vulkan", "vulkan"),
        ("ggml-sycl", "sycl"), ("ggml-metal", "metal"), ("ggml-opencl", "opencl")];
    by_library.iter().find(|(part, _)| files.iter().any(|f| f.contains(part))).map_or("cpu", |(_, kind)| kind)
}

/// The first llama-server on PATH.
pub fn on_path() -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path).filter(|d| d.is_absolute()).map(|d| d.join(SERVER)).find(|p| {
        #[cfg(unix)]
        return fs::metadata(p).is_ok_and(|m| m.is_file() && std::os::unix::fs::PermissionsExt::mode(&m.permissions()) & 0o111 != 0);
        #[cfg(not(unix))]
        return p.is_file();
    })
}

fn folders() -> Vec<PathBuf> {
    let user = user_home();
    let mut all: Vec<PathBuf> = env("ARCFLARE_LLAMA_DIR").map(PathBuf::from).into_iter().collect();
    // Links are left out, as in the Node version.
    let inside = |d: &Path| models::entries(d).into_iter().filter(|(_, p)| fs::symlink_metadata(p).is_ok_and(|m| m.is_dir()));
    for base in [user.join("llamacpp"), user.join("llama.cpp"), home().join("engine"), user.join(".arcflare").join("engines"),
        "/usr/local/lib/llama.cpp".into(), "/opt/llama.cpp".into()] {
        all.push(base.clone());
        for (_, sub) in inside(&base) {
            all.push(sub.clone());
            // The Linux and macOS downloads unpack into one more folder (llama-<tag>/).
            all.extend(inside(&sub).filter(|(name, _)| name.starts_with("llama-")).map(|(_, p)| p));
        }
    }
    all.push(user.join("llama.cpp").join("build").join("bin"));
    all.extend(on_path().and_then(|p| Some(p.parent()?.to_path_buf())));
    models::existing(all.into_iter(), Path::exists)
}

/// Runs a program and gives back whether it went well, and what it wrote. None when it is not there or takes too long.
fn output(cmd: &mut Command, limit: Duration) -> Result<(Option<i32>, String, String), String> {
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(cmd, 0x0800_0000); // no console window (CREATE_NO_WINDOW)
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| e.to_string())?;
    // Read apart: a program that fills one pipe while nobody reads it would never end.
    fn all(mut from: impl Read + Send + 'static) -> std::thread::JoinHandle<String> {
        std::thread::spawn(move || { let mut b = Vec::new(); let _ = from.read_to_end(&mut b); String::from_utf8_lossy(&b).into_owned() })
    }
    let (out, err) = (all(child.stdout.take().unwrap()), all(child.stderr.take().unwrap()));
    let t0 = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if t0.elapsed() < limit => std::thread::sleep(Duration::from_millis(5)),
            _ => { let _ = child.kill(); let _ = child.wait(); return Err("it took too long".into()); }
        }
    };
    Ok((status.code(), out.join().unwrap_or_default(), err.join().unwrap_or_default()))
}

/// "  Vulkan0: AMD Radeon 890M (RADV) (46522 MiB, 45000 MiB free)"
fn device(line: &str) -> Option<Value> {
    let line = line.trim();
    let first = line.split_whitespace().next()?;
    let (handle, _) = first.rsplit_once(':').filter(|(h, _)| !h.is_empty())?;
    let (name, memory) = line[handle.len() + 1..].rsplit_once('(')?;
    let (total, free) = memory.strip_suffix("MiB free)")?.split_once("MiB,")?;
    let name = name.trim();
    if name.is_empty() { return None; }
    Some(json!({ "handle": handle, "name": name, "totalMiB": total.trim().parse::<u64>().ok()?, "freeMiB": free.trim().parse::<u64>().ok()? }))
}

fn probe(dir: &Path) -> Value {
    let cli = dir.join(CLI);
    let exe = if cli.exists() { cli } else { dir.join(SERVER) };
    // In its own folder: Windows loads libraries from there, and another build's would answer for this one.
    let ran = output(Command::new(exe).arg("--list-devices").current_dir(dir), Duration::from_secs(25));
    let (error, text) = match ran {
        Ok((Some(0), out, err)) => (Value::Null, format!("{out}\n{err}")),
        Ok((code, out, err)) => (json!(format!("exit {}", code.map_or("null".into(), |c| c.to_string()))), format!("{out}\n{err}")),
        Err(e) => (json!(e), "\n".into()),
    };
    let devices: Vec<Value> = text.lines().filter_map(device).collect();
    let silent = devices.is_empty() && error.is_null();
    json!({
        "ok": !devices.is_empty(),
        "devices": devices,
        "error": error,
        "note": silent.then_some("build loads but enumerates no device (driver or runtime)"),
        "raw": text.trim().lines().take(6).collect::<Vec<_>>().join("\n"),
    })
}

/// Every build here, the best first. What they answered is kept in backends.json, which the Node version shares.
fn survey() -> Vec<Build> {
    let file = home().join("backends.json");
    let mut cache = match read_json(&file) { Value::Object(m) => m, _ => Map::new() };
    let mut out: Vec<Build> = folders().into_iter().filter(|d| d.join(SERVER).exists()).map(|dir| {
        let server = dir.join(SERVER);
        let mtime = fs::metadata(&server).map_or(0.0, |m| models::mtime_ms(&m));
        // shortcut: 1 time in 500 Node prints the last digit otherwise and each version asks for itself; round it in both if that ever matters.
        let key = format!("{}:{mtime}", server.display());
        let found = cache.entry(key).or_insert(Value::Null);
        if found.is_null() { *found = probe(&dir); }
        let kind = kind_of(&dir);
        Build { id: format!("{kind}:{}", dir.file_name().unwrap_or_default().to_string_lossy()), kind, server, found: found.clone(), dir }
    }).collect();
    let _ = fs::create_dir_all(home());
    let _ = serde_json::to_string_pretty(&cache).map(|text| fs::write(file, text));
    let rank = |b: &Build| PREFERENCE.iter().position(|k| *k == b.kind).unwrap_or(99);
    out.sort_by_key(|b| (!b.ok(), rank(b), std::cmp::Reverse(b.mib("totalMiB").unwrap_or(0.0) as u64)));
    out
}

/// The build to use: the one that was asked for, or the best that sees a device.
pub fn choose(cfg: &Value) -> Option<Build> {
    let mut all = survey();
    let at = cfg["backend"].as_str().filter(|b| !b.is_empty()).and_then(|want| {
        all.iter().position(|b| b.id == want || b.dir == Path::new(want)).or_else(|| all.iter().position(|b| b.kind == want && b.ok()))
    }).or_else(|| all.iter().position(Build::ok)).unwrap_or(0);
    (at < all.len()).then(|| all.swap_remove(at))
}

/// Whether the device is a graphics card with memory of its own. The same rule as isCard() in lib/backend.js (only
/// names that are certainly a card); test/gpu-names.json holds the names both are tested with.
fn card(name: &str) -> bool {
    const ARC: &[&str] = &["a310", "a350m", "a370m", "a380", "a530m", "a550m", "a570m", "a580", "a730m", "a750", "a770", "a770m", "b570", "b580"];
    const ARC_PRO: &[&str] = &["b50", "b60", "b65", "b70"];
    const INSTINCT: &[&str] = &["mi50", "mi60", "mi100", "mi210", "mi250", "mi250x", "mi300x", "mi325x", "mi350x", "mi355x"]; // MI300A shares
    let n = name.to_ascii_lowercase().replace("(tm)", "").replace("(r)", "");
    let words: Vec<&str> = n.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).collect();
    let digit = |w: &str| w.starts_with(|c: char| c.is_ascii_digit());
    if words.contains(&"quadro") { return true; }
    words.iter().enumerate().any(|(i, &word)| {
        let next = words.get(i + 1).copied().unwrap_or("");
        let prev = if i == 0 { "" } else { words[i - 1] };
        match word {
            "geforce" => ["rtx", "gtx", "gt"].contains(&next) || next.strip_prefix("mx").is_some_and(|d| !d.is_empty() && d.bytes().all(|c| c.is_ascii_digit())),
            "rtx" => next == "pro" || digit(next.strip_prefix('a').unwrap_or(next)),
            "tesla" => next.starts_with(|c: char| c.is_ascii_lowercase()) && digit(&next[1..]),
            "instinct" => INSTINCT.contains(&next),
            "rx" => {
                let d: String = next.chars().take_while(char::is_ascii_digit).collect();
                prev == "radeon" && (d.len() == 4 || (d.len() == 3 && (d.starts_with('4') || d.starts_with('5')) && d.ends_with('0')))
            }
            "arc" => ARC.contains(&next),
            "pro" if next.strip_prefix('w').is_some_and(digit) => prev == "radeon",
            "pro" => prev == "arc" && ARC_PRO.contains(&next),
            _ => false,
        }
    })
}

/// Whether the build that is used has its device's memory to itself.
pub fn own_memory(cfg: &Value) -> bool {
    choose(cfg).is_some_and(|b| b.found["devices"][0]["name"].as_str().is_some_and(card))
}

/// Bytes of memory to plan a model with.
pub fn free_bytes(cfg: &Value) -> f64 { Some(free_now(cfg)).filter(|&n| n > 0.0).unwrap_or_else(free_memory) }

/// Free bytes on the card, 0 when it is full, or of the computer when there is no card to ask. llama.cpp's own figure does not drop when another program uses the card,
/// so what the system says is in use counts too.
pub fn free_now(cfg: &Value) -> f64 {
    let build = choose(cfg);
    let mib = |what| build.as_ref().and_then(|b| b.mib(what)).map(|n| n * MIB);
    let (total, free) = (mib("totalMiB"), mib("freeMiB"));
    let planned = match (total, used_bytes(total)) {
        (Some(total), Some(used)) => Some(free.unwrap_or(total).min(total - used).max(0.0)),
        _ => free,
    };
    planned.unwrap_or_else(free_memory)
}

fn ask(program: &str, args: &[&str]) -> Option<String> {
    output(Command::new(program).args(args), Duration::from_secs(15)).ok().filter(|(code, ..)| *code == Some(0)).map(|(_, out, _)| out)
}

/// Device memory in use by all programs, where something on this system can tell.
fn used_bytes(total: Option<f64>) -> Option<f64> {
    if cfg!(windows) {
        let sum = ask("powershell", &["-NoProfile", "-Command", "(Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage' -ErrorAction SilentlyContinue)\
            .CounterSamples | Measure-Object -Property CookedValue -Sum | Select-Object -ExpandProperty Sum"]).unwrap_or_default();
        // No answer, or no PowerShell, is JavaScript's Number(""): nothing in use.
        return if sum.trim().is_empty() { Some(0.0) } else { sum.trim().parse().ok().filter(|n| *n >= 0.0) };
    }
    if let Some(mib) = ask("nvidia-smi", &["--query-gpu=memory.used", "--format=csv,noheader,nounits"]).and_then(|t| t.lines().next()?.trim().parse::<f64>().ok()) {
        return Some(mib * MIB);
    }
    if cfg!(target_os = "linux") {
        if let Some(n) = amd_used(Path::new("/sys"), total) { return Some(n); }
    }
    if let Some(text) = ask("rocm-smi", &["--showmemuse", "--csv"]) {
        let number = |l: &str| l.trim_end().rsplit(|c: char| !c.is_ascii_digit()).next().and_then(|d| d.parse().ok());
        if let Some(n) = text.lines().find_map(number) { return Some(n); }
    }
    if cfg!(target_os = "linux") { drm_used(Path::new("/proc")) } else { None }
}

/// AMD on Linux: the driver says it in /sys. A card inside the processor lives mostly in shared memory (GTT), so
/// that counts when the total is clearly more than the card's own.
fn amd_used(sys: &Path, total: Option<f64>) -> Option<f64> {
    let number = |f: PathBuf| fs::read_to_string(f).ok()?.trim().parse::<f64>().ok();
    let cards = models::entries(&sys.join("class").join("drm")).into_iter()
        .filter(|(n, _)| n.strip_prefix("card").is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit())));
    let mut best: Option<[f64; 4]> = None;
    for (_, card) in cards {
        let get = |what: &str| number(card.join("device").join(format!("mem_info_{what}")));
        let (Some(vram), Some(vram_used)) = (get("vram_total"), get("vram_used")) else { continue };
        let row = [vram, vram_used, get("gtt_total").unwrap_or(0.0), get("gtt_used").unwrap_or(0.0)];
        // Of several cards, the largest is the one a model is loaded on.
        if best.is_none_or(|b| row[0] + row[2] > b[0] + b[2]) { best = Some(row); }
    }
    let [vram, used, gtt, gtt_used] = best?;
    let shared = total.map_or(gtt > vram * 4.0, |t| t > vram * 1.3);
    Some(if shared { used + gtt_used } else { used })
}

/// Intel and others on Linux: the kernel lists what each program holds on the card. Each one is counted once.
fn drm_used(proc: &Path) -> Option<f64> {
    let (mut seen, mut total) = (HashSet::new(), None);
    for (pid, dir) in models::entries(proc) {
        if !pid.bytes().all(|b| b.is_ascii_digit()) { continue; }
        for (fd, link) in models::entries(&dir.join("fd")) {
            let Ok(target) = fs::read_link(link) else { continue };
            let target = target.to_string_lossy();
            let Some(node) = target.rsplit_once("/dev/dri/").map(|(_, n)| n) else { continue };
            let card = node.strip_prefix("card").or_else(|| node.strip_prefix("renderD"));
            if !card.is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit())) { continue; }
            let Ok(text) = fs::read_to_string(dir.join("fdinfo").join(fd)) else { continue };
            let field = |name: &str| text.lines().find_map(|l| l.strip_prefix(name)).map(|v| v.trim().to_string());
            let Some(id) = field("drm-client-id:") else { continue };
            if !seen.insert((field("drm-pdev:"), id)) { continue; }
            // What is resident where the driver says so, otherwise what was asked for.
            let sum = |kind: &str| text.lines().filter_map(|l| {
                let (_, value) = l.strip_prefix(kind)?.split_once(':')?;
                let mut parts = value.split_whitespace();
                let n: f64 = parts.next()?.parse().ok()?;
                Some(n * match parts.next().unwrap_or("").to_lowercase().as_str() { "kib" => 1024.0, "mib" => MIB, "gib" => MIB * 1024.0, _ => 1.0 })
            }).reduce(|a, b| a + b);
            if let Some(n) = sum("drm-resident-").or_else(|| sum("drm-total-")).or_else(|| sum("drm-memory-")) { total = Some(total.unwrap_or(0.0) + n); }
        }
    }
    total
}

/// The computer's own free memory, for when no build sees a device.
#[cfg(target_os = "linux")]
fn free_memory() -> f64 {
    let text = fs::read_to_string("/proc/meminfo").unwrap_or_default();
    text.lines().find_map(|l| l.strip_prefix("MemAvailable:")?.trim().strip_suffix("kB")?.trim().parse::<f64>().ok()).unwrap_or(0.0) * 1024.0
}

#[cfg(all(unix, not(target_os = "linux")))]
fn free_memory() -> f64 {
    let text = ask("vm_stat", &[]).unwrap_or_default();
    let number = |after: &str| text.split_once(after)?.1.trim_start().split(|c: char| !c.is_ascii_digit()).next()?.parse::<f64>().ok();
    number("page size of").unwrap_or(4096.0) * number("Pages free:").unwrap_or(0.0)
}

#[cfg(windows)]
fn free_memory() -> f64 {
    #[repr(C)]
    #[derive(Default)]
    struct Status { length: u32, load: u32, total: u64, available: u64, rest: [u64; 5] }
    extern "system" { fn GlobalMemoryStatusEx(status: *mut Status) -> i32; }
    let mut s = Status { length: std::mem::size_of::<Status>() as u32, ..Default::default() };
    // SAFETY: the struct is the one Windows documents (MEMORYSTATUSEX), with its size filled in.
    if unsafe { GlobalMemoryStatusEx(&mut s) } == 0 { 0.0 } else { s.available as f64 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_line_is_read_with_brackets_in_the_name() {
        let d = device("  Vulkan0: AMD Radeon 890M (RADV STRIX) (46522 MiB, 45000 MiB free)").unwrap();
        assert_eq!(d, json!({ "handle": "Vulkan0", "name": "AMD Radeon 890M (RADV STRIX)", "totalMiB": 46522, "freeMiB": 45000 }));
        for bad in ["Available devices:", "CUDA0: x (12 MiB)", ": x (1 MiB, 1 MiB free)", "a b: x (1 MiB, 1 MiB free)", ""] { assert_eq!(device(bad), None, "{bad}"); }
    }

    #[test]
    fn only_a_card_has_memory_of_its_own() {
        let names: Value = serde_json::from_str(include_str!("../../test/gpu-names.json")).unwrap();
        for (kind, own) in [("card", true), ("shared", false)] {
            for name in names[kind].as_array().unwrap() { assert_eq!(card(name.as_str().unwrap()), own, "{name}"); }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn memory_in_use_is_read_from_the_drivers() {
        let root = std::env::temp_dir().join(format!("arcflare-mem-{}", std::process::id()));
        let put = |file: &str, text: &str| { let p = root.join(file); fs::create_dir_all(p.parent().unwrap()).unwrap(); fs::write(p, text).unwrap(); };
        for (what, n) in [("vram_total", "1000"), ("vram_used", "100"), ("gtt_total", "9000"), ("gtt_used", "500")] { put(&format!("class/drm/card1/device/mem_info_{what}"), n); }
        put("class/drm/card1-DP-1/device/mem_info_vram_total", "99999");
        assert_eq!(amd_used(&root, Some(10_000.0)), Some(600.0)); // shared memory
        assert_eq!(amd_used(&root, Some(1000.0)), Some(100.0)); // a card with its own
        for (pid, fd, id) in [("10", "3", "7"), ("10", "4", "7"), ("11", "3", "8")] {
            put(&format!("p/{pid}/fdinfo/{fd}"), &format!("drm-pdev:\t0000:00:02.0\ndrm-client-id:\t{id}\ndrm-total-system0:\t900 KiB\ndrm-resident-system0:\t2 KiB\n"));
            fs::create_dir_all(root.join(format!("p/{pid}/fd"))).unwrap();
            std::os::unix::fs::symlink("/dev/dri/renderD128", root.join(format!("p/{pid}/fd/{fd}"))).unwrap();
        }
        assert_eq!(drm_used(&root.join("p")), Some(4096.0)); // one client twice, another once
        fs::remove_dir_all(root).unwrap();
        assert!(free_memory() > 1e6);
    }
}
