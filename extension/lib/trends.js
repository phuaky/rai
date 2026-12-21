/* Daily trend projections. Missing values stay missing, never invented as zero. */
var RaiTrends = (function () {
  'use strict';
  function dateKey(value) {
    var d = new Date(value);
    if (!Number.isFinite(d.getTime())) return null;
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function fromEvents(events) {
    var days = {}, seen = new Set();
    events.forEach(function (e) {
      if (e.kind || e.surface || !['shown', 'kept', 'hidden', 'blurred'].includes(e.decision)) return;
      var date = dateKey(e.ts);
      if (!date) return;
      var id = e.tweetId || e.videoId;
      var key = date + ':' + id;
      if (id && seen.has(key)) return;
      if (id) seen.add(key);
      var day = days[date] || (days[date] = { total: 0, kept: 0, hidden: 0 });
      day.total++;
      day[['shown', 'kept'].includes(e.decision) ? 'kept' : 'hidden']++;
    });
    return days;
  }
  function rows(storage, prefix, count, now) {
    var counts = Object.assign({}, storage[prefix + '_log_history'], storage[prefix + '_daily_stats']);
    var today = (storage[prefix + '_stats_totals'] || {}).today;
    if (today && today.date) counts[today.date] = today;
    var times = Object.assign({}, storage[prefix + '_time_history']);
    var last = storage[prefix + '_daily_time'];
    if (last && last.date) times[last.date] = last.seconds;
    var out = [];
    var end = new Date(now === undefined ? Date.now() : now);
    end.setHours(12, 0, 0, 0);
    for (var i = count - 1; i >= 0; i--) {
      var d = new Date(end); d.setDate(d.getDate() - i);
      var key = dateKey(d), c = counts[key];
      out.push({ date: key, total: c ? c.total : null, kept: c ? c.kept : null,
        hidden: c ? c.hidden : null, seconds: times[key] === undefined ? null : times[key],
        recovered: !!c && !((storage[prefix + '_daily_stats'] || {})[key]) && !(today && today.date === key) });
    }
    return out;
  }
  function duration(seconds) {
    if (seconds === null) return '—';
    if (seconds < 60) return Math.round(seconds) + 's';
    var m = Math.floor(seconds / 60);
    return (m >= 60 ? Math.floor(m / 60) + 'h ' : '') + (m % 60) + 'm';
  }
  return { dateKey: dateKey, fromEvents: fromEvents, rows: rows, duration: duration };
})();
