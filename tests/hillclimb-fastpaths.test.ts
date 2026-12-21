import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as nodeHttpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { startRaidServer } from '../scripts/raid';
import { EMBEDDING_DIMS } from '../scripts/raid/features';
import { Archive } from '../scripts/tweet-search/archive';
import { Embedder, fillEmbeddings } from '../scripts/tweet-search/embedding';
import { search } from '../scripts/tweet-search/search';

const ROOT = join(import.meta.dir, '..');

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'rai-fastpath-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function httpGetBuffer(urlStr: string, headers: Record<string, string> = {}): Promise<{ status: number; encoding: string; buf: Buffer }> {
  return new Promise((resolveReq, rejectReq) => {
    const u = new URL(urlStr);
    const req = nodeHttpRequest(
      { hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, method: 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () =>
          resolveReq({
            status: res.statusCode || 0,
            encoding: String(res.headers['content-encoding'] || 'identity'),
            buf: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', rejectReq);
    req.end();
  });
}

describe('latency, wire-bytes, and zero-lag fast paths', () => {
  test('cross-world xrai-net-tweets-json handoff avoids root DOM attribute mutations and emits instant pushState route events', async () => {
    const netTapSrc = readFileSync(join(ROOT, 'extension/content/x/net-tap.js'), 'utf8');
    const detectorSrc = readFileSync(join(ROOT, 'extension/content/x/detector.js'), 'utf8');
    const win = globalThis.window as any;
    const doc = globalThis.document;

    win.happyDOM.setURL('https://x.com/home');
    let rootMutations = 0;
    const origSetAttr = doc.documentElement.setAttribute.bind(doc.documentElement);
    const origDispatch = win.dispatchEvent.bind(win);
    const origFetch = win.fetch;

    const routeChanges: number[] = [];
    const onLocChange = () => routeChanges.push(Date.now());
    win.addEventListener('xrai-location-change', onLocChange);

    try {
      doc.documentElement.setAttribute = (name: string, value: string) => {
        rootMutations++;
        return origSetAttr(name, value);
      };
      win.dispatchEvent = (ev: any) => {
        if (ev && ev.type === 'xrai-net-tweets' && ev.detail !== null && typeof ev.detail === 'object') {
          return origDispatch(new CustomEvent('xrai-net-tweets', { detail: null }));
        }
        return origDispatch(ev);
      };

      const graphqlBody = JSON.stringify({
        data: {
          tweetResult: {
            result: {
              __typename: 'Tweet',
              rest_id: '2199999999999999999',
              core: { user_results: { result: { legacy: { screen_name: 'fastpath_dev' } } } },
              legacy: { full_text: 'Zero-DOM-mutation cross-world net-tap delivery verified.' },
            },
          },
        },
      });
      win.fetch = async () => new Response(graphqlBody, { status: 200, headers: { 'content-type': 'application/json' } });

      new Function('window', 'document', netTapSrc)(win, doc);
      const patchedDetector = detectorSrc.replace('rescan: rescan,', 'rescan: rescan, getNetTweet: getNetTweet,');
      const det = new Function('window', 'document', patchedDetector + '\nreturn XraiDetector;')(win, doc);
      det.start();

      await win.fetch('https://x.com/i/api/graphql/abc/HomeTimeline');
      await new Promise((r) => setTimeout(r, 15));

      expect(rootMutations).toBe(0);
      expect(det.getNetTweet('2199999999999999999')?.text).toBe('Zero-DOM-mutation cross-world net-tap delivery verified.');

      win.history.pushState({}, '', '/fastpath_dev/status/2199999999999999999');
      expect(routeChanges.length).toBeGreaterThanOrEqual(1);
    } finally {
      win.removeEventListener('xrai-location-change', onLocChange);
      doc.documentElement.setAttribute = origSetAttr;
      win.dispatchEvent = origDispatch;
      win.fetch = origFetch;
      delete win._xraiNetTapInstalled;
      delete win._xraiNetTapSyncHandler;
    }
  });

  test('RaiClassifier persists verdict cache to chrome.storage.session and replays with 0 IPC calls after reload', async () => {
    const clsSrc = readFileSync(join(ROOT, 'extension/content/core/classifier.js'), 'utf8');
    const sessionData: Record<string, any> = {};
    let ipcCalls = 0;

    const makeCls = () => {
      const chromeMock = {
        runtime: {
          id: 'ext',
          lastError: undefined,
          sendMessage(_msg: any, cb: (r: any) => void) {
            ipcCalls++;
            cb({ prediction: 'noise', confidence: 0.94, reason: 'spam', source: 'raid-student' });
          },
        },
        storage: {
          session: {
            get(k: string, cb: (r: any) => void) { cb({ [k]: sessionData[k] }); },
            set(obj: any, cb?: () => void) { Object.assign(sessionData, structuredClone(obj)); if (cb) cb(); },
            remove(k: string, cb?: () => void) { delete sessionData[k]; if (cb) cb(); },
          },
        },
      };
      return new Function('chrome', 'console', clsSrc + '\nreturn RaiClassifier;')(chromeMock, { log() {}, warn() {} });
    };

    const firstTab = makeCls();
    firstTab.configure({ platform: 'x' });
    await new Promise<void>((r) => firstTab.classify('tw-cache-1', { text: 'engagement bait' }, () => r()));
    expect(ipcCalls).toBe(1);
    await new Promise((r) => setTimeout(r, 35));

    ipcCalls = 0;
    const reloadedTab = makeCls();
    reloadedTab.configure({ platform: 'x' });
    await new Promise((r) => setTimeout(r, 10));

    const replayed: any = await new Promise((r) => reloadedTab.classify('tw-cache-1', { text: 'engagement bait' }, r));
    expect(ipcCalls).toBe(0);
    expect(reloadedTab.checkCache('tw-cache-1')).not.toBeNull();
    expect(replayed.prediction).toBe('noise');
  });

  test('SpeculativeCascade caches verdicts in SQLite and RaidServer compresses large JSON responses', () =>
    withTempDir(async (dir) => {
      const dbPath = join(dir, 'raid-fast.sqlite');
      let embedCalls = 0;
      let llmCalls = 0;

      const daemon = await startRaidServer({
        dbPath,
        port: 0,
        mirrorHarvest: false,
        quiet: true,
        cascadeOptions: {
          embedFn: async () => {
            embedCalls++;
            const v = new Float32Array(EMBEDDING_DIMS);
            v[10] = 1;
            return v;
          },
          llmFn: async () => {
            llmCalls++;
            return { prediction: 'signal', confidence: 0.91, reason: 'authoritative llm' };
          },
        },
      });

      try {
        const full = await daemon.cascade.decide({
          platform: 'x',
          id: '2200000000000000001',
          author: 'eng',
          text: 'Borderline architecture discussion around custom RPC framing.',
        });
        expect(full.prediction).toBe('signal');
        expect(llmCalls).toBe(1);

        const beforeEmbed = embedCalls;
        const cached = await daemon.cascade.decide({
          platform: 'x',
          id: '2200000000000000001',
          author: 'eng',
          text: 'Borderline architecture discussion around custom RPC framing.',
        });
        expect(cached.prediction).toBe('signal');
        expect(embedCalls).toBe(beforeEmbed);
        expect(llmCalls).toBe(1);

        // Add harvest accounts to produce a >1KB /health payload and verify gzip kicks in
        for (let i = 0; i < 40; i++) {
          daemon.db.ingestEvents('x', [{ kind: 'harvest', account: `acct_${i}`, tweetId: String(2200000000000000100n + BigInt(i)), text: 'hello world', ts: Date.now() }]);
        }
        const stats = daemon.db.stats();
        expect(stats.xItems).toBe(41);
        expect(stats.events).toBe(40);

        const rawRes = await httpGetBuffer(`${daemon.url}/health`);
        const gzRes = await httpGetBuffer(`${daemon.url}/health`, { 'Accept-Encoding': 'gzip' });
        expect(rawRes.encoding).toBe('identity');
        expect(gzRes.encoding).toBe('gzip');
        expect(gzRes.buf.byteLength).toBeLessThan(rawRes.buf.byteLength);
        expect(JSON.parse(gunzipSync(gzRes.buf).toString('utf8')).daemon).toBe('raid');
      } finally {
        await daemon.stop();
      }
    }));

  test('tweet-search SemanticSlab persists to disk and invalidates automatically when tweet text expands', () =>
    withTempDir(async (dir) => {
      const dbPath = join(dir, 'search.sqlite');
      const slabPath = `${dbPath}.vec-slab-v1.bin`;

      class StubEmbedder extends Embedder {
        constructor() { super('stub'); this.key = 'stub:v1'; }
        async identify() { return this.key; }
        async embed(texts: string[]) {
          return texts.map((t) => (/tail-marker/i.test(t) ? new Float32Array([0, 1, 0, 0]) : new Float32Array([1, 0, 0, 0])));
        }
      }

      const a1 = new Archive(dbPath, dir);
      try {
        a1.ingest({ tweetId: '2300000000000000001', text: 'Initial short text', author: 'alice' }, 'seed', 1);
        await fillEmbeddings(a1, new StubEmbedder());
        const res1 = await search(a1, ['query'], { rerank: false }, new StubEmbedder());
        expect(res1.semantic).toBe(true);
        expect(existsSync(slabPath)).toBe(true);
      } finally {
        a1.close();
      }

      const a2 = new Archive(dbPath, dir);
      try {
        a2.ingest(
          { tweetId: '2300000000000000001', text: 'Expanded replacement containing tail-marker benchmark', author: 'alice' },
          'seed',
          2,
        );
        const res2 = await search(a2, ['tail-marker'], { rerank: false }, new StubEmbedder());
        expect(res2.results[0].matches.some((m: any) => m.passage.includes('tail-marker'))).toBe(true);
      } finally {
        a2.close();
      }
    }));
});
