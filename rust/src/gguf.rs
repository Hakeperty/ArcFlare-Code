//! The header of a GGUF file (key/value block and tensor list), as in lib/gguf.js. Tensor data is never read.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

const MAX_HEADER: u64 = 192 * 1024 * 1024;
const MAX_STRING: u64 = 64 * 1024 * 1024;

struct Reader { file: BufReader<File>, pos: u64, size: u64 }

impl Reader {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let mut b = [0; N];
        self.ensure(N as u64)?;
        self.file.read_exact(&mut b).ok()?;
        self.pos += N as u64;
        Some(b)
    }
    fn ensure(&self, n: u64) -> Option<()> {
        (self.pos.checked_add(n)? <= self.size.min(MAX_HEADER)).then_some(())
    }
    fn u32(&mut self) -> Option<u32> { self.take().map(u32::from_le_bytes) }
    fn u64(&mut self) -> Option<u64> { self.take().map(u64::from_le_bytes) }
    fn string(&mut self) -> Option<String> {
        let n = self.u64()?;
        if n > MAX_STRING { return None; }
        self.ensure(n)?;
        let mut b = vec![0; n as usize];
        self.file.read_exact(&mut b).ok()?;
        self.pos += n;
        Some(String::from_utf8_lossy(&b).into_owned())
    }
    fn skip(&mut self, n: u64) -> Option<()> {
        self.pos = self.pos.checked_add(n)?;
        self.file.seek_relative(i64::try_from(n).ok()?).ok()
    }
}

fn fixed_size(kind: u32) -> Option<u64> {
    match kind { 0 | 1 | 7 => Some(1), 2 | 3 => Some(2), 4..=6 => Some(4), 10..=12 => Some(8), _ => None }
}

/// JSON writes a whole number without ".0", as JavaScript does.
pub fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 { json!(n as i64) } else { json!(n) }
}

fn value(r: &mut Reader, kind: u32, keep: bool) -> Option<Value> {
    Some(match kind {
        0 => json!(r.take::<1>()?[0]),
        1 => json!(r.take::<1>()?[0] as i8),
        2 => json!(u16::from_le_bytes(r.take()?)),
        3 => json!(i16::from_le_bytes(r.take()?)),
        4 => json!(r.u32()?),
        5 => json!(i32::from_le_bytes(r.take()?)),
        6 => number(f32::from_le_bytes(r.take()?) as f64),
        7 => json!(r.take::<1>()?[0] != 0),
        8 => json!(r.string()?),
        9 => {
            let (item, n) = (r.u32()?, r.u64()?);
            if keep {
                // One number per layer. A file that claims more than this is damaged, or made to fill the memory.
                if n > 65_536 { return None; }
                // Not reserved up front: a broken file can claim any count.
                let mut out = Vec::new();
                for _ in 0..n { out.push(value(r, item, false)?); }
                return Some(Value::Array(out));
            }
            // Token lists are most of a header and of no use here.
            if let Some(size) = fixed_size(item) { r.skip(size.checked_mul(n)?)?; }
            else if item == 8 { for _ in 0..n { let len = r.u64()?; r.skip(len)?; } }
            else { return None; }
            Value::Null
        }
        10 => json!(r.u64()?),
        11 => json!(i64::from_le_bytes(r.take()?)),
        12 => number(f64::from_le_bytes(r.take()?)),
        _ => return None,
    })
}

fn keeps_array(key: &str) -> bool {
    ["head_count", "block_count", "n_head_kv", "layer_types", "recurrent_layer"].iter().any(|k| key.contains(k))
}

/// Bytes of the per-layer embedding table, which llama.cpp keeps in CPU memory: see tableBytes in lib/gguf.js.
fn table_in(r: &mut Reader, count: u64, align: u64) -> Option<u64> {
    if count > 1_000_000 { return None; }
    let (mut table, mut offsets) = (None, Vec::new());
    for _ in 0..count {
        let name = r.string()?;
        let dims = u32::from_le_bytes(r.take()?);
        if dims > 4 { return None; }
        let mut elements = 1u64;
        for _ in 0..dims { elements = elements.checked_mul(r.u64()?)?; }
        r.u32()?; // type
        let offset = r.u64()?;
        offsets.push(offset);
        if name == "per_layer_token_embd.weight" { table = Some((offset, elements)); }
    }
    let (offset, elements) = table?;
    let data = r.pos.checked_next_multiple_of(align)?;
    let end = offsets.into_iter().filter(|&o| o > offset).min().or_else(|| r.size.checked_sub(data))?;
    let bytes = end.checked_sub(offset)?;
    (bytes <= elements.saturating_mul(4) && data.checked_add(end)? <= r.size).then_some(bytes)
}

/// The table's size in one file, 0 without one.
pub fn table_bytes(path: &Path) -> u64 {
    read(path).and_then(|m| m.get("__cpu_table_bytes").and_then(Value::as_u64)).unwrap_or(0)
}

