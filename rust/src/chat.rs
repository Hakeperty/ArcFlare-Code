//! `arcflare run <model>`: the chat. As repl in bin/arcflare.js.

use crate::http::{Answer, ANSWER};
use crate::models::{self, Model};
use crate::request::request_of;
use crate::{arcproof, ask, engine, fail, load, serve, ui};
use rustyline::{error::ReadlineError, DefaultEditor};
use serde_json::{json, Map, Value};
use std::fs;
use std::io::{BufRead, IsTerminal, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const HELP: &str = "  /clear start over · /save [file.md] keep this chat · Ctrl-C stop a reply\n  /rc remote control · /update · /report · /bye";

/// `arc` is the name of the Arc that the model runs as; its instructions (`system`) stay first and are never shown.
pub fn chat(cfg: &Value, exe: &Path, model: &Model, arc: Option<String>, system: &dyn Fn(Option<u64>, &str) -> Option<Value>, sampling: Map<String, Value>) {
    let port = engine::port(cfg);
    let (id, ctx) = prepare(cfg, exe, model);
    let on = arc.as_ref().map_or(String::new(), |name| format!("{} {} ", ui::accent(name), ui::dim("on")));
    println!("  {} {on}{} @ {} ctx\n", ui::green(ui::sym().ok), ui::accent(&id), ui::tokens(ctx as f64));
    let label = arc.unwrap_or_else(|| id.clone());
    println!("  {} {} {}\n", ui::dim("chatting with"), ui::accent(&label), ui::dim("— /help for commands · /bye to exit"));

    let mut editor = (std::io::stdin().is_terminal() && std::io::stdout().is_terminal())
        .then(|| DefaultEditor::new().unwrap_or_else(|e| fail(&format!("could not read from this terminal: {e}"))));
    if let Some(e) = &mut editor { e.set_helper(Some(())); } // without one the prompt has no colour
    if editor.is_some() {
        // Ctrl-C ends the reply being written. At the prompt the line editor gets it, and that leaves the chat.
        let _ = ctrlc::set_handler(|| {
            let mut answer = ANSWER.lock().unwrap();
            match &*answer {
                Answer::None => std::process::exit(130),
                Answer::Open(server) => { let _ = server.shutdown(std::net::Shutdown::Both); }
                Answer::Awaited | Answer::Stopped => {}
            }
            *answer = Answer::Stopped;
        });
    }

    // The instructions come first. What they say about ArcProof depends on the request being answered (request.rs).
    let mut history: Vec<Value> = system(Some(ctx), "").into_iter().collect();
    let kept = |history: &[Value]| history.first().is_some_and(|m| m["role"] == "system") as usize;
    while let Some(line) = next_line(&mut editor) {
        let line = line.trim();
        let (command, rest) = line.split_once(' ').unwrap_or((line, ""));
        match command {
            "" => continue,
            "/bye" | "/exit" | "/quit" if rest.is_empty() => break,
            "/help" if rest.is_empty() => println!("{}", ui::dim(HELP)),
            "/clear" if rest.is_empty() => { history.truncate(kept(&history)); println!("{}", ui::dim("  the model has forgotten this chat")); }
            "/save" => save(&history[kept(&history)..], &label, rest.trim()),
            "/rc" => println!("{}", ui::dim(&format!("  this chat cannot do that yet: arcflare run {} --rc", model.id))),
            "/update" | "/report" => println!("{}", ui::dim(&format!("  this chat cannot do that yet: arcflare {}", &command[1..]))),
            _ => {
                let asked: Vec<&str> = history.iter().filter(|m| m["role"] == "user").filter_map(|m| m["content"].as_str()).chain([line]).collect();
                let first = system(Some(ctx), request_of(&asked));
                history.splice(..kept(&history), first);
                if let Some(tip) = arcproof::offer(line) { println!("{}", ui::dim(&format!("  tip: {tip}"))); }
                reply(port, &id, &mut history, line, &sampling)
            }
        }
    }
}

/// Loads the model and tells how that goes. Gives back the name it is served under and its context.
fn prepare(cfg: &Value, exe: &Path, model: &Model) -> (String, u64) {
    let name = model.display_name();
    let mut spin: Option<ui::Spinner> = None;
    let (mut planned, mut retried) = (None, false);
    let loaded = load::load(cfg, exe, model, &mut |step| {
        let dot = ui::dim("·");
        let said = match step {
            load::Step::Loading(ctx) => {
                planned.get_or_insert(ctx);
                spin = Some(ui::Spinner::new(&format!("loading {name} @ {} ctx…", ui::tokens(ctx as f64))));
                return;
            }
            load::Step::Loaded(ctx, how) => format!("{} loaded at {} context{}{}", ui::green(ui::sym().ok), ui::accent(&ui::tokens(ctx as f64)),
                planned.filter(|&p| p > ctx).map_or(String::new(), |p| ui::dim(&format!("  (reduced from {} — device could not fit it)", ui::tokens(p as f64)))),
                match how {
                    load::How::Card => String::new(),
                    load::How::Streamed => ui::dim("\n  too big for the GPU: the rest is read from memory or the SSD, so replies are slower"),
                    load::How::Cpu { old_engine } => ui::dim("\n  part of the model runs on the CPU, so replies are slower")
                        + &if old_engine { ui::dim("\n  a newer llama.cpp can stream it from memory or the SSD: arcflare engine install") } else { String::new() },
                }),
            load::Step::NoStream => format!("{dot} could not stream it — loading it the usual way"),
            load::Step::SmallerBatch => format!("{dot} did not fit — retrying with a smaller batch, same context"),
            load::Step::OnCpu => format!("{dot} too big for the GPU — retrying with part of the model on the CPU"),
            load::Step::LessContext(ctx) => format!("{dot} did not fit — retrying at {}", ui::tokens(ctx as f64)),
        };
        retried = true;
        if let Some(s) = spin.take() { s.stop(&said); }
    });
    loaded.unwrap_or_else(|down| {
        // No spinner: it was the server that did not start, not the model that did not load.
        let loading = spin.is_some();
        if let Some(s) = spin { s.stop(&format!("{} {}", ui::red(ui::sym().fail), down.why.chars().take(120).collect::<String>())); }
        else if retried { println!("  {}", ui::red(&format!("✗ {}", down.why))); }
        if !down.log.is_empty() { println!("{}", ui::dim(&down.log)); }
        if loading { fail(&format!("could not load {name}: {}", down.why)) }
        if retried { std::process::exit(1) }
        fail(&down.why)
    })
}

/// What was typed, or None at the end: Ctrl-D, Ctrl-C at the prompt, or no more piped text.
fn next_line(editor: &mut Option<DefaultEditor>) -> Option<String> {
    let sign = "❯";
    if let Some(editor) = editor {
        return match editor.readline(&(format!("{sign} "), format!("{} ", ui::accent(sign)))) {
            Ok(line) => { let _ = editor.add_history_entry(line.as_str()); Some(line) }
            Err(ReadlineError::Eof | ReadlineError::Interrupted) => None,
            Err(e) => fail(&format!("could not read from this terminal: {e}")),
        };
    }
    ask::say(&format!("{} ", ui::accent(sign)));
    let mut line = Vec::new();
    match std::io::stdin().lock().read_until(b'\n', &mut line) {
        Ok(0) => None,
        Ok(_) => Some(String::from_utf8_lossy(&line).into_owned()),
        Err(e) => fail(&format!("could not read the piped text: {e}")),
    }
}

fn reply(port: u16, id: &str, history: &mut Vec<Value>, line: &str, sampling: &Map<String, Value>) {
    history.push(json!({ "role": "user", "content": line }));
    println!();
    let body = ask::request(id, history, sampling);
    let mut text = String::new();
    *ANSWER.lock().unwrap() = Answer::Awaited;
    let end = ask::stream(port, &body, &mut text, || println!("{}", ui::dim("  thinking")));
    let stopped = matches!(std::mem::replace(&mut *ANSWER.lock().unwrap(), Answer::None), Answer::Stopped);
    if let (Err(e), false) = (end, stopped) {
        println!("{}", ui::red(&format!("  request failed: {e}")));
        history.pop();
        return;
    }
    // What had arrived when it was stopped is the answer.
    if text.is_empty() { history.pop(); } else { history.push(json!({ "role": "assistant", "content": text })); }
    println!("\n");
}

fn save(history: &[Value], name: &str, file: &str) {
    if history.is_empty() { return println!("{}", ui::dim("  nothing to save yet")); }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    let file = if file.is_empty() { format!("arcflare-chat-{}.md", serve::iso(now)[..19].replace(':', "-")) } else { file.to_string() };
    let file = models::resolve(Path::new(&file));
    let text: Vec<String> = history.iter().map(|m| {
        format!("## {}\n\n{}\n", if m["role"] == "user" { "You" } else { name }, m["content"].as_str().unwrap_or_default().trim())
    }).collect();
    match fs::OpenOptions::new().write(true).create_new(true).open(&file).and_then(|mut f| f.write_all(text.join("\n").as_bytes())) {
        Ok(()) => println!("  {} saved to {}", ui::green(ui::sym().ok), file.display()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => println!("{}", ui::red(&format!("  not saved: {} already exists", file.display()))),
        Err(e) => println!("{}", ui::red(&format!("  not saved: {e}"))),
    }
}
