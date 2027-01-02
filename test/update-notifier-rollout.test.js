const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const notifierSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'ui', 'update-notifier.js'), 'utf8');
const rollout = require('../src/renderer/ui/release-theme-rollout.js');

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); }
  };
}

function createFakeElement(id = '') {
  const listeners = {};
  return {
    id,
    innerHTML: '',
    textContent: '',
    disabled: false,
    style: { cssText: '' },
    classList: {
      add() {},
      remove() {},
      contains() { return false; }
    },
    addEventListener(ev, fn) { listeners[ev] = fn; },
    appendChild() {},
    remove() {},
    querySelector() { return createFakeElement(); },
    querySelectorAll() { return []; },
    click() { if (listeners.click) listeners.click(); }
  };
}

async function runStartupHarness({
  currentVersion = '1.6.3',
  initialStorage = {},
  fetchHandler,
  rolloutImpl = rollout
}) {
  const localStorage = createStorage(initialStorage);
  const store = {
    get(k) { return localStorage.getItem(k); },
    set(k, v) { localStorage.setItem(k, v); },
    remove(k) { localStorage.removeItem(k); }
  };

  const modalEvents = [];
  const holidayCalls = [];
  const windowObj = {
    store,
    localStorage,
    EclipseReleaseThemeRollout: rolloutImpl,
    EclipseHoliday: {
      setTet(v) { holidayCalls.push(['setTet', v]); },
      set(v) { holidayCalls.push(['set', v]); },
      sync() { holidayCalls.push(['sync']); }
    },
    electronAPI: {
      getAppVersion: async () => currentVersion,
      onUpdateAvailable: () => {},
      onUpdateDownloadProgress: () => {},
      onUpdateDownloaded: () => {},
      onUpdateError: () => {}
    },
    openSettings: () => {}
  };

  const documentObj = {
    getElementById(id) {
      if (id === 'update-modal') {
        return {
          ...createFakeElement(id),
          classList: {
            add(c) { modalEvents.push(['add', c]); },
            remove(c) { modalEvents.push(['remove', c]); },
            contains() { return false; }
          }
        };
      }
      return createFakeElement(id);
    },
    createElement() { return createFakeElement(); },
    body: {
      ...createFakeElement('body'),
      appendChild(el) { modalEvents.push(['appendChild', el && el.id]); }
    }
  };

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    localStorage,
    store,
    fetch: fetchHandler,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    Promise,
    JSON,
    URL
  });
  windowObj.window = windowObj;

  vm.runInContext(notifierSrc, context, { filename: 'update-notifier.js' });
  // Allow async startup IIFEs and microtasks to settle
  await new Promise((r) => setTimeout(r, 30));

  return { localStorage, modalEvents, holidayCalls, getStoreVal: (k) => JSON.parse(localStorage.getItem(k)) };
}

const VALID_REGISTRY = {
  schemaVersion: 1,
  releases: {
    '1.6.3': {
      featuredThemeId: 'holiday-tet',
      introducedThemeIds: ['holiday-tet'],
      autoApplyOnUpgrade: true,
      notification: {
        title: 'Tet theme',
        description: 'Desc',
        keepLabel: 'Keep',
        revertLabel: 'Revert',
        settingsLabel: 'Settings'
      }
    }
  }
};

test('update-notifier startup: valid registry with rollout advances last_seen_version and applies theme', async () => {
  const { localStorage, holidayCalls, getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      eclipse_tet: 'off',
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    fetchHandler: async (url) => {
      if (String(url).includes('release-theme-actions.json')) {
        return { ok: true, json: async () => VALID_REGISTRY };
      }
      return { ok: false };
    }
  });

  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.3');
  assert.ok(holidayCalls.some((c) => c[0] === 'setTet' && c[1] === true));
  const state = JSON.parse(localStorage.getItem(rollout.STATE_KEY));
  assert.equal(state.status, 'applied');
});

test('update-notifier startup: valid registry with no rollout for version advances last_seen_version', async () => {
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.4',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.3'),
      'eclipse_release_notes_1.6.4': JSON.stringify('Notes')
    },
    fetchHandler: async (url) => {
      if (String(url).includes('release-theme-actions.json')) {
        return { ok: true, json: async () => VALID_REGISTRY };
      }
      return { ok: false };
    }
  });

  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.4');
});

test('update-notifier startup: registry fetch failure does NOT advance last_seen_version', async () => {
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    fetchHandler: async (url) => {
      if (String(url).includes('release-theme-actions.json')) {
        throw new Error('network error');
      }
      return { ok: false };
    }
  });

  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.2');
});

