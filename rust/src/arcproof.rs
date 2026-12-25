//! ArcProof, ArcFlare's own language: what a model is told about it in a chat, when its compiler is on this computer. As lib/arcproof.js.

use crate::{home, read_json, request};
use std::fs;

/// The guide takes about 2,000 tokens. A model with less room than this needs it for the conversation.
const ROOM: u64 = 16384;

pub struct ArcProof { compiler: String, guide: String }

/// The compiler and its guide, unless they are not here or the skill "arcproof" is switched off.
pub fn active() -> Option<ArcProof> {
    let dir = home().join("arcproof");
    let compiler = dir.join("bin").join(if cfg!(windows) { "arcproof.exe" } else { "arcproof" });
    if !fs::metadata(&compiler).ok()?.is_file() { return None; }
    if read_json(&home().join("skills-off.json")).as_array().is_some_and(|off| off.iter().any(|n| n == "arcproof")) { return None; }
    let guide = String::from_utf8_lossy(&fs::read(dir.join("guide.md")).ok()?).replace("\r\n", "\n").trim().to_string();
    (!guide.is_empty()).then(|| ArcProof { compiler: compiler.to_string_lossy().into_owned(), guide })
}

/// What an Arc is told, or "". `message` is the request being answered.
pub fn for_arc(ctx: Option<u64>, message: &str) -> String { rule(include_str!("../../lib/arcproof/arc-chat.md"), ctx, message) }

/// What another model is told, or "".
pub fn for_chat(ctx: Option<u64>, message: &str) -> String { rule(include_str!("../../lib/arcproof/chat.md"), ctx, message) }

fn rule(text: &str, ctx: Option<u64>, message: &str) -> String {
    if ctx.is_some_and(|n| n > 0 && n < ROOM) { return String::new(); }
    let Some(on) = active() else { return String::new() };
    // A request that ArcProof is not for gets a short rule without the guide, which would pull a small model to ArcProof.
    if request::wants_other(message) { return include_str!("../../lib/arcproof/other.md").replace("\r\n", "\n").trim().into(); }
    let shown = if on.compiler.contains(char::is_whitespace) { format!("\"{}\"", on.compiler) } else { on.compiler };
    format!("{}\n\nThe ArcProof guide:\n\n{}", text.replace("\r\n", "\n").trim().replace("{compiler}", &shown), on.guide)
}

const OFFER: &str = "ArcFlare can write this in ArcProof, a language that proves a program before it runs. Get it with: arcflare arcproof (less than 2 MB)";

/// How to get ArcProof, said once per computer, at the first request for a new program where a compiler can be downloaded. As offer
/// in lib/arcproof.js, with the same mark in ArcFlare's folder.
pub fn offer(message: &str) -> Option<&'static str> {
    if !cfg!(all(target_os = "linux", target_arch = "x86_64")) || !request::asks_for_program(message) { return None; }
    let mark = home().join("arcproof-offered");
    if mark.exists() || home().join("arcproof").join("bin").join("arcproof").exists() { return None; }
    if read_json(&home().join("skills-off.json")).as_array().is_some_and(|off| off.iter().any(|n| n == "arcproof")) { return None; }
    fs::create_dir_all(home()).ok()?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    fs::write(mark, crate::serve::iso(now) + "\n").ok()?;
    Some(OFFER)
}
