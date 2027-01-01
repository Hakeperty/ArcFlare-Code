//! `arcflare pull <user>/<repo>[:QUANT]`: a model from Hugging Face, into the folders that llama.cpp itself uses. As lib/hf.js.

use crate::{env, fail, models, net, serve, ui, user_home};
use serde_json::Value;
use std::fs;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};

const UNCENSORED: [&str; 4] = [
    "This is an abliterated / uncensored model: someone other than its original authors removed its refusals.",
    "It is not made, reviewed or endorsed by them, and it may produce harmful, false or illegal content.",
    "For adults (18+) only, and only for lawful uses such as research or authorised security testing.",
    "You are responsible for what you do with it, and for following the original model's licence.",
];

/// False when it is for the Node version: a name that is no repository, which may be one from the hub.
pub fn pull(cfg: &Value, args: &[String]) -> bool {
    let Some(want) = args.get(1).filter(|a| !a.is_empty()) else {
        fail("usage: arcflare pull <user>/<repo>[:QUANT]   e.g. unsloth/Qwen3.6-35B-A3B-GGUF:Q5_K_XL")
    };
    if !want.contains('/') { return false; }
    let low = want.to_lowercase();
    if ["abliterat", "uncensored", "heretic"].iter().any(|w| low.contains(w))
        && !args.iter().any(|a| a == "--accept-uncensored") && env("ARCFLARE_ACCEPT_UNCENSORED").as_deref() != Some("1") && !accepted() {
        println!("  {}", ui::dim("cancelled: nothing was downloaded"));
        return true;
    }
    let holds_models = |r: &PathBuf| models::entries(r).iter().any(|(name, _)| name.starts_with("models--"));
    let cache = env("LLAMA_CACHE").or_else(|| cfg["modelsRoot"].as_str().filter(|r| !r.is_empty()).map(String::from)).map(PathBuf::from)
        .or_else(|| models::roots().into_iter().find(holds_models)).unwrap_or_else(default_cache);
    println!("  {} {} {}", ui::dim("pulling"), ui::accent(want), ui::dim(&format!("→ {}", cache.display())));
    let spin = ui::Spinner::new("looking up the repo on Hugging Face");
    match fetch(want, &cache, &spin) {
        Ok((name, files, new)) => {
            let note = if new { "" } else { " (already here)" };
            spin.stop(&format!("{} pulled {name}{}", ui::green(ui::sym().ok), ui::dim(note)));
            for f in files { println!("    {}", ui::dim(&f.display().to_string())); }
            let engine = if matches!(serve::find_server(cfg), Ok(None)) {
                format!("{} {} ", ui::accent("arcflare engine install"), ui::dim("(llama.cpp isn't installed yet), then"))
            } else { String::new() };
            println!("  {} {engine}{}", ui::dim("next:"), ui::accent("arcflare ls"));
        }
        Err(e) => {
            spin.stop(&format!("{} {e}", ui::red(ui::sym().fail)));
            std::process::exit(1);
        }
    }
    true
}

fn accepted() -> bool {
    println!();
    for l in UNCENSORED { println!("  {} {l}", ui::accent("!")); }
    if !std::io::stdin().is_terminal() { fail("re-run with --accept-uncensored to confirm you have read this"); }
    print!("  {}: ", ui::bold("Type yes to continue"));
    let _ = std::io::stdout().flush();
    let mut answer = String::new();
    let _ = std::io::stdin().read_line(&mut answer);
    answer.trim().eq_ignore_ascii_case("yes")
}

/// llama.cpp's own folder for models.
fn default_cache() -> PathBuf {
    let user = user_home();
    if cfg!(windows) { return env("LOCALAPPDATA").map_or(user, PathBuf::from).join("llama.cpp"); }
    if cfg!(target_os = "macos") { return user.join("Library/Caches/llama.cpp"); }
    env("XDG_CACHE_HOME").map_or_else(|| user.join(".cache"), PathBuf::from).join("llama.cpp")
}

/// Letters, digits, "_", "." and "-", as in a name on Hugging Face.
fn word(s: &str) -> bool { !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)) }

