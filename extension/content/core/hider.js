/* rai — Hider (CSS manipulation to hide/blur/collapse cards, platform-agnostic) */
var RaiHider = (function () {
  'use strict';

  var PENDING_BLUR_DELAY_MS = 300;
  var EMBED_QUOTE_SEL = '[data-slot="embedded-tweet-frame"], [data-testid="quoteTweet"]';

  function syncVirtualRow(element) {
    if (!element || typeof element.closest !== 'function') return;
    var row = element.closest('li[data-index]');
    if (!row || typeof row.querySelectorAll !== 'function') return;
    var cards = row.querySelectorAll('[data-navigation-stop]');
    var hasRemoved = false;
    var hasOther = false;
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      if (c.getAttribute('data-slot') === 'embedded-tweet-frame') continue;
      if (c.parentElement && c.parentElement.closest && c.parentElement.closest(EMBED_QUOTE_SEL)) continue;
      if (c.getAttribute('data-xrai-hidden') === 'remove') hasRemoved = true;
      else hasOther = true;
    }
    if (hasRemoved && !hasOther) row.setAttribute('data-xrai-row-hidden', '1');
    else row.removeAttribute('data-xrai-row-hidden');
  }

  function blurPending(element, delayMs) {
    if (!element) return;
    if (element._raiPendingTimer || element.hasAttribute('data-xrai-pending')) return;
    if (delayMs === undefined) delayMs = PENDING_BLUR_DELAY_MS;

    if (delayMs <= 0) {
      element.setAttribute('data-xrai-pending', '1');
      element.style.position = 'relative';
      return;
    }
    element._raiPendingTimer = setTimeout(function () {
      element._raiPendingTimer = null;
      element.setAttribute('data-xrai-pending', '1');
      element.style.position = 'relative';
    }, delayMs);
  }

  function unblurPending(element) {
    if (!element) return;
    if (element._raiPendingTimer) {
      clearTimeout(element._raiPendingTimer);
      element._raiPendingTimer = null;
    }
    element.removeAttribute('data-xrai-pending');
    element.style.position = '';
    syncVirtualRow(element);
  }

  function hide(element, method, reason, onPeek) {
    if (!element || element.getAttribute('data-xrai-hidden')) return;
    element.removeAttribute('data-xrai-pending');
    method = method || 'remove';
    element.setAttribute('data-xrai-hidden', method);

    if (method === 'remove') {
      element.style.display = 'none';
      if (typeof element.querySelectorAll === 'function') {
        var media = element.querySelectorAll('video, audio');
        for (var m = 0; m < media.length; m++) {
          try { if (typeof media[m].pause === 'function') media[m].pause(); } catch (e) { /* ignore */ }
        }
      }
    } else if (method === 'collapse') {
      element.style.height = '4px';
      element.style.overflow = 'hidden';
      element.style.opacity = '0.3';
      element.style.cursor = 'pointer';
      element.style.transition = 'all 0.2s ease';
      element._xraiExpandHandler = function () {
        if (element.getAttribute('data-xrai-expanded')) {
          element.style.height = '4px';
          element.style.overflow = 'hidden';
          element.style.opacity = '0.3';
          element.removeAttribute('data-xrai-expanded');
        } else {
          element.style.height = '';
          element.style.overflow = '';
          element.style.opacity = '0.6';
          element.setAttribute('data-xrai-expanded', '1');
        }
      };
      element.addEventListener('click', element._xraiExpandHandler);
    } else if (method === 'blur') {
      element.style.position = 'relative';
      var btn = document.createElement('button');
      btn.className = 'xrai-peek-btn';
      btn.textContent = '👁 Show';
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (element.hasAttribute('data-xrai-revealed')) {
          element.removeAttribute('data-xrai-revealed');
          btn.textContent = '👁 Show';
        } else {
          element.setAttribute('data-xrai-revealed', '1');
          btn.textContent = 'Hide';
          if (onPeek) {
            try { onPeek(); } catch (err) { /* listener error, keep revealing */ }
          }
        }
      });
      element.appendChild(btn);
      element._xraiPeekBtn = btn;

      if (reason) {
        var label = document.createElement('div');
        label.className = 'xrai-blur-label';
        label.textContent = reason;
        element.appendChild(label);
        element._xraiBlurLabel = label;
      }

      var guard = function (e) {
        if (element.hasAttribute('data-xrai-revealed')) return;
        var t = e.target;
        if (t && (t.closest('.xrai-peek-btn') || t.closest('.xrai-blur-label'))) return;
        e.preventDefault();
        e.stopPropagation();
      };
      element.addEventListener('click', guard, true);
      element._xraiBlurGuard = guard;
    }
    syncVirtualRow(element);
  }

  function show(element) {
    if (!element) return;
    element.removeAttribute('data-xrai-hidden');
    element.removeAttribute('data-xrai-expanded');

    element.style.display = '';
    element.style.height = '';
    element.style.overflow = '';
    element.style.opacity = '';
    element.style.cursor = '';
    element.style.filter = '';
    element.style.transition = '';
    element.removeAttribute('data-xrai-revealed');

    if (element._xraiExpandHandler) {
      element.removeEventListener('click', element._xraiExpandHandler);
      delete element._xraiExpandHandler;
    }
    if (element._xraiPeekBtn) {
      element._xraiPeekBtn.remove();
      delete element._xraiPeekBtn;
    }
    if (element._xraiBlurLabel) {
      element._xraiBlurLabel.remove();
      delete element._xraiBlurLabel;
    }
    if (element._xraiBlurGuard) {
      element.removeEventListener('click', element._xraiBlurGuard, true);
      delete element._xraiBlurGuard;
    }
    if (element._xraiSignalLabel) {
      element._xraiSignalLabel.remove();
      delete element._xraiSignalLabel;
    }
    syncVirtualRow(element);
  }

  function addKeepLabel(element, reason) {
    if (!element || !reason || element._xraiSignalLabel) return;
    syncVirtualRow(element);
    element.style.position = 'relative';
    var label = document.createElement('div');
    label.className = 'xrai-signal-label';
    label.textContent = reason;
    element.appendChild(label);
    element._xraiSignalLabel = label;
  }

  return {
    blurPending: blurPending,
    unblurPending: unblurPending,
    hide: hide,
    show: show,
    addKeepLabel: addKeepLabel,
    addSignalLabel: addKeepLabel
  };
})();
