const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const registryPath = path.join(ROOT, 'src', 'shared', 'release-theme-actions.json');
const rollout = require('../src/renderer/ui/release-theme-rollout.js');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); }
  };
}

test('release-theme-actions.json passes schema and adapter validation', () => {
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  assert.equal(registry.schemaVersion, 1);
  assert.ok(registry.releases && typeof registry.releases === 'object');

  for (const [ver, entry] of Object.entries(registry.releases)) {
    assert.ok(/^\d+\.\d+\.\d+/.test(ver), `Invalid version key: ${ver}`);
    assert.ok(Array.isArray(entry.introducedThemeIds) && entry.introducedThemeIds.length > 0);
    const unique = new Set(entry.introducedThemeIds);
    assert.equal(unique.size, entry.introducedThemeIds.length, `Duplicate theme IDs in ${ver}`);
    assert.ok(unique.has(entry.featuredThemeId), `featuredThemeId must be in introducedThemeIds for ${ver}`);
    assert.ok(rollout.getAdapter(entry.featuredThemeId), `Missing allowlisted adapter for ${entry.featuredThemeId}`);
    assert.ok(entry.notification && entry.notification.title && entry.notification.keepLabel && entry.notification.revertLabel);
  }
});

test('rollout never fires on fresh install, same-version restart, or downgrade', () => {
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const storage = createMemoryStorage();

  const fresh = rollout.evaluateUpgradeRollout({ currentVersion: '1.6.2', lastSeenVersion: '', registry, storage });
  assert.equal(fresh.active, false);
  assert.equal(fresh.reason, 'first-install');

  const same = rollout.evaluateUpgradeRollout({ currentVersion: '1.6.2', lastSeenVersion: '1.6.2', registry, storage });
  assert.equal(same.active, false);
  assert.equal(same.reason, 'same-version');

  const down = rollout.evaluateUpgradeRollout({ currentVersion: '1.6.1', lastSeenVersion: '1.6.2', registry, storage });
  assert.equal(down.active, false);
  assert.equal(down.reason, 'downgrade');
});

test('rollout applies on upgrade, supports keep and revert, and recovers from crash', () => {
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const storage = createMemoryStorage({ eclipse_tet: 'off' });
  const calls = [];
  const fakeRoot = {
    EclipseHoliday: {
      setTet(val) { calls.push(['setTet', val]); },
      sync() { calls.push(['sync']); }
    }
  };

  const res = rollout.evaluateUpgradeRollout({
    currentVersion: '1.6.3',
    lastSeenVersion: '1.6.2',
    registry,
    storage,
    root: fakeRoot
  });
  assert.equal(res.active, true);
  assert.equal(res.state.status, 'applied');
  assert.deepEqual(calls, [['setTet', true], ['sync']]);

  // Revert restores previous preference
  const reverted = rollout.revertRolloutTheme({ storage, root: fakeRoot });
  assert.equal(reverted.status, 'reverted');
  assert.equal(storage.getItem('eclipse_tet'), 'off');
  assert.deepEqual(calls, [['setTet', true], ['sync'], ['setTet', false], ['sync']]);

  // Crash recovery: pending_apply retries cleanly
  const crashStorage = createMemoryStorage({
    [rollout.STATE_KEY]: JSON.stringify({
      version: '1.6.3',
      previousVersion: '1.6.2',
      themeId: 'holiday-tet',
      status: 'pending_apply',
      backup: { tetPref: 'auto' }
    })
  });
  const recovered = rollout.evaluateUpgradeRollout({
    currentVersion: '1.6.3',
    lastSeenVersion: '1.6.3',
    registry,
    storage: crashStorage,
    root: fakeRoot
  });
  assert.equal(recovered.active, true);
  assert.equal(recovered.retried, true);
  assert.equal(recovered.state.status, 'applied');

  const kept = rollout.keepRolloutTheme({ storage: crashStorage });
  assert.equal(kept.status, 'resolved');
});

