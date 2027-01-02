const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const appJsPath = path.join(ROOT, 'src', 'renderer', 'app.js');
const holidayJsPath = path.join(ROOT, 'src', 'renderer', 'features', 'holiday.js');
const indexHtmlPath = path.join(ROOT, 'src', 'renderer', 'index.html');
const rolloutJsPath = path.join(ROOT, 'src', 'renderer', 'ui', 'release-theme-rollout.js');
const registryJsonPath = path.join(ROOT, 'src', 'shared', 'release-theme-actions.json');

const rollout = require(rolloutJsPath);

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    }
  };
}

function createHolidayHarness(storage) {
  const calls = [];
  const api = {
    setTet(on) {
      calls.push(['setTet', on]);
      storage.setItem('eclipse_tet', on ? 'on' : 'off');
    },
    set(on) {
      calls.push(['set', on]);
      storage.setItem('eclipse_holiday', on ? 'on' : 'off');
    },
    sync() {
      calls.push(['sync']);
    }
  };
  return { api, calls };
}

test('index.html loads holiday.js before app.js', () => {
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const holidayIdx = html.indexOf('src="features/holiday.js"');
  const appIdx = html.indexOf('src="app.js"');
  assert.ok(holidayIdx !== -1, 'holiday.js script tag should exist');
  assert.ok(appIdx !== -1, 'app.js script tag should exist');
  assert.ok(holidayIdx < appIdx, 'holiday.js should load before app.js');
});

test('app.js reconciles seasonal app icon for tet, christmas, and none/null with IPC dedupe', () => {
  const appSrc = fs.readFileSync(appJsPath, 'utf8');
  assert.match(appSrc, /_lastSeasonalIpcSeason/);
  assert.match(appSrc, /if \(normalized === _lastSeasonalIpcSeason\) return;/);
  assert.match(appSrc, /setSeasonalAppIcon\(activeHoliday === 'tet' \|\| activeHoliday === 'christmas' \? activeHoliday : null\);/);
});

test('holiday.js never mutates eclipse_app_icon or #nav-home-app-icon directly', () => {
  const holidaySrc = fs.readFileSync(holidayJsPath, 'utf8');
  assert.equal(holidaySrc.includes('eclipse_app_icon'), false);
  assert.equal(holidaySrc.includes('nav-home-app-icon'), false);
});

test('release-theme-actions.json does not target already-published v1.6.2', () => {
  const registry = JSON.parse(fs.readFileSync(registryJsonPath, 'utf8'));
  const versions = Object.keys(registry.releases || {});
  assert.ok(versions.length > 0, 'registry should define at least one release');
  for (const ver of versions) {
    assert.equal(
      rollout.compareVersions(ver, '1.6.2') > 0,
      true,
      `release registry entry ${ver} must be newer than already-published 1.6.2`
    );
  }
});

test('rollout applies holiday-tet via EclipseHoliday.setTet(true) + sync() and reverts cleanly', () => {
  const storage = createMemoryStorage({
    eclipse_holiday: 'off',
    eclipse_app_icon: 'neon-dark'
  });
  const { api, calls } = createHolidayHarness(storage);
  const registry = {
    schemaVersion: 1,
    releases: {
      '1.6.3': { featuredThemeId: 'holiday-tet', autoApplyOnUpgrade: true }
    }
  };

  const res = rollout.evaluateUpgradeRollout({
    currentVersion: '1.6.3',
    lastSeenVersion: '1.6.2',
    registry,
    storage,
    root: { EclipseHoliday: api }
  });

  assert.equal(res.active, true);
  assert.equal(res.state.status, 'applied');
  assert.equal(storage.getItem('eclipse_tet'), 'on');
  assert.deepEqual(calls, [['setTet', true], ['sync']]);

  calls.length = 0;
  const reverted = rollout.revertRolloutTheme({ storage, root: { EclipseHoliday: api } });
  assert.equal(reverted.status, 'reverted');
  assert.equal(storage.getItem('eclipse_tet'), null);
  assert.equal(storage.getItem('eclipse_holiday'), 'off');
  assert.equal(storage.getItem('eclipse_app_icon'), 'neon-dark');
  assert.deepEqual(calls, [['sync']]);
});

test('rollout recovers pending_apply on crash and prevents duplicate rollout after keep/revert', () => {
  const storage = createMemoryStorage({
    [rollout.STATE_KEY]: JSON.stringify({
      version: '1.6.3',
      previousVersion: '1.6.2',
      themeId: 'holiday-tet',
      status: 'pending_apply',
      backup: { tetPref: 'off', xmasPref: null }
    })
  });
  const { api, calls } = createHolidayHarness(storage);
  const registry = {
    schemaVersion: 1,
    releases: {
      '1.6.3': { featuredThemeId: 'holiday-tet', autoApplyOnUpgrade: true }
    }
  };

  const recovered = rollout.evaluateUpgradeRollout({
    currentVersion: '1.6.3',
    lastSeenVersion: '1.6.3',
    registry,
    storage,
    root: { EclipseHoliday: api }
  });

  assert.equal(recovered.active, true);
  assert.equal(recovered.retried, true);
  assert.equal(recovered.state.status, 'applied');
  assert.deepEqual(calls, [['setTet', true], ['sync']]);

  const kept = rollout.keepRolloutTheme({ storage });
  assert.equal(kept.status, 'resolved');

  const secondRun = rollout.evaluateUpgradeRollout({
    currentVersion: '1.6.3',
    lastSeenVersion: '1.6.3',
    registry,
    storage,
    root: { EclipseHoliday: api }
  });
  assert.equal(secondRun.active, false);
  assert.equal(secondRun.reason, 'already-resolved');
});

test('rollout skips first-install, same-version, downgrade, and unknown adapter IDs safely', () => {
  const storage = createMemoryStorage();
  const { api } = createHolidayHarness(storage);
  const registry = {
    schemaVersion: 1,
    releases: {
      '1.6.3': { featuredThemeId: 'unknown-theme-id', autoApplyOnUpgrade: true }
    }
  };

  assert.equal(
    rollout.evaluateUpgradeRollout({ currentVersion: '1.6.3', lastSeenVersion: '', registry, storage, root: { EclipseHoliday: api } }).reason,
    'first-install'
  );
  assert.equal(
    rollout.evaluateUpgradeRollout({ currentVersion: '1.6.3', lastSeenVersion: '1.6.3', registry, storage, root: { EclipseHoliday: api } }).reason,
    'same-version'
  );
  assert.equal(
    rollout.evaluateUpgradeRollout({ currentVersion: '1.6.2', lastSeenVersion: '1.6.3', registry, storage, root: { EclipseHoliday: api } }).reason,
    'downgrade'
  );
  assert.equal(
    rollout.evaluateUpgradeRollout({ currentVersion: '1.6.3', lastSeenVersion: '1.6.2', registry, storage, root: { EclipseHoliday: api } }).reason,
    'unallowlisted-theme'
  );
});
