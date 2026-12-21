/* xrai — Passive Network JSON Tap (MAIN world, document_start, read-only) */
var XraiNetTap = (function () {
  'use strict';

  var MAX_RECENT = 2000;
  var MAX_DEPTH = 50;
  var recent = new Map();
  var pendingPull = [];

  // Subtrees in X GraphQL responses that never contain Tweet objects (saves 65-80% of object traversal)
  var DEAD_KEYS = {
    entities: 1,
    extended_entities: 1,
    clientEventInfo: 1,
    responseObjects: 1,
    sizes: 1,
    video_info: 1,
    features: 1,
    views: 1,
    ext_views: 1,
    edit_control: 1,
    unmention_data: 1,
    affiliates_highlighted_label: 1,
    professional: 1,
    tipjar_settings: 1,
    quick_promote_eligibility: 1
  };

  function isTargetUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return url.indexOf('/i/api/graphql/') !== -1 ||
      url.indexOf('/i/api/2/timeline/') !== -1 ||
      // 2026-12 frontend: api.x.com/graphql/<hash>/<Op> and /1.1/flow/timeline.json
      /\/\/api\.x\.com\/(?:graphql\/|1\.1\/flow\/timeline)/.test(url) ||
      /(?:Timeline|TweetDetail|TweetResultByRestId|UserTweets|SearchTimeline|Bookmarks|Likes)/.test(url);
  }

  function unwrapTweetNode(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.__typename === 'TweetWithVisibilityResults' && node.tweet && typeof node.tweet === 'object') {
      return node.tweet;
    }
    return node;
  }

  function readNoteTweetText(node) {
    var nt = node && node.note_tweet && node.note_tweet.note_tweet_results && node.note_tweet.note_tweet_results.result;
    if (nt && typeof nt.text === 'string' && nt.text.length > 0) return nt.text;
    return null;
  }

  function readTweetText(node) {
    var unwrapped = unwrapTweetNode(node);
    if (!unwrapped || unwrapped.__typename === 'User') return null;
    var noteText = readNoteTweetText(unwrapped);
    if (typeof noteText === 'string') return noteText;
    if (unwrapped.legacy && typeof unwrapped.legacy.full_text === 'string') {
      return unwrapped.legacy.full_text;
    }
    return null;
  }

  function readScreenName(node) {
    var userRes = node && node.core && node.core.user_results && node.core.user_results.result;
    if (userRes && typeof userRes === 'object') {
      if (userRes.legacy && typeof userRes.legacy.screen_name === 'string' && userRes.legacy.screen_name) {
        return userRes.legacy.screen_name;
      }
      if (userRes.core && typeof userRes.core.screen_name === 'string' && userRes.core.screen_name) {
        return userRes.core.screen_name;
      }
    }
    if (node && node.user && typeof node.user.screen_name === 'string' && node.user.screen_name) {
      return node.user.screen_name;
    }
    return null;
  }

  function extractSingleTweet(obj) {
    if (!obj || typeof obj !== 'object' || obj.__typename === 'User') return null;
    var id = obj.rest_id || (obj.legacy && obj.legacy.id_str) || null;
    if (!id || !/^\d+$/.test(String(id))) return null;

    var text = readTweetText(obj);
    if (typeof text !== 'string') return null;

    var author = readScreenName(obj);
    var quotedRaw = (obj.quoted_status_result && obj.quoted_status_result.result) ||
      (obj.legacy && obj.legacy.quoted_status) || null;
    var quotedNode = unwrapTweetNode(quotedRaw);
    var quotedText = quotedNode ? (readTweetText(quotedNode) || '') : '';
    var inReplyToStatusId = (obj.legacy && obj.legacy.in_reply_to_status_id_str)
      ? String(obj.legacy.in_reply_to_status_id_str)
      : null;

    var rec = {
      id: String(id),
      text: text,
      author: author,
      quotedText: quotedText,
      inReplyToStatusId: inReplyToStatusId
    };
    var metrics = readMetrics(obj);
    if (metrics) rec.metrics = metrics;
    var postedAt = obj.legacy && typeof obj.legacy.created_at === 'string' ? Date.parse(obj.legacy.created_at) : NaN;
    if (isFinite(postedAt)) rec.postedAt = new Date(postedAt).toISOString();
    return rec;
  }

  // Engagement counts X already sent with the tweet (read-only, no extra requests).
  function readMetrics(obj) {
    var legacy = obj && obj.legacy;
    if (!legacy || typeof legacy !== 'object') return null;
    var out = {};
    var map = { likes: 'favorite_count', reposts: 'retweet_count', replies: 'reply_count', quotes: 'quote_count', bookmarks: 'bookmark_count' };
    var any = false;
    for (var k in map) {
      var v = legacy[map[k]];
      if (typeof v === 'number' && isFinite(v)) { out[k] = v; any = true; }
    }
    var views = obj.views && obj.views.count;
    if (views !== undefined && views !== null && /^\d+$/.test(String(views))) { out.views = Number(views); any = true; }
    return any ? out : null;
  }

  function mergeTweetRecord(prev, next) {
    if (!prev) return next;
    return {
      id: next.id,
      text: (next.text && next.text.length >= (prev.text || '').length) ? next.text : (prev.text || ''),
      author: next.author || prev.author || null,
      quotedText: (next.quotedText && next.quotedText.length >= (prev.quotedText || '').length)
        ? next.quotedText
        : (prev.quotedText || ''),
      inReplyToStatusId: next.inReplyToStatusId || prev.inReplyToStatusId || null,
      metrics: next.metrics || prev.metrics || undefined,
      postedAt: next.postedAt || prev.postedAt || undefined
    };
  }

  function extractTweetsFromPayload(payload) {
    var isString = typeof payload === 'string';
    if (isString) {
      if (payload.length < 20 || (payload.indexOf('full_text') === -1 && payload.indexOf('note_tweet') === -1)) {
        return [];
      }
    } else if (!payload || typeof payload !== 'object') {
      return [];
    }

    var byId = new Map();
    // Fresh JSON.parse output is a strict tree (zero cycles); only guard live object inputs.
    var visited = (!isString && typeof WeakSet === 'function') ? new WeakSet() : null;

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return;
      if (visited) {
        if (visited.has(node)) return;
        visited.add(node);
      }

      if (Array.isArray(node)) {
        for (var i = 0, len = node.length; i < len; i++) {
          var el = node[i];
          if (el && typeof el === 'object') walk(el, depth + 1);
        }
        return;
      }

      if (node.__typename === 'User') return;

      if (node.rest_id !== undefined || (node.legacy && node.legacy.id_str !== undefined)) {
        var extracted = extractSingleTweet(node);
        if (extracted) {
          byId.set(extracted.id, mergeTweetRecord(byId.get(extracted.id), extracted));
        }
      }

      for (var key in node) {
        if (DEAD_KEYS[key] === 1) continue;
        var val = node[key];
        if (val && typeof val === 'object') {
          walk(val, depth + 1);
        }
      }
    }

    try {
      var parsed = isString ? JSON.parse(payload) : payload;
      walk(parsed, 0);
    } catch (e) {
      return [];
    }

    return Array.from(byId.values());
  }

  function rememberBatch(batch) {
    for (var i = 0; i < batch.length; i++) {
      var item = batch[i];
      if (recent.has(item.id)) recent.delete(item.id);
      recent.set(item.id, mergeTweetRecord(recent.get(item.id), item));
      while (recent.size > MAX_RECENT) {
        recent.delete(recent.keys().next().value);
      }
    }
  }

  function emitBatch(win, batch) {
    if (!batch || !batch.length || !win || typeof win.dispatchEvent !== 'function') return;
    rememberBatch(batch);
    pendingPull = batch;
    try {
      // Primitive string detail crosses Chrome MAIN -> ISOLATED worlds with zero DOM attribute mutations.
      win.dispatchEvent(new CustomEvent('xrai-net-tweets-json', { detail: JSON.stringify(batch) }));
    } catch (e) { /* silent */ }
    try {
      win.dispatchEvent(new CustomEvent('xrai-net-tweets', { detail: batch }));
    } catch (e) { /* never disrupt page execution */ }
  }

  function handlePayload(win, raw) {
    try {
      var batch = extractTweetsFromPayload(raw);
      if (batch.length > 0) emitBatch(win, batch);
    } catch (e) { /* silent */ }
  }

  function installBridgeListeners(win) {
    if (!win || typeof win.addEventListener !== 'function' || win.__xraiNetTapBridge) return;
    try {
      Object.defineProperty(win, '__xraiNetTapBridge', { value: true, configurable: true });
    } catch (e) {
      win.__xraiNetTapBridge = true;
    }

    // Isolated-world fallback when Chrome nulls cross-world CustomEvent.detail
    win.addEventListener('xrai-net-tap-pull', function () {
      try {
        var root = win.document && win.document.documentElement;
        if (root && pendingPull && pendingPull.length) {
          root.setAttribute('data-xrai-net-pull', JSON.stringify(pendingPull));
        }
      } catch (e) { /* silent */ }
    });

    // Replay early document_start captures when detector.js finishes loading at document_idle
    win.addEventListener('xrai-net-tap-sync', function () {
      try {
        if (recent.size > 0) {
          var snapshot = Array.from(recent.values());
          pendingPull = snapshot;
          win.dispatchEvent(new CustomEvent('xrai-net-tweets-json', { detail: JSON.stringify(snapshot) }));
          win.dispatchEvent(new CustomEvent('xrai-net-tweets', { detail: snapshot }));
        }
      } catch (e) { /* silent */ }
    });
  }

  function installHistoryTap(win) {
    try {
      var hist = win && win.history;
      if (!hist || hist._xraiHistoryTapped) return;
      var emitNav = function () {
        try { win.dispatchEvent(new CustomEvent('xrai-location-change')); } catch (e) { /* silent */ }
      };
      if (typeof hist.pushState === 'function') {
        var origPush = hist.pushState;
        hist.pushState = function () {
          var ret = origPush.apply(this, arguments);
          emitNav();
          return ret;
        };
      }
      if (typeof hist.replaceState === 'function') {
        var origReplace = hist.replaceState;
        hist.replaceState = function () {
          var ret = origReplace.apply(this, arguments);
          emitNav();
          return ret;
        };
      }
      hist._xraiHistoryTapped = true;
    } catch (e) { /* silent */ }
  }

  function install(win) {
    win = win || (typeof window !== 'undefined' ? window : null);
    if (!win) return;

    installBridgeListeners(win);
    installHistoryTap(win);

    // 1. Passively wrap window.fetch
    try {
      if (typeof win.fetch === 'function' && !win.fetch._xraiNetTapped) {
        var origFetch = win.fetch;
        var wrappedFetch = function (input) {
          var url = '';
          try {
            url = typeof input === 'string'
              ? input
              : (input && typeof input.url === 'string' ? input.url : '');
          } catch (e) { url = ''; }

          var responsePromise = origFetch.apply(this, arguments);
          if (url && isTargetUrl(url) && responsePromise && typeof responsePromise.then === 'function') {
            responsePromise.then(function (res) {
              try {
                if (res && typeof res.clone === 'function') {
                  res.clone().text().then(function (bodyText) {
                    if (bodyText) handlePayload(win, bodyText);
                  }).catch(function () {});
                }
              } catch (e) { /* never throw */ }
            }).catch(function () {});
          }
          return responsePromise;
        };
        wrappedFetch._xraiNetTapped = true;
        win.fetch = wrappedFetch;
      }
    } catch (e) { /* silent */ }

    // 2. Passively wrap XMLHttpRequest.prototype
    try {
      var XHR = win.XMLHttpRequest || (typeof XMLHttpRequest !== 'undefined' ? XMLHttpRequest : null);
      if (XHR && XHR.prototype) {
        if (typeof XHR.prototype.open === 'function' && !XHR.prototype.open._xraiNetTapped) {
          var origOpen = XHR.prototype.open;
          var wrappedOpen = function (method, url) {
            try {
              this._xraiTapUrl = typeof url === 'string' ? url : (url ? String(url) : '');
            } catch (e) { /* silent */ }
            return origOpen.apply(this, arguments);
          };
          wrappedOpen._xraiNetTapped = true;
          XHR.prototype.open = wrappedOpen;
        }

        if (typeof XHR.prototype.send === 'function' && !XHR.prototype.send._xraiNetTapped) {
          var origSend = XHR.prototype.send;
          var wrappedSend = function () {
            try {
              var xhr = this;
              if (xhr._xraiTapUrl && isTargetUrl(xhr._xraiTapUrl) && typeof xhr.addEventListener === 'function') {
                xhr.addEventListener('load', function () {
                  try {
                    var rType = xhr.responseType;
                    if (!rType || rType === 'text') {
                      if (typeof xhr.responseText === 'string' && xhr.responseText) {
                        handlePayload(win, xhr.responseText);
                      }
                    } else if (rType === 'json' && xhr.response && typeof xhr.response === 'object') {
                      handlePayload(win, xhr.response);
                    }
                  } catch (e) { /* silent */ }
                });
              }
            } catch (e) { /* silent */ }
            return origSend.apply(this, arguments);
          };
          wrappedSend._xraiNetTapped = true;
          XHR.prototype.send = wrappedSend;
        }
      }
    } catch (e) { /* silent */ }
  }

  install(typeof window !== 'undefined' ? window : null);

  return {
    isTargetUrl: isTargetUrl,
    extractTweetsFromPayload: extractTweetsFromPayload,
    install: install
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = XraiNetTap;
}
