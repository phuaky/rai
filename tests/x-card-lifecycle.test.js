import { it, expect, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { bootXMain } from './helpers/x-main.js';
const source = path => readFileSync(new URL('../extension/' + path, import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
beforeEach(() => { document.body.innerHTML = ''; window.happyDOM.setURL('https://x.com/home'); });
function setup(healthResponses) {
  const hider = new Function(source('content/core/hider.js') + ';return RaiHider;')();
  const detector = new Function('RaiHider', source('content/x/detector.js').replace('onTweet: onTweet,', 'scan: scanArticles, onTweet: onTweet,') + ';return XraiDetector;')(hider);
  const cache = new Map(), requests = [], stats = [];
  const ctx = bootXMain({ memoryAware: false, stubs: {
    XraiDetector: { ...detector, start() {} }, RaiHider: hider,
    ...(healthResponses ? { chrome: { runtime: {
      id: 'health-test', sendMessage(msg, cb) { cb(healthResponses.shift()); }
    } } } : {}),
    RaiClassifier: { configure() {}, onActivity() {}, setPaused() {}, checkCache: id => cache.get(id), cacheResult: (id,r) => cache.set(id,r), classify(id,payload,cb) { requests.push({ id, cb }); } },
  }});
  ctx.stubs.RaiMemory.incrementStats = kind => stats.push(kind);
  return { ...ctx, detector, requests, stats, resolve(index, prediction = 'signal') {
    const r = { prediction, confidence: .95, reason: 'test', source: 'model' };
    cache.set(requests[index].id, r); requests[index].cb(r);
  }};
}
function card(id) {
  const el = document.createElement('article'); el.dataset.testid = 'tweet';
  el.innerHTML = `<a href="/maker/status/${id}"><time>now</time></a><div data-testid="tweetText">Useful agent release ${id}</div>`;
  document.body.append(el); return el;
}
it('restores cached signal and noise on replacement cards without calls or repeated counts', async () => {
  for (const prediction of ['signal', 'noise']) {
    document.body.innerHTML = '';
    const ctx = setup(), first = card('123'); ctx.detector.scan(); await tick(); ctx.resolve(0,prediction);
    first.remove(); const replacement = card('123'); ctx.detector.scan(); await tick();
    expect(ctx.requests).toHaveLength(1); expect(ctx.stats).toHaveLength(1);
    expect(ctx.events.filter(e => e.decision)).toHaveLength(1);
    if (prediction === 'signal') expect(replacement.querySelector('.xrai-signal-label')).not.toBeNull();
    else expect(replacement.style.display).toBe('none');
  }
});
it('shares an in-flight request with a replacement and rejects the detached result', async () => {
  const ctx = setup(), old = card('123'); ctx.detector.scan(); await tick(); old.remove();
  const next = card('123'); ctx.detector.scan(); await tick(); ctx.resolve(0);
  expect(ctx.requests).toHaveLength(1); expect(old.querySelector('.xrai-signal-label')).toBeNull();
  expect(next.querySelector('.xrai-signal-label')).not.toBeNull(); expect(ctx.stats).toHaveLength(1);
});
it('ignores a late result when a node now belongs to another tweet, even before a scan', async () => {
  const ctx = setup(), el = card('123'); ctx.detector.scan(); await tick();
  el.querySelector('a').href = '/maker/status/456'; ctx.resolve(0,'noise');
  expect(el.style.display).not.toBe('none'); expect(ctx.stats).toHaveLength(0);
  ctx.detector.scan(); await tick(); ctx.resolve(1);
  expect(el.querySelector('.xrai-signal-label')).not.toBeNull();
});
it('clears old hiding on recycled nodes and leaves unchanged nodes alone', async () => {
  const ctx = setup(), el = card('123'); ctx.detector.scan(); await tick(); ctx.resolve(0,'noise');
  ctx.detector.scan(); await tick(); expect(ctx.requests).toHaveLength(1);
  el.querySelector('a').href = '/maker/status/456'; ctx.detector.scan(); await tick(); ctx.resolve(1);
  expect(el.style.display).toBe(''); expect(el.hasAttribute('data-xrai-hidden')).toBe(false);
});
it('reapplies filtering after visiting a status route and returning to Home', async () => {
  const ctx = setup(), el = card('123'); ctx.detector.scan(); await tick(); ctx.resolve(0,'noise');
  window.happyDOM.setURL('https://x.com/maker/status/123'); ctx.intervals.forEach(cb => cb()); await tick();
  expect(el.style.display).toBe('');
  window.happyDOM.setURL('https://x.com/home'); ctx.intervals.forEach(cb => cb()); await tick();
  expect(el.style.display).toBe('none'); expect(ctx.requests).toHaveLength(1);
});
it('restores a label after X replaces the contents of the same article', async () => {
  const ctx = setup(), el = card('123'); ctx.detector.scan(); await tick(); ctx.resolve(0);
  el.innerHTML = '<a href="/maker/status/123"><time>now</time></a><div data-testid="tweetText">Useful agent release</div>';
  ctx.detector.scan(); await tick();
  expect(el.querySelector('.xrai-signal-label')).not.toBeNull();
  expect(ctx.requests).toHaveLength(1); expect(ctx.stats).toHaveLength(1);
});
it('restores cached hiding even when Ollama is now offline', async () => {
  const ctx = setup(), el = card('123'); ctx.detector.scan(); await tick(); ctx.resolve(0,'noise');
  ctx.stubs.chrome.runtime.sendMessage = (_, cb) => cb({ available: false });
  ctx.intervals.forEach(cb => cb());
  el.remove(); const replacement = card('123'); ctx.detector.scan(); await tick();
  expect(replacement.style.display).toBe('none'); expect(ctx.requests).toHaveLength(1);
});
it('does not dispatch extracted old text when the card changes during Show more', async () => {
  const ctx = setup(), el = card('123');
  const more = document.createElement('button'); more.dataset.testid = 'tweet-text-show-more-link'; more.textContent = 'Show more'; el.append(more);
  ctx.detector.scan();
  el.querySelector('a').href = '/maker/status/456'; more.remove();
  el.querySelector('[data-testid="tweetText"]').textContent = 'New tweet';
  ctx.detector.scan(); await tick();
  expect(ctx.requests.map(r => r.id)).toEqual(['456']);
});
it('MutationObserver detects a replacement without a manual rescan', async () => {
  const ctx = setup(), el = card('123'); ctx.detector.start();
  try {
    await tick(); ctx.resolve(0); el.remove(); const replacement = card('123');
    await new Promise(resolve => setTimeout(resolve, 220));
    expect(replacement.querySelector('.xrai-signal-label')).not.toBeNull();
    expect(ctx.requests).toHaveLength(1);
  } finally { ctx.detector.stop(); }
});

it('reclassifies visible offline cards when the health check recovers', async () => {
  const ctx = setup([
    { available: true, classify: false, postError: 'signal timed out' },
    { available: true, classify: true },
    { available: true, classify: true },
  ]);
  const el = card('123'); ctx.detector.scan(); await tick();
  expect(ctx.requests).toHaveLength(0);
  ctx.intervals.at(-1)(); await tick();
  expect(ctx.requests).toHaveLength(1);
  ctx.resolve(0, 'noise');
  expect(el.style.display).toBe('none');
  ctx.intervals.at(-1)(); await tick();
  expect(ctx.requests).toHaveLength(1);
});
