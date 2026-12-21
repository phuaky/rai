import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const source = readFileSync(join(import.meta.dir, '../extension/lib/config.js'), 'utf8');

function loadConfig(chrome) {
  return new Function('chrome', source + '\nreturn RaiConfig;')(chrome);
}

describe('config defaults and migrations', () => {
  it('sets clean per-platform defaults pointing at local raid', () => {
    const config = loadConfig();
    expect(config.DEFAULTS.x).toMatchObject({
      model: 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp',
      confidenceThreshold: 0.7,
      hideMethod: 'remove',
      collectorUrl: 'http://127.0.0.1:11435',
    });
    expect(config.DEFAULTS.youtube).toMatchObject({
      configVersion: 2,
      model: 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp',
      hideMethod: 'blur',
    });
  });

  it('migrates the former YouTube default model but preserves custom choices', async () => {
    function storageWith(stored) {
      const writes = [];
      return {
        writes,
        chrome: {
          storage: {
            local: {
              get(_key, callback) { callback({ ytrai_config: { ...stored } }); },
              set(value, callback) { writes.push(value); if (callback) callback(); },
            },
          },
        },
      };
    }

    const formerDefault = storageWith({ configVersion: 1, model: 'gemma2:2b' });
    const migrated = await loadConfig(formerDefault.chrome).getConfig('youtube');
    expect(migrated).toMatchObject({
      configVersion: 2,
      model: 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp',
    });
    expect(formerDefault.writes.at(-1).ytrai_config).toMatchObject({
      configVersion: 2,
      model: 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp',
    });

    const custom = storageWith({ configVersion: 1, model: 'custom-youtube-model' });
    expect(await loadConfig(custom.chrome).getConfig('youtube'))
      .toMatchObject({ configVersion: 2, model: 'custom-youtube-model' });
  });

  it('notifies listeners when settings change and unsubscribes cleanly', async () => {
    const config = loadConfig();
    const changes = [];
    const unsubscribe = config.onChanged('x', (next) => changes.push(next));
    await config.saveConfig('x', { hideDiscoverMore: false, confidenceThreshold: 0.85 });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ hideDiscoverMore: false, confidenceThreshold: 0.85 });
    unsubscribe();
    await config.saveConfig('x', { hideDiscoverMore: true });
    expect(changes).toHaveLength(1);
  });

  it('migrates both former shared defaults once without changing deliberate settings', async () => {
    const old = 'dhiltgen/gemma4:e2b-mlx-bf16';
    const next = 'dhiltgen/gemma4:e2b-it-q8_0-llamacpp';
    for (const platform of ['x', 'youtube']) {
      const key = platform === 'x' ? 'xrai_config' : 'ytrai_config';
      for (const [storedModel, version, expected] of [[old, undefined, next], ['custom-model', undefined, 'custom-model'], [old, 1, old]]) {
        const stored = {
          model: storedModel, modelConfigVersion: version,
          configVersion: platform === 'x' ? 3 : 2,
          hideMethod: 'collapse', confidenceThreshold: 0.85,
        };
        const writes = [];
        const chrome = { storage: { local: {
          get(_key, callback) { callback({ [key]: stored }); },
          set(value) { writes.push(value); },
        } } };
        expect(await loadConfig(chrome).getConfig(platform)).toMatchObject({
          model: expected, modelConfigVersion: 1,
          hideMethod: 'collapse', confidenceThreshold: 0.85,
        });
        expect(writes).toHaveLength(version ? 0 : 1);
      }
    }
  });
});

it('syncs filtering changes from another tab and keeps the other site enabled', async () => {
  let changed;
  const config = loadConfig({ storage: { onChanged: { addListener(fn) { changed = fn; } } } });
  const updates = [];
  config.onChanged('x', cfg => updates.push(cfg));
  changed({ xrai_config: { newValue: { filterEnabled: false } } }, 'local');
  expect((await config.getConfig('x')).filterEnabled).toBe(false);
  expect((await config.getConfig('youtube')).filterEnabled).toBe(true);
  expect(updates).toHaveLength(1);
});
