//! Modelfiles (Ollama's format): what a chat needs from one. As lib/modelfile.js, which also says what is wrong with a file.

use serde_json::{json, Map, Value};

pub struct Base { pub ref_: String, pub gb: f64, /** FROM names a model on this machine, not a repository. */ pub local: bool }
pub struct Modelfile { pub name: Option<String>, pub bases: Vec<Base>, pub system: String, pub sampling: Map<String, Value> }

/// owner/repo or owner/repo:quant
pub fn is_ref(s: &str) -> bool {
    let word = |w: &str| !w.is_empty() && w.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c));
    s.split_once('/').is_some_and(|(owner, rest)| word(owner) && rest.split_once(':').map_or_else(|| word(rest), |(r, q)| word(r) && word(q)))
}

/// `"""more lines"""`, `"quoted"` or the rest of the line, the line after it, and whether it was closed.
fn value(lines: &[&str], i: usize, first: &str) -> (String, usize, bool) {
    let rest = first.trim_start();
    if let Some(after) = rest.strip_prefix("\"\"\"") {
        if let Some((text, _)) = after.split_once("\"\"\"") { return (text.into(), i + 1, true); }
        let mut out = vec![after];
        for (j, line) in lines.iter().enumerate().skip(i + 1) {
            if let Some((text, _)) = line.split_once("\"\"\"") {
                out.push(text);
                let all = out.join("\n");
                let all = all.strip_prefix('\n').unwrap_or(&all);
                return (all.strip_suffix('\n').unwrap_or(all).into(), j + 1, true);
            }
            out.push(line);
        }
        return (out.join("\n"), lines.len(), false);
    }
    let rest = rest.trim();
    (if rest.starts_with('"') { serde_json::from_str(rest).unwrap_or_else(|_| rest.into()) } else { rest.into() }, i + 1, true)
}

/// The first word, and what follows the space after it.
fn word(s: &str) -> (&str, &str) {
    let s = s.trim_start();
    s.split_once(char::is_whitespace).map_or((s, ""), |(a, b)| (a, b.trim_start()))
}

/// None when anything in it is wrong: the Node version then does not use the file either.
pub fn parse(text: &str) -> Option<Modelfile> {
    let (mut name, mut from, mut bases, mut system) = (None, None::<String>, Vec::new(), String::new());
    let mut set: Map<String, Value> = Map::new();
    let text = text.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let lines: Vec<&str> = text.split('\n').collect();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if let Some(comment) = line.trim().strip_prefix('#') {
            let comment = comment.trim_start();
            if comment.get(..9).is_some_and(|c| c.eq_ignore_ascii_case("arcflare:")) {
                let (key, val) = word(comment[9..].trim_end());
                if key.eq_ignore_ascii_case("name") && !val.is_empty() { name = Some(val.to_string()); }
                if key.eq_ignore_ascii_case("base") && !val.is_empty() { bases.push(base(val)?); }
            }
            i += 1;
            continue;
        }
        let (instruction, _) = word(line);
        if instruction.is_empty() { i += 1; continue; }
        let rest = &line.trim_start()[instruction.len()..];
        let mut next = i + 1;
        match instruction.to_ascii_uppercase().as_str() {
            "FROM" => {
                if from.is_some() || rest.trim().is_empty() { return None; }
                from = Some(rest.trim().to_string());
            }
            "SYSTEM" => {
                let closed;
                (system, next, closed) = value(&lines, i, rest);
                if !closed { return None; }
            }
            "PARAMETER" => {
                let (key, val) = word(rest);
                if val.is_empty() { return None; }
                let (key, (val, ..)) = (key.to_lowercase(), value(&lines, i, val));
                match key.as_str() {
                    "stop" => match set.get_mut("stop").and_then(Value::as_array_mut) {
                        Some(all) => all.push(val.into()),
                        None => { set.insert(key, json!([val])); }
                    },
                    "temperature" | "top_p" | "min_p" | "repeat_penalty" | "presence_penalty" | "frequency_penalty" | "top_k" | "seed" | "num_ctx" | "num_predict" => {
                        let n = val.trim().parse::<f64>().ok().filter(|n| n.is_finite())?;
                        if n.fract() != 0.0 && ["top_k", "seed", "num_ctx", "num_predict"].contains(&key.as_str()) { return None; }
                        set.insert(key, crate::gguf::number(n));
                    }
                    _ => {} // not one that ArcFlare uses
                }
            }
            "LICENSE" | "TEMPLATE" | "ADAPTER" => next = value(&lines, i, rest).1,
            "MESSAGE" => {
                let (role, said) = word(rest);
                if !["system", "user", "assistant"].contains(&role.to_lowercase().as_str()) { return None; }
                next = value(&lines, i, said).1;
            }
            _ => return None,
        }
        i = next;
    }
    let sampling = [("temperature", "temperature"), ("top_p", "top_p"), ("top_k", "top_k"), ("min_p", "min_p"), ("repeat_penalty", "repeat_penalty"),
        ("presence_penalty", "presence_penalty"), ("frequency_penalty", "frequency_penalty"), ("seed", "seed"), ("num_predict", "max_tokens"), ("stop", "stop")]
        .into_iter().filter_map(|(key, sent)| Some((sent.to_string(), set.get(key)?.clone()))).collect();
    let from = from?;
    if bases.is_empty() { bases.push(Base { local: !is_ref(&from), ref_: from, gb: 0.0 }); }
    Some(Modelfile { name, bases, system, sampling })
}

/// `<name> <owner/repo[:quant]> <N>GB <licence>`
fn base(line: &str) -> Option<Base> {
    let (_, rest) = word(line);
    let (ref_, rest) = word(rest);
    let digits = rest.find(|c: char| !c.is_ascii_digit() && c != '.')?;
    let unit = rest[digits..].trim_start();
    let gb = unit.get(..2)?.eq_ignore_ascii_case("gb") && unit[2..].chars().next().is_none_or(char::is_whitespace);
    (gb && is_ref(ref_)).then_some(Base { ref_: ref_.into(), gb: rest[..digits].parse().ok()?, local: false })
}
