//! Https to other machines (http.rs is for the server on this one), and downloads that go on where they stopped. As lib/download.js.

use crate::{env, ui};
use ring::digest;
use serde_json::Value;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use ureq::tls::{parse_pem, PemItem, RootCerts, TlsConfig};

/// A connection that says nothing for this long has failed.
const QUIET: Duration = Duration::from_secs(60);

fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        // "Deprecated" for its lack of post-quantum keys. The other choice, aws-lc, is a large C library to build and to ship.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        // For a network that reads https itself, as some companies have. Without it, Mozilla's list.
        let own: Vec<_> = env("NODE_EXTRA_CA_CERTS").and_then(|f| fs::read(f).ok()).map_or(vec![], |pem| {
            parse_pem(&pem).filter_map(|item| match item { Ok(PemItem::Certificate(c)) => Some(c), _ => None }).collect()
        });
        let roots = if own.is_empty() { RootCerts::WebPki } else { own.into() };
        ureq::Agent::config_builder().user_agent("arcflare (+https://arcflare.net)").http_status_as_error(false).max_redirects(0)
            .tls_config(TlsConfig::builder().root_certs(roots).build())
            .timeout_connect(Some(QUIET)).timeout_recv_response(Some(QUIET)).timeout_per_read(Some(QUIET)).build().into()
    })
}

/// "https://host:port", which a token is for, and the rest.
fn split(url: &str) -> (&str, &str) {
    let host = url.find("://").map_or(0, |i| i + 3);
    url.split_at(url[host..].find('/').map_or(url.len(), |i| host + i))
}

fn host(url: &str) -> &str { url.split("://").last().and_then(|u| u.split('/').next()).unwrap_or(url) }

fn silent(url: &str) -> String { format!("no data from {} for {}s", host(url), QUIET.as_secs()) }

fn get(url: &str, token: Option<&str>, range: Option<u64>, until: Option<Instant>) -> Result<ureq::http::Response<ureq::Body>, String> {
    let (mut url, mut token) = (url.to_string(), token);
    for _ in 0..=8 {
        let answer = ask(&url, token, range, until)?;
        let to = answer.headers().get("location").and_then(|l| l.to_str().ok()).filter(|_| [301, 302, 303, 307, 308].contains(&answer.status().as_u16()));
        let Some(to) = to else { return Ok(answer) };
        let (site, _) = split(&url);
        let next = if to.contains("://") { to.to_string() }
            else if to.starts_with("//") { format!("{}{to}", &site[..site.find("//").unwrap_or(0)]) }
            else if to.starts_with('/') { format!("{site}{to}") }
            else { return Err(format!("{} sent us to an address that we do not understand: {to}", host(&url))) };
        // The library would pass a token on to another port of the same host.
        if split(&next).0 != site { token = None; }
        url = next;
    }
    Err("too many redirects".into())
}

fn ask(url: &str, token: Option<&str>, range: Option<u64>, until: Option<Instant>) -> Result<ureq::http::Response<ureq::Body>, String> {
    let left = until.map(|t| t.saturating_duration_since(Instant::now()).max(Duration::from_millis(1)));
    let mut ask = agent().get(url).config().timeout_global(left).build();
    if let Some(t) = token { ask = ask.header("Authorization", format!("Bearer {t}")); }
    if let Some(from) = range { ask = ask.header("Range", format!("bytes={from}-")); }
    ask.call().map_err(|e| match e {
        ureq::Error::Timeout(_) => silent(url),
        ureq::Error::Io(e) => format!("could not reach {}: {e}", host(url)),
        e => format!("could not reach {}: {e}", host(url)),
    })
}

fn stopped(url: &str, e: std::io::Error) -> String {
    if e.kind() == ErrorKind::TimedOut { silent(url) } else { format!("the connection to {} broke: {e}", host(url)) }
}

/// The answer's status, and the JSON in it (null when it is none). `within` is for all of it.
pub fn json(url: &str, token: Option<&str>, within: Option<Duration>) -> Result<(u16, Value), String> {
    let answer = get(url, token, None, within.map(|w| Instant::now() + w))?;
    let status = answer.status().as_u16();
    let mut body = Vec::new();
    answer.into_body().into_reader().read_to_end(&mut body).map_err(|e| stopped(url, e))?;
    Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null)))
}

