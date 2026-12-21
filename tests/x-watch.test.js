// Watch topics (X) — no Ollama. Pins the matcher rules with a sample topic
// (the real list lives in extension/content/x/watch-topics.js, empty in the
// repo) and the pipeline invariant: a watch tweet is shown and labeled even
// when the reply filter, prefilter, media-only rule or a stale cached noise
// verdict would hide it; off-home it is flagged and logged once.
// (tests/watch.test.js is the YouTube watch-time ledger, a different module.)
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'bun:test';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { bootXMain } from './helpers/x-main.js';
import { collect, toMarkdown } from '../scripts/watch.js';

const watchSrc = readFileSync(join(import.meta.dir, '../extension/content/x/watch.js'), 'utf8');

// Sample topic shaped like a real one: a coin whose name is unambiguous, whose
// cashtag is shared with a namesake, and whose bare symbol is a common word.
const SAMPLE_TOPICS = `var XraiWatchTopics = [{
  id: 'orbit',
  label: 'ORB',
  authors: ['OrbitraNetwork'],
  names: /\\borbitra/i,
  exclude: /\\borbitcoin\\b/i,
  tickers: /\\$orb\\b/i,
  bare: /\\borb\\b/i,
  context: /\\b(min(ing|ers?)|hash\\s?rate|tokens?|coins?|(block|on)?chains?|crypto)\\b/i
}];`;
const XraiWatch = new Function(SAMPLE_TOPICS + '\n' + watchSrc + '\nreturn XraiWatch;')();

const ORBIT = { id: 'orbit', label: 'ORB' };

describe('XraiWatch.match — sample topic', () => {
  it.each([
    'ORB is now live on https://example.com, powered by @base_chain.',
    'THE ONLY WAY TO GET ORB IS THE NEW TOKEN SWAP',
    'Rotated most of my bags into the new eco with $ORB.',
    'Imagine fading a chain whose CEO went full Chad $ORB @OrbitraNetwork',
    'Orbitra to 1000 within 24 hours',
    'Read the docs at orbitra.com before you bridge.',
    'Orbitra Network mainnet is live.',
    '$ORB (Orbitcoin, which had the ticker first) is something else. $Orbitra is one of several new coins.',
    'orb hashrate doubled overnight',
    'ORB is the crypto I keep coming back to',
    'ORB miners are finally profitable',
  ])('matches %p', (text) => {
    expect(XraiWatch.match(text, 'someone')).toEqual(ORBIT);
  });

  it.each(['OrbitraNetwork', 'orbitranetwork', '@OrbitraNetwork'])(
    'matches any tweet by the official account (%p)', (author) => {
      expect(XraiWatch.match('gm', author)).toEqual(ORBIT);
      expect(XraiWatch.match('', author)).toEqual(ORBIT);
    },
  );

  it.each([
    'The crystal ORB (glowing, magical, etc)',
    '$ORB Orbitcoin is merging proof of useful work with AI',
    'Orbital launch window opens this week',
    'NASA says the orbit of the probe changed',
    'ORB',
    'Orbs of light at the festival',
    'A new crypto roadmap for space',
  ])('does not match %p', (text) => {
    expect(XraiWatch.match(text, 'someone')).toBeNull();
  });

  it('fails closed on empty input', () => {
    expect(XraiWatch.match(undefined, undefined)).toBeNull();
    expect(XraiWatch.match('', '')).toBeNull();
    expect(XraiWatch.match(null, null)).toBeNull();
  });

  it('exposes the topics and returns fresh result objects', () => {
    expect(XraiWatch.topics.map((t) => t.id)).toEqual(['orbit']);
    const hit = XraiWatch.match('Orbitra', '');
    hit.label = 'mutated';
    expect(XraiWatch.match('Orbitra', '')).toEqual(ORBIT);
    expect(XraiWatch.topics[0].label).toBe('ORB');
  });

  it('matches nothing when no topics list is loaded', () => {
    const bare = new Function(watchSrc + '\nreturn XraiWatch;')();
    expect(bare.topics).toEqual([]);
    expect(bare.match('Orbitra to 1000', 'OrbitraNetwork')).toBeNull();
  });
});

