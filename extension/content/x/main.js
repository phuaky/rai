/* xrai — X/Twitter Orchestrator (flat pipeline, every tweet gets a decision) */
var XraiMain = (function () {
  'use strict';

  var PLATFORM = 'x';
  var config = null;
  var backendAvailable = false;
  var offHomeLogged = Object.create(null);
  var loggedFeed = new Set();
  var countedFeed = new Set();
  var inFlight = Object.create(null);
  var MAX_HARVEST_SEEN = 5000;
  var harvestedLens = new Map();

  function sanitizeAccountTag(raw) {
    return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
  }

  function isHarvestActive(cfg) {
    return Boolean(cfg && cfg.filterEnabled !== false && (cfg.harvestOnly === true || cfg.netTapHarvest === true));
  }

  var DOM_METRIC_KEYS = { reply: 'replies', replies: 'replies', repost: 'reposts', reposts: 'reposts',
    like: 'likes', likes: 'likes', bookmark: 'bookmarks', bookmarks: 'bookmarks', view: 'views', views: 'views', quote: 'quotes', quotes: 'quotes' };

  function readDomMetrics(el) {
    var out = { metrics: null, postedAt: null };
    if (!el || typeof el.querySelector !== 'function') return out;
    try {
      var group = el.querySelector('[role="group"][aria-label]');
      var label = group ? group.getAttribute('aria-label') || '' : '';
      var re = /([\d,]+)\s+([a-z]+)/gi;
      var m;
      var metrics = {};
      var any = false;
      while ((m = re.exec(label)) !== null) {
        var key = DOM_METRIC_KEYS[m[2].toLowerCase()];
        if (!key) continue;
        metrics[key] = Number(m[1].replace(/,/g, ''));
        any = true;
      }
      if (any) out.metrics = metrics;
      var time = el.querySelector('time[datetime]');
      var dt = time ? Date.parse(time.getAttribute('datetime')) : NaN;
      if (isFinite(dt)) out.postedAt = new Date(dt).toISOString();
    } catch (e) { /* silent */ }
    return out;
  }

  function domHarvestItem(el, data) {
    var dom = readDomMetrics(el);
    return {
      id: data.id,
      author: data.author,
      text: data.text,
      quotedText: data.quotedText,
      cardText: data.cardText,
      metrics: dom.metrics,
      postedAt: dom.postedAt
    };
  }

  function recordHarvestTweet(item, via, deferIndicator) {
    if (!isHarvestActive(config) || !item || !item.id) return 0;
    var id = String(item.id).trim();
    if (!id) return 0;
    var acct = sanitizeAccountTag(config.accountTag) || 'main';
    var combined = buildEnrichedText({
      text: item.text || '',
      quotedText: item.quotedText || '',
      cardText: item.cardText || ''
    }).trim();
    if (!combined) return 0;

    var key = acct + ':' + id;
    var prevLen = harvestedLens.get(key);
    if (prevLen !== undefined && combined.length <= prevLen) return 0;
    if (prevLen !== undefined) harvestedLens.delete(key);
    harvestedLens.set(key, combined.length);
    while (harvestedLens.size > MAX_HARVEST_SEEN) {
      harvestedLens.delete(harvestedLens.keys().next().value);
    }

    var record = {
      platform: 'x',
      kind: 'harvest',
      account: acct,
      surface: window.location.pathname,
      source: via || 'net-tap',
      tweetId: id,
      author: String(item.author || '').replace(/^@/, ''),
      text: combined,
      quotedText: item.quotedText || '',
      inReplyToStatusId: item.inReplyToStatusId || null,
      ts: Date.now()
    };
    if (item.metrics && typeof item.metrics === 'object') record.metrics = item.metrics;
    if (typeof item.postedAt === 'string' && item.postedAt) record.postedAt = item.postedAt;
    RaiMemory.logEvent(record);
    RaiMemory.mirrorEvent(record);
    var isNew = prevLen === undefined ? 1 : 0;
    if (isNew && !deferIndicator && typeof RaiIndicator !== 'undefined' && typeof RaiIndicator.incrementHarvested === 'function') {
      RaiIndicator.incrementHarvested(1);
    }
    return isNew;
  }

  function ingestHarvestBatch(batch) {
    if (!Array.isArray(batch) || !isHarvestActive(config)) return;
    var newlyAdded = 0;
    for (var i = 0; i < batch.length; i++) {
      newlyAdded += recordHarvestTweet(batch[i], 'net-tap', true);
    }
    if (newlyAdded > 0 && typeof RaiIndicator !== 'undefined' && typeof RaiIndicator.incrementHarvested === 'function') {
      RaiIndicator.incrementHarvested(newlyAdded);
    }
  }

  function installHarvestTapListener() {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    if (window._xraiHarvestJsonHandler) {
      window.removeEventListener('xrai-net-tweets-json', window._xraiHarvestJsonHandler);
    }
    if (window._xraiHarvestObjHandler) {
      window.removeEventListener('xrai-net-tweets', window._xraiHarvestObjHandler);
    }
    window._xraiHarvestJsonHandler = function (e) {
      try {
        var raw = e && e.detail;
        if (typeof raw === 'string' && raw) ingestHarvestBatch(JSON.parse(raw));
      } catch (err) { /* ignore malformed event */ }
    };
    window._xraiHarvestObjHandler = function (e) {
      try {
        var detail = e && e.detail;
        if (Array.isArray(detail)) ingestHarvestBatch(detail);
        else if (typeof detail === 'string' && detail) ingestHarvestBatch(JSON.parse(detail));
      } catch (err) { /* ignore malformed event */ }
    };
    window.addEventListener('xrai-net-tweets-json', window._xraiHarvestJsonHandler);
    window.addEventListener('xrai-net-tweets', window._xraiHarvestObjHandler);
  }

  function requestNetTapReplay() {
    if (!isHarvestActive(config)) return;
    try {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('xrai-net-tap-sync'));
      }
    } catch (e) { /* silent */ }
  }

  function current(data) { return !data._isCurrent || data._isCurrent(); }

  function classifyOnce(id, payload, callback) {
    if (inFlight[id]) { inFlight[id].push(callback); return; }
    var listeners = [callback];
    inFlight[id] = listeners;
    RaiClassifier.classify(id, payload, function (result) {
      if (inFlight[id] === listeners) delete inFlight[id];
      listeners.forEach(function (listener) {
        try { listener(result); } catch (error) { console.warn('[xrai] Decision handler failed:', error); }
      });
    });
  }

  function countFeed(data, kind) {
    if (countedFeed.has(data.id)) return;
    countedFeed.add(data.id);
    RaiMemory.incrementStats(kind);
    if (kind === 'hidden') RaiIndicator.incrementHidden();
    else RaiIndicator.incrementKept();
  }

  var pendingEls = Object.create(null);
  var markedId = null;
  var actText = null;

  function refreshActiveCard() {
    var cur = (actText && actText.current) || null;
    var id = cur && cur.id;
    if (markedId && markedId !== id) {
      var prev = pendingEls[markedId];
      if (prev) prev.removeAttribute('data-xrai-active');
    }
    markedId = id || null;
    if (id && pendingEls[id]) pendingEls[id].setAttribute('data-xrai-active', '1');
  }

  function trackPending(id, el) { if (id) pendingEls[id] = el; }

  function untrackPending(id) {
    if (!id) return;
    var el = pendingEls[id];
    if (el) el.removeAttribute('data-xrai-active');
    delete pendingEls[id];
    if (markedId === id) markedId = null;
  }

  function isHomeFeed() {
    var path = window.location.pathname;
    return path === '/' || path === '/home' || path.indexOf('/home/') === 0;
  }

  function directOpenStatusId() {
    var match = window.location.pathname.match(/^\/(?:[^/]+|i\/web)\/status\/(\d+)(?:\/|$)/);
    return match ? match[1] : null;
  }

  function isStatusRoute() { return directOpenStatusId() !== null; }

  // === Off-home status hygiene: hide X's "Discover more" recommendations ===
  var DISCOVER_HEADING_RE = /^(discover more|more posts|recommended posts|you might like)$/i;
  var discoverObserver = null;
  var discoverObserving = false;
  var discoverTimer = null;

  function updateDiscoverObserver() {
    var shouldObserve = isStatusRoute() && config && config.filterEnabled !== false && config.hideDiscoverMore !== false;
    if (!shouldObserve) {
      if (discoverObserver && discoverObserving) {
        discoverObserver.disconnect();
        discoverObserving = false;
      }
      return;
    }
    if (!discoverObserver && typeof MutationObserver === 'function') {
      discoverObserver = new MutationObserver(function () {
        if (isStatusRoute() && config && config.filterEnabled !== false && config.hideDiscoverMore !== false) {
          scheduleDiscoverSync();
        }
      });
    }
    if (discoverObserver && !discoverObserving && typeof document !== 'undefined' && document.body) {
      discoverObserver.observe(document.body, { childList: true, subtree: true });
      discoverObserving = true;
    }
  }

  function clearDiscoverMore() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    document.querySelectorAll('[data-xrai-discover-hidden]').forEach(function (el) {
      el.removeAttribute('data-xrai-discover-hidden');
    });
  }

  function findDiscoverTimelineScope() {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
    var sections = document.querySelectorAll('main section[aria-labelledby]');
    for (var s = 0; s < sections.length; s++) {
      var heading = document.getElementById(sections[s].getAttribute('aria-labelledby'));
      if (heading && /conversation/i.test(heading.textContent || '')) return sections[s];
    }
    var primary = document.querySelector('[data-testid="primaryColumn"]');
    if (primary) {
      var timelines = primary.querySelectorAll('[aria-label^="Timeline:"]');
      for (var i = 0; i < timelines.length; i++) {
        if (/conversation/i.test(timelines[i].getAttribute('aria-label') || '')) return timelines[i];
      }
      if (timelines.length > 0) return timelines[0];
      return primary;
    }
    return document.querySelector('[aria-label^="Timeline: Conversation"]') ||
      document.querySelector('[aria-label^="Timeline:"]') ||
      null;
  }

  function findDiscoverRow(heading, scope) {
    if (heading.closest) {
      var cell = heading.closest('[data-testid="cellInnerDiv"], li[data-index]');
      if (cell && scope.contains(cell)) return cell;
    }
    var row = heading;
    while (row.parentElement && row.parentElement !== scope) {
      if (row.parentElement.querySelector && row.parentElement.querySelector('article[data-testid="tweet"], [data-navigation-stop] > article')) {
        break;
      }
      row = row.parentElement;
    }
    return row;
  }

  function rowContainsTweetId(node, statusId) {
    if (!statusId || !node) return false;
    var re = new RegExp('/status/' + statusId + '(?:\\D|$)');
    var links = typeof node.querySelectorAll === 'function' ? node.querySelectorAll('a[href*="/status/"]') : [];
    for (var i = 0; i < links.length; i++) {
      var href = links[i].getAttribute('href') || links[i].href || '';
      if (re.test(href)) return true;
    }
    return false;
  }

  function syncDiscoverMore() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    if (!config || config.filterEnabled === false || config.hideDiscoverMore === false || !isStatusRoute()) {
      clearDiscoverMore();
      return;
    }
    var scope = findDiscoverTimelineScope();
    if (!scope || typeof scope.querySelectorAll !== 'function') {
      clearDiscoverMore();
      return;
    }
    var headings = scope.querySelectorAll('h1, h2, h3, [role="heading"]');
    var markerHeading = null;
    for (var i = 0; i < headings.length; i++) {
      var h = headings[i];
      if (h.closest && (h.closest('article') || h.closest('[data-testid="sidebarColumn"]'))) continue;
      if (DISCOVER_HEADING_RE.test((h.textContent || '').trim())) {
        markerHeading = h;
        break;
      }
    }
    if (!markerHeading) {
      clearDiscoverMore();
      return;
    }
    var markerRow = findDiscoverRow(markerHeading, scope);
    var statusId = directOpenStatusId();
    var toHide = new Set();
    var cursor = markerRow;
    while (cursor) {
      if (!rowContainsTweetId(cursor, statusId)) toHide.add(cursor);
      cursor = cursor.nextElementSibling;
    }
    document.querySelectorAll('[data-xrai-discover-hidden]').forEach(function (el) {
      if (!toHide.has(el)) el.removeAttribute('data-xrai-discover-hidden');
    });
    toHide.forEach(function (el) {
      if (el.getAttribute('data-xrai-discover-hidden') !== '1') {
        el.setAttribute('data-xrai-discover-hidden', '1');
      }
    });
  }

  function scheduleDiscoverSync() {
    if (discoverTimer) return;
    discoverTimer = setTimeout(function () {
      discoverTimer = null;
      syncDiscoverMore();
    }, 80);
  }

  function start() {
    console.log('[xrai] Starting...');

    var memoryReady = RaiMemory.init(PLATFORM).catch(function (e) {
      console.warn('[xrai] Memory init error:', e);
    });
    RaiMemory.startSession();

    RaiConfig.getConfig(PLATFORM).then(function (cfg) {
      config = cfg;
      if (cfg.collectorUrl && typeof RaiMemory.setCollectorUrl === 'function') {
        RaiMemory.setCollectorUrl(cfg.collectorUrl);
      }
      if (typeof XraiThreadCapture !== 'undefined') XraiThreadCapture.configure(cfg, memoryReady);
      if (typeof RaiFilterControl !== 'undefined') RaiFilterControl.init(PLATFORM, cfg, handleTweet);
      installHarvestTapListener();
      if (RaiConfig.onChanged) {
        RaiConfig.onChanged(PLATFORM, function (next) {
          var previous = config;
          var wasHarvestActive = isHarvestActive(previous);
          config = next;
          if (next.collectorUrl && typeof RaiMemory.setCollectorUrl === 'function') {
            RaiMemory.setCollectorUrl(next.collectorUrl);
          }
          if (typeof XraiThreadCapture !== 'undefined') XraiThreadCapture.configure(next);
          if (next.filterEnabled === false) inFlight = Object.create(null);
          if (next.harvestOnly === true && (!previous || previous.harvestOnly !== true)) {
            if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
              document.querySelectorAll('[data-xrai-hidden], [data-xrai-pending]').forEach(function (cardEl) {
                RaiHider.unblurPending(cardEl);
                RaiHider.show(cardEl);
              });
            }
          }
          if (!wasHarvestActive && isHarvestActive(next)) requestNetTapReplay();
          updateDiscoverObserver();
          syncDiscoverMore();
          if (next.filterEnabled !== false && previous &&
              ((next.threadContext !== false && previous.threadContext === false) ||
               previous.filterEnabled === false ||
               (next.harvestOnly !== true && previous.harvestOnly === true))) {
            XraiDetector.rescan();
          }
        });
      }
      updateDiscoverObserver();
      syncDiscoverMore();
      RaiClassifier.configure({
        maxModelCallsPerMinute: cfg.maxModelCallsPerMinute,
        platform: PLATFORM
      });
      RaiClassifier.onActivity(function (snap) {
        actText = snap;
        RaiIndicator.setActivity('text', snap);
        refreshActiveCard();
      });

      if (cfg.harvestOnly === true) {
        backendAvailable = false;
        RaiIndicator.update(null, {
          connected: false,
          classify: false,
          harvestOnly: true,
          accountTag: sanitizeAccountTag(cfg.accountTag)
        });
      } else {
        chrome.runtime.sendMessage({ action: 'checkHealth', platform: PLATFORM }, function (response) {
          if (chrome.runtime.lastError) {
            console.warn('[xrai] Service worker error:', chrome.runtime.lastError.message);
            backendAvailable = false;
            RaiIndicator.update(null, { connected: false, classify: false });
            return;
          }
          backendAvailable = response && response.available && response.classify;
          RaiIndicator.update(null, {
            connected: response && response.available,
            classify: response && response.classify
          });
          if (backendAvailable) XraiDetector.rescan();
        });
      }

      RaiIndicator.init(PLATFORM, { name: 'xrai', keptWord: 'shown', hiddenWord: 'hidden', siteWord: 'X' });
      XraiDetector.onTweet(handleTweet);
      XraiDetector.start();
      requestNetTapReplay();

      if (typeof RaiHopNudge !== 'undefined') RaiHopNudge.init(PLATFORM, cfg);

      var lastPath = window.location.pathname;
      function checkRouteChange() {
        if (window.location.pathname === lastPath) return;
        lastPath = window.location.pathname;
        updateDiscoverObserver();
        syncDiscoverMore();
        if (typeof XraiThreadCapture !== 'undefined') XraiThreadCapture.navigation();
        XraiDetector.rescan();
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('xrai-location-change', checkRouteChange);
        window.addEventListener('popstate', checkRouteChange);
      }
      setInterval(checkRouteChange, 1500);

      console.log('[xrai] Running. Filter: ' + cfg.contentFilter + ', Hide: ' + cfg.hideMethod);
    });

    var healthInterval = setInterval(function () {
      if (!chrome.runtime || !chrome.runtime.id) {
        clearInterval(healthInterval);
        return;
      }
      if (config && config.harvestOnly === true) return;
      try {
        chrome.runtime.sendMessage({ action: 'checkHealth', platform: PLATFORM }, function (response) {
          if (chrome.runtime.lastError) return;
          var wasAvailable = backendAvailable;
          backendAvailable = response && response.available && response.classify;
          if (wasAvailable !== backendAvailable) {
            RaiIndicator.update(null, {
              connected: response && response.available,
              classify: response && response.classify
            });
            if (backendAvailable) XraiDetector.rescan();
          }
        });
      } catch (e) {
        clearInterval(healthInterval);
      }
    }, 30000);
  }

  function attachNewTabHandler(el, data) {
    if (!data.author || !data.id) return;
    var tweetText = XraiDetector.textNode ? XraiDetector.textNode(el) : el.querySelector('[data-testid="tweetText"]');
    if (!tweetText) return;
    if (tweetText._xraiNewTab) tweetText.removeEventListener('click', tweetText._xraiNewTab);
    tweetText._xraiNewTab = function (e) {
      if (!current(data)) return;
      if (e.target.closest('[data-testid="like"], [data-testid="retweet"], [data-testid="reply"], [data-testid="Tweet-User-Avatar"], [role="group"], video, [data-testid="videoPlayer"], [data-testid="tweetPhoto"], [aria-label="Video"], button')) return;
      if (el.hasAttribute('data-xrai-pending')) return;
      if (el.getAttribute('data-xrai-hidden') === 'blur' && !el.hasAttribute('data-xrai-revealed')) return;
      if (window.location.pathname.indexOf('/status/' + data.id) !== -1) return;
      e.preventDefault();
      e.stopPropagation();
      window.open('https://x.com/' + data.author + '/status/' + data.id, '_blank');
    };
    tweetText.addEventListener('click', tweetText._xraiNewTab);
  }

  function buildMediaTag(data) {
    var parts = [data.mediaType || 'text'];
    if (data.hasQuote) parts.push('quote');
    if (data.hasCard) parts.push('card');
    if (data.isMediaOnly) parts.push('media-only');
    return parts.join('+');
  }

  function buildEnrichedText(data) {
    var parts = [];
    if (data.text) parts.push(data.text);
    if (data.quotedText) parts.push('[quoted] ' + data.quotedText);
    if (data.cardText) parts.push('[card] ' + data.cardText);
    return parts.join(' ');
  }

  function logTweet(decision, data, text, prediction, confidence, source, result, watch) {
    if (loggedFeed.has(data.id)) return;
    loggedFeed.add(data.id);
    var record = {
      platform: 'x',
      decision: decision,
      prediction: prediction,
      confidence: confidence,
      source: source,
      reason: result && result.reason,
      model: result && result._model,
      raw: result && result._raw,
      ms: result && result._ms,
      text: text || data.text || '',
      mediaType: data.mediaType,
      author: data.author,
      tweetId: data.id,
      url: location.pathname
    };
    if (watch) record.watch = watch;
    RaiMemory.logEvent(record);
    RaiMemory.mirrorEvent(record);
  }

  function watchTopic(el, data, text) {
    var topic = typeof XraiWatch !== 'undefined' ? XraiWatch.match(text, data.author) : null;
    if (!topic) {
      el.removeAttribute('data-xrai-watch');
      return null;
    }
    el.setAttribute('data-xrai-watch', topic.id);
    return topic;
  }

  function showWatched(el, data, text, topic) {
    var source = 'watch:' + topic.id;
    RaiHider.unblurPending(el);
    RaiHider.addKeepLabel(el, 'Watch: ' + topic.label);
    RaiClassifier.cacheResult(data.id, { prediction: 'signal', confidence: 1, source: source });
    logTweet('shown', data, text, 'signal', 1, source, null, topic.id);
    countFeed(data, 'kept');
    attachNewTabHandler(el, data);
  }

  function flagWatchedOffHome(el, data, text, topic) {
    RaiHider.addKeepLabel(el, 'Watch: ' + topic.label);
    if (!data.id || loggedFeed.has(data.id)) return;
    logTweet('shown', data, text, 'signal', 1, 'watch:' + topic.id, null, topic.id);
  }

  function revealSignal(el, data, enrichedText, confidence, source, result) {
    if (!current(data)) return;
    RaiHider.unblurPending(el);
    var signalLabel = (result && result.reason) ? 'AI: ' + result.reason : 'AI: signal (' + (confidence || 0.5) + ')';
    RaiHider.addKeepLabel(el, signalLabel);
    logTweet('shown', data, enrichedText, 'signal', confidence || 0.5, source, result);
    countFeed(data, 'kept');
    attachNewTabHandler(el, data);
  }

  function handleTweet(info) {
    if (info.isCurrent && !info.isCurrent()) return;
    if (typeof RaiFilterControl !== 'undefined' && !RaiFilterControl.accept(info)) return;
    var el = info.element;
    var data = Object.assign({}, info.data);
    if (config && config.harvestOnly === true) {
      recordHarvestTweet(domHarvestItem(el, data), 'dom');
      attachNewTabHandler(el, data);
      return;
    }
    var path = window.location.pathname;
    var generation = typeof RaiFilterControl !== 'undefined' ? RaiFilterControl.generation() : null;
    data._isCurrent = function () {
      return el.isConnected && window.location.pathname === path &&
        (!info.isCurrent || info.isCurrent()) &&
        (generation === null || RaiFilterControl.isCurrent(generation));
    };
    var threshold = (config && config.confidenceThreshold) || 0.7;
    var mediaTag = buildMediaTag(data);
    var enrichedText = buildEnrichedText(data);

    if (!isHomeFeed()) {
      syncDiscoverMore();
      if (el.closest && el.closest('[data-xrai-discover-hidden="1"]')) return;
      if (isHarvestActive(config)) recordHarvestTweet(domHarvestItem(el, data), 'dom');
      if (typeof XraiThreadCapture !== 'undefined') XraiThreadCapture.observe(data, enrichedText, el);
      var offHomeWatch = watchTopic(el, data, enrichedText);
      if (offHomeWatch) flagWatchedOffHome(el, data, enrichedText, offHomeWatch);
      if (data.id && !offHomeLogged[data.id]) {
        offHomeLogged[data.id] = true;
        console.log('[xrai] SKIP   | path=' + window.location.pathname + ' | off-home, no filtering | id:' + data.id);
      }
      attachNewTabHandler(el, data);
      return;
    }

    var watch = watchTopic(el, data, enrichedText);
    if (watch) {
      showWatched(el, data, enrichedText, watch);
      return;
    }

    if (config && config.contentFilter === 'posts-only' && data.isReply) {
      RaiHider.hide(el, config.hideMethod, 'reply filtered');
      countFeed(data, 'hidden');
      logTweet('hidden', data, enrichedText, 'noise', 0.9, 'reply-filter');
      attachNewTabHandler(el, data);
      return;
    }

    var pfResult = XraiPrefilter.prefilter(data);
    if (pfResult) {
      RaiHider.hide(el, config ? config.hideMethod : 'remove', 'prefilter: ' + pfResult.reason);
      RaiClassifier.cacheResult(data.id, { prediction: 'noise', confidence: pfResult.confidence, source: 'prefilter:' + pfResult.reason });
      logTweet('hidden', data, enrichedText, 'noise', pfResult.confidence, 'prefilter:' + pfResult.reason);
      countFeed(data, 'hidden');
      attachNewTabHandler(el, data);
      return;
    }

    if (data.isMediaOnly) {
      RaiClassifier.cacheResult(data.id, { prediction: 'noise', confidence: 0.55, source: 'media-only' });
      logTweet('hidden', data, '', 'noise', 0.55, 'media-only');
      countFeed(data, 'hidden');
      RaiHider.hide(el, 'blur', 'media-only: no text to classify');
      attachNewTabHandler(el, data);
      return;
    }

    var cached = RaiClassifier.checkCache(data.id);
    if (cached) {
      if (cached.prediction === 'noise' && cached.confidence >= threshold) {
        var cachedReason = cached.reason
          ? 'AI: ' + cached.reason
          : cached.source && cached.source.indexOf('prefilter:') === 0
            ? 'prefilter: ' + cached.source.substring(10)
            : 'AI: noise (' + cached.confidence + ')';
        RaiHider.hide(el, config ? config.hideMethod : 'remove', cachedReason);
        logTweet('hidden', data, enrichedText, 'noise', cached.confidence, cached.source || 'cache', cached);
        countFeed(data, 'hidden');
        attachNewTabHandler(el, data);
        return;
      }
      revealSignal(el, data, enrichedText, cached.confidence, cached.source || 'cache', cached);
      return;
    }

    if (!backendAvailable) {
      console.log('[xrai] OFF    | @' + (data.author || '?') + ' | id:' + data.id + ' | ' + mediaTag + ' | showing by default');
      logTweet('shown', data, enrichedText, 'signal', 0.5, 'default');
      countFeed(data, 'kept');
      attachNewTabHandler(el, data);
      return;
    }

    RaiHider.blurPending(el);
    trackPending(data.id, el);

    classifyOnce(data.id, { text: enrichedText, mediaType: data.mediaType, author: data.author }, function (result) {
      if (!current(data)) return;
      untrackPending(data.id);
      if (result.prediction === 'noise' && result.confidence >= threshold) {
        var reasonLabel = result.reason ? 'AI: ' + result.reason : 'AI: noise (' + result.confidence + ')';
        RaiHider.unblurPending(el);
        RaiHider.hide(el, config ? config.hideMethod : 'remove', reasonLabel);
        logTweet('hidden', data, enrichedText, 'noise', result.confidence, result.source || 'model', result);
        countFeed(data, 'hidden');
        attachNewTabHandler(el, data);
      } else {
        revealSignal(el, data, enrichedText, result.confidence || 0.5, result.source || 'model', result);
      }
    });
  }

  window.addEventListener('xrai-export-request', function () {
    RaiMemory.getEvents().then(function (events) {
      var el = document.getElementById('xrai-export-data');
      if (!el) {
        el = document.createElement('div');
        el.id = 'xrai-export-data';
        el.style.display = 'none';
        document.body.appendChild(el);
      }
      el.textContent = JSON.stringify(events);
      window.dispatchEvent(new CustomEvent('xrai-export-response'));
    });
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }

  return { start: start };
})();
