import { describe, it, expect } from 'bun:test';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync('extension/lib/trends.js', 'utf8');
const trends = vm.runInNewContext(source + '; RaiTrends');
const date = '2026-09-29';
const ts = new Date(2026, 8, 29, 12).getTime();

describe('daily trends', () => {
  it('recovers feed decisions only, deduplicating IDs within a local day', () => {
    const events = [
      { ts, tweetId: '1', decision: 'shown' }, { ts, tweetId: '1', decision: 'shown' },
      { ts, tweetId: '2', decision: 'hidden' }, { ts, videoId: '3', decision: 'kept' },
      { ts, videoId: '4', decision: 'blurred' },
      { ts, decision: 'hidden', surface: 'own-replies' },
      { ts, decision: 'shown', kind: 'read' }, { ts: 'invalid', decision: 'shown' },
    ];
    expect(trends.fromEvents(events)[date]).toEqual({ total: 4, kept: 2, hidden: 2 });
  });
  it('uses authoritative daily counters without adding log imports or inventing missing time', () => {
    const rows = trends.rows({
      xrai_log_history: { [date]: { total: 2, kept: 1, hidden: 1 } },
      xrai_daily_stats: { [date]: { total: 5, kept: 3, hidden: 2 } },
      xrai_daily_time: { date, seconds: 120 },
    }, 'xrai', 7, ts);
    expect(rows).toHaveLength(7);
    expect(rows[0].total).toBeNull(); expect(rows[0].seconds).toBeNull();
    expect(rows[6]).toMatchObject({ total: 5, kept: 3, hidden: 2, seconds: 120, recovered: false });
    expect(trends.duration(null)).toBe('—'); expect(trends.duration(0)).toBe('0s');
  });
});

function worker() {
  const data = {
    xrai_stats_totals: { total: 10, kept: 6, hidden: 4, today: { date: '2026-09-28', total: 10, kept: 6, hidden: 4 } },
    xrai_daily_time: { date: '2026-09-28', seconds: 240 },
  };
  const chrome = { runtime: {}, storage: { local: {
    get(keys, cb) { setTimeout(() => cb(structuredClone(data)), 0); },
    set(obj, cb) { setTimeout(() => { Object.assign(data, structuredClone(obj)); cb(); }, 0); },
  } } };
  const full = fs.readFileSync('extension/background/worker.js', 'utf8');
  const code = full.slice(full.indexOf('var MEM_PREFIX'), full.indexOf('// === Message router'));
  const ctx = vm.createContext({ chrome }); vm.runInContext(code, ctx);
  // Rebind inside the VM: Bun's context proxy does not replace an existing
  // function's realm binding when assigned from the host.
  vm.runInContext(`localDateStr = () => ${JSON.stringify(date)};`, ctx);
  const call = (name, msg) => new Promise(resolve => ctx[name](msg, resolve));
  return { data, call };
}

describe('daily history worker persistence', () => {
  it('serializes concurrent deltas, retains yesterday and separates platforms', async () => {
    const { data, call } = worker();
    await Promise.all([
      call('handleStatsDelta', { platform: 'x', delta: { total: 1, kept: 1 } }),
      call('handleStatsDelta', { platform: 'x', delta: { total: 1, hidden: 1 } }),
      call('handleStatsDelta', { platform: 'youtube', delta: { total: 1, hidden: 1 } }),
    ]);
    expect(data.xrai_daily_stats['2026-09-28'].total).toBe(10);
    expect(data.xrai_daily_stats[date]).toMatchObject({ total: 2, kept: 1, hidden: 1 });
    expect(data.ytrai_daily_stats[date].total).toBe(1);
    expect(data.xrai_stats_totals.total).toBe(12);
  });
  it('retains old time and accepts late prior-day ticks without regressing today', async () => {
    const { data, call } = worker();
    await Promise.all([
      call('handleTimeDelta', { platform: 'x', date, seconds: 30 }),
      call('handleTimeDelta', { platform: 'x', date, seconds: 30 }),
      call('handleTimeDelta', { platform: 'x', date: '2026-09-28', seconds: 10 }),
    ]);
    expect(data.xrai_time_history).toEqual({ '2026-09-28': 250, [date]: 60 });
    expect(data.xrai_daily_time).toEqual({ date, seconds: 60 });
  });
  it('reimporting snapshots never doubles history and rejects malformed rows', async () => {
    const { data, call } = worker();
    const msg = { platform: 'x', days: { [date]: { total: 2, kept: 1, hidden: 1 }, invalid: { total: 1 } } };
    await call('handleTrendBackfill', msg); await call('handleTrendBackfill', msg);
    expect(data.xrai_log_history).toEqual({ [date]: { total: 2, kept: 1, hidden: 1 } });
  });
});

it('renders both platforms, exact values and range changes from extension storage', () => {
  document.body.innerHTML = fs.readFileSync('extension/trends/index.html', 'utf8').match(/<body>([\s\S]*)<\/body>/)[1];
  const data = { xrai_stats_totals: { today: { date: trends.dateKey(Date.now()), total: 20, kept: 12, hidden: 8 } } };
  const chrome = { runtime: {}, storage: { local: { get(_, cb) { cb(data); } }, onChanged: { addListener() {} } } };
  new Function('RaiTrends', 'chrome', fs.readFileSync('extension/trends/trends.js', 'utf8').replace('globalThis.chrome', 'chrome'))(trends, chrome);
  expect(document.querySelectorAll('section')).toHaveLength(2);
  expect(document.querySelector('tbody tr').textContent).toContain('20128');
  expect(document.querySelectorAll('tbody tr')).toHaveLength(60);
  const range = document.querySelector('#range'); range.value = '7'; range.dispatchEvent(new Event('change'));
  expect(document.querySelectorAll('tbody tr')).toHaveLength(14);
  expect(document.querySelectorAll('.bar')).toHaveLength(28);
});
