# Search saved tweets

Ask in normal language: "Find people using AI to learn difficult subjects" or "Find guides for an always-on agent computer." The CLI searches the local SQLite archive, searches from complementary angles, reads candidate tweets, and returns evidence with original links.

## Commands

```sh
bun scripts/tweet-search.ts search "people using AI to understand difficult subjects" --query "interactive visual explanations that made something click" --limit 40
bun scripts/tweet-search.ts get 2097493817549038078 2104402407358919124
bun scripts/tweet-search.ts status
bun scripts/tweet-search.ts sync --embed
bun benchmarks/eval-tweet-search.ts
bun benchmarks/eval-tweet-search.ts --rerank
```

`search` refreshes new source records. It combines lexical and passage-level semantic candidates and preserves useful candidates from each query angle.

## Reranking

By default, `search` sends the top 100 fused candidates to a local judge model (`qwen3.5:9b`). The judge gives each candidate two scores. `fit` (0–3) is how closely the post addresses the intent. `concrete` (0–2) is how much copyable method or firsthand result it has. The final `relevance` (0–5) equals `fit` when fit is 0 or 1. Otherwise it equals `fit + concrete`. A concrete post about a different question cannot rank high. Results sort by `relevance`, then by fusion rank. Each result includes `relevance`, `relevanceWhy` and `fusionRank`.

- `--intent "question"` sets the question for the judge. The default is the first query.
- `--rerank-pool N` sets the number of candidates to judge (maximum 250).
- `--rerank-model name` selects a different installed model. Models are not downloaded.
- `--no-rerank` returns fusion order only.

A cold run judges about 100 candidates in 60–80 seconds. Judgments are cached by model, prompt version, intent and tweet text, so a repeat search returns in about 1 second. The judge shares Ollama with the extension's live classifier. If the judge is unavailable, results keep fusion order and show a warning. Candidates without a score get a neutral 2.5. The judge orders candidates. It does not replace reading the full text: the caller still verifies posts with `get`. `get` returns full saved text and source locations. `status` reports indexed tweets, pending passages, source errors, and browser coverage. Embeddings use installed local Ollama models. The default is `nomic-embed-text:latest`; changing `--model` uses a separate cache keyed by the model digest. Models are not downloaded automatically.

## Saved discussion

After rai is reloaded, opening an X post captures the full available text of its author's rendered follow-ups. A background local model selects useful contributions from at most 10 third-party candidates per visit. It does not change comment visibility. **Save useful discussion** in X settings controls capture. Pausing rai also pauses capture.

`get <post-id>` includes `discussion.replies`, with author follow-ups first. `get <reply-id>` includes the saved opened post in `discussion.openedPosts`. Use `--context-limit 20` to bound the reply list; omitted counts remain visible. Search candidates include `threadContexts` and `savedReplyCount` so callers can retrieve supporting discussion.

The association records where a reply was observed. It does not assert that the opened post is its direct parent. Coverage requires an identifiable conversation timeline and excludes recommendations and older ancestors. Only replies loaded while browsing are available. Parent text can be missing from older or partial exports; the CLI shows that absence. Author capture and selected-reply storage retain full available text; model inputs use bounded previews. Unchanged decisions are cached across visits. Failed selections can retry on a later visit.

These records use the existing `/events` mirror and export controls. Import both the event log and knowledge export when the collector is unavailable. The archive adds associations without replacing tweet text or embeddings. Its first sync after this parser update rereads source files once to recover associations; later unchanged syncs read no source bytes.

Use `--author handle`, `--phrase "exact phrase"`, `--since YYYY-MM-DD`, and `--until YYYY-MM-DD` for requested constraints. Dates describe when a post was captured. `--lexical-only` is available if semantic retrieval is unavailable; its reduced coverage is visible in the output.

The derived database lives at `data/rai.sqlite`. Original logs are not changed. Sync checkpoints source files and imports newly discovered saved metadata and browser exports. It indexes all tweet-bearing event kinds, including read-only records, tips, hidden posts, audit corpora, and saved tweet metadata. Samples without a stable tweet ID are excluded rather than assigned an invented link. A longer available version replaces a shorter canonical version.

## Import the browser archive

Local files are a best-effort mirror. The browser can contain additional records.

1. Open X in the browser profile where rai is installed.
2. Open rai's floating controls, then settings.
3. Select **export log**. Import the downloaded JSONL file.
4. On X, also select the memory export control if you need its fuller claim records. Import that JSON file too.

```sh
bun scripts/tweet-search.ts sync --source /absolute/path/to/xrai-log.jsonl --embed
bun scripts/tweet-search.ts sync --source /absolute/path/to/xrai-memory.json --embed
```

Explicit source paths remain registered for future refreshes. You can keep exports in `data/tweet-search/imports/`; new files there are discovered automatically. Browser exports are snapshots, so status must not imply that newer browser activity is already covered. Standard exports do not contain the UI's processed counter; a count of tweets or events cannot reconstruct it.

A reconciliation JSON can also contain `{ "browserExport": true, "exportedAt": "ISO timestamp", "stats": { "total": 54000 }, "events": [...] }`. The processed counter remains separate from unique searchable IDs.

## Verification

Run `bun test tests/tweet-search.test.ts` for ingestion, append checkpoints, partial lines, changed text, embedding invalidation, filters, long-post tail passages, outage reporting, and browser-count separation. Run the real relevance probe after `sync --embed`. Its expected posts come from earlier hosting and learning searches; recall is measured over a candidate pool and does not establish that every returned post is useful.

When a search misses a known useful post, retain the query and expected ID in the relevance probe. Check coverage and full text before changing retrieval or embedding models.
