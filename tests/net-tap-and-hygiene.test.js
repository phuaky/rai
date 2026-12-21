import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootXMain } from './helpers/x-main.js';

const root = join(import.meta.dir, '..');
const readExt = (rel) => readFileSync(join(root, 'extension', rel), 'utf8');

const netTapSrc = readExt('content/x/net-tap.js');
const detectorSrc = readExt('content/x/detector.js');
const stylesCss = readExt('content/core/styles.css');

const tick = () => new Promise((r) => setTimeout(r, 0));

function loadDetector() {
  const patched = detectorSrc
    .replace(
      '    rescan: rescan,\n',
      '    rescan: rescan,\n    _extractData: extractData,\n    _getNetTweet: getNetTweet,\n'
    )
    .replace(/var XraiDetector\s*=\s*/, '');
  return eval(patched);
}

describe('XraiNetTap passive GraphQL & XHR tap', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = window.fetch;
  });

  afterEach(() => {
    window.fetch = originalFetch;
  });

  it('extracts note_tweet (>280 chars), legacy.full_text, screen_name, quoted text, and reply id from fetch without mutating Response', async () => {
    const longNote = 'We migrated our inference gateway to SQLite WAL + speculative student cascade: ' +
      'p50 dropped from 1534ms to 4.2ms while preserving 100% critical recall across all FDE & infra benchmarks. '.repeat(3).trim();
    expect(longNote.length).toBeGreaterThan(280);

    const quotedLong = 'Detailed postmortem on why auto-clicking Show more poisoned X timeline recommendations over 30 days. '.repeat(3).trim();

    const graphqlPayload = {
      data: {
        home: {
          home_timeline_urt: {
            instructions: [
              {
                type: 'TimelineAddEntries',
                entries: [
                  {
                    entryId: 'tweet-9001',
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            __typename: 'Tweet',
                            rest_id: '9001',
                            core: {
                              user_results: {
                                result: {
                                  __typename: 'User',
                                  rest_id: '42',
                                  legacy: { screen_name: 'InfraBuilder', description: 'User bio should never become a tweet' },
                                },
                              },
                            },
                            note_tweet: {
                              note_tweet_results: {
                                result: { text: longNote },
                              },
                            },
                            legacy: {
                              full_text: longNote.slice(0, 240) + '…',
                              in_reply_to_status_id_str: null,
                            },
                            quoted_status_result: {
                              result: {
                                __typename: 'TweetWithVisibilityResults',
                                tweet: {
                                  __typename: 'Tweet',
                                  rest_id: '8999',
                                  core: {
                                    user_results: {
                                      result: { legacy: { screen_name: 'FeedResearch' } },
                                    },
                                  },
                                  note_tweet: {
                                    note_tweet_results: { result: { text: quotedLong } },
                                  },
                                  legacy: { full_text: 'Short preview…' },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                  {
                    entryId: 'tweet-9002',
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            __typename: 'Tweet',
                            rest_id: '9002',
                            core: {
                              user_results: {
                                result: { legacy: { screen_name: 'ReplyAuthor' } },
                              },
                            },
                            legacy: {
                              full_text: 'Replying with concrete latency numbers: 3.8ms p50.',
                              in_reply_to_status_id_str: '9001',
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    };

    const rawBody = JSON.stringify(graphqlPayload);
    window.fetch = async () => new Response(rawBody, { status: 200, headers: { 'Content-Type': 'application/json' } });

    const tap = new Function(netTapSrc + '\nreturn XraiNetTap;')();
    tap.install(window);

    const events = [];
    const onNetTweets = (e) => events.push(e.detail);
    window.addEventListener('xrai-net-tweets', onNetTweets);

    try {
      const response = await window.fetch('https://x.com/i/api/graphql/xyz123/HomeTimeline?variables=%7B%7D');
      // Caller can still read the exact unmodified response body
      expect(await response.text()).toBe(rawBody);
      await tick();
      await tick();

      expect(events.length).toBeGreaterThanOrEqual(1);
      const batch = events.at(-1);
      const main = batch.find((t) => t.id === '9001');
      const reply = batch.find((t) => t.id === '9002');
      const userBogus = batch.find((t) => t.id === '42');

      expect(userBogus).toBeUndefined();
      expect(main).toEqual({
        id: '9001',
        text: longNote,
        author: 'InfraBuilder',
        quotedText: quotedLong,
        inReplyToStatusId: null,
      });
      expect(reply).toEqual({
        id: '9002',
        text: 'Replying with concrete latency numbers: 3.8ms p50.',
        author: 'ReplyAuthor',
        quotedText: '',
        inReplyToStatusId: '9001',
      });
    } finally {
      window.removeEventListener('xrai-net-tweets', onNetTweets);
    }
  });

  it('taps XMLHttpRequest GraphQL responses, ignores non-API URLs, and never throws on malformed JSON', async () => {
    const events = [];
    const onNetTweets = (e) => events.push(e.detail);
    window.addEventListener('xrai-net-tweets', onNetTweets);

    class FakeXHR extends EventTarget {
      constructor() {
        super();
        this.responseType = '';
        this.responseText = '';
      }
      open(method, url) { this._url = url; }
      send() {
        if (this._url.includes('TweetDetail')) {
          this.responseText = JSON.stringify({
            data: {
              tweetResult: {
                result: {
                  __typename: 'Tweet',
                  rest_id: '7777',
                  core: { user_results: { result: { legacy: { screen_name: 'swyx' } } } },
                  legacy: { full_text: 'XHR TweetDetail full text payload', in_reply_to_status_id_str: null },
                },
              },
            },
          });
        } else {
          this.responseText = '{not-valid-json';
        }
        this.dispatchEvent(new Event('load'));
      }
    }

    const fakeWin = {
      fetch: async () => new Response('not json', { status: 200 }),
      XMLHttpRequest: FakeXHR,
      addEventListener: window.addEventListener.bind(window),
      dispatchEvent: window.dispatchEvent.bind(window),
    };

    const tap = new Function(netTapSrc + '\nreturn XraiNetTap;')();
    tap.install(fakeWin);

    try {
      // Non-target URL ignored
      await fakeWin.fetch('https://pbs.twimg.com/media/sample.jpg');
      expect(events).toHaveLength(0);

      // Malformed JSON on target URL never throws
      await expect(fakeWin.fetch('https://x.com/i/api/graphql/abc/HomeTimeline')).resolves.toBeDefined();
      await tick();

      // XHR on TweetDetail dispatches extracted tweet
      const xhr = new FakeXHR();
      xhr.open('GET', 'https://x.com/i/api/graphql/def/TweetDetail?variables=%7B%7D');
      xhr.send();
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual([{
        id: '7777',
        text: 'XHR TweetDetail full text payload',
        author: 'swyx',
        quotedText: '',
        inReplyToStatusId: null,
      }]);
    } finally {
      window.removeEventListener('xrai-net-tweets', onNetTweets);
    }
  });
});

describe('XraiDetector passive cache + zero showMore.click() guarantee', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.happyDOM.setURL('https://x.com/home');
  });

  it('never calls showMore.click() on main or quoted tweets, upgrades via passive cache, and enforces 2000-tweet LRU cap', async () => {
    expect(detectorSrc).not.toContain('showMore.click()');
    const detector = loadDetector();

    const article = document.createElement('article');
    article.setAttribute('data-testid', 'tweet');
    article.innerHTML = `
      <div data-testid="User-Name">
        <a href="/simonw">@simonw</a>
        <a href="/simonw/status/55501"><time>1h</time></a>
      </div>
      <div data-testid="tweetText">Short DOM snippet…</div>
      <button data-testid="tweet-text-show-more-link">Show more</button>
      <div data-testid="quoteTweet">
        <div data-testid="tweetText">Quoted snippet…</div>
        <div role="link">Show more</div>
      </div>
      <div data-testid="card.wrapper"><span>Release Notes v2.4</span></div>
    `;

    let mainClicks = 0;
    let quoteClicks = 0;
    article.querySelector('[data-testid="tweet-text-show-more-link"]').addEventListener('click', () => { mainClicks++; });
    article.querySelector('[data-testid="quoteTweet"] [role="link"]').addEventListener('click', () => { quoteClicks++; });

    // 1. No network payload: DOM fallback works identically, zero UI clicks
    const fallbackData = await detector._extractData(article);
    expect(mainClicks).toBe(0);
    expect(quoteClicks).toBe(0);
    expect(fallbackData.text).toBe('Short DOM snippet…');
    expect(fallbackData.quotedText).toBe('Quoted snippet…');
    expect(fallbackData.cardText).toBe('Release Notes v2.4');
    expect(fallbackData.truncated).toBe(true);
    expect(fallbackData.wasExpanded).toBe(false);
    expect(fallbackData.wasQuoteExpanded).toBe(false);

    // 2. Network payload arrives: prefers full note_tweet & quoted full text, still zero UI clicks
    const fullMain = 'Short DOM snippet expanded to 360+ chars with full benchmark methodology and CLI flags. '.repeat(5).trim();
    const fullQuote = 'Quoted snippet expanded with complete root-cause analysis of the outage. '.repeat(4).trim();
    window.dispatchEvent(new CustomEvent('xrai-net-tweets', {
      detail: [{ id: '55501', text: fullMain, author: 'simonw', quotedText: fullQuote, inReplyToStatusId: null }],
    }));

    const upgraded = await detector._extractData(article);
    expect(mainClicks).toBe(0);
    expect(quoteClicks).toBe(0);
    expect(upgraded.text).toBe(fullMain);
    expect(upgraded.quotedText).toBe(fullQuote);
    expect(upgraded.cardText).toBe('Release Notes v2.4');
    expect(upgraded.wasExpanded).toBe(true);
    expect(upgraded.wasQuoteExpanded).toBe(true);
    expect(upgraded.truncated).toBe(false);

    // 3. Bounded 2000-entry LRU eviction
    const overflowBatch = [];
    for (let i = 1; i <= 2005; i++) {
      overflowBatch.push({ id: String(100000 + i), text: 'Tweet #' + i, author: 'u', quotedText: '', inReplyToStatusId: null });
    }
    window.dispatchEvent(new CustomEvent('xrai-net-tweets', { detail: overflowBatch }));
    expect(detector._getNetTweet('100001')).toBeNull();
    expect(detector._getNetTweet('100005')).toBeNull();
    expect(detector._getNetTweet('100006')?.text).toBe('Tweet #6');
    expect(detector._getNetTweet('102005')?.text).toBe('Tweet #2005');
  });
});

describe('Off-home X "Discover more" status-page hygiene', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.happyDOM.setURL('https://x.com/maker/status/100');
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  function makeCellTweet(id, author, text) {
    const cell = document.createElement('div');
    cell.setAttribute('data-testid', 'cellInnerDiv');
    const article = document.createElement('article');
    article.setAttribute('data-testid', 'tweet');
    article.innerHTML = `
      <div data-testid="User-Name">
        <a href="/${author}">@${author}</a>
        <a href="/${author}/status/${id}"><time>1h</time></a>
      </div>
      <div data-testid="tweetText">${text}</div>
    `;
    cell.appendChild(article);
    return { cell, article };
  }

  it('hides Discover more heading + subsequent recommendation cells while preserving opened post & thread replies, and cleans up on route/toggle', () => {
    expect(stylesCss).toContain('[data-xrai-discover-hidden="1"]');
    expect(stylesCss).toContain('display: none !important');

    const primary = document.createElement('div');
    primary.setAttribute('data-testid', 'primaryColumn');
    const timeline = document.createElement('section');
    timeline.setAttribute('aria-label', 'Timeline: Conversation');
    const list = document.createElement('div');

    const opened = makeCellTweet('100', 'maker', 'Opened post');
    // Even if a reply tweet's own text contains a heading saying "Discover more", it must NEVER trigger hiding!
    const trickyReply = makeCellTweet('101', 'other', ' legitimate reply ');
    const fakeHeadingInTweet = document.createElement('h2');
    fakeHeadingInTweet.textContent = 'Discover more';
    trickyReply.article.appendChild(fakeHeadingInTweet);

    const normalReply = makeCellTweet('102', 'maker', 'Author follow-up reply');

    const discoverCell = document.createElement('div');
    discoverCell.setAttribute('data-testid', 'cellInnerDiv');
    discoverCell.innerHTML = '<div><h2 role="heading">Discover more</h2></div>';

    const rec1 = makeCellTweet('901', 'viral1', 'Unrelated viral bait 1');
    const rec2 = makeCellTweet('902', 'viral2', 'Unrelated viral bait 2');

    list.append(opened.cell, trickyReply.cell, normalReply.cell, discoverCell, rec1.cell, rec2.cell);
    timeline.appendChild(list);
    primary.appendChild(timeline);

    const sidebar = document.createElement('div');
    sidebar.setAttribute('data-testid', 'sidebarColumn');
    sidebar.innerHTML = '<h2>More posts</h2><div id="sidebar-item">Trending</div>';
    document.body.append(primary, sidebar);

    let onTweetHandler = null;
    const observedIds = [];
    const ctx = bootXMain({
      config: { hideDiscoverMore: true },
      stubs: {
        XraiDetector: { onTweet(cb) { onTweetHandler = cb; }, start() {}, rescan() {} },
        XraiThreadCapture: { configure() {}, navigation() {}, observe(data) { observedIds.push(data.id); } },
      },
    });

    // Opened post + conversation replies above Discover more are NEVER hidden
    expect(opened.cell.hasAttribute('data-xrai-discover-hidden')).toBe(false);
    expect(trickyReply.cell.hasAttribute('data-xrai-discover-hidden')).toBe(false);
    expect(normalReply.cell.hasAttribute('data-xrai-discover-hidden')).toBe(false);

    // Discover more header cell + recommendation cells below ARE hidden
    expect(discoverCell.getAttribute('data-xrai-discover-hidden')).toBe('1');
    expect(rec1.cell.getAttribute('data-xrai-discover-hidden')).toBe('1');
    expect(rec2.cell.getAttribute('data-xrai-discover-hidden')).toBe('1');

    // Sidebar is untouched
    expect(sidebar.querySelector('[data-xrai-discover-hidden]')).toBeNull();

    // Emitting tweets in-place: conversation tweets accrue reading dwell; hidden recommendations are ignored
    onTweetHandler({ element: opened.article, data: { id: '100', author: 'maker', text: 'Opened post', mediaType: 'text' } });
    onTweetHandler({ element: rec1.article, data: { id: '901', author: 'viral1', text: 'Unrelated viral bait 1', mediaType: 'text' } });
    expect(observedIds).toEqual(['100']);

    // Toggle hideDiscoverMore off -> cleans up immediately
    ctx.updateConfig({ hideDiscoverMore: false });
    expect(document.querySelectorAll('[data-xrai-discover-hidden]').length).toBe(0);

    // Toggle back on -> re-hides
    ctx.updateConfig({ hideDiscoverMore: true });
    expect(discoverCell.getAttribute('data-xrai-discover-hidden')).toBe('1');
    expect(rec2.cell.getAttribute('data-xrai-discover-hidden')).toBe('1');

    // Navigate back to /home -> route watcher cleans up immediately
    window.happyDOM.setURL('https://x.com/home');
    ctx.intervals.forEach((fn) => fn());
    expect(document.querySelectorAll('[data-xrai-discover-hidden]').length).toBe(0);
  });
});