test('update-notifier startup: invalid registry JSON does NOT advance last_seen_version', async () => {
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    fetchHandler: async (url) => {
      if (String(url).includes('release-theme-actions.json')) {
        return { ok: true, json: async () => { throw new SyntaxError('Unexpected token'); } };
      }
      return { ok: false };
    }
  });

  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.2');
});

test('update-notifier startup: rollout evaluation error does NOT advance last_seen_version', async () => {
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    fetchHandler: async (url) => {
      if (String(url).includes('release-theme-actions.json')) {
        return { ok: true, json: async () => VALID_REGISTRY };
      }
      return { ok: false };
    },
    rolloutImpl: {
      ...rollout,
      evaluateUpgradeRollout() { throw new Error('eval boom'); }
    }
  });

  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.2');
});

test('update-notifier startup: pending_apply crash recovery and unresolved applied recovery', async () => {
  // pending_apply recovery
  const pending = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.3'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes'),
      [rollout.STATE_KEY]: JSON.stringify({
        version: '1.6.3',
        previousVersion: '1.6.2',
        themeId: 'holiday-tet',
        status: 'pending_apply',
        backup: { tetPref: 'off' }
      })
    },
    fetchHandler: async (url) => {
      if (String(url).includes('release-theme-actions.json')) {
        return { ok: true, json: async () => VALID_REGISTRY };
      }
      return { ok: false };
    }
  });
  assert.equal(JSON.parse(pending.localStorage.getItem(rollout.STATE_KEY)).status, 'applied');
  assert.ok(pending.modalEvents.some((e) => e[0] === 'appendChild'));

  // unresolved applied recovery
  const applied = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.3'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes'),
      [rollout.STATE_KEY]: JSON.stringify({
        version: '1.6.3',
        previousVersion: '1.6.2',
        themeId: 'holiday-tet',
        status: 'applied',
        backup: { tetPref: 'off' }
      })
    },
    fetchHandler: async (url) => {
      if (String(url).includes('release-theme-actions.json')) {
        return { ok: true, json: async () => VALID_REGISTRY };
      }
      return { ok: false };
    }
  });
  assert.ok(applied.modalEvents.some((e) => e[0] === 'appendChild'));
});

test('update-notifier startup: missing EclipseReleaseThemeRollout fails closed and does NOT advance last_seen_version', async () => {
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    rolloutImpl: null,
    fetchHandler: async () => ({ ok: true, json: async () => VALID_REGISTRY })
  });

  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.2');
});

test('update-notifier startup: HTTP non-success registry response fails closed', async () => {
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    fetchHandler: async (url) => {
      if (String(url).includes('release-theme-actions.json')) {
        return { ok: false, status: 503 };
      }
      return { ok: false };
    }
  });

  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.2');
});

for (const [label, payload] of [
  ['JSON null', null],
  ['JSON array', []],
  ['empty object {}', {}],
  ['unsupported schemaVersion', { schemaVersion: 2, releases: {} }],
  ['missing releases', { schemaVersion: 1 }],
  ['releases as array', { schemaVersion: 1, releases: [] }],
  ['releases as string', { schemaVersion: 1, releases: 'invalid' }],
  ['releases as null', { schemaVersion: 1, releases: null }],
  ['invalid release entry for current version', {
    schemaVersion: 1,
    releases: {
      '1.6.3': {
        featuredThemeId: 'holiday-tet',
        introducedThemeIds: ['holiday-tet'],
        notification: { title: '', description: 'Desc', keepLabel: 'K', revertLabel: 'R', settingsLabel: 'S' }
      }
    }
  }],
  ['unallowlisted theme ID', {
    schemaVersion: 1,
    releases: {
      '1.6.3': {
        featuredThemeId: 'unallowlisted-theme',
        introducedThemeIds: ['unallowlisted-theme'],
        autoApplyOnUpgrade: true,
        notification: { title: 'T', description: 'D', keepLabel: 'K', revertLabel: 'R', settingsLabel: 'S' }
      }
    }
  }]
]) {
  test(`update-notifier startup: invalid registry (${label}) fails closed`, async () => {
    const { getStoreVal } = await runStartupHarness({
      currentVersion: '1.6.3',
      initialStorage: {
        eclipse_last_seen_version: JSON.stringify('1.6.2'),
        'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
      },
      fetchHandler: async (url) => {
        if (String(url).includes('release-theme-actions.json')) {
          return { ok: true, json: async () => payload };
        }
        return { ok: false };
      }
    });

    assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.2');
  });
}

test('update-notifier startup: empty releases {} is valid no-rollout and advances last_seen_version', async () => {
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    fetchHandler: async (url) => {
      if (String(url).includes('release-theme-actions.json')) {
        return { ok: true, json: async () => ({ schemaVersion: 1, releases: {} }) };
      }
      return { ok: false };
    }
  });

  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.3');
});

