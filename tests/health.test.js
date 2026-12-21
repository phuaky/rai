import { it, expect } from 'bun:test';
import { loadWorker, decide } from '../benchmarks/load-extension.js';

async function probe({ status = 200, offline = false, models = ['model'] } = {}) {
  const worker = loadWorker();
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    if (offline) throw new TypeError('Failed to fetch');
    if (status !== 200) return new Response('err', { status });
    return new Response(JSON.stringify({ models: models.map(name => ({ name })) }));
  };
  try {
    return { result: await worker.checkHealth('http://ollama.test', 'model'), calls };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

it('checks installed models via GET /api/tags without loading a runner', async () => {
  const { result, calls } = await probe();
  expect(result).toEqual({ available: true, models: ['model'], classify: true });
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toEndWith('/api/tags');
});

it('keeps an unreachable Ollama server offline', async () => {
  const { result, calls } = await probe({ offline: true });
  expect(result.available).toBe(false);
  expect(result.classify).toBe(false);
  expect(calls).toHaveLength(1);
});

it('a missing local model is not reported as ready', async () => {
  const { result, calls } = await probe({ models: ['another-model'] });
  expect(result.available).toBe(true);
  expect(result.classify).toBe(false);
  expect(calls).toHaveLength(1);
});

it('rejects HTTP errors from Ollama /api/chat rather than trusting error bodies', async () => {
  const worker = loadWorker();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ message: { content: '{"prediction":"noise","confidence":1}' } }), { status: 403 });
  try {
    await expect(worker.classifyX('A useful technical post', 'text', 'maker', 'model', 'http://ollama.test')).rejects.toThrow('HTTP 403');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it('parses garbage model output fail-open (shown)', () => {
  const worker = loadWorker();
  const r = worker.parseXClassification('not json at all');
  expect(decide(null, r, 0.7).decision).toBe('shown');
});
