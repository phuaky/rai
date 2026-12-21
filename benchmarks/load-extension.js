// Loads the REAL production artifacts (prompts, parsers, prefilters, config defaults)
// so evals and regression tests can never drift from production.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const prompts = require('../scripts/raid/prompts.js');

const ROOT = path.join(__dirname, '..');

function loadSource(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function loadPrefilter() {
  return new Function(loadSource('extension/content/x/prefilter.js') + '\nreturn XraiPrefilter;')();
}

function loadYoutubePrefilter() {
  return new Function(loadSource('extension/content/youtube/prefilter.js') + '\nreturn YtraiPrefilter;')();
}

function loadYoutubePolicy() {
  return new Function(loadSource('extension/content/youtube/policy.js') + '\nreturn YtraiPolicy;')();
}

function loadHops() {
  return new Function(loadSource('extension/lib/hops.js') + '\nreturn RaiHops;')();
}

// Prompts + parsers + local Ollama callers (single source of truth in scripts/raid/prompts.js)
function loadWorker() {
  return {
    X_CLASSIFY_SYSTEM: prompts.X_CLASSIFY_SYSTEM,
    YT_CLASSIFY_SYSTEM: prompts.YT_CLASSIFY_SYSTEM,
    TEXT_KEEP_ALIVE: prompts.TEXT_KEEP_ALIVE,
    TEXT_NUM_CTX: prompts.TEXT_NUM_CTX,
    parseXClassification: prompts.parseXClassification,
    parseYoutubeClassification: prompts.parseYoutubeClassification,
    classifyX: prompts.classifyX,
    classifyYoutube: prompts.classifyYoutube,
    classifyThread: prompts.classifyThread,
    checkHealth: prompts.checkOllamaHealth,
    RaiThreadContext: prompts.loadThreadContext(),
    scheduleText: prompts.scheduleText,
  };
}

function loadConfigDefaults() {
  return new Function(loadSource('extension/lib/config.js') + '\nreturn RaiConfig.DEFAULTS;')();
}

function loadGolden() {
  return JSON.parse(loadSource('benchmarks/golden-x.json'));
}

function loadGoldenYoutube() {
  return JSON.parse(loadSource('benchmarks/golden-youtube.json'));
}

function toPrefilterData(item) {
  return {
    text: item.text,
    hasMedia: !!item.media && item.media !== 'text',
    hasVideo: item.media === 'video',
    hasImage: item.media === 'image',
  };
}

function toUserMessage(item) {
  return prompts.toXUserMessage(item);
}

function decide(prefilterResult, modelResult, threshold) {
  if (prefilterResult) {
    return { decision: 'hidden', stage: 'prefilter', reason: prefilterResult.reason, confidence: prefilterResult.confidence };
  }
  if (modelResult.prediction === 'noise' && modelResult.confidence >= threshold) {
    return { decision: 'hidden', stage: 'model', reason: modelResult.reason, confidence: modelResult.confidence };
  }
  return { decision: 'shown', stage: 'model', reason: modelResult.reason, confidence: modelResult.confidence };
}

function isSignalTier(tier) {
  return tier === 'signal' || tier === 'critical-signal';
}

function toYoutubePrefilterData(item) {
  return { title: item.title, channel: item.channel };
}

function toYoutubeUserMessage(item) {
  return prompts.toYoutubeUserMessage(item);
}

function decideYoutube(prefilterResult, modelResult, keepMotivational, threshold) {
  const result = prefilterResult
    ? { category: prefilterResult.category, confidence: prefilterResult.confidence, source: 'prefilter:' + prefilterResult.reason }
    : { category: modelResult.category, confidence: modelResult.confidence, source: 'model' };
  if (modelResult._error) result._error = true;
  const verdict = loadYoutubePolicy().decide(result, { keepMotivational, threshold });
  return {
    decision: verdict.decision,
    stage: result.source.indexOf('prefilter') === 0 ? 'prefilter' : 'model',
    category: verdict.category,
    confidence: verdict.confidence,
    cause: verdict.cause,
  };
}

function isKeepTier(tier) {
  return tier === 'music' || tier === 'motivational' || tier === 'useful';
}

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

module.exports = {
  loadPrefilter,
  loadYoutubePrefilter,
  loadYoutubePolicy,
  loadHops,
  loadWorker,
  loadConfigDefaults,
  loadGolden,
  loadGoldenYoutube,
  toPrefilterData,
  toUserMessage,
  toYoutubePrefilterData,
  toYoutubeUserMessage,
  decide,
  decideYoutube,
  isSignalTier,
  isKeepTier,
  sha,
};
