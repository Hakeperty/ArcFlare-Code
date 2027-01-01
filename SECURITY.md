# Security

ArcFlare is a local execution environment for AI tools. It runs a model, and
that model can run commands, start MCP servers, read and write files and, with
the machine server, operate your desktop, all **with your privileges**. That is
what it is for. It is not a sandbox, and nothing below turns it into one. The
exception is `arcflare sandbox`, which has [its own section](#the-sandbox).

This page says what is gated, how, and what isn't, so you can decide where to
run it.

## Threat model

| Who | What they could try | What stands in the way |
| --- | --- | --- |
| A repository you cloned | A `.mcp.json` that starts a process or sends your env vars somewhere | The trust gate (below). Nothing in a repo's MCP config runs until you approve its exact content |
| A model, or a prompt injection it read | Run a destructive or exfiltrating command | Tool approval (below), plus a refusal list for obviously destructive commands. The refusal list is a seatbelt, not a boundary |
| The update channel | Ship you code | Updates come only from the official repository, show what they install and ask first; npm installs are pinned to an exact commit |
| Someone with your remote-control link | Type into your session | The key is 192 random bits, carried in the URL fragment (never sent to the server); the relay stores only its SHA-256. `/rc off` ends it, `arcflare rc new` replaces the key |
| A website open in your browser | Use your model through the local API, or read its answers | ArcFlare starts llama.cpp with `LLAMA_ARG_CORS_ORIGINS=localhost`, which refuses pages from any other address, also another port on this computer. Set that variable yourself to allow some. It needs a llama.cpp build that knows it. LM Studio, Strata and Basalt have their own rules |
| Malware already on your machine | Read `~/.arcflare` | Out of scope. OAuth tokens there are files: `0600` on macOS/Linux, ACL'd to your user on Windows |

## What runs with your privileges

- **The agent's `bash` tool** (`lib/agent/tools.js`) runs `/bin/sh -c` (or the
  Windows equivalent) as you.
- **MCP servers** (`lib/agent/mcp.js`): a stdio server *is* a process ArcFlare
  spawns; a hosted one receives whatever headers its config names.
- **The machine server** (`arcflare mcp`): process control, files, the clipboard,
  screenshots, mouse and keyboard. It is a privileged interface by design.
  `--no-open` removes the desktop tools; `--tools` prints what is exposed.
- **Harnesses** you launch (Codex, OpenCode, Hermes) apply their own rules.

## What is gated, and how

**Tool approval.** The agent asks before every `bash` and MCP tool call, in the
terminal or on the `/rc` page, unless you chose auto mode (`--yolo`). Without a
terminal and without auto mode, the answer is no.