test('revert restores exact raw seasonal preferences without normalizing via setTet/set', () => {
  const cases = [undefined, 'on', 'off', '1', '0'];

  for (const initialVal of cases) {
    // Tet rollout revert
    const tetInitial = {
      eclipse_holiday: '1',
      eclipse_app_icon: 'tet-icon'
    };
    if (initialVal !== undefined) tetInitial.eclipse_tet = initialVal;
    const tetStorage = createMemoryStorage(tetInitial);
    const tetCalls = [];
    const tetRoot = {
      EclipseHoliday: {
        setTet(val) {
          tetCalls.push(['setTet', val]);
          // Simulate seasonal-window normalization that would overwrite '1'/'0' if called on revert
          tetStorage.setItem('eclipse_tet', val ? 'on' : 'off');
        },
        sync() { tetCalls.push(['sync']); }
      }
    };
    const tetRegistry = {
      schemaVersion: 1,
      releases: {
        '1.6.3': {
          featuredThemeId: 'holiday-tet',
          introducedThemeIds: ['holiday-tet'],
          autoApplyOnUpgrade: true,
          notification: { title: 'T', keepLabel: 'K', revertLabel: 'R' }
        }
      }
    };
    rollout.evaluateUpgradeRollout({
      currentVersion: '1.6.3',
      lastSeenVersion: '1.6.2',
      registry: tetRegistry,
      storage: tetStorage,
      root: tetRoot
    });
    tetCalls.length = 0;
    const tetReverted = rollout.revertRolloutTheme({ storage: tetStorage, root: tetRoot });
    assert.equal(tetReverted.status, 'reverted');
    assert.equal(tetStorage.getItem('eclipse_tet'), initialVal === undefined ? null : initialVal);
    assert.equal(tetStorage.getItem('eclipse_holiday'), '1');
    assert.equal(tetStorage.getItem('eclipse_app_icon'), 'tet-icon');
    assert.deepEqual(tetCalls, [['sync']]);

    // Christmas rollout revert
    const xmasInitial = {
      eclipse_tet: '1',
      eclipse_app_icon: 'xmas-icon'
    };
    if (initialVal !== undefined) xmasInitial.eclipse_holiday = initialVal;
    const xmasStorage = createMemoryStorage(xmasInitial);
    const xmasCalls = [];
    const xmasRoot = {
      EclipseHoliday: {
        set(val) {
          xmasCalls.push(['set', val]);
          xmasStorage.setItem('eclipse_holiday', val ? 'on' : 'off');
        },
        sync() { xmasCalls.push(['sync']); }
      }
    };
    const xmasRegistry = {
      schemaVersion: 1,
      releases: {
        '1.6.3': {
          featuredThemeId: 'holiday-christmas',
          introducedThemeIds: ['holiday-christmas'],
          autoApplyOnUpgrade: true,
          notification: { title: 'X', keepLabel: 'K', revertLabel: 'R' }
        }
      }
    };
    rollout.evaluateUpgradeRollout({
      currentVersion: '1.6.3',
      lastSeenVersion: '1.6.2',
      registry: xmasRegistry,
      storage: xmasStorage,
      root: xmasRoot
    });
    xmasCalls.length = 0;
    const xmasReverted = rollout.revertRolloutTheme({ storage: xmasStorage, root: xmasRoot });
    assert.equal(xmasReverted.status, 'reverted');
    assert.equal(xmasStorage.getItem('eclipse_holiday'), initialVal === undefined ? null : initialVal);
    assert.equal(xmasStorage.getItem('eclipse_tet'), '1');
    assert.equal(xmasStorage.getItem('eclipse_app_icon'), 'xmas-icon');
    assert.deepEqual(xmasCalls, [['sync']]);
  }
});

test('version registry targets 1.6.3 while package.json remains at 1.6.2', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  assert.equal(pkg.version, '1.6.2');
  assert.ok(registry.releases['1.6.3']);
  assert.equal(registry.releases['1.6.3'].featuredThemeId, 'holiday-tet');
});
