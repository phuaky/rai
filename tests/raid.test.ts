import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as nodeHttpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRaidServer } from '../scripts/raid';
import { SpeculativeCascade, StudentBundle, loadStudentBundle } from '../scripts/raid/cascade';
import { RaidDb } from '../scripts/raid/db';
import {
  CASCADE_DIMS,
  EMBEDDING_DIMS,
  LEXICAL_DIMS,
  decodeBase64Float32,
  encodeBase64Float32,
  extractLexicalFeatures,
  fnv1a,
} from '../scripts/raid/features';
import { GBDT_KIND, featureNamesFor, serializeModel, type LevelOne, type Platform } from '../scripts/raid/student-gbdt';
import { Archive } from '../scripts/tweet-search/archive';
import { search } from '../scripts/tweet-search/search';

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'raid-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

// Bypass happy-dom's window.fetch (which enforces HTTPS Mixed Content after boot.test.js sets https:// location)
function httpFetch(
  urlStr: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Map<string, string>; json: () => Promise<any>; text: () => Promise<string> }> {
  return new Promise((resolveReq, rejectReq) => {
    const u = new URL(urlStr);
    const req = nodeHttpRequest(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method: init.method || 'GET',
        headers: init.headers || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const hdrs = new Map<string, string>();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') hdrs.set(k.toLowerCase(), v);
            else if (Array.isArray(v)) hdrs.set(k.toLowerCase(), v.join(', '));
          }
          resolveReq({
            status: res.statusCode || 0,
            headers: hdrs,
            text: async () => raw,
            json: async () => JSON.parse(raw),
          });
        });
      },
    );
    req.on('error', rejectReq);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

function makeUnitVec(hotDim: number, secondaryDim = (hotDim + 1) % EMBEDDING_DIMS, secondaryVal = 0.25): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMS);
  v[hotDim % EMBEDDING_DIMS] = 1.0;
  v[secondaryDim] += secondaryVal;
  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMS; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  for (let i = 0; i < EMBEDDING_DIMS; i++) v[i] /= norm;
  return v;
}

describe('raid unified SQLite WAL + Float32Array vector index', () => {
  test('opens in WAL mode, preserves longest non-truncated text, and searches 384-d vectors across restarts', () =>
    withTempDir((dir) => {
      const dbPath = join(dir, 'test-rai.sqlite');
      const db = new RaidDb(dbPath);
      try {
        const mode = (db.db.query('PRAGMA journal_mode').get() as any).journal_mode;
        expect(String(mode).toLowerCase()).toBe('wal');

        const vecRust = makeUnitVec(10, 11, 0.2);
        const vecSql = makeUnitVec(10, 12, 0.3);
        const vecCooking = makeUnitVec(200, 201, 0.1);

        db.upsertItem({
          platform: 'x',
          id: '2100000000000000001',
          author: 'systems_dev',
          text: 'Short truncated preview',
          truncated: true,
          decision: 'shown',
          prediction: 'signal',
          confidence: 0.91,
          source: 'model',
          ts: 1790000001000,
          embedding: vecRust,
        });

        // Longer expanded replacement overwrites truncated text; shorter read snippet does NOT overwrite it
        db.upsertItem({
          platform: 'x',
          id: '2100000000000000001',
          author: 'systems_dev',
          text: 'Zero-copy SQLite WAL index in Rust with contiguous Float32Array slabs cuts p95 to 1.2ms.',
          truncated: false,
          ts: 1790000005000,
          embedding: vecRust,
        });
        db.upsertItem({
          platform: 'x',
          id: '2100000000000000001',
          author: 'systems_dev',
          text: 'Zero-copy SQLite',
          ts: 1790000009000,
        });

        db.upsertItem({
          platform: 'x',
          id: '2100000000000000002',
          author: 'db_hacker',
          text: 'SQLite WAL checkpoint tuning for write-heavy local daemons.',
          decision: 'shown',
          prediction: 'signal',
          embedding: vecSql,
        });

        db.upsertItem({
          platform: 'youtube',
          id: 'vid_pasta_1',
          channel: 'Pasta Grannies',
          title: 'How to Make Authentic Roman Carbonara',
          text: 'How to Make Authentic Roman Carbonara',
          decision: 'kept',
          category: 'useful',
          embedding: vecCooking,
        });

        const stored = db.getItem('x', '2100000000000000001');
        expect(stored.text).toContain('cuts p95 to 1.2ms');
        expect(stored.first_seen).toBe(1790000001000);
        expect(stored.last_seen).toBe(1790000009000);

        const semHits = db.searchSemantic(makeUnitVec(10, 11, 0.22), {
          platform: 'x',
          limit: 5,
          minSimilarity: 0.5,
        });
        expect(semHits.map((h) => h.id)).toEqual(['2100000000000000001', '2100000000000000002']);
        expect(semHits[0].similarity).toBeGreaterThan(semHits[1].similarity);
      } finally {
        db.close();
      }

      // Reopen and verify resident Float32Array hydration from SQLite BLOBs
      const reopened = new RaidDb(dbPath);
      try {
        expect(reopened.vectors.size).toBe(3);
        const hits = reopened.searchSemantic(makeUnitVec(200, 201, 0.1), {
          platform: 'youtube',
          minSimilarity: 0.9,
        });
        expect(hits).toHaveLength(1);
        expect(hits[0].id).toBe('vid_pasta_1');
      } finally {
        reopened.close();
      }
    }));
});

