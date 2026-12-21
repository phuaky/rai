import { closeSync, existsSync, openSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { Archive } from './archive';
import { Embedder, fillEmbeddings } from './embedding';
import { Reranker, rerank } from './rerank';

const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const SLAB_MAGIC = 0x314c5352; // 'RSL1'

interface SemanticSlab {
  stamp: string;
  dims: number;
  count: number;
  chunkIds: Int32Array;
  tweetIds: string[];
  mat: Float32Array;
}

const MEM_SLAB_CACHE = new WeakMap<Archive, SemanticSlab>();
const FILE_SLAB_CACHE = new Map<string, SemanticSlab>();

function dotProductUnrolled(a: Float32Array, aBase: number, b: Float32Array, dims: number): number {
  let sim = 0;
  let d = 0;
  for (; d <= dims - 8; d += 8) {
    sim +=
      a[aBase + d] * b[d] +
      a[aBase + d + 1] * b[d + 1] +
      a[aBase + d + 2] * b[d + 2] +
      a[aBase + d + 3] * b[d + 3] +
      a[aBase + d + 4] * b[d + 4] +
      a[aBase + d + 5] * b[d + 5] +
      a[aBase + d + 6] * b[d + 6] +
      a[aBase + d + 7] * b[d + 7];
  }
  for (; d < dims; d++) sim += a[aBase + d] * b[d];
  return sim;
}

function getOrBuildSemanticSlab(archive: Archive, modelKey: string): SemanticSlab {
  const chunkMeta = archive.db
    .query('SELECT COUNT(*) c, COALESCE(MAX(id),0) maxId FROM chunks')
    .get() as { c: number; maxId: number };
  const embCount = (archive.db.query('SELECT COUNT(*) c FROM embeddings WHERE model_key=?').get(modelKey) as { c: number }).c;
  const epoch = archive.setting('vec_epoch') || '0';
  const isMemory = !archive.dbPath || archive.dbPath === ':memory:';
  const tc = isMemory ? ((archive.db.query('SELECT total_changes() n').get() as any)?.n ?? 0) : 0;
  const stamp = `${modelKey}|${chunkMeta.c}|${chunkMeta.maxId}|${embCount}|${epoch}|${tc}`;

  if (isMemory) {
    const memHit = MEM_SLAB_CACHE.get(archive);
    if (memHit && memHit.stamp === stamp) return memHit;
  } else {
    const fileMemHit = FILE_SLAB_CACHE.get(archive.dbPath);
    if (fileMemHit && fileMemHit.stamp === stamp) return fileMemHit;

    const slabPath = `${archive.dbPath}.vec-slab-v1.bin`;
    if (IS_LE && existsSync(slabPath)) {
      let fd = -1;
      try {
        fd = openSync(slabPath, 'r');
        const hdrPrefix = Buffer.allocUnsafe(8);
        if (readSync(fd, hdrPrefix, 0, 8, 0) === 8 && hdrPrefix.readUInt32LE(0) === SLAB_MAGIC) {
          const hdrLen = hdrPrefix.readUInt32LE(4);
          if (hdrLen > 0 && hdrLen < 64 * 1024 * 1024) {
            const hdrBuf = Buffer.allocUnsafe(hdrLen);
            if (readSync(fd, hdrBuf, 0, hdrLen, 8) === hdrLen) {
              const meta = JSON.parse(hdrBuf.toString('utf8'));
              if (meta && meta.stamp === stamp && Array.isArray(meta.tweetIds) && Array.isArray(meta.chunkIds)) {
                const count = Number(meta.count) || 0;
                const dims = Number(meta.dims) || 0;
                const vecOffset = (8 + hdrLen + 7) & ~7;
                const mat = new Float32Array(count * dims);
                const byteView = new Uint8Array(mat.buffer, mat.byteOffset, mat.byteLength);
                if (byteView.byteLength === 0 || readSync(fd, byteView, 0, byteView.byteLength, vecOffset) === byteView.byteLength) {
                  const loaded: SemanticSlab = {
                    stamp,
                    dims,
                    count,
                    chunkIds: Int32Array.from(meta.chunkIds),
                    tweetIds: meta.tweetIds,
                    mat,
                  };
                  if (FILE_SLAB_CACHE.size >= 2) {
                    const first = FILE_SLAB_CACHE.keys().next().value;
                    if (first !== undefined) FILE_SLAB_CACHE.delete(first);
                  }
                  FILE_SLAB_CACHE.set(archive.dbPath, loaded);
                  return loaded;
                }
              }
            }
          }
        }
      } catch {
        // Rebuild slab cleanly on any read/corruption error
      } finally {
        if (fd !== -1) try { closeSync(fd); } catch {}
      }
    }
  }

  const rows = archive.db
    .query(
      `SELECT c.id, c.tweet_id, e.vector, e.dimensions
       FROM chunks c
       JOIN embeddings e ON e.hash = c.hash AND e.model_key = ?
       ORDER BY c.id ASC`,
    )
    .all(modelKey) as { id: number; tweet_id: string; vector: Uint8Array; dimensions: number }[];

  const count = rows.length;
  const dims = count > 0 ? Number(rows[0].dimensions) || Math.floor(rows[0].vector.byteLength / 4) : 0;
  const chunkIds = new Int32Array(count);
  const tweetIds = new Array<string>(count);
  const mat = new Float32Array(count * dims);

  for (let i = 0; i < count; i++) {
    const r = rows[i];
    chunkIds[i] = r.id;
    tweetIds[i] = r.tweet_id;
    const bytes = r.vector;
    if (bytes.byteLength !== dims * 4) throw new Error('Cached embedding dimension mismatch');
    const base = i * dims;
    if (IS_LE && (bytes.byteOffset & 3) === 0) {
      mat.set(new Float32Array(bytes.buffer, bytes.byteOffset, dims), base);
    } else if (IS_LE) {
      const copy = bytes.slice();
      mat.set(new Float32Array(copy.buffer, copy.byteOffset, dims), base);
    } else {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let d = 0; d < dims; d++) mat[base + d] = dv.getFloat32(d * 4, true);
    }
  }

  const slab: SemanticSlab = { stamp, dims, count, chunkIds, tweetIds, mat };
  if (isMemory) {
    MEM_SLAB_CACHE.set(archive, slab);
  } else {
    if (FILE_SLAB_CACHE.size >= 2) {
      const first = FILE_SLAB_CACHE.keys().next().value;
      if (first !== undefined) FILE_SLAB_CACHE.delete(first);
    }
    FILE_SLAB_CACHE.set(archive.dbPath, slab);
    if (IS_LE && count > 0) {
      try {
        const slabPath = `${archive.dbPath}.vec-slab-v1.bin`;
        const tmpPath = `${slabPath}.tmp.${process.pid}`;
        const hdrJson = Buffer.from(
          JSON.stringify({
            stamp,
            dims,
            count,
            chunkIds: Array.from(chunkIds),
            tweetIds,
          }),
          'utf8',
        );
        const vecOffset = (8 + hdrJson.byteLength + 7) & ~7;
        const outBuf = Buffer.allocUnsafe(vecOffset + mat.byteLength);
        outBuf.writeUInt32LE(SLAB_MAGIC, 0);
        outBuf.writeUInt32LE(hdrJson.byteLength, 4);
        hdrJson.copy(outBuf, 8);
        if (vecOffset > 8 + hdrJson.byteLength) outBuf.fill(0, 8 + hdrJson.byteLength, vecOffset);
        Buffer.from(mat.buffer, mat.byteOffset, mat.byteLength).copy(outBuf, vecOffset);
        writeFileSync(tmpPath, outBuf);
        renameSync(tmpPath, slabPath);
      } catch {
        // Best-effort disk cache
      }
    }
  }
  return slab;
}

