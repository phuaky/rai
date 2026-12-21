import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Archive, passages } from '../scripts/tweet-search/archive';
import { Embedder, fillEmbeddings } from '../scripts/tweet-search/embedding';
import { search } from '../scripts/tweet-search/search';

const A = '2106755814421565495';
const B = '2097493817549038078';
const C = '2097493817549038079';
function fixture(run: (archive: Archive, root: string) => any) {
  const root = mkdtempSync(join(tmpdir(), 'rai-search-test-'));
  const archive = new Archive(':memory:', root);
  return Promise.resolve().then(() => run(archive, root)).finally(() => { archive.close(); rmSync(root, { recursive: true, force: true }); });
}
const line = (id: string, text: string, extra = {}) => JSON.stringify({ tweetId: id, text, author: 'tester', ts: 1789524690559, ...extra }) + '\n';
class FakeEmbedder extends Embedder {
  constructor() { super('test'); this.key = 'test:digest-1'; }
  async identify() { return this.key; }
  async embed(texts: string[]) { return texts.map(t => /physics|tea/i.test(t) ? new Float32Array([1, 0]) : new Float32Array([0, 1])); }
}

test('full thread context survives export/import and get retrieves both directions without duplicate rows', () => fixture(async (a, root) => {
  const path = join(root, 'thread-export.json');
  const rootText = 'The opened post describes an agent.';
  const fullReply = 'Use a serialized WAL writer. '.repeat(250);
  writeFileSync(path, JSON.stringify({ browserExport: true, events: [
    { tweetId: B, text: fullReply, author: 'maker', kind: 'thread-context', threadRootId: A, threadRootAuthor: 'maker', threadRole: 'author', relation: 'observed-in-thread' },
    { tweetId: A, text: rootText, author: 'maker', kind: 'thread-context', threadRootId: A, threadRootAuthor: 'maker', threadRole: 'root', relation: 'opened-post' },
    { tweetId: C, text: 'Actually, one writer per database.', author: 'critic', kind: 'thread-context', threadRootId: A, threadRootAuthor: 'maker', threadRole: 'supplement', relation: 'observed-in-thread', confidence: .95, reason: 'corrects concurrency assumption' }
  ] }));
  expect(a.sync([path]).errors).toBe(0);
  expect(a.getWithContext(A)?.discussion.replies).toHaveLength(2);
  expect(a.getWithContext(A)?.discussion.replies[0].tweet?.text).toBe(fullReply.trim());
  expect(a.getWithContext(C)?.discussion.openedPosts[0].post?.text).toBe(rootText);
  expect(a.getWithContext(A, 1)?.discussion.omittedReplies).toBe(1);
  expect(a.sync([path]).imported).toBe(0);
  const result = await search(a, ['serialized WAL'], { lexicalOnly: true });
  expect(result.results.find((r: any) => r.tweetId === B)?.threadContexts[0].rootId).toBe(A);
  // The maintained CLI returns the associated discussion, not just a snippet.
  const dbPath = join(root, 'cli.sqlite');
  const process = Bun.spawn(['bun', join(import.meta.dir, '../scripts/tweet-search.ts'), 'sync', '--db', dbPath, '--root', root, '--source', path], { stdout: 'pipe', stderr: 'pipe' });
  await new Response(process.stdout).text(); expect(await process.exited).toBe(0);
  const get = Bun.spawn(['bun', join(import.meta.dir, '../scripts/tweet-search.ts'), 'get', A, '--db', dbPath, '--root', root], { stdout: 'pipe', stderr: 'pipe' });
  const output = JSON.parse(await new Response(get.stdout).text()); expect(await get.exited).toBe(0);
  expect(output[0].discussion.replies[0].tweet.text).toBe(fullReply.trim());
}));

