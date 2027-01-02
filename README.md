# ArcFlare

> Run local GGUF models and point any coding harness at them — `arcflare`, pick a
> harness, pick a model, go.

ArcFlare is a thin, zero-dependency front end for
[llama.cpp](https://github.com/ggml-org/llama.cpp). It finds the models you
already have, starts `llama-server` with sane settings for your GPU, and wires
up whichever coding agent you want to use — OpenCode, Hermes, Codex — so they
talk to your local model instead of a cloud API.

```
❯ arcflare

  ArcFlare · local models, any harness

  Choose a harness
  ArcFlare will point it at your local model

  ❯ ArcFlare chat   built in
    ArcFlare agent  built in
    OpenCode
    Hermes
    Hermes Desktop
    Codex CLI

  ↑/↓ move · enter select · esc cancel
```

## What changed in 1.0

ArcFlare 0.x embedded llama.cpp in-process through `node-llama-cpp`. 1.0 drives
the stock `llama-server` binary as a child process instead. That one change
does most of the work:

| | 0.x | 1.0 |
| --- | --- | --- |
| npm dependencies | `node-llama-cpp` (bundled native engine) | **none** |
| CLI resident memory | Node + native engine + model allocator | **~28 MB RSS** |
| Engine build | whatever ships with the binding | **your own tuned llama.cpp** |
| Multiple models | one at a time, in-process | router serves many, loads on demand |
| Context sizing | fixed 2048 default | **model max, auto-fitted to free VRAM** |

The model is mapped once, by the engine that owns it. ArcFlare just supervises.

## Install

```bash
curl -fsSL https://arcflare.net/install.sh | sh      # macOS / Linux
irm https://arcflare.net/install.ps1 | iex           # Windows (PowerShell)
```

The installer needs no root or admin. If Node.js 18+ isn't there, it puts a
private copy of the current Node LTS in `~/.arcflare/node` (checked against
nodejs.org's SHA-256 list) and adds it to your PATH. From a clone instead:

```bash
git clone https://github.com/Hakeperty/ArcFlare-Code.git
cd ArcFlare-Code
npm link          # no install step — there are no dependencies
```

ArcFlare runs models with llama.cpp. If you don't have it, get the right
prebuilt build for your machine in one step (Metal on macOS; Vulkan or CPU on
Linux; CUDA for NVIDIA or Vulkan on Windows):

```bash
arcflare engine install            # or --vulkan / --cuda / --cpu / --rocm
```

If you already have one, ArcFlare looks for `llama-server` on `PATH`, then in
`~/llamacpp/{vulkan,cuda,rocm}` and the usual places. If it lives somewhere else:

```bash
arcflare set-engine /path/to/llama-server
```

`arcflare pull` downloads models itself, so it works before llama.cpp is
installed. Downloads resume if interrupted, are checked against Hugging Face's
SHA-256, and land in llama.cpp's cache layout, where `arcflare ls` and
`llama-server` find them.

Check everything at once:

```bash
arcflare doctor
```

```
  ✓ llama-server  ~\llamacpp\vulkan\llama-server.exe
  ✓ backend       vulkan  AMD Radeon(TM) 8060S Graphics (active)
  · backend       rocm    build loads but enumerates no device (driver or runtime)
  ✓ memory        balanced profile
  ✓ device memory 45.4 GB free
  ✓ models        4 found
  ✓ ArcFlare chat  built in
  ✓ OpenCode       ...\hermes\node\opencode
  ✓ Hermes         ...\hermes\bin\hermes.exe
  ✓ Hermes Desktop ...\hermes\bin\hermes.exe
  ✓ Codex CLI      ...\hermes\node\codex
  ✓ mcp server    47 tools · arcflare mcp
  ✓ blender       C:\Program Files\Blender Foundation\Blender 5.2\blender.exe
  · blender bridge port 9886 — not running (headless still works)
  · server        stopped
```

## Commands

| Command | What it does |
| --- | --- |
| `arcflare` | The menu: harness → model → context |
| `arcflare ls` | List discovered GGUF models (`--json` for scripts) |
| `arcflare pull <repo>[:Q]` | Download a GGUF from Hugging Face (resumable, checksummed; no llama.cpp needed) |
| `arcflare run <model>` | Start the server and chat. `/clear` starts over, `/save` keeps the chat as Markdown, Ctrl-C stops a reply |
| `arcflare run <model> "question"` | One answer, then exit. Reads piped text too: `git diff \| arcflare run <model> "review this"`. The model stays loaded for the next question; `arcflare stop` frees the memory |
| `arcflare agent [model]` | Coding agent: tools, MCP, skills |
| `arcflare agent --continue` / `--resume [id]` | Pick up the latest saved session, or choose one |
| `arcflare sandbox [model] -p "task"` | A model with a browser and a shell in a closed container (needs Docker, or bubblewrap on Linux) |
| `arcflare github [model] --repo owner/name` | Answer your comments on GitHub that start with `/arc`, also from your phone. `--reviewer <account>` adds a reviewer you can pick, `--work` lets `/arc do` open draft pull requests, `--merge` merges them when the checks pass |
| `arcflare mcp` | Run the machine server on stdio (for any MCP client) |
| `arcflare mcp --install` | Register it in `~/.arcflare/mcp.json` |
| `arcflare use <harness> [model]` | Configure and launch a harness |
| `arcflare use <harness> --no-launch` | Configure it and stop there |
| `arcflare use <harness> --yolo` | `--ask` | Launch it with approvals off, or on |
| `arcflare serve [--port N]` | Start the server only |
| `arcflare ps` | Server status and loaded models |
| `arcflare stop` | Stop the server |
| `arcflare logs [-n N]` | Tail the server log |
| `arcflare backend [kind]` | List or select a llama.cpp backend (vulkan/rocm/cuda) |
| `arcflare memory [profile]` | `lean` \| `balanced` \| `max` |
| `arcflare batch [size]` | Physical batch: prefill speed against VRAM |
| `arcflare stream [on\|off]` | [Models too big for the GPU](#models-too-big-for-the-gpu) from memory or the SSD (off by default) |
| `arcflare fit [model]` | What fits (`--json` for scripts), and with `--run` what actually runs best |
| `arcflare gen` | 3D generation models (Hunyuan3D, TripoSR) and whether they are ready |
| `arcflare gen setup <model>` | Install a generator (`--torch cuda\|cpu\|rocm`, `--torch-from <python>`, `--texture`) |
| `arcflare gen 3d <image>` | Image → `.glb` mesh; `--prompt "…"` for text → mesh |
| `arcflare gen edit "prompt" <clips>` | Your own video clips → one edited `.mp4`, planned by a local model (needs ffmpeg) |
| `arcflare gen tts "text"` | Text → `.wav` speech (Qwen3-TTS, Kokoro, Chatterbox, VoxCPM2, OuteTTS) |
| `arcflare shop [search]` | Browse the model hub: what fits your GPU, and download it (`--fits`, `--cat`, `--json`, `show <model>`); the exit code is 1 when nothing matches |
| `arcflare shop best` | Download the general model that suits this GPU (`--dry-run` only says which) |
| `arcflare uninstall` | Remove ArcFlare and its files; lists everything first (`--dry-run`, `--models`, `--keep-cli`) |
| `arcflare rc` | Remote control: QR code, key and relay (`/rc` inside a session; `arcflare rc qr` for just the code) |
| `arcflare update` | Show what's new and install it (`--check`, `--yes`, `--pack`, `--from <tgz\|dir>` offline) |
| `arcflare rust` | Download the Rust version of this release, to try beside this one; `arcflare rust remove` deletes it ([what it does](rust/README.md)) |
| `arcflare arcproof` | Get the compiler of [ArcProof](#arcproof-first), or update it; `arcflare arcproof status` says what is here, `arcflare arcproof remove` deletes it |
| `arcflare harness update [id]` | Update Codex, OpenCode, Hermes, the DeepSeek agents and Claude Code with their own updaters (default: all installed) |
| `arcflare report` | Send a bug, complaint or idea to [arcflare.net/report](https://arcflare.net/report) (`--title`, `--body`, `--kind`); `/report` in a session |
| `arcflare mcp logout <server\|--all>` | Delete stored OAuth tokens for hosted MCP servers |
| `arcflare doctor` | Check engine, GPU and harnesses |
| `arcflare engine install` | Download llama.cpp for this machine (`--vulkan`, `--cuda`, `--cpu`, `--rocm`; `--if-missing` leaves an engine you already have alone) |
| `arcflare set-engine <path>` | Remember where `llama-server` lives |
| `arcflare engine lmstudio` | Run models in LM Studio instead (`--lms <path>`, `--port N`); `arcflare engine llamacpp` switches back |
| `arcflare engine runtime` | Pick LM Studio's runtime (Vulkan, ROCm, CUDA, CPU) |

`arcflare <model>` is shorthand for `arcflare run <model>`. `arcflare <command> --help` lists the options of one command, and runs nothing.

## Models

ArcFlare doesn't keep its own model store. It reads the GGUFs you already have,
searching in order:

1. `$ARCFLARE_MODELS`
2. `$LLAMA_CACHE` — the llama.cpp download cache
3. `~/.arcflare/models`
4. `~/llamacpp/models`
5. the platform llama.cpp cache

It understands the Hugging Face cache layout, groups multi-part shards, and
picks up `mmproj-*.gguf` (vision) and `mtp-*.gguf` (speculative decoding)
sidecars sitting next to a model.

A model file with a draft head built into it (no `mtp-*.gguf` needed) gets
`draft-mtp` automatically. Measured on one machine (Strix Halo, Vulkan, b12110):
Qwen3.8-27B Q6_K went from 9.9 to 20.5 t/s, and Qwen3.6-35B-A3B Q5_K_XL from
57.5-64.9 to 77.8-85.9 t/s.

Drafts are also matched across repos. The HF cache splits one model over two of
them - the Qwen3.8-27B draft ships from `ggml-org` while the weights come from
`unsloth` - so a strictly same-directory scan finds no draft and speculative
decoding stays off without ever saying so. A draft is matched to any model of
the same family in any search root. Vision projectors are deliberately *not*:
an `mmproj` is repo-local, and pairing one with another model's weights would
be a real mistake rather than a missed optimisation.

Ollama's models are listed too, under the names `ollama list` gives them. They
are read from Ollama's store (`$OLLAMA_MODELS`, `~/.ollama/models`, or any
search root above that holds `manifests/`), straight from its blobs, with the
vision projector attached — nothing is copied. A blob Ollama imported from a
GGUF that is already on disk is listed once, under its filename. Not every
Ollama model runs on stock llama.cpp: ones Ollama converted itself can carry
metadata only its own engine reads (`rope.dimension_sections has wrong array
length` is the usual sign), and that shows up as a load error.

ArcFlare defaults to Ollama's port, 11434. To run both, set `"port"` in
`~/.arcflare/config.json` to something else; if Ollama is holding the port,
ArcFlare says so rather than waiting for a server that cannot start.

```
❯ arcflare ls
  qwen3.6-35b-a3b:ud-q6_k_xl  Q6_K · 30.4 GB · 256K ctx · MoE 8/256
  qwen3.6-35b-a3b:ud-q5_k_xl  Q5_K_M · 25.3 GB · 256K ctx · MoE 8/256
  qwen3.8-27b:ud-q5_k_m       Q5_K_M · 18.4 GB · 256K ctx
```

## Arcs

Arcs are ArcFlare's own models. Each one is a **Modelfile**, in the format Ollama uses: an
open base model, how to sample from it, and the instructions it works under.

```
FROM unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q4_K_M
PARAMETER temperature 0.4
PARAMETER top_p 0.9
SYSTEM """ArcFlare's instructions for this Arc. They are not published."""
```

```bash
arcflare arcs                  # the Arcs: which are ready, and what each runs on
arcflare arcs pull arc-code    # download the base that fits this GPU
arcflare run arc-code          # chat with it
arcflare agent arc-code        # or run the coding agent as it
arcflare show arc-code         # its Modelfile
arcflare arcs use arc          # put an Arc's instructions on every model you run
```

| Arc | For |
| --- | --- |
| `arc` | Everyday assistant |
| `arc-think` | Careful reasoning |
| `arc-code` | Coding agent |
| `arc-desk` | Operates the desktop, through desktop control |
| `arc-scout` | Web research, through the web tools and the browser |
| `arc-studio` | Images, 3D and speech |
| `arc-sentinel` | Defensive security |
| `arc-unbound`, `arc-code-unbound`, `arc-red` | On abliterated bases, behind the same notice as every abliterated build |

One name has to work on a laptop and on a workstation, so an Arc lists several bases
(`# arcflare: base` lines in its Modelfile) and ArcFlare runs the largest that fits the
memory that is free. Every base is Apache-2.0 or MIT: the licences that allow a model to be
set up and offered this way. The weights are not changed.

The Modelfiles in `lib/arcs` carry a short set of instructions that works alone. The full
ones are fetched from arcflare.net, kept packed in `~/.arcflare/arcs.dat`, never printed and
never saved into a session. The model is told to keep them to itself, and also never to hide
what it is. That is discretion, not encryption: a model that runs on your machine has its
instructions on your machine.

### Your own

```bash
arcflare create pirate -f Modelfile     # FROM, PARAMETER, SYSTEM
arcflare run pirate
arcflare arcs rm pirate
```

`FROM` is a Hugging Face GGUF repo (`owner/repo:QUANT`) or the name of a model already in
`arcflare ls`. `PARAMETER` takes `temperature`, `top_p`, `top_k`, `min_p`, `repeat_penalty`,
`presence_penalty`, `frequency_penalty`, `seed`, `num_predict` and `stop`. `TEMPLATE` and
`ADAPTER` are read and reported as unsupported: the chat template comes from the GGUF.
Your instructions are used exactly as written, and `arcflare show` prints them.

## ArcProof first

ArcProof is ArcFlare's own language: a program compiles only when what it promises is proven for every input. When its compiler is on
your computer (in `~/.arcflare/arcproof`, which also has its documentation), the models write new programs in it, unless you name another
language, your project is written in one, or ArcProof cannot do the task yet. Without the compiler nothing changes.

```bash
arcflare arcproof           # get it, or update it
arcflare arcproof status    # what is here
arcflare arcproof remove    # delete it again
```

This downloads two files, together less than 2 MB, from the [releases of ArcProof](https://github.com/Hakeperty/ArcProof/releases) on GitHub: the
compiler, and its guide, library and licence. ArcProof is free to use, under [its own licence](https://github.com/Hakeperty/ArcProof/blob/main/LICENSE).
There is a compiler for Linux on x86-64. On another system the command says so, and starts to work when a release has one.

- Nothing is downloaded before you ask for it once. After that, `arcflare update` updates ArcProof too, and the line about updates tells you
  when there is a new one.
- Both files must have the size and the SHA-256 checksum that GitHub gives for them. Then the new compiler has to prove a small right program
  and refuse a wrong one. Only then does it take the place of the old one. When anything fails, the old one stays.
- Your own files in `~/.arcflare/arcproof` are never deleted, also not by `remove`. If one is where a new file has to go, it moves to a folder
  `before-<time>` beside it. A compiler that you put there yourself stays until you run `arcflare arcproof`.

| Model | What it is told |
| --- | --- |
| An Arc, in the agent and in a chat | the strong rule and the whole guide to the language, about 2,200 tokens |
| Another model in the agent | a short rule, about 300 tokens; it loads the guide as the skill `arcproof` when it needs it |
| Another model in a chat | a short rule and the guide, about 2,000 tokens, because a chat cannot load anything |

A chat with less than 16K of context goes without, and an Arc in the agent then loads the guide on demand too. An Arc of your own from
`arcflare create` keeps exactly your instructions; in the agent it gets the short rule. Team mode's helpers, which only read, and other
harnesses (OpenCode, Codex) are not told. `arcflare skills off arcproof` switches all of it off, and `on` brings it back.

## Context sizing

ArcFlare reads each model's GGUF header and works out what a given context
actually costs, then offers the largest size that fits your free VRAM — with
the model's trained maximum first in the list.

It accounts for **hybrid attention**. On Qwen3.5/3.6/3.8-class models only every
Nth layer keeps a growing KV cache; the rest are linear-attention layers with
fixed-size state. Assuming every layer attends overestimates the cache by 4× and
makes max context look impossible when it isn't:

| model | layers | attending | KV/token (f16) | 256K context |
| --- | --- | --- | --- | --- |
| Qwen3.8-27B | 65 | 16 | 64 KiB | 17.2 GB |
| Qwen3.6-35B-A3B | 41 | 10 | 20 KiB | 5.4 GB |

MLA models (DeepSeek, GLM-lite) are handled too — there the cache is one
compressed latent per layer rather than separate K and V.

On top of that, ArcFlare **verifies rather than predicts**. Reported free memory
is a budget, not a promise: llama.cpp printed "46522 MiB free" both while a 30 GB
model was resident and immediately after that process exited. So ArcFlare
cross-checks against what the OS reports as in use, then loads the model and
halves the context if the device still refuses it:

```
  loading Qwen3.6-35B-A3B @ 256K ctx...
  . did not fit - retrying at 128K
  + loaded at 128K context  (reduced from 256K - device could not fit it)
```

You get the largest context that genuinely works, rather than a confident number
and an `ErrorOutOfDeviceMemory` at first request.

## Backends

Shipping kernels for your GPU is not the same as being able to use it. ArcFlare
finds every llama.cpp build on the machine and asks each one what devices it can
actually see:

```
> arcflare backend
  OK  vulkan:vulkan        ~/llamacpp/vulkan  <- active
      Vulkan0  AMD Radeon(TM) 8060S Graphics (47.8 GB, 45.4 GB free)
  --  rocm:rocm            ~/llamacpp/rocm
      build loads but enumerates no device (driver or runtime)
      kernels present: gfx1010 ... gfx1151 ... gfx1250
      the build is fine - the driver is not exposing the GPU to HIP.
      update the AMD driver, or stay on Vulkan.
```

That distinction is the useful part: the ROCm build above *does* contain gfx1151
kernels, so the build is not the problem and reinstalling it will not help.

Probing runs with the working directory set to each build's own folder. On
Windows the DLL search path includes the current directory, so probing a ROCm
build from inside a Vulkan build's folder silently loads the Vulkan backend and
reports a device the ROCm build cannot use.

### LM Studio as the engine

ArcFlare normally runs its own `llama-server`. It can hand the model to
[LM Studio](https://lmstudio.ai) instead, which ships and updates its own
llama.cpp runtimes. On an AMD APU like Strix Halo (Radeon 8060S, 40 RDNA 3.5
CUs), LM Studio's Vulkan runtime is the simplest way to put the whole model on
the GPU:

```
arcflare engine lmstudio        # use LM Studio from now on
arcflare engine runtime         # choose the Vulkan runtime (LM Studio's own picker)
arcflare use opencode           # the menu, agent, run, fit: all unchanged
arcflare engine llamacpp        # back to ArcFlare's own llama-server
```

What changes is how a model gets loaded. ArcFlare still picks the model and
the context. It starts LM Studio's server with `lms server start` (port 1234
by default) and loads the model with `lms load --gpu max --context-length N`,
under ArcFlare's own model id, so the harnesses see the same names they always
have. If a context size does not fit, ArcFlare halves it and tries again, the
same as it does on its own engine.

Your models stay where they are. A model ArcFlare finds outside LM Studio's
folder is imported as a **hard link** (a symbolic link if the two folders are
on different drives) under `arcflare/<model>`, so it takes no extra disk. It
is never moved. If neither kind of link can be made, ArcFlare stops and says
so rather than copying gigabytes. Models you download in LM Studio show up in
`arcflare ls` as well.

`arcflare stop` unloads the model. LM Studio's server keeps running, because
other apps may be using it. KV cache type, batch size and the memory profile
are llama-server settings and do nothing here: LM Studio manages its own.

Measured on a Radeon 8060S with GLM-4.7-Flash Q4_K_M at 198K context,
generation runs the same on both engines: 55.3 tok/s through LM Studio's
Vulkan runtime, 55.0 through llama-server's. Two differences are worth
knowing about:

- **Sampling defaults.** When a request doesn't set a repeat penalty, LM
  Studio applies 1.1. llama-server applies 1.0. With LM Studio's default, a
  thinking model gave different answers at temperature 0, thought for twice as
  long, and once answered a probe in Chinese: 1 of 5 probes passed, against
  5 of 5 with the penalty at 1. ArcFlare's agent and `fit` now send
  `repeat_penalty: 1` explicitly, which changes nothing on llama-server. Other
  harnesses send whatever they send, so for Codex or OpenCode on LM Studio,
  set the model's repeat penalty to 1 in LM Studio's own model settings.
- **Prefill speed.** LM Studio reports no token timings and has no
  `/tokenize`, so `fit` shows prefill as `—` there.

## Memory

llama-server's stock defaults assume RAM to spare - an 8192 MiB host prompt
cache and up to four models resident. On a machine whose RAM is mostly carved
out for VRAM, that is the biggest avoidable cost.

```
> arcflare memory
    lean       prompt cache 512 MiB - 1 model resident - sleeps after 5 min idle
  > balanced   prompt cache 2048 MiB - 1 model resident - sleeps after 15 min idle
    max        prompt cache 8192 MiB - 4 models resident - never sleeps
```

## Models too big for the GPU

A mixture-of-experts model uses a few of its experts for each token. When such a
model is too big for the GPU, ArcFlare runs part of it on the CPU, at a small context.
`arcflare stream on` uses llama.cpp's MoE cache instead (`--moe-cache-fit`): the
experts in use stay on the GPU, and the others are read from system memory, or from
the SSD when memory is too small as well. Use an NVMe drive for that: every expert
that is not in memory is a read from the disk.

This needs llama.cpp b13435 or newer (`arcflare engine install`). With an older one,
or when it does not load, part of the model runs on the CPU as before. Other models
do not change. `arcflare stream off` turns it off again.

It is off by default because we have not measured it on a graphics card: it can be
faster or slower than without. To compare both ways on yours, in a copy of this
repository:

```
node scripts/stream-test.js <model>
```

## Batch size

Physical batch (`-ub`) trades VRAM for prefill speed, and the trade is not
one-sided. Measured on a 35B-A3B at Q5, at the full 262144 context, three runs
each with under 1% spread:

| model | ubatch | ~1.4k prompt | ~8k prompt |
| --- | --- | --- | --- |
| 35B-A3B Q5 | 512 | 251 tok/s | 736 tok/s |
| 35B-A3B Q5 | 2048 | **349 tok/s** (+39%) | 657 tok/s (-10.7%) |
| 35B-A3B Q6 | 512 | 321 tok/s | 814 tok/s |
| 35B-A3B Q6 | 2048 | **471 tok/s** (+47%) | 613 tok/s (-25%) |

How much the long prompt loses depends on the model, so this is a real trade
rather than a free win. Agent turns skew short - a cached session re-prefills
only the tokens that changed - so the default takes the gain, and
`arcflare batch 512` reverses it if your work is long single prefills.

Because the batch also costs VRAM, it is the first thing given up when a model
does not fit: ArcFlare shrinks the batch and retries at the *same* context
before it considers halving the window. A few percent of prefill is worth far
less than the context it would otherwise buy.

## What runs best

Two questions, and they cost wildly different amounts to answer.

**What fits** is arithmetic over the GGUF header and your free VRAM. Every
model, instantly, nothing loaded:

```
> arcflare fit

  What fits  45.4 GB free on device

  + qwen3.6-35b-a3b:ud-q8_k_xl         36.4 GB  20 KiB/tok  256K  full 256K context - 5.0 GB of cache, 2.6 GB left over
  + qwen3.6-35b-a3b:ud-q6_k_xl         30.4 GB  20 KiB/tok  256K  full 256K context - 5.0 GB of cache, 8.7 GB left over
  + qwen3.6-35b-a3b:ud-q5_k_xl         25.3 GB  20 KiB/tok  256K  full 256K context - 5.0 GB of cache, 13.7 GB left over
  + tiel-coder-35b-a3b-mtp:ud-q5_k_xl  25.1 GB  20 KiB/tok  256K  full 256K context - 5.0 GB of cache, 13.9 GB left over
  + qwen3.8-27b:ud-q5_k_m              18.4 GB  64 KiB/tok  256K  full 256K context - 16.0 GB of cache, 9.6 GB left over
```

"Left over" is what remains *after* the cache that line just promised, not
before it. The 27B is the interesting row: the smallest file on the list, and
the only one whose cache costs more than a third of the device, because it is
dense - every layer attends, at 64 KiB a token against the MoE's 20.

**What runs best** cannot be computed. `arcflare fit --run` loads each model in
turn, at the context it would really use, and times it:

```
> arcflare fit --run

  qwen3.6-35b-a3b:ud-q5_k_xl         23.6 s  610 tok/s  57.5 tok/s  5/5 probes  256K ctx
  tiel-coder-35b-a3b-mtp:ud-q5_k_xl  24.8 s  509 tok/s  57.4 tok/s  5/5 probes  256K ctx
  qwen3.6-35b-a3b:ud-q6_k_xl         28.3 s  514 tok/s  53.6 tok/s  4/5 probes  256K ctx
    missed: code (hit the cap, still thinking)
  qwen3.6-35b-a3b:ud-q8_k_xl         32.1 s  551 tok/s  46.4 tok/s  5/5 probes  256K ctx
  qwen3.8-27b:ud-q5_k_m              31.8 s  176 tok/s  19.4 tok/s  5/5 probes  256K ctx

  Verdict

  fastest       qwen3.6-35b-a3b:ud-q5_k_xl  57.5 tok/s generating
  best prefill  qwen3.6-35b-a3b:ud-q5_k_xl  610 tok/s reading a prompt
  most context  qwen3.6-35b-a3b:ud-q8_k_xl  256K loaded
  most capable  qwen3.6-35b-a3b:ud-q5_k_xl  5 of 5 probes

  > use         qwen3.6-35b-a3b:ud-q5_k_xl
    fastest of the 4 that answered every probe
```

The headline on this machine: **a smaller model is not a faster model.** The
dense 27B is the smallest file here and generates at a third the speed of a 35B
that is twice its size, because the 35B is a MoE running 8 experts of 256. File
size predicts whether a model *fits*. It predicts nothing about how it runs.

### Which of these numbers to believe

Run the same measurement twice and the three columns behave completely
differently, so they are worth different amounts:

| | run 1 | run 2 | |
| --- | --- | --- | --- |
| generation, Q5 | 57.5 | 57.5 | **reproducible** - trust it |
| generation, 27B | 21.1 | 19.4 | ~8% |
| prefill, Q8 | 622 | 551 | ~11% - do not rank quants on this |
| load, Q8 | 1m 19s | 32.1 s | **meaningless** - the first run read 36 GB off a cold disk |

Generation is the number that holds still, which is lucky, because it is also
the one you feel. Prefill moves enough between runs that a 10% gap between two
quants is not a finding. Load time mostly measures your page cache.

### The probes

Five, run after the timings, checking that a model still does the things a
harness needs of it: obey an exact output format, emit clean JSON, do
arithmetic it cannot pattern-match, write a function that *actually runs* (in a
fresh V8 context with no `require`, no `process` and a timeout), and recall one
planted line from 4k tokens back.

Five probes cannot rank models on how well they write code, and this does not
pretend to. They catch something narrower: a model that has stopped being
usable as a tool-caller. That is why the recommendation is **gated** on them
rather than scored against them - of the models that answered every probe, the
fastest. A single blended score would look authoritative, encode nothing but
whichever weights got picked, and cheerfully recommend a model that cannot emit
JSON on the grounds that it cannot emit JSON quickly.

These models think before they answer, and thinking is charged to the same
budget as the answer. The first version of this scored three Qwen3.6 quants
4 of 5, all missing the same probe - not because they cannot write `add(a, b)`
but because they were still reasoning about it when the tokens ran out. A cap
that decides the verdict is measuring the cap, so running out of room now buys
one retry at triple the budget, which moved two of those three to 5 of 5. The
one that still misses it was still going after 4,608 tokens, and that is a fact
about the model rather than about the cap.

| flag | |
| --- | --- |
| `--run [model]` | load and measure - everything, or one model |
| `--quick` | a 2k prefill and a shorter sample |
| `--no-probes` | timings only |
| `--json` | the same data, machine-readable |
| `--clear` | forget every measurement |

Results are kept in `~/.arcflare/fit.json` and saved after each model, so a
twenty-minute run interrupted at model four keeps the three it paid for. They
also show up in `arcflare ls`, because a measured number beats anything a
header can tell you:

```
> arcflare ls
  qwen3.6-35b-a3b:ud-q8_k_xl         Q8_0 - 36.4 GB - 256K ctx - MoE 8/256    46.4 tok/s
  qwen3.6-35b-a3b:ud-q5_k_xl         Q5_K_M - 25.3 GB - 256K ctx - MoE 8/256  57.5 tok/s
```

A measurement of a file that has changed size since is flagged rather than
trusted - the same name over different weights is a different model.

## The agent

`arcflare agent` is a coding agent built for a model on your own GPU. Everything
about it follows from two facts: generation runs at tens of tokens a second, and
llama.cpp reuses its prompt cache only for the longest *unchanged* prefix.

So the prompt is append-only. The system message and the tool array are fixed
for the whole session. Discovered MCP tools and skill bodies arrive as tool
*results* rather than being spliced into the prefix - editing the prefix throws
the cache away and re-reads the session, and at ~250 tok/s prefill a 20k-token
session costs about 80 seconds to re-read.

```
> arcflare agent

  + 1 skill greet
  + mcp blender 67 tools
  + mcp desktop 23 tools
  + mcp ollama-subagents 9 tools
  + mcp ollama-research 8 tools
  prefix 1064 tok - window 256K - 107 mcp tools indexed (schemas on demand)

> widget.js has a bug in add(). Fix it and verify with node.

  * read_file widget.js
  * edit_file widget.js
  * bash node -e "const {add}=require('./widget.js'); console.log(add(2,3));"
    5

  Fixed. The bug was `a - b` instead of `a + b`.
```

**The loop guard.** A small thinking model wastes tokens in two ways that are cheap to
spot: it goes round one thought ("2 + 2 = 4. Let me check again. 2 + 2 = 4."), and it
makes the same call again hoping for a different result. The agent watches for both
(`lib/agent/loopguard.js`), with no second model:

- **Thinking that repeats is cut.** The reasoning is read as it streams. The same
  sentence four times (six for a very short one), or the same passage three times back to
  back, drops the request, and llama.cpp stops generating. The step is asked once more
  with thinking off and a one-line note riding on the last message, so the cached prefix
  is untouched. If the model loops again, the turn stops and says so instead of trying a
  third time.
- **Thinking has a ceiling per step**: an eighth of the context window, between 1,024 and
  4,096 tokens. Past it the same thing happens, with a note to act on the best idea.
- **The same look with the same result, a third time, is answered in one line.** That is
  `read_file`, `grep`, `glob`, `list_dir`, `skill_load` and `tool_search`, when nothing has
  been written or run since and the earlier result is at most eight calls back. The call
  still runs, so a file or log that changed by itself is always given in full.
- **A command is always run**, but the third identical result carries a note that running
  it again will not change it.

`/stats` shows what the guard caught. `ARCFLARE_LOOP_GUARD=off` turns all of it off, and
`ARCFLARE_THINK_CAP=<tokens>` sets the ceiling (`0` for none). The `arc-think-once` skill
in the store is the same idea as instructions, and every Arc now carries one sentence of it.

**MCP.** Servers are connected over stdio and their tools namespaced
`server__tool`. The model sees a one-line index, then calls `tool_search` to
pull the schemas it actually needs and `mcp_call` to run one. For 120 tools that
is 1,072 tokens instead of 7,573 - about 7x cheaper - and because the tool array
never changes, the cache survives every turn.

**Finding the right tool is part of the budget.** A miss costs two turns, which
on a local model is seconds of prefill and generation rather than milliseconds.
So `tool_search` ranks whole words in a tool's *name* far above the same word in
its prose, drops the words that match everything, and orders by how much of the
query a tool actually covers. The scorer this replaced gave every tool a point
for "the" in `render the scene`, and ties fell to whichever server was
registered first - the one with the most tools. Measured over 303 tools from six
real servers:

| | old | new |
| --- | --- | --- |
| right tool ranked first | 6 of 12 | **10 of 12** |
| right tool in the top five | 11 of 12 | **12 of 12** |
| tokens per search | 1,188 | **597** |

Half of that saving is the ranking and half is how a hit is written down. A
Pydantic-generated schema spends about forty characters on
`anyOf: [{"type":"string"},{"type":"null"}], "title": "Camera"` to say
"optional string", so results are rendered as a signature instead:

```
## blender__screenshot_render
Run a real render and return the image. engine: 'EEVEE' (seconds) or 'CYCLES'
(much slower, photoreal) - system_status lists what this Blender build has.
(engine?: string="EEVEE", samples?: integer=64, resolution?: integer[], camera?: string)
```

Per-argument documentation survives, because a wrong call costs a round trip and
the note explaining the argument is cheaper than the retry.

**Skills.** A skill is a directory with `SKILL.md` and YAML frontmatter.
Discovery reads only the first 4 KB of each file, so the index costs ~15 tokens
per skill and a body (often 1000+) loads only when the model asks for it.
`~/.arcflare/skills`, `.arcflare/skills`, and existing `.claude/skills` are all
picked up.

**Context.** Compaction trims the oldest tool results first, then drops whole
early turns - never the system prompt and never recent turns, so the cached
prefix stays intact. A dropped tool call takes the results answering it with
it: a `tool` message with nothing it answers is context spent on something the
model cannot interpret, during the one operation that only runs because context
is already scarce.

**Sampling.** Qwen3-class GGUFs publish the sampling they were tuned for under
`general.sampling.*`, and their thinking and non-thinking presets differ -
top_p 0.95 against 0.8. These models think, so the agent reads what the file
declares rather than assuming, and falls back to its own defaults only when a
model declares nothing.

**Tools.** `read_file`, `write_file`, `edit_file`, `list_dir`, `glob`, `grep`,
`bash`, plus `skill_load`, `tool_search` and `mcp_call`. Edits fail loudly on an
ambiguous or missing match rather than guessing. Shell commands go through a
refusal list for unrecoverable ones.

**Approvals.** Before a shell command, a file change or an MCP call, the agent
shows you all of it: the whole command (wrapped, not cut off), or a coloured
diff of what the edit or write will change, or the MCP tool and its arguments.
Then you choose:

| Choice | What happens |
|---|---|
| Yes | run it |
| Yes, and allow … for the rest of this session | per kind: shell commands and file changes are allowed separately |
| Edit the command first | shell only: change the command in place, then run that; the model is told what actually ran |
| Skip it | don't run it; the model is told you skipped it (with your reason, if you give one) and carries on |
| No | decline, as before |

Without a terminal (piped, scripted), shell and MCP calls follow `--ask`/`--yolo`
and file changes go ahead. A turn typed on your phone over `/rc` is still a
yes-or-no there.

**Auto mode.** The menu asks once, after the model and the context, whether
tools may run without stopping to ask - and remembers the answer, so the next
run starts the way the last one did. `--yolo` and `--ask` override it for a
single run, on `arcflare agent` and on `arcflare use` alike.

Every harness that runs tools is asked, not just the agent, because every one of
them can be started with its approvals off - and each is told in its own
language at launch, never by writing an approval setting into its config file:

| Harness | Auto mode is |
| --- | --- |
| **ArcFlare agent** | its own mode: no approval prompts; the refusal list for unrecoverable commands still applies |
| **OpenCode** | `--auto` - approves every permission it has not been told to deny |
| **Hermes** | `--yolo` - skips the approval prompts; the hardline blocklist still refuses what it refuses |
| **Hermes Desktop** | `HERMES_YOLO_MODE=1` - no flag exists, so the switch is thrown in the environment Electron hands its backend |
| **Codex CLI** | `--dangerously-bypass-approvals-and-sandbox` - `-a never` alone would still run everything sandboxed |

An approval argument you type yourself wins: `arcflare use codex --yolo -s
read-only` passes your sandbox choice through and adds nothing of its own. The
plain chat is never asked - it has no tools to approve.

**Project notes.** `AGENTS.md` and `ARCFLARE.md` — from the working directory
and from the git root above it — go into the system prompt once, at the start
of the session, so they sit in the cached prefix instead of being re-sent every
turn. A folder with neither has its `CLAUDE.md` read instead. Each file is
capped at 8 KB and all of them at 16 KB, cut on a line boundary. `/init` asks
the model to explore the repository and write a starter `AGENTS.md` (build and
test commands, layout, conventions), and asks before replacing one.

**Stopping a turn.** Ctrl+C stops the turn in progress — the generation, and
any shell command it started, with its whole process tree. What the model had
said so far stays in the conversation, marked as interrupted, so the next
message makes sense. At the prompt, Ctrl+C twice leaves.

**Undo.** Before `write_file` or `edit_file` changes a file, its previous
content (or the fact that it didn't exist) is kept, once per file per turn.
`/undo` shows the files the last turn changed and, once you confirm, puts them
back; `/undo 3` undoes the last three turns. The model is told with your next
message, so it reads the files again instead of trusting its memory. Changes
made by shell commands aren't tracked, and `/undo` says so.

**Sessions.** Every turn is saved to `~/.arcflare/sessions/`. Leaving prints
the command to come back; `arcflare agent --continue` resumes the latest session
in this folder, `--resume` lets you pick one (or takes an id), and a resumed
session comes back on the model it used unless you name another. Inside,
`/resume` switches, `/sessions` lists, and `/clear` starts a fresh conversation
(the last one stays saved). A resumed session gets today's system prompt with
the saved conversation after it, so edited project notes apply. Undo history is
saved with the session. The newest 200 sessions are kept.

| In a session | Does |
| --- | --- |
| `/clear` | New conversation; re-reads the project notes |
| `/resume [id]` | Switch to a saved session |
| `/sessions` | Saved sessions for this folder |
| `/undo [n]` | Revert the file edits of the last turn (or last n) |
| `/context` | What the prompt costs, by part, against the window |
| `/compact [what to keep]` | Summarise the older part of the conversation now, to make room |
| `/init` | Write a starter `AGENTS.md` |
| `/rc` · `/update` · `/report` | Remote control, updates, bug reports |
| `/stats` · `/tools` · `/skills` · `/bye` | |

**The machine server.** [`arcflare mcp`](#the-machine-server) is connected
automatically, so the agent can open applications, supervise background
processes, drive the desktop and smoke-test what it builds without any
configuration. Its twenty-six
tools cost 498 tokens of index instead of 3,106 of schemas, and `--no-machine`
or `ARCFLARE_NO_MACHINE=1` turns it off.

## The sandbox

```
arcflare sandbox -p "Read /input/sales.csv, add up the amounts and write total.txt" --folder ./sales
```

`arcflare sandbox` lets a local model do a task with a browser, a shell, Python, Node and git, in a container instead of on
your computer. The idea is NVIDIA's [NOCA](https://github.com/NVIDIA/NOCA), an agent whose limits are kept outside the
model; no code of it is used.

**Inside, it is never asked about.** The container has no network card, none of your files and no keys, so the model runs
commands, writes files and uses its own pages without asking.

**You are asked when something reaches outside:** the first time it wants a website, and before it presses a button or
sends a form on one. A link and typing without sending are not asked about. With no terminal to ask in, the answer is no.

| Option | What it does |
| --- | --- |
| `-p "task"` | The task. Without it you type it; after an answer you can go on with the next |
| `--folder <dir>` | Let it read a folder of yours, as `/input`. It cannot change it. Hidden folders such as `~/.ssh`, and your whole home folder, are refused; hidden files inside the folder you name can be read |
| `--allow a.com,b.org` | Sites (and their subdomains) it may reach without asking |
| `--rebuild` | Build the container again, with today's Chromium and Debian |

What it makes is in `~/.arcflare/sandbox/<date>-<id>`. The container is deleted when you leave. Ctrl+C stops the model.

On Linux without a working Docker it uses [bubblewrap](https://github.com/containers/bubblewrap) instead (the package
`bubblewrap`, often there already), with the same limits. That needs no administrator rights, but also systemd, git and
OpenSSL. The model then uses the programs of your computer, which it cannot change, so a browser or Python is only there if you have it.

Otherwise it needs [Docker](https://docs.docker.com/get-started/get-docker/) on Windows, macOS or Linux. The first start builds the
container from Docker Hub and Debian. Websites work over HTTP/1.1 only, so a page that needs WebSockets may not. It works with pages as text: it does not see pictures or control a desktop yet.
What it protects against, and what not, is in [SECURITY.md](SECURITY.md).

## Questions from GitHub

```
arcflare github qwen --repo you/project,you/other
```

While this runs, write a comment on a pull request or an issue, in the GitHub app on your phone or anywhere else:

```
/arc how do I solve this merge conflict?
```

The model on your computer reads the pull request and answers in a new comment, under your name. It gets the description
and the changes, and with a merge conflict also what the other branch changed in the same files. On an issue it gets the
issue and its first 100 comments. `/arc` alone, or `/arc review`, asks for a review. On a pull request that is posted as a review,
which only comments: it never approves or blocks.

- **Only you can ask.** It answers the account that the GitHub CLI is signed in with (`gh auth login`), or that `GH_TOKEN`
  belongs to. A fine-grained token needs "Issues" and "Pull requests", read and write, on those repositories.
- **It can only answer**, unless you start it with [`--work`](#let-it-do-the-work). The model has no tools here. It does not
  fetch or run the code, push or merge. You solve the conflict yourself.
- **Anyone who can see the repository can read the answers.** ArcFlare says at the start which ones are public.

It looks for new comments every 20 seconds, and only sees those written while it runs. Comments on a line of code are not
seen. At most 60,000 characters are read, less with a small context, and the answer says when something was left out. The
model stays loaded after an answer; `arcflare stop` frees the memory.

### Pick it under "Request reviews"

GitHub only lets you pick accounts that can see the repository, so this takes a second account. Its terms
[allow one free machine account](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) next to your
own, made by a person. Make it, and invite it to the repositories. Then make a
[classic token](https://github.com/settings/tokens/new) **while signed in as that account**, and start ArcFlare with it:

```
ARCFLARE_REVIEWER_TOKEN=<its token> arcflare github qwen --repo you/project --reviewer your-bot
```

In PowerShell, set it first: `$env:ARCFLARE_REVIEWER_TOKEN = "<its token>"`.

When you pick that account under "Request reviews", it posts the review. Requests by others are left alone. Requests
that you made while ArcFlare was off are answered when it starts.

- Give the token only `public_repo`, or `repo` when a repository is private. A fine-grained token
  [does not work](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
  for a repository that belongs to somebody else. Let it expire.
- On a personal repository, GitHub lets everyone you invite change the code, and so can this token. ArcFlare uses it only to
  ask who it belongs to and to post reviews. The model never gets it.
- Without the variable, ArcFlare uses the GitHub CLI's sign-in for that account, which may do more than that token.

### Let it do the work

```
arcflare github qwen --repo you/project --reviewer your-bot --work
```

With `--work`, a comment such as `/arc do fix the typo on the start page` makes the model do it. It works on a copy of the
repository in the [sandbox](#the-sandbox), so this needs Docker, or bubblewrap on Linux. The result is a **draft pull request** on a new branch.
It never changes a branch that exists, and it only merges with [`--merge`](#let-it-merge). On an issue it starts from the main branch, and on a pull
request from that one's branch, for work that somebody left half done.

Before it sends the work, the same model reviews it in a new conversation. That one sees the task and the change, not how the change was made, and it can run
the tests and open files. What it finds goes back to be corrected, at most twice. The pull request says what each review found. If the last one still finds something, it stays a draft, also with `--merge`.
A model misses part of its own mistakes, so read the result or have good checks, or let a second model review: start one on another port,
for example with `llama-server`, and add `--checker 8092`. When that one does not answer, the first model reviews. The review takes extra time, and it counts in the hour that a task may take.

While it works, one comment on the issue or pull request shows how long it has been busy, how many steps it took and the last one,
updated every 30 seconds. So you can follow it from your phone. It names files, programs and sites, never a whole command or the model's text.

You can also steer it with a comment on any issue or pull request in a repository that it watches:

| Comment | What happens |
|---|---|
| `/arc tell use the small icon` | The model reads it at its next step, within about half a minute |
| `/arc stop` | The task ends. What it changed so far becomes a draft |
| `/arc pause`, `/arc resume` | Nothing new begins until you resume. A running task goes on, so stop that first if you want |

A question waits until the task is done, because one model does one thing at a time. A pause ends when `arcflare github` is started again.

**Standby** is for work that somebody else normally does, such as a cloud model that can run out of credits. Write an issue
that begins with one of these lines, and the task below it:

```
/arc every 14 hours
/arc after 2 days
```

When nobody has changed that issue or commented on it for that long, the model does the task. So whoever normally does it changes the
issue each time, and then your computer stays out of it. `every` goes on, but waits while its last pull request is open. `after` makes one pull request.
Comments by others on such an issue count as activity, but the model does not get to read them.

- Without `--reviewer`, the pull request is under your own name. With it, that account opens it and needs the right to change
  code. The commit is in your name either way.
- The sandbox reaches no website. `--allow a.com,b.org` opens some, for example to install packages. What is in the
  repository can then be sent there too.
- Changes to hidden files and folders, such as `.github` and `.claude`, are left out (not `.gitignore`), because they can start
  programs. So are links and files over 5 MB.
  Files that look like keys (`.env`, `*.pem`, `*.jks` and such) are removed from the copy before the model sees it.
- A task ends after an hour or 150 steps. Meanwhile nothing else is answered. More than 200 changed files are not sent.
- Other programs of yours, such as GitHub Actions or a preview of your site, may run the code of the new branch.
  [SECURITY.md](SECURITY.md#questions-from-github) says what that means.

### Let it merge

```
arcflare github qwen --repo you/project --reviewer your-bot --work --merge
```

With `--merge`, a pull request that the model made is merged without you when GitHub's checks pass. So it is as safe as your
checks are, and you should start with a project that has good tests. One passed check is enough when none fails. It stays open, with a comment that says why, when

- a check failed, none ran, or there are conflicts;
- it deletes or renames a file, takes lines out of a test, or changes a test that an `Only:` line does not name;
- it changes `package.json` (so a release stays yours), lock and build files, `AGENTS.md`, `CLAUDE.md`, `rules/`, `scripts/`, or a file whose name has to do
  with licences, secrets, signing in, installing or updating;
- the issue has a line such as `Only: lib/posts.ts, docs/` and it changes something else. An `/arc every` issue needs that line,
  and so does every issue when you use `--allow`.

It stays a draft when somebody else wrote the issue, when the task is on a pull request, when the model stopped early or something was left out, or when its own review still
finds something or did not finish.
Comments by others are not given to the model. It does not read which checks your branch protection asks for; GitHub refuses the merge when one is missing. To stop a merge, close the pull request, push to it or make it a draft. Ctrl-C stops them all: what
was open then is left to you, also after a new start. `is:pr is:merged head:arc/` in GitHub's search lists what was merged.

## The machine server

`arcflare mcp` is an MCP server for the computer it runs on: it opens things,
runs things, looks at the screen, clicks and types, and tests the software an
agent just built. The agent connects it automatically; any other client takes
one line.

```bash
claude mcp add arcflare -- arcflare mcp      # Claude Code
arcflare mcp --install                       # or ~/.arcflare/mcp.json
```

Its tools, in groups:

| Group | Tools | |
| --- | --- | --- |
| Run | `run` `start` `logs` `input` `stop` `ps` | a command that finishes, or one that does not |
| Open | `open` `launch` `apps` `sysinfo` | a file or URL, an app by name, what the machine has |
| See and touch | `screenshot` `mouse` `type` `key` `windows` `focus` `clipboard` | eyes and hands on the desktop (Windows, Linux with X11, macOS) |
| Web | `web_search` `web_fetch` | search the web, and read one page as text |
| Browser | `browser_open` `browser_read` `browser_click` `browser_type` `browser_back` `browser_screenshot` `browser_close` | a real browser with no window: pages built by JavaScript, clicks, forms |
| Test | `project` `build` `test` `smoke` `http` | what a directory is, and whether what it built works |
| Blender | `blender` `blender_launch` `blender_run` `blender_render` | find it, start it, and work without a window |

**One part at a time.** The whole server is a lot to give a client that only
needs the screen or the web. Three parts run as servers of their own, and any
part can be kept or left out by name:

```bash
arcflare mcp desktop            # arcflare-desktop: screen, mouse, keyboard, windows, clipboard
arcflare mcp web                # arcflare-web: web_search and web_fetch
arcflare mcp browser            # arcflare-browser: the headless browser
arcflare mcp --only run,check   # parts: run open desktop web browser check blender generate phone
arcflare mcp --without desktop
```

In ArcFlare's own agent each has a switch (`arcflare mcp enable|disable desktop|web`,
or `--no-web` / `--no-desktop` for one run; the web switch covers the browser too), and
the agent's system prompt names the ones that are on with their exact tool ids, so a
model does not have to discover that it can browse. The phone's Tools screen lists the
three as servers an owner can switch on, and a fourth, `arcflare-phone` (the `phone` part:
`ask_phone`, `notify_phone`, `call_phone` and the local model tools), so the AI on the
phone and the agents started from it can ring, notify or ask you without editing
`mcp.json`. The phone tools are limited to 3 calls a minute from the phone's AI.

**Real calls.** `arcflare phone call "The tests fail on main, shall I look into it?"` rings the phone like any call, also
when the app is closed and away from home, and the local model talks with you: answer, interrupt it, hang up. Set it up
once with `arcflare phone call setup` (about 1.2 GB on disk: speech models that run on the processor, so the graphics card stays
with your model; `--brain http://127.0.0.1:<port>/v1` uses another model server on this computer), restart the hub, then
switch on **Calls from your computer** in the app under Tools. The phone button at the top of the app calls the computer. `--context <file>` tells the model what the call is about,
`--urgent` also rings when calls are muted and outside the hours you set, `--json` prints what was said. The phone
does not ring while the model is busy, and a call ends after 15 minutes. It knows the day and the newest ArcFlare versions, and looks up what
is recent: the weather at MET Norway, the rest at DuckDuckGo (or your own `ARCFLARE_SEARCH_URL`) and, when that gives nothing, Wikipedia. When DuckDuckGo asks for a captcha,
`arcflare phone search parallel` uses the company Parallel instead, without an account: it gets the search words and may train its models on them. When the model can see, **Camera on** in the call makes it a video call: the model
gets the last seconds of what the camera shows with each thing you say (a short clip when `ffmpeg` is installed and
something moves, otherwise one picture), and nothing of it is kept. A spoken yes never approves a command.
Your own program can act on calls: what it writes to `~/.arcflare/hub/call-about.txt` is told to the model in every call, such as which tasks you can give, and each
talk is in `~/.arcflare/hub/calls/<id>/transcript.json` when it ends. Speech recognition can be wrong, and someone else may hold your phone.
Google's push service wakes the app and gets only an encrypted blob through arcflare.net; the talk goes encrypted between
the phone and your computer. Needs Google Play services on the phone.

**The web tools** reach the public internet only: an address on this machine or this
network is refused, at every redirect. `web_fetch` returns headings, paragraphs, lists
and code, with links numbered, in parts for a long page. Set `ARCFLARE_SEARCH_URL` to a
SearXNG instance to send searches to your own server, or to `https://mcp.parallel.ai/mcp` for Parallel's search.

**The browser** drives a Chrome, Chromium, Edge or Brave already on the machine over the
DevTools protocol (Node 22 or newer; `ARCFLARE_CHROME` names one outright). A page comes
back as its text plus a numbered list of the links, buttons and fields on it, and the
model clicks and types by number. The profile is a fresh temporary folder each time: no
cookies, no sign-ins. It can open pages on this machine, so it is also how an agent
looks at the app it just built.

**Desktop control** uses PowerShell and user32 on Windows; on Linux with X11, `xdotool`
plus ImageMagick, maim, scrot or gnome-screenshot; on Linux with Wayland, `grim`, `wtype`
and `wlrctl` (plus `swaymsg` or `hyprctl` when you run sway or Hyprland); and
`screencapture` and `osascript` on macOS, which needs Accessibility and Screen Recording
permission.

Wayland works on sway, Hyprland and the other wlroots compositors, which let one program
see and control another. Dragging needs sway; on the others, click, scroll, typing and
windows work. GNOME and KDE do not allow it on Wayland at all, so there ArcFlare reaches
only XWayland windows, and `arcflare doctor` says to log in to the X11 session for full
control. The X11 and sway paths are tested against real sessions; mouse clicks on
Wayland were not verifiable in a sandbox without a mouse, and the macOS path has not been
run on a Mac yet.

**A verdict, then the evidence.** Any harness can already run `npm test`. What
it cannot do is read the result on a small context budget: 900 lines of TAP, of
which the answer is one number. So `test` runs the project's own command and
parses what came back - node:test, jest, vitest, pytest, cargo, go, dotnet and
mocha - and leads with the thing you needed:

```
tests FAILED - 1 of 3 failed - node:test - 216ms
$ node --test   (~\demo)
failing:
  - this one is broken
--- output ---
...
```

`build` does the same for compilers, pulling the error lines out of the log and
deduplicating them - a broken header in a C++ project prints the same error 400
times, and reading it 400 times helps nobody. When nothing recognisable was
printed, both say so rather than inventing a green run: a wrong summary is worse
than no summary.

**`smoke` is the honest end of "it works".** A build exiting 0 says nothing
about whether the thing runs, and a process still being alive says nothing about
whether it answers. So: start it, wait until the port opens (or the log matches,
or the process proves it is alive), fetch a URL, check the body, stop it again.

```
smoke: PASS
  started p1 (pid 7984) - $ npm start
  ready: port 8781 open after 2.8s
  GET http://127.0.0.1:8781/ -> HTTP 200 OK - text/html - 13ms
  stopped it again
--- response body ---
<h1>demo app is alive</h1>
```

**Processes are supervised, not fired off.** `start` returns an id, buffers the
output in a ring, and lets you read it, grep it, write to its stdin and kill it.
Killing means the whole tree - `npm start` is a shell that spawns node that
spawns a bundler, and killing the shell leaves the port bound so the next run
dies with EADDRINUSE. And "stopped" means stopped: `exit` and `close` are not
the same event, and a killed server whose grandchild still holds the stdout
handle would otherwise be reported as running forever.

**It picks a shell that can run what you wrote.** `auto` prefers Git Bash on
Windows, because a model writing `npm ci && npm test` is writing POSIX and
PowerShell 5.1 has no `&&` at all - it fails with a parser error that reads like
a broken build. `cmd`, `powershell`, `pwsh` and `bash` are all selectable per
call, and the answer says which one ran it.

**Opening.** `launch` resolves a name through PATH first, then the start menu,
so "blender" or "Visual Studio Code" works without anyone knowing the path;
`open` hands a file, folder or URL to the OS exactly as a double-click would.
Opening a window is not seeing it - for eyes and hands on the GUI, that is a
desktop automation server's job, and the instructions this server sends on
connect say so.

**Eyes and hands, without a native module.** Windows already ships everything
needed - GDI+ for the screen grab, user32 for synthetic input, WinForms for
SendKeys - so `screenshot`, `mouse`, `type` and `key` drive those through
PowerShell rather than binding a native addon. The install stays `git clone`.

Three details decide whether this works in practice. Screenshots are scaled on
the way out (a 4K grab is 8 MB of PNG and the answer to "where is the button"
does not need it), so every capture reports the scale factor and the conversion
back to screen pixels. The scripts call `SetProcessDPIAware` first - without it
a scaled display reports virtual coordinates, and every click lands in the wrong
place, consistently. And typed text is escaped for SendKeys, where `+^%~(){}[]`
are operators: type `100%` raw and you have pressed Alt. Anything long or
awkward is better set on the clipboard and pasted.

`focus` reports every other window that matched the title you gave it, because
focusing the wrong one and then typing puts real text somewhere real.

**Blender.** There is already a good MCP server for *driving* Blender - it
models, sculpts, lights and renders through the running application, and
ArcFlare reaches it like any other server. These four tools are deliberately not
that. They cover the part that has to be true before it can answer at all.

```
> blender
  blender  5.2.1
    exe    ~\Blender Foundation\Blender 5.2\blender.exe
    bridge port 9886: ECONNREFUSED
           nothing is listening - Blender is closed, or the MCP bridge addon is disabled
```

That distinction is the whole point. Every tool on the driving server fails with
the same connection error whether Blender is shut, open with the addon off, or
busy in a modal operator, and only one of those is fixed by starting it. So
`blender` asks the addon a real question - `system_status`, over its
length-prefixed TCP protocol - rather than checking whether the port is open,
because something else can hold the port and a busy Blender accepts the
connection and never replies. The port itself is read from the driving server's
own config: 9876 is the documented default, and on this machine that file moves
it to 9886 so two Blender addons can coexist. Hardcoding the default would have
talked to the wrong one.

`blender_launch` starts it and waits for the addon to answer, not for the window
to appear - Blender is on screen for several seconds before its sockets are up.

**Headless is usually the right answer anyway.** `blender_run` and
`blender_render` need no GUI, no addon and no port. Reading a `.blend` takes
about 2.5 seconds with Blender closed, and driving the GUI to do the same thing
is slower and less reliable:

```
> blender_run  expr: import bpy; print('objects:', [o.name for o in bpy.data.objects])
  blender_run: ok · 2.4s
  --- output ---
  objects: ['Camera', 'Cube', 'Light']
```

Both read the log rather than the exit code, because **Blender exits 0 after a
script raises**. It prints the traceback, finishes shutting down and reports
success, so anything trusting `$?` calls a failed render a good one:

```
> blender_run  expr: import bpy; bpy.data.objects['NoSuchThing']
  blender_run: FAILED · 1.4s
  KeyError: 'bpy_prop_collection[key]: key "NoSuchThing" not found'
```

`blender_render` applies the same rule to its output. Blender picks the real
filename itself - it appends the frame number and the format's extension to
whatever prefix it was given - so the only honest way to report where a render
went is to look for what appeared, and a render that wrote no file is a failure
whatever it exited with.

```
> blender_render  blend: scene.blend, engine: BLENDER_WORKBENCH
  render ok · 9.2s · 1 file(s)
    ~\...\arcblend-KwyZW3\frame_0001.png  1314 KB
```

**Limits.** The refusal list the agent uses applies here too, so `rm -rf /` and
friends are rejected before they are spawned. `--root <dir>` confines commands
to a directory, `--no-open` removes the tools that open, launch or touch the
desktop, output is capped per process, and nothing the server started outlives
the client that connected to it.

## 3D generation

`arcflare gen` turns an image into a mesh on your own GPU:

```
> arcflare gen 3d chair.png
  ✓ C:\work\chair-hunyuan3d-2mini.glb
  38,912 faces · 1.9 MB · 21.4s total · 14.2s shape · cuda
```

| Model | Size | VRAM | |
| --- | --- | --- | --- |
| `hunyuan3d-2mini` | 0.6B | ~5 GB | the default |
| `hunyuan3d-2mini-turbo` | 0.6B | ~5 GB | 5 steps with FlashVDM |
| `hunyuan3d-2` | 1.1B | ~6 GB, 16 textured | `--texture` paints it too |
| `hunyuan3d-2.1` | 3.3B | ~10 GB | most detailed shapes; texturing not wired up |
| `triposr` | 0.4B | ~6 GB | one forward pass, rough, instant |

These are PyTorch pipelines, not GGUFs, so there is no llama.cpp for them.
ArcFlare does the same job it does for llama-server: finds the pieces, checks
them, and supervises a worker (`lib/gen/worker.py`) that speaks one JSON object
per line. Everything a pipeline prints goes to stderr and only its tail is kept,
because the useful part of a failed diffusion run is the last traceback.

**Setup** creates `~/.arcflare/gen/venv`, clones the model's code and installs
its requirements, with torch filtered out. A requirements file that pins torch
would replace a working GPU build with whatever PyPI resolves to.

```bash
arcflare gen setup hunyuan3d-2mini --torch cuda     # NVIDIA
arcflare gen setup hunyuan3d-2mini --torch-from C:\path\to\python.exe
```

Torch is only installed when you name the build, because the wrong guess is a
multi-GB download that then runs on the CPU. On Windows with an AMD card there is
no official wheel at all, so `--torch-from` **borrows** GPU torch from an
environment that already has it. A `.pth` file makes the donor's packages
importable after ArcFlare's own, and pip never writes into the donor. The venv is
built from the donor's own base interpreter, because a 3.13 venv cannot load a
3.12 torch. torchvision has to come from the same place as torch: the PyPI
wheel next to a ROCm build fails at import with `operator torchvision::nms does
not exist`, so setup names it as missing rather than installing the wrong one.

Setup ends by importing the model's package on your actual device and listing
what is missing. `arcflare gen check <model>` reruns that check.

**Flags.** `-m` model · `--prompt` text → image → mesh (HunyuanDiT, hunyuan3d-2
family) · `-o` output · `--steps` · `--octree` (256 default, 380 finer) ·
`--faces` (simplify, default 40000) · `--seed` · `--texture` · `--keep-background` ·
`--device`. Backgrounds are removed automatically unless the image already has
transparency.

**From the agent.** The machine server adds `generate_models`, `generate_3d` and
`generate_job`. A first run downloads weights and a CPU run takes minutes, while
an MCP call has a ceiling, so `generate_3d` waits a bounded time and otherwise
returns a job id while the work keeps going. Jobs die with the server, because a
GPU job that outlives its client holds VRAM nobody can see.

## Speech

`arcflare gen tts` turns text into a `.wav` with an open TTS model:

```
> arcflare gen tts "Hello from ArcFlare. This voice was generated on your own GPU." -m qwen3-tts-0.6b
  ✓ hello-from-arcflare-this-voice-was-qwen3-tts-0.6b.wav
  5.28s of audio · 24.0 kHz · 248 KB · made in 43.3s · cuda
```

That run is real, on a Radeon 8060S through ROCm, with torch borrowed by
`--torch-from`. Measured with the model kept loaded between requests (the
resident worker, below), generation itself runs at roughly 8-9 seconds per
second of audio on this GPU. Loading is a few seconds, not the bulk of it.
A CUDA card should be much faster; this is an integrated AMD GPU.

| Model | Size | Clones | |
| --- | --- | --- | --- |
| `qwen3-tts` | 1.7B | — | default; preset voices, 10 languages, `--instruct` for tone |
| `qwen3-tts-0.6b` | 0.6B | — | the same voices, less memory |
| `qwen3-tts-clone` | 1.7B | yes | `--ref clip.wav --ref-text "…"` |
| `kokoro` | 82M | — | tiny; runs on the CPU too |
| `chatterbox` | 0.5B | yes | 23 languages via `--lang`; MIT |
| `voxcpm2` | 2B | — | 48 kHz, 30 languages; wants CUDA 12+ |
| `outetts` | 0.6B | yes | 14 languages |

**Each speech model gets its own environment** (`~/.arcflare/gen/envs/<name>`).
`qwen-tts` pins an exact `transformers`; in one shared venv, installing it
would downgrade the version Hunyuan3D runs on, and one model's setup would
silently break another. Torch is chosen the same way as for 3D (`--torch`,
`--torch-from`), and a model that names a preferred Python (Qwen3-TTS: 3.12)
gets it when it is installed.

Flags that cannot work are refused before anything loads: `--ref` on a model
that cannot clone, `--instruct` on one that ignores it, `qwen3-tts-clone`
without the clip's transcript. The worker measures the file it wrote, and a
"success" that produced no audio is reported as the failure it is.

The machine server exposes it as `generate_speech`.

**What was said on a call.** `arcflare gen setup whisper-large-v3` puts Whisper
large-v3 (Apache-2.0, 3.1 GB, needs a GPU) on this computer. After a call from an
agent it writes down the recording again, next to what the phone heard. Nothing is
downloaded without that command, and calls work without it.

**Resident workers.** A long-lived program (the desktop app) runs the worker
as `worker.py --serve` through `lib/gen/resident.js`: one process per
environment, jobs as JSON lines, the last model kept loaded so the next
request skips start-up and loading. It holds one model at a time, unloads
after 10 idle minutes and exits after 30, so idle generators give VRAM back.
The CLI still runs one-shot. `generate()` and `speak()` take the pool as a
`runner`.

## The store

`arcflare store` is one place for the three things you add to ArcFlare: skills, MCP
servers and models.

```bash
arcflare store                          # a menu: skills, MCP servers, models, Arcs
arcflare store skills                   # list; add <name> · add all · show <name> · rm <name>
arcflare store skills add code-review debug
arcflare store mcp                      # list; add <name> [arguments] · rm <name>
arcflare store mcp add filesystem ~/projects
arcflare store models                   # the hub (arcflare shop)
```

**Skills** are instructions the agent loads when a task calls for one: `code-review`,
`write-tests`, `debug`, `refactor`, `explain-codebase`, `git-commit`, `readme`,
`release-notes`, `security-review`, `web-research`, `check-web-app` and `desktop-task`.
Six more are written for the Arc models, as short numbered steps with a fixed report:
`arc-commit`, `arc-review-diff`, `arc-fix-failing-test`, `arc-read-codebase`,
`arc-write-tests` and `arc-think-once` (decide once, test the idea, move on).
Adding one copies its `SKILL.md` into `~/.arcflare/skills`, where the agent already looks.
A skill you wrote yourself under the same name is never overwritten or removed.

**MCP servers** give the agent tools. ArcFlare's own four (`arcflare`, `arcflare-desktop`,
`arcflare-web`, `arcflare-browser`) are parts of this program. The others (filesystem,
memory, sequential-thinking, git, time, Playwright, Context7, Blender) are made by other
people and run with `npx` or `uvx`. Adding one writes its start command into
`~/.arcflare/mcp.json`, which is where the agent, the phone hub and the desktop app look.
Before a third-party server is added the store shows who makes it and the exact command
that will run, and asks; in a script, pass `--yes`.

The catalogue ships with ArcFlare (`lib/store`), so the store works offline, and is
refreshed from arcflare.net when that answers. A search that finds nothing ends with exit
code 1. What comes from the network is held to a
launcher and a package name: an entry that wants a shell is dropped.

## The shop

`arcflare shop` browses the model hub from the terminal. You pick a shelf
(featured, "fits my GPU", or a category), then a model. It shows the model's
size, VRAM and licence, with a **fits / tight / too big** mark against the
memory actually free on your GPU. One keypress downloads it (`arcflare pull`)
or sets it up (`arcflare gen setup`). Hub entries whose command is only a
placeholder are shown as such and never run.

`arcflare shop best` picks for you: the largest base model of the Arc `arc`, ArcFlare's
general one, that fits the GPU memory free now, or its smallest when there is no GPU. It
names the model's licence. `--dry-run` says which without downloading. When none fits, or the
download fails, the exit code is 1.

The catalogue comes from arcflare.net/api/hub and is cached for six hours.
Offline, the shop uses the last saved copy, or on a machine that has never been
online, `lib/hub-snapshot.json`, which ships with the CLI. The header always
says which one you are looking at. `node scripts/snapshot-hub.js` refreshes the
snapshot before a release.

## Uninstalling

`arcflare uninstall` (or `delete`) lists every path it would remove, with its
size, then asks you to type `delete`. `--dry-run` only lists.

- It removes `~/.arcflare` (settings, keys, caches, the 3D and speech
  environments) and the `arcflare` command, and stops the server.
- It **keeps** downloaded models. `~/.arcflare/models` is kept unless you pass
  `--models`, and shared caches like llama.cpp's are always kept. Both are
  listed with their sizes, so you can delete them yourself if you want the space.
- It **does not edit** other programs' config. OpenCode's and Codex's files are
  listed with the `.arcflare-bak` backups made before ArcFlare first touched
  them.
- It refuses to delete an `ARCFLARE_HOME` that is your home folder, a drive
  root, or a folder with nothing of ArcFlare's in it.

## Remote control

Type `/rc` in `arcflare agent` or `arcflare run`:

```
  Remote control on · relay connected

  ██████████████████████████████████
  ██ ▄▄▄▄▄ █▄▀█▄ ▄▄██▀ ▄▀ ▀█ ▄▄▄▄▄ ██     a QR code of the link
  ██ █   █ █▀ ▄ █▀█▀▀   ▄▄█ █   █ ██
  …
  scan with your phone camera — or open the link below

  key   afrc_…
  open  https://arcflare.net/remote#k=afrc_…
```

Scan the code with your phone's camera, open the link on any device, or paste
the key into `/remote` on the site. You see the session as it happens, and what
you type goes to the model on your machine, from any network: the default relay
is arcflare.net, so the phone and the computer never need to share a Wi-Fi.

The QR code is drawn with the encoder in `lib/qr.js` (no dependencies). With
colour it is painted black on white so it scans on any terminal theme; with
`NO_COLOR` the light modules are drawn instead, which suits a dark terminal.
`/rc qr` or `arcflare rc qr` shows just the code, and `--no-qr` leaves it out.
The desktop app shows the same code under **Phone** in Chat.

- **Outbound only.** The session long-polls the relay (the website's
  `/api/rc/*` routes). Nothing listens on a port, so NAT and firewalls don't
  matter.
- **The key is the credential.** It is 24 random bytes, kept in
  `~/.arcflare/rc.json` with owner-only permissions. It travels in an
  `Authorization` header, never a URL. The relay files sessions under its
  SHA-256, and the link carries it in the fragment, which browsers do not send.
- **Approval follows whoever asked.** A turn typed in the browser asks the
  browser before running a tool, and no answer within five minutes is a no.
  Auto mode is auto mode everywhere.
- **Nothing is lost between two inputs.** The prompt reads from the terminal and
  the browser at once, and both sides hold their line until it is consumed:
  `Promise.race` does not cancel the loser, so a line typed during a remote turn
  would otherwise answer a promise nobody is waiting on any more.

The key persists, so a paired phone reconnects to every later session.
`arcflare rc rotate` cuts every device off. `arcflare rc relay <url>` points at
your own deployment (default `https://arcflare.net`). A self-hosted relay keeps
state in memory under `next start`, or in Redis (Upstash / Vercel KV) on serverless.

## Phone hub (`arcflare phone`)

Start, stop and talk to agents running on your computer from your phone, at home
with no internet, or from anywhere through an encrypted relay you switch on.

```bash
arcflare phone user add me          # make an account, here at the keyboard (no sign-up page exists)
arcflare phone root add ~/projects/app   # agents may only work inside folders you list
arcflare phone                      # start the hub; open the printed address in a browser on your Wi-Fi
```

What it does and does not protect:

- **Login.** Passwords are scrypt-hashed, sessions are random tokens (only their hash
  is stored), every device is its own session you can revoke, and repeated wrong
  passwords lock out with a growing delay.
- **Agents.** Every shell or MCP tool call asks your phone first; no answer in five
  minutes is a no, and auto-approve cannot be switched on from the phone.
- **Models.** Light, standard and hard tiers (`arcflare phone tier set`); the hard tier
  is only used when asked for.
- **AI on the phone** can use this computer's model and its Arcs for a chat, if an owner account picks it there. In ArcFlare
  Agent the phone's files stay on the phone and every change is approved there; the text it reads comes here and is not saved.
- **ArcProof programs from the phone** can be checked here, by an owner, with ArcProof installed (`arcflare arcproof`): only
  the text comes here, it is proven or refused, and it is never run.
- **The browser page** (`http://<your-ip>:7878`) is plain HTTP: on a Wi-Fi you do not
  trust, someone watching the traffic can read your password. It only answers private
  addresses. Use it on your own network, or use the app path below.
- **From the phone app or from outside the house** the phone and computer run an
  end-to-end encrypted tunnel (Noise, pinned to your computer's key). Pair once with
  `arcflare phone pair` (a QR you scan, then you confirm a 6-digit code at the
  computer). At home it talks to your computer directly over that tunnel and works
  with no internet; away from home it can use the relay, which carries only
  ciphertext: `arcflare phone relay on`. Revoke a phone with
  `arcflare phone devices revoke <id>`.
- **Deleting.** An agent's ⋯ menu has Delete (tap twice). It stops the agent and erases
  its saved conversation and undo history from this computer. Files the agent wrote in
  your project are not touched. Chats have Delete too.
- **One-time agents and chats.** Tick "One-time agent" when making an agent, or tap
  "One-time chat". Nothing about it is written to disk: no saved conversation, no entry
  in `agents.json`, and its undo snapshots live in a scratch folder (`~/.arcflare/onetime`) that is
  wiped with it and at every hub start. It deletes itself
  when you stop it, after it sits idle (5 minutes to 1 hour, your choice; 10 by default), when the hub
  shuts down, and, for a chat, when the model is stopped from the phone. A turn in
  progress or an approval waiting for you is not idle. Notifications for a one-time
  agent say that something happened, never what. Limits: it cannot remove files the
  agent wrote in the project, what you already copied, or anything the model server's
  own log may hold; and deleting a file is not a forensic wipe.
- **Status.** The Android app in `android/` is **not released**: it has not been built or
  run on a real phone, and release is blocked on the checklist in
  [SECURITY-LOG.md](SECURITY-LOG.md), which lists every finding, fix and open risk.

Nothing here makes running an agent safe: agents run with your privileges, and the
approval prompt is the last line of defence.

## Updates

ArcFlare checks for a new version at most every twelve hours, in a detached child
with a four-second timeout, and the next start prints one line:

```
  ↑ Update available: 1.1.0 → 1.2.0 · /update or arcflare update
```

`arcflare update` shows what it is about to install and asks first. A clone
fetches the official repository by URL (not whatever `origin` points at), lists
the incoming commits and fast-forwards only; an npm install is pinned to the
exact commit it found (`https://codeload.github.com/Hakeperty/ArcFlare-Code/tar.gz/<sha>`, no git needed), never a moving
branch. `--yes` skips the question. In a session, `/update` shows the commits
and `/update --yes` installs them. The background check only ever *checks*.

Updating from a fork is possible but never silent: `--source owner/repo` or
`ARCFLARE_UPDATE_SOURCE`, and every update that uses it says so.

A git clone also compares commits, so work pushed without a version bump still
shows up, and a clone that is *ahead* of main is never told to update backwards.

**Offline is a normal state.** The check fails silently and nothing waits on it.
Because ArcFlare has no dependencies, one tarball is the whole program:

```bash
arcflare update --pack                       # on a connected machine
arcflare update --from arcflare-1.1.0.tgz    # on the offline one
```

`--from` also takes a folder, such as a clone on a USB stick. A folder is packed
before installing, because `npm install -g <folder>` links rather than copies,
and the link breaks when the stick comes out. `arcflare update --off` or
`ARCFLARE_NO_UPDATE_CHECK=1` turns the checks off.

If you have installed [ArcProof](#arcproof-first), the same check looks for a new version of it, and `arcflare update` and `/update --yes`
install that too. `--from` does not: it uses no network.

## Security

ArcFlare runs models that run commands on your machine, with your privileges.
That is the point of it, and it is not a sandbox. [SECURITY.md](SECURITY.md)
has the threat model: what is gated and how (tool approval, the MCP trust
gate, pinned updates), what isn't, and how to report a vulnerability.

Short version: approve tools yourself on code you don't trust, read a repo's
`.mcp.json` before `arcflare mcp trust`, and use a container or VM when you
want real isolation.

## Tests

```bash
npm test
```

291 tests covering the places where being wrong is silent and expensive: the KV
cache maths, model id parsing, and the harness config writers - including that
they preserve unrelated settings, back files up, and refuse to overwrite a
config they cannot parse. The machine server adds its own: the JSON-RPC
handshake, process supervision, project detection, the test-output parsers, and
one end-to-end test that spawns the real server over stdio with ArcFlare's own
MCP client and has it build, test and smoke-test a throwaway project. The QR
encoder is checked against the spec's worked examples and read back by an
independent decoder for every version and mask it produces. The agent's
session features are tested on temporary folders: project notes and their caps,
undo across turns (including files a turn created), saved sessions and
`--resume`, and a turn interrupted mid-stream against a fake llama-server.

`arcflare fit` is tested without a GPU, by injecting the chat call: what gets
asked, in what order, with what token budget, and how the answers are judged.
That covers the parts a benchmark can be confidently wrong about in silence -
that prefill is measured on a prompt the cache has never seen, that generation
excludes prefill rather than blaming the model for a long prompt, that probe
code runs sealed off from the machine grading it, and that the recommendation
stays gated on the probes instead of trading them against tokens per second.

The Blender group is tested against the failures that look like successes -
a traceback under a zero exit code, a render whose output file never appeared,
a stale frame left over from the previous run - plus a stand-in addon that
speaks the real length-prefixed frame protocol over a loopback socket, so a
wrong header byte order fails here rather than only against a live Blender.

## Harnesses

ArcFlare serves the OpenAI API on **port 11434** — Ollama's port — so tools
already pointed at a local Ollama work with no config change.

A page in your browser cannot use it: llama.cpp refuses requests that come from another website,
or from another port on this computer. To allow a page, name its address before the server starts:
`LLAMA_ARG_CORS_ORIGINS=https://example.com arcflare serve --restart` (several with commas, `*` for
all; on Windows `set` the variable first). Programs on this computer are not affected. One in
Docker Desktop that calls `host.docker.internal` is: allow `http://host.docker.internal:11434`.

When it does need to write config, it backs the file up first
(`<file>.arcflare-bak`) and only touches the keys it owns.

| Harness | How it's wired |
| --- | --- |
| **ArcFlare chat** | Built-in streaming REPL |
| **ArcFlare agent** | Built in: tools, MCP and skills, no config to write |
| **OpenCode** | Adds an `arcflare` provider to `opencode.json(c)` with the real context limit |
| **Hermes** | Uses `hermes config set` — its own tool, never hand-edited YAML. Also sets `terminal.cwd`, or its tools run in your home directory |
| **Hermes Desktop** | Same config, launched via `hermes desktop --skip-build` when the packaged app already exists |
| **Codex CLI** | `[model_providers.arcflare]` in `~/.codex/config.toml`, `wire_api = "responses"` |
| **DeepSeek Harness** (`dsh`) | ArcFlare's own overlay at `~/.arcflare/harness/dsh.patch.yml`, launched as `dsh web --patch …`, so your dsh profile is never edited. Auto mode: `DSH_PERMISSION_MODE=danger-full-access` |
| **Codewhale** (formerly DeepSeek-TUI) | One `[providers.arcflare]` table in `~/.codewhale/config.toml`, launched with `--provider arcflare`. Auto mode: `--full-access` |
| **Deep Code CLI** | `env.MODEL` / `BASE_URL` / `API_KEY`, `model` and the context window in `~/.deepcode/settings.json`. Approvals follow that file's `permissions` (default allow all); there is no flag to pass |

```bash
arcflare use opencode qwen3.6-35b-a3b     # configure and launch
arcflare use hermes                       # last model, or pick one
arcflare harness update                   # update every installed harness
arcflare harness update codex             # just one
arcflare harness update --dry-run         # show what would run
```

`harness update` uses each tool's own updater and prints the command before it
runs: `npm install -g @openai/codex@latest` (or `brew upgrade` for a Homebrew
install), `opencode upgrade` (or npm, into the folder it was installed in, so
OpenCode bundled with Hermes is updated there), `hermes update`, `codewhale update`, npm for `@deepseek-ai/dsh` and `@vegamo/deepcode-cli`, `claude update`.

## Layout

```
bin/arcflare.js   CLI and the interactive menu
lib/ui.js         colours, arrow-key select, spinner
lib/gguf.js       GGUF metadata reader + KV cache maths
lib/fit.js        what fits, and what measurably runs best
lib/models.js     model discovery
lib/engine.js     llama-server supervision
lib/lmstudio.js   LM Studio as the engine (lms CLI, import by link)
lib/harness.js    harness detection, config wiring, launch
lib/agent/        the agent: loop, tools, MCP client, skills, context,
                  project notes, undo checkpoints, saved sessions
lib/mcp/          the machine server: transport, processes, projects, probes,
                  desktop control, Blender
lib/gen/          3D generation: model registry, setup, the Python worker
lib/rc.js         remote control: key, relay session, the two-source prompt
lib/github.js     arcflare github: questions in GitHub comments
lib/github-work.js  its --work: a task done in the sandbox, sent as a draft pull request
lib/github-merge.js its --merge: what has to hold before such a pull request is merged
lib/update.js     update checks and installs, online and offline
lib/report.js     arcflare report: validate and send to arcflare.net
lib/harness-update.js  arcflare harness update: plan and run each updater
bin/arcflare-mcp.js  stdio entry point for the machine server
```

## Help and contact

Questions and help: [arcflare.owner@gmail.com](mailto:arcflare.owner@gmail.com). News: [Bluesky](https://bsky.app/profile/arc-flare.bsky.social). Bugs: `arcflare report` or
[arcflare.net/report](https://arcflare.net/report). Security problems: see [SECURITY.md](SECURITY.md).

## Licence

MIT
