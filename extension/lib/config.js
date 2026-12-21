/* rai — Config (chrome.storage.local wrapper, per-platform) */
var RaiConfig = (function () {
  'use strict';

  var PREFIX = { x: 'xrai', youtube: 'ytrai' };

  var DEFAULTS = {
    x: {
      filterEnabled: true,
      model: 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp',
      modelConfigVersion: 1,
      confidenceThreshold: 0.7,
      contentFilter: 'posts-only',
      hideMethod: 'remove',
      configVersion: 3,
      maxModelCallsPerMinute: 100,
      hopNudge: true,
      threadContext: true,
      hideDiscoverMore: true,
      harvestOnly: false,
      netTapHarvest: false,
      accountTag: '',
      collectorUrl: 'http://127.0.0.1:11435'
    },
    youtube: {
      filterEnabled: true,
      configVersion: 2,
      model: 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp',
      modelConfigVersion: 1,
      confidenceThreshold: 0.6,
      keepMotivational: true,
      hideMethod: 'blur',
      maxModelCallsPerMinute: 120,
      hopNudge: true,
      collectorUrl: 'http://127.0.0.1:11435'
    }
  };

  var cache = {};
  var listeners = {};

  function notify(platform) {
    var snapshot = Object.assign({}, cache[platform] || defaultsFor(platform));
    (listeners[platform] || []).forEach(function (listener) {
      try { listener(snapshot); } catch (e) { /* config saved even if a listener fails */ }
    });
  }

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
    try { chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local') return;
      Object.keys(PREFIX).forEach(function (platform) {
        var change = changes[keyFor(platform)];
        if (!change) return;
        cache[platform] = Object.assign({}, defaultsFor(platform), change.newValue || {});
        notify(platform);
      });
    }); } catch (e) { /* An extension reload invalidates old tabs. */ }
  }

  function keyFor(platform) {
    return (PREFIX[platform] || 'xrai') + '_config';
  }

  function defaultsFor(platform) {
    return DEFAULTS[platform] || DEFAULTS.x;
  }

  function hasStorage() {
    return typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
  }

  function safeGet(key, cb) {
    try {
      chrome.storage.local.get(key, cb);
    } catch (e) {
      cb({});
    }
  }

  function safeSet(obj, cb) {
    try {
      chrome.storage.local.set(obj, function () { if (cb) cb(); });
    } catch (e) {
      if (cb) cb();
    }
  }

  function getConfig(platform) {
    platform = platform || 'x';
    return new Promise(function (resolve) {
      if (cache[platform]) { resolve(Object.assign({}, cache[platform])); return; }
      if (hasStorage()) {
        safeGet(keyFor(platform), function (result) {
          var stored = result[keyFor(platform)] || {};
          var changed = false;
          if (platform === 'x' && !stored.configVersion && stored.hideMethod === 'blur') {
            stored.hideMethod = 'remove';
            stored.configVersion = 2;
            changed = true;
          }
          if (platform === 'youtube' && (stored.configVersion || 0) < 2 &&
              (!stored.model || stored.model === 'gemma2:2b')) {
            stored.model = defaultsFor(platform).model;
            changed = true;
          }
          if ((stored.modelConfigVersion || 0) < 1) {
            if (!stored.model || stored.model === 'dhiltgen/gemma4:e2b-mlx-bf16') {
              stored.model = defaultsFor(platform).model;
            }
            stored.modelConfigVersion = 1;
            changed = true;
          }
          var currentVersion = defaultsFor(platform).configVersion || 0;
          if ((stored.configVersion || 0) < currentVersion) {
            stored.configVersion = currentVersion;
            changed = true;
          }
          if (changed) {
            var migrated = {};
            migrated[keyFor(platform)] = stored;
            safeSet(migrated);
          }
          cache[platform] = Object.assign({}, defaultsFor(platform), stored);
          resolve(Object.assign({}, cache[platform]));
        });
      } else {
        cache[platform] = Object.assign({}, defaultsFor(platform));
        resolve(Object.assign({}, cache[platform]));
      }
    });
  }

  function saveConfig(platform, partial) {
    platform = platform || 'x';
    return new Promise(function (resolve) {
      cache[platform] = Object.assign({}, cache[platform] || defaultsFor(platform), partial);
      if (hasStorage()) {
        var obj = {};
        obj[keyFor(platform)] = cache[platform];
        safeSet(obj, function () {
          notify(platform);
          resolve(Object.assign({}, cache[platform]));
        });
      } else {
        notify(platform);
        resolve(Object.assign({}, cache[platform]));
      }
    });
  }

  function resetConfig(platform) {
    platform = platform || 'x';
    cache[platform] = null;
    return new Promise(function (resolve) {
      function toDefaults() {
        cache[platform] = Object.assign({}, defaultsFor(platform));
        notify(platform);
        resolve(Object.assign({}, cache[platform]));
      }
      if (hasStorage()) {
        try {
          chrome.storage.local.remove(keyFor(platform), toDefaults);
        } catch (e) {
          toDefaults();
        }
      } else {
        toDefaults();
      }
    });
  }

  function onChanged(platform, listener) {
    platform = platform || 'x';
    if (typeof listener !== 'function') return function () {};
    if (!listeners[platform]) listeners[platform] = [];
    listeners[platform].push(listener);
    return function () {
      var index = listeners[platform].indexOf(listener);
      if (index !== -1) listeners[platform].splice(index, 1);
    };
  }

  return {
    DEFAULTS: DEFAULTS,
    getConfig: getConfig,
    saveConfig: saveConfig,
    resetConfig: resetConfig,
    onChanged: onChanged
  };
})();
