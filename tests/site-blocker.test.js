import { describe, it, expect } from 'bun:test';
import { harness, clone } from './helpers/site-blocker.js';

describe('site blocker domains and scope', () => {
  const { lib } = harness();
  it('normalizes pasted URLs, case, www, root dots, unicode and ports', () => {
    for (const [input, output] of [
      [' HTTPS://WWW.Reddit.com/r/test?q=x ', 'reddit.com'],
      ['www.youtube.com.', 'youtube.com'], ['news.example.com/path', 'news.example.com'],
      ['bücher.de', 'xn--bcher-kva.de'], ['http://localhost:8080', 'localhost'],
      ['http://127.0.0.1:8000/a', '127.0.0.1'],
    ]) expect(lib.normalizeDomain(input)).toBe(output);
  });
  it('rejects invalid, unsafe, internal and wildcard inputs', () => {
    for (const value of ['', 'hello world', '*.com', '*', 'chrome://settings', 'file:///tmp/a',
      'javascript:alert(1)', 'https://user:password@example.com', 'https://-bad.com',
      'https://example..com', 'com', '<script>alert(1)</script>', 'foo.com\\evil', null]) {
      expect(() => lib.normalizeDomain(value)).toThrow();
    }
  });
  it('compiles only top-level domain blocks and no empty catch-all', () => {
    expect(clone(lib.rules({ domains: ['www.Reddit.com', 'reddit.com', 'news.example.com'] })))
      .toEqual([{ id: 800001, priority: 1, action: { type: 'block' },
        condition: { requestDomains: ['news.example.com', 'reddit.com'], resourceTypes: ['main_frame'] } }]);
    expect(lib.rules({ domains: [] })).toEqual([]);
    expect(lib.rules({ domains: ['reddit.com'], enabled: false })).toEqual([]);
    expect(() => lib.state({ domains: ['valid.com', 'bad domain'] })).toThrow();
    expect(() => lib.state({ domains: 'reddit.com' })).toThrow();
    expect(() => lib.state({ domains: Array.from({ length: 501 }, (_, i) => `site${i}.com`) })).toThrow();
  });
  it('recognizes subdomains without substring or suffix collisions', () => {
    expect(lib.matchingDomain('WWW.Reddit.com.', ['reddit.com'])).toBe('reddit.com');
    for (const host of ['notreddit.com', 'reddit.com.evil.test', 'reddit.company']) {
      expect(lib.matchingDomain(host, ['reddit.com'])).toBeNull();
    }
    expect(lib.matchingDomain('example.com', ['news.example.com'])).toBeNull();
  });
});