/// What is known of a file before it is fetched: 0 bytes and None are not known.
pub struct Known<'a> { pub size: u64, pub sha256: Option<&'a str> }

/// Writes `<dest>.part`, and gives it its name once it is whole and right. `progress` gets the bytes done, all of them and bytes a second.
pub fn download(url: &str, dest: &Path, known: &Known, token: Option<&str>, progress: &mut dyn FnMut(u64, u64, f64)) -> Result<(), String> {
    let mut part = dest.as_os_str().to_owned();
    part.push(".part");
    let part = PathBuf::from(part);
    let disk = |e: std::io::Error| format!("could not write {}: {e}", part.display());
    if let Some(dir) = dest.parent() { fs::create_dir_all(dir).map_err(disk)?; }
    let mut have = fs::metadata(&part).map_or(0, |m| m.len());
    if known.size > 0 && have > known.size { fs::remove_file(&part).map_err(disk)?; have = 0; }

    let mut answer = None;
    if known.size == 0 || have != known.size {
        let mut a = get(url, token, (have > 0).then_some(have), None)?;
        // The server cannot go on from here: from the start.
        if have > 0 && [200, 416].contains(&a.status().as_u16()) {
            fs::remove_file(&part).map_err(disk)?;
            have = 0;
            a = get(url, token, None, None)?;
        }
        if ![200, 206].contains(&a.status().as_u16()) { return Err(format!("download failed: {url} answered {}", a.status().as_u16())); }
        answer = Some(a);
    }

    let mut hash = known.sha256.map(|_| digest::Context::new(&digest::SHA256));
    let mut buf = vec![0; 256 * 1024];
    if let (Some(hash), true) = (&mut hash, have > 0) {
        let mut f = File::open(&part).map_err(disk)?;
        loop {
            let n = f.read(&mut buf).map_err(disk)?;
            if n == 0 { break; }
            hash.update(&buf[..n]);
        }
    }

    let mut done = have;
    if let Some(answer) = answer {
        let total = if known.size > 0 { known.size } else { answer.body().content_length().map_or(0, |n| have + n) };
        let mut out = File::options().create(true).append(true).open(&part).map_err(disk)?;
        let mut body = answer.into_body().into_reader();
        let (mut last, mut before) = (Instant::now(), done);
        loop {
            let n = match body.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(format!("{} (run the same command again to resume)", stopped(url, e))),
            };
            out.write_all(&buf[..n]).map_err(disk)?;
            if let Some(hash) = &mut hash { hash.update(&buf[..n]); }
            done += n as u64;
            let passed = last.elapsed();
            if passed >= Duration::from_millis(250) {
                progress(done, total, (done - before) as f64 / passed.as_secs_f64());
                (last, before) = (Instant::now(), done);
            }
        }
    }

    if known.size > 0 && done != known.size {
        return Err(format!("incomplete download: {done} of {} bytes (run the same command again to resume)", known.size));
    }
    if let (Some(hash), Some(want)) = (hash, known.sha256) {
        let got: String = hash.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect();
        if !got.eq_ignore_ascii_case(want) {
            let _ = fs::remove_file(&part);
            let name = dest.file_name().unwrap_or_default().to_string_lossy();
            return Err(format!("checksum mismatch for {name}: the download was corrupted, run the command again"));
        }
    }
    fs::rename(&part, dest).map_err(disk)
}

/// "[#######-------]  48%  1.2 GB/2.5 GB  35 MB/s"
pub fn progress_text(done: u64, total: u64, rate: f64) -> String {
    let speed = if rate > 0.0 { format!("  {}/s", ui::bytes(rate as u64)) } else { String::new() };
    if total == 0 { return ui::bytes(done) + &speed; }
    let part = (done as f64 / total as f64).min(1.0);
    let n = ui::round(part * 20.0) as usize;
    format!("[{}{}] {:>3}%  {}/{}{speed}", "#".repeat(n), "-".repeat(20 - n), (part * 100.0).floor(), ui::bytes(done), ui::bytes(total))
}

#[cfg(test)]
mod tests {
    #[test]
    fn progress_is_drawn_as_before() {
        assert_eq!(super::progress_text(5 << 20, 10 << 20, 2048.0), "[##########----------]  50%  5 MB/10 MB  2 KB/s");
        assert_eq!(super::progress_text(2048, 0, 0.0), "2 KB");
    }
}
