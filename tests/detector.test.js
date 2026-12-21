import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

// Load detector source
const detectorSrc = readFileSync(join(import.meta.dir, '../extension/content/x/detector.js'), 'utf8');

// We need to extract the pure functions. The IIFE only exposes onTweet/start/stop,
// but we can eval a modified version that also exposes internal helpers for testing.
function loadDetectorInternals() {
  // Patch the IIFE to expose internals
  const patched = detectorSrc
    .replace(
      '    rescan: rescan,\n',
      '    rescan: rescan,\n    _extractTweetId: extractTweetId,\n    _extractAuthor: extractAuthor,\n    _extractData: extractData,\n'
    )
    .replace(/var XraiDetector\s*=\s*/, '');
  return eval(patched);
}

function createTweetArticle(author, tweetId) {
  const article = document.createElement('article');
  article.setAttribute('data-testid', 'tweet');

  // Author link
  const authorLink = document.createElement('a');
  authorLink.setAttribute('href', '/' + author);
  article.appendChild(authorLink);

  // Status link (with time element)
  const statusLink = document.createElement('a');
  statusLink.setAttribute('href', '/' + author + '/status/' + tweetId);
  statusLink.href = 'https://x.com/' + author + '/status/' + tweetId;
  const timeEl = document.createElement('time');
  timeEl.textContent = '2h';
  statusLink.appendChild(timeEl);
  article.appendChild(statusLink);

  // Tweet text
  const textDiv = document.createElement('div');
  textDiv.setAttribute('data-testid', 'tweetText');
  textDiv.textContent = 'This is a test tweet';
  article.appendChild(textDiv);

  return article;
}

describe('XraiDetector internals', () => {
  let detector;

  detector = loadDetectorInternals();

  describe('extractTweetId', () => {
    it('extracts tweet ID from status link', () => {
      const article = createTweetArticle('testuser', '1234567890');
      const id = detector._extractTweetId(article);
      expect(id).toBe('1234567890');
    });

    it('returns null for tweets without status links', () => {
      const article = document.createElement('article');
      article.innerHTML = '<div>No links here</div>';
      const id = detector._extractTweetId(article);
      expect(id).toBeNull();
    });

    it('extracts ID from time element parent link as fallback', () => {
      const article = document.createElement('article');
      const link = document.createElement('a');
      link.href = 'https://x.com/user/status/9876543210';
      const time = document.createElement('time');
      time.textContent = '3h';
      link.appendChild(time);
      article.appendChild(link);
      const id = detector._extractTweetId(article);
      expect(id).toBe('9876543210');
    });
  });

  describe('extractAuthor', () => {
    it('extracts author handle from profile link', () => {
      const article = createTweetArticle('swyx', '123');
      const author = detector._extractAuthor(article);
      expect(author).toBe('swyx');
    });

    it('returns null when no profile links exist', () => {
      const article = document.createElement('article');
      const link = document.createElement('a');
      link.setAttribute('href', 'https://external.com');
      article.appendChild(link);
      const author = detector._extractAuthor(article);
      expect(author).toBeNull();
    });
  });

  describe('permalink construction', () => {
    it('can construct a valid permalink from extracted data', async () => {
      const article = createTweetArticle('elonmusk', '1799999999999');
      const data = await detector._extractData(article);
      expect(data).not.toBeNull();
      const permalink = 'https://x.com/' + data.author + '/status/' + data.id;
      expect(permalink).toBe('https://x.com/elonmusk/status/1799999999999');
    });

    it('extractData returns null for tweets without IDs', async () => {
      const article = document.createElement('article');
      article.innerHTML = '<div>No tweet data</div>';
      const data = await detector._extractData(article);
      expect(data).toBeNull();
    });

    it('never clicks Show more buttons and prefers passive network cache when available', async () => {
      const article = createTweetArticle('karpathy', '1888888888888');
      article.querySelector('[data-testid="tweetText"]').textContent = 'Truncated preview…';
      const showMore = document.createElement('button');
      showMore.setAttribute('data-testid', 'tweet-text-show-more-link');
      showMore.textContent = 'Show more';
      let clicks = 0;
      showMore.addEventListener('click', () => { clicks++; });
      article.appendChild(showMore);

      // Without network payload: zero clicks, keeps DOM text and marks truncated
      const domOnly = await detector._extractData(article);
      expect(clicks).toBe(0);
      expect(domOnly.text).toBe('Truncated preview…');
      expect(domOnly.truncated).toBe(true);
      expect(domOnly.wasExpanded).toBe(false);

      // With passive network payload: zero clicks, upgrades to full text
      const fullNote = 'Truncated preview with complete 320-character technical postmortem details. '.repeat(5).trim();
      window.dispatchEvent(new CustomEvent('xrai-net-tweets', {
        detail: [{ id: '1888888888888', text: fullNote, author: 'karpathy', quotedText: '', inReplyToStatusId: null }]
      }));
      const upgraded = await detector._extractData(article);
      expect(clicks).toBe(0);
      expect(upgraded.text).toBe(fullNote);
      expect(upgraded.wasExpanded).toBe(true);
      expect(upgraded.truncated).toBe(false);
    });
  });
});

