import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';

export const ROOT = resolve(import.meta.dir, '../..');
export const DEFAULT_DB = join(ROOT, 'data/rai.sqlite');
export const sha = (value: string) => createHash('sha256').update(value).digest('hex');
export const CHUNK_VERSION = 'passages-1';
export const IMPORT_VERSION = 'sources-3-thread-context';

export function passages(text: string, size = 800, overlap = 120) {
  const result: { text: string; start: number; end: number; hash: string }[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) {
      const boundary = text.lastIndexOf(' ', end);
      if (boundary > start + size * 0.7) end = boundary;
      if (/^[\uDC00-\uDFFF]$/.test(text[end])) end--;
    }
    const part = text.slice(start, end);
    result.push({ text: part, start, end, hash: sha(`${CHUNK_VERSION}\0${part}`) });
    if (end === text.length) break;
    start = Math.max(start + 1, end - overlap);
    if (/^[\uDC00-\uDFFF]$/.test(text[start])) start++;
  }
  return result;
}

function timestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1000 : value;
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) return timestamp(Number(value));
    const n = Date.parse(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function canonical(row: any) {
  if (!row || typeof row !== 'object' || row.platform === 'youtube') return null;
  const r = row.response?.tweet || row.tweet || row;
  // Benchmark row numbers and event auto-increment IDs are not tweet IDs.
  const explicitId = r.tweetId || r.id_str || (row.response?.tweet || row.tweet ? r.id : '');
  const id = String(explicitId || r.id || '');
  if (!/^\d{1,22}$/.test(id) || (!explicitId && id.length < 15)) return null;
  const value = r.text || r.full_text || r.tweetText || r.claimText || '';
  const text = typeof value === 'string' ? value.toWellFormed().trim() : '';
  if (!text) return null;
  const a = r.author || r.user || r.handle || '';
  const author = (typeof a === 'string' ? a : a.screen_name || a.username || a.handle || '').replace(/^@/, '');
  const seen = timestamp(r.ts || r.timestamp || r.capturedAt || r.lastSeenAt || row.fetchedAt);
  const posted = timestamp(r.created_at || r.createdAt);
  const kind = r.kind || (r.decision ? 'decision' : 'saved');
  const truncated = r.truncated === true || (kind === 'read' && text.length >= 140) || text.length === 500;
  const contexts = r.threadRootId ? [{ rootId: r.threadRootId, rootAuthor: r.threadRootAuthor,
    role: r.threadRole, relation: r.relation, confidence: r.confidence, reason: r.reason }] : r.threadContexts || [];
  const threadContexts = Array.isArray(contexts) ? contexts.filter((c: any) => c && /^\d{1,22}$/.test(String(c.rootId)) &&
    ['root', 'author', 'supplement'].includes(c.role) && ['opened-post', 'observed-in-thread'].includes(c.relation)).slice(-20) : [];
  return { id, text, author, seen, posted, kind, decision: r.decision || '', truncated, threadContexts };
}

function jsonRows(data: any): any[] {
  if (Array.isArray(data)) return data;
  for (const key of ['events', 'claims', 'tweets', 'classifications', 'records']) {
    if (Array.isArray(data?.[key])) return data[key];
  }
  return [data];
}

export class Archive {
  db: Database;
  dbPath: string;
  root: string;
  private statusEpoch = 0;
  private statusCache: { stamp: string; value: any } | null = null;
  constructor(path = DEFAULT_DB, root = ROOT) {
    this.dbPath = path;
    this.root = root;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.exec(`PRAGMA busy_timeout=30000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=268435456; PRAGMA cache_size=-32000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS tweets (
        id TEXT PRIMARY KEY, text TEXT NOT NULL, text_hash TEXT NOT NULL, author TEXT NOT NULL,
        first_seen INTEGER, last_seen INTEGER, posted_at INTEGER, decision TEXT, truncated INTEGER,
        best_source TEXT NOT NULL, best_line INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS observations (
        source TEXT, line INTEGER, tweet_id TEXT REFERENCES tweets(id), kind TEXT,
        seen_at INTEGER, chars INTEGER, PRIMARY KEY(source,line));
      CREATE INDEX IF NOT EXISTS observation_tweet ON observations(tweet_id);
      CREATE TABLE IF NOT EXISTS thread_contexts (
        root_id TEXT, tweet_id TEXT REFERENCES tweets(id), root_author TEXT, role TEXT, relation TEXT,
        confidence REAL, reason TEXT, source TEXT, line INTEGER, PRIMARY KEY(root_id,tweet_id));
      CREATE INDEX IF NOT EXISTS context_tweet ON thread_contexts(tweet_id);
      CREATE TABLE IF NOT EXISTS sources (
        path TEXT PRIMARY KEY, offset INTEGER, line INTEGER, size INTEGER, mtime REAL,
        identity TEXT, anchor TEXT, rows INTEGER, imported INTEGER, errors INTEGER, synced_at INTEGER);
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY, tweet_id TEXT REFERENCES tweets(id), ordinal INTEGER,
        text TEXT, start INTEGER, end INTEGER, hash TEXT);
      CREATE INDEX IF NOT EXISTS chunk_hash ON chunks(hash);
      CREATE INDEX IF NOT EXISTS chunk_tweet ON chunks(tweet_id);
      CREATE TABLE IF NOT EXISTS embeddings (
        hash TEXT, model_key TEXT, dimensions INTEGER, vector BLOB, PRIMARY KEY(hash,model_key));
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS tweet_fts USING fts5(tweet_id UNINDEXED, text, author, tokenize='porter unicode61');`);
    const version = this.setting('chunk_version');
    if (version && version !== CHUNK_VERSION) throw new Error('Passage format changed; use a new --db index to rebuild safely.');
    this.setSetting('chunk_version', CHUNK_VERSION);
    if (this.setting('import_version') !== IMPORT_VERSION) {
      this.db.transaction(() => {
        // Revisit originals when the parser changes, without deleting history.
        this.db.exec('UPDATE sources SET mtime=NULL');
        this.setSetting('import_version', IMPORT_VERSION);
      }).immediate();
    }
  }
  setting(key: string): string | null { return (this.db.query('SELECT value FROM settings WHERE key=?').get(key) as any)?.value || null; }
  setSetting(key: string, value: string) { this.db.query('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, value); }
  close() { this.db.close(); }
  ingest(row: any, source: string, line: number) {
    const r = canonical(row);
    if (!r) return false;
    const old = this.db.query('SELECT * FROM tweets WHERE id=?').get(r.id) as any;
    const better = !old || r.text.length > old.text.length || (r.text.length === old.text.length && old.truncated && !r.truncated);
    const text = better ? r.text : old.text;
    const textHash = sha(text);
    const author = r.author || old?.author || '';
    const first = [old?.first_seen, r.seen].filter(x => x != null);
    const last = [old?.last_seen, r.seen].filter(x => x != null);
    this.db.query(`INSERT INTO tweets VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      text=excluded.text,text_hash=excluded.text_hash,author=excluded.author,
      first_seen=excluded.first_seen,last_seen=excluded.last_seen,posted_at=excluded.posted_at,
      decision=excluded.decision,truncated=excluded.truncated,best_source=excluded.best_source,best_line=excluded.best_line`).run(
      r.id, text, textHash, author, first.length ? Math.min(...first) : null,
      last.length ? Math.max(...last) : null, r.posted || old?.posted_at || null,
      r.kind === 'decision' ? r.decision : old?.decision || r.decision,
      better ? Number(r.truncated) : old.truncated, better ? source : old.best_source,
      better ? line : old.best_line);
    this.db.query('INSERT OR REPLACE INTO observations VALUES (?,?,?,?,?,?)').run(source, line, r.id, r.kind, r.seen, r.text.length);
    for (const c of r.threadContexts) {
      this.db.query('INSERT OR REPLACE INTO thread_contexts VALUES (?,?,?,?,?,?,?,?,?)').run(
        String(c.rootId), r.id, c.rootAuthor || '', c.role, c.relation,
        Number.isFinite(c.confidence) ? c.confidence : null, c.reason || '', source, line);
    }
    if (!old || old.text_hash !== textHash || old.author !== author) {
      this.db.query('DELETE FROM tweet_fts WHERE tweet_id=?').run(r.id);
      this.db.query('INSERT INTO tweet_fts VALUES (?,?,?)').run(r.id, text, author);
    }
    if (!old || old.text_hash !== textHash) {
      this.db.query('DELETE FROM chunks WHERE tweet_id=?').run(r.id);
      const insert = this.db.query('INSERT INTO chunks(tweet_id,ordinal,text,start,end,hash) VALUES (?,?,?,?,?,?)');
      passages(text).forEach((p, i) => insert.run(r.id, i, p.text, p.start, p.end, p.hash));
      this.setSetting('vec_epoch', `${Date.now()}:${r.id}`);
    }
    this.statusEpoch++;
    return true;
  }
  discover(extra: string[] = []) {
    const files = new Set<string>(extra.map(p => resolve(p)));
    for (const name of ['data/rai.sqlite', 'data/events-x.jsonl']) if (existsSync(join(this.root, name))) files.add(join(this.root, name));
    for (const pattern of ['data/**/corpus.jsonl', 'data/**/source-snapshot.jsonl', 'data/**/tweet-metadata/*.json', 'data/tweet-search/imports/*.{json,jsonl}']) {
      for (const file of new Bun.Glob(pattern).scanSync({ cwd: this.root, absolute: true })) files.add(file);
    }
    // Explicit imports remain registered for future searches.
    for (const r of this.db.query('SELECT path FROM sources').all() as any[]) files.add(r.path);
    return [...files].sort();
  }
  private syncSqliteSource(path: string, summary: { changed: number; bytesRead: number; rowsRead: number; imported: number; errors: number; warnings: string[] }, preloadedOld?: any) {
    const rawStat = statSync(path, { bigint: true });
    const identity = `${rawStat.dev}:${rawStat.ino}`;
    const old = preloadedOld !== undefined ? preloadedOld : (this.db.query('SELECT * FROM sources WHERE path=?').get(path) as any);
    const sameDb = this.dbPath !== ':memory:' && resolve(path) === resolve(this.dbPath);
    const raid = sameDb ? this.db : new Database(path, { readonly: true });
    try {
      const hasTable = (name: string) => !!raid.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
      const hasItems = hasTable('items');
      const hasEvents = hasTable('events');
      const hasTips = hasTable('tips');
      if (!hasItems && !hasEvents && !hasTips) return;

      const maxItemSeq = hasItems ? Number((raid.query("SELECT COALESCE(MAX(updated_seq),0) m FROM items WHERE platform='x'").get() as any)?.m || 0) : 0;
      const maxEventSeq = hasEvents ? Number((raid.query("SELECT COALESCE(MAX(seq),0) m FROM events WHERE platform='x'").get() as any)?.m || 0) : 0;
      const maxTipRow = hasTips ? Number((raid.query('SELECT COALESCE(MAX(rowid),0) m FROM tips').get() as any)?.m || 0) : 0;
      const watermark = `${maxItemSeq}:${maxEventSeq}:${maxTipRow}`;

      if (old && old.identity === identity && old.anchor === watermark) return;

      let prevItemSeq = 0, prevEventSeq = 0, prevTipRow = 0, append = false;
      if (old && old.identity === identity && typeof old.anchor === 'string' && /^\d+:\d+:\d+$/.test(old.anchor)) {
        const [pi, pe, pt] = old.anchor.split(':').map(Number);
        if (maxItemSeq >= pi && maxEventSeq >= pe && maxTipRow >= pt) {
          prevItemSeq = pi; prevEventSeq = pe; prevTipRow = pt; append = true;
        }
      }

      summary.changed++;
      const eventRows = hasEvents
        ? (raid.query("SELECT seq, raw_json FROM events WHERE platform='x' AND seq>? ORDER BY seq ASC").all(prevEventSeq) as { seq: number; raw_json: string }[])
        : [];
      const tipRows = hasTips
        ? (raid.query('SELECT rowid, raw_json FROM tips WHERE rowid>? ORDER BY rowid ASC').all(prevTipRow) as { rowid: number; raw_json: string }[])
        : [];
      const itemRows = hasItems
        ? (raid.query("SELECT id, author, text, decision, prediction, confidence, source, media, truncated, first_seen, last_seen, updated_seq FROM items WHERE platform='x' AND updated_seq>? ORDER BY updated_seq ASC").all(prevItemSeq) as any[])
        : [];

      let rows = 0, imported = 0, errors = 0, bytes = 0;
      const commit = this.db.transaction(() => {
        for (const e of eventRows) {
          rows++;
          bytes += Buffer.byteLength(e.raw_json || '', 'utf8');
          try { if (this.ingest(JSON.parse(e.raw_json), path, e.seq * 3)) imported++; }
          catch (err) { if (!(err instanceof SyntaxError)) throw err; errors++; }
        }
        for (const t of tipRows) {
          rows++;
          bytes += Buffer.byteLength(t.raw_json || '', 'utf8');
          try { if (this.ingest(JSON.parse(t.raw_json), path, t.rowid * 3 + 1)) imported++; }
          catch (err) { if (!(err instanceof SyntaxError)) throw err; errors++; }
        }
        for (const it of itemRows) {
          rows++;
          bytes += Buffer.byteLength(String(it.text || ''), 'utf8');
          const rec = {
            platform: 'x',
            tweetId: it.id,
            text: it.text,
            author: it.author,
            decision: it.decision || '',
            prediction: it.prediction || '',
            confidence: it.confidence,
            source: it.source || '',
            mediaType: it.media || '',
            truncated: Boolean(it.truncated),
            ts: it.last_seen ?? it.first_seen ?? null,
          };
          if (this.ingest(rec, path, Number(it.updated_seq) * 3 + 2)) imported++;
        }
        this.db.query('INSERT OR REPLACE INTO sources VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
          path, maxItemSeq, maxEventSeq, Number(rawStat.size), `${rawStat.mtimeNs}:${rawStat.ctimeNs}`,
          identity, watermark, rows + (append ? old.rows : 0), imported + (append ? old.imported : 0),
          errors + (append ? old.errors : 0), Date.now());
      });
      commit.immediate();
      summary.bytesRead += bytes; summary.rowsRead += rows; summary.imported += imported; summary.errors += errors;
      if (errors) summary.warnings.push(`${errors} malformed records in ${path}`);
    } finally {
      if (!sameDb) raid.close();
    }
  }
  sync(files = this.discover()) {
    const summary = { files: files.length, changed: 0, bytesRead: 0, rowsRead: 0, imported: 0, errors: 0, warnings: [] as string[] };
    const sourcesByPath = new Map<string, any>();
    for (const row of this.db.query('SELECT * FROM sources').all() as any[]) {
      sourcesByPath.set(row.path, row);
    }
    for (const path of files) {
      if (!existsSync(path)) { summary.warnings.push(`Missing source: ${path}`); continue; }
      if (path.endsWith('.sqlite') || path.endsWith('.db')) {
        this.syncSqliteSource(path, summary, sourcesByPath.get(path) ?? null);
        continue;
      }
      const rawStat = statSync(path, { bigint: true });
      const stat = { size: Number(rawStat.size), mtimeMs: Number(rawStat.mtimeMs),
        stamp: `${rawStat.mtimeNs}:${rawStat.ctimeNs}`, dev: rawStat.dev, ino: rawStat.ino };
      const old = sourcesByPath.get(path) ?? null;
      if (old && old.size === stat.size && old.mtime === stat.stamp && old.identity === `${stat.dev}:${stat.ino}`) continue;
      summary.changed++;
      const fd = openSync(path, 'r');
      try {
        const identity = `${stat.dev}:${stat.ino}`;
        const anchorAt = Math.max(0, (old?.offset || 0) - 512);
        const priorAnchor = Buffer.alloc(Math.min(512, old?.offset || 0));
        if (priorAnchor.length) readSync(fd, priorAnchor, 0, priorAnchor.length, anchorAt);
        const append = path.endsWith('.jsonl') && old && old.identity === identity && stat.size > old.size && sha(priorAnchor.toString('base64')) === old.anchor;
        const offset = append ? old.offset : 0;
        const buffer = Buffer.alloc(stat.size - offset);
        if (buffer.length) readSync(fd, buffer, 0, buffer.length, offset);
        summary.bytesRead += buffer.length;
        let consumed = stat.size, line = append ? old.line : 0, rows = 0, imported = 0, errors = 0;
        const commit = this.db.transaction(() => {
          if (path.endsWith('.jsonl')) {
            const newline = buffer.lastIndexOf(10);
            consumed = offset + newline + 1;
            const lines = buffer.subarray(0, newline + 1).toString('utf8').split('\n');
            lines.pop();
            for (const value of lines) {
              line++;
              if (!value.trim()) continue;
              rows++;
              try { if (this.ingest(JSON.parse(value), path, line)) imported++; } catch (e) {
                if (!(e instanceof SyntaxError)) throw e;
                errors++;
              }
            }
            if (consumed < stat.size) summary.warnings.push(`Incomplete trailing line deferred: ${path}`);
          } else {
            let parsed: any;
            try { parsed = JSON.parse(buffer.toString('utf8')); } catch (e) {
              if (!(e instanceof SyntaxError)) throw e;
              errors++;
            }
            if (parsed !== undefined) {
              jsonRows(parsed).forEach((row, i) => { rows++; if (this.ingest(row, path, i + 1)) imported++; });
              if (parsed.stats?.total != null) this.setSetting('browser_processed', JSON.stringify({ total: parsed.stats.total, source: path, capturedAt: parsed.exportedAt || stat.mtimeMs }));
              if (parsed.browserExport) this.setSetting('browser_import', JSON.stringify({ source: path, exportedAt: parsed.exportedAt || stat.mtimeMs, eventRows: parsed.events?.length || 0 }));
            }
          }
          const endAnchor = Buffer.alloc(Math.min(512, consumed));
          if (endAnchor.length) readSync(fd, endAnchor, 0, endAnchor.length, consumed - endAnchor.length);
          this.db.query('INSERT OR REPLACE INTO sources VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
            path, consumed, line, stat.size, stat.stamp, identity, sha(endAnchor.toString('base64')),
            rows + (append ? old.rows : 0), imported + (append ? old.imported : 0), errors + (append ? old.errors : 0), Date.now());
        });
        commit.immediate();
        summary.rowsRead += rows; summary.imported += imported; summary.errors += errors;
        if (errors) summary.warnings.push(`${errors} malformed records in ${path}`);
      } finally { closeSync(fd); }
    }
    this.setSetting('last_sync', JSON.stringify({ at: Date.now(), ...summary }));
    return summary;
  }
  status(modelKey = this.setting('active_model')) {
    const dv = (this.db.query('PRAGMA data_version').get() as any)?.data_version ?? 0;
    const tc = (this.db.query('SELECT total_changes() n').get() as any)?.n ?? 0;
    const stamp = `${modelKey || ''}|${dv}|${tc}|${this.statusEpoch}`;
    if (this.statusCache && this.statusCache.stamp === stamp) {
      return this.statusCache.value;
    }

    const maxIds = `${(this.db.query('SELECT COALESCE(MAX(rowid),0) m FROM tweets').get() as any).m}:${(this.db.query('SELECT COALESCE(MAX(id),0) m FROM chunks').get() as any).m}:${(this.db.query('SELECT COALESCE(MAX(rowid),0) m FROM embeddings').get() as any).m}:${this.setting('vec_epoch') || '0'}:${this.statusEpoch}`;
    const persistedKey = `${modelKey || ''}|${maxIds}`;
    const settingName = modelKey ? 'status_counts_v1' : 'status_counts_lex_v1';
    let persistedCounts: { total: number; chunks: number; ready: number; truncatedTweets: number } | null = null;
    try {
      const raw = this.setting(settingName);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.key === persistedKey) persistedCounts = parsed;
      }
    } catch {}

    const count = (sql: string, ...args: any[]) => (this.db.query(sql).get(...args) as any).n;
    let total: number, chunks: number, ready: number, truncatedTweets: number;
    if (persistedCounts) {
      total = persistedCounts.total;
      chunks = persistedCounts.chunks;
      ready = persistedCounts.ready;
      truncatedTweets = persistedCounts.truncatedTweets;
    } else {
      total = count('SELECT count(*) n FROM tweets');
      chunks = count('SELECT count(*) n FROM chunks');
      ready = modelKey ? count('SELECT count(*) n FROM chunks c JOIN embeddings e ON c.hash=e.hash AND e.model_key=?', modelKey) : 0;
      truncatedTweets = count('SELECT count(*) n FROM tweets WHERE truncated=1');
      if (this.dbPath && this.dbPath !== ':memory:') {
        try {
          this.setSetting(settingName, JSON.stringify({ key: persistedKey, total, chunks, ready, truncatedTweets }));
        } catch {}
      }
    }

    const sources = this.db.query('SELECT path,rows,imported,errors,synced_at,size,offset FROM sources ORDER BY path').all() as any[];
    const value = { searchableTweets: total, passages: chunks, embeddedPassages: ready, pendingPassages: chunks - ready,
      modelKey, sources: sources.map(s => ({ ...s, path: relative(this.root, s.path) || s.path })),
      truncatedTweets,
      browserImport: JSON.parse(this.setting('browser_import') || 'null'),
      processedCounter: JSON.parse(this.setting('browser_processed') || 'null'),
      coverage: this.setting('browser_import') ? 'Local sources plus the last browser export; live browser changes may be newer.' : 'Local sources only. Browser durable log has not been reconciled.',
      lastSync: JSON.parse(this.setting('last_sync') || 'null') };
    const tcAfter = (this.db.query('SELECT total_changes() n').get() as any)?.n ?? 0;
    this.statusCache = { stamp: `${modelKey || ''}|${dv}|${tcAfter}|${this.statusEpoch}`, value };
    return value;
  }
  get(id: string) {
    const r = this.db.query('SELECT * FROM tweets WHERE id=?').get(id) as any;
    if (!r) return null;
    return { tweetId: r.id, author: r.author, text: r.text, url: `https://x.com/${/^[\w]{1,15}$/.test(r.author) ? r.author : 'i'}/status/${r.id}`,
      firstSeen: r.first_seen, lastSeen: r.last_seen, postedAt: r.posted_at, decision: r.decision,
      possiblyTruncated: !!r.truncated, bestSource: { path: r.best_source, line: r.best_line },
      threadContexts: this.db.query('SELECT root_id rootId,root_author rootAuthor,role,relation,confidence,reason FROM thread_contexts WHERE tweet_id=? ORDER BY root_id').all(id),
      savedReplyCount: (this.db.query('SELECT count(*) n FROM thread_contexts WHERE root_id=? AND tweet_id<>?').get(id, id) as any).n,
      sources: this.db.query('SELECT source path,line,kind,seen_at seenAt,chars FROM observations WHERE tweet_id=? ORDER BY chars DESC LIMIT 12').all(id) };
  }
  getWithContext(id: string, limit = 50) {
    const tweet = this.get(id);
    if (!tweet) return null;
    const cap = Math.max(0, Math.min(200, limit));
    const related = this.db.query(`SELECT tweet_id id,role,relation,confidence,reason FROM thread_contexts
      WHERE root_id=? AND tweet_id<>? ORDER BY CASE role WHEN 'author' THEN 0 ELSE 1 END,tweet_id LIMIT ?`).all(id, id, cap) as any[];
    const parents = (tweet.threadContexts as any[]).filter(c => c.rootId !== id).slice(0, 5);
    return { ...tweet, discussion: {
      openedPosts: parents.map(c => ({ ...c, post: this.get(c.rootId) })),
      replies: related.map(c => ({ ...c, tweet: this.get(c.id) })),
      totalReplies: tweet.savedReplyCount, omittedReplies: tweet.savedReplyCount - related.length,
      coverage: 'Only captured rendered discussion; unloaded replies and unselected third-party replies are absent.'
    } };
  }
}
