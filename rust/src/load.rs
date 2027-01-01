//! Loading a model into llama-server: how much context fits, the settings, and giving things up until it does.
//! As in lib/serve.js, which has the measurements behind the numbers.

use crate::models::Model;
use crate::serve::{self, Down};
use crate::{backend, engine, http, ui};
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

/// llama.cpp's own batch size: what is left when a model does not fit with the larger one.
const SMALL_BATCH: u64 = 512;
const SMALLEST_CONTEXT: u64 = 8192;

/// Bytes the cache grows by for each token of context, or None when the header does not say enough.
fn cache_bytes_per_token(meta: &Value, bits: f64) -> Option<f64> {
    let num = |k: &str| meta[k].as_f64().filter(|&n| n != 0.0);
    let per_layer: Vec<f64> = meta["kvPerLayer"].as_array().into_iter().flatten().filter_map(Value::as_f64).collect();
    let real = num("nLayer")? - num("nextnLayers").unwrap_or(0.0);
    let layers = if !per_layer.is_empty() { per_layer.iter().filter(|&&h| h != 0.0).count() as f64 }
        else if let Some(every) = num("fullAttnInterval").filter(|&n| n > 1.0) { (real / every).floor() }
        else { real };
    if layers == 0.0 { return None; }
    let bytes = bits / 8.0;
    if let Some(rank) = num("kvLoraRank") { return Some(ui::round(layers * (rank + num("qkRopeHeadDim").unwrap_or(0.0)) * bytes)); }
    let (dim, heads) = (num("headDimK")? + num("headDimV").unwrap_or(0.0), num("kvHeads")?);
    Some(ui::round(if per_layer.is_empty() { layers * heads * dim * bytes } else { per_layer.iter().sum::<f64>() * dim * bytes }))
}

/// The most context that fits next to the weights, and how its cache is stored.
fn best_context(m: &Model, budget: f64) -> (u64, &'static str) {
    let trained = m.meta["trainCtx"].as_f64().filter(|&n| n > 0.0).unwrap_or(32768.0);
    let spare = (budget - m.size as f64 - 1.5e9).max(0.0);
    let fits = |ctx: f64, bits| cache_bytes_per_token(&m.meta, bits).filter(|&b| b != 0.0).is_none_or(|b| b * ctx <= spare);
    // The full size with the faster cache, then with the smaller cache, then less.
    if fits(trained, 16.0) { return (trained as u64, "f16"); }
    if fits(trained, 8.5) { return (trained as u64, "q8_0"); }
    let less = [131072.0, 65536.0, 32768.0, 16384.0].into_iter().find(|&c| c < trained && fits(c, 16.0));
    (less.unwrap_or(16384.0) as u64, "f16")
}

/// models.ini: the settings llama-server loads this model with.
fn settings(cfg: &Value, m: &Model, ctx: u64, cache: &str, batch: Option<u64>, gpu_layers: &str, stream: bool) -> String {
    let mut out = format!("version = 1\n\n[*]\nn-gpu-layers = 99\nflash-attn = on\n\n[{}]\nmodel = {}\nc = {ctx}\ncache-type-k = {cache}\n\
        cache-type-v = {cache}\nn-gpu-layers = {gpu_layers}\nflash-attn = on\nparallel = 1\n{}jinja = true\n{}", m.id, m.file.display(),
        batch.map_or(String::new(), |b| format!("ub = {b}\nb = {}\n", b.max(2048))), if stream { "moe-cache-fit = true\n" } else { "" });
    if let Some(p) = &m.mmproj { out += &format!("mmproj = {}\n", p.display()); }
    if let Some(p) = &m.mtp { out += &format!("model-draft = {}\nspec-type = draft-mtp\n", p.display()); }
    else if m.meta["nextnLayers"].as_f64().is_some_and(|n| n > 0.0) { out += "spec-type = draft-mtp\n"; }
    else if cfg["spec"] != "off" {
        out += "spec-type = ngram-simple,ngram-mod\n";
        if m.meta.is_object() && m.meta["expertCount"].as_f64().is_none_or(|n| n == 0.0) { out += "spec-ngram-mod-n-min = 16\n"; }
    }
    out
}

