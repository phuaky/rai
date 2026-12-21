#!/usr/bin/env node

// xrai Watch list — tweets about a watched topic (extension/content/x/watch.js,
// topics in extension/content/x/watch-topics.js).
//
// The extension never hides a watch tweet and logs it with `watch: <id>` and
// `source: "watch:<id>"` to the durable log, mirrored by the collector to
// data/events-x.jsonl. This CLI streams that file, keeps the latest record per
// tweet, and prints Markdown rows.
//
// Usage:
//   node scripts/watch.js [topic-id] [--since YYYY-MM-DD] [--rematch] [--file PATH]
//
//   topic-id   defaults to the first topic in watch-topics.js
//
//   --rematch  also run the extension's matcher over every logged tweet text,
//              to find tweets captured before the topic was added.

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'events-x.jsonl');
const WATCH_SRC = path.join(__dirname, '..', 'extension', 'content', 'x', 'watch.js');
const TOPICS_SRC = path.join(__dirname, '..', 'extension', 'content', 'x', 'watch-topics.js');

function loadMatcher() {
  const src = fs.readFileSync(TOPICS_SRC, 'utf8') + '\n' + fs.readFileSync(WATCH_SRC, 'utf8');
  return new Function(src + '\nreturn XraiWatch;')();
}

function localDate(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function isWatchRecord(r, topic, matcher) {
  if (r.watch === topic || String(r.source || '').startsWith('watch:' + topic)) return true;
  if (!matcher || !r.tweetId || !r.text) return false;
  const hit = matcher.match(r.text, r.author);
  return !!hit && hit.id === topic;
}

// Latest record per tweetId; keeps the longest text seen (read events carry snippets).
async function collect(file, topic, opts = {}) {
  const matcher = opts.rematch ? (opts.matcher || loadMatcher()) : null;
  const byId = new Map();
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch (e) { continue; }
    if (!r || !r.tweetId || !isWatchRecord(r, topic, matcher)) continue;
    const ts = r.ts || 0;
    const date = ts ? localDate(ts) : (r.date || '');
    if (opts.since && date && date < opts.since) continue;
    const id = String(r.tweetId);
    const prev = byId.get(id);
    const text = String(r.text || '');
    const longest = prev && prev.text.length > text.length ? prev.text : text;
    if (!prev || ts >= prev.ts) byId.set(id, { tweetId: id, author: r.author || (prev && prev.author) || '', ts, date, text: longest });
    else prev.text = longest;
  }
  return Array.from(byId.values()).sort((a, b) => b.ts - a.ts);
}

function cell(s) {
  return String(s || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
}

function toMarkdown(rows) {
  const out = ['| Captured | Author | Link | Text |', '|---|---|---|---|'];
  for (const r of rows) {
    const handle = /^\w{1,15}$/.test(r.author) ? r.author : 'i';
    out.push(`| ${r.date} | @${cell(r.author || '?')} | https://x.com/${handle}/status/${r.tweetId} | ${cell(r.text.slice(0, 200))} |`);
  }
  return out.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
  const firstTopic = () => { const t = loadMatcher().topics[0]; return t && t.id; };
  const topic = args.find((a, i) => !a.startsWith('--') && !['--since', '--file'].includes(args[i - 1])) || firstTopic();
  if (!topic) { console.error('no topic given and none in extension/content/x/watch-topics.js'); process.exit(1); }
  const since = opt('--since');
  if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) { console.error('--since must be YYYY-MM-DD'); process.exit(1); }
  const file = opt('--file') || DEFAULT_FILE;
  if (!fs.existsSync(file)) { console.error(`no event log at ${file} (start node scripts/collector.js)`); process.exit(1); }
  const rows = await collect(file, topic, { since, rematch: args.includes('--rematch') });
  console.log(toMarkdown(rows));
  console.log(`\n${rows.length} ${topic} tweet(s)${since ? ' since ' + since : ''}${args.includes('--rematch') ? ' (rematched)' : ''}`);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });

module.exports = { collect, toMarkdown, isWatchRecord };