test('update-notifier startup: repeated startup retry succeeds once dependency and registry become valid', async () => {
  const firstRun = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      eclipse_tet: 'off',
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    rolloutImpl: null,
    fetchHandler: async () => ({ ok: false, status: 500 })
  });
  assert.equal(firstRun.getStoreVal('eclipse_last_seen_version'), '1.6.2');

  const persistedAfterFail = {
    eclipse_last_seen_version: firstRun.localStorage.getItem('eclipse_last_seen_version'),
    eclipse_tet: firstRun.localStorage.getItem('eclipse_tet'),
    'eclipse_release_notes_1.6.3': firstRun.localStorage.getItem('eclipse_release_notes_1.6.3')
  };

  const secondRun = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: persistedAfterFail,
    rolloutImpl: rollout,
    fetchHandler: async (url) => {
      if (String(url).includes('release-theme-actions.json')) {
        return { ok: true, json: async () => VALID_REGISTRY };
      }
      return { ok: false };
    }
  });
  assert.equal(secondRun.getStoreVal('eclipse_last_seen_version'), '1.6.3');
  assert.ok(secondRun.holidayCalls.some((c) => c[0] === 'setTet' && c[1] === true));
});

// TASK 21 & 22: Explicit evaluateUpgradeRollout() result contract tests
test('update-notifier rollout contract: 1. valid active rollout with applied state advances last-seen', async () => {
  const { localStorage, getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      eclipse_tet: 'off',
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    rolloutImpl: rollout,
    fetchHandler: async (url) => (String(url).includes('release-theme-actions.json')
      ? { ok: true, json: async () => VALID_REGISTRY }
      : { ok: false })
  });
  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.3');
  const persisted = JSON.parse(localStorage.getItem(rollout.STATE_KEY));
  assert.equal(persisted.status, 'applied');
  assert.equal(persisted.version, '1.6.3');
  assert.equal(persisted.themeId, 'holiday-tet');
});

test('update-notifier rollout contract: 2. valid no-rollout-configured advances last-seen', async () => {
  const noRolloutRegistry = {
    schemaVersion: 1,
    releases: {
      '1.6.3': {
        ...VALID_REGISTRY.releases['1.6.3'],
        autoApplyOnUpgrade: false
      }
    }
  };
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    rolloutImpl: rollout,
    fetchHandler: async (url) => (String(url).includes('release-theme-actions.json')
      ? { ok: true, json: async () => noRolloutRegistry }
      : { ok: false })
  });
  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.3');
});

test('update-notifier rollout contract: 3. valid already-resolved advances last-seen', async () => {
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes'),
      [rollout.STATE_KEY]: JSON.stringify({ version: '1.6.3', status: 'resolved', themeId: 'holiday-tet' })
    },
    rolloutImpl: rollout,
    fetchHandler: async (url) => (String(url).includes('release-theme-actions.json')
      ? { ok: true, json: async () => VALID_REGISTRY }
      : { ok: false })
  });
  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.3');
});

test('update-notifier rollout contract: 4. valid already-reverted advances last-seen', async () => {
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes'),
      [rollout.STATE_KEY]: JSON.stringify({ version: '1.6.3', status: 'reverted', themeId: 'holiday-tet' })
    },
    rolloutImpl: rollout,
    fetchHandler: async (url) => (String(url).includes('release-theme-actions.json')
      ? { ok: true, json: async () => VALID_REGISTRY }
      : { ok: false })
  });
  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.3');
});

