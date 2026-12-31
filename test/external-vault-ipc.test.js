'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const {
  SessionLoginWindow,
  IPC_CHANNELS,
  SLOW_MS,
  EMPTY_MS,
  SOUNDCLOUD_MAX_REFRESH_WAITS,
  formatNetworkBlockedMessage,
  isAllowedNavigationUrl,
  isLandingUrl,
  matchesStrictCookieDomain,
  extractYoutubeCredentials,
  extractSpotifyCredentials,
  extractSoundCloudCredentials
} = require('../src/main/browser-login/session-login-window');
const {
  ExternalSessionVerifier,
  ExternalSessionStatus
} = require('../src/main/browser-login/external-session-verifier');
const {
  ExternalSessionVault,
  VAULT_SCHEMA_VERSION,
  VaultStatus
} = require('../src/main/browser-login/external-session-vault');

const ROOT_DIR = path.resolve(__dirname, '..');
const VALID_SP_DC = 'AQBtest_sp_dc_popup_cookie_0123456789abcdef';
const VALID_SC_TOK = '2-123456-789012-validSoundCloudOAuth';
const VALID_SC_REF = 'sc_refresh_token_valid_0123456789';

function makeTempDir(prefix = 'eclipse-popup-ipc-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockSafeStorage({ available = true, backend = 'gnome_libsecret' } = {}) {
  const prefix = Buffer.from('ENCv3:');
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (plaintext) => Buffer.concat([prefix, Buffer.from(plaintext, 'utf8')]),
    decryptString: (buf) => {
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      if (!b.subarray(0, prefix.length).equals(prefix)) throw new Error('Decryption failed');
      return b.subarray(prefix.length).toString('utf8');
    }
  };
}

function createFakeTimers() {
  let seq = 0;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    timeouts,
    intervals,
    setTimeout: (fn, ms) => {
      const id = `t_${++seq}`;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timeouts.delete(id);
    },
    setInterval: (fn, ms) => {
      const id = `i_${++seq}`;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
    },
    fireTimeoutByMs: (ms) => {
      for (const [id, entry] of Array.from(timeouts.entries())) {
        if (entry.ms === ms) {
          timeouts.delete(id);
          entry.fn();
          return true;
        }
      }
      return false;
    },
    tickIntervals: async () => {
      for (const entry of Array.from(intervals.values())) {
        entry.fn();
      }
      await new Promise((r) => setImmediate(r));
    }
  };
}

