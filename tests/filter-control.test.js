import { expect, test, beforeEach } from 'bun:test';
import { readFileSync } from 'fs';
const source = name => readFileSync(new URL('../extension/content/core/' + name + '.js', import.meta.url), 'utf8');
beforeEach(() => { document.body.innerHTML = ''; });

test('classifier drops queued work and ignores an old result after pause/resume', () => {
  const requests = [], results = [];
  const chrome = { runtime: { id: 'test', sendMessage: (msg, cb) => requests.push(cb) } };
  const classifier = new Function('chrome', source('classifier') + ';return RaiClassifier;')(chrome);
  classifier.classify('old', {}, result => results.push(result));
  classifier.classify('queued', {}, result => results.push(result));
  classifier.setPaused(true);
  classifier.classify('paused', {}, result => results.push(result));
  classifier.setPaused(false);
  classifier.classify('new', {}, result => results.push(result));
  requests[0]({ prediction: 'noise' });
  expect(results).toHaveLength(0);
  expect(requests).toHaveLength(2);
  requests[1]({ prediction: 'signal' });
  expect(results).toHaveLength(1);
});

test('pause reveals removed, blurred, collapsed and pending cards; resume replays connected cards', async () => {
  let listener;
  const replayed = [], pauses = [];
  const hider = new Function(source('hider') + ';return RaiHider;')();
  const control = new Function('RaiConfig', 'RaiClassifier', 'RaiHider', source('filter-control') + ';return RaiFilterControl;')(
    { onChanged: (_, fn) => { listener = fn; } },
    { setPaused: value => pauses.push(value) }, hider);
  control.init('x', {}, info => replayed.push(info));
  const els = ['remove', 'blur', 'collapse', 'pending'].map((kind, i) => {
    const element = document.createElement('article'); document.body.append(element);
    control.accept({ element, data: { id: String(i) } });
    if (kind === 'pending') hider.blurPending(element, 10);
    else hider.hide(element, kind, 'noise');
    return element;
  });
  const generation = control.generation();
  listener({ filterEnabled: false });
  for (const el of els) {
    expect(el.hasAttribute('data-xrai-hidden')).toBe(false);
    expect(el.style.display).toBe('');
    expect(el.querySelector('button')).toBeNull();
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(els[3].hasAttribute('data-xrai-pending')).toBe(false);
  const fresh = document.createElement('article'); document.body.append(fresh);
  expect(control.accept({ element: fresh, data: { id: 'fresh' } })).toBe(false);
  els[0].remove();
  listener({ filterEnabled: true });
  expect(replayed).toHaveLength(4);
  expect(control.isCurrent(generation)).toBe(false);
  expect(pauses).toEqual([true, false]);
});