for (const [idx, label, resultValue, extraStorage] of [
  [5, 'null result', null, {}],
  [6, 'undefined result', undefined, {}],
  [7, 'missing state', { active: true }, {}],
  [8, 'wrong state version', { active: true, state: { version: '1.6.2', status: 'applied', themeId: 'holiday-tet' } }, {}],
  [9, 'pending_apply returned as completed', { active: true, state: { version: '1.6.3', status: 'pending_apply', themeId: 'holiday-tet' } }, {}],
  [10, 'unknown theme', { active: true, state: { version: '1.6.3', status: 'applied', themeId: 'unknown-theme' } }, {
    [rollout.STATE_KEY]: JSON.stringify({ version: '1.6.3', status: 'applied', themeId: 'unknown-theme' })
  }],
  [11, 'unknown reason', { active: false, reason: 'unexpected-reason' }, {}],
  [12, 'no-rollout-configured contradicting autoApplyOnUpgrade=true', { active: false, reason: 'no-rollout-configured' }, {}],
  [13, 'active result with no persisted state', { active: true, state: { version: '1.6.3', status: 'applied', themeId: 'holiday-tet' } }, {}],
  [14, 'active result with malformed persisted JSON', { active: true, state: { version: '1.6.3', status: 'applied', themeId: 'holiday-tet' } }, {
    [rollout.STATE_KEY]: '{not-valid-json'
  }],
  [15, 'active result with persisted state version mismatch', { active: true, state: { version: '1.6.3', status: 'applied', themeId: 'holiday-tet' } }, {
    [rollout.STATE_KEY]: JSON.stringify({ version: '1.6.2', status: 'applied', themeId: 'holiday-tet' })
  }],
  [16, 'active result with persisted theme ID mismatch', { active: true, state: { version: '1.6.3', status: 'applied', themeId: 'holiday-tet' } }, {
    [rollout.STATE_KEY]: JSON.stringify({ version: '1.6.3', status: 'applied', themeId: 'other-theme' })
  }],
  [17, 'already-resolved result with missing persisted state', { active: false, reason: 'already-resolved', state: { version: '1.6.3', status: 'resolved', themeId: 'holiday-tet' } }, {}],
  [18, 'already-reverted result with wrong persisted status', { active: false, reason: 'already-reverted', state: { version: '1.6.3', status: 'reverted', themeId: 'holiday-tet' } }, {
    [rollout.STATE_KEY]: JSON.stringify({ version: '1.6.3', status: 'resolved', themeId: 'holiday-tet' })
  }],
  [19, 'already-resolved result with unknown theme', { active: false, reason: 'already-resolved', state: { version: '1.6.3', status: 'resolved', themeId: 'unknown-theme' } }, {
    [rollout.STATE_KEY]: JSON.stringify({ version: '1.6.3', status: 'resolved', themeId: 'unknown-theme' })
  }]
]) {
  test(`update-notifier rollout contract: ${idx}. ${label} does NOT advance last-seen`, async () => {
    const { getStoreVal } = await runStartupHarness({
      currentVersion: '1.6.3',
      initialStorage: {
        eclipse_last_seen_version: JSON.stringify('1.6.2'),
        'eclipse_release_notes_1.6.3': JSON.stringify('Notes'),
        ...extraStorage
      },
      rolloutImpl: {
        STATE_KEY: rollout.STATE_KEY,
        getAdapter: rollout.getAdapter,
        evaluateUpgradeRollout: () => resultValue
      },
      fetchHandler: async (url) => (String(url).includes('release-theme-actions.json')
        ? { ok: true, json: async () => VALID_REGISTRY }
        : { ok: false })
    });
    assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.2');
  });
}

test('update-notifier rollout contract: 12. evaluation exception still does NOT advance last-seen', async () => {
  const { getStoreVal } = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    rolloutImpl: {
      getAdapter: rollout.getAdapter,
      evaluateUpgradeRollout: () => {
        throw new Error('simulated rollout evaluation crash');
      }
    },
    fetchHandler: async (url) => (String(url).includes('release-theme-actions.json')
      ? { ok: true, json: async () => VALID_REGISTRY }
      : { ok: false })
  });
  assert.equal(getStoreVal('eclipse_last_seen_version'), '1.6.2');
});

test('update-notifier rollout contract: 13. failed first startup can retry successfully on a later startup', async () => {
  const firstRun = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: JSON.stringify('1.6.2'),
      eclipse_tet: 'off',
      'eclipse_release_notes_1.6.3': JSON.stringify('Notes')
    },
    rolloutImpl: {
      getAdapter: rollout.getAdapter,
      evaluateUpgradeRollout: () => ({ active: false, reason: 'malformed-failure' })
    },
    fetchHandler: async (url) => (String(url).includes('release-theme-actions.json')
      ? { ok: true, json: async () => VALID_REGISTRY }
      : { ok: false })
  });
  assert.equal(firstRun.getStoreVal('eclipse_last_seen_version'), '1.6.2');

  const secondRun = await runStartupHarness({
    currentVersion: '1.6.3',
    initialStorage: {
      eclipse_last_seen_version: firstRun.localStorage.getItem('eclipse_last_seen_version'),
      eclipse_tet: firstRun.localStorage.getItem('eclipse_tet'),
      'eclipse_release_notes_1.6.3': firstRun.localStorage.getItem('eclipse_release_notes_1.6.3')
    },
    rolloutImpl: rollout,
    fetchHandler: async (url) => (String(url).includes('release-theme-actions.json')
      ? { ok: true, json: async () => VALID_REGISTRY }
      : { ok: false })
  });
  assert.equal(secondRun.getStoreVal('eclipse_last_seen_version'), '1.6.3');
  assert.ok(secondRun.holidayCalls.some((c) => c[0] === 'setTet' && c[1] === true));
});