// X rebuilt its web frontend on 2026-12-10: no data-testid hooks. These fixtures
// mirror the live markup captured that week (classes stripped).
describe('XraiDetector 2026-12 DOM', () => {
  const detector = loadDetectorInternals();

  function feedCard(p, author, id, html) {
    const li = document.createElement('li');
    li.setAttribute('data-index', '0');
    li.innerHTML =
      `<div id="${p}x" role="article" tabindex="0" data-navigation-stop="" aria-labelledby="${p}-author ${p}-text" data-href="/${author}/status/${id}">` +
      `<a aria-hidden="true" tabindex="-1" href="/${author}/status/${id}"></a>` +
      `<article role="none"><div data-post-avatar="true"><a tabindex="-1" href="/${author}"><img alt="@${author}"></a></div>` +
      `<div id="${p}-author"><a href="/${author}"><div dir="auto">Display ${author}</div></a></div>` +
      `<a id="${p}-time" href="/${author}/status/${id}">2h</a>` +
      html + `</article></div>`;
    document.body.appendChild(li);
    return li.firstElementChild;
  }

  it('finds feed cards, extracts id/author/text/media, and ignores quote frames', async () => {
    document.body.innerHTML = '';
    const el = feedCard('_r_1_', 'addyosmani', '2131875184990986437',
      '<div dir="auto" lang="en"><span id="_r_1_-text">Learn, unlearn, relearn.</span></div>' +
      '<div id="_r_1_-attachments"><img alt="Image" src="https://pbs.twimg.com/media/HZY.jpg?format=jpg&name=large"></div>' +
      '<div data-slot="embedded-tweet-frame" role="link" data-navigation-stop="" data-href="/aidenybai/status/2131518476372398419">' +
      '<a aria-hidden="true" href="/aidenybai/status/2131518476372398419"></a><article><a href="/aidenybai">Aiden</a>' +
      '<div dir="auto" lang="en">the best engineers I know have gone through ego death</div></article></div>');

    const found = detector.findTweetElements(document);
    expect(found).toEqual([el]);
    expect(detector.isTweetElement(el.querySelector('[data-slot="embedded-tweet-frame"]'))).toBe(false);

    const data = await detector._extractData(el);
    expect(data.id).toBe('2131875184990986437');
    expect(data.author).toBe('addyosmani');
    expect(data.authorName).toBe('Display addyosmani');
    expect(data.text).toBe('Learn, unlearn, relearn.');
    expect(data.quotedText).toBe('the best engineers I know have gone through ego death');
    expect(data.hasQuote).toBe(true);
    expect(data.hasImage).toBe(true);
    expect(data.imageUrl).toContain('pbs.twimg.com/media/');
  });

  it('flags replies and truncation from the new markup', async () => {
    document.body.innerHTML = '';
    const el = feedCard('_r_2_', 'someone', '2131877336161071163',
      '<div id="_r_2_-reply">Replying to <a href="/addyosmani">@addyosmani</a></div>' +
      '<div dir="auto" lang="en"><span id="_r_2_-text">Long post start</span></div><button type="button" lang="en">Show more</button>' +
      '<div aria-label="Video" role="group"><video></video></div>');
    const data = await detector._extractData(el);
    expect(data.isReply).toBe(true);
    expect(data.truncated).toBe(true);
    expect(data.hasVideo).toBe(true);
    expect(data.text).toBe('Long post start');
  });

  it('finds the opened post on a status page via aria-current and delivers it to callbacks', async () => {
    document.body.innerHTML =
      '<main><section aria-labelledby="h1"><h2 id="h1">Conversation</h2><ul><li data-index="0">' +
      '<div tabindex="-1" data-navigation-stop=""><article><a href="/addyosmani">Addy</a>' +
      '<a id="_r_9_" href="/addyosmani/status/2131875184990986437" aria-current="page">14h</a>' +
      '<div dir="auto" lang="en">Learn, unlearn, relearn.</div></article></div></li></ul></section></main>';
    const focal = document.querySelector('[data-navigation-stop]');
    expect(detector.findTweetElements(document)).toEqual([focal]);
    const data = await detector._extractData(focal);
    expect(data.id).toBe('2131875184990986437');
    expect(data.author).toBe('addyosmani');
    expect(data.text).toBe('Learn, unlearn, relearn.');
    expect(detector.textNode(focal).textContent).toBe('Learn, unlearn, relearn.');
  });
});
