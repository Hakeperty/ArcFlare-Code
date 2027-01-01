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

/// Values the sparse-attention index keeps for each token and layer: INDEX_ROWS and indexValues in lib/gguf.js.
fn index_values(meta: &Value) -> f64 {
    let dim = meta["indexerDim"].as_f64().unwrap_or(0.0);
    if dim == 0.0 { return 0.0; }
    dim * match meta["arch"].as_str().unwrap_or("") {
        "minimax-m3" => return dim + meta["headDimV"].as_f64().unwrap_or(0.0),
        "qwen4exp" | "hy_v4_flash" => 2.0,
        "deepseek32" | "deepseek4" | "deepseek41" | "glm-dsa" | "mistral-large4" | "hy_v4" | "dots3note" | "kimi-k31" | "nemochonk" => 1.0,
        _ => 3.0, // glm5-next, and any architecture not read yet
    }
}

/// Bytes the cache grows by for each token of context, or None when the header does not say enough.
/// As kvBytesPerToken in lib/gguf.js, which says what each part is.
fn cache_bytes_per_token(meta: &Value, bits: f64) -> Option<f64> {
    let num = |k: &str| meta[k].as_f64().filter(|&n| n != 0.0);
    let all: Vec<f64> = meta["kvPerLayer"].as_array().into_iter().flatten().filter_map(Value::as_f64).collect();
    let nextn = num("nextnLayers").unwrap_or(0.0);
    let real = num("nLayer")? - nextn;
    let per_layer = &all[..all.len().min(real.max(0.0) as usize)];
    let layers = if !all.is_empty() { per_layer.iter().filter(|&&h| h != 0.0).count() as f64 }
        else if let Some(every) = num("fullAttnInterval").filter(|&n| n > 1.0) { (real / every).floor() }
        else { real };
    if layers == 0.0 { return None; }
    let bytes = bits / 8.0;
    let index = layers * index_values(meta) * bytes;
    let lora = num("kvLoraRank");
    let dim = || Some(num("headDimK")? + num("headDimV").unwrap_or(0.0));
    let each = match lora { Some(rank) => rank + num("qkRopeHeadDim").unwrap_or(0.0), None => num("kvHeads")? * dim()? };
    let draft = nextn * (each + index_values(meta)) * 2.0; // the draft head's own cache, at f16
    let values = if lora.is_none() && !all.is_empty() { per_layer.iter().sum::<f64>() * dim()? } else { layers * each };
    Some(ui::round(values * bytes + index + draft))
}

/// What of a model has to fit in the memory that is planned against: gpuBytes in lib/serve.js.
fn gpu_bytes(cfg: &Value, m: &Model) -> f64 {
    let table = m.meta["cpuTableBytes"].as_f64().unwrap_or(0.0);
    if table == 0.0 || !backend::own_memory(cfg) { return m.size as f64; }
    let extra: u64 = [&m.mmproj, &m.mtp].into_iter().flatten().filter_map(|f| fs::metadata(f).ok()).map(|s| s.len()).sum();
    (m.size + extra) as f64 - table
}

/// The most context that fits next to the weights, and how its cache is stored.
fn best_context(m: &Model, size: f64, budget: f64) -> (u64, &'static str) {
    let trained = m.meta["trainCtx"].as_f64().filter(|&n| n > 0.0).unwrap_or(32768.0);
    let spare = (budget - size - 1.5e9).max(0.0);
    let fits = |ctx: f64, bits| cache_bytes_per_token(&m.meta, bits).filter(|&b| b != 0.0).is_none_or(|b| b * ctx <= spare);
    // The full size with the faster cache, then with the smaller cache, then less.
    if fits(trained, 16.0) { return (trained as u64, "f16"); }
    if fits(trained, 8.5) { return (trained as u64, "q8_0"); }
    let less = [131072.0, 65536.0, 32768.0, 16384.0].into_iter().find(|&c| c < trained && fits(c, 16.0));
    (less.unwrap_or(16384.0) as u64, "f16")
}

