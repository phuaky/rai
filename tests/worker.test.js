import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'timers/promises';
import { loadWorker } from '../benchmarks/load-extension.js';

const ROOT = join(import.meta.dir, '..');
const workerSrc = readFileSync(join(ROOT, 'extension/background/worker.js'), 'utf8');

function bootWorker({ stored = {}, fetchImpl } = {}) {
  let handler = null;
  const chrome = {
    runtime: { onMessage: { addListener(fn) { handler = fn; } } },
    storage: {
      local: {
        get(key, cb) { cb(typeof key === 'string' ? { [key]: stored[key] } : stored); },
        set(obj, cb) { Object.assign(stored, obj); if (cb) cb(); },
      },
      onChanged: { addListener() {} },
    },
    tabs: { create() {} },
  };
  new Function('chrome', 'fetch', workerSrc)(chrome, fetchImpl);
  return {
    send: (msg) => new Promise((resolve) => handler(msg, {}, resolve)),
  };
}

describe('serial Ollama text queue (scripts/raid/prompts.js)', () => {
  it('serializes high-priority work and runs it ahead of low-priority thread selection', async () => {
    const prompts = loadWorker();
    const order = [];
    let active = 0;
    let maxActive = 0;
    const task = (name, wait = 0) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`${name}:start`);
      if (wait) await delay(wait);
      order.push(`${name}:end`);
      active--;
      return name;
    };

    const low = prompts.scheduleText('low', task('thread'));
    const highA = prompts.scheduleText('high', task('feed-a', 5));
    const highB = prompts.scheduleText('high', task('feed-b'));
    expect(await Promise.all([low, highA, highB])).toEqual(['thread', 'feed-a', 'feed-b']);
    expect(maxActive).toBe(1);
    expect(order).toEqual([
      'feed-a:start', 'feed-a:end',
      'feed-b:start', 'feed-b:end',
      'thread:start', 'thread:end',
    ]);
  });
});

describe('thin service worker routing to local raid daemon', () => {
  it('routes classify directly to raid /v1/decide in one request and fails open on error', async () => {
    const calls = [];
    const { send } = bootWorker({
      stored: { xrai_config: { collectorUrl: 'http://127.0.0.1:11435', model: 'gemma-test' } },
      fetchImpl: async (url, options = {}) => {
        calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
        if (calls.length === 1) {
          return {
            ok: true,
            json: async () => ({ prediction: 'signal', confidence: 0.92, source: 'raid-student', reason: 'fast' }),
          };
        }
        throw new Error('ECONNREFUSED');
      },
    });

    const ok = await send({ action: 'classify', platform: 'x', id: '1', text: 'Shipped Bun SQLite WAL', author: 'dev' });
    expect(ok).toMatchObject({ prediction: 'signal', source: 'raid-student' });
    expect(calls[0].url).toBe('http://127.0.0.1:11435/v1/decide');
    expect(calls[0].body).toMatchObject({ platform: 'x', id: '1', model: 'gemma-test' });

    const failX = await send({ action: 'classify', platform: 'x', id: '2', text: 'hello' });
    expect(failX).toEqual({ prediction: 'noise', confidence: 0.5, _error: true });

    const failYt = await send({ action: 'classify', platform: 'youtube', id: 'v1', text: 'Lecture' });
    expect(failYt).toMatchObject({ category: 'useful', confidence: 0, _error: true });
  });

  it('routes checkHealth, listModels, and classifyThread through raid', async () => {
    const urls = [];
    const { send } = bootWorker({
      stored: { xrai_config: { collectorUrl: 'http://127.0.0.1:11435', model: 'gemma-test' } },
      fetchImpl: async (url) => {
        urls.push(String(url));
        if (String(url).includes('/health')) {
          return { ok: true, json: async () => ({ status: 'ok', ollama: { available: true, classify: true, models: ['gemma-test'] } }) };
        }
        if (String(url).endsWith('/v1/models')) {
          return { ok: true, json: async () => ({ models: ['gemma-test', 'qwen3.5:9b'] }) };
        }
        if (String(url).endsWith('/v1/thread')) {
          return { ok: true, json: async () => ({ replies: [{ id: '101', keep: true, confidence: 0.9, reason: 'method' }] }) };
        }
        throw new Error('unexpected ' + url);
      },
    });

    expect(await send({ action: 'checkHealth', platform: 'x' })).toEqual({
      available: true, classify: true, models: ['gemma-test'],
    });
    expect(await send({ action: 'listModels', platform: 'x' })).toEqual({ models: ['gemma-test', 'qwen3.5:9b'] });
    expect(await send({ action: 'classifyThread', platform: 'x', root: { id: '1', text: 'a' }, replies: [] }))
      .toMatchObject({ replies: [{ id: '101', keep: true }] });
    expect(urls).toEqual([
      'http://127.0.0.1:11435/health?ollama=1&model=gemma-test',
      'http://127.0.0.1:11435/v1/models',
      'http://127.0.0.1:11435/v1/thread',
    ]);
  });
});
