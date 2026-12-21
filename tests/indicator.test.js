// Smoke tests for the status pill + today-first panel (core/indicator.js).
// Loads the real source with stubbed chrome/RaiConfig/RaiMemory (same trick as
// benchmarks/load-extension.js) and drives it through happy-dom.
import { describe, it, expect, beforeEach } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const src = readFileSync(join(import.meta.dir, '../extension/content/core/indicator.js'), 'utf8');

const STATS = {
  total: 23447, kept: 12684, hidden: 10763,
  today: { date: '2026-07-17', total: 312, kept: 143, hidden: 169 }
};

function makeIndicator(opts = {}) {
  const saved = [];
  let cleared = false;
  let seeded = null;
  const config = Object.assign({
    mode: 'local', model: 'test-model', confidenceThreshold: 0.7,
    contentFilter: 'posts-only', imageBaitEnabled: true, hopNudge: true,
    memoryAware: true, memoryConfidenceThreshold: 0.75,
    hideMethod: 'remove', cloudApiKey: ''
  }, opts.config);

  const RaiConfig = {
    getConfig: () => Promise.resolve(Object.assign({}, config)),
    saveConfig: (platform, partial) => {
      saved.push(partial);
      Object.assign(config, partial);
      return Promise.resolve(Object.assign({}, config));
    }
  };
  const RaiMemory = {
    getStats: () => Promise.resolve(opts.stats || STATS),
    onStatsChanged: () => {},
    getDailyTime: () => Promise.resolve(3780), // 63 min -> "1h 3m"
    clearAll: () => { cleared = true; return Promise.resolve(); },
    getEvents: () => Promise.resolve(opts.events || [])
  };
  const chrome = { runtime: {} }; // no .id -> listModels paths skipped

  const RaiIndicator = new Function(
    'chrome', 'RaiConfig', 'RaiMemory',
    src + '\nreturn RaiIndicator;'
  )(chrome, RaiConfig, RaiMemory);

  return { RaiIndicator, saved, isCleared: () => cleared };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

async function initHealthy(opts) {
  const ctx = makeIndicator(opts);
  ctx.RaiIndicator.init('x', { name: 'xrai', keptWord: 'shown', hiddenWord: 'hidden', siteWord: 'X' });
  await tick();
  ctx.RaiIndicator.update(null, { connected: true, classify: true });
  return ctx;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('pill', () => {
  it("shows TODAY's hidden count, quiet while idle", async () => {
    await initHealthy();
    const pill = document.getElementById('xrai-pill');
    expect(pill.querySelector('.xrai-pill-count').textContent).toBe('169');
    expect(pill.querySelector('.xrai-pill-label').textContent).toBe('hidden today');
    expect(pill.querySelector('.xrai-dot').className).toContain('xrai-dot-green');
    expect(pill.classList.contains('xrai-pill-quiet')).toBe(true);
  });

  it('pulses while a classifier is busy, settles when the queue drains', async () => {
    const { RaiIndicator } = await initHealthy();
    const pill = document.getElementById('xrai-pill');

    RaiIndicator.setActivity('text', { current: { id: '1', text: 'hello', author: 'swyx' }, active: 1, queued: 2 });
    expect(pill.querySelector('.xrai-dot').className).toContain('xrai-dot-pulse');
    expect(pill.classList.contains('xrai-pill-quiet')).toBe(false);

    RaiIndicator.setActivity('text', { current: null, active: 0, queued: 0 });
    expect(pill.querySelector('.xrai-dot').className).not.toContain('xrai-dot-pulse');
    expect(pill.classList.contains('xrai-pill-quiet')).toBe(true);
  });

  it('shows offline state instead of counts when raid is down', async () => {
    const { RaiIndicator } = await initHealthy();
    RaiIndicator.update(null, { connected: false, classify: false });
    const pill = document.getElementById('xrai-pill');
    expect(pill.querySelector('.xrai-pill-count').textContent).toBe('');
    expect(pill.querySelector('.xrai-pill-label').textContent).toBe('raid offline');
    expect(pill.querySelector('.xrai-dot').className).toContain('xrai-dot-red');
  });

  it('increment bumps the today count immediately (bridge before worker write)', async () => {
    const { RaiIndicator } = await initHealthy();
    RaiIndicator.incrementHidden();
    expect(document.querySelector('.xrai-pill-count').textContent).toBe('170');
  });
});

describe('panel — today view', () => {
  it('hero = processed today, rows, time, all-time footer', async () => {
    await initHealthy();
    document.getElementById('xrai-pill').click();
    await tick();

    const panel = document.getElementById('xrai-settings');
    expect(panel.querySelector('#xrai-p-hero').textContent).toBe((312).toLocaleString());
    expect(panel.querySelector('#xrai-p-kept').textContent).toBe((143).toLocaleString());
    expect(panel.querySelector('#xrai-p-hid').textContent).toBe((169).toLocaleString());
    expect(panel.querySelector('#xrai-p-time').textContent).toBe('1h 3m');
    expect(panel.querySelector('#xrai-p-life').textContent).toBe((23447).toLocaleString() + ' all-time');
    expect(panel.querySelector('#xrai-p-stat').textContent).toBe('idle');
  });

  it('live "checking" line appears only while busy and names the tweet', async () => {
    const { RaiIndicator } = await initHealthy();
    document.getElementById('xrai-pill').click();
    await tick();

    const panel = document.getElementById('xrai-settings');
    expect(panel.querySelector('#xrai-p-live').style.display).toBe('none');

    RaiIndicator.setActivity('text', {
      current: { id: '9', text: 'claude code subagents are the biggest unlock', author: 'swyx' },
      active: 1, queued: 2
    });
    expect(panel.querySelector('#xrai-p-live').style.display).toBe('block');
    expect(panel.querySelector('#xrai-p-cur').textContent).toContain('@swyx');
    expect(panel.querySelector('#xrai-p-q').textContent).toBe('2');
    expect(panel.querySelector('#xrai-p-stat').textContent).toBe('filtering');
  });
});

describe('panel — settings view', () => {
  async function openSettings(ctx) {
    document.getElementById('xrai-pill').click();
    await tick();
    document.getElementById('xrai-p-goset').click();
    await tick();
    return document.getElementById('xrai-settings');
  }

  it('every control auto-saves on change (no Save button)', async () => {
    const ctx = await initHealthy();
    const panel = await openSettings(ctx);
    expect(panel.querySelector('#xrai-s-save')).toBe(null);

    const hide = panel.querySelector('#xrai-s-hide');
    hide.value = 'blur';
    hide.dispatchEvent(new Event('change'));
    await tick();
    expect(ctx.saved).toContainEqual({ hideMethod: 'blur' });

    const threadContext = panel.querySelector('#xrai-s-thread-context');
    expect(threadContext.checked).toBe(true);
    threadContext.checked = false;
    threadContext.dispatchEvent(new Event('change'));
    await tick();
    expect(ctx.saved).toContainEqual({ threadContext: false });
  });

  it('clear stats requires a second confirming click', async () => {
    const ctx = await initHealthy();
    const panel = await openSettings(ctx);
    const clear = panel.querySelector('#xrai-s-clear');

    clear.click();
    expect(ctx.isCleared()).toBe(false);
    expect(clear.textContent).toBe('sure? click again');

    clear.click();
    await tick();
    expect(ctx.isCleared()).toBe(true);
  });

  it('back returns to the today view (and does not close the panel)', async () => {
    const ctx = await initHealthy();
    const panel = await openSettings(ctx);
    // Let the outside-click document handler attach (100ms after open) —
    // "back" re-renders the panel synchronously, detaching the clicked link
    // mid-bubble; a detached target must not read as an outside click.
    await new Promise((r) => setTimeout(r, 120));
    panel.querySelector('#xrai-s-back').click();
    await tick();
    expect(document.getElementById('xrai-settings')).not.toBe(null);
    expect(panel.querySelector('#xrai-p-hero')).not.toBe(null);
  });
});

describe('filter switch', () => {
  it('pauses and resumes from the main panel, showing paused even when offline', async () => {
    const { saved, RaiIndicator } = await initHealthy();
    document.getElementById('xrai-pill').click();
    const button = document.getElementById('xrai-p-toggle');
    expect(button.textContent).toBe('Pause on X');
    button.click();
    await tick();
    expect(saved.at(-1)).toEqual({ filterEnabled: false });
    expect(button.textContent).toBe('Resume on X');
    RaiIndicator.update(null, { connected: false });
    expect(document.querySelector('.xrai-pill-label').textContent).toBe('rai paused');
    expect(document.getElementById('xrai-p-stat').textContent).toBe('paused');
    button.click();
    await tick();
    expect(saved.at(-1)).toEqual({ filterEnabled: true });
  });

  it('restores a saved paused state on YouTube', async () => {
    const { RaiIndicator } = makeIndicator({ config: { filterEnabled: false } });
    RaiIndicator.init('youtube', { siteWord: 'YouTube' });
    await tick();
    document.getElementById('xrai-pill').click();
    expect(document.getElementById('xrai-p-toggle').textContent).toBe('Resume on YouTube');
  });
});

describe('X feeder harvest mode', () => {
  // A feeder Mac runs no Ollama: init like production does there — config says
  // harvestOnly, and the health check reports not-connected.
  async function initFeeder(config) {
    const ctx = makeIndicator({ config: Object.assign({ harvestOnly: true }, config) });
    ctx.RaiIndicator.init('x', { name: 'xrai', keptWord: 'shown', hiddenWord: 'hidden', siteWord: 'X' });
    await tick();
    ctx.RaiIndicator.update(null, { connected: false, classify: false });
    return ctx;
  }

  it('pill is green + quiet and never says "ollama offline" with Ollama down', async () => {
    await initFeeder();
    const pill = document.getElementById('xrai-pill');
    expect(pill.querySelector('.xrai-pill-count').textContent).toBe('0');
    expect(pill.querySelector('.xrai-pill-label').textContent).toBe('harvested');
    expect(pill.querySelector('.xrai-dot').className).toContain('xrai-dot-green');
    expect(pill.querySelector('.xrai-dot').className).not.toContain('xrai-dot-red');
    expect(pill.classList.contains('xrai-pill-quiet')).toBe(true);
    expect(pill.textContent).not.toContain('offline');
  });

  it('renders the account tag in the pill and the panel status', async () => {
    await initFeeder({ accountTag: 'china-ai' });
    expect(document.querySelector('.xrai-pill-label').textContent).toBe('harvested · china-ai');

    document.getElementById('xrai-pill').click();
    await tick();
    const panel = document.getElementById('xrai-settings');
    expect(panel.querySelector('#xrai-p-stat').textContent).toBe('harvesting · china-ai');
    expect(panel.querySelector('#xrai-p-dot').className).toContain('xrai-dot-green');
    expect(panel.querySelector('#xrai-p-dot').className).not.toContain('xrai-dot-red');
  });

  it('untagged panel reads plain "harvesting" with the session hero', async () => {
    await initFeeder();
    document.getElementById('xrai-pill').click();
    await tick();
    const panel = document.getElementById('xrai-settings');
    expect(panel.querySelector('#xrai-p-stat').textContent).toBe('harvesting');
    expect(panel.querySelector('#xrai-p-hero').textContent).toBe('0');
    expect(panel.querySelector('#xrai-p-herosub').textContent).toBe('harvested this session');
    // Filter-only rows are meaningless here — hidden, not shown as stale counts.
    expect(panel.querySelector('#xrai-p-kept-row').style.display).toBe('none');
    expect(panel.querySelector('#xrai-p-hid-row').style.display).toBe('none');
  });

  it('incrementHarvested() updates the pill and the hero (default delta 1, batches add)', async () => {
    const { RaiIndicator } = await initFeeder();
    document.getElementById('xrai-pill').click();
    await tick();
    const count = document.querySelector('.xrai-pill-count');
    const hero = document.getElementById('xrai-p-hero');

    RaiIndicator.incrementHarvested();
    expect(count.textContent).toBe('1');
    expect(hero.textContent).toBe('1');

    RaiIndicator.incrementHarvested(41);
    expect(count.textContent).toBe('42');
    expect(hero.textContent).toBe('42');

    RaiIndicator.incrementHarvested(1200);
    expect(count.textContent).toBe('1242');
    expect(hero.textContent).toBe((1242).toLocaleString());
  });

  it('update({ harvested: N }) sets the count outright', async () => {
    const { RaiIndicator } = await initFeeder();
    RaiIndicator.incrementHarvested(5);
    RaiIndicator.update({ harvested: 42 }, null);
    expect(document.querySelector('.xrai-pill-count').textContent).toBe('42');
    RaiIndicator.update({ harvested: 0 }, null);
    expect(document.querySelector('.xrai-pill-count').textContent).toBe('0');
  });

  it('keeps the extra pill segment alongside the harvest label', async () => {
    const { RaiIndicator } = await initFeeder({ accountTag: 'macro' });
    RaiIndicator.setExtra('list');
    expect(document.querySelector('.xrai-pill-label').textContent).toBe('harvested · macro');
    expect(document.querySelector('.xrai-pill-extra').textContent).toBe(' · list');
  });

  it('pausing still wins: "rai paused", grey dot, and resume returns to harvesting', async () => {
    const { RaiIndicator, saved } = await initFeeder({ accountTag: 'main' });
    document.getElementById('xrai-pill').click();
    await tick();
    const button = document.getElementById('xrai-p-toggle');
    button.click();
    await tick();
    expect(saved.at(-1)).toEqual({ filterEnabled: false });

    const pill = document.getElementById('xrai-pill');
    expect(pill.querySelector('.xrai-pill-label').textContent).toBe('rai paused');
    expect(pill.querySelector('.xrai-pill-count').textContent).toBe('');
    expect(pill.querySelector('.xrai-dot').className).toContain('xrai-dot-paused');
    expect(pill.classList.contains('xrai-pill-quiet')).toBe(false);
    expect(document.getElementById('xrai-p-stat').textContent).toBe('paused');

    // Tweets that still arrive must not un-pause the display.
    RaiIndicator.incrementHarvested(3);
    expect(pill.querySelector('.xrai-pill-label').textContent).toBe('rai paused');

    button.click();
    await tick();
    expect(pill.querySelector('.xrai-pill-label').textContent).toBe('harvested · main');
    expect(pill.querySelector('.xrai-pill-count').textContent).toBe('3');
  });

  it('restores a saved paused state on a feeder (paused beats harvest at boot)', async () => {
    await initFeeder({ filterEnabled: false });
    expect(document.querySelector('.xrai-pill-label').textContent).toBe('rai paused');
  });

  it('normal mode is untouched: harvest count never leaks into the filter pill or hero', async () => {
    const { RaiIndicator } = await initHealthy();
    RaiIndicator.incrementHarvested(7);
    expect(document.querySelector('.xrai-pill-count').textContent).toBe('169');
    expect(document.querySelector('.xrai-pill-label').textContent).toBe('hidden today');

    document.getElementById('xrai-pill').click();
    await tick();
    const panel = document.getElementById('xrai-settings');
    expect(panel.querySelector('#xrai-p-hero').textContent).toBe((312).toLocaleString());
    expect(panel.querySelector('#xrai-p-herosub').textContent).toBe('processed today');
    expect(panel.querySelector('#xrai-p-kept-row').style.display).toBe('');
  });

  it('harvestOnly is ignored on YouTube', async () => {
    const { RaiIndicator } = makeIndicator({ config: { harvestOnly: true } });
    RaiIndicator.init('youtube', { siteWord: 'YouTube' });
    await tick();
    RaiIndicator.update(null, { connected: false, classify: false });
    expect(document.querySelector('.xrai-pill-label').textContent).toBe('raid offline');
  });

  it('follows RaiConfig.onChanged live (another tab flips harvest-only)', async () => {
    let listener = null;
    const RaiConfig = {
      getConfig: () => Promise.resolve({}),
      saveConfig: () => Promise.resolve({}),
      onChanged: (platform, fn) => { listener = fn; }
    };
    const RaiMemory = { getStats: () => Promise.resolve(STATS), onStatsChanged: () => {} };
    const RaiIndicator = new Function(
      'chrome', 'RaiConfig', 'RaiMemory',
      src + '\nreturn RaiIndicator;'
    )({ runtime: {} }, RaiConfig, RaiMemory);
    RaiIndicator.init('x', { siteWord: 'X' });
    await tick();
    expect(document.querySelector('.xrai-pill-label').textContent).toBe('raid offline');

    listener({ harvestOnly: true, accountTag: 'macro' });
    expect(document.querySelector('.xrai-pill-label').textContent).toBe('harvested · macro');
    expect(document.querySelector('.xrai-dot').className).toContain('xrai-dot-green');

    listener({ harvestOnly: false, accountTag: 'macro' });
    expect(document.querySelector('.xrai-pill-label').textContent).toBe('raid offline');
  });

  describe('settings', () => {
    async function openSettings() {
      document.getElementById('xrai-pill').click();
      await tick();
      document.getElementById('xrai-p-goset').click();
      await tick();
      return document.getElementById('xrai-settings');
    }

    it('X settings carry a Feeder harvest section; YouTube does not', async () => {
      await initHealthy();
      const panel = await openSettings();
      const subs = Array.from(panel.querySelectorAll('.xrai-settings-sub')).map((el) => el.textContent);
      expect(subs).toContain('Feeder harvest');
      expect(panel.querySelector('#xrai-s-harvest-only').checked).toBe(false);
      expect(panel.querySelector('#xrai-s-nettap-harvest').checked).toBe(false);
      expect(panel.querySelector('#xrai-s-account-tag').value).toBe('');

      document.body.innerHTML = '';
      const yt = makeIndicator();
      yt.RaiIndicator.init('youtube', { siteWord: 'YouTube' });
      await tick();
      const ytPanel = await openSettings();
      expect(ytPanel.querySelector('#xrai-s-harvest-only')).toBe(null);
      expect(ytPanel.querySelector('#xrai-s-account-tag')).toBe(null);
    });

    it('auto-saves harvest-only, background batches, and a sanitized account tag', async () => {
      const ctx = await initHealthy();
      const panel = await openSettings();

      const netTap = panel.querySelector('#xrai-s-nettap-harvest');
      netTap.checked = true;
      netTap.dispatchEvent(new Event('change'));
      await tick();
      expect(ctx.saved).toContainEqual({ netTapHarvest: true });

      const tag = panel.querySelector('#xrai-s-account-tag');
      tag.value = '@China AI!';
      tag.dispatchEvent(new Event('change'));
      await tick();
      expect(ctx.saved).toContainEqual({ accountTag: 'chinaai' });
      expect(tag.value).toBe('chinaai'); // the field shows what was stored

      tag.value = '  China-AI_2  ';
      tag.dispatchEvent(new Event('change'));
      await tick();
      expect(ctx.saved.at(-1)).toEqual({ accountTag: 'china-ai_2' });

      tag.value = 'x'.repeat(50);
      tag.dispatchEvent(new Event('change'));
      await tick();
      expect(ctx.saved.at(-1).accountTag.length).toBe(32);

      tag.value = 'china-ai';
      tag.dispatchEvent(new Event('change'));
      await tick();

      const harvestOnly = panel.querySelector('#xrai-s-harvest-only');
      harvestOnly.checked = true;
      harvestOnly.dispatchEvent(new Event('change'));
      await tick();
      expect(ctx.saved.at(-1)).toEqual({ harvestOnly: true });

      // The save flips the pill live — no reload, tag included.
      expect(document.querySelector('.xrai-pill-label').textContent).toBe('harvested · china-ai');
    });

    it('harvest-only locks "Archive background batches" on, and unlocking restores the stored value', async () => {
      const ctx = await initHealthy(); // netTapHarvest stored as false
      const panel = await openSettings();
      const harvestOnly = panel.querySelector('#xrai-s-harvest-only');
      const netTap = panel.querySelector('#xrai-s-nettap-harvest');

      harvestOnly.checked = true;
      harvestOnly.dispatchEvent(new Event('change'));
      await tick();
      expect(netTap.checked).toBe(true);
      expect(netTap.disabled).toBe(true);
      // Showing the implied state must not write it to config.
      expect(ctx.saved.some((p) => 'netTapHarvest' in p)).toBe(false);

      harvestOnly.checked = false;
      harvestOnly.dispatchEvent(new Event('change'));
      await tick();
      expect(netTap.checked).toBe(false);
      expect(netTap.disabled).toBe(false);
      expect(ctx.saved.at(-1)).toEqual({ harvestOnly: false });
    });

    it('reopening settings on a feeder shows the stored harvest values', async () => {
      const ctx = makeIndicator({ config: { harvestOnly: true, netTapHarvest: false, accountTag: 'macro' } });
      ctx.RaiIndicator.init('x', { siteWord: 'X' });
      await tick();
      const panel = await openSettings();
      expect(panel.querySelector('#xrai-s-harvest-only').checked).toBe(true);
      expect(panel.querySelector('#xrai-s-account-tag').value).toBe('macro');
      expect(panel.querySelector('#xrai-s-nettap-harvest').disabled).toBe(true);
    });
  });
});
