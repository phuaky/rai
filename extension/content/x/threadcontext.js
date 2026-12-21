/* rai — opened-thread capture. Never changes cards or feed counters. */
var XraiThreadCapture = (function () {
  'use strict';
  var threads = new Map();
  var selectionCache = new Map(); // rootId -> array of evaluated reply verdicts
  var config = {};
  var idleTimer = null;
  var generation = 0;
  var pendingWrites = new Map();
  var memoryReady = Promise.resolve();

  function pageId() {
    var m = location.pathname.match(/^\/[^/]+\/status\/(\d+)(?:\/|$)/);
    return m ? m[1] : null;
  }
  function enabled() { return config.threadContext !== false && config.filterEnabled !== false; }
  function configure(next, ready) {
    var wasEnabled = enabled();
    config = next || {};
    if (ready) memoryReady = Promise.resolve(ready);
    if (!enabled()) { generation++; clearTimeout(idleTimer); idleTimer = null; }
    else if (!wasEnabled) { generation++; threads.clear(); }
  }
  function log(record) {
    return memoryReady.then(function () {
      return Promise.resolve(RaiMemory.logEvent(record)).then(function () {
        if (RaiMemory.mirrorEvent) RaiMemory.mirrorEvent(record);
      });
    }).catch(function () { /* capture never affects reading */ });
  }
  function save(thread, reply, role, verdict) {
    var text = String(reply.text || '').trim();
    if (!text || !reply.id || !enabled()) return Promise.resolve();
    var key = thread.id + ':' + reply.id + ':' + RaiThreadContext.hash(text);
    if (pendingWrites.has(key)) return pendingWrites.get(key);
    var record = {
      platform: 'x', kind: 'thread-context', tweetId: String(reply.id), text: text,
      author: reply.author || '', url: 'https://x.com/' + (reply.author || 'i') + '/status/' + reply.id,
      threadRootId: thread.id, threadRootAuthor: thread.author,
      threadRole: role, relation: role === 'root' ? 'opened-post' : 'observed-in-thread',
      confidence: verdict ? verdict.confidence : null,
      reason: verdict ? verdict.reason : role === 'author' ? 'original-author follow-up' : 'opened post',
      model: verdict ? verdict.model : null, truncated: reply.truncated === true,
      dwellMs: reply.dwellMs || 0, ts: Date.now()
    };
    var write = log(record);
    pendingWrites.set(key, write);
    if (pendingWrites.size > 1000) pendingWrites.delete(pendingWrites.keys().next().value);
    return write;
  }
  function observe(data, text, el) {
    if (!enabled() || !data || !data.threadContext) return;
    var evidence = data.threadContext;
    if (evidence.rootId !== pageId()) return;
    var thread = threads.get(evidence.rootId);
    if (!thread) {
      thread = { id: evidence.rootId, author: evidence.rootAuthor, root: null, candidates: new Map(), attempted: false };
      threads.set(thread.id, thread);
      if (threads.size > 20) threads.delete(threads.keys().next().value);
    }
    var reply = { id: String(data.id), author: data.author || '', text: String(text || data.text || ''), element: el,
      truncated: data.truncated === true };
    if (reply.id === thread.id) {
      thread.author = reply.author;
      thread.root = { id: reply.id, author: reply.author, text: reply.text, truncated: reply.truncated };
      save(thread, reply, 'root');
    } else if (reply.author && reply.author.toLowerCase() === String(thread.author).toLowerCase()) {
      save(thread, reply, 'author');
    } else if (!thread.attempted && thread.candidates.size < 200) {
      if (RaiThreadContext.candidateScore(reply.text, thread.root && thread.root.text, 0) >= 0) thread.candidates.set(reply.id, reply);
    }
    schedule();
  }
  function schedule() {
    clearTimeout(idleTimer);
    idleTimer = null;
    if (!enabled()) return;
    idleTimer = setTimeout(function () { idleTimer = null; flush().catch(function () {}); }, 3000);
  }
  function workerCall(thread, replies) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error('reply selection timed out')); }, 30000);
      try {
        chrome.runtime.sendMessage({ action: 'classifyThread', platform: 'x', root: thread.root,
          replies: replies.map(function (r) { return { id: r.id, author: r.author, text: r.text }; }) }, function (response) {
          clearTimeout(timer);
          if (chrome.runtime.lastError || !response || response.error) reject(new Error((response && response.error) || 'reply selection unavailable'));
          else resolve(response);
        });
      } catch (error) { clearTimeout(timer); reject(error); }
    });
  }
  function flush() {
    var thread = threads.get(pageId());
    if (!enabled() || !thread || !thread.root || thread.attempted || !thread.candidates.size) return Promise.resolve();
    var token = generation;
    var path = location.pathname;
    var rootSnapshot = Object.assign({}, thread.root);
    var rootHash = RaiThreadContext.hash(rootSnapshot.text);
    var valid = function () { return enabled() && token === generation && location.pathname === path &&
      threads.get(thread.id) === thread && RaiThreadContext.hash(thread.root.text) === rootHash; };
    var candidates = Array.from(thread.candidates.values()).map(function (reply) {
      reply.score = RaiThreadContext.candidateScore(reply.text, thread.root.text, reply.dwellMs || 0);
      return reply;
    }).filter(function (reply) { return reply.score > 0 && (!reply.element || !reply.element.getAttribute('data-xrai-hidden')); }).sort(function (a, b) { return b.score - a.score; });
    if (!candidates.length) return Promise.resolve();
    thread.attempted = true;
    var cache = selectionCache.get(thread.id) || [];
    var cachedWrites = [];
    var fresh = candidates.filter(function (reply) {
      var previous = cache.find(function (c) { return c.id === reply.id && c.textHash === RaiThreadContext.hash(reply.text) && c.rootHash === rootHash; });
      if (!previous) return true;
      if (previous.keep && previous.confidence >= RaiThreadContext.THRESHOLD) cachedWrites.push(save(thread, reply, 'supplement', previous));
      return false;
    }).slice(0, RaiThreadContext.MAX_CANDIDATES);
    return Promise.all(cachedWrites).then(function () {
      if (!valid() || !fresh.length) return;
      var input = RaiThreadContext.buildInput(rootSnapshot, fresh);
      fresh = fresh.filter(function (r) { return input.REPLIES.some(function (v) { return v.id === r.id; }); });
      var root = { id: thread.id, author: thread.author, text: input.OPENED_POST.text };
      return workerCall({ root: root }, input.REPLIES).then(function (response) {
        if (!valid()) return;
        var verdict = RaiThreadContext.validate(response, fresh.map(function (r) { return r.id; }));
        if (!verdict) throw new Error('invalid reply selection');
        var selections = verdict.replies.map(function (v) {
          var reply = fresh.find(function (r) { return r.id === v.id; });
          return Object.assign({}, v, { textHash: RaiThreadContext.hash(reply.text), rootHash: rootHash, model: response._model });
        });
        var merged = cache.concat(selections).slice(-50);
        selectionCache.set(thread.id, merged);
        if (selectionCache.size > 200) selectionCache.delete(selectionCache.keys().next().value);
        return Promise.all(selections.filter(function (v) { return v.keep && v.confidence >= RaiThreadContext.THRESHOLD; }).map(function (v) {
          return save(thread, fresh.find(function (r) { return r.id === v.id; }), 'supplement', v);
        })).then(function () {
          return log({ platform: 'x', kind: 'thread-selection', tweetId: thread.id,
            evaluatedIds: selections.map(function (v) { return v.id; }),
            keptIds: selections.filter(function (v) { return v.keep && v.confidence >= RaiThreadContext.THRESHOLD; }).map(function (v) { return v.id; }),
            model: response._model, ms: response._ms });
        });
      });
    }).catch(function (error) {
      if (valid()) return log({ platform: 'x', kind: 'thread-selection', tweetId: thread.id, error: String(error.message || error).substring(0, 200) });
    }).finally(function () { thread.candidates.clear(); });
  }
  function navigation() {
    generation++; clearTimeout(idleTimer); idleTimer = null;
    threads.forEach(function (thread) { if (thread.id !== pageId()) threads.delete(thread.id); });
  }
  document.addEventListener('scroll', function () {
    var thread = threads.get(pageId());
    if (thread && !thread.attempted && thread.candidates.size) schedule();
  }, { passive: true, capture: true });
  return { configure: configure, observe: observe, flush: flush, navigation: navigation };
})();
