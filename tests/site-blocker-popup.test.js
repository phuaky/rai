import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Window } from 'happy-dom';
import { harness } from './helpers/site-blocker.js';

const popupSource = readFileSync(new URL('../extension/popup/blocker.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../extension/popup/blocker.html', import.meta.url), 'utf8');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function popup(url = 'https://www.reddit.com/r/test', initial, options = {}) {
  const h = harness(initial);
  const win = new Window();
  win.document.write(html.replace(/<script[\s\S]*?<\/script>/g, ''));
  const reloads = [];
  h.chrome.tabs = {
    query: async () => [{ id: 17, url }],
    get: async () => ({ id: 17, url: options.navigatedUrl || url }),
    reload: async (id) => reloads.push(id),
  };
  h.chrome.runtime.sendMessage = (msg) => options.unavailable ? Promise.reject(new Error('Worker unavailable')) :
    new Promise((resolve) => h.worker.handleMessage(msg, {
      id: h.chrome.runtime.id, url: h.chrome.runtime.getURL('popup/blocker.html'),
    }, resolve));
  h.context.document = win.document;
  if (options.noExtension) h.context.chrome = options.noExtension === 'missing' ? undefined : {};
  vm.runInContext(popupSource, h.context);
  await tick();
  return { ...h, win, reloads, $: (id) => win.document.getElementById(id),
    submit: async (value) => {
      win.document.getElementById('domain').value = value;
      win.document.getElementById('add-form').dispatchEvent(new win.Event('submit', { cancelable: true }));
      await tick();
    } };
}

describe('site blocker popup', () => {
  it('explains that a local popup file cannot control Chrome instead of staying on Loading', async () => {
    for (const noExtension of ['missing', 'partial']) {
      const p = await popup(undefined, undefined, { noExtension });
      expect(p.$('status').textContent).toBe('Unavailable');
      expect(p.$('message').textContent).toContain('This page cannot block sites by itself');
      expect(p.$('message').textContent).toContain('toolbar icon');
      expect(p.$('enabled').disabled).toBe(true);
      expect(p.$('count').textContent).toBe('—');
    }
  });
  it('adds a normalized domain, lists/removes it, and pauses/resumes', async () => {
    const p = await popup();
    expect(p.$('empty').hidden).toBe(false);
    await p.submit('https://www.example.com/path');
    expect(p.$('domains').textContent).toContain('example.com');
    expect(p.$('empty').hidden).toBe(true);
    expect(p.$('domain').value).toBe('');
    p.$('enabled').click(); await tick();
    expect(p.$('status').textContent).toBe('Paused');
    expect(p.data.rai_site_blocker.enabled).toBe(false);
    p.$('enabled').click(); await tick();
    expect(p.$('status').textContent).toBe('On');
    p.$('domains').firstElementChild.lastElementChild.click(); await tick();
    expect(p.$('empty').hidden).toBe(false);
    expect(p.rules.has(800001)).toBe(false);
  });
  it('blocks and reloads the current website, but never a tab that navigated elsewhere', async () => {
    const p = await popup();
    expect(p.$('current-domain').textContent).toBe('reddit.com');
    p.$('block-current').click(); await tick();
    expect(p.data.rai_site_blocker.domains).toEqual(['reddit.com']);
    expect(p.reloads).toEqual([17]);
    expect(p.$('block-current').disabled).toBe(true);
    const moved = await popup(undefined, undefined, { navigatedUrl: 'https://example.com/' });
    moved.$('block-current').click(); await tick();
    expect(moved.reloads).toEqual([]);
  });
  it('does not reload when paused and explains the saved state', async () => {
    const p = await popup(undefined, { rai_site_blocker: { enabled: false, domains: [] } });
    p.$('block-current').click(); await tick();
    expect(p.reloads).toEqual([]);
    expect(p.$('message').textContent).toContain('paused');
    expect(p.$('block-current').textContent).toBe('Already on your list');
  });
  it('handles internal pages and missing tab access while allowing manual entry', async () => {
    for (const url of ['chrome://settings', 'about:blank', '']) {
      const p = await popup(url);
      expect(p.$('block-current').disabled).toBe(true);
      expect(p.$('domain').disabled).toBe(false);
    }
  });
  it('shows validation and API errors without displaying an unsaved domain', async () => {
    const p = await popup();
    await p.submit('<script>');
    expect(p.$('message').getAttribute('role')).toBe('alert');
    expect(p.$('domains').children.length).toBe(0);
    p.failures.rules = 1;
    await p.submit('example.com');
    expect(p.$('message').textContent).toContain('Chrome rejected');
    expect(p.$('domains').children.length).toBe(0);
    expect(p.$('domain').value).toBe('example.com');
    p.failures.storage = 1;
    p.$('enabled').click(); await tick();
    expect(p.$('enabled').checked).toBe(true);
    expect(p.$('message').textContent).toContain('previous settings');
    const unavailable = await popup(undefined, undefined, { unavailable: true });
    expect(unavailable.$('message').textContent).toContain('Worker unavailable');
    expect(unavailable.$('enabled').disabled).toBe(true);
  });
  it('configures and saves curfew schedule from popup controls', async () => {
    const p = await popup();
    expect(p.$('schedule-enabled').checked).toBe(false);
    expect(p.$('schedule-start').value).toBe('23:00');
    expect(p.$('schedule-end').value).toBe('07:00');
    expect(p.$('schedule-domains').value).toBe('x.com, youtube.com');

    p.$('schedule-domains').value = 'x.com, www.youtube.com, news.ycombinator.com';
    p.$('schedule-enabled').checked = true;
    p.$('schedule-enabled').dispatchEvent(new p.win.Event('change'));
    await tick();

    expect(p.data.rai_site_blocker.schedule).toEqual({
      enabled: true,
      start: '23:00',
      end: '07:00',
      domains: ['news.ycombinator.com', 'x.com', 'youtube.com'],
    });
    expect(p.$('message').textContent).toContain('Curfew saved');

    p.$('schedule-domains').value = 'not a domain';
    p.$('schedule-save').click();
    await tick();
    expect(p.$('message').getAttribute('role')).toBe('alert');
  });
});
