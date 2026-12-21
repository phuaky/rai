/* rai — Service Worker (thin router to local raid daemon + hops + stats + site blocker) */

if (typeof importScripts === 'function') {
  importScripts('/lib/hops.js', '/lib/site-blocker.js', '/background/site-blocker.js');
  RaiSiteBlockerWorker.start();
}

var DEFAULT_RAID_URL = 'http://127.0.0.1:11435';
var DEFAULT_MODEL = {
  x: 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp',
  youtube: 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp'
};
var CONFIG_KEY = { x: 'xrai_config', youtube: 'ytrai_config' };
var RAID_TIMEOUT_MS = 15000;

var _workerConfigCache = Object.create(null);
var _workerConfigWatched = false;

function _ensureWorkerConfigWatcher() {
  if (_workerConfigWatched) return true;
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return false;
  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local' || !changes) return;
      if (changes[CONFIG_KEY.x]) delete _workerConfigCache.x;
      if (changes[CONFIG_KEY.youtube]) delete _workerConfigCache.youtube;
    });
    _workerConfigWatched = true;
    return true;
  } catch (e) {
    return false;
  }
}

function getConfig(platform) {
  var normPlat = platform === 'youtube' ? 'youtube' : 'x';
  var key = CONFIG_KEY[normPlat] || CONFIG_KEY.x;
  var def = DEFAULT_MODEL[normPlat] || DEFAULT_MODEL.x;
  var canCache = _ensureWorkerConfigWatcher();
  if (canCache && _workerConfigCache[normPlat]) {
    return Promise.resolve(_workerConfigCache[normPlat]);
  }
  return new Promise(function (resolve) {
    chrome.storage.local.get(key, function (result) {
      var cfg = (result && result[key]) || {};
      var resolved = {
        raidUrl: String(cfg.collectorUrl || cfg.raidUrl || DEFAULT_RAID_URL).replace(/\/+$/, ''),
        model: cfg.model || def
      };
      if (canCache) _workerConfigCache[normPlat] = resolved;
      resolve(resolved);
    });
  });
}

// === Direct raid HTTP calls (single hop, zero Ollama CORS) ===

function checkHealth(raidUrl, model) {
  var qs = '?ollama=1&model=' + encodeURIComponent(model || '');
  return fetch(raidUrl + '/health' + qs, {
    method: 'GET',
    signal: AbortSignal.timeout(4000)
  })
    .then(function (r) {
      if (!r.ok) throw new Error('raid health HTTP ' + r.status);
      return r.json();
    })
    .then(function (data) {
      var ollama = (data && data.ollama) || {};
      return {
        available: true,
        classify: ollama.classify === true,
        models: Array.isArray(ollama.models) ? ollama.models : []
      };
    })
    .catch(function (e) {
      return {
        available: false,
        classify: false,
        models: [],
        postError: (e && e.message) || 'raid unreachable'
      };
    });
}

function classifyViaRaid(platform, msg, cfg) {
  var body = {
    platform: platform,
    id: msg.id || msg.tweetId || msg.videoId || '',
    text: msg.text || '',
    author: msg.author || '',
    channel: msg.channel || '',
    mediaType: msg.mediaType || 'text',
    model: cfg.model
  };
  if (msg.url) body.url = msg.url;
  if (platform === 'youtube') body.title = msg.title || msg.text || '';

  return fetch(cfg.raidUrl + '/v1/decide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(RAID_TIMEOUT_MS),
    body: JSON.stringify(body)
  })
    .then(function (r) {
      if (!r.ok) throw new Error('raid decide HTTP ' + r.status);
      return r.json();
    })
    .then(function (data) {
      if (!data || data._error || data.error) throw new Error((data && data.error) || 'raid decide error');
      return data;
    })
    .catch(function () {
      return platform === 'youtube'
        ? { category: 'useful', confidence: 0, reason: 'classification unavailable', _error: true }
        : { prediction: 'noise', confidence: 0.5, _error: true };
    });
}

