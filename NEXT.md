# Next updates for the CLI and the phone app

What is waiting, in order, and what to do for each. Update this file in the same commit as the work it describes.
Last checked: 2026-12-21 (sections 1, 2 and 7).

## 1. Finish `arcflare abliterate`

It is in CLI 1.6.0. One complete run was made on 2026-12-21: Qwen3 0.6B refused 50 of 100 test requests before and 1
after, in 3 min 32 s on a CPU, and the Q8_0 copy answers. Its docs page, credits and post are live.

Still to do: a run with llama-quantize (Q4_K_M), a larger model on a GPU, and how much worse the copy is at other things.

`arcflare engine lmruntime` shipped in 1.5.0: the owner said to keep it on 2026-12-21, knowing that it reads LM
Studio's private settings and that LM Studio's App Terms allow integration only "through Company published interfaces".
If LM Studio objects, remove it together with its post and its row on the commands page.

## The sandbox (`arcflare sandbox`): goals

Asked for by the owner on 2027-01-01: ArcFlare's own take on NVIDIA's NOCA, as safe as a sandbox makes it, on Windows,
macOS and Linux, with a local model. The first version has a browser (as text), a shell and files. Next, in order:

1. **A desktop to watch.** A screen inside the sandbox that a model with vision can use, that you can see live and take over
   with the mouse, and new instructions while it works (today: Ctrl+C, then type).
2. **Try it on Windows and macOS.** It has run on Linux only.
3. Voice, after that.

## Moving to Rust

The owner asked for this on 2026-12-22, in steps, on the working branch. The plan, what is done and how to test it are in
`rust/README.md`. The desktop app loads this repo's JavaScript directly in 19 places, so it stays on the Node version until
the Rust one has proven itself.

## 2. Not tried on real hardware

`arcflare gen image` with the real FLUX.1 schnell (it ran here with a tiny test model only, because the weights need a
Hugging Face login and a 24 GB card), `arcflare gen video` on a GPU, Whisper after a call, and the two call tones on a phone.

## 3. Run the Android app on a real phone

Nothing in the native layer has run on a device yet. Each call post says so, and that should stay true until it is
tested.

Do: build the APK in CI, install it, and go through "Unverified on a real device" in `android/README.md` (17 items),
then a full call: ring, answer by voice, by message and by one tap, a missed call, and a timed call. Also try
**Update the app** on the pairing screen once a newer APK is on the site. Write down what failed.

The owner has a Galaxy S24 Ultra (Snapdragon 8 Gen 3) to test on, once the download is on arcflare.net.

To put a new version on the site, so phones can update without a computer: build it unsigned in CI, sign it with the
release key and publish it with `scripts/site-publish.js`. Rule 9 in `Hakeperty/Arcflare-rules-for-claude`
(`rules/09-android-signing.md`) has the steps and says where the key is kept. Never make a new key: the keys of
1.0.450271 and of the first 1.0.457825 build were lost, so 1.0.450271 has to be uninstalled once, and it has no
**Update the app** button either.

## 4. Repository settings only the owner can change

From `SECURITY-LOG.md` #30: create the `android-release` environment with required reviewers, move the signing
secrets into it, and add a ruleset for `v*` tags. The code side is done.

## 5. Open security items

- `complaints.md` #5: the updater installs from GitHub with no signature check.

## 6. Rules copy

`rules/` here is an old copy (it still has `05-push-review.md`). The rules now live only in
`Hakeperty/Arcflare-rules-for-claude`. Branch `claude/model-rules-governance-inor9w` removes the copy and the push
review workflow.

Do: the owner decides, then merge it or delete it. The same branch exists in the site and desktop repos.

## 7. Old branches

Each is ahead of main and was never merged. Merge it, take what is still useful, or delete it:

| Branch | Last commit | What |
|---|---|---|
| `ccr-1810ee6f-mm3fjl` | 2026-10-24 | Models behind Hugging Face cache symlinks; explain a taken port |
| `ccr-2fc74506-m4dm0u` | 2026-11-09 | Phone UI: answers repaint once per frame |
| `ccr-316a2eeb-mf1abr` | 2026-10-08 | `arcflare cluster`: one model across several computers |
| `ccr-33152f22-ewtfyk` | 2026-10-26 | Windows test fixes, refuse public Host IPs |
| `ccr-40e1a41c-rg18yz` | 2026-11-10 | `arcflare auto` |
| `ccr-882eaf18-777klu` | 2026-10-11 | Bundled model hub snapshot |
| `ccr-f1048945-e81rq0` | 2026-10-09 | Kitten TTS 0.8 |
| `lmstudio-engine` | 2026-11-06 | LM Studio engine |
| `claude/ui-review-workflow-optimize-3krdjx` | 2026-11-10 | Compared with today's code on 2026-12-21: the fixes are in. Only looks are left: larger touch targets in the queue and agent bar (8c402cc) and room under the last agent card (7e676f4) |
| `claude/app-design-blog-model-optimization-0r2qmy` | 2026-11-12 | Only the Sponsor button is left |

## 8. AI on the phone: what is done and what comes next

Done on `ccr-567071cc-cm0onr`: Local AI in the app (Arc Pocket on Qwen3 0.6B, 1.7B or, with 12 GB of RAM, 4B, llama.cpp on the CPU), with
the notice before download, Models and storage, and settings per chip. See "Local AI" in `android/README.md`.

Next, in this order, each as its own commit:

1. **Test Local AI on real phones** (step 3 above): a Galaxy S22 or later, a Pixel, and one MediaTek phone. Write down
   speed, heat and battery for each, and adjust `CHIPS` in `lib/hub/ui/localai.js` from what you see.
2. **Two Android builds from one project**: done. Gradle product flavors `chat` (ArcFlare, `net.arcflare.app`) and
   `agent` (ArcFlare Agent, `net.arcflare.app.agent`); the agent's code is in `android/android/app/src/agent`. CI builds
   and inspects both. ArcFlare Agent updates from its own `android-agent.json` on the site.
   Still to do: sign the agent APK and put it on the site behind its own warnings (rule 9 has the signing steps;
   `site-publish.js --agent`), with its section on /android, its docs and its post.
3. **The on-phone agent (agent build only)**: tools always run on the phone, each one shown and approved.
   1. Files, only in folders picked with Android's folder picker: done, with search, edits shown before they happen,
      moving, copying, a bin and undo (see "Files for Arc Pocket" in `android/README.md`, with the measurements).
      Still to do: try it on a phone (item 20 of "Unverified on a real device" there).
   2. The person picks the model for each chat, one on the phone or the paired computer's: done
      (`lib/hub/phonechat.js`). Still to do: try it from a phone through the tunnel, and measure bigger models.
      An ArcProof program can be checked by the paired computer: done (`lib/hub/arcpcheck.js`), only the text goes there.
      A compiler on the phone itself is point 6.
   3. Next: phone actions the person finishes: open apps and links, alarms and timers, calendar events, drafted texts and
      emails, sharing. Each opens Android's own screen.
   4. Reading notifications (NotificationListenerService, switched on in Android settings). It can see message
      previews from every app, so the warning says so.
   5. Controlling other apps (AccessibilityService): tap, type, read the screen. It can see everything, passwords
      included, and Google Play allows it only for uses an app declares and Google approves, so plan on the agent
      build coming from arcflare.net only. It gets the loudest warning, an off switch in the app, and a notice while
      it is active.
   Each new tool gets its own warning screen, and its permission or service goes in `src/agent/AndroidManifest.xml`
   only, so the chat build never asks for it.
4. **NPU (Snapdragon)**: ONNX Runtime with Qualcomm's QNN libraries. Stopped until the owner decides
   ([rule 6](rules/06-licensing.md)). Read on 2026-11-14: the POM of `com.qualcomm.qti:qnn-runtime` 2.51.0 on Maven
   Central names the "Qualcomm AI Hub Model License" (softwarecenter.qualcomm.com, `licenses/ai_model_hub/v1/LICENSE.pdf`).
   That text allows distributing "the Software solely in object code format and as incorporated in Your software
   application", never by itself, and has us indemnify Qualcomm for apps we post for download (section 9a), forbids
   reverse engineering (2a) and lists uses the software may not be put to (2c). It does not name the QNN libraries,
   and the licence of the QNN SDK itself (Qualcomm AI Engine Direct) could not be opened without an account. So we
   cannot yet say the libraries may be bundled. Models for the NPU are compiled per chip.