/// What was pulled, its files, and whether any of them is new.
fn fetch(want: &str, cache: &Path, spin: &ui::Spinner) -> Result<(String, Vec<PathBuf>, bool), String> {
    let hub = env("HF_ENDPOINT").unwrap_or_else(|| "https://huggingface.co".into());
    let token = env("HF_TOKEN");
    let token = token.as_deref();
    let short = want.trim();
    let short = short.strip_prefix("hf.co/").unwrap_or(short);
    let short = short.strip_prefix("https://huggingface.co/").or_else(|| short.strip_prefix("http://huggingface.co/")).unwrap_or(short);
    let (repo, tag) = short.split_once(':').unwrap_or((short, ""));
    if !repo.split_once('/').is_some_and(|(user, name)| word(user) && word(name)) {
        return Err(format!("not a Hugging Face repo: \"{want}\" (expected user/repo[:QUANT])"));
    }

    let url = format!("{hub}/api/models/{repo}/revision/main?blobs=true");
    let info = match net::json(&url, token, None)? {
        (200..=299, info) => info,
        (401 | 403, _) => return Err(format!("{repo} needs a Hugging Face login: accept its terms on huggingface.co and set HF_TOKEN")),
        (404, _) => return Err(format!("no such Hugging Face repo: {repo}")),
        (status, _) => return Err(format!("{url} answered {status}")),
    };
    // Names from there become paths: none may leave the folder.
    let sha = info["sha"].as_str().filter(|s| !s.is_empty()).unwrap_or("main");
    if !word(sha) || sha.bytes().all(|b| b == b'.') { return Err(format!("unexpected commit id from Hugging Face: {sha}")); }
    let all: Vec<File> = info["siblings"].as_array().into_iter().flatten().filter_map(File::from).collect();
    let files = pick(&all, tag)?;
    let folder = cache.join(format!("models--{}", repo.replace('/', "--")));
    let dir = folder.join("snapshots").join(sha);
    for f in &files {
        if leaves(f.name, cfg!(windows)) {
            return Err(format!("refusing a file name that leaves the model folder: {}", f.name));
        }
    }
    let refs = folder.join("refs");
    fs::create_dir_all(&refs).and_then(|_| fs::write(refs.join("main"), sha)).map_err(|e| format!("could not write to {}: {e}", refs.display()))?;

    let (mut out, mut new) = (Vec::new(), false);
    for f in &files {
        let dest = dir.join(f.name.split('/').filter(|p| !p.is_empty()).collect::<PathBuf>());
        if f.size == 0 || fs::metadata(&dest).map_or(true, |m| m.len() != f.size) {
            let mut label = base(f.name).to_string();
            if files.len() > 1 { label += &ui::dim(&format!(" ({}/{})", out.len() + 1, files.len())); }
            spin.update(label.clone());
            let url = format!("{hub}/{repo}/resolve/{sha}/{}", encode(f.name));
            let known = net::Known { size: f.size, sha256: f.sha256 };
            net::download(&url, &dest, &known, token, &mut |done, total, rate| spin.update(format!("{label}  {}", net::progress_text(done, total, rate))))?;
            new = true;
        }
        out.push(dest);
    }
    let quant = if tag.is_empty() { String::new() } else { ui::dim(&format!(":{tag}")) };
    Ok((ui::accent(repo) + &quant, out, new))
}

/// Windows also takes `\\` for a slash, and with `C:` or a `\\` in front a name replaces the folder that it is joined to.
fn leaves(name: &str, windows: bool) -> bool {
    name.split(['/', '\\']).any(|p| p == "..") || (windows && name.contains(['\\', ':']))
}

