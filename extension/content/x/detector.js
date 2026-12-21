/* xrai — Tweet Detector (MutationObserver + data extraction) */
var XraiDetector = (function () {
  'use strict';

  var callbacks = [];
  var processed = new WeakMap();
  var observer = null;
  var debounceTimer = null;
  var DEBOUNCE_MS = 150;
  var conversation = null;
  var MAX_NET_TWEETS = 2000;
  var netTweets = new Map();

  function rememberNetTweet(entry) {
    if (!entry || !entry.id) return;
    var id = String(entry.id);
    var existing = netTweets.get(id);
    if (existing) netTweets.delete(id);
    var merged = existing ? {
      id: id,
      text: (typeof entry.text === 'string' && entry.text.length >= (existing.text || '').length)
        ? entry.text
        : (existing.text || ''),
      author: entry.author || existing.author || null,
      quotedText: (typeof entry.quotedText === 'string' && entry.quotedText.length >= (existing.quotedText || '').length)
        ? entry.quotedText
        : (existing.quotedText || ''),
      inReplyToStatusId: entry.inReplyToStatusId || existing.inReplyToStatusId || null
    } : {
      id: id,
      text: typeof entry.text === 'string' ? entry.text : '',
      author: entry.author || null,
      quotedText: typeof entry.quotedText === 'string' ? entry.quotedText : '',
      inReplyToStatusId: entry.inReplyToStatusId || null
    };
    netTweets.set(id, merged);
    while (netTweets.size > MAX_NET_TWEETS) {
      netTweets.delete(netTweets.keys().next().value);
    }
  }

  function getNetTweet(id) {
    if (!id) return null;
    var key = String(id);
    var hit = netTweets.get(key);
    if (!hit) return null;
    netTweets.delete(key);
    netTweets.set(key, hit);
    return hit;
  }

  function ingestNetBatch(batch) {
    if (!Array.isArray(batch)) return;
    for (var i = 0; i < batch.length; i++) {
      rememberNetTweet(batch[i]);
    }
  }

  var _lastJsonDelivered = false;

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('xrai-net-tweets-json', function (e) {
      try {
        var rawJson = e && e.detail;
        if (typeof rawJson === 'string' && rawJson) {
          _lastJsonDelivered = true;
          ingestNetBatch(JSON.parse(rawJson));
        }
      } catch (err) { /* ignore malformed custom event */ }
    });
    window.addEventListener('xrai-net-tweets', function (e) {
      try {
        var detail = e && e.detail;
        if (Array.isArray(detail)) {
          _lastJsonDelivered = false;
          ingestNetBatch(detail);
          return;
        }
        if (typeof detail === 'string' && detail) {
          _lastJsonDelivered = false;
          ingestNetBatch(JSON.parse(detail));
          return;
        }
        if (_lastJsonDelivered) {
          _lastJsonDelivered = false;
          return;
        }
        // Chrome MV3 cross-world CustomEvent fallback when only object event was dispatched
        if (typeof window.dispatchEvent === 'function' && typeof document !== 'undefined' && document.documentElement) {
          window.dispatchEvent(new CustomEvent('xrai-net-tap-pull'));
          var raw = document.documentElement.getAttribute('data-xrai-net-pull');
          if (raw) {
            document.documentElement.removeAttribute('data-xrai-net-pull');
            ingestNetBatch(JSON.parse(raw));
          }
        }
      } catch (err) { /* ignore malformed custom event */ }
    });
    try {
      if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('xrai-net-tap-sync'));
      }
    } catch (e) { /* silent */ }
  }

  function onTweet(cb) {
    callbacks.push(cb);
  }

  // --- DOM adapter -------------------------------------------------------
  // X shipped a rebuilt frontend on 2026-12-10 with no data-testid hooks.
  // Legacy:  article[data-testid="tweet"] with tweetText / User-Name / time.
  // 2026-12: [data-navigation-stop] > article. Feed and reply cards are
  //          div[role=article][data-href="/u/status/id"]; the opened post on a
  //          status page is a bare div[data-navigation-stop]. Fields hang off
  //          one id prefix: <p>-author, <p>-time, <p>-text, <p>-attachments,
  //          <p>-reply, <p>-promoted. Quotes are
  //          div[data-slot="embedded-tweet-frame"], which also wraps an article.
  // Both shapes stay supported so a rollback on X's side keeps working.
  var EMBED_SELECTOR = '[data-slot="embedded-tweet-frame"], [data-testid="quoteTweet"]';

  function isTweetElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'ARTICLE' && el.getAttribute('data-testid') === 'tweet') return true;
    if (!el.hasAttribute('data-navigation-stop') || el.getAttribute('data-slot') === 'embedded-tweet-frame') return false;
    if (el.closest && el.parentElement && el.parentElement.closest(EMBED_SELECTOR)) return false;
    for (var c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (c.tagName === 'ARTICLE') return true;
    }
    return false;
  }

  function findTweetElements(root) {
    var scope = root || document;
    var out = [];
    var legacy = scope.querySelectorAll('article[data-testid="tweet"]');
    for (var i = 0; i < legacy.length; i++) out.push(legacy[i]);
    var inner = scope.querySelectorAll('[data-navigation-stop] > article');
    for (var j = 0; j < inner.length; j++) {
      var host = inner[j].parentElement;
      if (out.indexOf(host) === -1 && isTweetElement(host)) out.push(host);
    }
    return out;
  }

  function outsideEmbed(el, node) {
    var embed = node.closest && node.closest(EMBED_SELECTOR);
    return !embed || !el.contains(embed) || embed === el;
  }

  function firstOwn(el, selector) {
    var nodes = el.querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i++) {
      if (outsideEmbed(el, nodes[i])) return nodes[i];
    }
    return null;
  }

  function textNode(el) {
    if (!el || typeof el.querySelector !== 'function') return null;
    return firstOwn(el, '[data-testid="tweetText"]') ||
      firstOwn(el, '[id$="-text"]') ||
      firstOwn(el, 'div[lang][dir="auto"]');
  }

  function extractTweetIdInfo(el) {
    // The timestamp belongs to this article; quoted/resource status links do
    // not. Prefer it before the generic fallback.
    var dataHref = el.getAttribute && el.getAttribute('data-href');
    var dataMatch = dataHref && dataHref.match(/\/status\/(\d+)/);
    if (dataMatch) {
      var own = firstOwn(el, '[id$="-time"][href*="/status/"]') || firstOwn(el, 'a[href*="/status/' + dataMatch[1] + '"]');
      return { id: dataMatch[1], link: own || el, href: own ? own.href : dataHref };
    }
    var current = firstOwn(el, 'a[aria-current="page"][href*="/status/"]') || firstOwn(el, '[id$="-time"][href*="/status/"]');
    var currentMatch = current && current.href && current.href.match(/\/status\/(\d+)/);
    if (currentMatch) return { id: currentMatch[1], link: current, href: current.href };
    var stamp = el.querySelector('[data-testid="User-Name"] a[href*="/status/"] time') || el.querySelector('time');
    var stampLink = stamp && stamp.closest('a[href*="/status/"]');
    var stampHref = stampLink && stampLink.href;
    var stampMatch = stampHref && stampHref.match(/\/status\/(\d+)/);
    if (stampMatch) return { id: stampMatch[1], link: stampLink, href: stampHref };
    // Look for status link
    var link = firstOwn(el, 'a[href*="/status/"]');
    if (link) {
      var lHref = link.href;
      var match = lHref && lHref.match(/\/status\/(\d+)/);
      if (match) return { id: match[1], link: link, href: lHref };
    }
    // Fallback: use time element's parent link
    var time = el.querySelector('time');
    if (time && time.parentElement && time.parentElement.href) {
      var pLink = time.parentElement;
      var pHref = pLink.href;
      var m2 = pHref.match(/\/status\/(\d+)/);
      if (m2) return { id: m2[1], link: pLink, href: pHref };
    }
    return null;
  }

  function extractTweetId(el) {
    var info = extractTweetIdInfo(el);
    return info ? info.id : null;
  }

  function extractAuthor(el) {
    var authorLinks = el.querySelectorAll('[data-testid="User-Name"] a[href^="/"], [id$="-author"] a[href^="/"]');
    for (var a = 0; a < authorLinks.length; a++) {
      var authorHref = authorLinks[a].getAttribute('href');
      if (/^\/[A-Za-z0-9_]{1,15}$/.test(authorHref || '')) return authorHref.substring(1);
    }
    // Author handle from the first link that looks like /@handle
    var links = el.querySelectorAll('a[href^="/"]');
    for (var i = 0; i < links.length; i++) {
      var href = links[i].getAttribute('href');
      if (href && /^\/[A-Za-z0-9_]{1,15}$/.test(href)) {
        return href.substring(1);
      }
    }
    return null;
  }

  function extractAuthorName(el) {
    var spans = el.querySelectorAll('[data-testid="User-Name"] span');
    if (spans.length > 0) return spans[0].textContent || '';
    var name = el.querySelector('[id$="-author"] a[href^="/"]');
    return name ? (name.textContent || '').trim() : '';
  }

  // Detect whether X rendered a "Show more" truncation indicator within a container
  function findShowMore(container) {
    // Primary: X's data-testid for show-more link
    var btn = container.querySelector('[data-testid="tweet-text-show-more-link"]');
    if (btn) return btn;
    // Fallback: role="link" with "Show more" text (but not inside quoted tweets for main text)
    var links = container.querySelectorAll('[role="link"]');
    for (var i = 0; i < links.length; i++) {
      if (/^show more$/i.test(links[i].textContent.trim())) return links[i];
    }
    var buttons = container.querySelectorAll('button');
    for (var b = 0; b < buttons.length; b++) {
      if (/^show more$/i.test((buttons[b].textContent || '').trim()) && outsideEmbed(container, buttons[b])) return buttons[b];
    }
    // Fallback: span/button containing "Show more"
    var spans = container.querySelectorAll('span');
    for (var j = 0; j < spans.length; j++) {
      if (/^show more$/i.test(spans[j].textContent.trim()) && spans[j].closest('a, [role="link"], [role="button"]')) {
        return spans[j].closest('a, [role="link"], [role="button"]');
      }
    }
    return null;
  }

  // Never auto-click X UI elements (avoids engagement-signal poisoning).
  // Full text comes passively from XraiNetTap when available.
  function expandTruncated() {
    return Promise.resolve(false);
  }

  function expandQuotedTruncated() {
    return Promise.resolve(false);
  }

  function extractText(el) {
    // Get the tweet's own text, excluding quoted tweet text
    var node = textNode(el);
    return node ? node.textContent.trim() : '';
  }

  function extractQuotedText(el) {
    var quote = el.querySelector(EMBED_SELECTOR);
    if (!quote) return '';
    var textEl = quote.querySelector('[data-testid="tweetText"]') || quote.querySelector('[id$="-text"]') ||
      quote.querySelector('div[lang][dir="auto"]');
    return textEl ? textEl.textContent.trim() : '';
  }

  function extractCardText(el) {
    var card = el.querySelector('[data-testid="card.wrapper"]');
    if (!card) return '';
    // Cards typically have a title and description in span/div elements
    var parts = [];
    var spans = card.querySelectorAll('span, div[dir="ltr"]');
    for (var i = 0; i < spans.length; i++) {
      var t = spans[i].textContent.trim();
      if (t && parts.indexOf(t) === -1) parts.push(t);
    }
    return parts.join(' ').trim();
  }

  function detectMedia(el) {
    var hasVideo = !!(
      el.querySelector('[data-testid="videoPlayer"]') ||
      el.querySelector('video') ||
      el.querySelector('[data-testid="videoComponent"]') ||
      el.querySelector('[aria-label="Video"]')
    );
    var photoImg = el.querySelector('[data-testid="tweetPhoto"] img') || firstOwn(el, 'img[src*="pbs.twimg.com/media/"]');
    var hasImage = !!photoImg;
    var hasGif = !!el.querySelector('[data-testid="videoPlayer"][aria-label*="GIF"], [aria-label="GIF"]');
    // If gif detection fails, check for the GIF badge
    if (!hasGif) {
      var badges = el.querySelectorAll('span');
      for (var i = 0; i < badges.length; i++) {
        if (badges[i].textContent === 'GIF') { hasGif = true; break; }
      }
    }
    var hasMedia = hasVideo || hasImage || hasGif;
    var mediaType = 'text';
    if (hasVideo) mediaType = 'video';
    else if (hasGif) mediaType = 'gif';
    else if (hasImage) mediaType = 'image';
    // Actual photo URL for the image bait check. Video/GIF frame-grabbing is
    // out of scope for now — only static photos get checked.
    var imageUrl = (photoImg && photoImg.src) ? photoImg.src : '';
    return { hasVideo: hasVideo, hasImage: hasImage, hasGif: hasGif, hasMedia: hasMedia, mediaType: mediaType, imageUrl: imageUrl };
  }

  function detectReply(el) {
    var ctx = el.querySelector('[data-testid="socialContext"]');
    if (ctx && /replying to/i.test(ctx.textContent)) return true;
    var replyLine = firstOwn(el, '[id$="-reply"]');
    if (replyLine && /replying to/i.test(replyLine.textContent || '')) return true;
    // Check if inside a reply thread
    var link = firstOwn(el, 'a[href*="/status/"]');
    if (link && link.href) {
      var parts = link.href.split('/');
      var statusIdx = parts.indexOf('status');
      // If there's content after status/id, might be a reply context
      if (statusIdx >= 0 && parts.length > statusIdx + 2) return true;
    }
    return false;
  }

  // 2026-12 DOM: <section aria-labelledby=h> whose heading reads "Conversation".
  function sectionHeading(section) {
    var id = section.getAttribute && section.getAttribute('aria-labelledby');
    var heading = id && document.getElementById(id);
    return heading ? (heading.textContent || '') : '';
  }

  function conversationSection(el) {
    var section = el.closest && el.closest('section[aria-labelledby]');
    return section && /conversation/i.test(sectionHeading(section)) ? section : null;
  }

  function isConversationScope(scope) {
    return /conversation/i.test(scope.getAttribute('aria-label') || '') ||
      (scope.tagName === 'SECTION' && /conversation/i.test(sectionHeading(scope)));
  }

  function threadEvidence(el) {
    var path = window.location.pathname;
    var match = path.match(/^\/([^/]+)\/status\/(\d+)(?:\/|$)/);
    if (!match) { conversation = null; return null; }
    if (conversation && (conversation.path !== path || !conversation.scope.isConnected)) conversation = null;
    var root = conversation && conversation.root.isConnected && extractTweetId(conversation.root) === match[2] ? conversation.root : findTweetElements(document).find(function (article) {
      return extractTweetId(article) === match[2];
    });
    if (root) {
      var scope = root.closest('[aria-label^="Timeline:"]') || conversationSection(root);
      var primary = root.closest('[data-testid="primaryColumn"]');
      // Fail closed when X does not expose an identifiable conversation.
      if (!scope || !isConversationScope(scope) || (primary && !primary.contains(scope))) return null;
      var author = extractAuthor(root);
      if (!author || author.toLowerCase() !== match[1].toLowerCase()) return null;
      if (!conversation || conversation.scope !== scope) conversation = { path: path, scope: scope, root: root, author: author, recommendation: null };
      else conversation.root = root;
    }
    if (!conversation || !conversation.scope.contains(el)) return null;
    var id = extractTweetId(el);
    if (id !== match[2]) {
      // Replies are created after the opened tweet. This also excludes
      // ancestors when X has virtualized the root article out of the DOM.
      if (!id || BigInt(id) <= BigInt(match[2])) return null;
      if (conversation.root.isConnected && !(conversation.root.compareDocumentPosition(el) & 4)) return null;
      var markers = conversation.scope.querySelectorAll('h1,h2,h3,[role="heading"]');
      for (var i = 0; i < markers.length; i++) {
        if (/^(discover more|more posts|you might like|recommended posts)$/i.test((markers[i].textContent || '').trim())) conversation.recommendation = markers[i];
      }
      if (conversation.recommendation && (!conversation.recommendation.isConnected || (conversation.recommendation.compareDocumentPosition(el) & 4))) return null;
      if (el.querySelector('[data-testid="placementTracking"], [data-testid="promotedIndicator"]')) return null;
      var promoted = firstOwn(el, '[id$="-promoted"]');
      if (promoted && (promoted.textContent || '').trim()) return null;
    }
    return { rootId: match[2], rootAuthor: conversation.author, relation: id === match[2] ? 'opened-post' : 'observed-in-thread' };
  }

  function buildTweetPayload(el, id) {
    var domText = extractText(el);
    var domQuotedText = extractQuotedText(el);
    var net = getNetTweet(id);
    var hasNetText = !!(net && typeof net.text === 'string' && net.text.length > 0);
    var hasNetQuote = !!(net && typeof net.quotedText === 'string' && net.quotedText.length > 0);
    var text = hasNetText ? net.text : domText;
    var quotedText = hasNetQuote ? net.quotedText : domQuotedText;
    var cardText = extractCardText(el);
    var media = detectMedia(el);
    var hasQuote = quotedText !== '';
    var hasCard = cardText !== '';
    var isMediaOnly = media.hasMedia && text === '' && !hasQuote && !hasCard;
    return {
      id: id,
      text: text,
      quotedText: quotedText,
      cardText: cardText,
      author: extractAuthor(el) || (net && net.author) || null,
      authorName: extractAuthorName(el),
      isReply: detectReply(el) || !!(net && net.inReplyToStatusId),
      threadContext: threadEvidence(el),
      truncated: hasNetText ? false : !!findShowMore(el),
      hasVideo: media.hasVideo,
      hasImage: media.hasImage,
      hasGif: media.hasGif,
      hasMedia: media.hasMedia,
      mediaType: media.mediaType,
      imageUrl: media.imageUrl,
      hasQuote: hasQuote,
      hasCard: hasCard,
      isMediaOnly: isMediaOnly,
      wasExpanded: hasNetText ? (net.text.length > domText.length) : false,
      wasQuoteExpanded: hasNetQuote ? (net.quotedText.length > domQuotedText.length) : false
    };
  }

  function extractData(el, knownId) {
    var id = knownId || extractTweetId(el);
    if (!id) return Promise.resolve(null);
    return Promise.resolve().then(function () {
      return buildTweetPayload(el, id);
    });
  }

  function scanArticles() {
    var articles = findTweetElements(document);
    var path = window.location.pathname;
    var promises = [];
    for (var i = 0; i < articles.length; i++) {
      var el = articles[i];
      var previous = processed.get(el);
      // Fast O(1) steady-state check: skip querySelector + regex on unchanged articles during scroll
      if (previous && !previous.invalidated && previous.path === path &&
          previous.link && previous.link.isConnected &&
          previous.link.href === previous.href &&
          previous.textNode && previous.textNode.isConnected) {
        continue;
      }
      var idInfo = extractTweetIdInfo(el);
      if (!idInfo) continue;
      var id = idInfo.id;
      var ownText = textNode(el);
      if (previous && !previous.invalidated && previous.id === id && previous.path === path && previous.textNode === ownText) {
        previous.link = idInfo.link;
        previous.href = idInfo.href;
        continue;
      }
      if (previous && typeof RaiHider !== 'undefined') {
        RaiHider.unblurPending(el);
        RaiHider.show(el);
        el.removeAttribute('data-xrai-active');
        el.removeAttribute('data-xrai-memory-id');
      }
      if (!el.hasAttribute('data-xrai-hidden') && typeof el.closest === 'function') {
        var hostRow = el.closest('li[data-index][data-xrai-row-hidden]');
        if (hostRow) hostRow.removeAttribute('data-xrai-row-hidden');
      }
      (function (articleEl, tweetId, routePath, linkEl, linkHref, initialTextNode) {
        var state = { id: tweetId, path: routePath, textNode: initialTextNode, link: linkEl, href: linkHref };
        processed.set(articleEl, state);
        function isCurrent() {
          if (!articleEl.isConnected || state.invalidated || processed.get(articleEl) !== state || window.location.pathname !== routePath) {
            return false;
          }
          if (state.link && state.link.isConnected && articleEl.contains(state.link) && state.link.href === state.href) {
            return true;
          }
          return extractTweetId(articleEl) === tweetId;
        }
        promises.push(
          extractData(articleEl, tweetId).then(function (data) {
            if (!data || !data.id || !isCurrent()) return;
            state.textNode = textNode(articleEl);
            for (var c = 0; c < callbacks.length; c++) {
              try { callbacks[c]({ element: articleEl, data: data, isCurrent: isCurrent }); }
              catch (e) { console.warn('[xrai] Tweet handler failed:', e); }
            }
          }).catch(function (error) {
            if (processed.get(articleEl) === state) processed.delete(articleEl);
            console.warn('[xrai] Tweet extraction failed:', error);
          })
        );
      })(el, id, path, idInfo.link, idInfo.href, ownText);
    }
    if (promises.length > 0) {
      Promise.all(promises).catch(function () { /* silent */ });
    }
  }

  function handleMutations() {
    if (debounceTimer) return;
    debounceTimer = setTimeout(function () { debounceTimer = null; scanArticles(); }, DEBOUNCE_MS);
  }

  function start() {
    if (observer) return;
    // Initial scan
    scanArticles();
    // Watch for new tweets
    observer = new MutationObserver(handleMutations);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'data-href'] });
  }

  function stop() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  // Explicit route/resume replay invalidates any pending extraction as well.
  function rescan() {
    findTweetElements(document).forEach(function (el) {
      var state = processed.get(el);
      if (state) state.invalidated = true;
    });
    scanArticles();
  }

  return {
    onTweet: onTweet,
    start: start,
    stop: stop,
    rescan: rescan,
    isTweetElement: isTweetElement,
    findTweetElements: findTweetElements,
    textNode: textNode
  };
})();
