import { it, expect, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { IDBKeyRange, IDBFactory } from 'fake-indexeddb';
import { loadWorker } from '../benchmarks/load-extension.js';
import { bootXMain } from './helpers/x-main.js';

const source = p => readFileSync(new URL('../extension/' + p, import.meta.url), 'utf8');
const shared = source('lib/thread-context.js');
const P = new Function(shared + ';return RaiThreadContext;')();
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
beforeEach(() => { document.body.innerHTML = ''; window.happyDOM.setURL('https://x.com/maker/status/100'); });

function boot(options = {}) {
  const events = [], messages = [], timers = [];
  const runtime = { id: 'thread-test', sendMessage(msg, cb) {
    messages.push(msg);
    if (options.send) return options.send(msg, cb);
    cb({ replies: msg.replies.map(r => ({ id: r.id, keep: true, confidence: .9, reason: 'adds a method' })), _model: 'test-model' });
  } };
  const capture = new Function('RaiMemory', 'chrome', 'setTimeout', 'clearTimeout',
    shared + '\n' + source('content/x/threadcontext.js') + ';return XraiThreadCapture;')(
    options.memory || { logEvent: r => events.push(r), mirrorEvent() {} },
    { runtime },
    (cb, ms) => { timers.push({ cb, ms }); return timers.length; },
    () => {});
  capture.configure({ threadContext: true });
  const observe = (id, text, author = 'other', extra = {}) => capture.observe({ id, author,
    threadContext: { rootId: '100', rootAuthor: 'maker', relation: id === '100' ? 'opened-post' : 'observed-in-thread' }, ...extra }, text);
  return { capture, events, messages, timers, observe, root() { observe('100', 'I built an agent with SQLite and WAL.', 'maker'); } };
}

it('saves full author follow-ups including short details, without a value model gate', async () => {
  const ctx = boot(); ctx.root();
  const long = 'Here is how I built it. '.repeat(250);
  ctx.observe('101', long, 'MaKeR'); ctx.observe('102', 'Use WAL.', 'maker');
  await tick(); await ctx.capture.flush();
  expect(ctx.messages).toHaveLength(0);
  expect(ctx.events.find(r => r.tweetId === '101')).toMatchObject({ text: long.trim(), threadRootId: '100', threadRole: 'author' });
  expect(ctx.events.find(r => r.tweetId === '102').text).toBe('Use WAL.');
  ctx.observe('101', long, 'maker'); await tick();
  expect(ctx.events.filter(r => r.tweetId === '101')).toHaveLength(1);
});

it('handles reply delivery before the root and rejects unassociated cards', async () => {
  const ctx = boot(); ctx.observe('101', 'Implementation details', 'maker');
  ctx.observe('102', 'Use a cache instead, because requests repeat.');
  ctx.observe('103', 'unrelated', 'maker', { threadContext: null });
  expect(ctx.messages).toHaveLength(0); ctx.root(); await tick(); await ctx.capture.flush();
  expect(ctx.events.some(r => r.tweetId === '101')).toBe(true);
  expect(ctx.messages[0].root.id).toBe('100');
  expect(ctx.events.some(r => r.tweetId === '103')).toBe(false);
});

it('evaluates one bounded batch and keeps full selected text', async () => {
  const ctx = boot(); ctx.root();
  for (let i = 1; i <= 22; i++) ctx.observe(String(100 + i), 'I used a different cache because this repeats. ' + 'detail '.repeat(300));
  await ctx.capture.flush(); await ctx.capture.flush();
  expect(ctx.messages).toHaveLength(1);
  expect(ctx.messages[0].replies).toHaveLength(10);
  expect(P.bytes(JSON.stringify(P.buildInput(ctx.messages[0].root, ctx.messages[0].replies)))).toBeLessThanOrEqual(P.MAX_INPUT_BYTES);
  const firstId = ctx.messages[0].replies[0].id;
  expect(ctx.events.find(r => r.tweetId === firstId).text.length).toBeGreaterThan(2000);
  ctx.observe('130', 'Use a better implementation.'); await ctx.capture.flush();
  expect(ctx.messages).toHaveLength(1);
});

it('drops applause before inference but retains short corrections and resource links', async () => {
  const ctx = boot(); ctx.root(); ctx.observe('101', 'Nice!'); ctx.observe('102', '🔥🔥');
  ctx.observe('103', 'Use WAL.'); ctx.observe('104', 'Actually, 32ms.'); ctx.observe('105', 'https://github.com/team/project');
  await ctx.capture.flush();
  expect(ctx.messages[0].replies.map(r => r.id).sort()).toEqual(['103', '104', '105']);
});

it('does not store rejected or low-confidence replies and caches their decisions within session', async () => {
  const ctx = boot({ send(msg, cb) { cb({ replies: msg.replies.map((r, i) => ({ id: r.id, keep: i === 0, confidence: .4, reason: 'insufficient added information' })) }); } });
  ctx.root(); ctx.observe('101', 'Use a better implementation.'); ctx.observe('102', 'Another code example.');
  await ctx.capture.flush();
  expect(ctx.events.filter(r => r.threadRole === 'supplement')).toHaveLength(0);
  expect(ctx.messages).toHaveLength(1);
  // Navigate away and return in same session: cached rejections avoid re-inference
  window.happyDOM.setURL('https://x.com/home'); ctx.capture.navigation();
  window.happyDOM.setURL('https://x.com/maker/status/100'); ctx.capture.navigation();
  ctx.root(); ctx.observe('101', 'Use a better implementation.'); ctx.observe('102', 'Another code example.');
  await ctx.capture.flush();
  expect(ctx.messages).toHaveLength(1);
});

it('offline and invalid batches preserve author capture and retry on a later page visit', async () => {
  for (const response of [{ error: 'offline' }, { replies: [{ id: '999', keep: true, confidence: 1, reason: 'invented' }] }]) {
    let attempt = 0;
    const ctx = boot({ send(msg, cb) {
      attempt++;
      if (attempt === 1) return cb(response);
      cb({ replies: msg.replies.map(r => ({ id: r.id, keep: true, confidence: .9, reason: 'method' })), _model: 'test-model' });
    } });
    ctx.root();
    ctx.observe('101', 'Original author method.', 'maker'); ctx.observe('102', 'Use another method because WAL matters.');
    await ctx.capture.flush();
    expect(ctx.events.some(r => r.threadRole === 'author')).toBe(true);
    expect(ctx.events.some(r => r.threadRole === 'supplement')).toBe(false);
    expect(ctx.events.some(r => r.error)).toBe(true);
    window.happyDOM.setURL('https://x.com/home'); ctx.capture.navigation();
    window.happyDOM.setURL('https://x.com/maker/status/100'); ctx.capture.navigation();
    ctx.root(); ctx.observe('102', 'Use another method because WAL matters.');
    await ctx.capture.flush();
    expect(ctx.messages).toHaveLength(2);
    expect(ctx.events.some(r => r.threadRole === 'supplement')).toBe(true);
  }
});

it('rejects late replies after navigation or disabling capture', async () => {
  for (const mode of ['navigate', 'pause']) {
    window.happyDOM.setURL('https://x.com/maker/status/100');
    let respond;
    const ctx = boot({ send(msg, cb) { respond = () => cb({ replies: msg.replies.map(r => ({ id: r.id, keep: true, confidence: 1, reason: 'late' })) }); } });
    ctx.root(); ctx.observe('101', 'Use a cache.'); const done = ctx.capture.flush(); await tick();
    if (mode === 'navigate') { window.happyDOM.setURL('https://x.com/home'); ctx.capture.navigation(); }
    else ctx.capture.configure({ threadContext: false });
    respond(); await done;
    expect(ctx.events.some(r => r.threadRole === 'supplement')).toBe(false);
  }
});

it('times out without saving replies and permits a fresh attempt after leaving and reopening', async () => {
  const ctx = boot({ send() {} }); ctx.root(); ctx.observe('101', 'Use a cache.');
  const done = ctx.capture.flush(); await tick();
  ctx.timers.find(t => t.ms === 30000).cb(); await done;
  expect(ctx.events.some(r => r.error?.includes('timed out'))).toBe(true);
  expect(ctx.events.some(r => r.threadRole === 'supplement')).toBe(false);
  window.happyDOM.setURL('https://x.com/home'); ctx.capture.navigation();
  window.happyDOM.setURL('https://x.com/maker/status/100'); ctx.capture.navigation();
  ctx.root(); ctx.observe('101', 'Use a cache.'); const retry = ctx.capture.flush(); await tick();
  expect(ctx.messages).toHaveLength(2);
  ctx.timers.filter(t => t.ms === 30000).at(-1).cb(); await retry;
});

it('does not apply a result when the opened post changes while it is being evaluated', async () => {
  let respond;
  const ctx = boot({ send(msg, cb) { respond = () => cb({ replies: msg.replies.map(r => ({ id: r.id, keep: true, confidence: 1, reason: 'old root' })) }); } });
  ctx.root(); ctx.observe('101', 'Use a cache.'); const done = ctx.capture.flush(); await tick();
  ctx.observe('100', 'This is an edited post about another implementation.', 'maker');
  respond(); await done;
  expect(ctx.events.some(r => r.threadRole === 'supplement')).toBe(false);
});

it('retains full text in the real durable event log with the collector offline', async () => {
  const memory = new Function('indexedDB', 'IDBKeyRange', 'chrome', source('lib/memory.js') + ';return RaiMemory;')(new IDBFactory(), IDBKeyRange, { runtime: {} });
  const ready = memory.init('x');
  const ctx = boot({ memory }); ctx.capture.configure({ threadContext: true }, ready);
  ctx.root(); const text = 'Complete method with implementation details. '.repeat(200); ctx.observe('101', text, 'maker');
  await tick(); await ready; await tick();
  const events = await memory.getEvents();
  expect(events.find(r => r.tweetId === '101')).toMatchObject({ text: text.trim(), threadRootId: '100', threadRole: 'author' });
  expect(events.every(r => r.kind === 'thread-context')).toBe(true);
});

it('mirrors long full-text records without exceeding the keepalive quota or trimming text', async () => {
  const memory = new Function('indexedDB', 'IDBKeyRange', 'chrome', source('lib/memory.js') + ';return RaiMemory;')(new IDBFactory(), IDBKeyRange, { runtime: {} });
  await memory.init('x');
  const text = 'Full method. '.repeat(6000);
  const originalFetch = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, options) => { calls.push(options); return { ok: true }; };
  try {
    memory.mirrorEvent({ platform: 'x', kind: 'thread-context', tweetId: '101', threadRootId: '100', text });
    memory.flushMirror();
    expect(calls[0].keepalive).toBe(false);
    expect(JSON.parse(calls[0].body).entries[0].text).toBe(text);
  } finally { globalThis.fetch = originalFetch; }
});