function classifyThreadViaRaid(msg, cfg) {
  return fetch(cfg.raidUrl + '/v1/thread', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ root: msg.root, replies: msg.replies, model: cfg.model })
  })
    .then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) throw new Error((data && data.error) || ('raid thread HTTP ' + r.status));
        return data;
      });
    })
    .catch(function (error) {
      return { error: String((error && error.message) || error || 'thread selection failed').substring(0, 200) };
    });
}

function listModelsViaRaid(raidUrl) {
  return fetch(raidUrl + '/v1/models', { signal: AbortSignal.timeout(4000) })
    .then(function (r) { return r.ok ? r.json() : { models: [] }; })
    .then(function (data) { return Array.isArray(data && data.models) ? data.models : []; })
    .catch(function () { return []; });
}

// === Hop detection — cross-platform (X ↔ YouTube) doom-loop nudge ===
var HOP_KEY = 'rai_hop_state';
var _hopChain = Promise.resolve();

function handleHopMessage(msg, sendResponse) {
  _hopChain = _hopChain.then(function () {
    return new Promise(function (resolve) {
      chrome.storage.local.get(HOP_KEY, function (r) {
        var state = (r && r[HOP_KEY]) || RaiHops.emptyState();
        var out;
        if (msg.action === 'hopSnooze') {
          state = RaiHops.snooze(state, msg.untilTs || (Date.now() + RaiHops.SNOOZE_MS));
          out = { ok: true };
        } else {
          var res = RaiHops.evaluate(
            state,
            { p: msg.platform === 'youtube' ? 'youtube' : 'x', e: msg.event === 'load' ? 'load' : 'vis' },
            Date.now(),
            msg.enabled !== false
          );
          state = res.state;
          out = { nudge: res.nudge, churn: res.churn, spanMs: res.spanMs };
        }
        var obj = {};
        obj[HOP_KEY] = state;
        chrome.storage.local.set(obj, function () {
          sendResponse(out);
          resolve();
        });
      });
    });
  }).catch(function () {
    try { sendResponse({ nudge: false }); } catch (e) { /* already responded */ }
  });
}

// === Stats + daily-time accumulators — worker is the single writer ===
var MEM_PREFIX = { x: 'xrai', youtube: 'ytrai' };
var _memChain = Promise.resolve();

function enqueueMemWrite(fn) { _memChain = _memChain.then(fn, fn); }

