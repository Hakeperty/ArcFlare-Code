//! `arcflare run`, and with a question: one answer, then the program ends. As askOnce in bin/arcflare.js.

use crate::{chat, engine, fail, home, http, load, models, serve, ui};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, IsTerminal, Read, Write};
use std::time::Duration;

/// False when it is still the Node version's to do: ArcFlare's own models (Arcs), LM Studio's copy of llama.cpp,
/// a chat before llama.cpp is installed (it offers to), and a name that no model here has.
pub fn run(cfg: &Value, args: &[String]) -> bool {
    let [_, want, words @ ..] = args else { return false };
    if want.starts_with('-') || words.first().is_some_and(|w| w.starts_with('-')) { return false; }
    // An option anywhere, an Arc by name or as the standing choice, or one of the user's own.
    if args.iter().any(|a| ["--arc", "--no-arc", "--rc"].contains(&a.as_str())) || cfg["arc"].as_str().is_some_and(|a| !a.is_empty())
        || want.to_lowercase().starts_with("arc") || own_arc(want) { return false; }
    let port = engine::port(cfg);
    let all = models::discover();
    let Some(model) = models::find(&all, want) else { return false };
    // Node says which engine a Strata or Basalt file needs.
    if model.file.extension().is_some_and(|e| e.eq_ignore_ascii_case("basalt") || e.eq_ignore_ascii_case("strata")) { return false; }
    let Ok(server) = serve::find_server(cfg) else { return false };
    if words.is_empty() {
        let Some(exe) = server else { return false };
        chat::chat(cfg, &exe, model);
        return true;
    }

    let mut question = words.join(" ");
    let piped = piped();
    if !piped.trim().is_empty() { question = format!("{question}\n\n{}", piped.trim()); }
    // A model the running server already has is used as it is: a script asking ten questions loads it once.
    let served = if engine::healthy(port) { engine::served_id(port, &model.file) } else { None };
    let id = served.unwrap_or_else(|| {
        note(&format!("loading {}", model.display_name()));
        let Some(exe) = server else { fail("llama.cpp isn't installed: run arcflare engine install") };
        load::load(cfg, &exe, model, &mut |_| {}).unwrap_or_else(|down| {
            if !down.log.is_empty() { eprintln!("{}", down.log); }
            fail(&format!("could not load {}: {}", model.display_name(), down.why))
        }).0
    });
    let body = json!({ "model": id, "messages": [{ "role": "user", "content": question }], "stream": true }).to_string();
    let mut answer = String::new();
    match stream(port, &body, &mut answer, || note("thinking")) {
        Ok(()) if !answer.trim().is_empty() => say("\n"),
        Ok(()) => fail("the model gave no answer"),
        Err(e) => fail(&format!("request failed: {e}")),
    }
    true
}

/// Is this a model the user made with `arcflare create`?
fn own_arc(want: &str) -> bool {
    let file = format!("{}.modelfile", want.trim().to_lowercase());
    std::fs::read_dir(home().join("arcs")).into_iter().flatten().flatten().any(|e| e.file_name().to_string_lossy().to_lowercase() == file)
}

/// For the person at the terminal; never part of the answer.
fn note(text: &str) {
    if std::io::stderr().is_terminal() { eprintln!("  {}", ui::dim(text)); }
}

fn piped() -> String {
    if std::io::stdin().is_terminal() { return String::new(); }
    // A program that starts this one and leaves its input open would wait for ever: say so.
    let (done, waiting) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        if waiting.recv_timeout(Duration::from_secs(3)) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
            eprintln!("  waiting for the piped text to end (nothing to pipe? add < /dev/null)");
        }
    });
    let mut text = Vec::new();
    if let Err(e) = std::io::stdin().read_to_end(&mut text) { fail(&format!("could not read the piped text: {e}")) }
    drop(done);
    String::from_utf8_lossy(&text).into_owned()
}

/// Prints the answer as it arrives, and adds it to `answer`. `on_think` runs once, when the model starts by thinking.
pub fn stream(port: u16, body: &str, answer: &mut String, on_think: impl FnOnce()) -> Result<(), String> {
    let mut reply = http::send(port, "POST", "/v1/chat/completions", body, None).map_err(|e| e.to_string())?;
    let said = |j: &Value| match &j["error"] {
        Value::Null => None,
        e => Some(e["message"].as_str().or(e.as_str()).map_or_else(|| e.to_string(), String::from)),
    };
    if reply.status >= 400 {
        // An error is JSON, not a stream.
        let mut text = Vec::new();
        reply.read_to_end(&mut text).map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&text);
        let why = serde_json::from_str(&text).ok().and_then(|j| said(&j)).unwrap_or_else(|| text.trim().chars().take(300).collect());
        return Err(format!("HTTP {}{}{why}", reply.status, if why.is_empty() { "" } else { ": " }));
    }
    let mut on_think = Some(on_think);
    for line in BufReader::new(reply).split(b'\n') {
        let line = line.map_err(|e| e.to_string())?;
        let Some(data) = line.strip_prefix(b"data:") else { continue };
        let Ok(j) = serde_json::from_slice::<Value>(data) else { continue }; // [DONE]
        if let Some(why) = said(&j) { return Err(why); }
        let delta = &j["choices"][0]["delta"];
        if delta["reasoning_content"].as_str().is_some_and(|t| !t.is_empty()) {
            if let Some(tell) = on_think.take() { tell(); }
        }
        if let Some(text) = delta["content"].as_str() {
            say(text);
            answer.push_str(text);
        }
    }
    Ok(())
}

/// Shown at once, not when a line is full. When nobody reads on (`| head -1`), stop asking.
pub fn say(text: &str) {
    let mut out = std::io::stdout();
    if out.write_all(text.as_bytes()).and_then(|()| out.flush()).is_err() { std::process::exit(0) }
}
