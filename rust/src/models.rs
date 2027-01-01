//! The models on this machine, as in lib/models.js: llama.cpp's and Hugging Face's caches, ArcFlare's own
//! folder, LM Studio's and Ollama's.

use crate::{env, gguf, home, read_json, ui, user_home};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

const EXTS: [&str; 3] = [".gguf", ".basalt", ".strata"];

pub struct Model {
    pub id: String, pub file: PathBuf, name: String, pub size: u64, mtime: f64, pub meta: Value,
    /// Its eyes, and a small model that guesses ahead for it.
    pub mmproj: Option<PathBuf>, pub mtp: Option<PathBuf>,
}

impl Model {
    pub fn display_name(&self) -> &str {
        self.meta["name"].as_str().filter(|n| !n.is_empty()).unwrap_or_else(|| self.id.split(':').next().unwrap_or(&self.id))
    }
}

/// An absolute path without "." and "..", as Node's path.resolve gives it.
pub fn resolve(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf()).components() {
        match part { Component::ParentDir => { out.pop(); } Component::CurDir => {} other => out.push(other) }
    }
    out
}

pub fn roots() -> Vec<PathBuf> {
    let user = user_home();
    let mut all: Vec<Option<PathBuf>> = vec![
        env("ARCFLARE_MODELS").map(Into::into),
        env("LLAMA_CACHE").map(Into::into),
        Some(home().join("models")),
        Some(user.join("llamacpp").join("models")),
    ];
    if cfg!(windows) {
        all.push(Some(PathBuf::from(env("LOCALAPPDATA").unwrap_or_default()).join("llama.cpp")));
    } else {
        all.push(Some(env("XDG_CACHE_HOME").map_or_else(|| user.join(".cache"), PathBuf::from).join("llama.cpp")));
        if cfg!(target_os = "macos") { all.push(Some(user.join("Library/Caches/llama.cpp"))); }
    }
    all.push(env("HF_HUB_CACHE").map(Into::into));
    all.push(Some(env("HF_HOME").map_or_else(|| user.join(".cache").join("huggingface"), PathBuf::from).join("hub")));
    // LM Studio's folders last: ArcFlare's own links in them are found above first.
    all.push(env("LMSTUDIO_MODELS").map(Into::into));
    let lm = [user.join(".lmstudio"), user.join(".cache").join("lm-studio")];
    for d in &lm {
        let s = read_json(&d.join("settings.json"));
        let set = |k: &str| s[k].as_str().filter(|v| !v.is_empty()).map(PathBuf::from);
        all.push(set("downloadsFolder").or_else(|| set("modelsFolder")));
    }
    all.extend(lm.iter().map(|d| Some(d.join("models"))));
    existing(all.into_iter().flatten(), Path::exists)
}

pub fn existing(paths: impl Iterator<Item = PathBuf>, ok: impl Fn(&Path) -> bool) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for p in paths.map(|p| resolve(&p)) { if !out.contains(&p) && ok(&p) { out.push(p); } }
    out
}

/// A folder's entries in the order Node lists them: the first of two models with one name wins.
/// That is by name, except on Windows, where Node keeps the order of the disk.
pub fn entries(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut out: Vec<_> = fs::read_dir(dir).into_iter().flatten().flatten()
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path())).collect();
    if !cfg!(windows) { out.sort(); }
    out
}

fn walk(dir: &Path, depth: u32, hits: &mut Vec<PathBuf>) {
    for (name, path) in entries(dir) {
        // Follows links: Hugging Face's cache links its files to blobs/.
        let Ok(st) = fs::metadata(&path) else { continue };
        if st.is_dir() {
            if depth > 0 && !["blobs", ".git", "node_modules"].contains(&name.as_str()) { walk(&path, depth - 1, hits); }
        } else if st.is_file() && EXTS.iter().any(|e| name.to_lowercase().ends_with(e)) {
            hits.push(path);
        }
    }
}

/// "Model-00002-of-00005.gguf" -> ("Model", 2, "00005")
pub fn shard(name: &str) -> Option<(&str, u32, &str)> {
    let stem = strip_ext(name);
    let at = stem.len().checked_sub(15)?;
    if stem.len() == name.len() || !stem.is_char_boundary(at) { return None; }
    let (base, tail) = stem.split_at(at);
    let digits = |s: &str| s.len() == 5 && s.bytes().all(|b| b.is_ascii_digit());
    let (n, total) = (tail.get(1..6)?, tail.get(10..)?);
    (tail.starts_with('-') && tail.get(6..10)?.eq_ignore_ascii_case("-of-") && digits(n) && digits(total)).then_some(())?;
    Some((base, n.parse().ok()?, total))
}