/// models.ini: the settings llama-server loads this model with.
fn settings(cfg: &Value, m: &Model, ctx: u64, cache: &str, batch: u64, gpu_layers: &str) -> String {
    let mut out = format!("version = 1\n\n[*]\nn-gpu-layers = 99\nflash-attn = on\n\n[{}]\nmodel = {}\nc = {ctx}\ncache-type-k = {cache}\n\
        cache-type-v = {cache}\nn-gpu-layers = {gpu_layers}\nflash-attn = on\nparallel = 1\nub = {batch}\nb = {}\njinja = true\n", m.id, m.file.display(), batch.max(2048));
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

/// How loading goes. A failure is not among them: that is what load gives back.
pub enum Step { Loading(u64), Loaded(u64, bool), SmallerBatch, LessContext(u64), OnCpu }

/// Loads the model with as much context as fits, and gives back the name it is served under and its context.
/// Free memory is an estimate, so this tries: first a smaller batch, then half the context, then part of the
/// model on the processor.
pub fn load(cfg: &Value, exe: &Path, m: &Model, on: &mut dyn FnMut(Step)) -> Result<(String, u64), Down> {
    let port = engine::port(cfg);
    // What ArcFlare's own server holds is about to be free.
    if engine::healthy(port) { engine::stop_and_wait(); std::thread::sleep(Duration::from_millis(1200)); }
    let (mut ctx, cache) = best_context(m, gpu_bytes(cfg, m), backend::free_bytes(cfg));
    let ubatch = cfg["ubatch"].as_f64().or_else(|| cfg["ubatch"].as_str()?.trim().parse().ok());
    let mut batch = ubatch.filter(|n| n.is_finite() && *n >= 64.0).map_or(2048, |n| n as u64);
    let mut gpu_layers = "99";
    loop {
        fs::create_dir_all(crate::home()).and_then(|()| fs::write(crate::home().join("models.ini"), settings(cfg, m, ctx, cache, batch, gpu_layers)))
            .map_err(|e| Down { why: format!("could not write models.ini: {e}"), log: String::new() })?;
        serve::bring_up(cfg, exe, port, true, &mut |_| {})?;
        let id = engine::served_id(port, &m.file).unwrap_or_else(|| m.id.clone());
        on(Step::Loading(ctx));
        let Err(why) = warm_up(port, &id) else { on(Step::Loaded(ctx, gpu_layers != "99")); return Ok((id, ctx)) };
        let low = why.to_lowercase();
        let full = ["out of device memory", "outofdevice", "failed to load", "alloc"].iter().any(|w| low.contains(w));
        if !full || (ctx <= SMALLEST_CONTEXT && gpu_layers != "99") { return Err(Down { why, log: serve::log_tail(12) }); }
        if batch > SMALL_BATCH { batch = SMALL_BATCH; on(Step::SmallerBatch); }
        else if ctx <= SMALLEST_CONTEXT { gpu_layers = "auto"; on(Step::OnCpu); } // llama.cpp then keeps on the card what fits
        else { ctx = (ctx / 2 / 1024 * 1024).max(SMALLEST_CONTEXT); on(Step::LessContext(ctx)); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_index_is_as_wide_as_its_architecture_keeps_it() {
        let per = |arch: &str| index_values(&json!({ "arch": arch, "indexerDim": 128, "headDimV": 128 }));
        for (arch, values) in [("qwen4exp", 256.0), ("hy_v4_flash", 256.0), ("glm5-next", 384.0), ("glm-dsa", 128.0), ("nemochonk", 128.0),
            ("minimax-m3", 256.0), ("not-read-yet", 384.0)] { assert_eq!(per(arch), values, "{arch}"); }
        assert_eq!(index_values(&json!({ "arch": "qwen4exp" })), 0.0);
    }
}