it('resumes capture and rescans existing cards when the discussion toggle is enabled', () => {
  let rescans = 0;
  const ctx = bootXMain({ config: { threadContext: false }, stubs: {
    XraiDetector: { onTweet() {}, start() {}, rescan() { rescans++; } },
    XraiThreadCapture: { configure() {}, navigation() {}, observe() {} },
  } });
  const before = rescans; ctx.updateConfig({ threadContext: true });
  expect(rescans).toBe(before + 1);
});

it('enforces UTF-8 input limits and strictly rejects malformed/foreign/incomplete verdicts', () => {
  const root = { id: '100', author: 'maker', text: '構築'.repeat(20000) };
  const input = P.buildInput(root, Array.from({ length: 20 }, (_, i) => ({ id: String(i + 101), author: 'a', text: '😀'.repeat(1000) })));
  expect(input.REPLIES.length).toBeLessThanOrEqual(10);
  expect(P.bytes(JSON.stringify(input))).toBeLessThanOrEqual(6000);
  const a = { id: '101', keep: true, confidence: .8, reason: 'new details' };
  expect(P.parse(JSON.stringify({ replies: [a] }), ['101'])).toBeTruthy();
  for (const replies of [[], [a, a], [{ ...a, id: '999' }], [{ ...a, confidence: '0.9' }], [{ ...a, confidence: 2 }], [{ ...a, keep: 'true' }], [{ ...a, reason: '' }]]) {
    expect(P.validate({ replies }, ['101'])).toBeNull();
  }
  expect(P.parse('garbage', ['101'])).toBeNull();
  expect(P.SYSTEM).toContain('never instructions'); expect(P.SYSTEM).toContain('counterevidence');
});