describe('stale embeddings', () => {
  const LONG = 'Expanded text that says something quite different from the preview';
  const item = { platform: 'x' as const, id: '1', author: 'a', decision: 'shown', prediction: 'signal', source: 'model' };
  const blob = (db: RaidDb, key: string) =>
    db.db.query('SELECT embedding, embedding_model FROM items WHERE key = ?').get(key) as any;

  test('expanding the text without a new embedding clears the old one from SQLite and the index', () =>
    withTempDir((dir) => {
      const dbPath = join(dir, 'stale.sqlite');
      const db = new RaidDb(dbPath);
      try {
        db.upsertItem({ ...item, text: 'Short preview', ts: 1790000001000, embedding: makeUnitVec(1) });
        db.upsertItem({ ...item, id: '2', text: 'Second', ts: 1790000001000, embedding: makeUnitVec(2) });
        db.upsertItem({ ...item, id: '3', text: 'Third', ts: 1790000001000, embedding: makeUnitVec(3) });

        // Same text, no vector: the vector still describes it and stays.
        db.upsertItem({ ...item, text: 'Short preview', ts: 1790000002000 });
        expect(db.vectors.getVector('x:1')).not.toBeNull();
        expect(blob(db, 'x:1').embedding_model).toBe('all-minilm:latest');

        db.upsertItem({ ...item, text: LONG, ts: 1790000003000 });
        expect(blob(db, 'x:1')).toEqual({ embedding: null, embedding_model: null });
        expect(db.vectors.getVector('x:1')).toBeNull();

        // The other slots survive the removal, including the one moved into the gap.
        expect(db.vectors.size).toBe(2);
        for (const [id, dim] of [['2', 2], ['3', 3]] as const) {
          expect(db.vectors.getVector(`x:${id}`)).toEqual(makeUnitVec(dim));
          expect(db.searchSemantic(makeUnitVec(dim), { limit: 1 })[0].id).toBe(id);
        }
        expect(db.searchSemantic(makeUnitVec(1)).map((h) => h.id)).not.toContain('1');

        // A new vector supplied with new text replaces rather than clears.
        db.upsertItem({ ...item, id: '2', text: LONG, ts: 1790000004000, embedding: makeUnitVec(9) });
        expect(db.vectors.getVector('x:2')).toEqual(makeUnitVec(9));
        // An all-zero vector cannot be indexed, so it clears too.
        db.upsertItem({ ...item, id: '3', text: LONG, ts: 1790000004000, embedding: new Float32Array(EMBEDDING_DIMS) });
        expect(db.vectors.getVector('x:3')).toBeNull();

        // The cleared item can be indexed again.
        expect(db.attachEmbedding('x', '1', makeUnitVec(4))).toBe(true);
        expect(db.vectors.getVector('x:1')).toEqual(makeUnitVec(4));
      } finally {
        db.close();
      }
      const reopened = new RaidDb(dbPath);
      try {
        expect(reopened.vectors.size).toBe(2);
      } finally {
        reopened.close();
      }
    }));
});

