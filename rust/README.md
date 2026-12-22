# ArcFlare in Rust

The CLI is moving to Rust one command at a time, so that it can become one file to install, without Node.js. The
installers still give you the Node version. `arcflare rust` downloads this one, to try beside it. Answers do not get faster, because llama.cpp makes them.

| Step | Commands | State |
|---|---|---|
| 1 | `ls`, `ps`, `stop` | done |
| 2 | `serve` | done |
| 3a | `run <model> "question"`, when the server has the model | done |
| 3b | the same, loading the model first | done |
| 3c | `run <model>`: the chat | done |
| 3d | `run` with an Arc (ArcFlare's own models, and those from `arcflare create`), `--arc`, `--no-arc` | done |
| 4 | `pull` | done |
| 5 | fetching the instructions of the Arcs without Node.js | done |
| 6 | a first download to try: `arcflare rust` | done, from the next release on |
| 7 | the rest, one by one | next |

Everything else is handed to `bin/arcflare.js`, and so are `run`, `ps`, `stop` and `serve` when LM Studio, Strata or Basalt is
the engine. `serve` is also handed over when llama.cpp still has to be downloaded. Both
versions share `~/.arcflare`, so they can be used side by side.

Known differences:

- `ls`, `ps`, `stop` and `serve` do not look for an ArcFlare update in the background.
- `ls` follows links inside Ollama's `manifests` folder; the Node version skips them.
- `serve` refuses a `port` in config.json that is not a port, and on Windows it does not look for llama-server in the
  current folder.
- The chat does not do `/rc`, `/update` and `/report` itself: it says which command does. It does not mention a new ArcFlare
  version when it starts. With `--rc` or another option after the model it is the Node version's chat.
- The Node version says how to get an Arc's model when it is not here. It then asks the site once more when the site did not answer, which
  can take four seconds longer. `arcs`, `create` and `show` are still the Node version's.
- A `PARAMETER` in a Modelfile has to be a plain number: the Node version also takes `0x10`.
- `pull` with a name that is no Hugging Face repo is the Node version's: it looks for it in the hub.
- `pull`, and fetching the instructions of the Arcs, use the proxy in `HTTPS_PROXY`. `NODE_EXTRA_CA_CERTS` takes the place of the built-in list of certificates, where Node adds to
  it. When a connection fails, the words are the system's own. A redirect to an address without a `/` in front is refused, and on Windows
  so is a file name with a `\`.
- Lines that are piped into the chat all at once each get an answer; the Node version only answers the first.

## Build and test

```sh
cargo build --release --bins --examples --locked --manifest-path rust/Cargo.toml
cargo test --locked --manifest-path rust/Cargo.toml
node --test test/rust.test.js
```

The last one runs both versions on the same files and the same server, and fails if one character of output differs, apart from times and process numbers. A
command counts as moved only when it is covered there.

## Libraries

Read from the crates' own metadata on 2026-12-22. Before a download is published, their licence texts go in it.

- `serde_json` (MIT or Apache-2.0) reads and writes JSON.
- `terminal_size` (MIT or Apache-2.0) gives the width of the window. `rustix` (MIT or Apache-2.0), which it uses anyway, starts the server apart from the terminal
  and stops it.
- `rustyline` (MIT) is the line that you type in: arrow keys, and earlier lines with arrow up. `ctrlc` (MIT or Apache-2.0) lets
  Ctrl-C end a reply and not the chat. It stays at 3.4: 3.5 brings `objc2` on a Mac, whose makers are not sure that code made
  from Apple's SDK may be passed on.
- `flate2` and `base64` (MIT or Apache-2.0) pack and unpack the saved instructions of the Arcs.
- `ureq` (MIT or Apache-2.0) does https, with `rustls` (Apache-2.0, ISC or MIT). `ring` (Apache-2.0 and ISC) has the ciphers, and
  the checksums of downloads.
- What those use is under MIT or Apache-2.0 (or a choice that includes one of them), except `foldhash`, which is Zlib, `rustls-webpki`
  and `untrusted` (ISC), `subtle` (BSD-3-Clause), `webpki-roots` (CDLA-Permissive-2.0: Mozilla's list of certificates), and on
  Windows `clipboard-win` and `error-code`, which are BSL-1.0 (the Boost licence).
  `unicode-ident` (MIT or Apache-2.0, and Unicode-3.0) is only used while building.
- `rust/licenses.js` writes all their texts, with those of Rust's own library and of `musl` (MIT), to the file that comes with the
  download, and stops the build when a library has a licence that we do not take.