/// The name without the ending of a model file, of llama.cpp, Basalt or Strata.
fn strip_ext(name: &str) -> &str {
    for ext in EXTS {
        let at = name.len().wrapping_sub(ext.len());
        if name.get(at..).is_some_and(|e| e.eq_ignore_ascii_case(ext)) { return &name[..at]; }
    }
    name
}

fn is_auxiliary(name: &str) -> bool {
    let n = name.to_lowercase();
    has_mmproj(&n) || n.starts_with("mtp-") || n.contains("eagle3")
}

pub fn has_mmproj(name: &str) -> bool {
    let n = name.to_lowercase();
    n.starts_with("mmproj") || n.contains(".mmproj") || n.contains("-mmproj")
}

/// Is this the quantisation at the end of a file name: Q4_K_M, UD-IQ2_XXS, BF16, MXFP4_MOE?
fn is_quant(s: &str) -> bool {
    let q = s.strip_prefix("ud-").unwrap_or(s);
    if q.contains('-') { return false; }
    let digit = |r: &str| r.starts_with(|c: char| c.is_ascii_digit());
    if q.strip_prefix("iq").or_else(|| q.strip_prefix('q')).is_some_and(digit) || q.starts_with("mxfp4") { return true; }
    ["bf16", "f16", "f32"].iter().filter_map(|f| q.strip_prefix(f)).any(|rest| {
        rest.is_empty() || rest.strip_prefix('_').is_some_and(|r| r.split('_').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric())))
    })
}

/// A short, stable name for a model file: "Qwen3-8B-Q4_K_M.gguf" -> "qwen3-8b:q4_k_m"
fn id_for(name: &str) -> String {
    let base = shard(name).map_or_else(|| strip_ext(name), |(base, ..)| base).to_lowercase();
    match base.match_indices('-').find(|&(i, _)| is_quant(&base[i + 1..])) {
        Some((i, _)) => format!("{}:{}", &base[..i], &base[i + 1..]),
        None => base,
    }
}

pub fn mtime_ms(st: &fs::Metadata) -> f64 {
    st.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs() as f64 * 1000.0 + d.subsec_nanos() as f64 / 1e6)
}

fn name_of(p: &Path) -> String { p.file_name().unwrap_or_default().to_string_lossy().into_owned() }

fn is_gguf(file: &Path) -> bool {
    let mut b = [0; 4];
    fs::File::open(file).and_then(|mut f| f.read_exact(&mut b)).is_ok() && &b == b"GGUF"
}

/// Ollama keeps weights as blobs/sha256-<hex>, named by manifests/<host>/<namespace>/<model>/<tag>.
fn ollama(roots: &[PathBuf]) -> Vec<Model> {
    let user = user_home();
    let mut dirs: Vec<PathBuf> = env("OLLAMA_MODELS").map(PathBuf::from).into_iter().collect();
    dirs.push(user.join(".ollama").join("models"));
    if cfg!(target_os = "linux") {
        dirs.extend(["/usr/share/ollama/.ollama/models", "/var/lib/ollama/.ollama/models", "/var/lib/ollama/models"].map(PathBuf::from));
    }
    dirs.extend(roots.iter().cloned());
    let mut out = Vec::new();
    for root in existing(dirs.into_iter(), |p| p.join("blobs").exists()) {
        for kind in ["manifests-v2", "manifests"] {
            for (host, h) in entries(&root.join(kind)) {
                for (ns, n) in entries(&h) {
                    for (model, m) in entries(&n) {
                        for (tag, t) in entries(&m) { out.extend(ollama_model(&root, [&host, &ns, &model, &tag], &t)); }
                    }
                }
            }
        }
    }
    out
}

fn ollama_model(root: &Path, [host, ns, model, tag]: [&str; 4], manifest: &Path) -> Option<Model> {
    let man = read_json(manifest);
    if man["format"].as_str().is_some_and(|f| !f.is_empty() && f != "gguf") { return None; }
    let weights = man["layers"].as_array()?.iter().find(|l| l["mediaType"] == "application/vnd.ollama.image.model")?;
    let file = root.join("blobs").join(weights["digest"].as_str()?.replacen(':', "-", 1));
    let st = fs::metadata(&file).ok()?;
    if !is_gguf(&file) { return None; } // needs Ollama's own engine
    let prefix = match (host, ns) {
        ("registry.ollama.ai" | "ollama.com", "library") => String::new(),
        ("registry.ollama.ai" | "ollama.com", ns) => format!("{ns}/"),
        _ => format!("{host}/{ns}/"),
    };
    let name = weights["from"].as_str().filter(|f| !f.is_empty()).map_or_else(|| name_of(&file), |f| name_of(Path::new(f)));
    let eyes = man["layers"].as_array()?.iter().find(|l| l["mediaType"] == "application/vnd.ollama.image.projector");
    let mmproj = eyes.and_then(|l| Some(root.join("blobs").join(l["digest"].as_str()?.replacen(':', "-", 1)))).filter(|p| p.exists());
    Some(Model { id: format!("{prefix}{model}:{tag}").to_lowercase(), name, size: st.len(), mtime: mtime_ms(&st), meta: Value::Null, file, mmproj, mtp: None })
}