test('knowledge-only export preserves associations and a legacy database gains the relation table', () => fixture((a, root) => {
  const path = join(root, 'claims.json');
  writeFileSync(path, JSON.stringify({ claims: [{ tweetId: B, text: 'Full author follow-up.', author: 'maker',
    threadContexts: [{ rootId: A, rootAuthor: 'maker', role: 'author', relation: 'observed-in-thread' }] }] }));
  a.sync([path]); expect(a.get(B)?.threadContexts[0]).toMatchObject({ rootId: A, role: 'author' });
  expect(a.getWithContext(B)?.discussion.openedPosts[0].post).toBeNull();
  // An absent root stays absent; source data never invents missing text.
  expect(a.getWithContext(B)?.discussion.coverage).toContain('unloaded');
}));

test('merge all event kinds and tips, preserve longest text, provenance and hidden decisions', () => fixture(async (a, root) => {
  const events = join(root, 'events.jsonl'); const tips = join(root, 'tips.jsonl');
  writeFileSync(events, line(A, 'complete useful hidden tweet', { decision: 'hidden' }) + line(A, 'short', { kind: 'read', ts: 1790000000000 }));
  writeFileSync(tips, line(A, 'short tip') + line(B, 'a tips-only physics example'));
  a.sync([events, tips]);
  expect(a.status().searchableTweets).toBe(2);
  expect(a.get(A)?.text).toBe('complete useful hidden tweet');
  expect(a.get(A)?.decision).toBe('hidden');
  expect(a.get(A)?.sources).toHaveLength(3);
  expect(a.get(A)?.url).toBe(`https://x.com/tester/status/${A}`);
  expect((await search(a, ['hidden'], { lexicalOnly: true })).results[0].tweetId).toBe(A);
  expect((await search(a, ['physics'], { lexicalOnly: true })).results[0].tweetId).toBe(B);
}));

test('unchanged sync reads zero bytes; appends and incomplete trailing records resume exactly once', () => fixture((a, root) => {
  const path = join(root, 'events.jsonl');
  writeFileSync(path, line(A, 'first') + '{"tweetId":');
  expect(a.sync([path]).warnings).toHaveLength(1);
  expect(a.status().searchableTweets).toBe(1);
  expect(a.sync([path]).bytesRead).toBe(0);
  appendFileSync(path, `"${B}","text":"second"}\n`);
  expect(a.sync([path]).rowsRead).toBe(1);
  expect(a.status().searchableTweets).toBe(2);
  expect(a.sync([path]).imported).toBe(0);
}));

test('a rewritten source is reread, and longer changed text invalidates passage embeddings', () => fixture(async (a, root) => {
  const path = join(root, 'events.jsonl');
  writeFileSync(path, line(A, 'short first'));
  a.sync([path]);
  await fillEmbeddings(a, new FakeEmbedder());
  expect(a.status().pendingPassages).toBe(0);
  writeFileSync(path, line(A, 'a substantially longer replacement about physics'));
  a.sync([path]);
  expect(a.get(A)?.text).toContain('physics');
  expect(a.status().pendingPassages).toBeGreaterThan(0);
  expect(a.status().searchableTweets).toBe(1);
  await fillEmbeddings(a, new FakeEmbedder());
  expect(a.status().pendingPassages).toBe(0);
  const changedModel = new FakeEmbedder(); changedModel.key = 'test:digest-2';
  expect(a.status(changedModel.key).pendingPassages).toBeGreaterThan(0);
}));

test('long-post tail is indexed and returned with exact matching passage', () => fixture(async (a) => {
  const text = 'introductory material '.repeat(140) + 'At the end, a remote animation experiment teaches physics.';
  a.ingest({ tweetId: A, text, author: 'tester' }, 'saved', 1);
  const chunks = passages(text);
  expect(chunks.at(-1)?.end).toBe(text.length);
  for (let i = 1; i < chunks.length; i++) expect(chunks[i].start).toBeLessThan(chunks[i - 1].end);
  const result = await search(a, ['physics'], { limit: 5 }, new FakeEmbedder());
  expect(result.semantic).toBe(true);
  expect(result.results[0].matches.some((m: any) => m.passage.includes('teaches physics'))).toBe(true);
  expect(a.get(A)?.text.length).toBeGreaterThan(2000);
}));

