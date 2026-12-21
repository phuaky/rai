/* rai — Classifier (concurrent queue with result cache, platform-agnostic) */
var RaiClassifier = (function () {
  'use strict';

  // The local model is throughput-serial in practice. On fresh live tweets,
  // 1/2/3 in flight delivered 1.15/1.22/1.23 tweets per second, while p50
  // latency grew from 880ms to 1660ms to 2431ms. Keep one request in flight
  // so the first visible card resolves quickly instead of sitting behind a
  // model-internal queue.
  var MAX_CONCURRENT = 1;
  var MAX_CALLS_PER_MINUTE = 100;
  var SESSION_CACHE_MAX = 1500;
  var SESSION_FLUSH_DELAY_MS = 20;
  var _platform = 'x';

  var resultCache = {};    // id -> result object (whatever the worker returned + source)
  var cacheOrder = [];     // FIFO/LRU eviction ring for session persistence
  var _sessionHydratedFor = null;
  var _sessionHydratePromise = null;
  var _sessionFlushTimer = null;
  var paused = false;
  var generation = 0;
  var queue = [];          // { id, payload, cb }
  var activeCount = 0;
  var callTimestamps = [];

  function _sessionKey(plat) {
    return 'rai_verdict_cache_' + (plat || _platform || 'x');
  }

  function _hasSessionStorage() {
    try {
      return typeof chrome !== 'undefined' && !!(chrome && chrome.storage && chrome.storage.session);
    } catch (e) {
      return false;
    }
  }

  function _compactForSession(result) {
    if (!result || result.source === 'error' || result._error) return null;
    var out = {};
    if (result.prediction !== undefined) out.prediction = result.prediction;
    if (result.category !== undefined) out.category = result.category;
    if (result.verdict !== undefined) out.verdict = result.verdict;
    if (result.confidence !== undefined) out.confidence = result.confidence;
    if (result.reason !== undefined) out.reason = result.reason;
    if (result.source !== undefined) out.source = result.source;
    if (result._model !== undefined) out._model = result._model;
    return out;
  }

  function _scheduleSessionFlush() {
    if (!_hasSessionStorage() || _sessionFlushTimer) return;
    _sessionFlushTimer = setTimeout(function () {
      _sessionFlushTimer = null;
      if (!_hasSessionStorage()) return;
      try {
        var entries = [];
        for (var i = Math.max(0, cacheOrder.length - SESSION_CACHE_MAX); i < cacheOrder.length; i++) {
          var id = cacheOrder[i];
          var c = _compactForSession(resultCache[id]);
          if (c) entries.push([id, c]);
        }
        if (cacheOrder.length > SESSION_CACHE_MAX * 2) {
          cacheOrder = entries.map(function (pair) { return pair[0]; });
        }
        var payload = {};
        payload[_sessionKey(_platform)] = entries;
        chrome.storage.session.set(payload, function () {});
      } catch (e) { /* extension reloaded or session storage unavailable */ }
    }, SESSION_FLUSH_DELAY_MS);
    if (_sessionFlushTimer && typeof _sessionFlushTimer.unref === 'function') {
      _sessionFlushTimer.unref();
    }
  }

  function _ensureSessionHydrated() {
    if (!_hasSessionStorage()) return null;
    if (_sessionHydratedFor === _platform) return _sessionHydratePromise;
    var targetPlat = _platform;
    _sessionHydratedFor = targetPlat;
    var key = _sessionKey(targetPlat);
    _sessionHydratePromise = new Promise(function (resolve) {
      try {
        chrome.storage.session.get(key, function (data) {
          try {
            var list = data && data[key];
            if (Array.isArray(list)) {
              for (var i = 0; i < list.length; i++) {
                var pair = list[i];
                if (!Array.isArray(pair) || !pair[0] || !pair[1]) continue;
                var id = pair[0];
                if (!resultCache[id]) {
                  resultCache[id] = pair[1];
                  cacheOrder.push(id);
                }
              }
            }
          } catch (e) { /* ignore malformed session entry */ }
          if (_sessionHydratedFor === targetPlat) _sessionHydratePromise = null;
          resolve();
        });
      } catch (e) {
        if (_sessionHydratedFor === targetPlat) _sessionHydratePromise = null;
        resolve();
      }
    });
    return _sessionHydratePromise;
  }

  // Activity feed for the status pill/panel: fires a snapshot on every queue
  // transition. `current` is the most recently dispatched, still-unresolved
  // item (with MAX_CONCURRENT>1 it is ONE of the items in flight — good
  // enough for the pill; `active` carries the true in-flight count).
  var _activityCb = null;
  var _activeItem = null;

  function onActivity(cb) { _activityCb = cb; }

  function notifyActivity() {
    if (!_activityCb) return;
    try {
      _activityCb({
        current: _activeItem ? {
          id: _activeItem.id,
          text: (_activeItem.payload && _activeItem.payload.text) || '',
          author: (_activeItem.payload && _activeItem.payload.author) || '',
          channel: (_activeItem.payload && _activeItem.payload.channel) || ''
        } : null,
        active: activeCount,
        queued: queue.length
      });
    } catch (e) { /* listener error, keep classifying */ }
  }

  function configure(cfg) {
    if (!cfg) return;
    if (cfg.maxModelCallsPerMinute) MAX_CALLS_PER_MINUTE = cfg.maxModelCallsPerMinute;
    if (cfg.platform && cfg.platform !== _platform) {
      _platform = cfg.platform;
      _sessionHydratedFor = null;
    } else if (cfg.platform) {
      _platform = cfg.platform;
    }
    _ensureSessionHydrated();
  }

  function checkCache(id) {
    return resultCache[id] || null;
  }

  function cacheResult(id, result) {
    if (!resultCache[id]) cacheOrder.push(id);
    resultCache[id] = result;
    if (result && result.source !== 'error' && !result._error) {
      _scheduleSessionFlush();
    }
  }

  function clearCache(id) {
    if (id) {
      delete resultCache[id];
    } else {
      resultCache = {};
      cacheOrder = [];
      if (_hasSessionStorage()) {
        try { chrome.storage.session.remove(_sessionKey(_platform), function () {}); } catch (e) { /* ignore */ }
      }
    }
  }

  function isRateLimited() {
    var now = Date.now();
    callTimestamps = callTimestamps.filter(function (t) { return now - t < 60000; });
    return callTimestamps.length >= MAX_CALLS_PER_MINUTE;
  }

  // payload: platform-specific object forwarded to the worker.
  //   X       -> { text, mediaType, author }
  //   youtube -> { text (title), channel }
  function setPaused(value) {
    paused = value;
    generation++;
    queue = [];
    notifyActivity();
  }

  function classify(id, payload, cb) {
    if (paused) return;
    var cached = checkCache(id);
    if (cached) {
      if (cb) cb(cached);
      return;
    }
    var hydrating = _sessionHydratePromise || (_sessionHydratedFor !== _platform ? _ensureSessionHydrated() : null);
    if (hydrating) {
      var snapGen = generation;
      hydrating.then(function () {
        if (paused || snapGen !== generation) return;
        var afterHydrate = checkCache(id);
        if (afterHydrate) {
          if (cb) cb(afterHydrate);
          return;
        }
        queue.push({ id: id, payload: payload || {}, cb: cb, generation: generation });
        notifyActivity();
        drain();
      });
      return;
    }
    queue.push({ id: id, payload: payload || {}, cb: cb, generation: generation });
    notifyActivity();
    drain();
  }

  function drain() {
    while (!paused && queue.length > 0 && activeCount < MAX_CONCURRENT && !isRateLimited()) {
      send(queue.shift());
    }
    if (queue.length > 0 && isRateLimited()) {
      setTimeout(drain, 3000);
    }
  }

  function send(item) {
    activeCount++;
    callTimestamps.push(Date.now());

    if (!chrome.runtime || !chrome.runtime.id) {
      // Extension context invalidated (reload). Fail open so the caller can
      // clear the pending blur instead of leaving the card stuck forever.
      activeCount--;
      notifyActivity();
      if (item.cb) item.cb({ source: 'error' });
      return;
    }

    _activeItem = item;
    notifyActivity();

    var base = { action: 'classify', platform: _platform, id: item.id };
    var msg = Object.assign(base, item.payload);

    chrome.runtime.sendMessage(msg, function (response) {
      activeCount--;
      if (_activeItem === item) _activeItem = null;
      notifyActivity();

      var result;
      if (chrome.runtime.lastError || !response) {
        result = { source: 'error' };
      } else {
        result = Object.assign({ source: 'model' }, response);
      }
      cacheResult(item.id, result);

      try {
        console.log('[rai] OLLAMA | ' + _platform + ' | id:' + item.id + ' | ' +
          (result.prediction || result.category || result.verdict || result.source) +
          (result.confidence !== undefined ? ' (' + result.confidence + ')' : '') +
          ' | ' + ((item.payload && item.payload.text) || '').substring(0, 70));
      } catch (e) { /* logging is best-effort */ }

      if (!paused && item.generation === generation && item.cb) item.cb(result);
      drain();
    });
  }

  return {
    setPaused: setPaused,
    configure: configure,
    checkCache: checkCache,
    cacheResult: cacheResult,
    clearCache: clearCache,
    classify: classify,
    onActivity: onActivity
  };
})();
