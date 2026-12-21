/* ytrai - YouTube Orchestrator (keep worthwhile videos, blur confident distraction) */
var YtraiMain = (function () {
  'use strict';

  var PLATFORM = 'youtube';
  var config = null;
  var backendAvailable = false;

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

  function pageMode() {
    var p = window.location.pathname;
    if (p === '/') return 'full';
    if (p.indexOf('/feed/subscriptions') === 0) return 'full';
    if (p.indexOf('/watch') === 0) return 'sidebar';
    return 'none';
  }

  function shouldFilter() { return pageMode() !== 'none'; }

  function start() {
    console.log('[ytrai] Starting...');

    RaiMemory.init(PLATFORM).catch(function (e) {
      console.warn('[ytrai] Memory init error:', e);
    });
    RaiMemory.startSession();

    RaiConfig.getConfig(PLATFORM).then(function (cfg) {
      config = cfg;
      if (cfg.collectorUrl && typeof RaiMemory.setCollectorUrl === 'function') {
        RaiMemory.setCollectorUrl(cfg.collectorUrl);
      }
      if (typeof RaiFilterControl !== 'undefined') RaiFilterControl.init(PLATFORM, cfg, handleVideo);
      if (RaiConfig.onChanged) {
        RaiConfig.onChanged(PLATFORM, function (next) {
          config = next;
          if (next.collectorUrl && typeof RaiMemory.setCollectorUrl === 'function') {
            RaiMemory.setCollectorUrl(next.collectorUrl);
          }
        });
      }
      RaiClassifier.configure({
        maxModelCallsPerMinute: cfg.maxModelCallsPerMinute,
        platform: PLATFORM
      });
      RaiClassifier.onActivity(function (snap) {
        actText = snap;
        RaiIndicator.setActivity('text', snap);
        refreshActiveCard();
      });

      checkHealth();
      RaiIndicator.init(PLATFORM, { name: 'ytrai', keptWord: 'kept', hiddenWord: 'blurred', siteWord: 'YouTube' });

      YtraiDetector.onVideo(handleVideo);
      YtraiDetector.start();

      if (typeof RaiHopNudge !== 'undefined') RaiHopNudge.init(PLATFORM, cfg);

      console.log('[ytrai] Running. Keep worthwhile content. Hide: ' + cfg.hideMethod);
    });

    var healthInterval = setInterval(function () {
      if (!chrome.runtime || !chrome.runtime.id) {
        clearInterval(healthInterval);
        return;
      }
      try { checkHealth(); } catch (e) { clearInterval(healthInterval); }
    }, 30000);
  }

  function checkHealth() {
    chrome.runtime.sendMessage({ action: 'checkHealth', platform: PLATFORM }, function (response) {
      if (chrome.runtime.lastError) {
        backendAvailable = false;
        RaiIndicator.update(null, { connected: false, classify: false });
        return;
      }
      backendAvailable = response && response.available && response.classify;
      RaiIndicator.update(null, {
        connected: response && response.available,
        classify: response && response.classify
      });
    });
  }

  function handleVideo(info) {
    if (typeof RaiFilterControl !== 'undefined' && !RaiFilterControl.accept(info)) return;
    var el = info.element;
    var data = info.data;

    if (!shouldFilter()) {
      RaiHider.unblurPending(el);
      return;
    }

    var threshold = (config && config.confidenceThreshold) || 0.6;

    var cached = RaiClassifier.checkCache(data.id);
    if (cached) {
      applyDecision(el, data, cached, threshold, false);
      return;
    }

    var pf = YtraiPrefilter.prefilter(data);
    if (pf) {
      var pfRes = { category: pf.category, confidence: pf.confidence, source: 'prefilter:' + pf.reason };
      RaiClassifier.cacheResult(data.id, pfRes);
      applyDecision(el, data, pfRes, threshold, true);
      return;
    }

    if (!backendAvailable) {
      keepVideo(el, data, 'other', '');
      logDecision(data, 'kept', { category: 'other', confidence: 0.5, source: 'ollama-off' });
      return;
    }

    RaiHider.blurPending(el, 0);
    trackPending(data.id, el);
    RaiClassifier.classify(data.id, { text: data.title, channel: data.channel }, function (result) {
      untrackPending(data.id);
      if (el._ytraiId !== data.id) return;
      applyDecision(el, data, result, threshold, true);
    });
  }

  function applyDecision(el, data, result, threshold, shouldLog) {
    var verdict = YtraiPolicy.decide(result, {
      threshold: threshold,
      keepMotivational: !config || config.keepMotivational !== false
    });
    var cat = verdict.category;
    var label = cat === 'music' ? '♪ music' : (cat === 'motivational' ? 'motivation' : (cat === 'useful' ? 'useful' : ''));

    if (verdict.decision === 'kept') {
      keepVideo(el, data, cat, label);
      if (shouldLog) logDecision(data, 'kept', result, cat);
    } else {
      blurVideo(el, data, cat);
      if (shouldLog) logDecision(data, 'blurred', result, cat);
    }
  }

  function keepVideo(el, data, cat, label) {
    RaiHider.unblurPending(el);
    if (el.getAttribute('data-xrai-hidden')) RaiHider.show(el);
    if (label) RaiHider.addKeepLabel(el, label);
    RaiMemory.incrementStats('kept');
    RaiIndicator.incrementKept();
  }

  function blurVideo(el, data, cat) {
    RaiHider.hide(el, (config && config.hideMethod) || 'blur', cat || 'other');
    RaiMemory.incrementStats('hidden');
    RaiIndicator.incrementHidden();
  }

  function logDecision(data, decision, result, cat) {
    var record = {
      platform: 'youtube',
      decision: decision,
      category: cat || result.category || 'other',
      confidence: result.confidence,
      source: result.source,
      reason: result.reason,
      model: result._model,
      raw: result._raw,
      ms: result._ms,
      title: data.title,
      channel: data.channel,
      videoId: data.id,
      url: location.pathname
    };
    RaiMemory.logEvent(record);
    RaiMemory.mirrorEvent(record);
  }

  window.addEventListener('ytrai-export-request', function () {
    RaiMemory.getEvents().then(function (events) {
      var el = document.getElementById('ytrai-export-data');
      if (!el) {
        el = document.createElement('div');
        el.id = 'ytrai-export-data';
        el.style.display = 'none';
        document.body.appendChild(el);
      }
      el.textContent = JSON.stringify(events);
      window.dispatchEvent(new CustomEvent('ytrai-export-response'));
    });
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }

  return { start: start };
})();
