import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const libSource = readFileSync(new URL('../../extension/lib/site-blocker.js', import.meta.url), 'utf8');
const workerSource = readFileSync(new URL('../../extension/background/site-blocker.js', import.meta.url), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));

function harness(initial = {}) {
  const data = clone(initial);
  const rules = new Map([[44, { id: 44, action: { type: 'allow' } }]]);
  const events = { installed: [], startup: [], changed: [], committed: [], error: [], history: [], fragment: [], replaced: [] };
  const frames = new Map();
  const navigations = [];
  const failures = { rules: 0, storage: 0 };
  const chrome = {
    runtime: {
      id: 'test-extension', getURL: (path) => `chrome-extension://test-extension/${path}`,
      onInstalled: { addListener: (fn) => events.installed.push(fn) },
      onStartup: { addListener: (fn) => events.startup.push(fn) },
    },
    storage: {
      local: {
        get: async (key) => ({ [key]: clone(data[key] ?? null) }),
        set: async (values) => {
          if (failures.storage-- > 0) throw new Error('disk full');
          Object.assign(data, clone(values));
          events.changed.forEach((fn) => fn({ rai_site_blocker: {} }, 'local'));
        },
      },
      onChanged: { addListener: (fn) => events.changed.push(fn) },
    },
    declarativeNetRequest: {
      updateDynamicRules: async ({ removeRuleIds, addRules }) => {
        if (failures.rules-- > 0) throw new Error('Chrome rejected rules');
        removeRuleIds.forEach((id) => rules.delete(id));
        addRules.forEach((rule) => rules.set(rule.id, clone(rule)));
      },
    },
    webNavigation: {
      getFrame: async ({ tabId }) => frames.get(tabId),
      onCommitted: { addListener: (fn) => events.committed.push(fn) },
      onErrorOccurred: { addListener: (fn) => events.error.push(fn) },
      onHistoryStateUpdated: { addListener: (fn) => events.history.push(fn) },
      onReferenceFragmentUpdated: { addListener: (fn) => events.fragment.push(fn) },
      onTabReplaced: { addListener: (fn) => events.replaced.push(fn) },
    },
    tabs: { update: async (tabId, update) => navigations.push({ tabId, ...update }) },
  };
  const context = vm.createContext({ chrome, URL, console });
  vm.runInContext(libSource + '\n' + workerSource, context);
  return { data, rules, failures, events, chrome, context, frames, navigations,
    lib: context.RaiSiteBlocker, worker: context.RaiSiteBlockerWorker };
}


export { harness, clone };
