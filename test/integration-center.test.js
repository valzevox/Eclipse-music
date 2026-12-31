'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  ProviderAuthService,
  AuthState
} = require('../src/main/browser-login/provider-auth-service');

const ROOT_DIR = path.resolve(__dirname, '..');
const VALID_SP_DC = 'AQBtest_sp_dc_service_cookie_0123456789abcdef';
const VALID_SC_TOK = '2-111222-333444-validSoundCloudToken';

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakePopup(capturePromise, onPhase) {
  const calls = [];
  return {
    calls,
    open: () => {
      calls.push('open');
      if (onPhase) onPhase('WAITING_FOR_USER', {});
      return capturePromise;
    },
    setVerifying: (msg) => calls.push(`setVerifying:${msg}`),
    setConnected: (acc) => { calls.push(`setConnected:${acc && acc.id}`); return Promise.resolve(); },
    setFailed: (msg) => calls.push(`setFailed:${msg}`),
    cancel: (reason) => calls.push(`cancel:${reason}`),
    close: () => calls.push('close')
  };
}

function makeSpCapture(spDc = VALID_SP_DC) {
  return {
    provider: 'spotify',
    cookies: [{ name: 'sp_dc', value: spDc, domain: '.spotify.com', secure: true }]
  };
}

function makeScCapture(token = VALID_SC_TOK) {
  return {
    provider: 'soundcloud',
    cookies: [{ name: 'oauth_token', value: token, domain: '.soundcloud.com', secure: true }]
  };
}

function makeYtCapture() {
  return {
    provider: 'youtube',
    cookies: [
      { name: 'SAPISID', value: 'yt_sapisid_ok', domain: '.youtube.com', secure: true },
      { name: '__Secure-3PSID', value: 'yt_3psid_ok', domain: '.youtube.com', secure: true }
    ]
  };
}

// ============================================================================
// 1. Unified ProviderAuthService & Complete Section 10.4 operationId Fencing
// ============================================================================

