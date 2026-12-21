import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { EMBEDDING_DIMS, normalizeDense } from './features';

export const ROOT = resolve(import.meta.dir, '../..');
export const DEFAULT_RAID_DB = join(ROOT, 'data/rai.sqlite');
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface VectorHit {
  key: string;
  platform: 'x' | 'youtube';
  id: string;
  similarity: number;
}

export class VectorIndex384 {
  readonly dims = EMBEDDING_DIMS;
  private matrix: Float32Array;
  private capacity: number;
  private _count = 0;
  private keys: string[] = [];
  private platforms: ('x' | 'youtube')[] = [];
  private ids: string[] = [];
  private keyToSlot = new Map<string, number>();

  constructor(initialCapacity = 1024) {
    this.capacity = Math.max(16, initialCapacity);
    this.matrix = new Float32Array(this.capacity * this.dims);
  }

  get size(): number {
    return this._count;
  }

  get bufferBytes(): number {
    return this.matrix.byteLength;
  }

  private ensureCapacity(needed: number) {
    if (needed <= this.capacity) return;
    let nextCap = this.capacity;
    while (nextCap < needed) nextCap = Math.max(needed, Math.ceil(nextCap * 1.25));
    const grown = new Float32Array(nextCap * this.dims);
    grown.set(this.matrix.subarray(0, this._count * this.dims));
    this.matrix = grown;
    this.capacity = nextCap;
  }

  upsertHydratedBlob(key: string, platform: 'x' | 'youtube', id: string, bytes: Uint8Array): boolean {
    const dims = this.dims;
    if (!bytes || bytes.byteLength !== dims * 4) return false;
    let slot = this.keyToSlot.get(key);
    const isNew = slot === undefined;
    if (slot === undefined) {
      slot = this._count;
      this.ensureCapacity(slot + 1);
    }
    const base = slot * dims;
    const mat = this.matrix;
    if (IS_LITTLE_ENDIAN && (bytes.byteOffset & 3) === 0) {
      mat.set(new Float32Array(bytes.buffer, bytes.byteOffset, dims), base);
    } else if (IS_LITTLE_ENDIAN) {
      const aligned = bytes.slice();
      mat.set(new Float32Array(aligned.buffer, aligned.byteOffset, dims), base);
    } else {
      const view = new DataView(bytes.buffer, bytes.byteOffset, dims * 4);
      for (let i = 0; i < dims; i++) mat[base + i] = view.getFloat32(i * 4, true);
    }

    let normSq = 0;
    for (let d = 0; d < dims; d += 8) {
      const v0 = mat[base + d], v1 = mat[base + d + 1], v2 = mat[base + d + 2], v3 = mat[base + d + 3];
      const v4 = mat[base + d + 4], v5 = mat[base + d + 5], v6 = mat[base + d + 6], v7 = mat[base + d + 7];
      normSq += v0 * v0 + v1 * v1 + v2 * v2 + v3 * v3 + v4 * v4 + v5 * v5 + v6 * v6 + v7 * v7;
    }
    if (!Number.isFinite(normSq) || normSq === 0) {
      mat.fill(0, base, base + dims);
      return false;
    }
    if (Math.abs(normSq - 1) > 1e-3) {
      const inv = 1 / Math.sqrt(normSq);
      for (let d = 0; d < dims; d++) mat[base + d] *= inv;
    }

    if (isNew) {
      this._count++;
      this.keys[slot] = key;
      this.platforms[slot] = platform;
      this.ids[slot] = id;
      this.keyToSlot.set(key, slot);
    } else {
      this.platforms[slot] = platform;
      this.ids[slot] = id;
    }
    return true;
  }

  upsert(key: string, platform: 'x' | 'youtube', id: string, rawVec: ArrayLike<number>): boolean {
    if (!rawVec || rawVec.length !== this.dims) return false;
    const norm = normalizeDense(rawVec, this.dims);
    let nonZero = false;
    for (let i = 0; i < this.dims; i++) {
      if (norm[i] !== 0) { nonZero = true; break; }
    }
    if (!nonZero) return false;

    let slot = this.keyToSlot.get(key);
    if (slot === undefined) {
      slot = this._count;
      this.ensureCapacity(slot + 1);
      this._count++;
      this.keys[slot] = key;
      this.platforms[slot] = platform;
      this.ids[slot] = id;
      this.keyToSlot.set(key, slot);
    } else {
      this.platforms[slot] = platform;
      this.ids[slot] = id;
    }
    this.matrix.set(norm, slot * this.dims);
    return true;
  }

