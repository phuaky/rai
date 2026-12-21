import { readFileSync } from 'fs';
import { join } from 'path';

const source = readFileSync(join(import.meta.dir, '../../extension/content/x/main.js'), 'utf8');

export function bootXMain(options = {}) {
  let onTweet = null;
  const configListeners = [];
  const order = [];
  const events = [];
  const intervals = [];
  const config = Object.assign({
    model: 'production-x',
    confidenceThreshold: 0.7,
    contentFilter: 'all',
    hideMethod: 'remove',
    hopNudge: false,
  }, options.config);

  const stubs = {
    chrome: {
      runtime: {
        id: 'x-main-test',
        lastError: undefined,
        sendMessage(message, callback) {
          if (message.action === 'checkHealth') callback({ available: true, classify: true, models: [config.model] });
        },
      },
    },
    RaiMemory: {
      init: async () => {}, startSession() {}, incrementStats() {},
      logEvent: (event) => events.push(event), mirrorEvent() {},
      getEvents: async () => [],
    },
    RaiConfig: {
      getConfig: () => ({
        then(callback) { callback(Object.assign({}, config)); return Promise.resolve(); },
      }),
      onChanged(platform, listener) { configListeners.push(listener); },
    },
    RaiClassifier: {
      setPaused() {}, configure() {}, onActivity() {}, checkCache: () => null, cacheResult() {},
      classify(id, payload, callback) {
        callback(options.stage1Result || {
          prediction: 'signal', confidence: 0.91, reason: 'useful', source: 'model', _model: config.model, _ms: 10,
        });
      },
    },
    RaiIndicator: {
      init() {}, update() {}, setActivity() {}, incrementHidden() {}, incrementKept() {}, setExtra() {},
    },
    RaiHopNudge: { init() {} },
    RaiHider: {
      show() { order.push('restored'); },
      blurPending() { order.push('pending'); },
      unblurPending() { order.push('revealed'); },
      hide() { order.push('hidden'); },
      addKeepLabel() { order.push('keep-label'); },
    },
    XraiDetector: { onTweet(callback) { onTweet = callback; }, start() {}, rescan() {} },
    XraiPrefilter: { prefilter: () => null },
    XraiThreadCapture: undefined,
  };

  if (options.stubs) Object.assign(stubs, options.stubs);

  new Function(
    'chrome', 'RaiMemory', 'RaiConfig', 'RaiClassifier',
    'RaiIndicator', 'RaiHopNudge', 'RaiHider', 'XraiDetector', 'XraiPrefilter',
    'XraiThreadCapture', 'setInterval', 'requestIdleCallback',
    readFileSync(join(import.meta.dir, '../../extension/content/core/filter-control.js'), 'utf8') + '\n' + source + '\nreturn XraiMain;'
  )(
    stubs.chrome, stubs.RaiMemory, stubs.RaiConfig, stubs.RaiClassifier,
    stubs.RaiIndicator, stubs.RaiHopNudge, stubs.RaiHider, stubs.XraiDetector,
    stubs.XraiPrefilter, stubs.XraiThreadCapture,
    (callback) => { intervals.push(callback); return intervals.length; }, () => 1
  );

  return {
    emit(dataOverrides = {}, element = null) {
      if (!element) {
        element = document.createElement('article');
        element.innerHTML = '<div data-testid="tweetText">tweet</div>';
      }
      document.body.appendChild(element);
      onTweet({
        element,
        data: Object.assign({
          id: 'tweet-1', text: 'A concrete AI release', author: 'maker', mediaType: 'text',
          hasImage: false, hasMedia: false, hasQuote: false, hasCard: false,
          isMediaOnly: false, isReply: false,
        }, dataOverrides),
      });
      return element;
    },
    updateConfig(changes) {
      Object.assign(config, changes);
      configListeners.forEach((listener) => listener(Object.assign({}, config)));
    },
    order,
    events,
    intervals,
    stubs,
  };
}