/// As encodeURIComponent, with the slashes kept.
fn encode(name: &str) -> String {
    name.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()/".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

fn base(name: &str) -> &str { name.rsplit('/').next().unwrap_or(name) }

#[derive(Clone, Copy)]
struct File<'a> { name: &'a str, size: u64, sha256: Option<&'a str> }

impl<'a> File<'a> {
    fn from(v: &'a Value) -> Option<Self> {
        let size = v["lfs"]["size"].as_u64().filter(|&n| n > 0).or(v["size"].as_u64()).unwrap_or(0);
        Some(File { name: v["rfilename"].as_str()?, size, sha256: v["lfs"]["sha256"].as_str().filter(|s| !s.is_empty()) })
    }
}

/// The model's file, or all its parts in order, and its eyes if it has them.
fn pick<'a>(all: &[File<'a>], tag: &str) -> Result<Vec<File<'a>>, String> {
    let ggufs = all.iter().filter(|f| f.name.to_lowercase().ends_with(".gguf"));
    let (eyes, mut main): (Vec<File>, Vec<File>) = ggufs.partition(|f| { let n = f.name.to_lowercase(); n.contains("/mmproj") || models::has_mmproj(&n) });
    if main.is_empty() { return Err("this repo has no GGUF files".into()); }
    // A draft model (eagle3, mtp-) only when the tag names it or the repo has nothing else.
    let draft = |f: &File| models::is_auxiliary(base(f.name));
    if !models::is_auxiliary(tag) && !main.iter().all(draft) { main.retain(|f| !draft(f)); }
    // Of two with the same quant, the one that is not in a folder.
    let hit = main.iter().filter(|f| has_tag(f.name, if tag.is_empty() { "Q4_K_M" } else { tag })).min_by_key(|f| f.name.matches('/').count());
    let first = match hit {
        Some(f) => f,
        None if tag.is_empty() => &main[0],
        None => {
            let mut have: Vec<&str> = Vec::new();
            for q in main.iter().filter_map(|f| quant(base(f.name))) { if !have.contains(&q) { have.push(q); } }
            let list = if have.is_empty() { String::new() } else { format!("; it has: {}", have.join(", ")) };
            return Err(format!("no \"{tag}\" file in this repo{list}"));
        }
    };
    let mut files = vec![*first];
    if let Some((stem, ..)) = models::shard(first.name) {
        files = main.iter().filter(|f| models::shard(f.name).is_some_and(|(s, ..)| s == stem)).copied().collect();
        files.sort_by_key(|f| f.name);
    }
    // The projector that keeps every detail ("-4x" does not), and then BF16, F16, F32.
    files.extend(eyes.into_iter().min_by_key(|f| {
        let n = base(f.name).to_lowercase();
        let small = n.strip_suffix("x.gguf").is_some_and(|r| { let d = r.trim_end_matches(|c: char| c.is_ascii_digit()); d != r && d.ends_with(['-', '_']) });
        ["bf16", "f16", "f32"].iter().position(|q| n.contains(q)).unwrap_or(3) + if small { 10 } else { 0 }
    }));
    Ok(files)
}

/// Is this the quant of that file? The whole word: IQ4_NL is not IQ4_NL_XL.
fn has_tag(name: &str, tag: &str) -> bool {
    let (name, tag) = (name.to_lowercase(), tag.to_lowercase());
    let ends = |stem: &str| stem.strip_suffix(&*tag).is_some_and(|before| before.is_empty() || before.ends_with(['-', '_', '.', '/']));
    ends(&name[..name.len() - ".gguf".len()]) || models::shard(&name).is_some_and(|(stem, ..)| ends(stem))
}

/// "Model-UD-Q4_K_M.gguf" -> "UD-Q4_K_M"
fn quant(name: &str) -> Option<&str> {
    let stem = models::shard(name).map_or(&name[..name.len() - ".gguf".len()], |(stem, ..)| stem);
    stem.match_indices(['-', '_', '.']).map(|(i, _)| &stem[i + 1..]).find(|rest| {
        let q = rest.to_lowercase();
        let q = q.strip_prefix("ud-").unwrap_or(&q);
        let number = q.strip_prefix('i').unwrap_or(q).strip_prefix('q').is_some_and(|r| r.starts_with(|c: char| c.is_ascii_digit()));
        ["bf16", "f16", "f32"].contains(&q) || ((number || q.starts_with("mxfp4")) && q.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn no_name_leaves_the_model_folder() {
        for name in ["../x.gguf", "a/../../x.gguf", "a\\..\\x.gguf"] { assert!(super::leaves(name, false) && super::leaves(name, true), "{name}"); }
        for name in ["\\x.gguf", "\\\\host\\share\\x.gguf", "C:x.gguf", "a/C:/x.gguf"] { assert!(super::leaves(name, true), "{name}"); }
        assert!(!super::leaves("a/..b/x..gguf", true));
    }
}