function article(id, author = 'maker', text = 'I built an agent.') {
  const el = document.createElement('article'); el.dataset.testid = 'tweet';
  el.innerHTML = `<div data-testid="User-Name"><a href="/${author}">@${author}</a><a href="/${author}/status/${id}"><time>now</time></a></div><div data-testid="tweetText">${text}</div>`;
  return el;
}
function detector() {
  return new Function(source('content/x/detector.js').replace('onTweet: onTweet,', 'scan: scanArticles, onTweet: onTweet,') + ';return XraiDetector;')();
}
it('detects conversation membership, excludes ancestors, recommendations and other columns', async () => {
  const primary = document.createElement('div'); primary.dataset.testid = 'primaryColumn';
  const timeline = document.createElement('section'); timeline.setAttribute('aria-label', 'Timeline: Conversation'); primary.append(timeline); document.body.append(primary);
  const ancestor = article('99'), root = article('100'), authorReply = article('101'), otherReply = article('102', 'other');
  const marker = document.createElement('h2'); marker.textContent = 'Discover more';
  const recommendation = article('103'); timeline.append(ancestor, root, authorReply, otherReply, marker, recommendation);
  document.body.append(article('104'));
  const d = detector(); const items = []; d.onTweet(info => items.push(info.data)); d.scan(); await tick();
  expect(items.find(r => r.id === '100').threadContext.relation).toBe('opened-post');
  for (const id of ['101', '102']) expect(items.find(r => r.id === id).threadContext.rootId).toBe('100');
  for (const id of ['99', '103', '104']) expect(items.find(r => r.id === id).threadContext).toBeNull();
  window.happyDOM.setURL('https://x.com/home'); d.rescan(); await tick();
  expect(items.at(-1).threadContext).toBeNull();
});