test('ProviderAuthService: enforces missing/wrong/cancelled/superseded/duplicate operationId fencing and CONNECTED persistence gate', async () => {
  const stateLog = [];
  const popupMap = new Map();

  const d1 = makeDeferred();
  const dVerify1 = makeDeferred();
  let verifyCalls = 0;

  const svc = new ProviderAuthService({
    connectedCloseDelayMs: 0,
    onStateChange: (snap) => stateLog.push(snap),
    openPopup: (provider, opts) => {
      const key = `${provider}:${opts.operationId}`;
      const def = popupMap.get(key) || { capture: makeDeferred(), onPhase: opts.onPhase };
      def.onPhase = opts.onPhase;
      const popup = makeFakePopup(def.capture.promise, opts.onPhase);
      def.popup = popup;
      popupMap.set(key, def);
      return popup;
    },
    spotifyAdapter: {
      verifyAndPersist: async (_creds, ctx) => {
        verifyCalls += 1;
        if (ctx.operationId === 'sp-op-verify-race') {
          return await dVerify1.promise;
        }
        if (ctx.operationId === 'sp-op-unpersisted') {
          return { account: { id: 'u1', displayName: 'Unpersisted' }, persisted: false };
        }
        if (ctx.operationId === 'sp-op-no-account') {
          return { account: null, persisted: true };
        }
        return {
          account: { id: 'sp-ok', displayName: 'Spotify Demo', avatarUrl: 'https://i.scdn.co/image/ok' },
          persisted: true
        };
      },
      disconnect: async () => ({ accounts: [], activeAccount: null }),
      switchAccount: async (id) => ({ account: { id, displayName: `Switched ${id}` }, accounts: [{ id, displayName: `Switched ${id}` }] })
    },
    soundcloudAdapter: {
      verifyAndPersist: async () => ({
        account: { id: 'sc-ok', displayName: 'SoundCloud Demo' },
        persisted: true
      }),
      disconnect: async () => ({ accounts: [], activeAccount: null })
    },
    youtubeAdapter: {
      verifyAndPersist: async () => ({
        pendingToken: 'tok-brand-1',
        pendingCandidates: [
          { index: 0, displayName: 'Main Channel', handle: '@main' },
          { index: 1, displayName: 'Brand Channel', handle: '@brand' }
        ]
      }),
      confirmCandidate: async (token, idx) => {
        assert.equal(token, 'tok-brand-1');
        return {
          account: { id: `yt-${idx}`, displayName: 'Brand Channel', handle: '@brand' },
          persisted: true
        };
      },
      disconnect: async () => ({ accounts: [], activeAccount: null })
    }
  });

  // 1. Empty/whitespace operationId throws TypeError
  await assert.rejects(() => svc.connect('spotify', { operationId: '   ' }), TypeError);

  // 2. Start sp-op-1 and test missing, wrong, duplicate, and old-op fencing
  popupMap.set('spotify:sp-op-1', { capture: d1 });
  const p1 = svc.connect('spotify', { operationId: 'sp-op-1' });
  await new Promise((r) => setImmediate(r));
  assert.equal(svc.getStatus('spotify').state, AuthState.WAITING_FOR_USER);

  // Duplicate connect returns duplicate: true with existing operationId
  const dup = await svc.connect('spotify', { operationId: 'sp-op-dup' });
  assert.equal(dup.started, false);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.operationId, 'sp-op-1');

  // Missing operationId on cancel is ignored
  const missCancel = svc.cancel('spotify', undefined);
  assert.equal(missCancel.cancelled, false);
  assert.equal(missCancel.ignored, true);
  assert.equal(missCancel.reason, 'OPERATION_ID_MISSING');
  assert.equal(svc.getStatus('spotify').state, AuthState.WAITING_FOR_USER);

  // Wrong operationId on cancel is ignored
  const wrongCancel = svc.cancel('spotify', 'sp-wrong-op');
  assert.equal(wrongCancel.cancelled, false);
  assert.equal(wrongCancel.ignored, true);
  assert.equal(wrongCancel.reason, 'OPERATION_ID_MISMATCH');
  assert.equal(svc.getStatus('spotify').state, AuthState.WAITING_FOR_USER);

  // Provider isolation: SoundCloud connects cleanly while Spotify waits
  const dSc = makeDeferred();
  popupMap.set('soundcloud:sc-op-1', { capture: dSc });
  const pSc = svc.connect('soundcloud', { operationId: 'sc-op-1' });
  dSc.resolve(makeScCapture());
  const scRes = await pSc;
  assert.equal(scRes.connected, true);
  assert.equal(svc.getStatus('soundcloud').state, AuthState.CONNECTED);
  assert.equal(svc.getStatus('spotify').state, AuthState.WAITING_FOR_USER);

  // Cancel sp-op-1; late capture resolution MUST be ignored and reused opId rejected
  const c1 = svc.cancel('spotify', 'sp-op-1');
  assert.equal(c1.cancelled, true);
  assert.equal(svc.getStatus('spotify').state, AuthState.CANCELLED);
  d1.resolve(makeSpCapture());
  const p1Res = await p1;
  assert.equal(p1Res.ignored, true);
  assert.equal(p1Res.reason, 'OPERATION_SUPERSEDED');
  assert.equal(verifyCalls, 0);
  assert.equal(svc.getStatus('spotify').connected, false);

  const reused = await svc.connect('spotify', { operationId: 'sp-op-1' });
  assert.equal(reused.started, false);
  assert.equal(reused.reason, 'OPERATION_CANCELLED');

  // 3. Old generation superseded by replaceExisting: true; out-of-order phase callback ignored
  const dOldGen = makeDeferred();
  const dNewGen = makeDeferred();
  popupMap.set('spotify:sp-old-gen', { capture: dOldGen });
  popupMap.set('spotify:sp-new-gen', { capture: dNewGen });
  const pOld = svc.connect('spotify', { operationId: 'sp-old-gen' });
  const oldOnPhase = popupMap.get('spotify:sp-old-gen').onPhase;
  const pNew = svc.connect('spotify', { operationId: 'sp-new-gen', replaceExisting: true });
  // Out-of-order event from old generation must be ignored
  oldOnPhase('NETWORK_BLOCKED', { message: 'stale error' });
  assert.equal(svc.getStatus('spotify').state, AuthState.WAITING_FOR_USER);
  dOldGen.resolve(makeSpCapture());
  assert.equal((await pOld).ignored, true);
  dNewGen.resolve(makeSpCapture());
  assert.equal((await pNew).connected, true);
  assert.equal(svc.getStatus('spotify').state, AuthState.CONNECTED);

  // 4. Close popup / disconnect during VERIFYING blocks CONNECTED
  const dCapRace = makeDeferred();
  popupMap.set('spotify:sp-op-verify-race', { capture: dCapRace });
  const pRace = svc.connect('spotify', { operationId: 'sp-op-verify-race' });
  dCapRace.resolve(makeSpCapture());
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(svc.getStatus('spotify').state, AuthState.VERIFYING);
  await svc.disconnect('spotify');
  dVerify1.resolve({ account: { id: 'late-id', displayName: 'Late' }, persisted: true });
  const raceRes = await pRace;
  assert.equal(raceRes.ignored, true);
  assert.equal(svc.getStatus('spotify').connected, false);
  assert.equal(svc.getStatus('spotify').state, AuthState.NOT_CONNECTED);

  // 5. Retry after timeout
  const dTimeout = makeDeferred();
  popupMap.set('spotify:sp-op-timeout', { capture: dTimeout });
  const pTimeout = svc.connect('spotify', { operationId: 'sp-op-timeout' });
  dTimeout.reject(Object.assign(new Error('Login window timed out'), { code: 'LOGIN_WINDOW_TIMEOUT' }));
  const tRes = await pTimeout;
  assert.equal(tRes.connected, false);
  assert.equal(svc.getStatus('spotify').state, AuthState.FAILED);

  const dRetry = makeDeferred();
  popupMap.set('spotify:sp-op-retry', { capture: dRetry });
  const pRetry = svc.connect('spotify', { operationId: 'sp-op-retry' });
  dRetry.resolve(makeSpCapture());
  assert.equal((await pRetry).connected, true);

  // 6. CONNECTED strictly blocked when persisted !== true or account missing
  const dUnp = makeDeferred();
  popupMap.set('spotify:sp-op-unpersisted', { capture: dUnp });
  const pUnp = svc.connect('spotify', { operationId: 'sp-op-unpersisted' });
  dUnp.resolve(makeSpCapture());
  const unpRes = await pUnp;
  assert.equal(unpRes.connected, false);
  assert.equal(svc.getStatus('spotify').state, AuthState.FAILED);
  assert.equal(svc.getStatus('spotify').errorCode, 'ACCOUNT_PERSISTENCE_FAILED');

  const dNoAcc = makeDeferred();
  popupMap.set('spotify:sp-op-no-account', { capture: dNoAcc });
  const pNoAcc = svc.connect('spotify', { operationId: 'sp-op-no-account' });
  dNoAcc.resolve(makeSpCapture());
  const noAccRes = await pNoAcc;
  assert.equal(noAccRes.connected, false);
  assert.equal(svc.getStatus('spotify').state, AuthState.FAILED);
  assert.equal(svc.getStatus('spotify').errorCode, 'ACCOUNT_PROFILE_UNAVAILABLE');

  // 7. YouTube Brand Account selection stays VERIFYING until confirmCandidate persists
  const dYt = makeDeferred();
  popupMap.set('youtube:yt-op-brand', { capture: dYt });
  const pYt = svc.connect('youtube', { operationId: 'yt-op-brand' });
  dYt.resolve(makeYtCapture());
  const ytPending = await pYt;
  assert.equal(ytPending.connected, false);
  assert.equal(ytPending.pendingBrandAccounts, true);
  assert.equal(svc.getStatus('youtube').state, AuthState.VERIFYING);
  assert.equal((await svc.confirmCandidate('wrong-token', 0)).ignored, true);
  const confirmed = await svc.confirmCandidate('tok-brand-1', 1);
  assert.equal(confirmed.connected, true);
  assert.equal(svc.getStatus('youtube').state, AuthState.CONNECTED);
  assert.equal(svc.getStatus('youtube').account.displayName, 'Brand Channel');
  // Replayed pendingToken rejected
  assert.equal((await svc.confirmCandidate('tok-brand-1', 1)).ignored, true);

  // 8. App restart (fresh instance) starts clean without stale active ops
  const restarted = new ProviderAuthService({ connectedCloseDelayMs: 0 });
  assert.equal(restarted.getStatus('spotify').state, AuthState.NOT_CONNECTED);
  assert.equal(restarted.getStatus('spotify').operationId, null);
  restarted.dispose();

  // 9. dispose() cancels active flows and rejects subsequent connect()
  const dDisp = makeDeferred();
  popupMap.set('spotify:sp-op-disp', { capture: dDisp });
  const pDisp = svc.connect('spotify', { operationId: 'sp-op-disp' });
  svc.dispose();
  dDisp.resolve(makeSpCapture());
  assert.equal((await pDisp).ignored, true);
  await assert.rejects(() => svc.connect('spotify'), /disposed/i);
  assert.ok(stateLog.length > 0);
});