**The MCP trust gate** (`lib/agent/trust.js`). Config from your home directory is
yours and not gated. Config from the working directory, a repo's `.mcp.json`,
starts nothing until you run `arcflare mcp trust`. That command prints every
command it would run, every host it would connect to and **every environment
variable that would be sent and where** ("sends $GITHUB_TOKEN to
api.example.com"), then asks. What is recorded is a fingerprint of the
command, args, env, cwd, url, headers and token, so any change to any of those
needs approving again. `arcflare mcp untrust` withdraws it.

**Updates** (`lib/update.js`). The background check only checks; it never
installs. `arcflare update`:

- fetches from `https://github.com/Hakeperty/ArcFlare-Code.git` by URL, not
  from whatever `origin` a clone points at;
- lists the incoming commits and asks before fast-forwarding (`--ff-only`;
  a diverged clone is refused);
- for npm installs, resolves `main` to a full commit sha first and installs
  exactly `github:Hakeperty/ArcFlare-Code#<sha>`;
- uses another source only when you name it (`--source owner/repo` or
  `ARCFLARE_UPDATE_SOURCE`), and says so every time.

**ArcProof** (`lib/arcproof-install.js`). `arcflare arcproof` downloads a compiler, which is a program, from the releases of
`Hakeperty/ArcProof`, only after you asked for it once. The size and the SHA-256 checksum come from GitHub too, so they show that a
download is complete and was not changed on the way. They do not help when the release itself is bad, or the GitHub account is taken over.
Its texts are taken only under expected names, inside `~/.arcflare/arcproof`.

This trusts GitHub and the repository's maintainers. There are no signed
releases yet. If that is not enough for you, read the commits it lists, or
update offline from a copy you reviewed (`--from`).

**OAuth tokens** for hosted MCP servers live in `~/.arcflare/oauth.json`:
`0600` on POSIX, and on Windows the file's inherited ACL is replaced with a
single grant to your user. `arcflare mcp logout <server>` or `--all` deletes
them. They are refreshable credentials. Treat that file like an SSH key.

## The sandbox

`arcflare sandbox` (`lib/sandbox/`) runs a model's tools in a Docker container. The model and ArcFlare stay outside; what
the model writes is treated as hostile. The limits do not depend on the model:

- **No network.** The container is started with `--network none`. Its only way out is a pipe to ArcFlare, which makes each
  web request itself: to sites you allowed, on ports 80 and 443, and never to an address on your computer or network.
- **A request cannot slip to another site.** The container does not get a tunnel, in which a command could ask a shared
  server (Cloudflare, say) for a site you did not allow. ArcFlare reads each request and sends it again under the allowed
  site's own name, and checks that site's certificate. To do that it sees the content of https requests from the sandbox, on
  your computer; it keeps none of it.
- **None of your files.** Only a new, empty work folder is writable. `--folder` is mounted to read only. Refused are a
  folder that holds your home folder, hidden folders such as `~/.ssh`, `~/Library`, `AppData` and ArcFlare's own.
- **No keys and no rights.** Your environment is not passed on. All capabilities are dropped, and processes and memory are
  limited.

What it does not do:

- **The list of sites is the boundary, the questions about buttons are not.** A command can send data to any site you
  allowed without a question. Allow a site only if the model may also send it what is in `--folder`.
- **Everything in `--folder` can be read,** hidden files in it too, such as `.env` or a `.ssh` inside it. Only the folder you
  name is checked, not what it holds. The start of a session names the hidden items at its top.
- Allowing a site allows its subdomains. On shared hosts (`github.com`, say) that includes other people's pages.
- Typing into a page is not asked about, but some pages send what is typed before you press anything.
- Chromium's own sandbox is off in the container, so a page that breaks out of the browser is in the container, and what
  holds it there is Docker and the Linux kernel.
- **On Linux without Docker, bubblewrap makes the sandbox.** Network, files, environment, memory and processes are limited the
  same way, with systemd for the last two. It is a little weaker: Docker's filter of system calls is not there, so more of the
  kernel can be attacked, and the model can read the programs in `/usr`. Nothing of `/home` is there, and of `/etc` only
  fonts, certificates and how libraries are found.
- Results are made by a model that may have read hostile pages. Look at a script before you run it on your computer.

## Questions from GitHub

`arcflare github` (`lib/github.js`) asks GitHub for new comments. Nothing connects in, and no self-hosted runner is
installed: GitHub [advises against those](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners)
on public repositories, where a pull request from a stranger could run code on your computer.

- Only comments by the account of the token are answered, compared by its number and not its name. Whoever can write
  comments as you, such as an app you gave access, can ask too.
- A pull request can hold text that steers the model. Without `--work` the model has no tools, so the worst it can do is a wrong answer
  posted under your name. In an answer, `@name` is broken up so that it mentions nobody and starts no bot, pictures are
  not loaded, a link shows where it goes, and the first line is always ours, so an answer is never a command to another bot.
- With `--reviewer`, a second account posts reviews when you pick it under "Request reviews". Only requests by your own
  account count. A review always has the kind `COMMENT`: it never approves or blocks. The token of that account can often
  change code, because GitHub gives that to everyone invited to a personal repository. Give it the smallest scope, keep it
  like a password, and delete it on GitHub when you stop using it.
- Errors are shown in the terminal and not posted, because they can hold paths of your computer.

With `--work` (`lib/github-work.js`) the model changes files, on `/arc do` and for standby issues. Both only count when your
account wrote them. Somebody with write access can edit your issue, and then what they wrote is the task.

- The model works in [the sandbox](#the-sandbox), on a copy without git remotes, tokens or files that are named like keys. A key
  under another name is not noticed. Websites are closed unless you name them with `--allow`.
- On your computer the changed files are only read, after the container is gone. Links are not followed, and git is not run on
  the folder, because git settings that a model wrote could start a program.
- Your token only makes a new branch, a draft pull request and a comment. Without `--merge`, no branch that exists is changed.
- Changes to hidden files and folders are refused, except `.gitignore`: workflows, and settings such as `.claude`, `.husky` and
  `.npmrc`, can start programs. **But a workflow or a hosting service that runs on every branch runs the model's code**,
  with whatever secrets that run has. Text by strangers in the issue can steer that code. Before you write `/arc do` on
  something a stranger wrote, read it, and keep secrets out of runs on branches that are not merged.
  For a standby issue the model only gets your own text and comments.
- Read a pull request by a model as you would one by a stranger.

With `--merge` (`lib/github-merge.js`) nobody reads it. Code decides, not the model: your own issue, passed checks, no deleted files or
weakened tests, and no files about releases, licences, rules, signing in, updates or the sandbox. That does not stop everything. A page that the model
reads, on a site you opened with `--allow`, can steer what it writes, and checks only find what they look for. So with
`--allow`, and for every `/arc every` issue, the issue must name the files that may change. If your main branch goes live by itself, so does a mistake.

## Recommendations

- Run auto mode only on code you trust. On anything else, approve each tool.
- Read a repo's `.mcp.json` before trusting it, and look at the "sends …" lines.
- Don't keep secrets you don't need in the environment you start ArcFlare from.
- For real isolation, use `arcflare sandbox`, or run ArcFlare (or the harness) in a container, a VM, or a
  separate user account. Nothing inside the process is a substitute.
- Leave the machine server off unless a harness needs it, and prefer
  `--no-open` when it doesn't need the desktop.
- `arcflare rc new` if your remote-control link was ever shared by mistake.

## Reporting a vulnerability

Please don't open a public issue for a vulnerability. Use a
[private security advisory](https://github.com/Hakeperty/ArcFlare-Code/security/advisories/new)
on GitHub. For everything else, bugs, complaints and ideas, there's
[arcflare.net/report](https://arcflare.net/report) or `arcflare report`.

## The phone hub and the relay tunnel

`arcflare phone` adds a login-protected hub, an encrypted tunnel to a paired phone,
and a draft Android app. The record of what was attacked, found, fixed and left open
is [SECURITY-LOG.md](SECURITY-LOG.md); read its "Not covered" and "Residual risk"
sections before relying on any of it.

| Who | What they could try | What stands in the way |
| --- | --- | --- |
| A stranger on your Wi-Fi | Guess the password, reach the hub from a public address, replay or inject traffic | Login throttling and per-device lockout; the hub only answers private addresses and has a Host allowlist; the app path is Noise-encrypted and pinned to your computer's key, so an impostor at your address only makes the handshake fail |
| The relay operator or a network attacker | Read or alter traffic, replay old frames | End-to-end encryption between the paired phone and your computer, strict counters, pinned key; the relay sees only ciphertext and metadata (timing, sizes, addresses) and can deny service |
| Google, arcflare.net or the network, during a real call | Read or fake a wake-up, listen in | The wake-up is encrypted with a key that only the phone and your computer have, and the app ignores one it cannot open; the talk uses fresh keys from the same one. They still see that a call happens, when and for how long |
| Someone holding your locked phone | Answer a real call and talk to the model | The call's screen leads nowhere else in the app, and the model on a call can run nothing, only search the web. But if you let a program act on your calls (`call-about.txt`), it takes what they say for your words: give it nothing that must not happen that way. They do hear what the call is about. They cannot turn the camera on until you once allowed it with the phone unlocked; from then on they can show the model something |
| Someone with a stolen QR or phone | Pair their own phone, keep using yours | A pairing is one-time, expires in 10 minutes, and must be confirmed with a code at the computer; `arcflare phone devices revoke` cuts a phone off |
| A malicious web page or app on the phone | Open the pairing screen with a link to the attacker's own hub | Only the user checking the fingerprint and the "Replace" wording, plus a typed part of the old fingerprint; this phishing risk remains |

Not covered: plain-HTTP browser use on a network you do not trust (readable by anyone
watching); a compromised computer or unlocked phone; the Android native layer, which
has not been built or run on a device; and anything an approved agent command does.