function createElectronHarness({ cookies = [], execScriptResult = 'ok', startUrl = '' } = {}) {
  const state = {
    partition: null,
    partitionOpts: null,
    shellOptions: null,
    viewOptions: null,
    shellWin: null,
    view: null,
    childWins: [],
    clearedStorage: 0,
    clearedCache: 0,
    sentShellStates: [],
    viewVisible: null,
    cookies,
    currentUrl: startUrl,
    windowOpenHandler: null
  };

  class FakeWebContents extends EventEmitter {
    constructor(isView) {
      super();
      this.isView = isView;
      this.closed = false;
      this.muted = false;
    }
    setWindowOpenHandler(fn) {
      if (this.isView) state.windowOpenHandler = fn;
    }
    loadURL(url) {
      state.currentUrl = url;
      return Promise.resolve();
    }
    getURL() {
      return state.currentUrl;
    }
    executeJavaScript() {
      return Promise.resolve(execScriptResult);
    }
    send(channel, payload) {
      if (!this.isView && channel === IPC_CHANNELS.STATE) {
        state.sentShellStates.push(payload);
      }
    }
    setAudioMuted(muted) {
      this.muted = muted;
    }
    close() {
      this.closed = true;
    }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      state.shellOptions = opts;
      state.shellWin = this;
      this.destroyed = false;
      this.webContents = new FakeWebContents(false);
      this.contentView = {
        removed: [],
        added: [],
        addChildView: (v) => this.contentView.added.push(v),
        removeChildView: (v) => this.contentView.removed.push(v)
      };
    }
    isDestroyed() { return this.destroyed; }
    getBounds() { return { x: 0, y: 0, width: 760, height: 680 }; }
    getContentBounds() { return { x: 0, y: 0, width: 760, height: 680 }; }
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  }

  class FakeWebContentsView {
    constructor(opts) {
      state.viewOptions = opts;
      state.view = this;
      this.webContents = new FakeWebContents(true);
    }
    setBounds() {}
    setVisible(v) { state.viewVisible = Boolean(v); }
  }

  const fakeSession = {
    cookies: {
      get: async () => state.cookies
    },
    clearStorageData: () => {
      state.clearedStorage += 1;
      return Promise.resolve();
    },
    clearCache: () => {
      state.clearedCache += 1;
      return Promise.resolve();
    }
  };

  const sessionApi = {
    fromPartition: (partition, opts) => {
      state.partition = partition;
      state.partitionOpts = opts;
      return fakeSession;
    }
  };

  const appApi = new EventEmitter();
  const ipcMainApi = new EventEmitter();

  function makeChildWindow() {
    const child = new EventEmitter();
    child.destroyed = false;
    child.webContents = new FakeWebContents(false);
    child.isDestroyed = () => child.destroyed;
    child.destroy = () => {
      child.destroyed = true;
      child.emit('closed');
    };
    state.childWins.push(child);
    return child;
  }

  return {
    state,
    BrowserWindowClass: FakeBrowserWindow,
    WebContentsViewClass: FakeWebContentsView,
    sessionApi,
    appApi,
    ipcMainApi,
    makeChildWindow
  };
}

// ============================================================================
// 1. SessionLoginWindow: Allowlists, Cookie Domains, YTM .google.com Exclusion, sp_dc
// ============================================================================