function hydrateChunkTexts(archive: Archive, chunkIdSet: Set<number>): Map<number, string> {
  const map = new Map<number, string>();
  const ids = [...chunkIdSet];
  for (let i = 0; i < ids.length; i += 450) {
    const batch = ids.slice(i, i + 450);
    const placeholders = batch.map(() => '?').join(',');
    const rows = archive.db
      .query(`SELECT id, text FROM chunks WHERE id IN (${placeholders})`)
      .all(...batch) as { id: number; text: string }[];
    for (const r of rows) map.set(r.id, r.text);
  }
  return map;
}

const STOP = new Set('a an the and or to of for from in on with by as is are was were be been i me my we our you your it its this that these those how what which who find show get people something some using used use examples posts tweets about'.split(' '));
export function lexicalQuery(query: string) {
  const tokens = query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) || [];
  return [...new Set(tokens.filter(t => !STOP.has(t)))].slice(0, 32).map(t => `"${t}"`).join(' OR ');
}
export type SearchOptions = { author?: string; since?: number; until?: number; phrase?: string; limit?: number; lexicalOnly?: boolean; embedPending?: number;
  rerank?: boolean; rerankPool?: number; bypassRerankCache?: boolean; intent?: string; progress?: (message: string) => void };
function filters(options: SearchOptions) {
  const sql: string[] = []; const args: any[] = [];
  if (options.author) { sql.push('lower(t.author)=?'); args.push(options.author.replace(/^@/, '').toLowerCase()); }
  if (options.since != null || options.until != null) {
    const dates: string[] = [];
    if (options.since != null) { dates.push('o.seen_at>=?'); args.push(options.since); }
    if (options.until != null) { dates.push('o.seen_at<=?'); args.push(options.until); }
    sql.push(`EXISTS (SELECT 1 FROM observations o WHERE o.tweet_id=t.id AND ${dates.join(' AND ')})`);
  }
  if (options.phrase) { sql.push('instr(lower(t.text),lower(?))>0'); args.push(options.phrase); }
  return { sql: sql.length ? ' AND ' + sql.join(' AND ') : '', args };
}