test('author, exact phrase and seen-date filters also constrain semantic retrieval', () => fixture(async (a) => {
  a.ingest({ tweetId: A, text: 'physics experiment with tea', author: 'alice', ts: 1789524690559 }, 'saved', 1);
  a.ingest({ tweetId: B, text: 'physics experiment with tea', author: 'bob', ts: 1789524690559 }, 'saved', 2);
  const result = await search(a, ['physics'], { author: '@ALICE', phrase: 'with tea', since: 1789000000000 }, new FakeEmbedder());
  expect(result.results.map((r: any) => r.tweetId)).toEqual([A]);
  expect((await search(a, ['physics'], { since: 1791000000000 }, new FakeEmbedder())).results).toHaveLength(0);
}));

test('semantic outage is visible and returns lexical evidence', () => fixture(async (a) => {
  a.ingest({ tweetId: A, text: 'tailscale remote access' }, 'saved', 1);
  const broken = new FakeEmbedder(); broken.identify = async () => { throw new Error('Ollama is stopped'); };
  const result = await search(a, ['tailscale'], {}, broken);
  expect(result.semantic).toBe(false);
  expect(result.warnings[0]).toContain('Ollama is stopped');
  expect(result.results[0].tweetId).toBe(A);
}));

test('browser export reports processed counter separately and rejects anonymous event IDs', () => fixture((a, root) => {
  const path = join(root, 'browser.json');
  writeFileSync(path, JSON.stringify({ browserExport: true, exportedAt: '2026-10-06T00:00:00Z', stats: { total: 54000 },
    events: [{ id: 1, text: 'anonymous sample' }, { tweetId: A, text: 'real saved post' }] }));
  a.sync([path]);
  const status = a.status();
  expect(status.searchableTweets).toBe(1);
  expect(status.processedCounter.total).toBe(54000);
  expect(status.browserImport.eventRows).toBe(2);
  expect(status.coverage).toContain('last browser export');
}));

test('source discovery includes a new browser import on later searches', () => fixture((a, root) => {
  const folder = join(root, 'data/tweet-search/imports'); mkdirSync(folder, { recursive: true });
  expect(a.discover()).toHaveLength(0);
  writeFileSync(join(folder, 'browser.jsonl'), line(A, 'newly imported'));
  a.sync();
  expect(a.get(A)?.text).toBe('newly imported');
}));

test('a same-size JSONL rewrite is imported rather than mistaken for an append', () => fixture((a, root) => {
  const path = join(root, 'events.jsonl');
  writeFileSync(path, line(A, 'aaa'));
  a.sync([path]);
  writeFileSync(path, line(B, 'bbb'));
  expect(a.sync([path]).rowsRead).toBe(1);
  expect(a.get(B)?.text).toBe('bbb');
}));

test('a seen-date window needs an actual observation in that window', () => fixture(async (a) => {
  a.ingest({ tweetId: A, text: 'physics experiment', ts: 1780000000000 }, 'first', 1);
  a.ingest({ tweetId: A, text: 'physics experiment', ts: 1790000000000 }, 'last', 1);
  const result = await search(a, ['physics'], { since: 1781000000000, until: 1789000000000, lexicalOnly: true });
  expect(result.results).toHaveLength(0);
}));

test('malformed source coverage stays visible after the initial sync', () => fixture(async (a, root) => {
  const path = join(root, 'events.jsonl');
  writeFileSync(path, '{malformed}\n' + line(A, 'physics'));
  a.sync([path]); a.sync([path]);
  const result = await search(a, ['physics'], { lexicalOnly: true });
  expect(result.coverage.sourceErrors).toBe(1);
  expect(result.warnings.join(' ')).toContain('malformed');
}));

