#!/usr/bin/env bun
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { IncomingMessage, Server, ServerResponse, createServer } from 'node:http';
import { createRequire } from 'node:module';
import { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { CascadeOptions, DEFAULT_LLM_MODEL, DEFAULT_OLLAMA_URL, SpeculativeCascade } from './raid/cascade';
import { DEFAULT_RAID_DB, ROOT, RaidDb } from './raid/db';

const require = createRequire(import.meta.url);
const prompts = require('./raid/prompts.js');

export const DEFAULT_PORT = 11435;

function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function firstSentence(s: unknown, cap = 160): string {
  const line = String(s || '').split('\n')[0].trim();
  const m = line.match(/^.*?[.!?](\s|$)/);
  return (m ? m[0] : line).trim().slice(0, cap);
}

let _easyCache: {
  path: string;
  mtimeMs: number;
  size: number;
  today: string;
  value: { suggestion: string | null; detail?: string; source?: string };
} | null = null;

export function easyAction(
  stateJsonPath = process.env.RAI_STATE_JSON || '',
): { suggestion: string | null; detail?: string; source?: string } {
  if (!stateJsonPath) return { suggestion: null };
  try {
    const st = statSync(stateJsonPath);
    const today = localToday();
    if (
      _easyCache &&
      _easyCache.path === stateJsonPath &&
      _easyCache.mtimeMs === st.mtimeMs &&
      _easyCache.size === st.size &&
      _easyCache.today === today
    ) {
      return _easyCache.value;
    }

    const d = JSON.parse(readFileSync(stateJsonPath, 'utf8'));
    const needle = d.today && d.today.date === today && d.today.needle;
    let out: { suggestion: string | null; detail?: string; source?: string } = { suggestion: null };
    if (needle) {
      const open = (needle.doneWhen || []).find((w: any) => w && !w.done && w.text);
      const text = open ? open.text : needle.title;
      if (text) {
        out = {
          suggestion: firstSentence(text),
          detail: open && needle.title ? String(needle.title).slice(0, 80) : '',
          source: 'needle',
        };
        _easyCache = { path: stateJsonPath, mtimeMs: st.mtimeMs, size: st.size, today, value: out };
        return out;
      }
    }

    const nows: { title: string; next: string }[] = [];
    for (const p of d.projects || []) {
      for (const t of p.tasks || []) {
        if (t.status !== 'now' || t.blocked || t.dormant) continue;
        const next = firstSentence(t.nextTry);
        if (next) nows.push({ title: String(t.title || '').slice(0, 80), next });
      }
    }
    if (nows.length) {
      nows.sort((a, b) => a.next.length - b.next.length);
      out = { suggestion: nows[0].next, detail: nows[0].title, source: 'task' };
    }
    _easyCache = { path: stateJsonPath, mtimeMs: st.mtimeMs, size: st.size, today, value: out };
    return out;
  } catch {
    return { suggestion: null };
  }
}

export interface RaidServerOptions {
  dbPath?: string;
  dataDir?: string;
  port?: number;
  hostname?: string;
  mirrorHarvest?: boolean;
  stateJsonPath?: string;
  ollamaUrl?: string;
  cascadeOptions?: Omit<CascadeOptions, 'db'>;
  quiet?: boolean;
}

export interface RaidDaemon {
  db: RaidDb;
  cascade: SpeculativeCascade;
  server: Server;
  port: number;
  url: string;
  stop: () => Promise<void>;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function sendJson(res: ServerResponse, body: unknown, status = 200, req?: IncomingMessage) {
  const payload = JSON.stringify(body);
  const rawBuf = Buffer.from(payload, 'utf8');
  const acceptEnc = req ? String(req.headers['accept-encoding'] || '') : '';
  if (rawBuf.byteLength >= 1024 && /\bgzip\b/i.test(acceptEnc)) {
    const gz = gzipSync(rawBuf, { level: 6 });
    res.writeHead(status, {
      ...CORS_HEADERS,
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Content-Length': String(gz.byteLength),
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json',
    'Content-Length': String(rawBuf.byteLength),
  });
  res.end(rawBuf);
}

function readJsonBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolveBody(raw ? JSON.parse(raw) : {});
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on('error', rejectBody);
  });
}

