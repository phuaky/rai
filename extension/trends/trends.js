(function () {
  'use strict';
  var storage = {};
  var range = document.getElementById('range');
  function el(tag, text, className) {
    var node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function number(value) { return value === null ? '—' : value.toLocaleString(); }
  function total(rows, key) {
    var values = rows.map(function (r) { return r[key]; }).filter(function (v) { return v !== null; });
    return values.length ? values.reduce(function (a, b) { return a + b; }, 0) : null;
  }
  function chart(rows, time) {
    var wrap = el('div'), legend = el('div', undefined, 'legend');
    (time ? [['time', 'Time spent']] : [['shown', 'Shown'], ['hidden', 'Hidden']]).forEach(function (item) {
      var label = el('span'); label.append(el('i', undefined, item[0]), document.createTextNode(item[1])); legend.append(label);
    });
    var plot = el('div', undefined, 'plot');
    plot.setAttribute('role', 'group'); plot.setAttribute('aria-label', time ? 'Daily time spent' : 'Daily processed, split by shown and hidden');
    var key = time ? 'seconds' : 'total';
    var values = rows.map(function (r) { return r[key]; }).filter(function (v) { return v !== null; });
    var peak = values.length ? Math.max(...values) : null;
    var max = Math.max(1, peak || 0);
    rows.forEach(function (r) {
      var bar = el('div', undefined, 'bar' + (r[key] === null ? ' missing' : ''));
      var label = r.date + ': ' + (time ? RaiTrends.duration(r.seconds) : number(r.total) + ' processed, ' + number(r.kept) + ' shown, ' + number(r.hidden) + ' hidden');
      bar.title = label; bar.tabIndex = 0; bar.setAttribute('aria-label', label);
      (time ? [['time', r.seconds]] : [['hidden', r.hidden], ['shown', r.kept]]).forEach(function (v) {
        var segment = el('div', undefined, v[0]); segment.style.height = ((v[1] || 0) / max * 100) + '%'; bar.append(segment);
      });
      plot.append(bar);
    });
    var axis = el('div', undefined, 'axis'); axis.append(el('span', rows[0].date), el('span', 'Peak ' + (time ? RaiTrends.duration(peak) : number(peak) + ' items')), el('span', rows[rows.length - 1].date));
    wrap.append(legend, plot, axis); return wrap;
  }
  function render() {
    var root = document.getElementById('platforms'); root.replaceChildren();
    [['X', 'xrai'], ['YouTube', 'ytrai']].forEach(function (platform) {
      var rows = RaiTrends.rows(storage, platform[1], Number(range.value));
      var section = el('section'); section.append(el('h2', platform[0]));
      var metrics = el('div', undefined, 'metrics');
      [['Processed', 'total'], ['Shown', 'kept'], ['Hidden', 'hidden'], ['Time spent', 'seconds']].forEach(function (item) {
        var metric = el('div', undefined, 'metric'), value = total(rows, item[1]);
        metric.append(el('strong', item[1] === 'seconds' ? RaiTrends.duration(value) : number(value)), el('span', item[0])); metrics.append(metric);
      });
      var coverage = rows.filter(function (r) { return r.total !== null; }).length;
      var timeCoverage = rows.filter(function (r) { return r.seconds !== null; }).length;
      section.append(metrics, el('p', 'Saved counts: ' + coverage + '/' + rows.length + ' days · Saved time: ' + timeCoverage + '/' + rows.length + ' days. Totals include saved values only.'), chart(rows, false), chart(rows, true));
      var details = el('details'), tableWrap = el('div', undefined, 'table-wrap'), table = el('table'), head = el('thead'), hr = el('tr');
      ['Day', 'Processed', 'Shown', 'Hidden', 'Time spent'].forEach(function (t) { var th = el('th', t); th.scope = 'col'; hr.append(th); }); head.append(hr); table.append(head);
      var body = el('tbody'); rows.slice().reverse().forEach(function (r) {
        var tr = el('tr'), date = el('td', r.date);
        if (r.recovered) date.append(el('span', 'log', 'recovered'));
        tr.append(date, el('td', number(r.total)), el('td', number(r.kept)), el('td', number(r.hidden)), el('td', RaiTrends.duration(r.seconds))); body.append(tr);
      });
      table.append(body); tableWrap.append(table); details.append(el('summary', 'Daily breakdown'), tableWrap); section.append(details); root.append(section);
    });
  }
  range.addEventListener('change', render);
  if (!globalThis.chrome || !chrome.storage || !chrome.storage.local) {
    document.getElementById('status').textContent = 'Open this page from the rai extension to view your saved history.';
    render(); return;
  }
  var TREND_KEYS = [
    'xrai_stats_totals', 'xrai_daily_stats', 'xrai_log_history', 'xrai_daily_time', 'xrai_time_history',
    'ytrai_stats_totals', 'ytrai_daily_stats', 'ytrai_log_history', 'ytrai_daily_time', 'ytrai_time_history'
  ];
  function refresh() {
    chrome.storage.local.get(TREND_KEYS, function (result) {
      if (chrome.runtime.lastError) { document.getElementById('status').textContent = 'Could not load history. Reopen this page to retry.'; return; }
      storage = result || {}; render();
      document.getElementById('status').textContent = 'Updates automatically as rai processes your feeds.';
    });
  }
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local' || !changes) return;
    var relevant = false;
    for (var i = 0; i < TREND_KEYS.length; i++) {
      var k = TREND_KEYS[i];
      if (Object.prototype.hasOwnProperty.call(changes, k)) {
        relevant = true;
        if (changes[k].newValue === undefined) delete storage[k];
        else storage[k] = changes[k].newValue;
      }
    }
    if (relevant) render();
  });
  refresh();
})();