// ============================================================================
// 2. Renderer UI, statusFetchSeq Fencing & Section 13.3 Legacy UI Removal
// ============================================================================

test('UI & Legacy Removal: index.html has zero duplicate IDs, zero legacy login UI, proper routing, and intact public imports', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  const importSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'modules', 'import.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');
  const icSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'modules', 'integration-center.js'), 'utf8');

  // Zero duplicate IDs
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const seen = new Set();
  const dupes = [];
  for (const id of ids) {
    if (seen.has(id)) dupes.push(id);
    seen.add(id);
  }
  assert.deepEqual(dupes, [], `Duplicate IDs in index.html: ${dupes.join(', ')}`);

  // Modal & script load order
  const dlgPos = html.indexOf('id="integration-center-dialog"');
  const appScriptPos = html.indexOf('<script src="app.js">');
  const bridgePos = html.indexOf('<script src="ui/integration-bridge.js">');
  const icPos = html.indexOf('<script src="modules/integration-center.js">');
  const importPos = html.indexOf('<script src="modules/import.js">');
  assert.ok(dlgPos !== -1 && appScriptPos !== -1 && dlgPos < appScriptPos);
  assert.ok(bridgePos < icPos && icPos < importPos);

  // All 3 Settings Connect buttons route to IntegrationCenter.open(...)
  for (const id of ['btn-settings-connect-ytm', 'btn-open-external-session', 'btn-settings-connect-soundcloud']) {
    assert.ok(seen.has(id), `Missing button #${id}`);
  }
  assert.ok(importSrc.includes("IntegrationCenter.open('youtube')"));
  assert.ok(appSrc.includes("IntegrationCenter.open('spotify')"));
  assert.ok(icSrc.includes("btn-settings-connect-soundcloud") || icSrc.includes("bindSettingsTrigger(d.settings[provider].btn, provider)"));

  // Public Import buttons & link/file tabs stay functional without login
  for (const id of ['btn-open-spotify-import', 'btn-open-ytm-import', 'btn-open-sc-import', 'spotify-import-modal', 'link-import-modal', 'link-import-url', 'link-import-target', 'link-import-error', 'link-import-name-input', 'btn-confirm-link-import', 'btn-cancel-link-import']) {
    assert.ok(seen.has(id), `Missing public import element #${id}`);
  }
  const spModalMatch = html.match(/id="spotify-import-modal"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/);
  assert.ok(spModalMatch);
  assert.equal(spModalMatch[0].includes('data-mode="login"'), false, 'Duplicate Spotify import login tab must be removed');
  assert.equal(spModalMatch[0].includes('data-mode="link"'), true, 'Public link import tab must remain');
  assert.equal(spModalMatch[0].includes('data-mode="file"'), true, 'File import tab must remain');

  const linkModalStart = html.indexOf('id="link-import-modal"');
  const linkModalEnd = html.indexOf('id="add-to-playlist-modal"');
  assert.ok(linkModalStart !== -1 && linkModalEnd > linkModalStart);
  const linkModalHtml = html.slice(linkModalStart, linkModalEnd);
  assert.equal(linkModalHtml.includes('data-mode="login"'), false, 'Legacy #link-import-modal login pane must be removed');
  assert.equal(linkModalHtml.includes('data-mode="link"'), true, 'Public link import pane must remain');

  // Section 13.3: ZERO legacy login UI elements anywhere in renderer
  const forbiddenIds = [
    'browser-login-dialog',
    'external-session-dialog',
    'sp-client-id',
    'sp-redirect-uri',
    'btn-sp-login',
    'sp-login-status',
    'ic-sp-client-id',
    'tab-login-profiles',
    'tab-login-extension',
    'tab-login-cookie',
    'btn-google-cookie-toggle',
    'google-cookie-input',
    'btn-google-cookie-apply',
    'ic-ytm-start-pairing',
    'link-modes',
    'link-mode-link',
    'link-mode-login',
    'btn-google-login',
    'btn-google-logout',
    'google-login-status',
    'google-chk-likes',
    'google-chk-playlists',
    'google-import-target',
    'google-target-dropdown',
    'google-target-trigger',
    'google-target-label',
    'google-target-menu'
  ];
  for (const badId of forbiddenIds) {
    assert.equal(seen.has(badId), false, `Legacy element #${badId} must be removed from index.html`);
  }

  for (const deadSym of ['handleGoogleLoginImport', 'setLinkImportMode', 'populateTargetDropdown']) {
    assert.equal(importSrc.includes(deadSym), false, `Dead login-only symbol ${deadSym} must be removed from import.js`);
  }
  for (const keptSym of ['googleConnected', 'googleAuthErrorState', 'activeYtmAccountId', 'checkGoogleAuthStatus', 'updateGoogleAuthUI', 'librarySyncCoordinator', 'autoSyncYtmLibraryOnLogin', 'btnSettingsConnectYtm']) {
    assert.ok(importSrc.includes(keptSym), `Preserved sync/auth symbol ${keptSym} must remain in import.js`);
  }

  assert.equal(appSrc.includes('ExternalSessionController'), false, 'ExternalSessionController must be removed from app.js');
  assert.equal(icSrc.includes('BLOCKED_CONFIG'), false, 'integration-center.js must not reference BLOCKED_CONFIG');
  assert.equal(/\blocalStorage\b/.test(icSrc), false, 'integration-center.js must not use localStorage');
  assert.equal(/\bprofilePath\b/.test(icSrc), false, 'integration-center.js must not reference profilePath');
});