export async function startRaidServer(options: RaidServerOptions = {}): Promise<RaidDaemon> {
  const defaultDataDir = join(ROOT, 'data');
  const dbPath = options.dbPath || DEFAULT_RAID_DB;
  const isCustomDb = dbPath !== DEFAULT_RAID_DB;
  const dataDir = options.dataDir || (isCustomDb ? '' : defaultDataDir);
  const mirrorHarvest = options.mirrorHarvest ?? !!dataDir;
  const quiet = options.quiet ?? false;
  const ollamaUrl = (options.ollamaUrl || options.cascadeOptions?.ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/$/, '');

  if (mirrorHarvest && dataDir) mkdirSync(dataDir, { recursive: true });

  const db = new RaidDb(dbPath);
  const cascade = new SpeculativeCascade({
    ...(options.cascadeOptions || {}),
    ollamaUrl,
    db,
  });

  const server = createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const reply = (body: unknown, status = 200) => sendJson(res, body, status, req);

    if (req.method === 'GET' && pathname === '/health') {
      const s = db.stats();
      const wantOllama = url.searchParams.get('ollama') === '1';
      const reqModel = url.searchParams.get('model') || cascade.llmModel || DEFAULT_LLM_MODEL;
      const ollama = wantOllama ? await prompts.checkOllamaHealth(ollamaUrl, reqModel) : undefined;
      reply({ status: 'ok', daemon: 'raid', ...s, harvest: db.harvestSummary(), ...(ollama ? { ollama } : {}) });
      return;
    }

    if (req.method === 'GET' && pathname === '/v1/models') {
      const models = await prompts.listOllamaModels(ollamaUrl);
      reply({ models });
      return;
    }

    if (req.method === 'GET' && pathname === '/easy') {
      reply(easyAction(options.stateJsonPath));
      return;
    }

    if (req.method === 'POST' && pathname === '/v1/decide') {
      try {
        const body = await readJsonBody(req);
        const verdict = await cascade.decide(body || {});
        reply(verdict);
      } catch (e: any) {
        reply({ error: e?.message || 'decide failed', _error: true }, 400);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/v1/thread') {
      try {
        const body = await readJsonBody(req);
        const model = String(body?.model || cascade.llmModel || DEFAULT_LLM_MODEL);
        const deadlineAt = Date.now() + 15000;
        const result = await prompts.scheduleText(
          'low',
          () => prompts.classifyThread(body?.root, body?.replies, model, ollamaUrl),
          deadlineAt,
        );
        reply(result);
      } catch (e: any) {
        reply({ error: String(e?.message || e || 'thread selection failed').slice(0, 200) }, 400);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/events') {
      try {
        const parsed = await readJsonBody(req);
        const p = parsed?.platform;
        const platform: 'x' | 'youtube' = p === 'ytrai' || p === 'youtube' ? 'youtube' : 'x';
        const entries = parsed?.entries;
        if (!Array.isArray(entries)) throw new Error('Expected entries array');

        const result = db.ingestEvents(platform, entries);
        // Only mirror harvest events to append-only per-account files so Feeder Mac rsync stays lossless.
        if (mirrorHarvest && dataDir && result.received > 0 && platform === 'x') {
          const harvestByAcct = new Map<string, any[]>();
          for (const e of result.accepted) {
            if (e && e.kind === 'harvest') {
              const acct = String(e.account || 'main').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'main';
              const list = harvestByAcct.get(acct) || [];
              list.push(e);
              harvestByAcct.set(acct, list);
            }
          }
          if (harvestByAcct.size > 0) {
            const importsDir = join(dataDir, 'tweet-search', 'imports');
            mkdirSync(importsDir, { recursive: true });
            for (const [acct, rows] of harvestByAcct.entries()) {
              const lines = rows.map((e: any) => JSON.stringify(e)).join('\n') + '\n';
              appendFileSync(join(importsDir, `harvest-${acct}.jsonl`), lines);
            }
          }
        }
        if (!quiet) console.log(`[raid] +${result.received} ${platform} events (${result.duplicates} dup)`);
        reply({ received: result.received, duplicates: result.duplicates });
      } catch (e: any) {
        reply({ error: e?.message || 'invalid events payload' }, 400);
      }
      return;
    }

    res.writeHead(404, CORS_HEADERS);
    res.end('Not found');
  });

  const hostname = options.hostname || '127.0.0.1';
  const listenPort = options.port ?? DEFAULT_PORT;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(listenPort, hostname, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo | null;
  const actualPort = addr && typeof addr.port === 'number' ? addr.port : listenPort;

  return {
    db,
    cascade,
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    stop() {
      return new Promise<void>((resolveStop) => {
        server.close(() => {
          db.close();
          resolveStop();
        });
      });
    },
  };
}

function parseCliArgs(argv: string[]) {
  let dbPath = DEFAULT_RAID_DB;
  let dataDir: string | undefined;
  let port = Number(process.env.PORT) || DEFAULT_PORT;
  let mirrorHarvest: boolean | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mirror-jsonl' || a === '--mirror-harvest') mirrorHarvest = true;
    else if (a === '--no-mirror-jsonl' || a === '--no-mirror-harvest') mirrorHarvest = false;
    else if (a === '--db' && argv[i + 1]) dbPath = resolve(argv[++i]);
    else if (a.startsWith('--db=')) dbPath = resolve(a.slice(5));
    else if (a === '--data-dir' && argv[i + 1]) dataDir = resolve(argv[++i]);
    else if (a.startsWith('--data-dir=')) dataDir = resolve(a.slice(11));
    else if (a === '--port' && argv[i + 1]) port = Number(argv[++i]);
    else if (a.startsWith('--port=')) port = Number(a.slice(7));
  }

  return { dbPath, dataDir, port, mirrorHarvest };
}

if (import.meta.main) {
  const cli = parseCliArgs(process.argv.slice(2));
  const daemon = await startRaidServer({
    dbPath: cli.dbPath,
    dataDir: cli.dataDir,
    port: cli.port,
    mirrorHarvest: cli.mirrorHarvest,
  });

  const s = daemon.db.stats();
  console.log(`[raid] Listening on http://127.0.0.1:${daemon.port}`);
  console.log(`[raid] SQLite WAL: ${cli.dbPath}`);
  console.log(
    `[raid] Hydrated ${s.items} items (${s.xItems} X, ${s.youtubeItems} YT), ${s.vectors} 384-d vectors (${(s.vectorBytes / (1024 * 1024)).toFixed(1)} MB), ${s.events} events`,
  );

  const shutdown = () => { daemon.stop().finally(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