/// Makes the server load the model now, so that a failure shows here and not at the first question.
fn warm_up(port: u16, id: &str) -> Result<(), String> {
    let body = json!({ "model": id, "messages": [{ "role": "user", "content": "hi" }], "max_tokens": 1 }).to_string();
    let mut reply = http::send(port, "POST", "/v1/chat/completions", &body, Some(Duration::from_secs(900))).map_err(|e| e.to_string())?;
    let mut text = Vec::new();
    reply.read_to_end(&mut text).map_err(|e| e.to_string())?;
    if reply.status < 400 { return Ok(()); }
    let why = serde_json::from_slice::<Value>(&text).ok().and_then(|j| j["error"]["message"].as_str().map(String::from))
        .unwrap_or_else(|| String::from_utf8_lossy(&text).chars().take(300).collect());
    // The server only says that it failed; the reason is in its log.
    let log = serve::log_tail(60);
    let reason = log.lines().find_map(|l| {
        let low = l.to_ascii_lowercase();
        let part = |what: &str, to_end: bool| low.find(what).map(|i| (i, &l[i..if to_end { l.len() } else { i + what.len() }]));
        [part("erroroutofdevicememory", false), part("out of device memory", false), part("failed to allocate", true)].into_iter().flatten().min_by_key(|(i, _)| *i)
    });
    Err(reason.map_or(why.clone(), |(_, r)| format!("{why} ({r})")))
}

/// Where the model went: all on the card, part on the processor (and whether a newer llama.cpp could stream it), or streamed.
pub enum How { Card, Cpu { old_engine: bool }, Streamed }

/// How loading goes. A failure is not among them: that is what load gives back.
pub enum Step { Loading(u64), Loaded(u64, How), NoStream, SmallerBatch, LessContext(u64), OnCpu }

/// Loads the model with as much context as fits, and gives back the name it is served under and its context.
/// Free memory is an estimate, so this tries: first a smaller batch, then half the context, then part of the
/// model on the processor. After arcflare stream on, a mixture-of-experts model whose weights are too big is streamed instead.
pub fn load(cfg: &Value, exe: &Path, m: &Model, on: &mut dyn FnMut(Step)) -> Result<(String, u64), Down> {
    let port = engine::port(cfg);
    // What ArcFlare's own server holds is about to be free.
    if engine::healthy(port) { engine::stop_and_wait(); std::thread::sleep(Duration::from_millis(1200)); }
    let (free, card) = backend::free_bytes(cfg);
    let (mut ctx, cache) = best_context(m, free);
    // As streaming() in lib/serve.js.
    let too_big = cfg["stream"] == "on" && m.meta["expertCount"].as_f64().is_some_and(|n| n > 0.0) && card.is_some_and(|free| m.size as f64 > free - 1.5e9);
    let mut stream = too_big && backend::says(exe, "--help", "--moe-cache-fit");
    let old_engine = too_big && !stream;
    let ubatch = cfg["ubatch"].as_f64().or_else(|| cfg["ubatch"].as_str()?.trim().parse().ok());
    let chosen = !cfg["ubatch"].is_null();
    let mut batch = ubatch.filter(|n| n.is_finite() && *n >= 64.0).map_or(2048, |n| n as u64);
    let mut gpu_layers = "99";
    loop {
        fs::create_dir_all(crate::home()).and_then(|()| fs::write(crate::home().join("models.ini"), settings(cfg, m, ctx, cache, (chosen || !stream).then_some(batch), gpu_layers, stream)))
            .map_err(|e| Down { why: format!("could not write models.ini: {e}"), log: String::new() })?;
        serve::bring_up(cfg, exe, port, true, &mut |_| {})?;
        let id = engine::served_id(port, &m.file).unwrap_or_else(|| m.id.clone());
        on(Step::Loading(ctx));
        let Err(why) = warm_up(port, &id) else {
            on(Step::Loaded(ctx, if stream { How::Streamed } else if gpu_layers != "99" { How::Cpu { old_engine } } else { How::Card }));
            return Ok((id, ctx))
        };
        if stream { stream = false; on(Step::NoStream); continue; }
        let low = why.to_lowercase();
        let full = ["out of device memory", "outofdevice", "failed to load", "alloc"].iter().any(|w| low.contains(w));
        if !full || (ctx <= SMALLEST_CONTEXT && gpu_layers != "99") { return Err(Down { why, log: serve::log_tail(12) }); }
        if batch > SMALL_BATCH { batch = SMALL_BATCH; on(Step::SmallerBatch); }
        else if ctx <= SMALLEST_CONTEXT { gpu_layers = "auto"; on(Step::OnCpu); } // llama.cpp then keeps on the card what fits
        else { ctx = (ctx / 2 / 1024 * 1024).max(SMALLEST_CONTEXT); on(Step::LessContext(ctx)); }
    }
}
