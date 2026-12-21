/* rai — toolbar site blocker. All writes go through the service worker. */
(function () {
  'use strict';
  var config = null;
  var currentTab = null;
  var currentHost = null;
  var currentDomain = null;
  var busy = false;
  var $ = function (id) { return document.getElementById(id); };

  function tell(message, error) {
    $('message').textContent = message;
    $('message').hidden = !message;
    $('message').dataset.error = String(!!error);
    $('message').setAttribute('role', error ? 'alert' : 'status');
  }

  async function send(action, values) {
    var result = await chrome.runtime.sendMessage(Object.assign({ action: action }, values));
    if (!result || result.error || !result.state) throw new Error(result && result.error || 'Could not reach rai. Reload the extension and try again.');
    return RaiSiteBlocker.state(result.state);
  }

  function parseScheduleDomains(raw) {
    var tokens = String(raw || '').split(/[\s,]+/).filter(Boolean);
    return tokens.map(RaiSiteBlocker.normalizeDomain);
  }

  function renderSchedule(locked) {
    if (!$('schedule-enabled')) return;
    $('schedule-enabled').disabled = locked;
    $('schedule-start').disabled = locked;
    $('schedule-end').disabled = locked;
    $('schedule-domains').disabled = locked;
    $('schedule-save').disabled = locked;
    if (!config || !config.schedule) {
      $('schedule-status').textContent = config ? 'Off' : 'Unavailable';
      return;
    }
    var sched = config.schedule;
    if (!busy) {
      $('schedule-enabled').checked = !!sched.enabled;
      $('schedule-start').value = sched.start || '23:00';
      $('schedule-end').value = sched.end || '07:00';
      $('schedule-domains').value = (sched.domains || []).join(', ');
    }
    if (!sched.enabled) {
      $('schedule-status').textContent = 'Off';
    } else if (!config.enabled) {
      $('schedule-status').textContent = 'Paused';
    } else if (RaiSiteBlocker.isScheduleActive(sched)) {
      $('schedule-status').textContent = 'Active now';
    } else {
      $('schedule-status').textContent = sched.start + '–' + sched.end;
    }
  }

  function render() {
    var locked = busy || !config;
    $('enabled').disabled = locked;
    $('domain').disabled = locked;
    $('add').disabled = locked;
    if (!busy) $('enabled').checked = !!config && config.enabled;
    $('status').textContent = busy ? 'Saving…' : (config ? (config.enabled ? 'On' : 'Paused') : 'Unavailable');
    var covered = config && currentHost && RaiSiteBlocker.matchingDomain(currentHost, config.domains);
    $('current-domain').textContent = currentDomain || 'No website in this tab';
    $('block-current').disabled = locked || !currentDomain || !!covered;
    $('block-current').textContent = covered ? (config.enabled ? 'Already blocked' : 'Already on your list') : 'Block this site';
    $('count').textContent = config ? config.domains.length : '—';
    $('empty').hidden = !config || !!config.domains.length;
    $('domains').replaceChildren();
    renderSchedule(locked);
    if (!config) return;
    config.domains.forEach(function (domain) {
      var row = document.createElement('li');
      var name = document.createElement('span');
      name.textContent = domain;
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', 'Remove ' + domain);
      remove.disabled = locked;
      remove.addEventListener('click', function () {
        update('siteBlocker:remove', { domain: domain }, function () {
          tell(domain + ' removed. Reload its page to visit again.');
          $('domain').focus();
        });
      });
      row.append(name, remove);
      $('domains').append(row);
    });
  }

  async function update(action, values, after) {
    if (busy) return;
    busy = true;
    tell('');
    render();
    var succeeded = false;
    try {
      config = await send(action, values);
      succeeded = true;
    } catch (error) { tell(error.message, true); }
    busy = false;
    render();
    if (succeeded && after) await after();
  }

  function submitSchedule() {
    var domains;
    try {
      domains = parseScheduleDomains($('schedule-domains').value);
    } catch (error) {
      tell(error.message, true);
      $('schedule-domains').focus();
      return;
    }
    var payload = {
      enabled: $('schedule-enabled').checked,
      start: $('schedule-start').value || '23:00',
      end: $('schedule-end').value || '07:00',
      domains: domains
    };
    update('siteBlocker:setSchedule', { schedule: payload }, function () {
      var active = config.enabled && RaiSiteBlocker.isScheduleActive(config.schedule);
      tell(config.schedule.enabled
        ? ('Curfew saved (' + config.schedule.start + '–' + config.schedule.end + ')' + (active ? ' — active now.' : '.'))
        : 'Curfew schedule turned off.');
    });
  }

  $('add-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var domain;
    try { domain = RaiSiteBlocker.normalizeDomain($('domain').value); }
    catch (error) { tell(error.message, true); $('domain').focus(); return; }
    if (config && config.domains.includes(domain)) { tell(domain + ' is already on your list.'); return; }
    update('siteBlocker:add', { domain: domain }, function () {
      $('domain').value = '';
      $('domain').focus();
      tell(domain + (config.enabled ? ' blocked on new visits and reloads.' : ' added. Site blocking is paused.'));
    });
  });

  $('enabled').addEventListener('change', function () {
    update('siteBlocker:setEnabled', { enabled: $('enabled').checked }, function () {
      tell(config.enabled ? 'Blocking is on for new visits and reloads.' : 'Blocking paused. Reload blocked pages to visit them.');
    });
  });

  $('block-current').addEventListener('click', function () {
    if (!currentDomain || !currentTab) return;
    update('siteBlocker:add', { domain: currentDomain }, async function () {
      tell(currentDomain + (config.enabled ? ' blocked.' : ' added. Site blocking is paused.'));
      if (!config.enabled) return;
      try {
        // Only reload if the tab still shows the same host; the user may have navigated.
        var tab = await chrome.tabs.get(currentTab.id);
        if (tab.url && new URL(tab.url).hostname === currentHost) await chrome.tabs.reload(currentTab.id);
      } catch (_) { tell('Site saved. Reload its page to apply the block.'); }
    });
  });

  if ($('schedule-enabled')) {
    $('schedule-enabled').addEventListener('change', submitSchedule);
    $('schedule-start').addEventListener('change', submitSchedule);
    $('schedule-end').addEventListener('change', submitSchedule);
    $('schedule-save').addEventListener('click', submitSchedule);
  }

  async function init() {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id ||
        typeof chrome.runtime.sendMessage !== 'function' || !chrome.tabs ||
        typeof chrome.tabs.query !== 'function') {
      render();
      $('current-domain').textContent = 'Open rai from Chrome’s toolbar';
      tell('This page cannot block sites by itself. In Chrome, reload rai at chrome://extensions, then open rai using its toolbar icon. Blocking applies only in that Chrome profile.', true);
      return;
    }
    var results = await Promise.allSettled([
      send('siteBlocker:get'), chrome.tabs.query({ active: true, currentWindow: true })
    ]);
    if (results[0].status === 'fulfilled') config = results[0].value;
    else tell(results[0].reason.message, true);
    if (results[1].status === 'fulfilled') {
      currentTab = results[1].value[0];
      try {
        var url = new URL(currentTab.url);
        if (/^https?:$/.test(url.protocol)) {
          currentHost = url.hostname;
          currentDomain = RaiSiteBlocker.normalizeDomain(url.href);
        }
      } catch (_) { /* Internal pages or tabs without activeTab access. */ }
    }
    render();
  }

  init();
})();
