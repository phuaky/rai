/* xrai — Watch topics (pure logic, no DOM/chrome deps)

   Tweets about a watched topic are never hidden. main.js asks match() before
   any hide path runs; a match is shown with a "Watch: <label>" badge, flagged
   with data-xrai-watch="<id>", and logged to the durable event log with a
   `watch` field (scripts/watch.js lists them). Topics live in
   x/watch-topics.js. Rules are pinned by tests/x-watch.test.js. */
var XraiWatch = (function () {
  'use strict';

  // Topics come from x/watch-topics.js (local, empty in the repo). Field
  // meanings are documented there.
  var TOPICS = (typeof XraiWatchTopics !== 'undefined' && Array.isArray(XraiWatchTopics))
    ? XraiWatchTopics
    : [];

  function handleOf(author) {
    return String(author || '').replace(/^@/, '').toLowerCase();
  }

  function matchesTopic(topic, text, author) {
    var handle = handleOf(author);
    if (handle && topic.authors && topic.authors.some(function (a) { return handleOf(a) === handle; })) return true;
    // Underscores are word characters, so "@base_chain" would hide "chain"
    // from \b; treat them as separators.
    var t = String(text || '').replace(/_/g, ' ');
    if (!t) return false;
    if (topic.names && topic.names.test(t)) return true;
    if (topic.exclude && topic.exclude.test(t)) return false;
    if (topic.tickers && topic.tickers.test(t)) return true;
    return !!(topic.bare && topic.context && topic.bare.test(t) && topic.context.test(t));
  }

  // First matching topic as { id, label }, or null.
  function match(text, author) {
    for (var i = 0; i < TOPICS.length; i++) {
      if (matchesTopic(TOPICS[i], text, author)) return { id: TOPICS[i].id, label: TOPICS[i].label };
    }
    return null;
  }

  return {
    match: match,
    topics: TOPICS
  };
})();
