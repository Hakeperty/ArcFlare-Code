# ArcFlare in Rust

The CLI is moving to Rust one command at a time, so that it can become one file to install, without Node.js. It is not
released yet: the installers still give you the Node version. Answers do not get faster, because llama.cpp makes them.

| Step | Commands | State |
|---|---|---|
| 1 | `ls`, `ps`, `stop` | done |
| 2 | `serve`, `run` | next |
| 3 | `pull` | |
| 4 | a first download to try, and the rest one by one | |

Everything else is handed to `bin/arcflare.js`, and so are `ps` and `stop` when LM Studio is the engine. Both
versions share `~/.arcflare`, so they can be used side by side.

Known differences:

- `ls`, `ps` and `stop` do not look for an ArcFlare update in the background.
- `ls` follows links inside Ollama's `manifests` folder; the Node version skips them.

## Build and test

```sh
cargo build --release --locked --manifest-path rust/Cargo.toml
cargo test --locked --manifest-path rust/Cargo.toml
node --test test/rust.test.js
```

The last one runs both versions on the same files and the same server, and fails if one character of output differs. A
command counts as moved only when it is covered there.

## Libraries

Read from the crates' own metadata on 2026-12-22. Before a download is published, their licence texts go in it.

- `serde_json` (MIT or Apache-2.0) reads and writes JSON.
- `terminal_size` (MIT or Apache-2.0) gives the width of the window. `rustix` (MIT or Apache-2.0), which it uses anyway, stops the server.
- What those two use is under MIT or Apache-2.0 (or a choice that includes one of them), except `foldhash`, which is Zlib.
  `unicode-ident` (MIT or Apache-2.0, and Unicode-3.0) is only used while building.