/// Every model, largest first, with what its header says.
pub fn discover() -> Vec<Model> {
    let roots = roots();
    let mut hits = Vec::new();
    for r in &roots { walk(r, 5, &mut hits); }
    let (mut seen, mut models) = (HashSet::new(), Vec::new());
    let draft = |name: &str| name.to_lowercase().starts_with("mtp-");
    for file in &hits {
        let name = name_of(file);
        let part = shard(&name);
        // The first part of a split model stands for all of it.
        if part.is_some_and(|(_, n, _)| n != 1) || is_auxiliary(&name) { continue; }
        let Ok(st) = fs::metadata(file) else { continue };
        let id = id_for(&name);
        if !seen.insert(id.clone()) { continue; }
        let mut size = st.len();
        if let Some((base, _, total)) = part {
            let sum: u64 = (1..=total.parse().unwrap_or(0))
                .filter_map(|i: u32| fs::metadata(file.with_file_name(format!("{base}-{i:05}-of-{total}.gguf"))).ok()).map(|s| s.len()).sum();
            if sum > 0 { size = sum; }
        }
        // Next to the model. Hugging Face's cache can keep the guessing model in another folder: that one goes by family.
        let beside = |test: &dyn Fn(&str) -> bool| hits.iter().rev().find(|h| h.parent() == file.parent() && test(&name_of(h))).cloned();
        let family = |id: &str| id.split(':').next().map(String::from);
        let mtp = beside(&draft).or_else(|| hits.iter().find(|h| { let n = name_of(h); draft(&n) && family(&id_for(&n[4..])) == family(&id) }).cloned());
        let mmproj = beside(&|n| !draft(n) && has_mmproj(n));
        models.push(Model { id, name, size, mtime: mtime_ms(&st), meta: Value::Null, file: file.clone(), mmproj, mtp });
    }
    // A model that Ollama imported from a file found above is the same weights twice.
    let same: HashSet<_> = models.iter().map(|m| (m.name.to_lowercase(), m.size)).collect();
    for m in ollama(&roots) {
        if !seen.contains(&m.id) && !same.contains(&(m.name.to_lowercase(), m.size)) { seen.insert(m.id.clone()); models.push(m); }
    }
    load_meta(&mut models);
    models.sort_by_key(|m| std::cmp::Reverse(m.size));
    models
}

/// The model that `want` names: by id, by id without the quantisation, by the name in the file, or by a part.
pub fn find<'a>(all: &'a [Model], want: &str) -> Option<&'a Model> {
    let q = want.to_lowercase();
    if q.is_empty() { return None; } // it is a part of every name
    let by = |test: &dyn Fn(&Model) -> bool| all.iter().find(|m| test(m));
    by(&|m| m.id == q)
        .or_else(|| by(&|m| m.id.split(':').next() == Some(&q)))
        .or_else(|| by(&|m| m.name.to_lowercase() == q))
        .or_else(|| by(&|m| m.id.contains(&q)))
        .or_else(|| by(&|m| m.name.to_lowercase().contains(&q)))
}

/// Every part of a split model, from its first; any other file alone.
fn shards(file: &Path) -> Vec<PathBuf> {
    match shard(&name_of(file)) {
        Some((base, 1, total)) => (1..=total.parse().unwrap_or(0)).map(|i: u32| file.with_file_name(format!("{base}-{i:05}-of-{total}.gguf"))).collect(),
        _ => vec![file.to_path_buf()],
    }
}