fn read(path: &Path) -> Option<HashMap<String, Value>> {
    let mut f = File::open(path).ok()?;
    let size = f.seek(SeekFrom::End(0)).ok()?;
    f.rewind().ok()?;
    let mut r = Reader { file: BufReader::with_capacity(1 << 20, f), pos: 0, size };
    if &r.take::<4>()? != b"GGUF" || !(2..=4).contains(&r.u32()?) { return None; }
    let (tensors, count) = (r.u64()?, r.u64()?);
    if count > 100_000 { return None; }
    let mut meta = HashMap::new();
    let mut whole = true;
    for _ in 0..count {
        let key = r.string()?;
        let kind = r.u32()?;
        // Something exotic: keep what was read before it.
        let Some(v) = value(&mut r, kind, keeps_array(&key)) else { whole = false; break };
        meta.insert(key, v);
    }
    let align = meta.get("general.alignment").and_then(Value::as_u64).filter(|&a| a > 0).unwrap_or(32);
    if let Some(n) = table_in(&mut r, tensors, align).filter(|_| whole) { meta.insert("__cpu_table_bytes".into(), json!(n)); }
    Some(meta)
}

fn quant(file_type: u64) -> Option<&'static str> {
    Some(match file_type {
        0 => "F32", 1 => "F16", 2 => "Q4_0", 3 => "Q4_1", 7 => "Q8_0", 8 => "Q5_0", 9 => "Q5_1",
        10 => "Q2_K", 11 => "Q3_K_S", 12 => "Q3_K_M", 13 => "Q3_K_L", 14 => "Q4_K_S", 15 => "Q4_K_M",
        16 => "Q5_K_S", 17 => "Q5_K_M", 18 => "Q6_K", 19 => "IQ2_XXS", 20 => "IQ2_XS", 21 => "Q2_K_S",
        22 => "IQ3_XS", 23 => "IQ3_XXS", 24 => "IQ1_S", 25 => "IQ4_NL", 26 => "IQ3_S", 27 => "IQ3_M",
        28 => "IQ2_S", 29 => "IQ2_M", 30 => "IQ4_XS", 31 => "IQ1_M", 32 => "BF16", 36 => "TQ1_0", 37 => "TQ2_0", 38 => "MXFP4",
        _ => return None,
    })
}

/// What ArcFlare uses of a header, or null for an unreadable file. Field for field what lib/gguf.js writes:
/// both versions share the cache in metadata.json.
pub fn summary(path: &Path) -> Value {
    let Some(meta) = read(path) else { return Value::Null };
    let arch = meta.get("general.architecture").and_then(Value::as_str).filter(|a| !a.is_empty()).unwrap_or("unknown");
    let get = |k: &str| meta.get(&format!("{arch}.{k}"));
    let num = |k: &str| get(k).and_then(Value::as_f64);
    let some = |k: &str| num(k).filter(|&n| n != 0.0); // JavaScript's `value || null`
    let or_null = |n: Option<f64>| n.map_or(Value::Null, number);
    let text = |k: &str| meta.get(k).filter(|v| v.as_str().is_some_and(|s| !s.is_empty())).cloned().unwrap_or(Value::Null);

    // Hybrid models list the KV heads per layer, with 0 where no cache grows.
    let per_layer = get("attention.head_count_kv").filter(|v| v.is_array());
    let kv_heads = match per_layer {
        Some(v) => Some(v.as_array().into_iter().flatten().filter_map(Value::as_f64).fold(0.0, f64::max)),
        None => num("attention.head_count_kv"),
    };
    let dim_k = some("attention.key_length").or_else(|| Some(some("embedding_length")? / some("attention.head_count")?));
    let dim_v = some("attention.value_length").or(dim_k);
    let lora = some("attention.kv_lora_rank");
    let rope = some("rope.dimension_count");

    let mut sampling = Map::new();
    for (key, name) in [("temp", "temperature"), ("top_p", "top_p"), ("top_k", "top_k"), ("min_p", "min_p")] {
        if let Some(v) = meta.get(&format!("general.sampling.{key}")).and_then(Value::as_f64).filter(|v| v.is_finite()) {
            // Stored as float32, so 0.95 arrives as 0.949999988079071.
            let v = if name == "top_k" { crate::ui::round(v) } else { crate::ui::round(v * 1e6) / 1e6 };
            sampling.insert(name.into(), number(v));
        }
    }
    let mut out = json!({
        "arch": arch,
        "name": text("general.name"),
        "sizeLabel": text("general.size_label"),
        "quant": meta.get("general.file_type").and_then(Value::as_u64).and_then(quant),
        "trainCtx": or_null(some("context_length")),
        "nLayer": or_null(num("block_count")),
        "embd": or_null(num("embedding_length")),
        "nHead": or_null(num("attention.head_count")),
        "kvHeads": or_null(kv_heads),
        "kvPerLayer": per_layer.cloned().unwrap_or(Value::Null),
        "headDimK": or_null(dim_k),
        "headDimV": or_null(dim_v),
        "fullAttnInterval": or_null(some("full_attention_interval")),
        "nextnLayers": or_null(num("nextn_predict_layers").or(Some(0.0))),
        "kvLoraRank": or_null(lora),
        "qkRopeHeadDim": or_null(rope.and(lora).and(some("attention.qk_rope_head_dim").or(rope))),
        "expertCount": or_null(some("expert_count")),
        "expertUsed": or_null(some("expert_used_count")),
        "splitCount": meta.get("split.count").and_then(Value::as_f64).filter(|&n| n != 0.0).map(number),
        "hasVision": meta.get("clip.has_vision_encoder").is_some_and(|v| v != false && v != 0 && v != ""),
        "sampling": if sampling.is_empty() { Value::Null } else { Value::Object(sampling) },
    });
    if let Some(n) = some("attention.indexer.key_length") { out["indexerDim"] = number(n); }
    out
}