test('SessionLoginWindow: strict HTTPS & cookie domain allowlists reject lookalike hosts and block .google.com on YTM', () => {
  // Navigation allowlist rejects lookalike and non-HTTPS URLs
  assert.equal(isAllowedNavigationUrl('spotify', 'https://open.spotify.com/'), true);
  assert.equal(isAllowedNavigationUrl('spotify', 'https://accounts.spotify.com/login'), true);
  assert.equal(isAllowedNavigationUrl('spotify', 'http://open.spotify.com/'), false);
  assert.equal(isAllowedNavigationUrl('spotify', 'https://open.spotify.com.evil.com/'), false);

  assert.equal(isAllowedNavigationUrl('soundcloud', 'https://soundcloud.com/signin'), true);
  assert.equal(isAllowedNavigationUrl('soundcloud', 'https://evil-soundcloud.com/signin'), false);
  assert.equal(isAllowedNavigationUrl('soundcloud', 'http://soundcloud.com/signin'), false);

  assert.equal(isAllowedNavigationUrl('youtube', 'https://music.youtube.com/'), true);
  assert.equal(isAllowedNavigationUrl('youtube', 'https://music.youtube.com.evil.com/'), false);
  assert.equal(isAllowedNavigationUrl('youtube', 'https://user:pass@music.youtube.com/'), false);

  // Landing host checks
  assert.equal(isLandingUrl('youtube', 'https://music.youtube.com/'), true);
  assert.equal(isLandingUrl('youtube', 'https://accounts.google.com/ServiceLogin'), false);
  assert.equal(isLandingUrl('youtube', 'https://music.youtube.com.evil.com/'), false);

  // Strict cookie domains reject lookalikes and cross-domain .google.com
  assert.equal(matchesStrictCookieDomain('youtube', '.youtube.com'), true);
  assert.equal(matchesStrictCookieDomain('youtube', 'youtube.com'), true);
  assert.equal(matchesStrictCookieDomain('youtube', '.google.com'), false);
  assert.equal(matchesStrictCookieDomain('youtube', 'music.youtube.com.evil.com'), false);

  assert.equal(matchesStrictCookieDomain('spotify', '.spotify.com'), true);
  assert.equal(matchesStrictCookieDomain('spotify', 'open.spotify.com.evil.com'), false);

  assert.equal(matchesStrictCookieDomain('soundcloud', '.soundcloud.com'), true);
  assert.equal(matchesStrictCookieDomain('soundcloud', 'evil-soundcloud.com'), false);

  // YTM extraction strictly rejects .google.com cookies and requires SAPISID + SID/__Secure-3PSID
  assert.equal(extractYoutubeCredentials([
    { name: 'SAPISID', value: 'google_only_val', domain: '.google.com', secure: true },
    { name: 'SID', value: 'google_sid_val', domain: '.google.com', secure: true }
  ]), null);

  const ytOk = extractYoutubeCredentials([
    { name: 'SAPISID', value: 'google_leak_must_drop', domain: '.google.com', secure: true },
    { name: 'SAPISID', value: 'yt_sapisid_ok', domain: '.youtube.com', secure: true },
    { name: '__Secure-3PSID', value: 'yt_3psid_ok', domain: '.youtube.com', secure: true },
    { name: '__Secure-1PAPISID', value: 'insecure_must_drop', domain: '.youtube.com', secure: false }
  ]);
  assert.ok(ytOk);
  assert.equal(ytOk.cookieHeader.includes('google_leak_must_drop'), false);
  assert.equal(ytOk.cookieHeader.includes('insecure_must_drop'), false);
  assert.equal(ytOk.cookieHeader.includes('yt_sapisid_ok'), true);
  assert.equal(ytOk.cookieHeader.includes('yt_3psid_ok'), true);

  // Spotify sp_dc validation rejects insecure, expired, lookalike domain, short, or conflicting duplicates
  const nowSec = Math.floor(Date.now() / 1000);
  assert.equal(extractSpotifyCredentials([{ name: 'sp_dc', value: VALID_SP_DC, domain: '.spotify.com', secure: false }], { nowSeconds: nowSec }), null);
  assert.equal(extractSpotifyCredentials([{ name: 'sp_dc', value: VALID_SP_DC, domain: 'open.spotify.com.evil.com', secure: true }], { nowSeconds: nowSec }), null);
  assert.equal(extractSpotifyCredentials([{ name: 'sp_dc', value: VALID_SP_DC, domain: '.spotify.com', secure: true, expirationDate: nowSec - 10 }], { nowSeconds: nowSec }), null);
  assert.equal(extractSpotifyCredentials([{ name: 'sp_dc', value: 'too-short', domain: '.spotify.com', secure: true }], { nowSeconds: nowSec }), null);
  assert.equal(extractSpotifyCredentials([
    { name: 'sp_dc', value: VALID_SP_DC, domain: '.spotify.com', secure: true },
    { name: 'sp_dc', value: `${VALID_SP_DC}_diff`, domain: 'spotify.com', secure: true }
  ], { nowSeconds: nowSec }), null);

  const spOk = extractSpotifyCredentials([{ name: 'sp_dc', value: VALID_SP_DC, domain: '.spotify.com', secure: true }], { nowSeconds: nowSec });
  assert.ok(spOk);
  assert.equal(spOk.spDc, VALID_SP_DC);

  // SoundCloud extraction enforces secure: true, strips prefixes & rejects lookalike domain
  assert.equal(extractSoundCloudCredentials([{ name: 'oauth_token', value: VALID_SC_TOK, domain: 'evil-soundcloud.com', secure: true }], { nowSeconds: nowSec }), null);
  assert.equal(extractSoundCloudCredentials([{ name: 'oauth_token', value: VALID_SC_TOK, domain: '.soundcloud.com', secure: false }], { nowSeconds: nowSec }), null);
  const scOk = extractSoundCloudCredentials([
    { name: 'oauth_token', value: `OAuth%20${VALID_SC_TOK}`, domain: '.soundcloud.com', secure: true },
    { name: 'oauth_refresh_token', value: VALID_SC_REF, domain: '.soundcloud.com', secure: true }
  ], { nowSeconds: nowSec });
  assert.ok(scOk);
  assert.equal(scOk.token, VALID_SC_TOK);
  assert.equal(scOk.refreshToken, VALID_SC_REF);
  assert.equal(scOk.hasRefreshToken, true);
});

