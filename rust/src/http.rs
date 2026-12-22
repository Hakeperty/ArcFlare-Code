//! HTTP to the server on this machine. No library: it is one kind of request, over plain TCP.

use std::io::{BufRead, BufReader, Error, ErrorKind, Read, Result, Write};
use std::net::{Ipv4Addr, TcpStream};
use std::sync::Mutex;
use std::time::Duration;

/// The chat's reply on its way in, for Ctrl-C to end. None: Ctrl-C is not about a reply.
pub static ANSWER: Mutex<Answer> = Mutex::new(Answer::None);
pub enum Answer { None, Awaited, Open(TcpStream), Stopped }

/// A reply whose body is read as it arrives. A body that stops too early is an error, never a short answer.
pub struct Reply { pub status: u16, from: BufReader<TcpStream>, left: Left }

enum Left { UntilClosed, Bytes(u64), Chunk(u64), Done }

/// `quiet` is how long the server may be silent; None waits as long as it takes (a model may think for minutes).
pub fn send(port: u16, method: &str, path: &str, body: &str, quiet: Option<Duration>) -> Result<Reply> {
    // Windows tries a closed port for two seconds before it says so.
    let mut s = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), Duration::from_secs(4))?;
    s.set_read_timeout(quiet)?;
    s.set_write_timeout(quiet)?;
    {
        let mut answer = ANSWER.lock().unwrap();
        match *answer {
            Answer::Awaited => *answer = Answer::Open(s.try_clone()?),
            Answer::Stopped => return Err(ErrorKind::Interrupted.into()),
            _ => {}
        }
    }
    let kind = if body.is_empty() { String::new() } else { format!("Content-Type: application/json\r\nContent-Length: {}\r\n", body.len()) };
    // In one piece: write! on a socket sends every part by itself, and a server may answer and close after the first.
    s.write_all(format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n{kind}\r\n{body}").as_bytes())?;
    let mut from = BufReader::new(s);
    let status = line(&mut from)?.split(' ').nth(1).and_then(|n| n.parse().ok()).ok_or(ErrorKind::InvalidData)?;
    let mut left = Left::UntilClosed;
    loop {
        let head = line(&mut from)?.to_lowercase();
        if head.is_empty() { break; }
        let Some((name, value)) = head.split_once(':') else { continue };
        match name {
            "transfer-encoding" if value.contains("chunked") => left = Left::Chunk(0),
            "content-length" if !matches!(left, Left::Chunk(_)) => left = Left::Bytes(value.trim().parse().map_err(|_| ErrorKind::InvalidData)?),
            _ => {}
        }
    }
    Ok(Reply { status, from, left })
}

fn line(from: &mut impl BufRead) -> Result<String> {
    let mut b = Vec::new();
    from.take(64 * 1024).read_until(b'\n', &mut b)?;
    if b.pop() != Some(b'\n') { return Err(early()); }
    if b.last() == Some(&b'\r') { b.pop(); }
    String::from_utf8(b).map_err(|_| ErrorKind::InvalidData.into())
}

fn early() -> Error { Error::new(ErrorKind::UnexpectedEof, "the server closed the answer early") }

impl Read for Reply {
    fn read(&mut self, buf: &mut [u8]) -> Result<usize> {
        if buf.is_empty() { return Ok(0); }
        if let Left::Chunk(0) = self.left {
            let size = line(&mut self.from)?;
            let size = u64::from_str_radix(size.split(';').next().unwrap_or("").trim(), 16).map_err(|_| ErrorKind::InvalidData)?;
            self.left = if size == 0 { Left::Done } else { Left::Chunk(size) };
        }
        let max = match self.left {
            Left::Done | Left::Bytes(0) => return Ok(0),
            Left::UntilClosed => return self.from.read(buf),
            Left::Bytes(n) | Left::Chunk(n) => n.min(buf.len() as u64) as usize,
        };
        let n = self.from.read(&mut buf[..max])?;
        if n == 0 { return Err(early()); }
        match &mut self.left {
            Left::Bytes(left) => *left -= n as u64,
            Left::Chunk(left) => {
                *left -= n as u64;
                if *left == 0 && !line(&mut self.from)?.is_empty() { return Err(ErrorKind::InvalidData.into()); }
            }
            _ => {}
        }
        Ok(n)
    }
}