describe('site blocker worker', () => {
  it('replaces a cached blocked document and preserves its link in the fragment', async () => {
    const h = harness({ rai_site_blocker: { enabled: true, domains: ['youtube.com'] } });
    const details = { tabId: 1, frameId: 0, documentId: 'a', documentLifecycle: 'active',
      url: 'https://www.youtube.com/watch?v=private-value' };
    h.frames.set(1, details);
    expect(await h.worker.guardNavigation(details)).toBe(true);
    expect(h.navigations).toEqual([{ tabId: 1,
      url: 'chrome-extension://test-extension/popup/blocked.html?site=www.youtube.com#url=' + encodeURIComponent(details.url) }]);
  });
  it('replaces network block errors, but leaves cancelled or stale navigation untouched', async () => {
    const h = harness({ rai_site_blocker: { enabled: true, domains: ['youtube.com'] } });
    const details = { tabId: 1, frameId: 0, documentId: 'failed-doc', documentLifecycle: 'active',
      url: 'https://www.youtube.com/shorts/vgk3V-jbyjI' };
    h.frames.set(1, { ...details, errorOccurred: true });
    for (const error of ['net::ERR_BLOCKED_BY_CLIENT', 'net::ERR_FAILED']) {
      expect(await h.worker.guardNavigation({ ...details, error })).toBe(true);
    }
    expect(await h.worker.guardNavigation({ ...details, error: 'net::ERR_ABORTED' })).toBe(false);
    h.frames.set(1, { ...details, documentId: 'different-doc', errorOccurred: true });
    expect(await h.worker.guardNavigation({ ...details, error: 'net::ERR_FAILED' })).toBe(false);
    expect(h.navigations.length).toBe(2);
  });
  it('ignores unrelated sites, frames, paused state, and stale or inactive documents', async () => {
    const h = harness({ rai_site_blocker: { enabled: true, domains: ['youtube.com'] } });
    const details = { tabId: 1, frameId: 0, documentId: 'a', url: 'https://youtube.com/' };
    h.frames.set(1, { ...details, url: 'https://example.com/' });
    expect(await h.worker.guardNavigation(details)).toBe(false);
    h.frames.set(1, { ...details, documentId: 'new-document' });
    expect(await h.worker.guardNavigation(details)).toBe(false);
    h.frames.set(1, details);
    for (const patch of [{ frameId: 2 }, { tabId: -1 }, { documentLifecycle: 'prerender' },
      { url: 'https://notyoutube.com/' }, { url: 'chrome-extension://test-extension/popup/blocked.html' }]) {
      expect(await h.worker.guardNavigation({ ...details, ...patch })).toBe(false);
    }
    h.frames.set(1, { ...details, errorOccurred: true });
    expect(await h.worker.guardNavigation(details)).toBe(false);
    h.frames.set(1, details);
    await h.worker.request({ action: 'siteBlocker:setEnabled', enabled: false });
    expect(await h.worker.guardNavigation(details)).toBe(false);
    expect(h.navigations).toEqual([]);
  });
  it('registers guards for cached loads, SPA/history, fragments, and pre-rendered tab swaps', async () => {
    const h = harness({ rai_site_blocker: { enabled: true, domains: ['youtube.com'] } });
    h.worker.start();
    expect(h.events.error.length).toBe(1);
    const details = { tabId: 1, frameId: 0, documentId: 'a', url: 'https://youtube.com/' };
    h.frames.set(1, details);
    for (const event of ['committed', 'history', 'fragment', 'replaced']) {
      expect(h.events[event].length).toBe(1);
      h.events[event][0](details);
      await new Promise((done) => setTimeout(done, 0));
    }
    expect(h.navigations.length).toBe(4);
  });
  it('serializes concurrent edits, deduplicates, pauses and removes without touching feed settings', async () => {
    const h = harness({ xrai_config: { enabled: false } });
    await Promise.all([
      h.worker.request({ action: 'siteBlocker:add', domain: 'a.example.com' }),
      h.worker.request({ action: 'siteBlocker:add', domain: 'b.example.com' }),
      h.worker.request({ action: 'siteBlocker:add', domain: 'a.example.com' }),
    ]);
    expect(h.data.rai_site_blocker.domains).toEqual(['a.example.com', 'b.example.com']);
    expect(h.rules.get(800001).condition.requestDomains).toEqual(['a.example.com', 'b.example.com']);
    await h.worker.request({ action: 'siteBlocker:setEnabled', enabled: false });
    expect(h.rules.has(800001)).toBe(false);
    expect(h.data.rai_site_blocker.domains.length).toBe(2);
    await h.worker.request({ action: 'siteBlocker:setEnabled', enabled: true });
    expect(h.rules.has(800001)).toBe(true);
    await h.worker.request({ action: 'siteBlocker:remove', domain: 'a.example.com' });
    expect(h.data.rai_site_blocker.domains).toEqual(['b.example.com']);
    await h.worker.request({ action: 'siteBlocker:remove', domain: 'b.example.com' });
    expect(h.rules.has(800001)).toBe(false);
    expect(h.rules.has(44)).toBe(true);
    expect(h.data.xrai_config).toEqual({ enabled: false });
  });
  it('keeps previous rules/settings on a Chrome failure and lets the next operation recover', async () => {
    const h = harness({ rai_site_blocker: { enabled: true, domains: ['example.com'] } });
    await h.worker.sync();
    h.failures.rules = 1;
    await expect(h.worker.request({ action: 'siteBlocker:add', domain: 'reddit.com' })).rejects.toThrow('Chrome rejected');
    expect(h.data.rai_site_blocker.domains).toEqual(['example.com']);
    expect(h.rules.get(800001).condition.requestDomains).toEqual(['example.com']);
    await h.worker.request({ action: 'siteBlocker:add', domain: 'reddit.com' });
    expect(h.data.rai_site_blocker.domains).toEqual(['example.com', 'reddit.com']);
  });
  it('rolls back rules on a storage failure', async () => {
    const h = harness({ rai_site_blocker: { enabled: true, domains: ['example.com'] } });
    await h.worker.sync();
    h.failures.storage = 1;
    await expect(h.worker.request({ action: 'siteBlocker:setEnabled', enabled: false })).rejects.toThrow('previous settings');
    expect(h.data.rai_site_blocker.enabled).toBe(true);
    expect(h.rules.get(800001).condition.requestDomains).toEqual(['example.com']);
  });
  it('restores saved rules on startup and storage changes', async () => {
    const h = harness({ rai_site_blocker: { enabled: true, domains: ['example.com'] } });
    h.worker.start();
    await h.worker.request({ action: 'siteBlocker:get' });
    expect(h.rules.has(800001)).toBe(true);
    h.data.rai_site_blocker.enabled = false;
    h.events.changed[0]({ rai_site_blocker: {} }, 'local');
    await h.worker.request({ action: 'siteBlocker:get' });
    expect(h.rules.has(800001)).toBe(false);
    h.data.rai_site_blocker.enabled = true;
    h.events.startup[0]();
    await h.worker.request({ action: 'siteBlocker:get' });
    expect(h.rules.has(800001)).toBe(true);
    expect(h.events.installed.length).toBe(1);
  });
  it('rejects content-script senders and invalid operations', async () => {
    const h = harness();
    let response;
    const msg = { action: 'siteBlocker:add', domain: 'example.com' };
    expect(h.worker.handleMessage(msg, { id: h.chrome.runtime.id, url: 'https://x.com/home' }, (r) => response = r)).toBe(false);
    expect(response.error).toContain('toolbar popup');
    expect(h.data.rai_site_blocker).toBeUndefined();
    const result = await new Promise((resolve) => {
      expect(h.worker.handleMessage(msg, { id: h.chrome.runtime.id, url: h.chrome.runtime.getURL('popup/blocker.html') }, resolve)).toBe(true);
    });
    expect(result.state.domains).toEqual(['example.com']);
    await expect(h.worker.request({ action: 'siteBlocker:setEnabled', enabled: 'false' })).rejects.toThrow();
    await expect(h.worker.request({ action: 'siteBlocker:unknown' })).rejects.toThrow();
  });
});

