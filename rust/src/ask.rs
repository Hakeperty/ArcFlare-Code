//! `arcflare run`, and with a question: one answer, then the program ends. As askOnce in bin/arcflare.js.

use crate::{arcproof, arcs, chat, engine, fail, http, load, models, serve, ui};
use serde_json::{json, Map, Value};
use std::io::{BufRead, BufReader, IsTerminal, Read, Write};
use std::time::Duration;

/// False when it is still the Node version's to do: remote control, LM Studio's copy of llama.cpp, a chat before llama.cpp is
/// installed (it offers to), a name that no model here has, and an Arc whose instructions are to be fetched first or whose
/// model is not here.
pub fn run(cfg: &Value, args: &[String]) -> bool {
    if args.iter().any(|a| a == "--rc") { return false; }
    let mut args = args.to_vec();
    let arc = match arcs::asked(cfg, &mut args) {
        arcs::Asked::Node => return false,
        arcs::Asked::No => None,
        arcs::Asked::Yes(arc, by_name) => Some((arc, by_name)),
    };
    let (want, words) = match &args[..] { [_, want, words @ ..] => (Some(want), words), _ => (None, &[][..]) };
    if want.is_some_and(|w| w.starts_with('-')) || words.first().is_some_and(|w| w.starts_with('-')) { return false; }
    let port = engine::port(cfg);
    let all = models::discover();
    let model = match (&arc, want) {
        (Some((arc, by_name)), want) if *by_name || want.is_none() => arc.model(cfg, &all),
        (_, Some(want)) => models::find(&all, want),
        _ => None,
    };
    let Some(model) = model else { return false };
    let arc = arc.map(|(arc, _)| arc);
    let system = |ctx: Option<u64>, message: &str| match &arc { Some(a) => a.instructions(ctx, message), None => Some(arcproof::for_chat(ctx, message)).filter(|t| !t.is_empty()) }
        .map(|text| json!({ "role": "system", "content": text }));
    let sampling = arc.as_ref().map(|a| a.sampling(model)).unwrap_or_default();
    // Node says which engine a Strata or Basalt file needs.
    if model.file.extension().is_some_and(|e| e.eq_ignore_ascii_case("basalt") || e.eq_ignore_ascii_case("strata")) { return false; }
    let Ok(server) = serve::find_server(cfg) else { return false };
    if words.is_empty() {
        let Some(exe) = server else { return false };
        chat::chat(cfg, &exe, model, arc.as_ref().map(|a| a.name.clone()), &system, sampling);
        return true;
    }

    let mut question = words.join(" ");
    let piped = piped();
    if !piped.trim().is_empty() { question = format!("{question}\n\n{}", piped.trim()); }
    // A model the running server already has is used as it is: a script asking ten questions loads it once.
    let served = if engine::healthy(port) { engine::served_id(port, &model.file) } else { None };
    let (id, ctx) = served.map(|id| { let ctx = arcproof::active().and_then(|_| engine::served_context(port, &id)); (id, ctx) }).unwrap_or_else(|| {
        note(&format!("loading {}", model.display_name()));
        let Some(exe) = server else { fail("llama.cpp isn't installed: run arcflare engine install") };
        let (id, ctx) = load::load(cfg, &exe, model, &mut |_| {}).unwrap_or_else(|down| {
            if !down.log.is_empty() { eprintln!("{}", down.log); }
            fail(&format!("could not load {}: {}", model.display_name(), down.why))
        });
        (id, Some(ctx))
    });
    let messages: Vec<Value> = system(ctx, &question).into_iter().chain([json!({ "role": "user", "content": question })]).collect();
    let body = request(&id, &messages, &sampling);
    let mut answer = String::new();
    match stream(port, &body, &mut answer, || note("thinking")) {
        Ok(()) if !answer.trim().is_empty() => say("\n"),
        Ok(()) => fail("the model gave no answer"),
        Err(e) => fail(&format!("request failed: {e}")),
    }
    true
}

pub fn request(id: &str, messages: &[Value], sampling: &Map<String, Value>) -> String {
    let mut body = json!({ "model": id, "messages": messages, "stream": true });
    for (k, v) in sampling { body[k] = v.clone(); }
    body.to_string()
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
