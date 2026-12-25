//! Which requests ArcProof is for: a word test, no model. As lib/arcproof-request.js, with the same words (lib/arcproof/words.txt).

use std::sync::OnceLock;

struct Phrase { list: &'static str, exact: bool, parts: Vec<Vec<&'static str>> }

fn phrases() -> &'static [Phrase] {
    static ALL: OnceLock<Vec<Phrase>> = OnceLock::new();
    ALL.get_or_init(|| {
        let (mut all, mut list) = (vec![], "");
        for line in include_str!("../../lib/arcproof/words.txt").lines().map(str::trim) {
            if let Some((name, _)) = line.strip_prefix('[').and_then(|l| l.split_once(']')) { list = name; continue; }
            if line.is_empty() || line.starts_with('#') { continue; }
            let words = line.strip_prefix('=');
            all.push(Phrase { list, exact: words.is_some(), parts: words.unwrap_or(line).split(' ').map(|p| p.split('|').collect()).collect() });
        }
        all
    })
}

/// Words, numbers with their dots, and every other sign by itself. A hyphen is a space. "c++" and "c#" are words.
fn split(text: &str) -> Vec<String> {
    let c: Vec<char> = text.chars().collect();
    let word = |i: usize| c.get(i).is_some_and(|c| c.is_alphanumeric() || *c == '_');
    let digit = |i: usize| c.get(i).is_some_and(char::is_ascii_digit);
    let (mut all, mut i) = (vec![], 0);
    while i < c.len() {
        let start = i;
        if word(i) {
            let mut end = i;
            while digit(end) { end += 1; }
            let mut dots = false;
            while end > i && c.get(end) == Some(&'.') && digit(end + 1) {
                dots = true;
                end += 1;
                while digit(end) { end += 1; }
            }
            if dots { i = end; } else {
                while word(i) { i += 1; }
                if c.get(i) == Some(&'+') && c.get(i + 1) == Some(&'+') { i += 2; } else if c.get(i) == Some(&'#') { i += 1; }
            }
        } else {
            i += 1;
            if c[start].is_whitespace() || c[start] == '-' { continue; }
        }
        all.push(c[start..i].iter().collect());
    }
    all
}

fn lower(tokens: &[String]) -> Vec<String> { tokens.iter().map(|t| t.to_lowercase()).collect() }

/// Where a phrase of the list starts, and how long it is.
fn find(list: &str, tokens: &[String], small: &[String]) -> Option<(usize, usize)> {
    phrases().iter().filter(|p| p.list == list).find_map(|p| {
        let from = if p.exact { tokens } else { small };
        let fits = |(part, token): (&Vec<&str>, &String)| part.iter().any(|w| w.strip_suffix('*').map_or(token == w, |start| token.starts_with(start)));
        from.windows(p.parts.len()).position(|at| p.parts.iter().zip(at).all(fits)).map(|i| (i, p.parts.len()))
    })
}

/// ArcProof itself is asked for: "write it in ArcProof, not Python", but not "Python, not ArcProof".
fn named(message: &str) -> bool {
    let t = lower(&split(message));
    (0..t.len()).any(|i| (t[i] == "arcproof" || t[i] == "arcp" || (t[i] == "arc" && t.get(i + 1).is_some_and(|w| w == "proof")))
        && !(i > 0 && ["not", "no", "without", "of", "than", "nicht", "statt", "ohne", "inte", "utan"].contains(&t[i - 1].as_str())))
}

/// Code in a fence that names its language. A bare fence says nothing, and a closing one neither.
fn fenced(message: &str) -> bool {
    message.split("```").skip(1).any(|after| {
        let tag: String = after.trim_start_matches([' ', '\t']).chars().take_while(|c| c.is_ascii_alphanumeric() || "_+#-".contains(*c)).collect();
        tag.starts_with(|c: char| c.is_ascii_alphabetic()) && !["arcproof", "arcp"].contains(&tag.to_lowercase().as_str())
    })
}

/// Does this request call for another language than ArcProof: one that it names or shows, or because ArcProof cannot do it yet?
pub fn wants_other(message: &str) -> bool {
    if named(message) { return false; }
    if fenced(message) { return true; }
    let mut tokens = split(message);
    let mut small = lower(&tokens);
    let decimal = |w: &str| w.split_once('.').is_some_and(|(a, b)| [a, b].iter().all(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit())));
    if (0..small.len()).any(|i| decimal(&small[i]) && !(i > 0 && small[i - 1] == "version")) { return true; }
    while let Some((at, n)) = find("except", &tokens, &small) {
        for i in at..at + n { tokens[i].clear(); small[i].clear(); }
    }
    find("other", &tokens, &small).is_some()
}

/// Does this message ask for a new program, in no language of its own?
pub fn asks_for_program(message: &str) -> bool {
    if message.encode_utf16().count() >= 2000 || message.contains("```") { return false; }
    let tokens = split(message);
    let small = lower(&tokens);
    let has = |list| find(list, &tokens, &small).is_some();
    has("ask") && has("thing") && !has("existing") && !wants_other(message)
}

/// The request that decides in a conversation: "make it faster" says nothing by itself, so then an earlier one does.
pub fn request_of<'a>(asked: &[&'a str]) -> &'a str {
    asked.iter().rev().find(|q| named(q) || wants_other(q) || asks_for_program(q)).or(asked.last()).copied().unwrap_or("")
}