export async function search(archive: Archive, queries: string[], options: SearchOptions = {}, embedder = new Embedder(archive.setting('model_name') || undefined),
  reranker = new Reranker()) {
  const started = performance.now(); const warnings: string[] = [];
  const ranked = new Map<string, any>();
  const { sql: where, args } = filters(options);
  const add = (id: string, query: string, method: string, rank: number, passage: string, similarity?: number) => {
    const item = ranked.get(id) || { tweetId: id, score: 0, matches: [] };
    item.score += (method === 'semantic' ? 2 : 1) / (60 + rank);
    item.matches.push({ query, method, rank, passage, ...(similarity === undefined ? {} : { similarity: +similarity.toFixed(4) }) });
    ranked.set(id, item);
  };
  for (const query of queries) {
    const expression = lexicalQuery(query);
    if (!expression) continue;
    const hits = archive.db.query(`SELECT t.id,snippet(tweet_fts,1,'','', ' … ',60) passage
      FROM tweet_fts JOIN tweets t ON t.id=tweet_fts.tweet_id
      WHERE tweet_fts MATCH ? ${where} ORDER BY bm25(tweet_fts) LIMIT 250`).all(expression, ...args) as any[];
    hits.forEach((h, i) => add(h.id, query, 'lexical', i + 1, h.passage));
  }
  let semantic = false;
  if (!options.lexicalOnly) {
    try {
      await embedder.identify();
      await fillEmbeddings(archive, embedder, { limit: options.embedPending ?? 64 });
      const vectors = await embedder.embed(queries, true);
      const best = queries.map(() => new Map<string, { similarity: number; chunkId: number }>());
      let passageCount = 0;

      if (!where) {
        const slab = getOrBuildSemanticSlab(archive, embedder.key);
        passageCount = slab.count;
        if (slab.count > 0) {
          for (let q = 0; q < vectors.length; q++) {
            if (slab.dims !== vectors[q].length) throw new Error('Cached embedding dimension mismatch');
          }
          const { count, dims, mat, chunkIds, tweetIds } = slab;
          for (let i = 0; i < count; i++) {
            const base = i * dims;
            const tid = tweetIds[i];
            const cid = chunkIds[i];
            for (let q = 0; q < vectors.length; q++) {
              const similarity = dotProductUnrolled(mat, base, vectors[q], dims);
              const prev = best[q].get(tid);
              if (!prev || similarity > prev.similarity) {
                best[q].set(tid, { similarity, chunkId: cid });
              }
            }
          }
        }
      } else {
        const passages = archive.db.query(`SELECT c.id,c.tweet_id,e.vector,e.dimensions
          FROM chunks c JOIN embeddings e ON e.hash=c.hash AND e.model_key=?
          JOIN tweets t ON t.id=c.tweet_id WHERE 1=1 ${where}`).all(embedder.key, ...args) as any[];
        passageCount = passages.length;
        for (const p of passages) {
          const bytes = p.vector as Uint8Array;
          const dims = Math.floor(bytes.byteLength / 4);
          let v: Float32Array;
          if (IS_LE && (bytes.byteOffset & 3) === 0) {
            v = new Float32Array(bytes.buffer, bytes.byteOffset, dims);
          } else {
            v = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
          }
          for (let q = 0; q < vectors.length; q++) {
            if (v.length !== vectors[q].length) throw new Error('Cached embedding dimension mismatch');
            const similarity = dotProductUnrolled(v, 0, vectors[q], dims);
            const prev = best[q].get(p.tweet_id);
            if (!prev || similarity > prev.similarity) {
              best[q].set(p.tweet_id, { similarity, chunkId: p.id });
            }
          }
        }
      }

      const topPerQuery = best.map((hits) =>
        [...hits.entries()].sort((a, b) => b[1].similarity - a[1].similarity).slice(0, 250),
      );
      const neededChunkIds = new Set<number>();
      for (const top of topPerQuery) {
        for (const [, h] of top) neededChunkIds.add(h.chunkId);
      }
      const chunkTexts = hydrateChunkTexts(archive, neededChunkIds);
      topPerQuery.forEach((top, q) =>
        top.forEach(([id, h], i) => add(id, queries[q], 'semantic', i + 1, chunkTexts.get(h.chunkId) || '', h.similarity)),
      );
      semantic = passageCount > 0;
      if (!semantic) warnings.push('No indexed semantic passages are ready.');
    } catch (e) { warnings.push(`Semantic retrieval unavailable; lexical candidates only: ${(e as Error).message}`); }
  }
  const ordered = [...ranked.values()].sort((a, b) => b.score - a.score || a.tweetId.localeCompare(b.tweetId));
  const limit = options.limit ?? 50;
  // Reranking widens the fused pool, then a judge model orders it by fit to the intent.
  const pool = options.rerank ? Math.max(limit, options.rerankPool ?? 100) : limit;
  const selected = new Set<string>();
  const selectionOrder: any[] = [];
  // Preserve strong candidates from each complementary angle. Summing every
  // query alone lets generic posts crowd out excellent single-angle evidence.
  const quota = Math.max(1, Math.floor(pool / (queries.length + 1)));
  const lanes = queries.map(query => ordered.map(item => ({ item, score: item.matches.filter((m: any) => m.query === query)
      .reduce((n: number, m: any) => n + (m.method === 'semantic' ? 2 : 1) / (60 + m.rank), 0) }))
      .filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, quota));
  const choose = (item: any) => {
    if (selected.size < pool && !selected.has(item.tweetId)) { selected.add(item.tweetId); selectionOrder.push(item); }
  };
  for (let rank = 0; rank < quota; rank++) {
    for (const lane of lanes) if (lane[rank]) choose(lane[rank].item);
  }
  for (const item of ordered) choose(item);
  let reranked: any = null;
  let finalOrder = selectionOrder;
  if (options.rerank && selectionOrder.length) {
    const intent = options.intent || queries[0];
    try {
      const items = selectionOrder.map(item => { const t = archive.get(item.tweetId)!; return { tweetId: t.tweetId, author: t.author, text: t.text }; });
      const r = await rerank(archive, intent, items, reranker, { bypassCache: options.bypassRerankCache, progress: (done, total) => options.progress?.(`Reranked ${done}/${total} new candidates`) });
      selectionOrder.forEach((item, i) => { item.fusionRank = i + 1; item.judgment = r.scores.get(item.tweetId) ?? null; });
      // Judged candidates sort by score; unscored ones keep a neutral 2.5 so a judge failure never buries them.
      finalOrder = [...selectionOrder].sort((a, b) => (b.judgment?.score ?? 2.5) - (a.judgment?.score ?? 2.5) || a.fusionRank - b.fusionRank);
      reranked = { model: reranker.model, intent, pool: selectionOrder.length, cached: r.cached, judged: r.judged, unscored: r.unscored,
        scoreCounts: [5, 4, 3, 2, 1, 0].map(s => ({ score: s, n: selectionOrder.filter(x => x.judgment?.score === s).length })) };
      if (r.unscored) warnings.push(`${r.unscored} candidates were not scored by the reranker${r.lastError ? `: ${r.lastError}` : ''}; they keep fusion order with a neutral score.`);
    } catch (e) { warnings.push(`Reranking unavailable; fusion order only: ${(e as Error).message}`); }
  }
  const results = finalOrder.slice(0, limit).map(item => {
    const tweet = archive.get(item.tweetId)!;
    // Candidate snippets are bounded; get retrieves all saved text for judgment.
    const matches = item.matches.sort((a: any, b: any) => (a.method === 'semantic' ? 0 : 1) - (b.method === 'semantic' ? 0 : 1) || a.rank - b.rank);
    return { tweetId: item.tweetId, score: +item.score.toFixed(6),
      ...(item.fusionRank ? { relevance: item.judgment?.score ?? null, relevanceWhy: item.judgment?.why ?? null, fusionRank: item.fusionRank } : {}),
      matchedQueries: [...new Set(item.matches.map((m: any) => m.query))],
      matches: matches.slice(0, 2), author: tweet.author, url: tweet.url,
      textChars: tweet.text.length, firstSeen: tweet.firstSeen, lastSeen: tweet.lastSeen,
      decision: tweet.decision, possiblyTruncated: tweet.possiblyTruncated, bestSource: tweet.bestSource,
      threadContexts: tweet.threadContexts, savedReplyCount: tweet.savedReplyCount };
  });
  const status = archive.status(options.lexicalOnly ? undefined : embedder.key || undefined);
  const sourceErrors = status.sources.reduce((n, s) => n + s.errors, 0);
  if (sourceErrors) warnings.push(`${sourceErrors} malformed source records were skipped. Run status --sources for locations.`);
  return { queries, semantic, candidateSelection: reranked
    ? 'Fused lexical and semantic pool, then ordered by a local judge model (relevance 5 = firsthand concrete answer, 0 = irrelevant). The caller still verifies full text.'
    : 'Complementary query lanes first, followed by blended candidates. Codex judges final relevance.', reranked, results, warnings, elapsedMs: Math.round(performance.now() - started),
    coverage: { searchableTweets: status.searchableTweets, embeddedPassages: status.embeddedPassages, pendingPassages: status.pendingPassages,
      browserImport: status.browserImport, sourceFiles: status.sources.length, sourceErrors, note: status.coverage }, dateFilters: 'Seen dates, not posting dates.' };
}
