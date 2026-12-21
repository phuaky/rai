/* rai — Status Indicator (floating pill + today-first panel, platform-aware) */
var RaiIndicator = (function () {
  'use strict';

  var pill = null;
  var dotEl = null;
  var countEl = null;
  var labelEl = null;
  var extraEl = null;
  var popup = null;
  var popupOpen = false;
  var popupView = 'today';

  var counts = {
    total: 0, kept: 0, hidden: 0,
    todayTotal: 0, todayKept: 0, todayHidden: 0
  };
  var status = { connected: false, classify: false };
  var activity = { text: null };
  var _lastPillCount = null;

  var _platform = 'x';
  var _enabled = true;
  var _harvestOnly = false;
  var _accountTag = '';
  var harvestedCount = 0;
  var _lastPillMode = null;
  var L = { name: 'rai', keptWord: 'kept', hiddenWord: 'hidden', siteWord: 'this site' };

  function init(platform, labels) {
    if (platform) _platform = platform;
    if (labels) L = Object.assign({}, L, labels);
    if (pill) return;

    if (typeof RaiConfig !== 'undefined' && RaiConfig.getConfig) {
      RaiConfig.getConfig(_platform).then(function (cfg) {
        applyConfig(cfg);
        render();
      });
    }

    if (typeof RaiConfig !== 'undefined' && RaiConfig.onChanged) {
      RaiConfig.onChanged(_platform, function (cfg) {
        applyConfig(cfg);
        render();
      });
    }

    pill = document.createElement('div');
    pill.id = 'xrai-pill';
    pill.tabIndex = 0;
    pill.setAttribute('role', 'button');
    pill.setAttribute('aria-label', 'Open rai controls');
    pill.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePopup(); }
    });

    dotEl = document.createElement('span');
    dotEl.className = 'xrai-dot xrai-dot-red';

    countEl = document.createElement('span');
    countEl.className = 'xrai-pill-count';

    labelEl = document.createElement('span');
    labelEl.className = 'xrai-pill-label';

    extraEl = document.createElement('span');
    extraEl.className = 'xrai-pill-extra';

    pill.appendChild(dotEl);
    pill.appendChild(countEl);
    pill.appendChild(labelEl);
    pill.appendChild(extraEl);
    pill.addEventListener('click', function (e) {
      e.stopPropagation();
      togglePopup();
    });

    document.body.appendChild(pill);

    if (typeof RaiMemory !== 'undefined' && RaiMemory.getStats) {
      RaiMemory.getStats().then(function (stats) {
        if (stats) seedCounts(stats);
        render();
      });
    }

    if (typeof RaiMemory !== 'undefined' && RaiMemory.onStatsChanged) {
      RaiMemory.onStatsChanged(function (stats) {
        seedCounts(stats);
        render();
      });
    }

    render();
  }

  function applyConfig(cfg) {
    if (!cfg) return;
    _enabled = cfg.filterEnabled !== false;
    _harvestOnly = cfg.harvestOnly === true;
    _accountTag = sanitizeTag(cfg.accountTag);
  }

  function sanitizeTag(value) {
    return String(value == null ? '' : value).trim().toLowerCase()
      .replace(/[^a-z0-9_-]/g, '').slice(0, 32);
  }

  function harvesting() { return _platform === 'x' && _harvestOnly && _enabled; }
  function withTag(word) { return _accountTag ? word + ' · ' + _accountTag : word; }

  function dotClassName(b) {
    var c = 'xrai-dot ';
    if (!_enabled) return c + 'xrai-dot-paused';
    if (harvesting()) return c + 'xrai-dot-green';
    if (!status.connected) return c + 'xrai-dot-red';
    if (!status.classify) return c + 'xrai-dot-orange';
    return c + 'xrai-dot-green' + (b.busy ? ' xrai-dot-pulse' : '');
  }

  function seedCounts(stats) {
    counts.total = stats.total || 0;
    counts.kept = stats.kept || 0;
    counts.hidden = stats.hidden || 0;
    var t = stats.today || {};
    counts.todayTotal = t.total || 0;
    counts.todayKept = t.kept || 0;
    counts.todayHidden = t.hidden || 0;
  }

  function busyInfo() {
    var t = activity.text;
    var inFlight = t ? (t.active || 0) + (t.queued || 0) : 0;
    var current = (t && t.current) || null;
    return {
      busy: inFlight > 0,
      current: current,
      waiting: Math.max(0, inFlight - (current ? 1 : 0))
    };
  }

  function currentLabel(cur) {
    if (!cur) return '—';
    var who = cur.author ? '@' + cur.author : (cur.channel || '');
    var txt = (cur.text || '').replace(/\s+/g, ' ').trim();
    if (txt.length > 34) txt = txt.substring(0, 34) + '…';
    return who ? who + ' — “' + txt + '”' : '“' + txt + '”';
  }

  function render() {
    if (!pill) return;
    var b = busyInfo();
    var healthy = status.connected && status.classify;
    var harvest = harvesting();

    dotEl.className = dotClassName(b);

    var pillMode = harvest ? 'harvest' : 'filter';
    if (_lastPillMode !== pillMode) { _lastPillMode = pillMode; _lastPillCount = null; }

    if (!_enabled) {
      countEl.textContent = '';
      labelEl.textContent = 'rai paused';
    } else if (harvest) {
      setPillCount(harvestedCount);
      labelEl.textContent = withTag('harvested');
    } else if (!status.connected) {
      countEl.textContent = '';
      labelEl.textContent = 'raid offline';
    } else if (!status.classify) {
      countEl.textContent = '';
      labelEl.textContent = 'ollama offline';
    } else {
      setPillCount(counts.todayHidden);
      labelEl.textContent = L.hiddenWord + ' today';
    }

    pill.classList.toggle('xrai-pill-quiet', _enabled && (harvest || (healthy && !b.busy)));
    renderPanelLive();
  }

  function setPillCount(n) {
    countEl.textContent = String(n);
    if (_lastPillCount !== null && _lastPillCount !== n) {
      countEl.classList.add('xrai-tick');
      setTimeout(function () {
        if (countEl) countEl.classList.remove('xrai-tick');
      }, 180);
    }
    _lastPillCount = n;
  }

  function update(newCounts, newStatus) {
    if (newCounts) {
      if (typeof newCounts.kept === 'number') counts.kept = newCounts.kept;
      if (typeof newCounts.hidden === 'number') counts.hidden = newCounts.hidden;
      if (typeof newCounts.harvested === 'number' && isFinite(newCounts.harvested)) {
        harvestedCount = Math.max(0, Math.floor(newCounts.harvested));
      }
    }
    if (newStatus) {
      status.connected = newStatus.connected !== undefined ? newStatus.connected : status.connected;
      status.classify = newStatus.classify !== undefined ? newStatus.classify : status.classify;
    }
    render();
  }

  function incrementKept() {
    counts.kept++; counts.total++;
    counts.todayKept++; counts.todayTotal++;
    render();
  }

  function incrementHidden() {
    counts.hidden++; counts.total++;
    counts.todayHidden++; counts.todayTotal++;
    render();
  }

  function incrementHarvested(delta) {
    var n = typeof delta === 'number' && isFinite(delta) ? Math.floor(delta) : 1;
    harvestedCount = Math.max(0, harvestedCount + n);
    if (harvesting()) render();
  }

  function setActivity(source, snapshot) {
    activity[source] = snapshot;
    render();
  }

  function setExtra(text) {
    if (!extraEl) return;
    extraEl.textContent = text ? ' · ' + text : '';
  }

  function togglePopup() {
    if (popupOpen) { closePopup(); return; }
    popupOpen = true;
    popupView = 'today';

    popup = document.createElement('div');
    popup.id = 'xrai-settings';
    document.body.appendChild(popup);
    renderPanel();

    setTimeout(function () {
      document.addEventListener('click', outsideClickHandler);
    }, 100);
  }

  function outsideClickHandler(e) {
    if (e.target && e.target.isConnected === false) return;
    if (popup && !popup.contains(e.target) && !pill.contains(e.target)) closePopup();
  }

  function closePopup() {
    if (popup && popup.parentNode) popup.parentNode.removeChild(popup);
    popup = null;
    popupOpen = false;
    document.removeEventListener('click', outsideClickHandler);
  }

  function renderPanel() {
    if (!popup) return;
    if (popupView === 'settings') { renderSettingsView(); return; }
    renderTodayView();
  }

  function renderTodayView() {
    popup.innerHTML =
      '<div class="xrai-p-head"><span class="xrai-p-name"></span>' +
      '<span class="xrai-p-status"><span class="xrai-dot xrai-dot-green" id="xrai-p-dot"></span><span id="xrai-p-stat"></span></span></div>' +
      '<button type="button" id="xrai-p-toggle"></button>' +
      '<div class="xrai-p-toggle-hint" id="xrai-p-toggle-hint"></div>' +
      '<div id="xrai-p-live" style="display:none">' +
      '<div class="xrai-p-row"><span class="xrai-p-k">checking</span><span class="xrai-p-v" id="xrai-p-cur"></span></div>' +
      '<div class="xrai-p-row"><span class="xrai-p-k">queued</span><span class="xrai-p-v" id="xrai-p-q"></span></div>' +
      '</div>' +
      '<div class="xrai-p-sec">today</div>' +
      '<div class="xrai-p-hero" id="xrai-p-hero"></div>' +
      '<div class="xrai-p-herosub" id="xrai-p-herosub">processed today</div>' +
      '<div class="xrai-p-row" id="xrai-p-kept-row"><span class="xrai-p-k">' + L.keptWord + '</span><span class="xrai-p-v" id="xrai-p-kept"></span></div>' +
      '<div class="xrai-p-row" id="xrai-p-hid-row"><span class="xrai-p-k">' + L.hiddenWord + '</span><span class="xrai-p-v" id="xrai-p-hid"></span></div>' +
      '<div class="xrai-p-row"><span class="xrai-p-k">time on ' + L.siteWord + '</span><span class="xrai-p-v" id="xrai-p-time">—</span></div>' +
      '<div class="xrai-p-foot"><span id="xrai-p-life"></span><button type="button" class="xrai-p-link" id="xrai-p-trends">trends</button><span class="xrai-p-link" id="xrai-p-goset">settings</span></div>';

    popup.querySelector('#xrai-p-trends').addEventListener('click', function () {
      chrome.runtime.sendMessage({ action: 'openTrends' });
    });
    popup.querySelector('#xrai-p-toggle').addEventListener('click', function () {
      var button = this;
      button.disabled = true;
      RaiConfig.saveConfig(_platform, { filterEnabled: !_enabled }).then(function (cfg) {
        applyConfig(cfg);
        button.disabled = false;
        render();
      });
    });
    popup.querySelector('.xrai-p-name').textContent = L.name;
    popup.querySelector('#xrai-p-goset').addEventListener('click', function () {
      popupView = 'settings';
      renderPanel();
    });

    renderPanelLive();

    if (typeof RaiMemory !== 'undefined') {
      RaiMemory.getStats().then(function (stats) {
        if (!stats) return;
        seedCounts(stats);
        renderPanelLive();
      });
      RaiMemory.getDailyTime().then(function (secs) {
        var el = popup && popup.querySelector('#xrai-p-time');
        if (el) el.textContent = formatMinutes(Math.floor(secs / 60));
      });
    }
  }

  function renderPanelLive() {
    if (!popup || popupView !== 'today') return;
    var statEl = popup.querySelector('#xrai-p-stat');
    if (!statEl) return;

    var b = busyInfo();
    var harvest = harvesting();
    var harvestCfg = _platform === 'x' && _harvestOnly;

    popup.querySelector('#xrai-p-dot').className = dotClassName(b);

    var toggle = popup.querySelector('#xrai-p-toggle');
    toggle.textContent = (_enabled ? 'Pause on ' : 'Resume on ') + L.siteWord;
    var hint;
    if (harvestCfg) {
      hint = _enabled
        ? 'Stop harvesting. Nothing is filtered in harvest-only mode.'
        : 'Harvesting is off until you resume. Applies to ' + L.siteWord + ' only.';
    } else {
      hint = _enabled
        ? 'Show everything. Resume whenever you like.'
        : 'Filtering is off until you resume. Applies to ' + L.siteWord + ' only.';
    }
    popup.querySelector('#xrai-p-toggle-hint').textContent = hint;

    if (!_enabled) statEl.textContent = 'paused';
    else if (harvest) statEl.textContent = withTag('harvesting');
    else if (!status.connected) statEl.textContent = 'raid offline';
    else if (!status.classify) statEl.textContent = 'ollama offline';
    else statEl.textContent = b.busy ? 'filtering' : 'idle';

    var liveWrap = popup.querySelector('#xrai-p-live');
    if (liveWrap) {
      var showLive = _enabled && b.busy && !harvest;
      liveWrap.style.display = showLive ? 'block' : 'none';
      if (showLive) {
        popup.querySelector('#xrai-p-cur').textContent = currentLabel(b.current);
        popup.querySelector('#xrai-p-q').textContent = String(b.waiting);
      }
    }

    var heroEl = popup.querySelector('#xrai-p-hero');
    if (heroEl) heroEl.textContent = (harvest ? harvestedCount : counts.todayTotal).toLocaleString();
    var heroSubEl = popup.querySelector('#xrai-p-herosub');
    if (heroSubEl) heroSubEl.textContent = harvest ? 'harvested this session' : 'processed today';
    var keptRow = popup.querySelector('#xrai-p-kept-row');
    if (keptRow) keptRow.style.display = harvest ? 'none' : '';
    var hidRow = popup.querySelector('#xrai-p-hid-row');
    if (hidRow) hidRow.style.display = harvest ? 'none' : '';
    var keptEl = popup.querySelector('#xrai-p-kept');
    if (keptEl) keptEl.textContent = counts.todayKept.toLocaleString();
    var hidEl = popup.querySelector('#xrai-p-hid');
    if (hidEl) hidEl.textContent = counts.todayHidden.toLocaleString();
    var lifeEl = popup.querySelector('#xrai-p-life');
    if (lifeEl) lifeEl.textContent = harvest ? '' : counts.total.toLocaleString() + ' all-time';
  }

  function formatMinutes(min) {
    if (min < 60) return min + 'm';
    return Math.floor(min / 60) + 'h ' + (min % 60) + 'm';
  }

  function renderSettingsView() {
    RaiConfig.getConfig(_platform).then(function (cfg) {
      if (!popup || popupView !== 'settings') return;
      buildSettings(cfg);
    });
  }

  function buildSettings(cfg) {
    var extraControl = '';
    if (_platform === 'x') {
      extraControl =
        '<label>Content<select id="xrai-s-filter">' +
        '<option value="posts-only">Posts only</option>' +
        '<option value="all">All</option>' +
        '</select></label>' +
        '<label>Save useful discussion<input type="checkbox" id="xrai-s-thread-context"></label>' +
        '<label>Hide "Discover more"<input type="checkbox" id="xrai-s-hide-discover"></label>' +
        '<div class="xrai-settings-sub">Feeder harvest</div>' +
        '<label>Harvest-only (no Ollama)<input type="checkbox" id="xrai-s-harvest-only"></label>' +
        '<label>Archive background batches<input type="checkbox" id="xrai-s-nettap-harvest"></label>' +
        '<label>Account tag<input type="text" id="xrai-s-account-tag" placeholder="main / china-ai / macro" maxlength="32" spellcheck="false" autocapitalize="off"></label>';
    } else if (_platform === 'youtube') {
      extraControl = '<label>Keep motivational<input type="checkbox" id="xrai-s-motivational"></label>';
    }

    var aggressivenessLabel = _platform === 'youtube' ? 'Strictness' : 'Aggressiveness';

    popup.innerHTML =
      '<div class="xrai-p-head"><span class="xrai-p-name"></span><span class="xrai-p-savenote" id="xrai-s-saved">saved</span></div>' +
      '<label>Model<select id="xrai-s-model"><option value="">Loading models...</option></select></label>' +
      '<label>' + aggressivenessLabel + '<input type="range" id="xrai-s-threshold" min="0.5" max="0.9" step="0.05"><span id="xrai-s-threshold-val"></span></label>' +
      extraControl +
      '<label>Hop nudge (X↔YT)<input type="checkbox" id="xrai-s-hop-nudge"></label>' +
      '<label>Hide method<select id="xrai-s-hide">' +
      '<option value="remove">Remove</option>' +
      '<option value="collapse">Collapse</option>' +
      '<option value="blur">Blur</option>' +
      '</select></label>' +
      '<div class="xrai-p-foot">' +
      '<span><span class="xrai-p-link" id="xrai-s-export">export log</span>' +
      ' · <span class="xrai-p-link xrai-p-danger" id="xrai-s-clear">clear stats</span></span>' +
      '<span class="xrai-p-link" id="xrai-s-back">back</span></div>';

    popup.querySelector('.xrai-p-name').textContent = L.name + ' settings';

    var slider = popup.querySelector('#xrai-s-threshold');
    slider.value = cfg.confidenceThreshold;
    var sliderVal = popup.querySelector('#xrai-s-threshold-val');
    sliderVal.textContent = String(cfg.confidenceThreshold);
    popup.querySelector('#xrai-s-hop-nudge').checked = cfg.hopNudge !== false;
    popup.querySelector('#xrai-s-hide').value = cfg.hideMethod || 'remove';

    if (_platform === 'x') {
      popup.querySelector('#xrai-s-filter').value = cfg.contentFilter || 'posts-only';
      popup.querySelector('#xrai-s-thread-context').checked = cfg.threadContext !== false;
      popup.querySelector('#xrai-s-hide-discover').checked = cfg.hideDiscoverMore !== false;
      popup.querySelector('#xrai-s-harvest-only').checked = cfg.harvestOnly === true;
      popup.querySelector('#xrai-s-account-tag').value = sanitizeTag(cfg.accountTag);
    } else if (_platform === 'youtube') {
      popup.querySelector('#xrai-s-motivational').checked = !!cfg.keepMotivational;
    }

    if (chrome.runtime && chrome.runtime.id) {
      chrome.runtime.sendMessage({ action: 'listModels', platform: _platform }, function (response) {
        if (chrome.runtime.lastError || !response) return;
        var select = popup && popup.querySelector('#xrai-s-model');
        if (!select) return;
        var models = response.models || [];
        select.innerHTML = models.map(function (m) {
          var selected = m === cfg.model ? ' selected' : '';
          return '<option value="' + m + '"' + selected + '>' + m + '</option>';
        }).join('');
        if (models.length === 0) select.innerHTML = '<option value="">No models found</option>';
      });
    }

    var savedEl = popup.querySelector('#xrai-s-saved');
    var savedTimer = null;
    function flashSaved() {
      if (!savedEl) return;
      savedEl.classList.add('xrai-p-savenote-show');
      if (savedTimer) clearTimeout(savedTimer);
      savedTimer = setTimeout(function () {
        if (savedEl) savedEl.classList.remove('xrai-p-savenote-show');
      }, 1200);
    }
    function save(partial) {
      RaiConfig.saveConfig(_platform, partial).then(function (newCfg) {
        applyConfig(newCfg);
        flashSaved();
        render();
      });
    }

    popup.querySelector('#xrai-s-model').addEventListener('change', function (e) {
      if (e.target.value) save({ model: e.target.value });
    });
    slider.addEventListener('input', function () { sliderVal.textContent = slider.value; });
    slider.addEventListener('change', function () { save({ confidenceThreshold: parseFloat(slider.value) }); });
    popup.querySelector('#xrai-s-hop-nudge').addEventListener('change', function (e) { save({ hopNudge: e.target.checked }); });
    popup.querySelector('#xrai-s-hide').addEventListener('change', function (e) { save({ hideMethod: e.target.value }); });

    if (_platform === 'x') {
      popup.querySelector('#xrai-s-filter').addEventListener('change', function (e) { save({ contentFilter: e.target.value }); });
      popup.querySelector('#xrai-s-thread-context').addEventListener('change', function (e) { save({ threadContext: e.target.checked }); });
      popup.querySelector('#xrai-s-hide-discover').addEventListener('change', function (e) { save({ hideDiscoverMore: e.target.checked }); });

      var harvestOnlyBox = popup.querySelector('#xrai-s-harvest-only');
      var netTapBox = popup.querySelector('#xrai-s-nettap-harvest');
      var netTapStored = cfg.netTapHarvest === true;
      var syncNetTap = function () {
        var implied = harvestOnlyBox.checked;
        netTapBox.checked = implied || netTapStored;
        netTapBox.disabled = implied;
        netTapBox.title = implied ? 'Always on in harvest-only mode' : '';
      };
      syncNetTap();
      harvestOnlyBox.addEventListener('change', function (e) {
        syncNetTap();
        save({ harvestOnly: e.target.checked });
      });
      netTapBox.addEventListener('change', function (e) {
        netTapStored = e.target.checked;
        save({ netTapHarvest: e.target.checked });
      });
      popup.querySelector('#xrai-s-account-tag').addEventListener('change', function (e) {
        var tag = sanitizeTag(e.target.value);
        e.target.value = tag;
        save({ accountTag: tag });
      });
    } else if (_platform === 'youtube') {
      popup.querySelector('#xrai-s-motivational').addEventListener('change', function (e) { save({ keepMotivational: e.target.checked }); });
    }

    popup.querySelector('#xrai-s-back').addEventListener('click', function () {
      popupView = 'today';
      renderPanel();
    });

    var clearLink = popup.querySelector('#xrai-s-clear');
    var clearArmed = false;
    clearLink.addEventListener('click', function () {
      if (!clearArmed) {
        clearArmed = true;
        clearLink.textContent = 'sure? click again';
        setTimeout(function () {
          if (clearArmed && popup) {
            clearArmed = false;
            clearLink.textContent = 'clear stats';
          }
        }, 2500);
        return;
      }
      clearArmed = false;
      RaiMemory.clearAll().then(function () {
        if (popup) clearLink.textContent = 'cleared';
        setTimeout(function () {
          if (popup) clearLink.textContent = 'clear stats';
        }, 1500);
      });
    });

    popup.querySelector('#xrai-s-export').addEventListener('click', function () {
      var btn = popup.querySelector('#xrai-s-export');
      btn.textContent = 'exporting…';
      RaiMemory.getEvents().then(function (events) {
        if (!events || !events.length) { btn.textContent = 'no events logged yet'; return; }
        var jsonl = events.map(function (e) { return JSON.stringify(e); }).join('\n');
        var blob = new Blob([jsonl], { type: 'application/x-ndjson' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = L.name + '-log-' + new Date().toISOString().slice(0, 10) + '.jsonl';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
        btn.textContent = 'exported ' + events.length + ' events';
      });
    });
  }

  return {
    init: init,
    update: update,
    incrementKept: incrementKept,
    incrementHidden: incrementHidden,
    incrementHarvested: incrementHarvested,
    setActivity: setActivity,
    setExtra: setExtra,
    incrementShown: incrementKept
  };
})();