test('two CLI sync writers safely share one persistent archive', () => fixture(async (_a, root) => {
  const db = join(root, 'shared.sqlite');
  new Archive(db, root).close();
  const source = join(root, 'events.jsonl');
  writeFileSync(source, Array.from({ length: 500 }, (_, i) => line(String(2100000000000000000n + BigInt(i)), `concurrent post ${i}`)).join(''));
  const command = [process.execPath, join(import.meta.dir, '../scripts/tweet-search.ts'), 'sync', '--db', db, '--root', root, '--source', source];
  const children = [Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe' }), Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe' })];
  const outputs = await Promise.all(children.map(async c => ({ code: await c.exited, error: await new Response(c.stderr).text() })));
  expect(outputs).toEqual([{ code: 0, error: '' }, { code: 0, error: '' }]);
  const read = new Archive(db, root);
  try { expect(read.status().searchableTweets).toBe(500); } finally { read.close(); }
}));

test('complementary queries preserve strong specific evidence despite broad consensus', () => fixture(async (a) => {
  for (let i = 0; i < 25; i++) a.ingest({ tweetId: String(2100000000000000000n + BigInt(i)), text: 'common broad topic' }, 'saved', i + 1);
  a.ingest({ tweetId: A, text: 'unique focused experience' }, 'saved', 26);
  const result = await search(a, ['common', 'topic', 'unique'], { limit: 10, lexicalOnly: true });
  expect(result.results).toHaveLength(10);
  expect(result.results.some((r: any) => r.tweetId === A)).toBe(true);
}));

test('explicit older tweet IDs remain searchable while anonymous row IDs are excluded', () => fixture((a) => {
  expect(a.ingest({ tweetId: '123456789', text: 'an old saved tweet' }, 'saved', 1)).toBe(true);
  expect(a.ingest({ id: 123456789, text: 'an anonymous event row' }, 'saved', 2)).toBe(false);
  expect(a.get('123456789')?.url).toBe('https://x.com/i/status/123456789');
}));

test('a parser version change revisits original sources while preserving derived history', () => fixture((a, root) => {
  const db = join(root, 'versioned.sqlite'); const path = join(root, 'events.jsonl');
  writeFileSync(path, line(A, 'saved text'));
  const first = new Archive(db, root);
  first.sync([path]); first.setSetting('import_version', 'old'); first.close();
  const second = new Archive(db, root);
  try {
    expect(second.sync([path]).rowsRead).toBe(1);
    expect(second.get(A)?.text).toBe('saved text');
    expect(second.sync([path]).bytesRead).toBe(0);
  } finally { second.close(); }
}));

test('discover and sync incrementally ingest new X items from data/rai.sqlite WAL while ignoring YouTube rows', () => fixture(async (a, root) => {
  const { RaidDb } = await import('../scripts/raid/db');
  const raidPath = join(root, 'data/rai.sqlite');
  const raid = new RaidDb(raidPath);
  try {
    raid.upsertItem({ platform: 'x', id: A, author: 'alice', text: 'first raid wal tweet about compilers', decision: 'shown', prediction: 'signal', ts: 1790000000000 });
    raid.upsertItem({ platform: 'youtube', id: 'yt_ignore_1', channel: 'Music', title: 'Lo-Fi Beats', text: 'Lo-Fi Beats', decision: 'kept', category: 'music', ts: 1790000000000 });
    expect(a.discover()).toContain(raidPath);
    const first = a.sync();
    expect(first.changed).toBe(1);
    expect(a.status().searchableTweets).toBe(1);
    expect(a.get(A)?.text).toContain('compilers');
    expect(a.sync().changed).toBe(0);

    raid.upsertItem({ platform: 'x', id: B, author: 'bob', text: 'second incremental raid wal tweet about kernels', decision: 'hidden', prediction: 'noise', ts: 1790000010000 });
    const delta = a.sync();
    expect(delta.changed).toBe(1);
    expect(delta.rowsRead).toBe(1);
    expect(a.status().searchableTweets).toBe(2);
    expect(a.get(B)?.decision).toBe('hidden');
  } finally {
    raid.close();
  }
}));