  remove(key: string): boolean {
    const slot = this.keyToSlot.get(key);
    if (slot === undefined) return false;
    const last = --this._count;
    const dims = this.dims;
    if (slot !== last) {
      this.matrix.copyWithin(slot * dims, last * dims, (last + 1) * dims);
      this.keys[slot] = this.keys[last];
      this.platforms[slot] = this.platforms[last];
      this.ids[slot] = this.ids[last];
      this.keyToSlot.set(this.keys[slot], slot);
    }
    this.keys.length = this.platforms.length = this.ids.length = last;
    this.keyToSlot.delete(key);
    return true;
  }

  getVector(key: string): Float32Array | null {
    const slot = this.keyToSlot.get(key);
    if (slot === undefined) return null;
    const start = slot * this.dims;
    return this.matrix.slice(start, start + this.dims);
  }

  search(
    queryVec: ArrayLike<number>,
    options: { platform?: 'x' | 'youtube'; limit?: number; minSimilarity?: number; excludeKey?: string } = {},
  ): VectorHit[] {
    const cap = Math.max(1, Math.min(500, options.limit ?? 20));
    const minSim = options.minSimilarity ?? -Infinity;
    const q = normalizeDense(queryVec, this.dims);
    let qNonZero = false;
    for (let d = 0; d < this.dims; d++) {
      if (q[d] !== 0) { qNonZero = true; break; }
    }
    if (!qNonZero || this._count === 0) return [];

    const wantPlatform = options.platform;
    const excludeKey = options.excludeKey;
    const topSlots = new Int32Array(cap);
    const topSims = new Float64Array(cap);
    let filled = 0;
    let worstIdx = 0;
    let worstSim = Infinity;

    const recomputeWorst = () => {
      worstIdx = 0;
      worstSim = topSims[0];
      for (let i = 1; i < filled; i++) {
        if (topSims[i] < worstSim) { worstSim = topSims[i]; worstIdx = i; }
      }
    };

    const mat = this.matrix;
    const dims = this.dims;
    for (let slot = 0; slot < this._count; slot++) {
      if (wantPlatform && this.platforms[slot] !== wantPlatform) continue;
      if (excludeKey && this.keys[slot] === excludeKey) continue;
      const base = slot * dims;
      let dot = 0;
      let d = 0;
      for (; d <= dims - 8; d += 8) {
        dot +=
          mat[base + d] * q[d] + mat[base + d + 1] * q[d + 1] +
          mat[base + d + 2] * q[d + 2] + mat[base + d + 3] * q[d + 3] +
          mat[base + d + 4] * q[d + 4] + mat[base + d + 5] * q[d + 5] +
          mat[base + d + 6] * q[d + 6] + mat[base + d + 7] * q[d + 7];
      }
      for (; d < dims; d++) dot += mat[base + d] * q[d];
      if (dot < minSim) continue;

      if (filled < cap) {
        topSlots[filled] = slot;
        topSims[filled] = dot;
        filled++;
        if (filled === cap) recomputeWorst();
      } else if (dot > worstSim) {
        topSlots[worstIdx] = slot;
        topSims[worstIdx] = dot;
        recomputeWorst();
      }
    }

    const results: VectorHit[] = [];
    for (let i = 0; i < filled; i++) {
      const s = topSlots[i];
      results.push({ key: this.keys[s], platform: this.platforms[s], id: this.ids[s], similarity: +topSims[i].toFixed(6) });
    }
    results.sort((a, b) => b.similarity - a.similarity || a.key.localeCompare(b.key));
    return results;
  }
}