// ============================================================================
// 2. SessionLoginWindow: Delayed Refresh, Child OAuth Popups, LoginNotice, Teardown
// ============================================================================

test('SessionLoginWindow: SoundCloud waits 5 poll ticks for delayed oauth_refresh_token and captures immediately once present', async () => {
  assert.equal(SOUNDCLOUD_MAX_REFRESH_WAITS, 5);
  // Case A: oauth_refresh_token never arrives -> waits 5 poll ticks, captures on tick 6
  const timersA = createFakeTimers();
  const harnessA = createElectronHarness({
    cookies: [{ name: 'oauth_token', value: VALID_SC_TOK, domain: '.soundcloud.com', secure: true }]
  });
  const winA = new SessionLoginWindow({ provider: 'soundcloud', ...harnessA, ...timersA });
  let resolvedA = null;
  const pA = winA.open().then((res) => { resolvedA = res; });

  for (let i = 1; i <= 5; i += 1) {
    await timersA.tickIntervals();
    assert.equal(resolvedA, null, `Must still wait on poll tick ${i}`);
  }
  await timersA.tickIntervals();
  await pA;
  assert.ok(resolvedA);
  assert.equal(resolvedA.token, VALID_SC_TOK);
  assert.equal(resolvedA.hasRefreshToken, false);

  // Case B: oauth_refresh_token arrives on tick 3 -> resolves immediately on tick 3
  const timersB = createFakeTimers();
  const harnessB = createElectronHarness({
    cookies: [{ name: 'oauth_token', value: VALID_SC_TOK, domain: '.soundcloud.com', secure: true }]
  });
  const winB = new SessionLoginWindow({ provider: 'soundcloud', ...harnessB, ...timersB });
  let resolvedB = null;
  const pB = winB.open().then((res) => { resolvedB = res; });

  await timersB.tickIntervals();
  await timersB.tickIntervals();
  assert.equal(resolvedB, null);
  harnessB.state.cookies.push({ name: 'oauth_refresh_token', value: VALID_SC_REF, domain: '.soundcloud.com', secure: true });
  await timersB.tickIntervals();
  await pB;
  assert.ok(resolvedB);
  assert.equal(resolvedB.token, VALID_SC_TOK);
  assert.equal(resolvedB.refreshToken, VALID_SC_REF);
  assert.equal(resolvedB.hasRefreshToken, true);
});