function localDateStr() {
  var d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function handleStatsDelta(msg, sendResponse) {
  enqueueMemWrite(function () {
    return new Promise(function (resolve) {
      var key = (MEM_PREFIX[msg.platform] || 'xrai') + '_stats_totals';
      var historyKey = (MEM_PREFIX[msg.platform] || 'xrai') + '_daily_stats';
      chrome.storage.local.get([key, historyKey], function (r) {
        var s = (r && r[key]) || { total: 0, kept: 0, hidden: 0 };
        if (s.signal !== undefined && s.kept === undefined) {
          s.kept = s.signal;
          s.hidden = s.noise || 0;
        }
        var d = msg.delta || {};
        var date = localDateStr();
        var t = (s.today && s.today.date === date) ? s.today : { total: 0, kept: 0, hidden: 0 };
        var obj = {};
        obj[key] = {
          total: (s.total || 0) + (d.total || 0),
          kept: (s.kept || 0) + (d.kept || 0),
          hidden: (s.hidden || 0) + (d.hidden || 0),
          today: {
            date: date,
            total: (t.total || 0) + (d.total || 0),
            kept: (t.kept || 0) + (d.kept || 0),
            hidden: (t.hidden || 0) + (d.hidden || 0)
          }
        };
        var history = r[historyKey] || {};
        if (s.today && s.today.date && !history[s.today.date]) history[s.today.date] = s.today;
        history[date] = obj[key].today;
        obj[historyKey] = history;
        chrome.storage.local.set(obj, function () {
          var err = chrome.runtime.lastError;
          try { sendResponse(err ? { ok: false } : { ok: true }); } catch (e) { /* port closed */ }
          resolve();
        });
      });
    });
  });
}

function handleTimeDelta(msg, sendResponse) {
  enqueueMemWrite(function () {
    return new Promise(function (resolve) {
      var key = (MEM_PREFIX[msg.platform] || 'xrai') + '_daily_time';
      var historyKey = (MEM_PREFIX[msg.platform] || 'xrai') + '_time_history';
      chrome.storage.local.get([key, historyKey], function (r) {
        var t = (r && r[key]) || {};
        var history = r[historyKey] || {};
        if (t.date && history[t.date] === undefined) history[t.date] = t.seconds || 0;
        var date = /^\d{4}-\d{2}-\d{2}$/.test(msg.date) ? msg.date : localDateStr();
        var seconds = Number.isFinite(msg.seconds) ? Math.max(0, msg.seconds) : 0;
        history[date] = (history[date] || 0) + seconds;
        var obj = {};
        obj[historyKey] = history;
        obj[key] = !t.date || date >= t.date ? { date: date, seconds: history[date] } : t;
        chrome.storage.local.set(obj, function () {
          var err = chrome.runtime.lastError;
          try { sendResponse(err ? { ok: false } : { ok: true }); } catch (e) { /* port closed */ }
          resolve();
        });
      });
    });
  });
}

function handleTrendBackfill(msg, sendResponse) {
  enqueueMemWrite(function () {
    return new Promise(function (resolve) {
      var key = (MEM_PREFIX[msg.platform] || 'xrai') + '_log_history';
      chrome.storage.local.get(key, function (r) {
        var history = r[key] || {};
        Object.keys(msg.days || {}).forEach(function (date) {
          var day = msg.days[date];
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !day ||
              !['total', 'kept', 'hidden'].every(function (k) { return Number.isSafeInteger(day[k]) && day[k] >= 0; }) ||
              day.total !== day.kept + day.hidden) return;
          if (!history[date] || day.total > history[date].total) history[date] = day;
        });
        chrome.storage.local.set({ [key]: history }, function () {
          var err = chrome.runtime.lastError;
          try { sendResponse({ ok: !err }); } catch (e) { /* port closed */ }
          resolve();
        });
      });
    });
  });
}

// === Message router ===
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || !msg.action) return false;
  if (typeof msg.action === 'string' && msg.action.indexOf('siteBlocker:') === 0) {
    return RaiSiteBlockerWorker.handleMessage(msg, sender, sendResponse);
  }
  if (msg.action === 'openTrends') {
    chrome.tabs.create({ url: chrome.runtime.getURL('trends/index.html') });
    sendResponse({ ok: true });
    return false;
  }
  if (msg.action === 'trendBackfill') { handleTrendBackfill(msg, sendResponse); return true; }
  if (msg.action === 'hopVisit' || msg.action === 'hopSnooze') { handleHopMessage(msg, sendResponse); return true; }
  if (msg.action === 'statsDelta') { handleStatsDelta(msg, sendResponse); return true; }
  if (msg.action === 'timeDelta') { handleTimeDelta(msg, sendResponse); return true; }

  var platform = msg.platform || 'x';
  getConfig(platform).then(function (cfg) {
    switch (msg.action) {
      case 'checkHealth':
        checkHealth(cfg.raidUrl, cfg.model).then(sendResponse);
        break;
      case 'classify':
        classifyViaRaid(platform, msg, cfg).then(sendResponse);
        break;
      case 'classifyThread':
        classifyThreadViaRaid(msg, cfg).then(sendResponse);
        break;
      case 'listModels':
        listModelsViaRaid(cfg.raidUrl).then(function (models) { sendResponse({ models: models }); });
        break;
      default:
        sendResponse({ error: 'Unknown action' });
    }
  });

  return true;
});