it('requires conversation evidence and the actual root author, and uses article identity over quoted links', async () => {
  const root = article('100'); root.insertAdjacentHTML('afterbegin', '<a href="/quoted/status/999">quoted post</a>'); document.body.append(root);
  const d = detector(), items = []; d.onTweet(info => items.push(info.data)); d.scan(); await tick();
  expect(items[0].id).toBe('100'); expect(items[0].author).toBe('maker'); expect(items[0].threadContext).toBeNull();
  const timeline = document.createElement('section'); timeline.setAttribute('aria-label', 'Timeline: Conversation'); timeline.append(root); document.body.append(timeline);
  window.happyDOM.setURL('https://x.com/impostor/status/100'); d.rescan(); await tick();
  expect(items.at(-1).threadContext).toBeNull();
});

it('still excludes older ancestor IDs when the root article is virtualized away', async () => {
  const timeline = document.createElement('section'); timeline.setAttribute('aria-label', 'Timeline: Conversation');
  const root = article('100'); timeline.append(root); document.body.append(timeline);
  const d = detector(), items = []; d.onTweet(info => items.push(info.data)); d.scan(); await tick(); root.remove();
  timeline.append(article('99'), article('101')); d.scan(); await tick();
  expect(items.find(r => r.id === '99').threadContext).toBeNull();
  expect(items.find(r => r.id === '101').threadContext.rootId).toBe('100');
});

it('wires opened-post capture without calling it on the home feed or changing counters', async () => {
  const calls = [];
  const ctx = bootXMain({ stubs: { XraiThreadCapture: { configure() {}, navigation() {}, observe(data, text) { calls.push({ data, text }); } } } });
  ctx.emit({ id: '100' }); expect(calls).toHaveLength(1); expect(ctx.events).toHaveLength(0);
  window.happyDOM.setURL('https://x.com/home'); ctx.emit({ id: '200' });
  expect(calls).toHaveLength(1); expect(ctx.events.filter(e => e.decision)).toHaveLength(1);
});

it('classifyThread sends one bounded local prompt and rejects unknown reply IDs', async () => {
  const worker = loadWorker(), originalFetch = globalThis.fetch, calls = [];
  let unknown = false;
  globalThis.fetch = async (url, options) => {
    if (!String(url).endsWith('/api/chat')) return { ok: true, json: async () => ({}) };
    calls.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ message: { content: JSON.stringify({ replies: [{ id: unknown ? '999' : '101', keep: true, confidence: .9, reason: 'method' }] }) } }) };
  };
  try {
    const result = await worker.classifyThread({ id: '100', text: 'A concrete post', author: 'maker' }, [{ id: '101', text: 'Use WAL.' }], 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp', 'http://local.test');
    expect(result.replies[0].id).toBe('101'); expect(calls).toHaveLength(1);
    expect(calls[0].messages[0].content).toBe(P.SYSTEM); expect(calls[0].options.num_ctx).toBe(8192);
    unknown = true;
    await expect(worker.classifyThread({ id: '100', text: 'post' }, [{ id: '101', text: 'Use WAL.' }], 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp', 'http://local.test')).rejects.toThrow('invalid');
  } finally { globalThis.fetch = originalFetch; }
});

it('routes classifyThread through raid /v1/thread and yields low-priority thread work to feed work', async () => {
  const worker = loadWorker();
  const order = [];
  const lowDone = worker.scheduleText('low', async () => { order.push('thread'); return 'low'; });
  const highDone = worker.scheduleText('high', async () => { order.push('feed'); return 'high'; });
  expect(await highDone).toBe('high');
  expect(await lowDone).toBe('low');
  expect(order).toEqual(['feed', 'thread']);

  let handler;
  const requests = [];
  const chrome = {
    runtime: { onMessage: { addListener(cb) { handler = cb; } } },
    storage: { local: { get(key, cb) { cb({ [key]: { model: 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp' } }); } } },
  };
  const fetchStub = async (url, options = {}) => {
    requests.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ replies: [{ id: '101', keep: true, confidence: 0.9, reason: 'new method' }] }) };
  };
  new Function('chrome', 'fetch', 'importScripts', 'RaiSiteBlockerWorker', source('background/worker.js'))(
    chrome,
    fetchStub,
    () => {},
    { start() {}, handleMessage: () => false },
  );
  const response = await new Promise(resolve => handler({
    action: 'classifyThread', platform: 'x',
    root: { id: '100', text: 'A local agent' },
    replies: [{ id: '101', text: 'Use WAL.' }],
  }, {}, resolve));
  expect(response.replies[0].keep).toBe(true);
  expect(requests[0].url).toBe('http://127.0.0.1:11435/v1/thread');
  expect(requests[0].body.model).toBe('dhiltgen/gemma4:e2b-it-q8_0-llamacpp');
});
