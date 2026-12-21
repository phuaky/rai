#!/usr/bin/env bun
import { Archive, DEFAULT_DB, ROOT } from './tweet-search/archive';
import { Embedder, fillEmbeddings } from './tweet-search/embedding';
import { search } from './tweet-search/search';
import { Reranker } from './tweet-search/rerank';

const argv = process.argv.slice(2);
const command = argv.shift() || 'help';
const options = new Map<string, string[]>(); const positional: string[] = [];
const flags = new Set(['embed', 'lexical-only', 'sources', 'no-rerank']);
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) { positional.push(argv[i]); continue; }
  const [key, attached] = argv[i].slice(2).split(/=(.*)/s);
  const value = attached ?? (flags.has(key) ? 'true' : argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true');
  options.set(key, [...(options.get(key) || []), value]);
}
const value = (key: string) => options.get(key)?.at(-1);
const number = (key: string, fallback: number) => {
  if (!value(key)) return fallback;
  const n = Number(value(key));
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`--${key} must be a nonnegative integer`);
  return n;
};
const date = (key: string) => {
  if (!value(key)) return undefined;
  const n = Date.parse(value(key)!);
  if (!Number.isFinite(n)) throw new Error(`--${key} must be an ISO date`);
  return n + (key === 'until' && /^\d{4}-\d{2}-\d{2}$/.test(value(key)!) ? 86400000 - 1 : 0);
};

if (command === 'help') {
  console.log(`Saved tweet search (JSON output)
  bun scripts/tweet-search.ts sync [--source /path/export.jsonl] [--embed] [--model nomic-embed-text:latest]
  bun scripts/tweet-search.ts search "broad intent" [--query "another angle"] [--limit 50]
    [--author handle] [--phrase "exact phrase"] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--lexical-only]
    [--intent "question to judge against"] [--rerank-pool 100] [--rerank-model qwen3.5:9b] [--no-rerank]
  bun scripts/tweet-search.ts get <tweet-id> [more IDs] [--context-limit 50]
  bun scripts/tweet-search.ts status [--sources]
All commands accept --db PATH and --root PATH. Search refreshes local sources and embeds up to 64 new passages.
Search reranks the fused pool with a local judge model by default; judgments are cached per intent and tweet text.
Run sync --embed for the full initial semantic index. Partial builds are resumable. Dates mean when seen.
Import browser exports with --source; that path remains registered for future refreshes.`);
} else {
  const archive = new Archive(value('db') || DEFAULT_DB, value('root') || ROOT);
  try {
    let output: any;
    if (command === 'sync') {
      const sync = archive.sync(archive.discover(options.get('source')));
      output = { sync, status: archive.status() };
      if (options.has('embed')) {
        const embedder = new Embedder(value('model') || archive.setting('model_name') || undefined);
        let last = 0;
        const build = await fillEmbeddings(archive, embedder, { limit: number('embed-limit', Infinity), progress: n => {
          if (n - last >= 1024) { console.error(`Indexed ${n} new semantic passages`); last = n; }
        } });
        output.status = build; output.embedded = build.embedded;
      }
    } else if (command === 'search') {
      const queries = [positional.join(' '), ...(options.get('query') || [])].filter(Boolean);
      if (!queries.length) throw new Error('Provide a search intent.');
      const sync = archive.sync();
      output = await search(archive, queries, { author: value('author'), phrase: value('phrase'), since: date('since'), until: date('until'),
        limit: Math.min(250, number('limit', 50)), lexicalOnly: options.has('lexical-only'), embedPending: number('embed-pending', 64),
        rerank: !options.has('no-rerank'), rerankPool: Math.min(250, number('rerank-pool', 100)), intent: value('intent'),
        progress: message => console.error(message) },
        new Embedder(value('model') || archive.setting('model_name') || undefined), new Reranker(value('rerank-model') || undefined));
      output.sync = sync;
    } else if (command === 'get') {
      if (!positional.length) throw new Error('Provide at least one tweet ID.');
      archive.sync();
      output = positional.map(id => archive.getWithContext(id, number('context-limit', 50)) || { tweetId: id, error: 'Not found in indexed sources' });
    } else if (command === 'status') output = archive.status();
    else throw new Error(`Unknown command: ${command}`);
    const compact = (status: any) => {
      if (!status?.sources || options.has('sources')) return status;
      const groups = new Map<string, any>();
      for (const s of status.sources) {
        const name = s.path.includes('/tweet-metadata/') ? 'saved tweet metadata' : s.path;
        const g = groups.get(name) || { source: name, files: 0, rows: 0, imported: 0, errors: 0 };
        g.files++; g.rows += s.rows; g.imported += s.imported; g.errors += s.errors; groups.set(name, g);
      }
      const { sources, ...rest } = status;
      return { ...rest, sourceFiles: sources.length, sourceGroups: [...groups.values()] };
    };
    if (command === 'status') output = compact(output);
    if (output.status) output.status = compact(output.status);
    console.log(JSON.stringify(output, null, 2));
  } catch (e) {
    console.error(JSON.stringify({ error: (e as Error).message })); process.exitCode = 1;
  } finally { archive.close(); }
}