5. **Faster model files**: 4-bit files (Q4_0) run faster on ARM than Q8_0, but Qwen's own repos publish only Q8_0 for
   these sizes (checked on Hugging Face, 2026-11-14). Community quants need their licence read (rule 6) and a measured
   speed and quality gain on a phone before they are offered. Read on 2026-11-14: `unsloth/Qwen3-0.6B-GGUF` and
   `unsloth/Qwen3-1.7B-GGUF` have Q4_0 and Q4_K_M, say apache-2.0 on the card and link Qwen's LICENSE, but carry no
   LICENSE file of their own. `ggml-org` says apache-2.0 and has one 4-bit file per size. `bartowski` and
   `MaziyarPanahi` state no licence, so they are out. Read the card again and take the size and SHA-256 from the file
   page on the day a file is added; nothing has been measured on a phone.

6. **ArcProof checked on the phone itself** (a proposal, nothing is built). Today the compiler is one x86-64 Linux program
   of 1 MB, so a phone must ask a computer. Checking needs no machine code for the checked program: of the compiler's
   52,000 lines, the 10,000 of `compiler/writer` are only for that. But the compiler itself has to run on ARM64. Three ways:

   | Way | What is new | Size in the app | Work, a guess | Good | Bad |
   |---|---|---|---|---|---|
   | A. The same program in a small x86-64 emulator, in C | only the instructions and the few system calls that our compiler uses, some 2,000 lines | 1 MB and under 0.1 MB | days | exactly the program that passed all of ArcProof's own tests; it gets the files we give it and nothing else; a new version is only a new file | slower, perhaps 30 to 100 times: a check that takes 3 ms on a PC may take a second on a phone, a hard one much longer. A mistake in the emulator could turn a "no" into a "yes" |
   | B. ArcProof writes ARM64 machine code, and builds its own compiler with it | a second `compiler/writer` (the x86-64 one has 10,000 lines) and its tests | 1 to 1.5 MB | weeks | full speed; also programs for ARM computers, and later for the phone itself | the most work; everything the language gets from then on has to be done for two processors |
   | C. The old reference in Rust, built with the NDK | nothing | 2 to 3 MB | a day or two | quick | it is another program than the one people have, it falls behind the language, and ArcProof was to have no Rust left |

   Advice: B when ARM computers are wanted for the language anyway, because it pays twice. Else A, with one rule: it is let
   into the app only when it gives the same answer as the compiler on a PC for every program of ArcProof's own tests, the
   refused ones above all. Not C. In all three the compiler asks for 1 GB of address space, of which it touches only what
   it needs: to be measured on a phone with 8 GB beside a loaded model. Android runs a program only from the app's own
   library folder (`nativeLibraryDir`), so an update of the compiler comes with an update of the app.
7. **Qwen3.5 on the phone.** The computer's Arc runs on Qwen3.5 4B; the phone's stays with Qwen3 4B, because the engine
   goes back in the model's memory when the chat was shortened, and Qwen3.5 cannot do that for a part of its memory.

## 9. The phone's assistant: replacing Google Assistant

Done: ArcFlare Agent has the assist gesture, a `VoiceInteractionService`, its session service and a recognition service
that hands voice input to the phone's own recognizer. The owner agreed on 2026-11-17 that the agent build may export
these three services; `android/scripts/inspect-apk.js` and `android/test/hygiene.test.js` allow exactly them. See
`android/README.md`, "The phone's assistant". None of it has run on a device.

Next:

1. Try it on the Galaxy S24 Ultra: item 21 of "Unverified on a real device" in `android/README.md`.
2. The assistant's tools, one commit each, each shown to the person before it runs, like Files: open an app, set a
   timer or alarm (`SET_ALARM`), dial a number (`ACTION_DIAL` needs no permission), read the calendar
   (`READ_CALENDAR`). Each new permission must be added to `inspect-apk.js` and `hygiene.test.js` with the owner's yes.

## The pandas in the phone app

The pictures are in `lib/hub/ui/assets/`. All are the owner's own art, so no licence entry is owed:

| File | Where |
|---|---|
| `panda-search.png` | No agents yet |
| `panda-builder.png` | No MCP servers yet (Tools) |
| `panda-phone.png` | No calls yet (Tools, Calls from agents) |

To add one, make it a cut-out with a transparent background (about 450 px wide) and list it in four places:
`STATIC` in `lib/hub/server.js`, `FILES` in `android/scripts/sync-ui.js`, the asset test in
`test/hub-server.test.js`, and the page itself.