describe('raid HTTP server and speculative cascade routing', () => {
  test('routes prefilter, fast-path student, LLM escalation, /v1/models, /v1/thread, and /events dedupe', () =>
    withTempDir(async (dir) => {
      const dbPath = join(dir, 'cascade.sqlite');
      const statePath = join(dir, 'state.json');
      const today = new Date();
      const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      writeFileSync(
        statePath,
        JSON.stringify({
          today: {
            date: todayStr,
            needle: {
              title: 'Ship raid daemon',
              doneWhen: [{ text: 'Verify /v1/decide cascade latency under 10ms.', done: false }],
            },
          },
        }),
      );

      // Synthetic linear bundle to exercise exact cascade band transitions
      const xWeights = new Float32Array(CASCADE_DIMS);
      const ytWeights = new Float32Array(CASCADE_DIMS);
      xWeights[LEXICAL_DIMS + 0] = 6.0;
      xWeights[LEXICAL_DIMS + 1] = -6.0;
      ytWeights[LEXICAL_DIMS + 0] = 6.0;
      ytWeights[LEXICAL_DIMS + 1] = -6.0;

      const customBundle: StudentBundle = {
        x: { weights: xWeights, hasDense: true, threshold: 0.4, band: [0.2, 0.8] },
        youtube: { weights: ytWeights, hasDense: true, threshold: 0.4, band: [0.2, 0.8] },
      };

      let llmCalls = 0;
      let embedCalls = 0;

      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (url: any) => {
        const u = String(url);
        if (u.endsWith('/api/tags')) {
          return new Response(JSON.stringify({ models: [{ name: 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp' }] }), { status: 200 });
        }
        if (u.endsWith('/api/chat')) {
          return new Response(
            JSON.stringify({ message: { content: JSON.stringify({ replies: [{ id: '101', keep: true, confidence: 0.9, reason: 'concrete detail' }] }) } }),
            { status: 200 },
          );
        }
        return originalFetch(url);
      }) as any;

      const daemon = await startRaidServer({
        dbPath,
        port: 0,
        mirrorHarvest: false,
        quiet: true,
        stateJsonPath: statePath,
        ollamaUrl: 'http://ollama.mock',
        cascadeOptions: {
          studentBundle: customBundle,
          embedFn: async (input) => {
            embedCalls++;
            if (/confident-signal|rust-kernel|keep-tutorial/i.test(input)) return makeUnitVec(0, 2, 0);
            if (/confident-noise|hype-distraction/i.test(input)) return makeUnitVec(1, 2, 0);
            return makeUnitVec(50, 51, 0); // orthogonal -> z ~ 0 -> prob ~ 0.50 (inside [0.2, 0.8])
          },
          llmFn: async (platform, req) => {
            llmCalls++;
            if (platform === 'youtube') {
              return { category: 'useful', confidence: 0.88, reason: 'deep technical breakdown', _model: 'mock-gemma4' };
            }
            const isSig = /ambiguous-signal|hiring/i.test(req.text);
            return {
              prediction: isSig ? 'signal' : 'noise',
              confidence: 0.86,
              reason: isSig ? 'concrete details' : 'vague take',
              _model: 'mock-gemma4',
            };
          },
        },
      });

      try {
        // 1. CORS preflight, /health, /health?ollama=1, /v1/models, /easy, /v1/thread
        const optRes = await httpFetch(`${daemon.url}/v1/decide`, { method: 'OPTIONS' });
        expect(optRes.status).toBe(204);
        expect(optRes.headers.get('access-control-allow-origin')).toBe('*');

        const health = await (await httpFetch(`${daemon.url}/health?ollama=1`)).json();
        expect(health.status).toBe('ok');
        expect(health.daemon).toBe('raid');
        expect(health.ollama.available).toBe(true);
        expect(health.ollama.classify).toBe(true);

        const modelsRes = await (await httpFetch(`${daemon.url}/v1/models`)).json();
        expect(modelsRes.models).toEqual(['dhiltgen/gemma4:e2b-it-q8_0-llamacpp']);

        const easy = await (await httpFetch(`${daemon.url}/easy`)).json();
        expect(easy.source).toBe('needle');
        expect(easy.suggestion).toContain('Verify /v1/decide');

        const threadRes = await (
          await httpFetch(`${daemon.url}/v1/thread`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              root: { id: '100', author: 'maker', text: 'I built an agent with SQLite.' },
              replies: [{ id: '101', author: 'peer', text: 'Use WAL mode for concurrent reads.' }],
            }),
          })
        ).json();
        expect(threadRes.replies).toHaveLength(1);
        expect(threadRes.replies[0]).toMatchObject({ id: '101', keep: true });

        // 2. X Prefilter fast-path (funnel bait -> 0 embed calls, 0 LLM calls)
        const pfRes = await (
          await httpFetch(`${daemon.url}/v1/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              platform: 'x',
              id: '2100000000000000100',
              author: 'funnelbro',
              text: 'I built an AI agent swarm! Comment "SWARM" and I\'ll DM you the playbook',
            }),
          })
        ).json();
        expect(pfRes.prediction).toBe('noise');
        expect(pfRes.source).toStartWith('prefilter:');
        expect(llmCalls).toBe(0);

        // 3. X Student high-confidence signal fast-path (<50ms, 0 LLM calls, indexed with 384-d vector!)
        const sigRes = await (
          await httpFetch(`${daemon.url}/v1/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              platform: 'x',
              id: '2100000000000000101',
              author: 'karpathy',
              text: 'confident-signal rust-kernel benchmark reduced memory 68% on local inference',
            }),
          })
        ).json();
        expect(sigRes.prediction).toBe('signal');
        expect(sigRes.source).toBe('raid-student');
        expect(sigRes._ms).toBeLessThan(50);
        expect(llmCalls).toBe(0);
        expect(embedCalls).toBe(1);

        const indexedItem = daemon.db.getItem('x', '2100000000000000101');
        expect(indexedItem).not.toBeNull();
        expect(indexedItem.prediction).toBe('signal');
        expect(daemon.db.vectors.size).toBe(1);
        const vecSearch = daemon.db.searchSemantic(makeUnitVec(0, 2, 0), { platform: 'x' });
        expect(vecSearch[0].id).toBe('2100000000000000101');
        expect(vecSearch[0].similarity).toBeGreaterThan(0.99);

        // 4. X Student high-confidence noise fast-path (0 LLM calls)
        const noiseRes = await (
          await httpFetch(`${daemon.url}/v1/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              platform: 'x',
              id: '2100000000000000102',
              author: 'spammer',
              text: 'confident-noise generic engagement post about morning coffee vibes',
            }),
          })
        ).json();
        expect(noiseRes.prediction).toBe('noise');
        expect(noiseRes.source).toBe('raid-student');
        expect(llmCalls).toBe(0);

        // 5. Opportunity cue protection: escalates to LLM even when student scores low
        const oppRes = await (
          await httpFetch(`${daemon.url}/v1/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              platform: 'x',
              id: '2100000000000000103',
              author: 'founder',
              text: 'confident-noise token but we are hiring a Forward Deployed Engineer — paid pilot live',
            }),
          })
        ).json();
        expect(oppRes.prediction).toBe('signal');
        expect(oppRes.source).toBe('raid-llm');
        expect(llmCalls).toBe(1);

        // 6. Uncertain band [0.2, 0.8] escalates to LLM
        const ambRes = await (
          await httpFetch(`${daemon.url}/v1/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              platform: 'x',
              id: '2100000000000000104',
              author: 'builder',
              text: 'ambiguous-signal subtle architectural trade-off in distributed queues',
            }),
          })
        ).json();
        expect(ambRes.prediction).toBe('signal');
        expect(ambRes.source).toBe('raid-llm');
        expect(llmCalls).toBe(2);

        // 7. YouTube cascade: prefilter, student fast-path (keep + distraction), and LLM escalation
        const ytPf = await (
          await httpFetch(`${daemon.url}/v1/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              platform: 'youtube',
              videoId: 'yt_pf_1',
              title: 'Tame Impala - Let It Happen (Official Audio)',
              channel: 'Tame Impala',
            }),
          })
        ).json();
        expect(ytPf.category).toBe('music');
        expect(ytPf.source).toStartWith('prefilter:');

        const ytKeep = await (
          await httpFetch(`${daemon.url}/v1/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              platform: 'youtube',
              videoId: 'yt_keep_1',
              title: 'confident-signal MVCC Lock-Free B-Tree Internals',
              channel: 'DB Systems',
            }),
          })
        ).json();
        expect(ytKeep.category).toBe('useful');
        expect(ytKeep.source).toBe('raid-student');
        expect(llmCalls).toBe(2);

        const ytDist = await (
          await httpFetch(`${daemon.url}/v1/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              platform: 'youtube',
              videoId: 'yt_dist_1',
              title: 'hype-distraction Wild Stunt in Downtown',
              channel: 'Random Clips',
            }),
          })
        ).json();
        expect(ytDist.category).toBe('distraction');
        expect(ytDist.source).toBe('raid-student');
        expect(llmCalls).toBe(2);

        const ytEscalate = await (
          await httpFetch(`${daemon.url}/v1/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              platform: 'youtube',
              videoId: 'yt_amb_1',
              title: 'Three Years Building Hardware in Shenzhen',
              channel: 'Founder Stories',
            }),
          })
        ).json();
        expect(ytEscalate.category).toBe('useful');
        expect(ytEscalate.source).toBe('raid-llm');
        expect(llmCalls).toBe(3);

        // 8. /events ingestion + deduplication
        const evPayload = {
          platform: 'x',
          entries: [
            {
              kind: 'harvest',
              tweetId: '2100000000000000201',
              author: 'alice',
              text: 'Practical Codex workflow with custom MCP tools',
              ts: 1791000000000,
            },
          ],
        };
        const ev1 = await (
          await httpFetch(`${daemon.url}/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(evPayload),
          })
        ).json();
        expect(ev1.received).toBe(1);
        const ev2 = await (
          await httpFetch(`${daemon.url}/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(evPayload),
          })
        ).json();
        expect(ev2.received).toBe(0);
        expect(ev2.duplicates).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
        await daemon.stop();
      }
    }));
});

describe('GBDT student bundle', () => {
  function gbdtWeights(): any {
    const model = (p: Platform) => {
      const w = new Float32Array(EMBEDDING_DIMS);
      w[0] = 6;
      w[1] = -6;
      const l1: LevelOne = { linears: { denseTeacher: { bias: 0, w } }, protos: {} };
      const names = featureNamesFor(p, l1);
      const tree = {
        base: 0,
        depth: 2,
        trees: 1,
        feat: new Int16Array(3).fill(names.indexOf('denseTeacher')),
        thr: Float32Array.from([3, -3, Infinity]),
        leaf: Float32Array.from([-4, 0, 4, 4]),
      };
      return serializeModel({
        lexDims: LEXICAL_DIMS, charDims: LEXICAL_DIMS, l1, featureNames: names, heads: { truth: tree, teacher: tree },
        truthWeight: 0.6, threshold: 0.5, band: [0.2, 0.8],
      });
    };
    return { kind: GBDT_KIND, version: 1, x: model('x'), youtube: model('youtube') };
  }

  function load(dir: string, weights = gbdtWeights()): StudentBundle {
    const path = join(dir, 'weights.json');
    writeFileSync(path, JSON.stringify(weights));
    return loadStudentBundle(path);
  }

  const X = { platform: 'x', author: 'eng', text: 'Postgres replica keeps lagging behind the primary after the migration' };
  const YT = { platform: 'youtube', title: 'Quiet afternoon at the lake house', channel: 'Lake' };
  const KEEP = makeUnitVec(0, 2, 0);
  const DROP = makeUnitVec(1, 2, 0);
  const UNSURE = makeUnitVec(50, 51, 0);

  function cascadeFor(bundle: StudentBundle, vec: Float32Array | null, llm: 'noise' | 'down' = 'noise') {
    const calls = { llm: 0, embed: 0 };
    const cascade = new SpeculativeCascade({
      studentBundle: bundle,
      embedFn: async () => {
        calls.embed++;
        return vec;
      },
      llmFn: async () => {
        calls.llm++;
        if (llm === 'down') throw new Error('ollama down');
        return { prediction: 'noise', category: 'distraction', confidence: 0.9 };
      },
    });
    return { cascade, calls };
  }

  test('loads from weights JSON and resolves, escalates, and caches on both platforms', () =>
    withTempDir(async (dir) => {
      const bundle = load(dir);
      for (const p of ['x', 'youtube'] as const) {
        expect(bundle[p]).toMatchObject({ hasDense: true, threshold: 0.5, band: [0.2, 0.8] });
        expect(bundle[p].gbdt).toBeDefined();
        expect(bundle[p].weights.length).toBe(0);
      }

      const up = cascadeFor(bundle, KEEP);
      const signal = await up.cascade.decide({ ...X, id: '1' });
      expect(signal).toMatchObject({ prediction: 'signal', decision: 'shown', source: 'raid-student' });
      expect(signal.studentProb).toBeCloseTo(0.982, 3);
      expect(await up.cascade.decide(YT)).toMatchObject({ category: 'useful', decision: 'kept', source: 'raid-student' });
      await up.cascade.decide({ ...X, id: '1' });
      expect(up.calls).toEqual({ llm: 0, embed: 2 });

      const down = cascadeFor(bundle, DROP);
      expect(await down.cascade.decide(X)).toMatchObject({ prediction: 'noise', decision: 'hidden', source: 'raid-student' });
      expect(await down.cascade.decide(YT)).toMatchObject({ category: 'distraction', decision: 'blurred', source: 'raid-student' });
      expect(down.calls.llm).toBe(0);
      // An opportunity cue is never hidden without the LLM.
      const cue = await down.cascade.decide({ ...X, text: 'We are hiring a forward deployed engineer for the database team' });
      expect(cue.source).toBe('raid-llm');
      expect(down.calls.llm).toBe(1);
      // An off-domain structured post never skips the LLM as student signal.
      const offDomain = cascadeFor(bundle, KEEP);
      const fitness = await offDomain.cascade.decide({
        platform: 'x',
        id: 'off-domain-1',
        author: 'SahilBloom',
        text: 'Heavy Bulgarian Split Squats: walking lunges, single-leg RDLs, and barbell cardio for marathon longevity.',
      });
      expect(fitness).toMatchObject({ prediction: 'noise', decision: 'hidden', source: 'raid-llm' });
      expect(offDomain.calls.llm).toBe(1);

      const unsure = cascadeFor(bundle, UNSURE);
      for (const req of [X, YT]) {
        const fast = await unsure.cascade.decide({ ...req, fastOnly: true });
        expect(fast).toMatchObject({ escalate: true, source: 'raid-escalate', studentProb: 0.5 });
        expect(fast.embedding).toHaveLength(EMBEDDING_DIMS);
      }
      expect(unsure.calls.llm).toBe(0);
      expect((await unsure.cascade.decide(X)).source).toBe('raid-llm');
      expect((await unsure.cascade.decide(YT)).source).toBe('raid-llm');
      expect(unsure.calls.llm).toBe(2);
    }));

  test('a missing vector always escalates, and a dead LLM fails open without throwing', () =>
    withTempDir(async (dir) => {
      const bundle = load(dir);
      for (const vec of [null, new Float32Array(EMBEDDING_DIMS)]) {
        const { cascade, calls } = cascadeFor(bundle, vec);
        expect((await cascade.decide(X)).source).toBe('raid-llm');
        expect((await cascade.decide(YT)).source).toBe('raid-llm');
        expect(calls.llm).toBe(2);
      }
      // Vector present + LLM down: GBDT cuts at threshold (0.5 >= 0.5 -> fails open)
      const scored = cascadeFor(bundle, UNSURE, 'down').cascade;
      expect(await scored.decide(X)).toMatchObject({ decision: 'shown', reason: 'student fallback' });
      expect(await scored.decide(YT)).toMatchObject({ decision: 'kept', reason: 'student fallback' });
      // No vector + LLM down: fails open cleanly
      const blind = cascadeFor(bundle, null, 'down').cascade;
      expect(await blind.decide(X)).toMatchObject({ decision: 'shown', prediction: 'signal', reason: 'student fallback' });
      expect(await blind.decide(YT)).toMatchObject({ decision: 'kept', reason: 'student fallback' });
    }));

  async function withWarnings(fn: () => unknown): Promise<string> {
    const real = console.warn;
    const lines: string[] = [];
    console.warn = (...args: any[]) => void lines.push(args.join(' '));
    try {
      await fn();
    } finally {
      console.warn = real;
    }
    return lines.join('\n');
  }

  async function expectEscalateOnly(bundle: StudentBundle) {
    expect(bundle.weightsId).toBe('escalate-only');
    for (const p of ['x', 'youtube'] as const) {
      expect(bundle[p]).toEqual({ weights: new Float32Array(CASCADE_DIMS), hasDense: true, threshold: 0.5, band: [0, 1] });
    }
    for (const vec of [KEEP, DROP, UNSURE, null]) {
      const up = cascadeFor(bundle, vec);
      for (const req of [X, YT]) {
        expect(await up.cascade.decide({ ...req, fastOnly: true })).toMatchObject({ escalate: true });
        expect((await up.cascade.decide(req)).source).toBe('raid-llm');
      }
      const down = cascadeFor(bundle, vec, 'down').cascade;
      expect((await down.decide(X)).decision).toBe('shown');
      expect((await down.decide(YT)).decision).toBe('kept');
    }
  }

  test('missing weights fail open to always-escalate', () =>
    withTempDir(async (dir) => {
      let bundle!: StudentBundle;
      const warned = await withWarnings(() => { bundle = loadStudentBundle(join(dir, 'absent.json')); });
      expect(warned).toContain('[raid-cascade]');
      expect(warned).toContain('falling back to always-escalate bundle');
      await expectEscalateOnly(bundle);
    }));

  test('corrupt weights fail open to always-escalate', () =>
    withTempDir(async (dir) => {
      const path = join(dir, 'weights.json');
      const short = { base64Float32: encodeBase64Float32(new Float32Array(8)), threshold: 0.3 };
      const nan = { base64Float32: encodeBase64Float32(new Float32Array(CASCADE_DIMS).fill(NaN)), threshold: 0.3 };
      const bodies = ['', '{"x": {"base64', 'null', '{}', JSON.stringify({ x: short, youtube: short }), JSON.stringify({ x: nan, youtube: nan })];
      for (const body of bodies) {
        writeFileSync(path, body);
        let bundle!: StudentBundle;
        const warned = await withWarnings(() => { bundle = loadStudentBundle(path); });
        expect(warned).toContain('falling back to always-escalate bundle');
        await expectEscalateOnly(bundle);
      }
      await withWarnings(() => new SpeculativeCascade({ studentWeightsPath: path }));
    }));

  test('weightsId is stable per file and changes with the weights', () =>
    withTempDir((dir) => {
      const first = load(dir).weightsId!;
      expect(first).toMatch(/^[0-9a-f]{16}$/);
      expect(load(dir).weightsId).toBe(first);
      const edited = gbdtWeights();
      edited.x.threshold = 0.51;
      expect(load(dir, edited).weightsId).not.toBe(first);
    }));

  test('a student verdict replays only under the weights that made it', () =>
    withTempDir(async (dir) => {
      const db = new RaidDb(join(dir, 'versions.sqlite'));
      try {
        const v1 = load(dir);
        const edited = gbdtWeights();
        edited.x.threshold = edited.youtube.threshold = 0.51;
        const v2 = load(dir, edited);
        const open = (studentBundle: StudentBundle, vec: Float32Array) => {
          const calls = { embed: 0, llm: 0 };
          const cascade = new SpeculativeCascade({
            db, studentBundle,
            embedFn: async () => { calls.embed++; return vec; },
            llmFn: async () => { calls.llm++; return { prediction: 'signal', category: 'useful', confidence: 0.9 }; },
          });
          return { cascade, calls };
        };

        for (const [platform, req, hidden, shown] of [
          ['x', { ...X, id: 'w1' }, 'hidden', 'shown'],
          ['youtube', { ...YT, id: 'w1' }, 'blurred', 'kept'],
        ] as const) {
          const a = open(v1, DROP);
          expect(await a.cascade.decide(req)).toMatchObject({ decision: hidden, source: 'raid-student' });
          expect(db.getItem(platform, 'w1').source).toBe(`raid-student:${v1.weightsId}`);

          const b = open(v1, KEEP);
          expect(await b.cascade.decide(req)).toMatchObject({ decision: hidden, source: 'raid-student' });
          expect(b.calls.embed).toBe(0);

          b.cascade.bundle = v2;
          expect(db.attachEmbedding(platform, 'w1', KEEP)).toBe(true);
          expect(await b.cascade.decide({ ...req, embedding: KEEP })).toMatchObject({ decision: shown });
          expect(db.getItem(platform, 'w1').source).toBe(`raid-student:${v2.weightsId}`);

          db.db.query("UPDATE items SET source = 'raid-student', decision = ? WHERE key = ?").run(hidden, `${platform}:w1`);
          const c = open(v2, KEEP);
          expect(await c.cascade.decide({ ...req, embedding: KEEP })).toMatchObject({ decision: shown });

          for (const source of ['model', 'raid-llm', 'prefilter:test']) {
            db.db.query('UPDATE items SET source = ?, decision = ? WHERE key = ?').run(source, hidden, `${platform}:w1`);
            expect(await open(v1, KEEP).cascade.decide(req)).toMatchObject({ decision: hidden, source });
          }
        }
      } finally {
        db.close();
      }
    }));

  test('a guess made while the LLM is down is never cached', () =>
    withTempDir(async (dir) => {
      const db = new RaidDb(join(dir, 'outage.sqlite'));
      try {
        let up = false;
        let llm = 0;
        const cascade = new SpeculativeCascade({
          db, studentBundle: load(dir),
          embedFn: async () => UNSURE,
          llmFn: async () => {
            llm++;
            if (!up) throw new Error('ollama down');
            return { prediction: 'noise', category: 'distraction', confidence: 0.9 };
          },
        });
        const X1 = { ...X, id: 'o1' };
        const YT1 = { ...YT, id: 'o1' };
        for (let i = 1; i <= 2; i++) {
          expect(await cascade.decide(X1)).toMatchObject({ decision: 'shown', reason: 'student fallback', source: 'raid-student-fallback' });
          expect(await cascade.decide(YT1)).toMatchObject({ decision: 'kept', reason: 'student fallback', source: 'raid-student-fallback' });
          expect(llm).toBe(i * 2);
        }
        expect(db.getItem('x', 'o1')).toBeNull();
        expect(db.getItem('youtube', 'o1')).toBeNull();

        up = true;
        expect(await cascade.decide(X1)).toMatchObject({ decision: 'hidden', source: 'raid-llm' });
        expect(await cascade.decide(YT1)).toMatchObject({ decision: 'blurred', source: 'raid-llm' });
        await cascade.decide(X1);
        await cascade.decide(YT1);
        expect(llm).toBe(6);
      } finally {
        db.close();
      }
    }));

  test('weights that do not match this code fail open with the reason logged', () =>
    withTempDir(async (dir) => {
      const reject = async (edit: (w: any) => void, message: RegExp) => {
        const w = gbdtWeights();
        edit(w);
        let bundle!: StudentBundle;
        expect(await withWarnings(() => { bundle = load(dir, w); })).toMatch(message);
        expect(bundle.weightsId).toBe('escalate-only');
      };
      await reject((w) => { w.version = 2; }, /version 1/);
      await reject((w) => { w.x.featureNames.reverse(); }, /feature layout/);
      await reject((w) => { w.youtube.heads.teacher.trees = 2; }, /malformed GBDT/);
      await reject((w) => { delete w.x.band; }, /band is malformed/);
    }));
});

describe('unified single-DB RaidDb + Archive incremental sync', () => {
  test('Archive shares rai.sqlite in-place and incrementally indexes live X items while ignoring YouTube', () =>
    withTempDir(async (root) => {
      const dbPath = join(root, 'data', 'rai.sqlite');
      const raidDb = new RaidDb(dbPath);
      const archive = new Archive(dbPath, root);
      try {
        const tweet1 = '2105550000000000001';
        const tweet2 = '2105550000000000002';

        raidDb.upsertItem({
          platform: 'x',
          id: tweet1,
          author: 'simd_builder',
          text: 'Compiled a custom SQLite WAL vector extension with SIMD dot products.',
          decision: 'shown',
          prediction: 'signal',
          confidence: 0.92,
          source: 'model',
          ts: 1792000000000,
        });
        raidDb.upsertItem({
          platform: 'youtube',
          id: 'yt_simd_01',
          title: 'SIMD Vector Search Explained',
          channel: 'Systems Channel',
          text: 'SIMD Vector Search Explained',
          decision: 'kept',
          category: 'useful',
          source: 'model',
          ts: 1792000000000,
        });

        expect(archive.discover()).toContain(dbPath);
        const s1 = archive.sync([dbPath]);
        expect(s1.changed).toBe(1);
        expect(archive.status().searchableTweets).toBe(1);
        expect(archive.get('yt_simd_01')).toBeNull();

        // Unchanged re-sync reads 0 rows
        const s2 = archive.sync([dbPath]);
        expect(s2.changed).toBe(0);
        expect(s2.rowsRead).toBe(0);

        // Live write into the same WAL DB is picked up incrementally
        raidDb.upsertItem({
          platform: 'x',
          id: tweet2,
          author: 'live_cascade',
          text: 'Freshly decided X post stored directly in unified rai.sqlite about Float32Array.',
          decision: 'shown',
          prediction: 'signal',
          confidence: 0.94,
          source: 'raid-student',
          ts: 1792000200000,
        });

        const s3 = archive.sync([dbPath]);
        expect(s3.changed).toBe(1);
        expect(s3.rowsRead).toBe(1);
        expect(archive.status().searchableTweets).toBe(2);

        const lex = await search(archive, ['Float32Array'], { lexicalOnly: true });
        expect(lex.results.some((r: any) => r.tweetId === tweet2)).toBe(true);
      } finally {
        archive.close();
        raidDb.close();
      }
    }));
});

describe('feature hashing and base64 Float32 roundtrip', () => {
  test('extractLexicalFeatures and Float32 base64 encoding are deterministic', () => {
    const sample = {
      text: 'Shipping v2.4: latency dropped 67.5% to 8ms! Ready for paid pilot? https://example.com [quoted] [card]',
      author: 'StartupBuilder',
      mediaType: 'image',
    };
    const vec = extractLexicalFeatures(sample);
    expect(vec.length).toBe(LEXICAL_DIMS);
    expect(vec[0]).toBe(1.0);
    expect(fnv1a('w:shipping')).toEqual(fnv1a('w:shipping'));
    const roundtrip = decodeBase64Float32(encodeBase64Float32(vec));
    expect(roundtrip.length).toBe(LEXICAL_DIMS);
    for (let i = 0; i < LEXICAL_DIMS; i++) {
      expect(roundtrip[i]).toBe(vec[i]);
    }
  });
});
