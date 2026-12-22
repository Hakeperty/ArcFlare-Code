# ArcFlare in Rust

The CLI is moving to Rust one command at a time, so that it can become one file to install, without Node.js. It is not
released yet: the installers still give you the Node version. Answers do not get faster, because llama.cpp makes them.

| Step | Commands | State |
|---|---|---|
| 1 | `ls`, `ps`, `stop` | done |
| 2 | `serve` | done |
| 3a | `run <model> "question"`, when the server has the model | done |
| 3b | loading a model | next |
| 3c | the chat, and ArcFlare's own models (Arcs) | |
| 4 | `pull` | |
| 5 | a first download to try, and the rest one by one | |

Everything else is handed to `bin/arcflare.js`, and so are `ps`, `stop` and `serve` when LM Studio is
the engine. `serve` is also handed over when a backend was chosen, or when llama.cpp still has to be downloaded. Both
versions share `~/.arcflare`, so they can be used side by side.

Known differences:

- `ls`, `ps`, `stop` and `serve` do not look for an ArcFlare update in the background.
- `ls` follows links inside Ollama's `manifests` folder; the Node version skips them.
- `serve` refuses a `port` in config.json that is not a port, and on Windows it does not look for llama-server in the
  current folder.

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
- What those two use is under MIT or Apache-2.0 (or a choice that includes one of them), except `foldhash`, which is Zlib.
  `unicode-ident` (MIT or Apache-2.0, and Unicode-3.0) is only used while building.
