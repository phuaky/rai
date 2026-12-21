/* Live, per-site filtering switch. Detectors keep observing while paused. */
var RaiFilterControl = (function () {
  'use strict';
  var enabled = true;
  var generation = 0;
  var cards = new Map();
  var replay = null;

  function accept(info) {
    cards.forEach(function (_, el) { if (!el.isConnected) cards.delete(el); });
    cards.set(info.element, info);
    return enabled;
  }

  function apply(cfg) {
    var next = cfg.filterEnabled !== false;
    if (next === enabled) return;
    enabled = next;
    generation++;
    RaiClassifier.setPaused(!enabled);
    cards.forEach(function (info, el) {
      if (!el.isConnected) { cards.delete(el); return; }
      RaiHider.unblurPending(el);
      RaiHider.show(el);
      el.removeAttribute('data-xrai-active');
    });
    if (enabled && replay) Array.from(cards.values()).forEach(function (info) { replay(info); });
  }

  function init(platform, cfg, handler) {
    replay = handler;
    apply(cfg);
    RaiConfig.onChanged(platform, apply);
  }

  return {
    init: init,
    accept: accept,
    generation: function () { return generation; },
    isCurrent: function (value) { return enabled && value === generation; }
  };
})();
