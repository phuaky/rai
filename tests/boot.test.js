// Boot smoke test: execute every content-script file in exact manifest order
// (one shared scope per platform for isolated-world bundles, plus separate
// MAIN-world document_start scripts) and assert the whole chain runs without
// throwing and the pill appears for isolated-world platform bundles.
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import 'fake-indexeddb/auto';

const root = join(import.meta.dir, '..');
const manifest = JSON.parse(readFileSync(join(root, 'extension/manifest.json'), 'utf8'));

function chromeStub() {
  return {
    runtime: {
      id: 'boot-test',
      lastError: undefined,
      sendMessage: (msg, cb) => { if (cb) cb(undefined); },
      onMessage: { addListener() {} }
    },
    storage: {
      local: {
        get: (keys, cb) => cb({}),
        set: (obj, cb) => { if (cb) cb(); },
        remove: (keys, cb) => { if (cb) cb(); }
      },
      onChanged: { addListener() {} }
    }
  };
}

if (typeof globalThis.IntersectionObserver === 'undefined') {
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

describe('content-script boot (manifest order)', () => {
  const isolatedBlocks = manifest.content_scripts.filter((b) => b.world !== 'MAIN');
  const mainWorldBlocks = manifest.content_scripts.filter((b) => b.world === 'MAIN');

  for (const block of isolatedBlocks) {
    const platform = block.matches[0].includes('youtube') ? 'youtube' : 'x';

    it(`${platform} (isolated world): all ${block.js.length} files execute and the pill appears`, async () => {
      document.body.innerHTML = '';
      const src = block.js
        .map((f) => readFileSync(join(root, 'extension', f), 'utf8'))
        .join('\n;\n');

      // Shared function scope = every file's top-level `var` is visible to
      // the later files, mirroring Chrome's per-frame isolated world.
      new Function('chrome', src)(chromeStub());

      // start() resolves config via (stubbed) storage before creating the pill.
      await new Promise((r) => setTimeout(r, 50));
      expect(document.getElementById('xrai-pill')).not.toBe(null);
    });
  }

  it('MAIN-world content scripts execute cleanly at document_start without chrome extension APIs', () => {
    expect(mainWorldBlocks.length).toBeGreaterThan(0);
    for (const block of mainWorldBlocks) {
      expect(block.run_at).toBe('document_start');
      const src = block.js
        .map((f) => readFileSync(join(root, 'extension', f), 'utf8'))
        .join('\n;\n');
      expect(() => new Function('chrome', src)(undefined)).not.toThrow();
    }
  });
});
