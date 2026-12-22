//! Stands in for llama-server in test/rust.test.js, which copies it under that name.
//! With ARCFLARE_HOME/fail present it gives up at once, as llama-server does with a bad setting.

use std::io::{Read, Write};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cache = std::env::var("LLAMA_CACHE").unwrap_or_default();
    eprintln!("fake server, models in {cache}");
    if std::path::Path::new(&std::env::var("ARCFLARE_HOME").unwrap_or_default()).join("fail").exists() {
        eprintln!("error: this is why");
        std::process::exit(1);
    }
    let port: u16 = args.iter().skip_while(|a| *a != "--port").nth(1).and_then(|p| p.parse().ok()).expect("--port");
    for s in std::net::TcpListener::bind(("127.0.0.1", port)).expect("the port").incoming() {
        let Ok(mut s) = s else { continue };
        let mut request = [0; 4096];
        let n = s.read(&mut request).unwrap_or(0);
        let body = if request[..n].starts_with(b"GET /health") { r#"{"status":"ok"}"# } else { r#"{"data":[{"id":"fake"}]}"# };
        let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
    }
}
