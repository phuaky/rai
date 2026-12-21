import { it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Window } from 'happy-dom';

const html = readFileSync(new URL('../extension/popup/blocked.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../extension/popup/blocked.js', import.meta.url), 'utf8');
const link = 'https://www.youtube.com/shorts/vgk3V-jbyjI?feature=share#details';
function page(url = link, clipboardFails = false, platform = 'MacIntel') {
  const win = new Window();
  win.document.write(html.replace(/<script[\s\S]*?<\/script>/g, ''));
  const copied = [];
  vm.runInNewContext(script, { document: win.document, URL, URLSearchParams,
    location: { search: '?site=www.youtube.com', hash: url ? '#url=' + encodeURIComponent(url) : '' },
    navigator: { platform, clipboard: { writeText: async (value) => {
      if (clipboardFails) throw new Error('Clipboard unavailable');
      copied.push(value);
    } } },
  });
  return { copied, $: (id) => win.document.getElementById(id), document: win.document };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

it('offers the complete original YouTube link for Brave', async () => {
  const p = page();
  expect(p.document.getElementsByTagName('h1')[0].textContent).toBe('Use Brave browser instead.');
  expect(p.$('site-name').textContent).toBe('www.youtube.com');
  expect(p.$('original-url').value).toBe(link);
  expect(p.$('brave-controls').hidden).toBe(false);
  expect(p.$('open-brave').href).toBe('rai-brave://open?url=' + encodeURIComponent(link));
  p.$('copy-link').click(); await tick();
  expect(p.copied).toEqual([link]);
  expect(p.$('copy-status').textContent).toBe('Link copied. Paste it into Brave.');
});

it('selects the link for manual copying when clipboard access fails', async () => {
  const p = page(link, true);
  p.$('copy-link').click(); await tick();
  expect(p.copied).toEqual([]);
  expect(p.document.activeElement).toBe(p.$('original-url'));
  expect(p.$('original-url').selectionStart).toBe(0);
  expect(p.$('original-url').selectionEnd).toBe(link.length);
  expect(p.$('copy-status').textContent).toContain('Copy the selected link');
});

it('does not offer missing, malformed, or executable URLs', () => {
  for (const url of ['', 'not a URL', 'javascript:alert(1)', 'data:text/html,hello', 'file:///tmp/test']) {
    const p = page(url);
    expect(p.$('link-controls').hidden).toBe(true);
    expect(p.$('open-brave').hasAttribute('href')).toBe(false);
    expect(p.copied).toEqual([]);
  }
});

it('retains copying on platforms without the Mac helper', async () => {
  const p = page(link, false, 'Win32');
  expect(p.$('brave-controls').hidden).toBe(true);
  p.$('copy-link').click(); await tick();
  expect(p.copied).toEqual([link]);
});