describe('X pipeline — watch tweets are never hidden', () => {
  const WATCH_TEXT = 'ORB is now live on https://example.com, powered by @base_chain.';
  let order;
  let labels;
  let observed;

  function hiderStub() {
    return {
      show() {},
      blurPending() { order.push('pending'); },
      unblurPending() { order.push('revealed'); },
      hide(el, method, reason) { order.push('hidden:' + reason); },
      addKeepLabel(el, reason) { order.push('keep-label'); labels.push(reason); },
    };
  }

  function boot(options = {}) {
    return bootXMain(Object.assign({}, options, {
      stubs: Object.assign({
        RaiHider: hiderStub(),
      }, options.stubs),
    }));
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    order = [];
    labels = [];
    observed = [];
    globalThis.XraiWatch = XraiWatch;
    document.body.innerHTML = '';
    window.happyDOM.setURL('https://x.com/home');
  });

  afterEach(() => { delete globalThis.XraiWatch; });
  afterAll(() => { delete globalThis.XraiWatch; });

  function watchEvents(ctx) {
    return ctx.events.filter((e) => e.source === 'watch:orbit');
  }

  it('shows a watch reply that the posts-only reply filter would hide', () => {
    const ctx = boot({ config: { contentFilter: 'posts-only' } });
    const el = ctx.emit({ id: 'w1', text: WATCH_TEXT, isReply: true });
    expect(order.some((o) => o.startsWith('hidden'))).toBe(false);
    expect(labels).toEqual(['Watch: ORB']);
    expect(el.getAttribute('data-xrai-watch')).toBe('orbit');
    expect(watchEvents(ctx)).toEqual([expect.objectContaining({
      platform: 'x', decision: 'shown', prediction: 'signal', confidence: 1,
      source: 'watch:orbit', watch: 'orbit', tweetId: 'w1', author: 'maker',
      text: WATCH_TEXT, url: '/home',
    })]);

    // Control: a non-watch reply is still filtered.
    ctx.emit({ id: 'r2', text: 'nice post', isReply: true });
    expect(order).toContain('hidden:reply filtered');
  });

  it('shows a watch tweet that the prefilter would hide', async () => {
    const ctx = boot({
      stubs: { XraiPrefilter: { prefilter: () => ({ reason: 'crypto-shill', confidence: 0.95 }), prefilterReply: () => null } },
    });
    const el = ctx.emit({ id: 'w2', text: 'Imagine fading a chain whose CEO went full Chad $ORB @OrbitraNetwork' });
    await tick();
    expect(order.some((o) => o.startsWith('hidden'))).toBe(false);
    expect(labels).toEqual(['Watch: ORB']);
    expect(el.getAttribute('data-xrai-watch')).toBe('orbit');

    ctx.emit({ id: 'n2', text: 'Buy my memecoin now' });
    expect(order).toContain('hidden:prefilter: crypto-shill');
  });

  it('shows a media-only post from the official account', () => {
    const ctx = boot();
    ctx.emit({ id: 'w3', text: '', author: 'OrbitraNetwork', isMediaOnly: true, mediaType: 'image' });
    expect(order.some((o) => o.startsWith('hidden'))).toBe(false);
    expect(labels).toEqual(['Watch: ORB']);
  });

  it('ignores a stale cached noise verdict, skips the model and caches signal', async () => {
    let classifyCalls = 0;
    const cached = [];
    const ctx = boot({
      stubs: {
        RaiClassifier: {
          setPaused() {}, configure() {}, onActivity() {},
          checkCache: () => ({ prediction: 'noise', confidence: 0.99, source: 'model', reason: 'price hype' }),
          cacheResult(id, result) { cached.push([id, result]); },
          classify() { classifyCalls++; },
        },
      },
    });
    ctx.emit({ id: 'w4', text: 'Orbitra to 1000 within 24 hours' });
    await tick();
    expect(order.some((o) => o.startsWith('hidden'))).toBe(false);
    expect(labels).toEqual(['Watch: ORB']);
    expect(classifyCalls).toBe(0);
    expect(cached).toContainEqual(['w4', expect.objectContaining({ prediction: 'signal', source: 'watch:orbit' })]);

    // Revisit: still shown, still one decision record.
    ctx.emit({ id: 'w4', text: 'Orbitra to 1000 within 24 hours' });
    expect(order.some((o) => o.startsWith('hidden'))).toBe(false);
    expect(watchEvents(ctx)).toHaveLength(1);
  });

  it('flags and logs a searched $ORB tweet off-home once', () => {
    window.happyDOM.setURL('https://x.com/search?q=%24ORB');
    const ctx = boot();
    const a = ctx.emit({ id: 'w5', text: 'Rotated most of my bags into the new eco with $ORB.' });
    const b = ctx.emit({ id: 'w5', text: 'Rotated most of my bags into the new eco with $ORB.' });
    expect(a.getAttribute('data-xrai-watch')).toBe('orbit');
    expect(b.getAttribute('data-xrai-watch')).toBe('orbit');
    expect(labels).toEqual(['Watch: ORB', 'Watch: ORB']);
    expect(order.some((o) => o.startsWith('hidden'))).toBe(false);
    expect(watchEvents(ctx)).toEqual([expect.objectContaining({
      decision: 'shown', source: 'watch:orbit', watch: 'orbit', tweetId: 'w5', url: '/search',
    })]);
  });

  it('leaves non-watch off-home tweets untouched', () => {
    window.happyDOM.setURL('https://x.com/search?q=orbital');
    const ctx = boot();
    const el = ctx.emit({ id: 'n6', text: 'Orbital launch window opens this week' });
    expect(el.hasAttribute('data-xrai-watch')).toBe(false);
    expect(labels).toEqual([]);
    expect(ctx.events).toHaveLength(0);
  });

  it('clears the flag when a card is reused for a non-watch tweet', () => {
    const ctx = boot();
    const el = ctx.emit({ id: 'w7', text: 'Orbitra Network mainnet is live.' });
    expect(el.getAttribute('data-xrai-watch')).toBe('orbit');
    ctx.emit({ id: 'n7', text: 'A concrete AI release' }, el);
    expect(el.hasAttribute('data-xrai-watch')).toBe(false);
  });

  it('is inert when the watch module is not loaded', () => {
    delete globalThis.XraiWatch;
    const ctx = boot({ config: { contentFilter: 'posts-only' } });
    const el = ctx.emit({ id: 'w8', text: WATCH_TEXT, isReply: true });
    expect(order).toContain('hidden:reply filtered');
    expect(el.hasAttribute('data-xrai-watch')).toBe(false);
  });
});

