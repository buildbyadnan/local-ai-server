# Local AI Server — Web UI

A Next.js 16 chat interface for running local Llama models through
[Ollama](https://ollama.com), part of the `local-ai-server` monorepo. It
companions the [`llama` CLI](../llama-cli) — same product, graphical surface.

> Status: local development tool. Nothing in this crate ships to production;
> Bazel intentionally ignores it (see [Repo fit](#repo-fit)).

## Quick start — run it on your machine

You don't need to know AI, and nothing you type ever leaves your computer:
the app talks to a local server on `127.0.0.1` and stores its chats in a
local database on this machine.

**You need four free things:**

| What                                | Why                                | Where to get it                          |
| ----------------------------------- | ---------------------------------- | ---------------------------------------- |
| **Node.js 22.23.4+**               | runs this web app                  | <https://nodejs.org> — pick the **LTS**   |
| **pnpm 12**                         | downloads the app's packages       | ships with Node: run `corepack enable` once (or `npm install -g pnpm`) |
| **[Ollama](https://ollama.com)**   | the local AI server that runs the models | <https://ollama.com/download>       |
| **~2 GB of disk**                   | room for one small model           | —                                        |

**Then run these in a terminal** (macOS: *Terminal*; Windows: *PowerShell*):

```bash
git clone https://github.com/buildbyadnan/local-ai-server.git
cd local-ai-server/crates/web

pnpm install          # 1. fetch the app's packages (only the first time)
ollama pull llama3.2  # 2. download a small model, ~2 GB (only the first time)
pnpm dev              # 3. start the app
```

No `git`? Click **Code → Download ZIP** on GitHub, unzip it, and start from
the unzipped `crates/web` folder.

Start **Ollama** too, if it isn't already running: open the Ollama app
(macOS/Windows), or run `ollama serve` in a terminal on Linux.

Then open **<http://127.0.0.1:3000>** in your browser.

**You'll know it's working when:**

- the sidebar's **OLLAMA** row reads `● Connected`;
- the right-hand panel lists `llama3.2:latest` — click it to select it;
- a message you type streams a reply, and it shows up under **CHAT HISTORY**
  as a session you can reopen (saved on this machine, never uploaded).

Press `Ctrl+C` in the terminal to stop the app.

### Something not working?

| You see                                             | Do this                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------- |
| `EBADENGINE` / `Unsupported engine` on `pnpm install` | Your Node is too old — install 22.23.4+ (see above), then `pnpm install` again |
| `pnpm: command not found`                           | `npm install -g pnpm`, then run `pnpm install` again                    |
| The pill says **Not installed**                     | Install Ollama from <https://ollama.com/download>, then reload the page |
| The pill says **Not running**                       | Start Ollama (`ollama serve`, or open the app), then click **Re-check** |
| No model in the picker                              | `ollama pull llama3.2`, then click **Re-check**                          |
| `Port 3000 is already in use`                       | Run `pnpm exec next dev -p 3001` and open <http://127.0.0.1:3001>       |
| `Cannot find module …` or the install looks broken   | Delete `node_modules/` and run `pnpm install` once more                 |
| A reply never finishes                              | The chat shows an honest error with **Retry** — check Ollama is running |
| No voice / a speech-service error                  | Install the TTS sidecar once — see [Voice chat](#voice-chat--hands-free-fully-local) |

## Commands

```bash
pnpm install     # once
pnpm dev         # http://127.0.0.1:3000
pnpm lint        # eslint (core-web-vitals + TS)
pnpm test        # vitest unit suite
pnpm build       # production build (37 routes)
pnpm start       # serve the production build (bound to 127.0.0.1)
```

Requires Node **22.23.4 or newer** (Node 24 LTS also works; anything older
is affected by the October 2026 Brotli RCE, CVE-2026-111497, so `package.json`
declares `engines.node: ">=22.23.4"`) and pnpm 12 (pinned via `packageManager`).
Check yours with `node -v`. To upgrade, the simplest way on **any** OS is the
installer from <https://nodejs.org/en/download> (macOS: `.pkg`; Windows:
`.msi`, tick "Add to PATH"). On Linux, or to upgrade without touching the
system install, unpack the tarball instead:

```bash
curl -fsSL https://nodejs.org/dist/v22.23.4/node-v22.23.4-linux-x64.tar.xz | tar -xJ -C "$HOME/.local"
export PATH="$HOME/.local/node-v22.23.4-linux-x64/bin:$PATH"   # add to ~/.bashrc
node -v   # v22.23.4
```

## What's in the box

| Route                  | Contents                                                              |
| ---------------------- | --------------------------------------------------------------------- |
| `/`                    | Three-panel chat shell: sidebar, empty chat, AI Module model tree      |
| `/llama`               | Directory of all 19 Llama models in three size tiers                   |
| `/llama/[slug]`        | Plain-English guide per model (what it is, flaws, who should use it)    |
| `/api/ollama/*`        | Same-origin proxy to the local Ollama server: status, chat, pull, rm, start, update, **transcribe** (mic → text) |
| `/api/tts/*`           | Speech sidecar control: **say** (one sentence), **stop**, **start** (spawn), **health** (still playing?) |
| `/api/history`         | Chat sessions in a local SQLite file: list, save, delete (GET/POST/DELETE) |
| `/api/history/stream`  | Server-sent events: a new history entry fans out to every open tab/profile |
| `/api/system`          | OS / CPU / RAM / disk snapshot for the System-info dialog              |
| anything else          | Styled 404 (`proxy.ts` gates unknown slugs to a real HTTP 404)         |

```
app/                  Routes + the single stylesheet (globals.css)
  llama/[slug]/       The 19 model guides (static params, plain language)
  api/ollama/         Status / streaming chat / pull / rm / start / update — proxying OLLAMA_HOST
  api/tts/            Say / stop / start / health — control of the local speech sidecar
  api/history/        SQLite session store (list / save / delete) + the SSE stream
  api/system/         OS / CPU / RAM / disk snapshot for the System-info dialog
components/           ModelProvider, Sidebar (nav + session history), CenterChat,
                      AiModule (model tree + picker), Pull, OllamaStatus, Footer,
                      ChatText (the reply markdown renderer), Voice (mic button,
                      setup card, level meter)
data/models/          Single source of truth for every model: tree, directory,
                      sibling links and generateStaticParams all derive from it
lib/                  Pure helpers + their unit tests: ndjson, match, history
                      (SQLite session store), markdown (reply renderer),
                      ollama (tag validation, status fetch), tts (sidecar
                      client: find/spawn/health), audio (WAV, VAD, speech
                      chunking), voice (mic listener, transcriber, streaming
                      sentence speaker → the sidecar)
public/fonts/         Vendored Geist + Geist Mono (11 woff2 subsets, no CDN)
proxy.ts              Rewrites unknown /llama/<slug> to the static 404
```

The chat is wired to Ollama on this machine: `/api/ollama/*` route handlers
proxy the local server, replies stream token by token, models install
straight from the tree, and conversations persist to a SQLite file on disk
(`lib/history-db.ts`, shared by every browser profile on the machine).
Replies render as markdown — code blocks, headings, lists and bold all land
as real elements. Nothing leaves the machine — no cloud, no accounts.

## Voice chat — hands-free, fully local

The mic button beside **Send** starts a hands-free voice session. It
runs **half-duplex**: the microphone and the assistant never hear each
other, so the transcript can't pick up the reply as a phantom repeat.

1. **Talk** — the transcript appears in the message box phrase by phrase
   *while you are still speaking* (segments are cut at natural pauses and
   transcribed as you go — that is what keeps the pause after your last
   word short). Transcription is pinned to English with a verbatim
   prompt, so a cut-off word or room tone can't drift into a paraphrase
   or another language.
2. **Pause** — about half a second of silence ends the utterance and the
   transcript sends itself. The mic closes the moment the message goes
   out and stays closed through generation *and* playback.
3. **Listen** — the reply is spoken **as it streams**: every completed
   sentence is handed to a local speech sidecar the moment it exists,
   and the sidecar speaks sentences strictly in order — so the first
   spoken word trails generation by one sentence instead of waiting for
   the whole reply (synthesis itself costs ~10 ms per sentence; espeak
   talks at 165 wpm, so a long reply's sentences queue up and play back
   in order). When the sidecar reports silence, the mic comes back and
   the status returns to Listening.

Because the mic is closed while the reply owns the room, interruption
is **button-only**: while a reply is generating or speaking, **Stop**
cuts generation and speech at once and the mic button interrupts back
to listening; when listening, the mic button ends the session, and the
speaker toggle mutes replies. Talking over a reply does nothing — by
design.

**The speech sidecar** — `services/tts/server.py` at the repo root, a
~300-line Python process bound to `127.0.0.1:8477` (loopback only). It
synthesizes each sentence with pyttsx3/espeak-ng into a temp WAV
(deleted right after playback) and plays it with `pw-play`,
PipeWire-native, so one SIGTERM cuts audio instantly for Stop. It
deliberately never plays from inside the synthesis callback: pyttsx3's
Linux driver does that with `aplay`, which blocks `stop()` mid-sentence
and fights PipeWire for the device — the file's header documents that
the hard way. One worker thread keeps the queue strictly FIFO, the
order the browser streamed. If synthesis ever wedges, a watchdog exits
the process and the app respawns it via `/api/tts/start`. The browser
never decodes or plays audio: it POSTs sentences to `/api/tts` and
polls `/api/tts/health` to learn when the room is quiet again.

Transcription stays Ollama's `lfm3-audio` (~1.7 GB, the first
installed model with the `audio` capability — the app offers a setup
button when it is missing). Recordings live in memory only; nothing
ever leaves the machine.

Voice needs the sidecar once per clone (chat itself needs nothing
extra) — Python 3 with a venv, plus `espeak-ng` and `pw-play` on PATH
(any PipeWire desktop ships `pw-play`; `aplay` is the fallback):

```bash
cd services/tts
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

Verified end-to-end in headless Chrome against the real app, sidecar
and espeak — four consecutive green runs: the mic opens, closes the
moment the message sends, the first sentence is POSTed before the reply
stream ends and every sentence lands in strict reply order, the mic
reopens only when the sidecar falls silent, and Stop posts
`/api/tts/stop`, sends nothing further, and brings the mic back.

## Architecture notes (Next.js 16)

This app uses Cache Components + Partial Prefetching. Two deliberate
configurations that look odd but are load-bearing:

- **`app/llama/[slug]/page.tsx` sets `export const instant = false`.** The
  route must `await params` high in the tree so a bogus slug can call
  `notFound()` *before* streaming starts — a mid-stream 404 can only return
  `200 + noindex` (Next docs: streaming status codes). `instant = false` is
  the sanctioned way to allow that blocking behavior without instant-nav
  console insights.
- **`proxy.ts` is the deterministic 404 gate.** Even with the above, the
  prerendered shell could flush `200` before `notFound()` resolved (racy on
  cold caches). The proxy rejects unknown slugs before rendering, so invalid
  URLs always return a real `404`.

Styling is one hand-rolled stylesheet (tokens → fonts → minimal reset →
components), no CSS framework. The layout is edge-to-edge: the shell fills
the viewport's length and breadth, columns scale in four breakpoints with
the chat absorbing the rest, and below 620px the panels stack into one
column with the credit bar pinned to the bottom. Every page ends with the
credit line **Developed by Adnan · github.com/buildbyadnan**.

### Nothing leaves this machine

The app talks only to Ollama on `127.0.0.1` — and the build does too:

- **Fonts are vendored.** Geist + Geist Mono live in `public/fonts/` (11
  woff2 subsets, ~160 KB) with their `@font-face` rules in `globals.css`.
  `next/font/google` fetches from Google *at build time*; these are the
  same files it downloaded, so type renders identically with the network
  unplugged. The two latin faces are preloaded in `app/layout.tsx`.
- **Next.js's own phone-home is switched off** in `next.config.ts`:
  telemetry (on by default) and `experimental.agentUpgrade` (defaults to
  `"security"`, which POSTs advisories to `registry.npmjs.org` on every
  build).

Verified, not asserted: a full `next build` under `strace` with a global
`fetch()` hook makes **0 outbound sockets, 0 DNS queries, 0 fetch calls**,
and the browser-side offline audit walks the chat, directory and guide
pages, streams a real reply and holds the history stream open — every one
of its ~110 requests goes to `127.0.0.1`.

## Repo fit

- **Bazel**: `.bazelignore` excludes this crate — `bazel build //...` stays
  scoped to the Rust binary, and package discovery never crawls
  `node_modules`. This crate builds with pnpm.
- **CI**: `.github/workflows/ci.yml` runs `pnpm lint` + `pnpm test` +
  `pnpm build` alongside the Cargo test matrix.
- **Never commit** `node_modules/`, `.next/` — handled by `.gitignore`.