export interface UpsertItemInput {
  platform: 'x' | 'youtube';
  id?: string;
  author?: string;
  channel?: string;
  title?: string;
  text?: string;
  media?: string;
  mediaType?: string;
  url?: string;
  decision?: string;
  prediction?: string;
  category?: string;
  confidence?: number | null;
  source?: string;
  reason?: string;
  truncated?: boolean;
  ts?: number | null;
  embedding?: Float32Array | number[] | null;
  embeddingModel?: string | null;
}

function parseTs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v === 'string' && v.trim()) {
    if (/^\d+$/.test(v.trim())) return parseTs(Number(v.trim()));
    const p = Date.parse(v);
    if (Number.isFinite(p)) return p;
  }
  return null;
}

export function float32ToBytes(vec: Float32Array): Uint8Array {
  if (IS_LITTLE_ENDIAN) {
    return new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
  }
  const buf = new ArrayBuffer(vec.length * 4);
  const view = new DataView(buf);
  for (let i = 0; i < vec.length; i++) view.setFloat32(i * 4, vec[i], true);
  return new Uint8Array(buf);
}

export function bytesToFloat32(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.byteLength / 4);
  if (IS_LITTLE_ENDIAN) {
    if ((bytes.byteOffset & 3) === 0) return new Float32Array(bytes.buffer, bytes.byteOffset, count).slice();
    const copy = bytes.slice(0, count * 4);
    return new Float32Array(copy.buffer, copy.byteOffset, count);
  }
  const out = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 4);
  for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

export class RaidDb {
  readonly db: Database;
  readonly path: string;
  readonly vectors: VectorIndex384;
  private nextUpdatedSeq = 1;
  private _xItems = 0;
  private _ytItems = 0;
  private _eventsCount = 0;
  private readonly metaCache = new Map<string, string>();

  constructor(dbPath = DEFAULT_RAID_DB) {
    this.path = dbPath;
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout = 30000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA mmap_size = 268435456;
      PRAGMA cache_size = -32000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS items (
        key TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        id TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        text_hash TEXT NOT NULL DEFAULT '',
        media TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        decision TEXT NOT NULL DEFAULT '',
        prediction TEXT NOT NULL DEFAULT '',
        confidence REAL,
        source TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        truncated INTEGER NOT NULL DEFAULT 0,
        first_seen INTEGER,
        last_seen INTEGER,
        updated_seq INTEGER NOT NULL DEFAULT 0,
        embedding BLOB,
        embedding_model TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_items_platform_id ON items(platform, id);
      CREATE INDEX IF NOT EXISTS idx_items_platform_seq ON items(platform, updated_seq);
      CREATE INDEX IF NOT EXISTS idx_items_platform_seen ON items(platform, last_seen);

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT UNIQUE,
        platform TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'decision',
        item_id TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        decision TEXT NOT NULL DEFAULT '',
        prediction TEXT NOT NULL DEFAULT '',
        confidence REAL,
        source TEXT NOT NULL DEFAULT '',
        dwell_ms INTEGER,
        seconds REAL,
        ts INTEGER,
        raw_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_platform_seq ON events(platform, seq);
      CREATE INDEX IF NOT EXISTS idx_events_platform_ts ON events(platform, ts);
      CREATE INDEX IF NOT EXISTS idx_events_item ON events(platform, item_id);

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const platCounts = this.db
      .query('SELECT platform, COUNT(*) c FROM items INDEXED BY idx_items_platform_id GROUP BY platform')
      .all() as { platform: string; c: number }[];
    for (const r of platCounts) {
      if (r.platform === 'youtube') this._ytItems += r.c;
      else this._xItems += r.c;
    }
    this._eventsCount = (this.db.query('SELECT COUNT(*) c FROM events').get() as { c: number })?.c || 0;
    for (const m of this.db.query('SELECT key, value FROM meta').all() as { key: string; value: string }[]) {
      this.metaCache.set(m.key, m.value);
    }

    const maxSeqX = (this.db.query("SELECT COALESCE(MAX(updated_seq), 0) m FROM items WHERE platform = 'x'").get() as { m: number })?.m || 0;
    const maxSeqYt = (this.db.query("SELECT COALESCE(MAX(updated_seq), 0) m FROM items WHERE platform = 'youtube'").get() as { m: number })?.m || 0;
    this.nextUpdatedSeq = Math.max(maxSeqX, maxSeqYt) + 1;

    const rows = this.db
      .query('SELECT key, platform, id, embedding FROM items WHERE embedding IS NOT NULL AND length(embedding) = ?')
      .all(EMBEDDING_DIMS * 4) as { key: string; platform: 'x' | 'youtube'; id: string; embedding: Uint8Array }[];
    this.vectors = new VectorIndex384(Math.max(64, rows.length + 512));
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      this.vectors.upsertHydratedBlob(r.key, r.platform === 'youtube' ? 'youtube' : 'x', r.id, r.embedding);
    }
  }