describe('scripts/watch.js', () => {
  it('lists watch records, latest per tweet, with --since and --rematch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xrai-watch-'));
    const file = join(dir, 'events-x.jsonl');
    const day = (d) => new Date(`2026-10-${d}T12:00:00`).getTime();
    writeFileSync(file, [
      { platform: 'x', decision: 'shown', source: 'watch:orbit', watch: 'orbit', tweetId: '1', author: 'OrbitraNetwork', text: 'old copy', ts: day('06') },
      { platform: 'x', decision: 'shown', source: 'watch:orbit', watch: 'orbit', tweetId: '1', author: 'OrbitraNetwork', text: 'Launch | today', ts: day('07') },
      { platform: 'x', decision: 'shown', source: 'watch:orbit', tweetId: '2', author: 'a', text: 'Orbitra to 1000', ts: day('01') },
      { platform: 'x', decision: 'hidden', source: 'model', tweetId: '3', author: 'b', text: 'ORB is now live on the new token swap', ts: day('07') },
      { platform: 'x', decision: 'hidden', source: 'model', tweetId: '4', author: 'c', text: 'The crystal ORB (glowing, magical, etc)', ts: day('07') },
    ].map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n');
    try {
      const rows = await collect(file, 'orbit', { since: '2026-10-05' });
      expect(rows.map((r) => r.tweetId)).toEqual(['1']);
      expect(rows[0]).toMatchObject({ date: '2026-10-07', author: 'OrbitraNetwork', text: 'Launch | today' });
      expect(toMarkdown(rows)).toContain('| 2026-10-07 | @OrbitraNetwork | https://x.com/OrbitraNetwork/status/1 | Launch \\| today |');

      const rematched = await collect(file, 'orbit', { rematch: true, matcher: XraiWatch });
      expect(rematched.map((r) => r.tweetId).sort()).toEqual(['1', '2', '3']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
