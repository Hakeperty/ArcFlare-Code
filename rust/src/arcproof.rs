//! ArcProof, ArcFlare's own language: what a model is told about it in a chat, when its compiler is on this computer. As lib/arcproof.js.

use crate::{home, read_json};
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

/// What an Arc is told, or "".
pub fn for_arc(ctx: Option<u64>) -> String { rule(include_str!("../../lib/arcproof/arc-chat.md"), ctx) }

/// What another model is told, or "".
pub fn for_chat(ctx: Option<u64>) -> String { rule(include_str!("../../lib/arcproof/chat.md"), ctx) }

fn rule(text: &str, ctx: Option<u64>) -> String {
    if ctx.is_some_and(|n| n > 0 && n < ROOM) { return String::new(); }
    let Some(on) = active() else { return String::new() };
    let shown = if on.compiler.contains(char::is_whitespace) { format!("\"{}\"", on.compiler) } else { on.compiler };
    format!("{}\n\nThe ArcProof guide:\n\n{}", text.replace("\r\n", "\n").trim().replace("{compiler}", &shown), on.guide)
}
