# rai

Filter X and YouTube feeds with local AI, block distracting sites in Chrome, and search saved tweets from one local SQLite database.

Everything runs on your machine. No account, no cloud API key, and no external telemetry are required.

## What rai does

- **X / Twitter (`x.com`)** — Removes low-value feed noise while keeping concrete engineering, AI, and startup signal. Hides off-home "Discover more" blocks. Captures opened thread context and passively archives seen posts.
- **YouTube (`www.youtube.com`)** — Keeps music, motivation, and substantive videos visible across the home feed, subscriptions, and watch sidebar. Blurs only confident distractions, with a one-click reveal button.
- **Site blocker** — Blocks chosen domains in Chrome and redirects visits to a neutral page, with optional one-click macOS Brave handoff.
- **Cross-platform hop nudge** — Detects rapid X↔YouTube switching and interrupts the loop. Optionally pulls a next-action reminder from a local JSON file via `RAI_STATE_JSON`.
- **Saved tweet search** — Indexes seen X posts into `data/rai.sqlite` for hybrid keyword and semantic search (`scripts/tweet-search.ts`).

## Architecture

Chrome communicates only with the local `raid` daemon on `http://127.0.0.1:11435`, which eliminates Chrome-to-Ollama CORS setup.

```
Chrome extension (MV3, vanilla JS)
        ↓ HTTP (127.0.0.1:11435)
raid daemon (scripts/raid.ts)
  ├─ Cascade: deterministic prefilter → optional GBDT student → local Ollama LLM
  ├─ Direct Ollama proxy: /health?ollama=1, /v1/decide, /v1/thread, /v1/models
  └─ Unified SQLite WAL database: data/rai.sqlite
        ↓ HTTP (127.0.0.1:11434)
Local Ollama (dhiltgen/gemma4:e2b-it-q8_0-llamacpp + all-minilm:latest + nomic-embed-text)
```

If `raid` or Ollama is offline, filtering fails open so both sites remain usable.

## Quick start

### 1. Install prerequisites

- [Bun](https://bun.sh)
- [Ollama](https://ollama.com)

Pull the local models:

```bash
ollama pull dhiltgen/gemma4:e2b-it-q8_0-llamacpp
ollama pull all-minilm:latest
ollama pull nomic-embed-text
```

### 2. Start `raid`

```bash
bun install
bun run raid
```

Verify daemon and Ollama health:

```bash
curl -fsS "http://127.0.0.1:11435/health?ollama=1"
```

### 3. Load the Chrome extension

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select `extension/`.
4. Open [x.com](https://x.com) or [youtube.com](https://www.youtube.com).

## Customization

- **Custom classification prompts:** Create `data/prompts.local.json` (gitignored) with optional `xSystem` and `ytSystem` strings to override the default prompts without modifying tracked files.
- **Protected watch topics:** Edit `extension/content/x/watch-topics.js` to protect specific keywords or handles from being hidden on X.
- **Optional macOS Brave helper:** Run `bash scripts/install-brave-helper.sh` to open blocked Chrome pages in Brave with one click.
- **Optional hop-nudge task file:** Set `RAI_STATE_JSON=/path/to/state.json` before starting `raid` to show a task reminder on `GET /easy`.

## Saved tweet search

```bash
bun scripts/tweet-search.ts status
bun scripts/tweet-search.ts search "sqlite wal performance"
bun scripts/tweet-search.ts get <tweet-id>
```

See [docs/TWEET-SEARCH.md](docs/TWEET-SEARCH.md) for search flags and browser log import instructions.

## Tests

```bash
bun test
```

## License

MIT