describe('site blocker curfew schedule', () => {
  const { lib } = harness();
  const at = (h, m) => new Date(2026, 11, 3, h, m, 0, 0);

  it('defaults schedule to disabled 23:00->07:00 for x.com and youtube.com without affecting permanent rules', () => {
    const s = lib.state({});
    expect(clone(s.schedule)).toEqual({
      enabled: false,
      start: '23:00',
      end: '07:00',
      domains: ['x.com', 'youtube.com'],
    });
    expect(lib.rules({}, at(23, 30))).toEqual([]);
  });

  it('evaluates overnight 23:00->07:00 and same-day 09:00->17:00 windows accurately in local time', () => {
    const overnight = { enabled: true, start: '23:00', end: '07:00', domains: ['x.com', 'youtube.com'] };
    expect(lib.isScheduleActive(overnight, at(22, 59))).toBe(false);
    expect(lib.isScheduleActive(overnight, at(23, 0))).toBe(true);
    expect(lib.isScheduleActive(overnight, at(23, 45))).toBe(true);
    expect(lib.isScheduleActive(overnight, at(0, 0))).toBe(true);
    expect(lib.isScheduleActive(overnight, at(3, 15))).toBe(true);
    expect(lib.isScheduleActive(overnight, at(6, 59))).toBe(true);
    expect(lib.isScheduleActive(overnight, at(7, 0))).toBe(false);
    expect(lib.isScheduleActive(overnight, at(13, 30))).toBe(false);
    expect(lib.isScheduleActive({ ...overnight, enabled: false }, at(23, 30))).toBe(false);

    const daytime = { enabled: true, start: '09:00', end: '17:00', domains: ['x.com'] };
    expect(lib.isScheduleActive(daytime, at(8, 59))).toBe(false);
    expect(lib.isScheduleActive(daytime, at(9, 0))).toBe(true);
    expect(lib.isScheduleActive(daytime, at(16, 59))).toBe(true);
    expect(lib.isScheduleActive(daytime, at(17, 0))).toBe(false);
  });

  it('includes scheduled domains in rules and matchingDomain only during active curfew when blocking is enabled', () => {
    const cfg = {
      enabled: true,
      domains: ['reddit.com'],
      schedule: { enabled: true, start: '23:00', end: '07:00', domains: ['WWW.X.com', 'youtube.com'] },
    };
    expect(clone(lib.rules(cfg, at(12, 0)))).toEqual([{
      id: 800001,
      priority: 1,
      action: { type: 'block' },
      condition: { requestDomains: ['reddit.com'], resourceTypes: ['main_frame'] },
    }]);
    expect(clone(lib.rules(cfg, at(23, 30)))).toEqual([{
      id: 800001,
      priority: 1,
      action: { type: 'block' },
      condition: { requestDomains: ['reddit.com', 'x.com', 'youtube.com'], resourceTypes: ['main_frame'] },
    }]);
    expect(lib.rules({ ...cfg, enabled: false }, at(23, 30))).toEqual([]);

    expect(lib.matchingDomain('x.com', cfg, at(12, 0))).toBeNull();
    expect(lib.matchingDomain('x.com', cfg, at(0, 30))).toBe('x.com');
    expect(lib.matchingDomain('m.youtube.com', cfg, at(6, 59))).toBe('youtube.com');
    expect(lib.matchingDomain('old.reddit.com', cfg, at(12, 0))).toBe('reddit.com');

    expect(() => lib.state({ schedule: { start: '25:00' } })).toThrow();
    expect(() => lib.state({ schedule: { end: '7am' } })).toThrow();
    expect(() => lib.state({ schedule: { domains: ['bad domain'] } })).toThrow();
  });

  it('updates worker DNR rules and navigation guard across curfew transitions and registers 1-minute sync', async () => {
    const h = harness();
    const intervals = [];
    h.context.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };
    h.context.clearInterval = () => {};

    let currentNow = at(22, 30);
    h.worker.setClock(() => currentNow);
    h.worker.start();
    expect(intervals.some((t) => t.ms === 60000)).toBe(true);

    await h.worker.request({
      action: 'siteBlocker:setSchedule',
      schedule: { enabled: true, start: '23:00', end: '07:00', domains: ['x.com', 'youtube.com'] },
    });
    // 22:30 -> outside curfew, no permanent domains -> no active DNR rule
    expect(h.rules.has(800001)).toBe(false);

    const xVisit = { tabId: 3, frameId: 0, documentId: 'doc-1', documentLifecycle: 'active', url: 'https://x.com/home' };
    h.frames.set(3, xVisit);
    expect(await h.worker.guardNavigation(xVisit)).toBe(false);

    // Advance clock into overnight curfew (01:15) and fire periodic 1-minute tick
    currentNow = at(1, 15);
    intervals.find((t) => t.ms === 60000).fn();
    await h.worker.sync();
    expect(clone(h.rules.get(800001).condition.requestDomains)).toEqual(['x.com', 'youtube.com']);
    expect(await h.worker.guardNavigation(xVisit)).toBe(true);
    expect(h.navigations).toHaveLength(1);

    // Advance past 07:00 -> curfew ends, rules clear
    currentNow = at(7, 0);
    await h.worker.sync();
    expect(h.rules.has(800001)).toBe(false);
  });
});