/// Reading a header can mean megabytes, so what it says is kept in metadata.json, which the Node version shares.
fn load_meta(models: &mut [Model]) {
    let cache_file = home().join("metadata.json");
    let mut cache = match read_json(&cache_file) { Value::Object(m) => m, _ => Map::new() };
    let mut dirty = false;
    for m in models {
        // ":2" as in lib/models.js: entries from before cpuTableBytes are read again.
        let key = format!("{}:{}:{}:2", m.file.display(), ui::round(m.mtime), m.size);
        m.meta = cache.get(&key).cloned().unwrap_or(Value::Null);
        if m.meta.is_null() {
            m.meta = gguf::summary(&m.file);
            if !m.meta.is_null() {
                // A split model can have the table in any part.
                let table: u64 = shards(&m.file).iter().map(|p| gguf::table_bytes(p)).sum();
                if table > 0 { m.meta["cpuTableBytes"] = table.into(); }
            }
            if !m.meta.is_null() { cache.insert(key, m.meta.clone()); dirty = true; }
        }
    }
    if dirty {
        // A cache that cannot be written is not an error.
        let _ = fs::create_dir_all(home());
        let _ = fs::write(cache_file, Value::Object(cache).to_string());
    }
}

fn experts(meta: &Value) -> Option<String> {
    (!meta["expertCount"].is_null()).then(|| format!("MoE {}/{}", meta["expertUsed"], meta["expertCount"]))
}

pub fn list(all: &[Model]) -> String {
    if all.is_empty() {
        let searched = roots().iter().map(|p| p.display().to_string()).collect::<Vec<_>>().join(", ");
        return format!("  {}\n  {} {}\n  {}\n", ui::dim("no GGUF models found"), ui::dim("searched:"),
            if searched.is_empty() { "(nothing)" } else { &searched }, ui::dim("set ARCFLARE_MODELS or LLAMA_CACHE to point at your models"));
    }
    // Speeds that `arcflare fit --run` measured.
    let fit = read_json(&home().join("fit.json"));
    let speed = |id: &str| fit["rows"][id]["gen"]["tokPerSec"].as_f64().filter(|_| fit["schema"] == 1)
        .map(|n| ui::green(&format!("{} tok/s", if n >= 100.0 { ui::round(n).to_string() } else { ui::fixed1(n) })));
    let title = ui::section("models", &format!("{} found · {}", all.len(), ui::bytes(all.iter().map(|m| m.size).sum())));
    let mut rows = vec![["model", "quant", "size", "context", "", "speed"].map(ui::dim).to_vec()];
    rows.extend(all.iter().map(|m| vec![
        ui::accent(&m.id),
        m.meta["quant"].as_str().map_or_else(|| ui::dim("?"), String::from),
        ui::bytes(m.size),
        m.meta["trainCtx"].as_f64().map_or_else(|| ui::dim("?"), ui::tokens),
        experts(&m.meta).map_or(String::new(), |e| ui::dim(&e)),
        speed(&m.id).unwrap_or_else(|| ui::dim("-")),
    ]));
    // Narrower terminals lose the experts column first, then get one entry per model.
    let fits = |t: &[String]| t.iter().all(|l| ui::width(l) <= ui::cols());
    let mut shown = ui::table(&rows);
    if !fits(&shown) {
        for r in &mut rows { r.remove(4); }
        shown = ui::table(&rows);
    }
    if !fits(&shown) {
        shown = all.iter().map(|m| {
            let label = [m.meta["quant"].as_str().map(String::from), Some(ui::bytes(m.size)),
                m.meta["trainCtx"].as_f64().map(|n| ui::tokens(n) + " ctx"), experts(&m.meta)];
            format!("  {}\n      {}", ui::accent(&m.id), ui::dim(&label.into_iter().flatten().collect::<Vec<_>>().join(" · ")))
        }).collect();
    }
    format!("\n{title}\n{}\n\n", shown.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_name_becomes_the_same_id_as_in_the_node_version() {
        for (name, id) in [
            ("Qwen3-8B-Q4_K_M.gguf", "qwen3-8b:q4_k_m"),
            ("Qwen3.6-35B-A3B-UD-Q6_K_XL.gguf", "qwen3.6-35b-a3b:ud-q6_k_xl"),
            ("Big-IQ2_XXS-00001-of-00003.GGUF", "big:iq2_xxs"),
            ("gpt-oss-20b-MXFP4_MOE.gguf", "gpt-oss-20b:mxfp4_moe"),
            ("a-BF16.gguf", "a:bf16"),
            ("a-f16-it.gguf", "a-f16-it"),
            ("plain.gguf", "plain"),
            ("Qwen4-35B-A3B-NVFP4.basalt", "qwen4-35b-a3b-nvfp4"),
        ] { assert_eq!(id_for(name), id, "{name}"); }
        assert_eq!(shard("é-00001-of-00002.gguf"), Some(("é", 1, "00002")));
        assert_eq!(shard("ééééééééé.gguf"), None);
    }
}
