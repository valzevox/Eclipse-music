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