test('SessionLoginWindow: ephemeral partition, zero preload, child OAuth popup sharing, LoginNotice locking, verbatim copy, and clean teardown', async () => {
  assert.equal(SLOW_MS, 20000);
  assert.equal(EMPTY_MS, 12000);

  const timers = createFakeTimers();
  const harness = createElectronHarness({ execScriptResult: 'empty' });
  const phases = [];
  const win = new SessionLoginWindow({
    provider: 'spotify',
    ...harness,
    ...timers,
    onPhase: (phase, info) => phases.push({ phase, info })
  });

  const openPromise = win.open();

  // Ephemeral partition (temp-session-login-*, zero persist:) and ZERO preload on WebContentsView
  assert.match(harness.state.partition, /^temp-session-login-spotify-/);
  assert.equal(harness.state.partition.includes('persist:'), false);
  assert.equal(harness.state.partitionOpts.cache, false);
  assert.equal(harness.state.viewOptions.webPreferences.preload, undefined);
  assert.equal(harness.state.viewOptions.webPreferences.sandbox, true);
  assert.equal(harness.state.viewOptions.webPreferences.contextIsolation, true);
  assert.equal(harness.state.viewOptions.webPreferences.nodeIntegration, false);
  assert.equal(harness.state.viewOptions.webPreferences.webSecurity, true);

  // Child OAuth popup allows allowlisted HTTPS host sharing exact ephemeral partition & zero preload; denies evil hosts
  const denied = harness.state.windowOpenHandler({ url: 'https://open.spotify.com.evil.com/oauth' });
  assert.deepEqual(denied, { action: 'deny' });
  const deniedHttp = harness.state.windowOpenHandler({ url: 'http://accounts.google.com/' });
  assert.deepEqual(deniedHttp, { action: 'deny' });
  const allowed = harness.state.windowOpenHandler({ url: 'https://accounts.google.com/o/oauth2/auth' });
  assert.equal(allowed.action, 'allow');
  assert.equal(allowed.overrideBrowserWindowOptions.webPreferences.partition, harness.state.partition);
  assert.equal(allowed.overrideBrowserWindowOptions.webPreferences.preload, undefined);
  assert.equal(allowed.overrideBrowserWindowOptions.webPreferences.sandbox, true);
  assert.equal(allowed.overrideBrowserWindowOptions.webPreferences.nodeIntegration, false);

  // Register a fake child popup so we verify teardown destroys it too.
  const child = harness.makeChildWindow();
  harness.state.view.webContents.emit('did-create-window', child);

  // Subframe did-fail-load and ERR_ABORTED (-3) do NOT trigger NETWORK_BLOCKED
  harness.state.view.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://open.spotify.com/', false);
  harness.state.view.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://open.spotify.com/', true);
  assert.equal(win.isNetworkBlocked(), false);

  // Main-frame did-fail-load triggers locked NETWORK_BLOCKED notice with verbatim copy
  const expectedCopy = "Spotify can't be reached on this network. Some internet providers block it. Switch to another network or turn on a VPN, then try again.";
  assert.equal(formatNetworkBlockedMessage('Spotify'), expectedCopy);
  harness.state.view.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://open.spotify.com/', true);
  assert.equal(win.isNetworkBlocked(), true);
  assert.equal(phases[phases.length - 1].phase, 'NETWORK_BLOCKED');
  assert.equal(phases[phases.length - 1].info.message, expectedCopy);

  // Subsequent error-page did-commit / did-finish-load MUST NOT clear the locked notice
  harness.state.view.webContents.emit('did-commit');
  harness.state.view.webContents.emit('did-finish-load');
  assert.equal(win.isNetworkBlocked(), true);
  assert.equal(win.getPhase(), 'NETWORK_BLOCKED');

  // Cancel while blocked rejects with unreachable: true + verbatim message and tears everything down cleanly
  win.cancel();
  await assert.rejects(
    openPromise,
    (err) => err.code === 'NETWORK_BLOCKED' && err.unreachable === true && err.cancelled === true && err.message === expectedCopy
  );

  assert.equal(child.destroyed, true);
  assert.equal(harness.state.view.webContents.closed, true);
  assert.equal(harness.state.shellWin.destroyed, true);
  assert.equal(harness.state.clearedStorage, 1);
  assert.equal(harness.state.clearedCache, 1);
  assert.equal(harness.appApi.listenerCount('before-quit'), 0);
  assert.equal(harness.ipcMainApi.listenerCount(IPC_CHANNELS.CANCEL), 0);

  // Separate check: SLOW_MS (20000ms) and EMPTY_MS (12000ms) timers trigger NETWORK_BLOCKED
  const slowTimers = createFakeTimers();
  const slowHarness = createElectronHarness({ execScriptResult: 'empty' });
  const slowWin = new SessionLoginWindow({ provider: 'soundcloud', ...slowHarness, ...slowTimers });
  const slowP = slowWin.open();
  assert.equal(slowTimers.fireTimeoutByMs(SLOW_MS), true);
  assert.equal(slowWin.isNetworkBlocked(), true);
  assert.equal(formatNetworkBlockedMessage('SoundCloud'), "SoundCloud can't be reached on this network. Some internet providers block it. Switch to another network or turn on a VPN, then try again.");
  slowWin.cancel();
  await assert.rejects(slowP, (err) => err.code === 'NETWORK_BLOCKED');

  // YouTube Music embedded login must fail closed with EMBEDDED_GOOGLE_LOGIN_FORBIDDEN.
  const ytBlockedHarness = createElectronHarness({ execScriptResult: 'empty' });
  const ytBlockedWin = new SessionLoginWindow({ provider: 'youtube', ...ytBlockedHarness, ...createFakeTimers() });
  await assert.rejects(
    () => ytBlockedWin.open(),
    (err) => err && err.code === 'EMBEDDED_GOOGLE_LOGIN_FORBIDDEN'
  );
  assert.equal(ytBlockedHarness.state.view, null);

  const emptyTimers = createFakeTimers();
  const emptyHarness = createElectronHarness({ execScriptResult: 'empty' });
  const emptyWin = new SessionLoginWindow({ provider: 'spotify', ...emptyHarness, ...emptyTimers });
  const emptyP = emptyWin.open();
  emptyHarness.state.view.webContents.emit('did-finish-load');
  assert.equal(emptyTimers.fireTimeoutByMs(EMPTY_MS), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(emptyWin.isNetworkBlocked(), true);
  assert.equal(formatNetworkBlockedMessage('Spotify'), "Spotify can't be reached on this network. Some internet providers block it. Switch to another network or turn on a VPN, then try again.");
  emptyWin.cancel();
  await assert.rejects(emptyP, (err) => err.code === 'NETWORK_BLOCKED');
});

// ============================================================================
// 3. ExternalSessionVerifier & ExternalSessionVault Fail-Closed Checks
// ============================================================================

test('ExternalSessionVerifier covers status classification and ExternalSessionVault fails closed on unavailable storage, Linux basic_text, and corruption', async () => {
  const now = 1_700_000_000_000;
  const verifier = new ExternalSessionVerifier({
    nowFn: () => now,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'u1', display_name: 'Demo', images: [] })
    })
  });
  assert.equal((await verifier.verify(null)).status, ExternalSessionStatus.SIGNED_OUT);
  assert.equal((await verifier.verify({ authType: 'pkce', accessToken: 'tok', expiresAt: now - 10 })).status, ExternalSessionStatus.EXPIRED);
  assert.equal((await verifier.verify({ authType: 'cookie', cookies: [{ name: 'sp_dc', value: VALID_SP_DC, domain: 'open.spotify.com', path: '/', secure: true }] })).status, ExternalSessionStatus.UNVERIFIED_WEB_SESSION);

  const tmpDir = makeTempDir('eclipse-vault-fc-');
  const vaultPath = path.join(tmpDir, 'external-session.vault.json');
  try {
    // Round-trip + atomic write
    const okVault = new ExternalSessionVault({ vaultPath, safeStorage: createMockSafeStorage(), platform: 'win32' });
    const saveRes = okVault.save({ authType: 'web_session', spDc: VALID_SP_DC });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.persisted, true);
    assert.deepEqual(fs.readdirSync(tmpDir), ['external-session.vault.json']);
    assert.equal(fs.readFileSync(vaultPath, 'utf8').includes(VALID_SP_DC), false);
    assert.equal(JSON.parse(fs.readFileSync(vaultPath, 'utf8')).schemaVersion, VAULT_SCHEMA_VERSION);

    // Corrupt quarantine
    fs.writeFileSync(vaultPath, '{corrupt', 'utf8');
    const corrupt = okVault.load();
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.status, VaultStatus.CORRUPTED);
    assert.ok(corrupt.quarantinedPath && fs.existsSync(corrupt.quarantinedPath));

    // Unavailable safeStorage fails closed with zero file written
    const noStorePath = path.join(tmpDir, 'no-store.json');
    const noStoreVault = new ExternalSessionVault({ vaultPath: noStorePath, safeStorage: createMockSafeStorage({ available: false }), platform: 'win32' });
    const noRes = noStoreVault.save({ spDc: VALID_SP_DC });
    assert.equal(noRes.ok, false);
    assert.equal(noRes.status, VaultStatus.UNSUPPORTED_STORAGE);
    assert.equal(fs.existsSync(noStorePath), false);

    // Linux basic_text fails closed with zero file written
    const linuxVault = new ExternalSessionVault({ vaultPath: noStorePath, safeStorage: createMockSafeStorage({ available: true, backend: 'basic_text' }), platform: 'linux' });
    assert.equal(linuxVault.checkStorageAvailability().available, false);
    assert.match(linuxVault.checkStorageAvailability().reason, /basic_text/);
    assert.equal(linuxVault.save({ spDc: VALID_SP_DC }).status, VaultStatus.UNSUPPORTED_STORAGE);
    assert.equal(fs.existsSync(noStorePath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. IPC Guards, Sanitizers & Section 13.3 Legacy Backend/IPC Removal
// ============================================================================

test('IPC: sender/frame validation active, sanitizers leak zero secrets, dead login IPCs and deleted legacy modules are absent', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'main', 'main.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'main', 'preload.js'), 'utf8');

  // Execute real isValidMainWindowIpcSender
  const fnStart = mainSrc.indexOf('function isValidMainWindowIpcSender(event)');
  assert.ok(fnStart !== -1);
  const openBrace = mainSrc.indexOf('{', fnStart);
  let depth = 0;
  let fnEnd = -1;
  for (let i = openBrace; i < mainSrc.length; i += 1) {
    if (mainSrc[i] === '{') depth += 1;
    else if (mainSrc[i] === '}') {
      depth -= 1;
      if (depth === 0) { fnEnd = i + 1; break; }
    }
  }
  const mainFrame = { id: 'main' };
  const subFrame = { id: 'iframe' };
  const wc = { mainFrame, isDestroyed: () => false };
  const otherWc = { mainFrame, isDestroyed: () => false };
  const sandbox = { mainWindow: { isDestroyed: () => false, webContents: wc } };
  vm.runInNewContext(mainSrc.slice(fnStart, fnEnd), sandbox);
  assert.equal(sandbox.isValidMainWindowIpcSender({ sender: wc, senderFrame: mainFrame }), true);
  assert.equal(sandbox.isValidMainWindowIpcSender({ sender: otherWc, senderFrame: mainFrame }), false);
  assert.equal(sandbox.isValidMainWindowIpcSender({ sender: wc, senderFrame: subFrame }), false);
  sandbox.mainWindow = { isDestroyed: () => true, webContents: wc };
  assert.equal(sandbox.isValidMainWindowIpcSender({ sender: wc, senderFrame: mainFrame }), false);

  // Active IPCs all enforce isValidMainWindowIpcSender
  const activeChannels = [
    'integration:connect',
    'integration:cancel',
    'integration:disconnect',
    'integration:switch-account',
    'integration:confirm-candidate',
    'integration:get-status',
    'integration:get-all-statuses',
    'integration:open-extension-folder',
    'external-session:get-status',
    'external-session:logout',
    'external-session:get-profile',
    'external-session:get-playlists',
    'external-session:get-liked-tracks',
    'external-session:get-saved-albums',
    'external-session:get-playlist-items',
    'soundcloud:get-status',
    'soundcloud:disconnect',
    'soundcloud:get-liked-tracks',
    'soundcloud:get-liked-playlists',
    'soundcloud:get-user-albums',
    'soundcloud:get-user-uploads',
    'soundcloud:get-user-playlists',
    'soundcloud:get-play-history',
    'soundcloud:get-playlist-items',
    'google-auth-status',
    'google-account-info',
    'google-logout',
    'google-import-library'
  ];
  for (const ch of activeChannels) {
    const idx = mainSrc.indexOf(`ipcMain.handle('${ch}'`);
    assert.ok(idx !== -1, `Missing IPC handler for ${ch}`);
    assert.ok(mainSrc.slice(idx, idx + 260).includes('isValidMainWindowIpcSender(event)'), `Handler ${ch} missing sender guard`);
  }

  // Sanitizers leak zero secrets
  const scSanMatch = mainSrc.match(/function sanitizeSoundCloudStatus\(status\)\s*\{[\s\S]*?\n\s{6}\}/);
  assert.ok(scSanMatch);
  for (const forbidden of ['oauth_token', 'oauth_refresh_token', 'refreshToken', 'accessToken', 'vaultPath']) {
    assert.equal(scSanMatch[0].includes(forbidden), false, `sanitizeSoundCloudStatus must not expose ${forbidden}`);
  }

  // Dead legacy login IPCs MUST be absent from both main.js and preload.js
  const deadMainIpcs = [
    'external-session:start-pkce',
    'external-session:get-config',
    'external-session:set-client-id',
    'external-session:start-pairing',
    'external-session:cancel-pairing',
    'external-session:open-login-window',
    'external-session:get-profiles',
    'browser-login:open-system-browser',
    'browser-login:import-profile',
    'browser-login:get-profiles',
    'browser-login:start-pairing',
    'browser-login:cancel-pairing',
    'google-login',
    'google-import-cookie-text',
    'soundcloud:start-login',
    'soundcloud:cancel-login'
  ];
  for (const ch of deadMainIpcs) {
    assert.equal(mainSrc.includes(`'${ch}'`), false, `Dead IPC ${ch} must be absent from main.js`);
    assert.equal(preloadSrc.includes(`'${ch}'`), false, `Dead IPC ${ch} must be absent from preload.js`);
  }

  const deadPreloadMethods = [
    'externalSessionStartPkce',
    'externalSessionGetConfig',
    'externalSessionSetClientId',
    'externalSessionStartPairing',
    'externalSessionCancelPairing',
    'externalSessionGetProfiles',
    'externalSessionOpenLoginWindow',
    'browserLoginOpenSystemBrowser',
    'browserLoginImportProfile',
    'browserLoginGetProfiles',
    'browserLoginStartPairing',
    'browserLoginCancelPairing',
    'googleLogin',
    'googleImportCookieText',
    'soundcloudStartLogin',
    'soundcloudCancelLogin'
  ];
  for (const method of deadPreloadMethods) {
    assert.equal(preloadSrc.includes(`${method}:`), false, `Dead preload method ${method} must be removed`);
  }

  // Active preload bridge methods exist
  for (const method of [
    'integrationConnect',
    'integrationCancel',
    'integrationDisconnect',
    'integrationSwitchAccount',
    'integrationConfirmCandidate',
    'integrationGetStatus',
    'integrationGetAllStatuses',
    'integrationOpenExtensionFolder',
    'onIntegrationState'
  ]) {
    assert.ok(preloadSrc.includes(`${method}:`), `preload.js missing ${method}`);
  }

  // All 12 deleted legacy backend modules absent
  const deletedFiles = [
    'src/main/browser-login/browser-cookie-reader.js',
    'src/main/browser-login/browser-extension-manager.js',
    'src/main/browser-login/browser-login-service.js',
    'src/main/browser-login/browser-pairing-server.js',
    'src/main/browser-login/browser-profile-discovery.js',
    'src/main/browser-login/browser-profile-repository.js',
    'src/main/browser-login/external-api-client.js',
    'src/main/browser-login/external-login-window.js',
    'src/main/browser-login/external-pkce-auth.js',
    'src/main/browser-login/integration-config.js',
    'src/main/external-session/soundcloud-api-client.js',
    'src/main/external-session/soundcloud-auth-service.js'
  ];
  for (const rel of deletedFiles) {
    assert.equal(fs.existsSync(path.join(ROOT_DIR, rel)), false, `Deleted legacy file still exists: ${rel}`);
  }

  // eclipse-connect kept intact for release-gate.yml packaging compatibility
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'src/extensions/eclipse-connect/manifest.json')), true);
});