test('Renderer integration-center.js: 9 states, statusFetchSeq stale snapshot guard, operationId & cross-provider fencing, verbatim NETWORK_BLOCKED, XSS escape, single listener', async () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  const icSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'modules', 'integration-center.js'), 'utf8');

  class HTMLElement {}
  const els = new Map();
  function makeEl(id) {
    const classes = new Set(id === 'integration-center-dialog' ? ['modal-backdrop', 'hidden'] : []);
    const listeners = new Map();
    const attrs = new Map();
    const el = Object.assign(new HTMLElement(), {
      id,
      value: '',
      checked: false,
      disabled: false,
      textContent: '',
      innerHTML: '',
      style: {},
      dataset: {},
      offsetParent: {},
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          const next = force === undefined ? !classes.has(c) : Boolean(force);
          if (next) classes.add(c); else classes.delete(c);
          return next;
        },
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) || null,
      removeAttribute: (k) => attrs.delete(k),
      appendChild: () => {},
      closest: () => null,
      contains: () => true,
      querySelectorAll: () => [],
      focus: () => { doc.activeElement = el; },
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener: (ev, fn) => {
        if (!listeners.has(ev)) return;
        listeners.set(ev, listeners.get(ev).filter((f) => f !== fn));
      },
      listenerCount: (ev) => (listeners.get(ev) || []).length,
      dispatch: async (ev, eventObj = {}) => {
        for (const fn of listeners.get(ev) || []) {
          await fn({ target: el, preventDefault: () => {}, stopPropagation: () => {}, ...eventObj });
        }
      }
    });
    return el;
  }

  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    if (!els.has(m[1])) els.set(m[1], makeEl(m[1]));
  }

  const docListeners = new Map();
  const doc = {
    readyState: 'complete',
    activeElement: null,
    body: makeEl('body'),
    documentElement: makeEl('html'),
    getElementById: (id) => els.get(id) || null,
    createElement: () => makeEl('dynamic'),
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) return;
      docListeners.set(ev, docListeners.get(ev).filter((f) => f !== fn));
    }
  };

  let stateListener = null;
  let stateSubCount = 0;
  let getAllCall = 0;
  const staleSnapshot = makeDeferred();
  let connectResolve = null;

  const win = {
    HTMLElement,
    innerWidth: 1280,
    dispatchEvent: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: true }),
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    electronAPI: {
      integrationGetAllStatuses: async () => {
        getAllCall += 1;
        if (getAllCall === 1) {
          return await staleSnapshot.promise;
        }
        return {
          youtube: { state: 'NOT_CONNECTED', connected: false, googleDataOAuth: { hasRefreshToken: true } },
          spotify: { state: 'CONNECTED', connected: true, account: { id: 'sp-fresh', displayName: 'Fresh Spotify' } },
          soundcloud: { state: 'NOT_CONNECTED', connected: false }
        };
      },
      integrationConnect: () => new Promise((res) => { connectResolve = res; }),
      integrationCancel: async () => ({ cancelled: true }),
      integrationDisconnect: async () => ({ state: 'NOT_CONNECTED', connected: false, accounts: [] }),
      integrationSwitchAccount: async () => ({ state: 'CONNECTED', connected: true }),
      integrationConfirmCandidate: async () => ({ state: 'CONNECTED', connected: true }),
      onIntegrationState: (cb) => {
        stateSubCount += 1;
        stateListener = cb;
        return () => {};
      }
    }
  };

  vm.runInNewContext(icSrc, {
    window: win,
    document: doc,
    HTMLElement,
    CustomEvent: win.CustomEvent,
    navigator: {},
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });

  const ic = win.IntegrationCenter;
  assert.ok(ic);

  // statusFetchSeq: trigger second refreshAll() before first resolves -> stale snapshot MUST be ignored
  const secondRefresh = ic.refreshAll();
  await secondRefresh;
  assert.equal(ic.getState('spotify').connected, true);
  assert.equal(ic.getState('spotify').account.displayName, 'Fresh Spotify');
  assert.equal(ic.getState('youtube').connected, false);
  assert.match(els.get('ic-ytm-google-oauth-badge').textContent, /separate from YouTube Music/i);

  staleSnapshot.resolve({
    youtube: { state: 'CONNECTED', connected: true, account: { id: 'stale-yt', displayName: 'Stale YT' } },
    spotify: { state: 'NOT_CONNECTED', connected: false },
    soundcloud: { state: 'CONNECTED', connected: true, account: { id: 'stale-sc', displayName: 'Stale SC' } }
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(ic.getState('spotify').connected, true, 'Stale snapshot must not overwrite newer Spotify state');
  assert.equal(ic.getState('youtube').connected, false, 'Stale snapshot must not overwrite newer YouTube state');
  assert.equal(ic.getState('soundcloud').connected, false, 'Stale snapshot must not overwrite newer SoundCloud state');

  // All 9 states render cleanly
  const all9 = [
    'NOT_CONNECTED', 'OPENING', 'WAITING_FOR_USER', 'VERIFYING',
    'CONNECTED', 'EXPIRED', 'CANCELLED', 'FAILED', 'NETWORK_BLOCKED'
  ];
  assert.deepEqual(Object.keys(ic.STATES).sort(), [...all9].sort());
  for (const st of all9) {
    stateListener({ provider: 'spotify', operationId: 'sp-state-render', state: st, connected: st === 'CONNECTED' });
    assert.equal(els.get('ic-sp-state-badge').dataset.state, st);
  }
  assert.equal(
    els.get('ic-sp-blocked-text').textContent,
    "Spotify can't be reached on this network. Some internet providers block it. Switch to another network or turn on a VPN, then try again."
  );

  // Reopen 3x + Escape -> single listener count
  ic.open('spotify');
  ic.close();
  ic.open('youtube');
  for (const fn of docListeners.get('keydown') || []) {
    fn({ key: 'Escape', preventDefault: () => {}, stopPropagation: () => {} });
  }
  assert.equal(els.get('integration-center-dialog').classList.contains('visible'), false);
  ic.open('spotify');
  assert.equal(stateSubCount, 1);
  assert.equal(els.get('ic-sp-connect').listenerCount('click'), 1);
  assert.equal(els.get('ic-sp-cancel').listenerCount('click'), 1);
  assert.equal((docListeners.get('keydown') || []).length, 1);

  // operationId & cross-provider fencing during active Connect
  const connectClickPromise = els.get('ic-sp-connect').dispatch('click');
  await new Promise((r) => setImmediate(r));
  const activeOpId = ic.getState('spotify').operationId;
  assert.ok(activeOpId);
  // Stale opId ignored
  stateListener({ provider: 'spotify', operationId: 'stale-other-op', state: 'FAILED', errorMessage: 'Ignore me' });
  assert.equal(ic.getState('spotify').state, 'OPENING');
  // Cross-provider event does not affect spotify
  stateListener({ provider: 'soundcloud', state: 'CONNECTED', connected: true, account: { id: 'sc-1', displayName: 'SC' } });
  assert.equal(ic.getState('spotify').state, 'OPENING');
  // Cancel fences delayed resolve & delayed event
  await els.get('ic-sp-cancel').dispatch('click');
  assert.equal(ic.getState('spotify').state, 'CANCELLED');
  stateListener({ provider: 'spotify', operationId: activeOpId, state: 'CONNECTED', connected: true });
  connectResolve({ state: 'CONNECTED', connected: true, operationId: activeOpId });
  await connectClickPromise;
  await new Promise((r) => setImmediate(r));
  assert.equal(ic.getState('spotify').state, 'CANCELLED');
  assert.equal(ic.getState('spotify').connected, false);

  // XSS escaping helper
  assert.equal(ic._escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');

  ic.destroy();
});

test('Renderer integration-center.js: YTM companion ytmPhase + MASTER_KEY_RECOVERY_REQUIRED copy, extension folder action, Spotify/SC unchanged', async () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  const icSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'modules', 'integration-center.js'), 'utf8');

  // Confirm Spotify and SoundCloud copy stayed untouched
  assert.ok(icSrc.includes("waitingMessage: 'Finish signing in to Spotify in the popup window.'"));
  assert.ok(icSrc.includes("verifyingMessage: 'Verifying your Spotify session...'"));
  assert.ok(icSrc.includes("waitingMessage: 'Finish signing in to SoundCloud in the popup window.'"));
  assert.ok(icSrc.includes("verifyingMessage: 'Verifying your SoundCloud session...'"));
  assert.ok(icSrc.includes("waitingMessage: 'Complete Google sign-in in your browser, then click Eclipse Connect to finish.'"));

  function createHarness(withExtensionFolderApi) {
    class HTMLElement {}
    const els = new Map();
    function makeEl(id) {
      const classes = new Set(id === 'integration-center-dialog' ? ['modal-backdrop', 'hidden'] : []);
      const listeners = new Map();
      const attrs = new Map();
      const children = [];
      const el = Object.assign(new HTMLElement(), {
        id,
        className: '',
        value: '',
        checked: false,
        disabled: false,
        textContent: '',
        innerHTML: '',
        style: {},
        dataset: {},
        offsetParent: {},
        parentNode: null,
        children,
        classList: {
          add: (...cs) => cs.forEach((c) => classes.add(c)),
          remove: (...cs) => cs.forEach((c) => classes.delete(c)),
          toggle: (c, force) => {
            const next = force === undefined ? !classes.has(c) : Boolean(force);
            if (next) classes.add(c); else classes.delete(c);
            return next;
          },
          contains: (c) => classes.has(c)
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => attrs.get(k) || null,
        removeAttribute: (k) => attrs.delete(k),
        appendChild: (child) => {
          child.parentNode = el;
          children.push(child);
          if (child.id) els.set(child.id, child);
          return child;
        },
        insertBefore: (child, refNode) => {
          child.parentNode = el;
          const idx = refNode ? children.indexOf(refNode) : -1;
          if (idx >= 0) children.splice(idx, 0, child);
          else children.push(child);
          if (child.id) els.set(child.id, child);
          return child;
        },
        removeChild: (child) => {
          const idx = children.indexOf(child);
          if (idx >= 0) children.splice(idx, 1);
          child.parentNode = null;
          if (child.id) els.delete(child.id);
        },
        closest: () => null,
        contains: () => true,
        querySelectorAll: () => [],
        focus: () => { doc.activeElement = el; },
        addEventListener: (ev, fn) => {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        removeEventListener: (ev, fn) => {
          if (!listeners.has(ev)) return;
          listeners.set(ev, listeners.get(ev).filter((f) => f !== fn));
        },
        dispatch: async (ev, eventObj = {}) => {
          for (const fn of listeners.get(ev) || []) {
            await fn({ target: el, preventDefault: () => {}, stopPropagation: () => {}, ...eventObj });
          }
        }
      });
      Object.defineProperty(el, 'nextSibling', {
        get() {
          if (!el.parentNode) return null;
          const idx = el.parentNode.children.indexOf(el);
          return idx >= 0 && idx + 1 < el.parentNode.children.length ? el.parentNode.children[idx + 1] : null;
        }
      });
      return el;
    }

    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
      if (!els.has(m[1])) els.set(m[1], makeEl(m[1]));
    }
    const ytmPane = els.get('ic-pane-youtube');
    const ytmMsg = els.get('ic-ytm-message');
    ytmPane.appendChild(ytmMsg);

    const doc = {
      readyState: 'complete',
      activeElement: null,
      body: makeEl('body'),
      documentElement: makeEl('html'),
      getElementById: (id) => els.get(id) || null,
      createElement: () => makeEl(''),
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    let stateListener = null;
    let openFolderCalls = 0;
    const electronAPI = {
      integrationGetAllStatuses: async () => ({
        youtube: { state: 'NOT_CONNECTED', connected: false },
        spotify: { state: 'NOT_CONNECTED', connected: false },
        soundcloud: { state: 'NOT_CONNECTED', connected: false }
      }),
      onIntegrationState: (cb) => { stateListener = cb; return () => {}; }
    };
    if (withExtensionFolderApi) {
      electronAPI.integrationOpenExtensionFolder = async () => {
        openFolderCalls += 1;
        return { ok: true };
      };
    }

    const win = {
      HTMLElement,
      innerWidth: 1280,
      dispatchEvent: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: (fn) => { fn(); return 1; },
      cancelAnimationFrame: () => {},
      matchMedia: () => ({ matches: true }),
      CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
      electronAPI
    };

    vm.runInNewContext(icSrc, {
      window: win,
      document: doc,
      HTMLElement,
      CustomEvent: win.CustomEvent,
      navigator: {},
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval
    });

    return {
      ic: win.IntegrationCenter,
      els,
      getStateListener: () => stateListener,
      getOpenFolderCalls: () => openFolderCalls
    };
  }

  // With integrationOpenExtensionFolder available
  const h = createHarness(true);
  await new Promise((r) => setImmediate(r));
  const emit = h.getStateListener();
  const ytmMsgEl = h.els.get('ic-ytm-message');
  const ytmBadgeEl = h.els.get('ic-ytm-state-badge');
  const ytmSettingsStatusEl = h.els.get('settings-ytm-account-status');

  // WAITING_FOR_USER without ytmPhase uses updated default system browser waitingMessage
  emit({ provider: 'youtube', operationId: 'yt-1', state: 'WAITING_FOR_USER' });
  assert.equal(ytmMsgEl.textContent, 'Complete Google sign-in in your browser, then click Eclipse Connect to finish.');

  // All 5 ytmPhase friendly statuses
  emit({ provider: 'youtube', operationId: 'yt-1', state: 'OPENING', ytmPhase: 'opening_browser' });
  assert.equal(ytmMsgEl.textContent, 'Opening browser...');

  emit({ provider: 'youtube', operationId: 'yt-1', state: 'WAITING_FOR_USER', ytmPhase: 'waiting_google_signin' });
  assert.equal(ytmMsgEl.textContent, 'Waiting for Google sign-in...');

  emit({ provider: 'youtube', operationId: 'yt-1', state: 'WAITING_FOR_USER', ytmPhase: 'waiting_bridge' });
  assert.equal(ytmMsgEl.textContent, 'Waiting for Eclipse Connect...');

  emit({ provider: 'youtube', operationId: 'yt-1', state: 'VERIFYING', ytmPhase: 'verifying' });
  assert.equal(ytmMsgEl.textContent, 'Verifying YouTube Music session...');

  emit({ provider: 'youtube', operationId: 'yt-1', state: 'WAITING_FOR_USER', ytmPhase: 'bridge_missing' });
  assert.ok(ytmMsgEl.textContent.includes('Browser bridge not available'));
  assert.ok(ytmMsgEl.textContent.toLowerCase().includes('eclipse connect'));
  assert.equal(ytmBadgeEl.textContent, 'Bridge unavailable');
  assert.equal(ytmSettingsStatusEl.textContent, 'Browser bridge not available');

  // Open extension folder button is visible and calls API
  const wrap = h.els.get('ic-ytm-bridge-actions');
  assert.ok(wrap, 'Expected #ic-ytm-bridge-actions container to be created');
  assert.equal(wrap.classList.contains('hidden'), false);
  const btnOpenExt = h.els.get('ic-ytm-open-extension-folder');
  assert.ok(btnOpenExt, 'Expected Open extension folder button');
  assert.equal(btnOpenExt.textContent, 'Open extension folder');
  await btnOpenExt.dispatch('click');
  assert.equal(h.getOpenFolderCalls(), 1);

  // Moving to CONNECTED hides the button and clears ytmPhase
  emit({ provider: 'youtube', operationId: 'yt-1', state: 'CONNECTED', connected: true, account: { id: 'yt1', displayName: 'YT User' } });
  assert.equal(wrap.classList.contains('hidden'), true);

  // MASTER_KEY_RECOVERY_REQUIRED via status alone (without state:'FAILED') renders non-destructive copy and never says "Failed"
  emit({ provider: 'youtube', status: 'MASTER_KEY_RECOVERY_REQUIRED', code: 'MASTER_KEY_RECOVERY_REQUIRED', connected: false });
  assert.ok(ytmMsgEl.textContent.toLowerCase().includes('preserved'));
  assert.ok(ytmMsgEl.textContent.toLowerCase().includes('cannot be decrypted'));
  assert.equal(/\bfailed\b/i.test(ytmMsgEl.textContent), false);
  assert.equal(/\b(wipe|delete|auto-wipe)\b/i.test(ytmMsgEl.textContent), false);
  assert.equal(ytmBadgeEl.textContent, 'Recovery required');
  assert.equal(ytmBadgeEl.dataset.tone, 'warning');
  assert.equal(ytmSettingsStatusEl.textContent, 'Recovery required');
  assert.equal(h.els.get('ic-ytm-connect').textContent, 'Reconnect YouTube Music');

  // Also works when state:'FAILED' + errorCode:'MASTER_KEY_RECOVERY_REQUIRED'
  emit({ provider: 'youtube', state: 'FAILED', errorCode: 'MASTER_KEY_RECOVERY_REQUIRED', errorMessage: 'Generic failure' });
  assert.ok(ytmMsgEl.textContent.toLowerCase().includes('preserved'));
  assert.equal(ytmBadgeEl.textContent, 'Recovery required');
  assert.equal(ytmSettingsStatusEl.textContent, 'Recovery required');

  // Spotify FAILED state remains unchanged
  emit({ provider: 'spotify', state: 'FAILED', errorCode: 'AUTH_FAILED', errorMessage: 'Spotify error' });
  assert.equal(h.els.get('ic-sp-state-badge').textContent, 'Failed');
  assert.equal(h.els.get('settings-spotify-account-status').textContent, 'Connection failed');

  h.ic.destroy();

  // Without integrationOpenExtensionFolder API, bridge_missing still renders message but no button
  const hNoApi = createHarness(false);
  await new Promise((r) => setImmediate(r));
  hNoApi.getStateListener()({ provider: 'youtube', operationId: 'yt-2', state: 'WAITING_FOR_USER', ytmPhase: 'bridge_missing' });
  assert.ok(hNoApi.els.get('ic-ytm-message').textContent.includes('Browser bridge not available'));
  assert.equal(hNoApi.els.get('ic-ytm-open-extension-folder'), undefined);
  hNoApi.ic.destroy();
});
