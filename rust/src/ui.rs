//! Terminal output, the same as lib/ui.js draws it.

use crate::env;
use std::io::{IsTerminal, Write};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::Duration;

fn use_color() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| {
        let forced = std::env::var("FORCE_COLOR").is_ok_and(|v| v != "0" && v != "false");
        env("NO_COLOR").is_none() && (forced || std::io::stdout().is_terminal())
    })
}

fn wrap(code: &str, s: &str) -> String {
    if use_color() { format!("\x1b[{code}m{s}\x1b[0m") } else { s.to_string() }
}
pub fn accent(s: &str) -> String { wrap("38;5;214", s) }
pub fn green(s: &str) -> String { wrap("38;5;43", s) }
pub fn bold(s: &str) -> String { wrap("1", s) }
pub fn dim(s: &str) -> String { wrap("2", s) }
pub fn red(s: &str) -> String { wrap("38;5;203", s) }

pub struct Symbols { pub ok: &'static str, pub fail: &'static str, pub bar: &'static str }

/// The old Windows console has no check marks: it gets signs that every console font has.
pub fn sym() -> Symbols {
    let legacy = cfg!(windows) && std::io::stdout().is_terminal()
        && env("WT_SESSION").is_none() && env("TERM_PROGRAM").is_none() && env("ARCFLARE_UNICODE").is_none();
    if legacy { Symbols { ok: "√", fail: "x", bar: "-" } } else { Symbols { ok: "✓", fail: "✗", bar: "─" } }
}

/// Calls `each` with every printable character, or whole colour code (printable = false).
fn pieces<'a>(s: &'a str, mut each: impl FnMut(&'a str, bool) -> bool) {
    let mut i = 0;
    while i < s.len() {
        let rest = &s[i..];
        let code = rest.strip_prefix("\x1b[").and_then(|r| {
            let n = r.bytes().take_while(|b| b.is_ascii_digit() || *b == b';').count();
            (r.as_bytes().get(n) == Some(&b'm')).then_some(n + 3)
        });
        let n = code.unwrap_or_else(|| rest.chars().next().map_or(1, char::len_utf8));
        if !each(&rest[..n], code.is_none()) { return; }
        i += n;
    }
}

/// Printable width: colour codes take no space. Counted in UTF-16 units, as JavaScript does.
pub fn width(s: &str) -> usize {
    let mut w = 0;
    pieces(s, |p, printable| { if printable { w += p.encode_utf16().count(); } true });
    w
}

pub fn cols() -> usize {
    let real = if std::io::stdout().is_terminal() { terminal_size::terminal_size().map(|(w, _)| w.0 as usize) } else { None };
    real.filter(|&w| w > 0).unwrap_or(80).clamp(40, 100)
}

/// Cut to `n` columns, ending with an ellipsis.
fn trunc(s: &str, n: usize) -> String {
    if width(s) <= n { return s.to_string(); }
    let (mut out, mut w) = (String::new(), 0);
    pieces(s, |p, printable| {
        if printable {
            if w >= n - 1 { return false; }
            w += p.encode_utf16().count();
        }
        out.push_str(p);
        true
    });
    out.push('…');
    if use_color() { out.push_str("\x1b[0m"); }
    out
}

pub fn section(title: &str, right: &str) -> String {
    let bar = sym().bar;
    let left = format!("{} {} ", dim(&bar.repeat(2)), accent(&title.to_uppercase()));
    let tail = format!(" {}", dim(right));
    let fill = (cols() - 4).saturating_sub(width(&left) + width(&tail)).max(2);
    format!("  {left}{}{tail}", dim(&bar.repeat(fill)))
}

/// Aligned columns; the last one is left ragged and cut to the room there is.
pub fn table(rows: &[Vec<String>]) -> Vec<String> {
    let n = rows.first().map_or(0, Vec::len);
    let widths: Vec<usize> = (0..n).map(|i| rows.iter().map(|r| width(&r[i])).max().unwrap_or(0)).collect();
    rows.iter().map(|r| {
        let mut line = "  ".to_string();
        for i in 0..n - 1 {
            line.push_str(&r[i]);
            line.push_str(&" ".repeat(widths[i] + 2 - width(&r[i])));
        }
        let room = cols().saturating_sub(width(&line)).max(12);
        line + &trunc(&r[n - 1], room)
    }).collect()
}

/// JavaScript's Math.round.
pub fn round(n: f64) -> f64 { (n + 0.5).floor() }

/// JavaScript's toFixed(1): Rust rounds an exact half to even, JavaScript rounds it up.
pub fn fixed1(n: f64) -> String {
    let tie = (n * 4.0).fract() == 0.0 && (n * 4.0) % 2.0 == 1.0;
    if tie { format!("{:.1}", (n * 10.0).ceil() / 10.0) } else { format!("{n:.1}") }
}

pub fn bytes(n: u64) -> String {
    let (mut v, mut i) = (n as f64, 0);
    let units = ["B", "KB", "MB", "GB", "TB"];
    while v >= 1024.0 && i < 4 { v /= 1024.0; i += 1; }
    format!("{} {}", if i >= 3 { fixed1(v) } else { round(v).to_string() }, units[i])
}

pub fn tokens(n: f64) -> String {
    if n >= 1048576.0 { format!("{}M", round(n / 1048576.0)) }
    else if n >= 1024.0 { format!("{}K", round(n / 1024.0)) }
    else { n.to_string() }
}

/// One line that turns while something is busy. Written once where the output is not a terminal.
pub struct Spinner(Option<(Line, JoinHandle<()>)>);
/// What it says now; None makes it stop.
type Line = Arc<Mutex<Option<String>>>;

impl Spinner {
    pub fn new(label: &str) -> Self {
        if !std::io::stdout().is_terminal() {
            println!("  {label}");
            return Spinner(None);
        }
        let frames: &[&str] = if sym().bar == "-" { &["|", "/", "-", "\\"] } else { &["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] };
        let text = Arc::new(Mutex::new(Some(label.to_string())));
        let shared = text.clone();
        let turn = std::thread::spawn(move || {
            for frame in frames.iter().cycle() {
                let Some(text) = shared.lock().unwrap().clone() else { break };
                print!("\x1b[2K\x1b[1G  {} {}", accent(frame), trunc(&text, cols() - 6));
                let _ = std::io::stdout().flush();
                std::thread::sleep(Duration::from_millis(80));
            }
            print!("\x1b[2K\x1b[1G");
        });
        Spinner(Some((text, turn)))
    }
    pub fn update(&self, next: String) {
        if let Some((text, _)) = &self.0 { *text.lock().unwrap() = Some(next); }
    }
    pub fn stop(self, last: &str) {
        if let Some((text, turn)) = self.0 {
            *text.lock().unwrap() = None;
            let _ = turn.join();
        }
        println!("  {last}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_rounded_the_way_javascript_does() {
        assert_eq!(bytes(0), "0 B");
        assert_eq!(bytes(1024 + 512), "2 KB"); // (1.5).toFixed(0)
        assert_eq!(bytes(2048 + 512), "3 KB"); // (2.5).toFixed(0), not 2
        assert_eq!(bytes(9 << 28), "2.3 GB"); // (2.25).toFixed(1), not 2.2
        assert_eq!(bytes(1 << 30), "1.0 GB");
        assert_eq!(tokens(40960.0), "40K");
        assert_eq!(tokens(512.0), "512");
        assert_eq!(tokens(1048576.0), "1M");
    }

    #[test]
    fn colour_codes_take_no_width() {
        assert_eq!(width("\x1b[38;5;214mab\x1b[0m"), 2);
        assert_eq!(width("\x1b[xyz"), 5);
        assert_eq!(trunc("abcdef", 4), "abc…");
    }
}