  close() {
    this.db.close();
  }

  getMeta(key: string): string | null {
    if (this.metaCache.has(key)) return this.metaCache.get(key)!;
    const row = this.db.query('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | null;
    if (row) this.metaCache.set(key, row.value);
    return row ? row.value : null;
  }

  setMeta(key: string, value: string) {
    this.metaCache.set(key, value);
    this.db.query('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
  }

  upsertItem(input: UpsertItemInput): { key: string; id: string; changed: boolean } {
    const platform: 'x' | 'youtube' = input.platform === 'youtube' ? 'youtube' : 'x';
    const author = String(input.author || input.channel || '').replace(/^@/, '').trim();
    const title = String(input.title || '').trim();
    const rawText = String(input.text !== undefined ? input.text : title).trim();
    const contentForHash = platform === 'youtube' ? (title || rawText) : rawText;

    let id = String(input.id || '').trim();
    if (!id) id = 'anon_' + sha256(`${platform}\0${author}\0${contentForHash}`).slice(0, 16);
    const key = `${platform}:${id}`;

    const old = this.db
      .query(
        'SELECT author, title, text, text_hash, media, url, decision, prediction, confidence, source, reason, truncated, first_seen, last_seen, updated_seq, (embedding IS NOT NULL) AS has_embedding FROM items WHERE key = ?',
      )
      .get(key) as any;

    const incomingTrunc = input.truncated === true || (platform === 'x' && rawText.length === 500);
    const betterText =
      !old ||
      rawText.length > (old.text?.length || 0) ||
      (rawText.length === (old.text?.length || 0) && old.truncated === 1 && !incomingTrunc);

    const finalText = betterText && rawText ? rawText : (old?.text || rawText);
    const finalTitle = title.length >= (old?.title?.length || 0) ? title : (old?.title || title);
    const finalAuthor = author || old?.author || '';
    const textHash = sha256(`${finalTitle}\0${finalText}`);
    const media = String(input.media || input.mediaType || old?.media || '').trim();
    const url = String(input.url || old?.url || '').trim();

    const incomingPred = String(input.prediction || input.category || '').trim();
    const finalDecision = input.decision ? String(input.decision) : (old?.decision || '');
    const finalPrediction = incomingPred || old?.prediction || '';
    const finalConfidence = Number.isFinite(input.confidence) ? Number(input.confidence) : (old?.confidence ?? null);
    const finalSource = input.source ? String(input.source) : (old?.source || '');
    const finalReason = input.reason ? String(input.reason) : (old?.reason || '');
    const finalTruncated = betterText ? (incomingTrunc ? 1 : 0) : (old?.truncated ?? 0);

    const seenTs = parseTs(input.ts);
    const firstCandidates = [old?.first_seen, seenTs].filter((x): x is number => typeof x === 'number' && x > 0);
    const lastCandidates = [old?.last_seen, seenTs].filter((x): x is number => typeof x === 'number' && x > 0);
    const firstSeen = firstCandidates.length ? Math.min(...firstCandidates) : null;
    const lastSeen = lastCandidates.length ? Math.max(...lastCandidates) : null;

    let embeddingBlob: Uint8Array | null = null;
    let embeddingModel: string | null = null;
    let newVecNormalized: Float32Array | null = null;
    if (input.embedding && input.embedding.length === EMBEDDING_DIMS) {
      newVecNormalized = normalizeDense(input.embedding, EMBEDDING_DIMS);
      embeddingBlob = float32ToBytes(newVecNormalized);
      embeddingModel = input.embeddingModel || 'all-minilm:latest';
    }

    const materiallyChanged =
      !old ||
      old.text_hash !== textHash ||
      old.author !== finalAuthor ||
      old.decision !== finalDecision ||
      old.prediction !== finalPrediction ||
      (!old.has_embedding && embeddingBlob !== null);

    const updatedSeq = materiallyChanged ? this.nextUpdatedSeq++ : old.updated_seq;

    if (materiallyChanged || lastSeen !== old?.last_seen || firstSeen !== old?.first_seen) {
      this.db
        .query(
          `INSERT INTO items (
            key, platform, id, author, title, text, text_hash, media, url,
            decision, prediction, confidence, source, reason, truncated,
            first_seen, last_seen, updated_seq, embedding, embedding_model
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            author = excluded.author,
            title = excluded.title,
            text = excluded.text,
            text_hash = excluded.text_hash,
            media = excluded.media,
            url = excluded.url,
            decision = excluded.decision,
            prediction = excluded.prediction,
            confidence = excluded.confidence,
            source = excluded.source,
            reason = excluded.reason,
            truncated = excluded.truncated,
            first_seen = excluded.first_seen,
            last_seen = excluded.last_seen,
            updated_seq = excluded.updated_seq,
            embedding = CASE
              WHEN excluded.embedding IS NOT NULL THEN excluded.embedding
              WHEN items.text_hash = excluded.text_hash THEN items.embedding
              ELSE NULL END,
            embedding_model = CASE
              WHEN excluded.embedding IS NOT NULL THEN excluded.embedding_model
              WHEN items.text_hash = excluded.text_hash THEN items.embedding_model
              ELSE NULL END`,
        )
        .run(
          key, platform, id, finalAuthor, finalTitle, finalText, textHash, media, url,
          finalDecision, finalPrediction, finalConfidence, finalSource, finalReason,
          finalTruncated, firstSeen, lastSeen, updatedSeq, embeddingBlob, embeddingModel,
        );
      if (!old) {
        if (platform === 'youtube') this._ytItems++;
        else this._xItems++;
      }
    }

    const indexed = newVecNormalized !== null && this.vectors.upsert(key, platform, id, newVecNormalized);
    if (!indexed && old && old.text_hash !== textHash) this.vectors.remove(key);

    return { key, id, changed: materiallyChanged };
  }

  attachEmbedding(platform: 'x' | 'youtube', id: string, vec: ArrayLike<number>, model = 'all-minilm:latest'): boolean {
    const key = `${platform}:${id}`;
    const row = this.db.query('SELECT key FROM items WHERE key = ?').get(key);
    if (!row || !vec || vec.length !== EMBEDDING_DIMS) return false;
    const norm = normalizeDense(vec, EMBEDDING_DIMS);
    const bytes = float32ToBytes(norm);
    this.db.query('UPDATE items SET embedding = ?, embedding_model = ? WHERE key = ?').run(bytes, model, key);
    return this.vectors.upsert(key, platform, id, norm);
  }

  ingestEvents(rawPlatform: string, entries: any[]): { received: number; duplicates: number; accepted: any[] } {
    const platform: 'x' | 'youtube' = rawPlatform === 'youtube' || rawPlatform === 'ytrai' ? 'youtube' : 'x';
    let received = 0;
    let duplicates = 0;
    const accepted: any[] = [];

    const insertEvent = this.db.query(`
      INSERT OR IGNORE INTO events (
        event_key, platform, kind, item_id, author, text,
        decision, prediction, confidence, source, dwell_ms, seconds, ts, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction((batch: any[]) => {
      for (const e of batch) {
        if (!e || typeof e !== 'object') continue;
        const kind = String(e.kind || 'decision');
        const itemId = String(e.tweetId || e.videoId || (typeof e.id === 'string' ? e.id : '') || '');
        const ts = parseTs(e.ts ?? e.timestamp ?? e.capturedAt);
        const text = String(e.text ?? e.title ?? e.snippet ?? '');
        const author = String(e.author ?? e.channel ?? '').replace(/^@/, '');
        const decision = String(e.decision || '');
        const prediction = String(e.prediction || e.category || e.verdict || '');
        const confidence = Number.isFinite(e.confidence) ? Number(e.confidence) : null;
        const account = kind === 'harvest'
          ? String(e.account || 'main').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'main'
          : '';
        const source = kind === 'harvest'
          ? `harvest:${account}:${String(e.source || 'net-tap')}`
          : String(e.source || '');
        const dwellMs = Number.isFinite(e.dwellMs) ? Math.round(Number(e.dwellMs)) : null;
        const seconds = Number.isFinite(e.seconds) ? Number(e.seconds) : null;

        const rawObj = kind === 'harvest' ? Object.assign({ platform }, e, { account }) : Object.assign({ platform }, e);
        const rawJson = JSON.stringify(rawObj);
        const eventKey = kind === 'harvest'
          ? sha256(`${platform}|harvest|${account}|${itemId}|${text.length}|${text.slice(0, 200)}`)
          : sha256(`${platform}|${kind}|${itemId}|${ts ?? ''}|${dwellMs ?? seconds ?? ''}|${decision}|${source}|${text.slice(0, 120)}`);

        const res = insertEvent.run(
          eventKey, platform, kind, itemId, author, text,
          decision, prediction, confidence, source, dwellMs, seconds, ts, rawJson,
        );

        if (res.changes === 0) { duplicates++; continue; }
        received++;
        this._eventsCount++;
        accepted.push(rawObj);

        if (itemId && (text || e.title)) {
          this.upsertItem({
            platform, id: itemId, author,
            title: platform === 'youtube' ? String(e.title || text) : '',
            text, media: e.mediaType || e.media || '', url: e.url || '',
            decision: kind === 'decision' ? decision : '',
            prediction: kind === 'decision' ? prediction : '',
            confidence: kind === 'decision' ? confidence : null,
            source: kind === 'decision' ? source : '',
            reason: e.reason || '', truncated: e.truncated === true, ts,
          });
        }
      }
    });

    tx.immediate(entries);
    return { received, duplicates, accepted };
  }

  harvestSummary(): Record<string, { count: number; lastTs: number | null }> {
    const rows = this.db
      .query("SELECT source, COUNT(*) AS count, MAX(ts) AS last_ts FROM events WHERE platform = 'x' AND kind = 'harvest' GROUP BY source")
      .all() as { source: string; count: number; last_ts: number | null }[];
    const byAcct: Record<string, { count: number; lastTs: number | null }> = {};
    for (const r of rows) {
      const m = String(r.source || '').match(/^harvest:([^:]+):/);
      const acct = m ? m[1] : 'main';
      const cur = byAcct[acct] || { count: 0, lastTs: null };
      cur.count += Number(r.count) || 0;
      if (typeof r.last_ts === 'number' && (cur.lastTs === null || r.last_ts > cur.lastTs)) cur.lastTs = r.last_ts;
      byAcct[acct] = cur;
    }
    return byAcct;
  }

  getItem(platform: 'x' | 'youtube', id: string): any | null {
    return this.db
      .query('SELECT key, platform, id, author, title, text, text_hash, media, url, decision, prediction, confidence, source, reason, truncated, first_seen, last_seen, updated_seq, embedding_model FROM items WHERE key = ?')
      .get(`${platform}:${id}`) as any | null;
  }

  searchSemantic(
    queryVec: ArrayLike<number>,
    options: { platform?: 'x' | 'youtube'; limit?: number; minSimilarity?: number; excludeKey?: string } = {},
  ): (VectorHit & { author: string; title: string; text: string; decision: string; prediction: string })[] {
    const hits = this.vectors.search(queryVec, options);
    const getRow = this.db.query('SELECT author, title, text, decision, prediction FROM items WHERE key = ?');
    return hits.map((h) => {
      const row = (getRow.get(h.key) as any) || {};
      return { ...h, author: row.author || '', title: row.title || '', text: row.text || '', decision: row.decision || '', prediction: row.prediction || '' };
    });
  }

  stats() {
    return {
      items: this._xItems + this._ytItems,
      xItems: this._xItems,
      youtubeItems: this._ytItems,
      vectors: this.vectors.size,
      vectorBytes: this.vectors.bufferBytes,
      events: this._eventsCount,
    };
  }
}
