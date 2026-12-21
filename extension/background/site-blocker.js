/* rai — worker-owned blocklist. Native rules keep working while this worker sleeps. */
var RaiSiteBlockerWorker = (function () {
  'use strict';
  var queue = Promise.resolve();
  var scheduleTimer = null;
  var clockFn = function () { return new Date(); };

  function setClock(fn) {
    clockFn = typeof fn === 'function' ? fn : function () { return new Date(); };
  }

  function now(explicitDate) {
    return explicitDate !== undefined ? explicitDate : clockFn();
  }

  function enqueue(job) {
    var result = queue.then(job);
    queue = result.catch(function () {});
    return result;
  }

  async function read() {
    var saved = await chrome.storage.local.get(RaiSiteBlocker.KEY);
    return RaiSiteBlocker.state(saved[RaiSiteBlocker.KEY]);
  }

  function apply(config, nowDate) {
    return chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [RaiSiteBlocker.RULE_ID], addRules: RaiSiteBlocker.rules(config, now(nowDate))
    });
  }

  function sync(nowDate) {
    return enqueue(async function () {
      var config = await read();
      await apply(config, nowDate);
      return config;
    });
  }

  function request(msg) {
    return enqueue(async function () {
      var previous = await read();
      var next = RaiSiteBlocker.state(previous);
      switch (msg.action) {
        case 'siteBlocker:get':
          // Also repairs any interrupted save when the controls are opened.
          await apply(previous);
          return previous;
        case 'siteBlocker:add':
          next.domains.push(RaiSiteBlocker.normalizeDomain(msg.domain));
          break;
        case 'siteBlocker:remove':
          var domain = RaiSiteBlocker.normalizeDomain(msg.domain);
          next.domains = next.domains.filter(function (item) { return item !== domain; });
          break;
        case 'siteBlocker:setEnabled':
          if (typeof msg.enabled !== 'boolean') throw new Error('Choose whether site blocking is on or paused.');
          next.enabled = msg.enabled;
          break;
        case 'siteBlocker:setSchedule':
          if (!msg.schedule || typeof msg.schedule !== 'object' || Array.isArray(msg.schedule)) {
            throw new Error('Choose valid curfew schedule settings.');
          }
          next.schedule = Object.assign({}, next.schedule, msg.schedule);
          break;
        default:
          throw new Error('Unknown site blocker action.');
      }
      next = RaiSiteBlocker.state(next);
      // Chrome atomically replaces the rule. Save only after Chrome accepts it.
      await apply(next);
      try {
        await chrome.storage.local.set({ [RaiSiteBlocker.KEY]: next });
      } catch (error) {
        try { await apply(previous); }
        catch (_) { throw new Error('Could not save or restore blocking. Reopen rai to restore your saved list.'); }
        throw new Error('Could not save the blocklist. Your previous settings are still active.');
      }
      return next;
    });
  }

  function handleMessage(msg, sender, sendResponse) {
    // Content scripts have no authority to edit the global blocklist.
    var senderPage = (sender.url || '').split(/[?#]/)[0];
    if (sender.id !== chrome.runtime.id || senderPage !== chrome.runtime.getURL('popup/blocker.html')) {
      sendResponse({ error: 'Open the rai toolbar popup to manage blocked sites.' });
      return false;
    }
    request(msg).then(function (config) { sendResponse({ state: config }); })
      .catch(function (error) { sendResponse({ error: error.message || 'Could not update site blocking.' }); });
    return true;
  }

  function blockedHost(url, config, nowDate) {
    if (!config || !config.enabled) return null;
    try {
      var parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol)) return null;
      return RaiSiteBlocker.matchingDomain(parsed.hostname, config, now(nowDate)) ? parsed.hostname : null;
    } catch (_) { return null; }
  }

  function guardNavigation(details, nowDate) {
    if (details.frameId !== 0 || details.tabId < 0 ||
        (details.documentLifecycle && details.documentLifecycle !== 'active') ||
        (details.error && details.error !== 'net::ERR_BLOCKED_BY_CLIENT' && details.error !== 'net::ERR_FAILED') ||
        !/^https?:\/\//i.test(details.url || '')) return Promise.resolve(false);
    return enqueue(async function () {
      var config = await read();
      var host = blockedHost(details.url, config, nowDate);
      if (!host) return false;
      // DNR failures leave a Chrome error document; cached pages bypass DNR.
      // Both need our reminder. Match the live document so late events cannot
      // replace a different page, and ignore cancellations such as ERR_ABORTED.
      var frame;
      try { frame = await chrome.webNavigation.getFrame({ tabId: details.tabId, frameId: 0 }); }
      catch (_) { return false; } // Tab closed while checking.
      if (!frame || !!frame.errorOccurred !== !!details.error || frame.url !== details.url ||
          (details.documentId && frame.documentId !== details.documentId) ||
          (frame.documentLifecycle && frame.documentLifecycle !== 'active')) return false;
      try {
        await chrome.tabs.update(details.tabId, {
          url: chrome.runtime.getURL('popup/blocked.html') + '?site=' + encodeURIComponent(host) +
            '#url=' + encodeURIComponent(details.url)
        });
        return true;
      } catch (_) { return false; } // Tab closed after getFrame.
    });
  }

  function start() {
    function restore() {
      sync().catch(function (error) { console.error('[rai] Site blocker:', error.message); });
    }
    chrome.runtime.onInstalled.addListener(restore);
    chrome.runtime.onStartup.addListener(restore);
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area === 'local' && changes[RaiSiteBlocker.KEY]) restore();
    });
    function checkNavigation(details) {
      guardNavigation(details).catch(function (error) {
        console.error('[rai] Site-block navigation check:', error.message);
      });
    }
    chrome.webNavigation.onCommitted.addListener(checkNavigation);
    chrome.webNavigation.onErrorOccurred.addListener(checkNavigation);
    chrome.webNavigation.onHistoryStateUpdated.addListener(checkNavigation);
    chrome.webNavigation.onReferenceFragmentUpdated.addListener(checkNavigation);
    // Chrome can swap a pre-rendered document into a tab without committing again.
    chrome.webNavigation.onTabReplaced.addListener(function (details) {
      chrome.webNavigation.getFrame({ tabId: details.tabId, frameId: 0 }).then(function (frame) {
        if (frame) checkNavigation(Object.assign({}, frame, { tabId: details.tabId, frameId: 0 }));
      }).catch(function () { /* Tab closed. */ });
    });
    // Periodic 1-minute sync so curfew start/end boundaries update dynamic rules cleanly.
    if (typeof setInterval === 'function') {
      if (typeof clearInterval === 'function' && scheduleTimer !== null) clearInterval(scheduleTimer);
      scheduleTimer = setInterval(restore, 60000);
    }
    restore();
  }

  return {
    start: start,
    handleMessage: handleMessage,
    request: request,
    sync: sync,
    guardNavigation: guardNavigation,
    setClock: setClock
  };
})();
