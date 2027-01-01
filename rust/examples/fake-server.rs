//! Stands in for llama-server in test/rust.test.js, which copies it under that name. Files in ARCFLARE_HOME say
//! how it behaves:
//!   fail      it gives up at once, as llama-server does with a bad setting
//!   devices   what --list-devices prints
//!   help      what --help prints
//!   broken    no model loads, for a reason that less memory does not solve
//!   asked     every question that it got, one on a line
//!   limit     "<context> <batch>": a model with more than this does not load, unless n-gpu-layers is auto

use std::io::{Read, Write};
use std::path::Path;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let home = std::env::var("ARCFLARE_HOME").unwrap_or_default();
    let read = |name: &str| std::fs::read_to_string(Path::new(&home).join(name));
    if args.iter().any(|a| a == "--list-devices") { print!("{}", read("devices").unwrap_or_default()); return; }
    if args.iter().any(|a| a == "--help") { print!("{}", read("help").unwrap_or_default()); return; }
    eprintln!("fake server, models in {}", std::env::var("LLAMA_CACHE").unwrap_or_default());
    eprintln!("websites: {}", std::env::var("LLAMA_ARG_CORS_ORIGINS").unwrap_or_default());
    if read("fail").is_ok() {
        eprintln!("error: this is why");
        std::process::exit(1);
    }
    let after = |name: &str| args.iter().skip_while(|a| *a != name).nth(1).cloned();
    let preset = after("--models-preset").and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default();
    // The last value counts: the model's own section comes after the general one.
    let set = |key: &str| preset.lines().rev().find_map(|l| l.strip_prefix(key)?.strip_prefix(" = ")).unwrap_or("").to_string();
    let port: u16 = after("--port").and_then(|p| p.parse().ok()).expect("--port");
    for s in std::net::TcpListener::bind(("127.0.0.1", port)).expect("the port").incoming() {
        let Ok(mut s) = s else { continue };
        let mut request = Vec::new();
        let mut part = [0; 4096];
        while !whole(&request) {
            match s.read(&mut part) { Ok(n) if n > 0 => request.extend_from_slice(&part[..n]), _ => break }
        }
        let request = String::from_utf8_lossy(&request);
        let (mut status, mut body) = ("200 OK", r#"{"status":"ok"}"#.to_string());
        if request.starts_with("GET /v1/models") {
            let model = serde_json::json!({ "id": "fake", "status": { "args": ["--model", set("model")] } });
            body = serde_json::json!({ "data": [model] }).to_string();
        } else if request.starts_with("POST") {
            let asked = request.split_once("\r\n\r\n").map_or("", |(_, b)| b);
            let _ = std::fs::OpenOptions::new().create(true).append(true).open(Path::new(&home).join("asked")).and_then(|mut f| writeln!(f, "{asked}"));
            let asked: serde_json::Value = serde_json::from_str(asked).unwrap_or_default();
            let question = asked["messages"].as_array().and_then(|m| m.last()).and_then(|m| m["content"].as_str()).unwrap_or_default();
            let limit: Vec<u64> = read("limit").unwrap_or_default().split_whitespace().filter_map(|n| n.parse().ok()).collect();
            let over = |i: usize, key: &str| limit.get(i).is_some_and(|max| set(key).parse::<u64>().unwrap_or(0) > *max);
            if (over(0, "c") || over(1, "ub")) && set("n-gpu-layers") != "auto" {
                eprintln!("load c={} ub={}\nggml: Failed to allocate buffer of size 1\nend", set("c"), set("ub"));
                (status, body) = ("500 Error", r#"{"error":{"message":"model exited"}}"#.into());
            } else if read("broken").is_ok() {
                (status, body) = ("500 Error", r#"{"error":{"message":"model exited"}}"#.into());
            } else if question == "nothing" {
                body = "data: [DONE]\n\n".into();
            } else if question == "break" {
                body = "data: {\"error\":{\"message\":\"out of memory\"}}\n\n".into();
            } else if question == "slow" {
                // Half an answer, and then nothing until the one who asked goes away.
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"half\"}}]}\n\n");
                let _ = s.read(&mut part);
                continue;
            } else {
                let thinks = if question == "think" { "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hm\"}}]}\n\n" } else { "" };
                let delta = serde_json::json!({ "choices": [{ "delta": { "content": format!("c={} ub={} gpu={}", set("c"), set("ub"), set("n-gpu-layers")) } }] });
                body = format!("{thinks}data: {delta}\n\ndata: [DONE]\n\n");
            }
        }
        let _ = s.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
    }
}

fn whole(request: &[u8]) -> bool {
    let text = String::from_utf8_lossy(request).to_lowercase();
    let Some((head, _)) = text.split_once("\r\n\r\n") else { return false };
    let length = head.split("content-length:").nth(1).and_then(|v| v.lines().next()?.trim().parse().ok()).unwrap_or(0);
    request.len() >= head.len() + 4 + length
}
