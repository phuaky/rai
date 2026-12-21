/* rai — Content Memory (durable IndexedDB event log + worker-owned stats/time + raid mirror). */
const RaiMemory = (function () {
  'use strict';

  var PREFIX = { x: 'xrai', youtube: 'ytrai' };
  var _prefix = 'xrai';
  var _platformName = 'x';

  var DB_VERSION = 2;
  const EVENTS_STORE = 'events';
  const EVENTS_CAP = 50000;
  let db = null;
  let _evWrites = 0;

  function dbName() { return _prefix + '_memory'; }
  function statsKey() { return _prefix + '_stats_totals'; }
  function timeKey() { return _prefix + '_daily_time'; }
  function logHistoryKey() { return _prefix + '_log_history'; }
  function trendBackfillIdKey() { return _prefix + '_trend_backfill_id'; }

  function _sendTrendBackfill(events, maxId) {
    if (typeof RaiTrends === 'undefined') return;
    var days = RaiTrends.fromEvents(events || []);
    var saveWatermark = function (resp) {
      if (maxId > 0 && resp && resp.ok !== false) {
        var wm = {};
        wm[trendBackfillIdKey()] = maxId;
        storageSet(wm);
      }
    };
    if (!Object.keys(days).length) {
      saveWatermark({ ok: true });
      return;
    }
    try {
      chrome.runtime.sendMessage(
        { action: 'trendBackfill', platform: _platformName, days: days },
        function (resp) {
          try { if (chrome.runtime && chrome.runtime.lastError) return; } catch (e) { return; }
          saveWatermark(resp || { ok: true });
        }
      );
    } catch (e) { /* extension reloaded */ }
  }

  function _maybeBackfillTrends() {
    if (!db || typeof RaiTrends === 'undefined') return;
    storageGet([logHistoryKey(), trendBackfillIdKey()], function (stored) {
      if (!db) return;
      var hasHistory = stored && stored[logHistoryKey()] && Object.keys(stored[logHistoryKey()]).length > 0;
      var lastId = Number(stored && stored[trendBackfillIdKey()]) || 0;
      try {
        var tx = db.transaction(EVENTS_STORE, 'readonly');
        var store = tx.objectStore(EVENTS_STORE);
        var curReq = typeof store.openKeyCursor === 'function'
          ? store.openKeyCursor(null, 'prev')
          : store.openCursor(null, 'prev');
        curReq.onsuccess = function (ev) {
          var cursor = ev.target.result;
          if (!cursor) return;
          var maxId = Number(cursor.key) || 0;
          if (hasHistory && lastId > 0 && maxId <= lastId) return;

          if (hasHistory && lastId > 0 && typeof IDBKeyRange !== 'undefined') {
            var anchorReq = store.get(lastId);
            anchorReq.onsuccess = function () {
              var anchor = anchorReq.result;
              if (anchor && Number.isFinite(anchor.ts)) {
                var d = new Date(anchor.ts);
                d.setHours(0, 0, 0, 0);
                try {
                  var rtx = db.transaction(EVENTS_STORE, 'readonly');
                  var idx = rtx.objectStore(EVENTS_STORE).index('ts');
                  var rangeReq = idx.getAll(IDBKeyRange.lowerBound(d.getTime()));
                  rangeReq.onsuccess = function () {
                    _sendTrendBackfill(rangeReq.result || [], maxId);
                  };
                  return;
                } catch (err) { /* fall through to full scan */ }
              }
              getEvents().then(function (events) { _sendTrendBackfill(events, maxId); });
            };
            anchorReq.onerror = function () {
              getEvents().then(function (events) { _sendTrendBackfill(events, maxId); });
            };
            return;
          }

          getEvents().then(function (events) { _sendTrendBackfill(events, maxId); });
        };
      } catch (e) { /* orphaned or unavailable IDB */ }
    });
  }

  function init(platform) {
    if (platform && PREFIX[platform]) {
      _prefix = PREFIX[platform];
      _platformName = platform;
    }
    return new Promise(function (resolve, reject) {
      if (db) { resolve(db); return; }
      var req = indexedDB.open(dbName(), DB_VERSION);
      req.onupgradeneeded = function (e) {
        var idb = e.target.result;
        if (!idb.objectStoreNames.contains(EVENTS_STORE)) {
          var ev = idb.createObjectStore(EVENTS_STORE, { keyPath: 'id', autoIncrement: true });
          ev.createIndex('ts', 'ts', { unique: false });
        }
      };
      req.onsuccess = function (e) {
        db = e.target.result;
        resolve(db);
        _maybeBackfillTrends();
      };
      req.onerror = function (e) {
        reject(e.target.error);
      };
    });
  }

  function logEvent(record) {
    return new Promise(function (resolve) {
      if (!db || !record) { resolve(); return; }
      try {
        record.ts = record.ts || Date.now();
        var tx = db.transaction(EVENTS_STORE, 'readwrite');
        tx.objectStore(EVENTS_STORE).add(record);
        tx.oncomplete = function () {
          resolve();
          if ((++_evWrites % 1000) === 0) pruneEvents(EVENTS_CAP);
        };
        tx.onerror = function () { resolve(); };
      } catch (e) { resolve(); }
    });
  }

  function getEvents() {
    return new Promise(function (resolve) {
      if (!db) { resolve([]); return; }
      try {
        var tx = db.transaction(EVENTS_STORE, 'readonly');
        var req = tx.objectStore(EVENTS_STORE).getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { resolve([]); };
      } catch (e) { resolve([]); }
    });
  }

  function countEvents() {
    return new Promise(function (resolve) {
      if (!db) { resolve(0); return; }
      try {
        var tx = db.transaction(EVENTS_STORE, 'readonly');
        var req = tx.objectStore(EVENTS_STORE).count();
        req.onsuccess = function () { resolve(req.result || 0); };
        req.onerror = function () { resolve(0); };
      } catch (e) { resolve(0); }
    });
  }

  function clearEvents() {
    return new Promise(function (resolve) {
      if (!db) { resolve(); return; }
      try {
        var tx = db.transaction(EVENTS_STORE, 'readwrite');
        tx.objectStore(EVENTS_STORE).clear();
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
      } catch (e) { resolve(); }
    });
  }

  function pruneEvents(keepN) {
    return new Promise(function (resolve) {
      if (!db) { resolve(0); return; }
      countEvents().then(function (total) {
        var toDelete = total - keepN;
        if (toDelete <= 0) { resolve(0); return; }
        try {
          var tx = db.transaction(EVENTS_STORE, 'readwrite');
          var idx = tx.objectStore(EVENTS_STORE).index('ts');
          var cursor = idx.openCursor();
          var n = 0;
          cursor.onsuccess = function (e) {
            var c = e.target.result;
            if (c && n < toDelete) { c.delete(); n++; c.continue(); }
            else { resolve(n); }
          };
          cursor.onerror = function () { resolve(n); };
        } catch (e) { resolve(0); }
      });
    });
  }

  var _statsFailQueue = null;

  function _requeueStatsDelta(delta) {
    if (!_statsFailQueue) _statsFailQueue = { total: 0, kept: 0, hidden: 0 };
    _statsFailQueue.total += delta.total;
    _statsFailQueue.kept += delta.kept;
    _statsFailQueue.hidden += delta.hidden;
  }

  function storageGet(keys, cb) {
    try {
      chrome.storage.local.get(keys, cb);
    } catch (e) {
      cb({});
    }
  }

  function storageSet(obj, cb) {
    try {
      chrome.storage.local.set(obj, function () { if (cb) cb(); });
    } catch (e) {
      if (cb) cb();
    }
  }

  function _readStoredStats(cb) {
    storageGet(statsKey(), function (result) {
      var s = (result && result[statsKey()]) || { total: 0, kept: 0, hidden: 0 };
      if (s.signal !== undefined && s.kept === undefined) {
        s.kept = s.signal;
        s.hidden = s.noise || 0;
      }
      cb(s);
    });
  }

  function getStats() {
    return new Promise(function (resolve) {
      _readStoredStats(function (s) {
        var q = _statsFailQueue;
        var t = (s.today && s.today.date === _todayStr()) ? s.today : { total: 0, kept: 0, hidden: 0 };
        resolve({
          total: (s.total || 0) + (q ? q.total : 0),
          kept: (s.kept || 0) + (q ? q.kept : 0),
          hidden: (s.hidden || 0) + (q ? q.hidden : 0),
          today: {
            date: _todayStr(),
            total: (t.total || 0) + (q ? q.total : 0),
            kept: (t.kept || 0) + (q ? q.kept : 0),
            hidden: (t.hidden || 0) + (q ? q.hidden : 0)
          }
        });
      });
    });
  }

  var _pendingStatsDelta = null;
  var _pendingStatsPromise = null;

  function incrementStats(outcome) {
    if (!_pendingStatsDelta) {
      _pendingStatsDelta = { total: 0, kept: 0, hidden: 0 };
    }
    _pendingStatsDelta.total += 1;
    if (outcome === 'kept') _pendingStatsDelta.kept += 1;
    else if (outcome === 'hidden') _pendingStatsDelta.hidden += 1;

    if (_pendingStatsPromise) return _pendingStatsPromise;

    _pendingStatsPromise = Promise.resolve().then(function () {
      var delta = _pendingStatsDelta;
      _pendingStatsDelta = null;
      _pendingStatsPromise = null;
      if (!delta) return;
      if (_statsFailQueue) {
        delta.total += _statsFailQueue.total;
        delta.kept += _statsFailQueue.kept;
        delta.hidden += _statsFailQueue.hidden;
        _statsFailQueue = null;
      }
      return new Promise(function (resolve) {
        try {
          chrome.runtime.sendMessage(
            { action: 'statsDelta', platform: _platformName, delta: delta },
            function (resp) {
              if (chrome.runtime.lastError || !resp || !resp.ok) _requeueStatsDelta(delta);
              resolve();
            }
          );
        } catch (e) {
          _requeueStatsDelta(delta);
          resolve();
        }
      });
    });
    return _pendingStatsPromise;
  }

  var _statsListeners = [];

  function onStatsChanged(cb) {
    _statsListeners.push(cb);
    if (_statsListeners.length > 1) return;
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local' || !changes[statsKey()]) return;
      var v = changes[statsKey()].newValue || { total: 0, kept: 0, hidden: 0 };
      for (var i = 0; i < _statsListeners.length; i++) {
        try { _statsListeners[i](v); } catch (e) { /* listener error, keep going */ }
      }
    });
  }

  var _timeInterval = null;
  var _mirrorTimer = null;
  var _lastTickTime = 0;

  function _todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function _sendTimeDelta(seconds) {
    try {
      chrome.runtime.sendMessage(
        { action: 'timeDelta', platform: _platformName, seconds: seconds, date: _todayStr() },
        function () { void chrome.runtime.lastError; }
      );
    } catch (e) { /* extension context invalidated */ }
  }

  function startSession() {
    if (_timeInterval) return;
    _lastTickTime = Date.now();

    _timeInterval = setInterval(function () {
      var now = Date.now();
      if (!document.hidden) {
        var elapsed = Math.round((now - _lastTickTime) / 1000);
        if (elapsed > 0) _sendTimeDelta(elapsed);
      }
      _lastTickTime = now;
    }, 30000);

    _mirrorTimer = setInterval(flushMirror, 10000);

    window.addEventListener('beforeunload', function () {
      if (_timeInterval) {
        clearInterval(_timeInterval);
        _timeInterval = null;
      }
      if (_mirrorTimer) {
        clearInterval(_mirrorTimer);
        _mirrorTimer = null;
      }
      if (_lastTickTime && !document.hidden) {
        var elapsed = Math.round((Date.now() - _lastTickTime) / 1000);
        if (elapsed > 0) _sendTimeDelta(elapsed);
      }
      if (_statsFailQueue) {
        var q = _statsFailQueue;
        _statsFailQueue = null;
        try {
          chrome.runtime.sendMessage({ action: 'statsDelta', platform: _platformName, delta: q });
        } catch (e) { /* extension context invalidated */ }
      }
      flushMirror();
    });
  }

  function getDailyTime() {
    return new Promise(function (resolve) {
      storageGet(timeKey(), function (result) {
        var data = result[timeKey()] || {};
        resolve(data.date === _todayStr() ? (data.seconds || 0) : 0);
      });
    });
  }

  function clearAll() {
    try {
      chrome.storage.local.remove([statsKey(), timeKey()]);
    } catch (e) { /* orphaned tab */ }
    _statsFailQueue = null;
    return Promise.resolve();
  }

  // === Local raid daemon mirror ===
  var COLLECTOR_URL = 'http://127.0.0.1:11435';

  function setCollectorUrl(url) {
    var clean = String(url || '').trim().replace(/\/+$/, '');
    if (/^http:\/\/(?:localhost|127\.0\.0\.1):\d{2,5}$/.test(clean)) {
      COLLECTOR_URL = clean;
    }
  }

  var _mirrorBuf = [];
  var MIRROR_FLUSH_AT = 20;

  function mirrorEvent(record) {
    if (!record) return;
    record.ts = record.ts || Date.now();
    _mirrorBuf.push(record);
    if (_mirrorBuf.length >= MIRROR_FLUSH_AT) flushMirror();
  }

  function flushMirror() {
    if (!_mirrorBuf.length) return;
    var entries = _mirrorBuf;
    _mirrorBuf = [];
    try {
      var body = JSON.stringify({ platform: _prefix, entries: entries });
      var fitsKeepalive = body.length <= 20000
        ? true
        : (body.length > 60000 ? false : new TextEncoder().encode(body).length <= 60000);
      fetch(COLLECTOR_URL + '/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        keepalive: fitsKeepalive
      }).catch(function () { /* raid not running, events still live in IDB */ });
    } catch (e) { /* ignore */ }
  }

  return {
    init: init,
    getStats: getStats,
    onStatsChanged: onStatsChanged,
    clearAll: clearAll,
    incrementStats: incrementStats,
    startSession: startSession,
    getDailyTime: getDailyTime,
    logEvent: logEvent,
    mirrorEvent: mirrorEvent,
    flushMirror: flushMirror,
    setCollectorUrl: setCollectorUrl,
    getEvents: getEvents,
    countEvents: countEvents,
    clearEvents: clearEvents,
    pruneEvents: pruneEvents
  };
})();
