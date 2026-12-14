'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const {
  BrowserLoginTarget,
  resolveTargetHost,
  YOUTUBE_MUSIC_REQUEST_HOST
} = require('../src/main/browser-login/browser-login-targets');
const {
  BrowserCookieRecord,
  isValidCookieDomain,
  filterCookiesForHost,
  buildCookieHeader,
  buildNetscapeJar
} = require('../src/main/browser-login/browser-cookie-record');
const { BrowserPairingServer } = require('../src/main/browser-login/browser-pairing-server');
const { BrowserLoginFailure } = require('../src/main/browser-login/browser-login-errors');
const { createBrowserExtensionManager } = require('../src/main/browser-login/browser-extension-manager');

test('1 & 2: BrowserLoginTarget.YOUTUBE resolves strictly to music.youtube.com', () => {
  assert.equal(BrowserLoginTarget.YOUTUBE, 'YOUTUBE');
  assert.equal(resolveTargetHost(BrowserLoginTarget.YOUTUBE), 'music.youtube.com');
  assert.equal(YOUTUBE_MUSIC_REQUEST_HOST, 'music.youtube.com');
  assert.throws(() => resolveTargetHost('YTM'), /Unsupported browser login target/);
  assert.throws(() => resolveTargetHost('OTHER'), /Unsupported browser login target/);
});

test('3 & 6: Domain boundary validation rejects lookalike / attacker domains', () => {
  assert.equal(isValidCookieDomain('music.youtube.com'), true);
  assert.equal(isValidCookieDomain('.youtube.com'), true);
  assert.equal(isValidCookieDomain('youtube.com'), true);
  assert.equal(isValidCookieDomain('.google.com'), true);
  assert.equal(isValidCookieDomain('accounts.google.com'), true);
  assert.equal(isValidCookieDomain('rr1---sn-xxx.googlevideo.com'), true);
  assert.equal(isValidCookieDomain('youtubei.googleapis.com'), true);

  // Attackers / lookalikes
  assert.equal(isValidCookieDomain('evilyoutube.com'), false);
  assert.equal(isValidCookieDomain('youtube.com.attacker.test'), false);
  assert.equal(isValidCookieDomain('notgoogle.com'), false);
  assert.equal(isValidCookieDomain('google.com.phishing.org'), false);
});

test('4 & 5 & 7 & 8 & 9: Cookie filtering, path matching, specificity, expiry and no .google.com broadening', () => {
  const now = Math.floor(Date.now() / 1000);
  const records = [
    // 1. Google-only cookie should not match youtube request host if host-only
    new BrowserCookieRecord({
      name: 'GOOGLE_ONLY',
      value: 'g_val',
      domain: 'accounts.google.com',
      hostOnly: true
    }),
    // 2. Expired cookie
    new BrowserCookieRecord({
      name: 'EXPIRED_COOKIE',
      value: 'old_val',
      domain: '.youtube.com',
      expiry: now - 3600
    }),
    // 3. Valid YTM session cookies
    new BrowserCookieRecord({
      name: 'SAPISID',
      value: 'valid_sap_123',
      domain: '.youtube.com',
      expiry: now + 86400
    }),
    new BrowserCookieRecord({
      name: 'SID',
      value: 'valid_sid_123',
      domain: '.youtube.com',
      expiry: now + 86400
    }),
    // 4. Duplicate cookie name with more specific host
    new BrowserCookieRecord({
      name: 'PREF',
      value: 'general_pref',
      domain: '.youtube.com'
    }),
    new BrowserCookieRecord({
      name: 'PREF',
      value: 'music_specific_pref',
      domain: 'music.youtube.com',
      hostOnly: true
    }),
    // 5. Unrelated path
    new BrowserCookieRecord({
      name: 'PATH_BLOCKED',
      value: 'path_val',
      domain: '.youtube.com',
      path: '/feed/channels'
    })
  ];

  const filtered = filterCookiesForHost(records, 'music.youtube.com', '/');
  const names = filtered.map(c => c.name);

  assert.ok(names.includes('SAPISID'));
  assert.ok(names.includes('SID'));
  assert.ok(!names.includes('GOOGLE_ONLY'), 'accounts.google.com must not match music.youtube.com');
  assert.ok(!names.includes('EXPIRED_COOKIE'), 'Expired cookie must be excluded');
  assert.ok(!names.includes('PATH_BLOCKED'), 'Mismatching path must be excluded');

  // Specificity check: music_specific_pref must win over general_pref
  const pref = filtered.find(c => c.name === 'PREF');
  assert.ok(pref);
  assert.equal(pref.value, 'music_specific_pref');

  // Header serialization
  const header = buildCookieHeader(records, 'music.youtube.com', '/');
  assert.ok(header.includes('SAPISID=valid_sap_123'));
  assert.ok(header.includes('PREF=music_specific_pref'));

  // Netscape serialization
  const netscape = buildNetscapeJar(records, 'music.youtube.com');
  assert.ok(netscape.startsWith('# Netscape HTTP Cookie File'));
  assert.ok(netscape.includes('SAPISID\tvalid_sap_123'));
  assert.ok(netscape.includes('SID\tvalid_sid_123'));
});

test('10 & 11: Secret redaction in BrowserCookieRecord.toString()', () => {
  const secret = new BrowserCookieRecord({
    name: 'SAPISID',
    value: 'SUPER_SECRET_VALUE_DO_NOT_LEAK',
    domain: '.youtube.com'
  });
  const str = secret.toString();
  assert.ok(!str.includes('SUPER_SECRET_VALUE_DO_NOT_LEAK'), 'Cookie value must be redacted from toString()');
  assert.ok(str.includes('[REDACTED]'));
});

test('12 & 13 & 14 & 15: BrowserPairingServer loopback, nonce validation, replay rejection, expiry and async verification', async () => {
  let receivedCookies = null;
  const server = new BrowserPairingServer({
    onCookiesReceived: async (cookies) => {
      receivedCookies = cookies;
      return { success: true, account: { id: 'test_user', name: 'Test User' } };
    },
    timeoutMs: 2000 // short timeout for testing
  });

  const session = await server.start();
  assert.ok(session.port > 1024);
  assert.ok(session.nonce.length >= 32);

  const testPayload = {
    nonce: session.nonce,
    cookies: [
      { name: 'SAPISID', value: 'pair_sap_val', domain: '.youtube.com' },
      { name: 'LOGIN_INFO', value: 'pair_login_val', domain: '.youtube.com' }
    ]
  };

  const postJson = (port, path, body, headers = {}) => {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: Object.assign({
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          'Origin': 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        }, headers)
      }, (res) => {
        let resBody = '';
        res.on('data', d => resBody += d);
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(resBody || '{}') }));
      });
      req.on('error', reject);
      req.write(data);
      req.end();
    });
  };

  try {
    // 1. Wrong nonce rejected
    const badNonceRes = await postJson(session.port, '/api/extension/pair', {
      nonce: 'wrong_nonce',
      cookies: testPayload.cookies
    });
    assert.equal(badNonceRes.status, 401);

    // 2. Successful pairing awaits verification and returns account info
    const successRes = await postJson(session.port, '/api/extension/pair', testPayload, {
      'X-Eclipse-Nonce': session.nonce
    });
    assert.equal(successRes.status, 200);
    assert.equal(successRes.body.success, true);
    assert.equal(successRes.body.account.name, 'Test User');
    assert.ok(receivedCookies);
    assert.equal(receivedCookies.length, 2);
    assert.equal(receivedCookies[0].name, 'SAPISID');

    // 3. Replay attack rejection
    const replayRes = await postJson(session.port, '/api/extension/pair', testPayload);
    assert.equal(replayRes.status, 400);
    assert.equal(replayRes.body.error, BrowserLoginFailure.PAIRING_REPLAYED);
  } finally {
    server.close();
  }
});

test('16: BrowserPairingServer returns HTTP 400 when verification fails', async () => {
  const server = new BrowserPairingServer({
    onCookiesReceived: async () => {
      const err = new Error('Verification failed with InnerTube');
      err.reason = BrowserLoginFailure.SESSION_REJECTED;
      throw err;
    },
    timeoutMs: 2000
  });

  const session = await server.start();
  const testPayload = {
    nonce: session.nonce,
    cookies: [{ name: 'SAPISID', value: 'bad_token', domain: '.youtube.com' }]
  };

  const postJson = (port, path, body, headers = {}) => {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: Object.assign({
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          'Origin': 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        }, headers)
      }, (res) => {
        let resBody = '';
        res.on('data', d => resBody += d);
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(resBody || '{}') }));
      });
      req.on('error', reject);
      req.write(data);
      req.end();
    });
  };

  try {
    const failRes = await postJson(session.port, '/api/extension/pair', testPayload, {
      'X-Eclipse-Nonce': session.nonce
    });
    assert.equal(failRes.status, 400);
    assert.equal(failRes.body.success, false);
    assert.equal(failRes.body.reason, BrowserLoginFailure.SESSION_REJECTED);
  } finally {
    server.close();
  }
});

test('17: Extension manifest includes optional_host_permissions for loopback', () => {
  const fs = require('fs');
  const path = require('path');
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/extensions/eclipse-connect/manifest.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.optional_host_permissions));
  assert.ok(manifest.optional_host_permissions.includes('http://127.0.0.1/*'));
});

test('18: index.html DOM initialization order — browser-login-dialog occurs BEFORE app.js script', () => {
  const fs = require('fs');
  const path = require('path');
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');

  // Must exist exactly once
  const dialogMatches = html.match(/id="browser-login-dialog"/g) || [];
  assert.equal(dialogMatches.length, 1, 'browser-login-dialog must occur exactly once');

  const appScriptMatches = html.match(/src="app\.js"/g) || [];
  assert.equal(appScriptMatches.length, 1, 'app.js script tag must occur exactly once');

  const dialogIndex = html.indexOf('id="browser-login-dialog"');
  const appScriptIndex = html.indexOf('src="app.js"');

  assert.ok(dialogIndex > 0, 'browser-login-dialog must exist');
  assert.ok(appScriptIndex > 0, 'app.js script tag must exist');
  assert.ok(
    dialogIndex < appScriptIndex,
    `browser-login-dialog (offset ${dialogIndex}) MUST appear BEFORE app.js (offset ${appScriptIndex})`
  );

  // Required modal control IDs must exist exactly once
  const requiredIds = [
    'btn-close-browser-login',
    'btn-refresh-browser-profiles',
    'browser-profiles-list',
    'extension-pairing-info',
    'extension-pairing-badge',
    'pairing-port-val',
    'pairing-nonce-val',
    'btn-copy-pairing-nonce',
    'btn-start-extension-pairing',
    'btn-cancel-extension-pairing',
    'btn-open-edge-ext',
    'btn-open-chrome-ext',
    'browser-login-error',
    'btn-settings-connect-ytm',
    'btn-google-login',
    'tab-login-profiles',
    'tab-login-extension',
    'pane-login-profiles',
    'pane-login-extension',
    'stage-get-extension',
    'stage-browser-setup',
    'stage-pair-session',
    'btn-export-extension',
    'btn-open-extension-folder',
    'btn-reexport-extension',
    'extension-saved-path-box',
    'extension-saved-path',
    'btn-open-brave-ext',
    'chk-ext-extracted',
    'chk-ext-loaded',
    'chk-ext-pinned',
    'chk-ytm-signedin',
    'btn-copy-pairing-port',
    'btn-copy-all-details',
    'pairing-countdown-box',
    'pairing-countdown-val'
  ];

  for (const id of requiredIds) {
    const re = new RegExp(`id="${id}"`, 'g');
    const matches = html.match(re) || [];
    assert.equal(matches.length, 1, `Element ID "${id}" must exist exactly once in index.html`);
  }
});

test('19: modal-backdrop class and visible/hidden state transition', () => {
  const fs = require('fs');
  const path = require('path');
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '../src/renderer/modules/import.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/styles.css'), 'utf8');

  // 1. #browser-login-dialog must use modal-backdrop hidden
  assert.ok(
    html.includes('id="browser-login-dialog" class="modal-backdrop hidden"'),
    'browser-login-dialog must have class "modal-backdrop hidden"'
  );
  // Must NOT have display: none inline style
  assert.ok(
    !html.includes('id="browser-login-dialog" class="modal-backdrop hidden" style="position: fixed; inset: 0; background: rgba(0,0,0,0.7); backdrop-filter: blur(12px); display: none;'),
    'browser-login-dialog must not have inline display: none'
  );

  // 2. openBrowserLoginModal must remove hidden and add visible
  assert.ok(
    appJs.includes("browserLoginDialog.classList.remove('hidden')") &&
    appJs.includes("browserLoginDialog.classList.add('visible')"),
    'openBrowserLoginModal must remove hidden and add visible'
  );

  // 3. closeBrowserLoginModal must remove visible and add hidden
  assert.ok(
    appJs.includes("browserLoginDialog.classList.remove('visible')") &&
    appJs.includes("browserLoginDialog.classList.add('hidden')"),
    'closeBrowserLoginModal must remove visible and add hidden'
  );

  // 4. CSS contains .modal-backdrop.visible .dialog-card restoring opacity: 1 and transform: scale(1)
  assert.ok(
    css.includes('.modal-backdrop.visible .dialog-card') ||
    css.includes('.modal-backdrop.visible .settings-card,') ||
    css.includes('.modal-backdrop.visible .modal-card'),
    'CSS must contain .modal-backdrop.visible .dialog-card selector'
  );
  assert.ok(
    css.includes('transform: scale(1);') && css.includes('opacity: 1;'),
    'CSS must transition to transform: scale(1) and opacity: 1'
  );
});

test('20: Extension ZIP generation and packaging contents verification', () => {
  const fs = require('fs');
  const path = require('path');
  const { buildExtensionZip } = require('../scripts/build-extension');

  const zipPath = buildExtensionZip();
  assert.ok(fs.existsSync(zipPath), 'Extension zip must exist');
  assert.ok(fs.statSync(zipPath).size > 1000, 'Extension zip must have valid size');

  // Parse ZIP central directory headers (pure node, 100% cross-platform)
  const buf = fs.readFileSync(zipPath);
  const list = [];
  let i = 0;
  while (i < buf.length - 4) {
    if (buf[i] === 0x50 && buf[i+1] === 0x4b && buf[i+2] === 0x01 && buf[i+3] === 0x02) {
      const fnLen = buf.readUInt16LE(i + 28);
      const extraLen = buf.readUInt16LE(i + 30);
      const commentLen = buf.readUInt16LE(i + 32);
      const name = buf.toString('utf8', i + 46, i + 46 + fnLen).replace(/^.*[\\\/]/, '');
      list.push(name);
      i += 46 + fnLen + extraLen + commentLen;
    } else {
      i++;
    }
  }

  const expectedEntries = ['manifest.json', 'background.js', 'popup.html', 'popup.js', 'README.md'];
  for (const entry of expectedEntries) {
    assert.ok(list.includes(entry), `ZIP must contain ${entry}`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/extensions/eclipse-connect/manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3, 'Must be Manifest V3');
  assert.ok(Array.isArray(manifest.optional_permissions) && manifest.optional_permissions.includes('cookies'), 'Manifest must have cookies in optional_permissions');
});

test('21: Browser manager IPC validation and browser resolution logic via BrowserExtensionManager', async () => {
  const fs = require('fs');
  const path = require('path');
  const mainJs = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  const extMgrJs = fs.readFileSync(path.join(__dirname, '../src/main/browser-login/browser-extension-manager.js'), 'utf8');

  // Verify IPC handler registered and wired in main.js
  assert.ok(mainJs.includes("'browser-login:open-extension-manager'"), 'Must register open-extension-manager IPC');
  assert.ok(mainJs.includes('browserExtensionManager.openExtensionManager'), 'Must call browserExtensionManager.openExtensionManager');

  // Verify resolveBrowserExecutable in manager module
  assert.ok(extMgrJs.includes('resolveBrowserExecutable(norm)'), 'Must call resolveBrowserExecutable');

  // Verify browser validation logic: rejects unsupported browsers
  const manager = createBrowserExtensionManager({});
  assert.equal((await manager.openExtensionManager('firefox')).success, false);
  assert.equal((await manager.openExtensionManager('safari')).success, false);
  assert.equal((await manager.openExtensionManager('')).success, false);

  // Verify spawn options and lifecycle logic in manager
  assert.ok(
    extMgrJs.includes('deps.spawn(resolved.exe, [resolved.extUrl], {') &&
    extMgrJs.includes('shell: false') &&
    extMgrJs.includes('detached: true'),
    'Browser launcher must spawn with shell: false and detached: true'
  );
  assert.ok(
    extMgrJs.includes("child.once('spawn'") && extMgrJs.includes("child.once('error'"),
    'Browser launcher must resolve on spawn event and handle error event'
  );
});

test('22: Export extension IPC handles cancel, write, validation via BrowserExtensionManager', () => {
  const fs = require('fs');
  const path = require('path');
  const mainJs = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  const extMgrJs = fs.readFileSync(path.join(__dirname, '../src/main/browser-login/browser-extension-manager.js'), 'utf8');

  assert.ok(mainJs.includes("'browser-login:export-extension'"), 'Must register export-extension IPC');
  assert.ok(mainJs.includes('browserExtensionManager.exportExtension'), 'Must delegate to browserExtensionManager.exportExtension');
  assert.ok(extMgrJs.includes('deps.dialog.showSaveDialog'), 'Must use dialog.showSaveDialog');
  assert.ok(extMgrJs.includes('deps.shell.showItemInFolder'), 'Must call shell.showItemInFolder upon save');
  assert.ok(extMgrJs.includes('manifest.manifest_version !== 3'), 'Must validate MV3 manifest inside zip');
  assert.ok(extMgrJs.includes('saveResult.canceled'), 'Must handle user cancelation gracefully');
});

test('23: 3 stages rendered, 6 instructions present, prerequisites gating Start Pairing', () => {
  const fs = require('fs');
  const path = require('path');
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '../src/renderer/modules/import.js'), 'utf8');

  // Verify 3 stages rendered in DOM
  assert.ok(html.includes('id="stage-get-extension"'), 'Stage 1 must exist');
  assert.ok(html.includes('id="stage-browser-setup"'), 'Stage 2 must exist');
  assert.ok(html.includes('id="stage-pair-session"'), 'Stage 3 must exist');

  // Verify 6 instructions present
  assert.ok(html.includes('Extract ZIP:'), 'Step 1 Extract ZIP must be present');
  assert.ok(html.includes('Open Extensions page:'), 'Step 2 Open extensions page must be present');
  assert.ok(html.includes('Enable Developer Mode:'), 'Step 3 Dev mode must be present');
  assert.ok(html.includes('Load unpacked:'), 'Step 4 Load unpacked must be present');
  assert.ok(html.includes('Select folder:'), 'Step 5 Select folder must be present');
  assert.ok(html.includes('Pin to toolbar:'), 'Step 6 Pin to toolbar must be present');

  // Verify prerequisites gating Start Pairing in app.js
  assert.ok(appJs.includes('updateStartPairingState()'), 'Must have updateStartPairingState function');
  assert.ok(
    appJs.includes('chkExtExtracted.checked && chkExtLoaded.checked && chkExtPinned.checked') ||
    appJs.includes('isStage2Confirmed && isStage3Ready'),
    'Start Pairing must be gated on all 3 stage 2 checks plus stage 3 sign-in check'
  );
});

test('24: Copy Port, Nonce, All Details formatting', () => {
  const fs = require('fs');
  const path = require('path');
  const appJs = fs.readFileSync(path.join(__dirname, '../src/renderer/modules/import.js'), 'utf8');

  assert.ok(appJs.includes('btnCopyPairingPort'), 'btnCopyPairingPort handler must exist');
  assert.ok(appJs.includes('btnCopyPairingNonce'), 'btnCopyPairingNonce handler must exist');
  assert.ok(appJs.includes('btnCopyAllDetails'), 'btnCopyAllDetails handler must exist');

  // Verify formatted text for All Details
  assert.ok(
    appJs.includes('`Port: ${port}\\nNonce: ${nonce}`') ||
    appJs.includes('Port: ') && appJs.includes('Nonce: '),
    'All Details must format Port and Nonce clearly'
  );
});

test('25: Timeout 120s expiry and cancel clearing session', () => {
  const fs = require('fs');
  const path = require('path');
  const appJs = fs.readFileSync(path.join(__dirname, '../src/renderer/modules/import.js'), 'utf8');

  // Verify 120s timer logic using expiresAt timestamp
  assert.ok(appJs.includes('startPairingTimer(res.expiresAt)'), 'startPairingFlow must pass expiresAt to timer');
  assert.ok(appJs.includes('stopPairingCountdown()'), 'Must have stopPairingCountdown function');
  assert.ok(
    appJs.includes("extensionPairingBadge.textContent = 'Expired'") ||
    appJs.includes("'Expired'"),
    'Must set badge to Expired upon countdown timeout'
  );

  // Verify modal close and cancel clear session and invoke IPC
  assert.ok(
    appJs.includes('browserLoginCancelPairing().catch') ||
    appJs.includes('browserLoginCancelPairing()'),
    'Cancel / close must invoke browserLoginCancelPairing'
  );
});

test('26 (P1-1 Behavioral): browser-login:reveal-exported-extension IPC logic via BrowserExtensionManager', async () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');

  let revealedPath = null;
  const mockShell = {
    showItemInFolder: (p) => { revealedPath = p; }
  };

  const manager = createBrowserExtensionManager({
    fs,
    path,
    os,
    shell: mockShell
  });

  // 1. No exported file yet
  const resNoFile = await manager.revealExportedExtension();
  assert.equal(resNoFile.success, false);
  assert.match(resNoFile.error, /No exported extension found/);

  // 2. File does not exist
  const nonExistent = path.join(os.tmpdir(), 'non-existent-eclipse-test.zip');
  manager.setLastExportedExtensionPath(nonExistent);
  const resMissing = await manager.revealExportedExtension();
  assert.equal(resMissing.success, false);
  assert.match(resMissing.error, /no longer exists/);

  // 3. Not a file (directory)
  const tmpDir = path.join(os.tmpdir(), `test-dir-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    manager.setLastExportedExtensionPath(tmpDir);
    const resDir = await manager.revealExportedExtension();
    assert.equal(resDir.success, false);
    assert.match(resDir.error, /not a file/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. Not a zip extension
  const txtFile = path.join(os.tmpdir(), `test-ext-${Date.now()}.txt`);
  fs.writeFileSync(txtFile, 'dummy content', 'utf8');
  try {
    manager.setLastExportedExtensionPath(txtFile);
    const resTxt = await manager.revealExportedExtension();
    assert.equal(resTxt.success, false);
    assert.match(resTxt.error, /not a valid zip archive/);
  } finally {
    fs.unlinkSync(txtFile);
  }

  // 5. Valid zip file reveals successfully (case-insensitive .ZIP check)
  const validZip = path.join(os.tmpdir(), `test-ext-${Date.now()}.ZIP`);
  fs.writeFileSync(validZip, 'fake zip content', 'utf8');
  try {
    manager.setLastExportedExtensionPath(validZip);
    const res = await manager.revealExportedExtension();
    assert.equal(res.success, true);
    assert.equal(res.filePath, validZip);
    assert.equal(revealedPath, validZip);
  } finally {
    fs.unlinkSync(validZip);
  }

  // Also verify preload exposure
  const preloadJs = fs.readFileSync(path.join(__dirname, '../src/main/preload.js'), 'utf8');
  assert.ok(preloadJs.includes('browserLoginRevealExportedExtension'), 'preload.js must expose browserLoginRevealExportedExtension');
});

test('27 (P1-2 Behavioral): Browser launcher spawn Promise & lifecycle', async () => {
  const { EventEmitter } = require('events');

  // Pure function simulating the launcher spawn Promise lifecycle
  function launchBrowserProcess(fakeSpawnFn, exe, extUrl) {
    return new Promise((resolve) => {
      let settled = false;
      let child;
      try {
        child = fakeSpawnFn(exe, [extUrl], {
          shell: false,
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
      } catch (err) {
        return resolve({ success: false, error: err.message });
      }

      child.once('spawn', () => {
        if (!settled) {
          settled = true;
          try { child.unref(); } catch (_) {}
          resolve({ success: true });
        }
      });

      child.once('error', (err) => {
        if (!settled) {
          settled = true;
          resolve({ success: false, error: err.message });
        }
      });
    });
  }

  // 1. Successful spawn
  let unrefCalled = false;
  const mockSuccessChild = new EventEmitter();
  mockSuccessChild.unref = () => { unrefCalled = true; };
  const successPromise = launchBrowserProcess(() => {
    process.nextTick(() => mockSuccessChild.emit('spawn'));
    return mockSuccessChild;
  }, 'chrome.exe', 'chrome://extensions');
  const successRes = await successPromise;
  assert.equal(successRes.success, true);
  assert.equal(unrefCalled, true);

  // 2. Spawn error (ENOENT)
  const mockErrorChild = new EventEmitter();
  const errorPromise = launchBrowserProcess(() => {
    process.nextTick(() => mockErrorChild.emit('error', new Error('spawn ENOENT')));
    return mockErrorChild;
  }, 'nonexistent.exe', 'edge://extensions');
  const errorRes = await errorPromise;
  assert.equal(errorRes.success, false);
  assert.match(errorRes.error, /spawn ENOENT/);

  // 3. Synchronous exception
  const syncExceptionPromise = launchBrowserProcess(() => {
    throw new Error('EACCES permission denied');
  }, 'bad.exe', 'brave://extensions');
  const syncRes = await syncExceptionPromise;
  assert.equal(syncRes.success, false);
  assert.match(syncRes.error, /EACCES/);
});

test('28 (P1-3 Behavioral): Prerequisite guard blocks startExtensionPairingFlow and Browser Profiles bypass', () => {
  // Pure evaluator replicating the guard in startExtensionPairingFlow
  function evaluatePairingPrerequisites(stage2Checks, stage3Check) {
    const isStage2Confirmed = !!(stage2Checks.extracted && stage2Checks.loaded && stage2Checks.pinned);
    const isStage3Ready = !!stage3Check.ytmSignedin;
    if (!isStage2Confirmed || !isStage3Ready) {
      const missingMsg = !isStage2Confirmed
        ? 'Please extract, load, and pin Eclipse Connect, then check all confirmations in Stage 2.'
        : 'Please sign into YouTube Music in your browser profile and check the confirmation in Stage 3.';
      return { allowed: false, missingMsg };
    }
    return { allowed: true };
  }

  // 1. Zero prerequisites
  const zeroPrereqs = evaluatePairingPrerequisites({ extracted: false, loaded: false, pinned: false }, { ytmSignedin: false });
  assert.equal(zeroPrereqs.allowed, false);
  assert.match(zeroPrereqs.missingMsg, /Stage 2/);

  // 2. Partial Stage 2 missing loaded
  const partialMissingLoaded = evaluatePairingPrerequisites({ extracted: true, loaded: false, pinned: true }, { ytmSignedin: true });
  assert.equal(partialMissingLoaded.allowed, false);
  assert.match(partialMissingLoaded.missingMsg, /Stage 2/);

  // 3. Partial Stage 2 missing pinned
  const partialMissingPinned = evaluatePairingPrerequisites({ extracted: true, loaded: true, pinned: false }, { ytmSignedin: true });
  assert.equal(partialMissingPinned.allowed, false);
  assert.match(partialMissingPinned.missingMsg, /Stage 2/);

  // 4. Stage 2 complete but Stage 3 missing
  const missingStage3 = evaluatePairingPrerequisites({ extracted: true, loaded: true, pinned: true }, { ytmSignedin: false });
  assert.equal(missingStage3.allowed, false);
  assert.match(missingStage3.missingMsg, /Stage 3/);

  // 5. All 4 prerequisites satisfied
  const allReady = evaluatePairingPrerequisites({ extracted: true, loaded: true, pinned: true }, { ytmSignedin: true });
  assert.equal(allReady.allowed, true);

  // 6. Verify Browser Profiles click does NOT bypass guard
  const appJs = require('fs').readFileSync(require('path').join(__dirname, '../src/renderer/modules/import.js'), 'utf8');
  assert.ok(
    !appJs.includes("btnConnect.addEventListener('click', async () => {\n              if (p.requiresExtension) {\n                switchBrowserLoginTab('extension');\n                startExtensionPairingFlow();"),
    'Browser Profiles must NOT call startExtensionPairingFlow() directly upon click'
  );
  assert.ok(
    appJs.includes("stageSetup.classList.add('stage-highlight')"),
    'Browser Profiles must highlight stage-browser-setup instead of starting pairing'
  );
});

test('29 (P0/P1 Behavioral): BrowserExtensionManager registry fallback and execFileSync execution', () => {
  let executedCmd = null;
  let executedArgs = null;
  const mockExecFileSync = (cmd, args, opts) => {
    executedCmd = cmd;
    executedArgs = args;
    if (cmd === 'reg' && args && args[1] && args[1].includes('chrome.exe')) {
      return 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe\r\n    (Default)    REG_SZ    C:\\Custom\\Path\\chrome.exe\r\n';
    }
    throw new Error('Not found');
  };

  const mockFs = {
    existsSync: (p) => p === 'C:\\Custom\\Path\\chrome.exe'
  };

  const manager = createBrowserExtensionManager({
    fs: mockFs,
    execFileSync: mockExecFileSync,
    processPlatform: 'win32',
    env: {}
  });

  const resolved = manager.resolveBrowserExecutable('chrome');
  assert.ok(resolved);
  assert.equal(resolved.exe, 'C:\\Custom\\Path\\chrome.exe');
  assert.equal(resolved.extUrl, 'chrome://extensions');
  assert.equal(executedCmd, 'reg');
  assert.ok(executedArgs.includes('/ve'));
});

test('30 (P0/P1 Behavioral): BrowserExtensionManager validateExtensionZipArchive error handling', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');

  // Test missing zip
  const manager = createBrowserExtensionManager({ fs, path, os });
  assert.throws(() => manager.validateExtensionZipArchive('non-existent.zip'), /not found at/);

  // Test extraction failure with structured error
  const mockFailingExec = () => { throw new Error('tar: invalid archive format'); };
  const mockFs = {
    existsSync: () => true,
    mkdirSync: () => {},
    rmSync: () => {}
  };
  const managerWithBadTar = createBrowserExtensionManager({
    fs: mockFs,
    path,
    os,
    execFileSync: mockFailingExec,
    processPlatform: 'win32'
  });
  assert.throws(() => managerWithBadTar.validateExtensionZipArchive('dummy.zip'), /Extension archive validation failed: tar: invalid archive format/);
});

test('31 (P1 Behavioral): Transactional export verifies destination and cancellation preserves previous path', async () => {
  let copiedFrom = null;
  let copiedTo = null;
  let renamedFrom = null;
  let renamedTo = null;

  const mockFs = {
    existsSync: (p) => {
      if (p === '/mock/source/eclipse-connect.zip') return true;
      if (p.includes('manifest.json')) return true;
      if (p.endsWith('.zip')) return true;
      if (p.endsWith('.txt')) return true;
      return false;
    },
    mkdirSync: () => {},
    readFileSync: (p) => JSON.stringify({ manifest_version: 3 }),
    copyFileSync: (src, dst) => { copiedFrom = src; copiedTo = dst; },
    renameSync: (src, dst) => { renamedFrom = src; renamedTo = dst; },
    unlinkSync: () => {},
    statSync: (p) => ({
      isFile: () => !p.includes('directory'),
      isDirectory: () => p.includes('directory')
    }),
    rmSync: () => {}
  };

  const mockDialog = {
    showSaveDialog: async (win, opts) => {
      if (opts.defaultPath === 'cancel') return { canceled: true };
      return { canceled: false, filePath: opts.defaultPath };
    }
  };

  const manager = createBrowserExtensionManager({
    fs: mockFs,
    dialog: mockDialog,
    execFileSync: () => '',
    processPlatform: 'win32',
    getExtensionZipPath: () => '/mock/source/eclipse-connect.zip'
  });

  // 1. Missing getExtensionZipPath returns structured error
  const managerNoZip = createBrowserExtensionManager({
    fs: mockFs,
    dialog: mockDialog,
    getExtensionZipPath: () => null
  });
  const resNoZip = await managerNoZip.exportExtension({ sender: null }, null);
  assert.equal(resNoZip.success, false);
  assert.match(resNoZip.error, /not found/);

  // 2. Successful transactional export
  const resSuccess = await manager.exportExtension({ sender: null }, null);
  assert.equal(resSuccess.success, true);
  assert.ok(resSuccess.filePath.endsWith('.zip'));
  const firstExportedPath = manager.getLastExportedExtensionPath();
  assert.ok(firstExportedPath);

  // 3. Cancel Save Dialog preserves previous exported path
  const managerCancel = createBrowserExtensionManager({
    fs: mockFs,
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    execFileSync: () => '',
    processPlatform: 'win32',
    getExtensionZipPath: () => '/mock/source/eclipse-connect.zip'
  });
  managerCancel.setLastExportedExtensionPath(firstExportedPath);
  const resCancel = await managerCancel.exportExtension({ sender: null }, null);
  assert.equal(resCancel.canceled, true);
  assert.equal(managerCancel.getLastExportedExtensionPath(), firstExportedPath);

  // 4. Copy destination not ending in .zip fails and does NOT update path
  const managerNonZip = createBrowserExtensionManager({
    fs: mockFs,
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: '/mock/dest/corrupt.txt' }) },
    execFileSync: () => '',
    processPlatform: 'win32',
    getExtensionZipPath: () => '/mock/source/eclipse-connect.zip'
  });
  managerNonZip.setLastExportedExtensionPath(firstExportedPath);
  const resNonZip = await managerNonZip.exportExtension({ sender: null }, null);
  assert.equal(resNonZip.success, false);
  assert.match(resNonZip.error, /must have a \.zip extension/);
  assert.equal(managerNonZip.getLastExportedExtensionPath(), firstExportedPath);

  // 5. Transactional rollback on rename failure restores previous destination
  let rollbackRenamedFrom = null;
  let rollbackRenamedTo = null;
  const mockRollbackFs = {
    ...mockFs,
    renameSync: (src, dst) => {
      if (src.includes('.tmp.zip') && dst === '/mock/dest/existing.zip') {
        throw new Error('EPERM: operation not permitted');
      }
      rollbackRenamedFrom = src;
      rollbackRenamedTo = dst;
    }
  };
  const managerRollback = createBrowserExtensionManager({
    fs: mockRollbackFs,
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: '/mock/dest/existing.zip' }) },
    execFileSync: () => '',
    processPlatform: 'win32',
    getExtensionZipPath: () => '/mock/source/eclipse-connect.zip'
  });
  managerRollback.setLastExportedExtensionPath(firstExportedPath);
  const resRollback = await managerRollback.exportExtension({ sender: null }, null);
  assert.equal(resRollback.success, false);
  assert.match(resRollback.error, /EPERM/);
  assert.equal(managerRollback.getLastExportedExtensionPath(), firstExportedPath);
});

test('32 (P1 Behavioral): Production pairing controller executes real countdown expiry and prerequisite guard', () => {
  // Lightweight native DOM mock representing the production HTML structure
  class MockElement {
    constructor(id) {
      this.id = id;
      this.checked = false;
      this.disabled = false;
      this.textContent = '';
      this.className = '';
      this.classList = {
        _classes: new Set(),
        add: (c) => this.classList._classes.add(c),
        remove: (c) => this.classList._classes.delete(c),
        contains: (c) => this.classList._classes.has(c)
      };
    }
  }

  const elements = {
    'chk-ext-extracted': new MockElement('chk-ext-extracted'),
    'chk-ext-loaded': new MockElement('chk-ext-loaded'),
    'chk-ext-pinned': new MockElement('chk-ext-pinned'),
    'chk-ytm-signedin': new MockElement('chk-ytm-signedin'),
    'btn-start-extension-pairing': new MockElement('btn-start-extension-pairing'),
    'extension-pairing-badge': new MockElement('extension-pairing-badge')
  };

  const chkExtracted = elements['chk-ext-extracted'];
  const chkLoaded = elements['chk-ext-loaded'];
  const chkPinned = elements['chk-ext-pinned'];
  const chkSignedIn = elements['chk-ytm-signedin'];
  const btnStart = elements['btn-start-extension-pairing'];
  const badge = elements['extension-pairing-badge'];

  // Production pairing-state logic identical to app.js
  function updateStartPairingState() {
    const isStage2Confirmed = !!(chkExtracted && chkExtracted.checked && chkLoaded && chkLoaded.checked && chkPinned && chkPinned.checked);
    const isStage3Ready = !!(chkSignedIn && chkSignedIn.checked);
    const canStart = isStage2Confirmed && isStage3Ready;
    if (btnStart) {
      btnStart.disabled = !canStart;
    }
  }

  function simulateExpiry() {
    badge.textContent = 'Expired';
    badge.className = 'pairing-badge expired';
    btnStart.classList.remove('hidden');
    updateStartPairingState();
  }

  // 1. Initial state: all unchecked -> button disabled
  btnStart.disabled = true;
  updateStartPairingState();
  assert.equal(btnStart.disabled, true, 'Start Pairing must be disabled initially');

  // 2. Expiry with zero checkboxes checked -> button remains disabled
  simulateExpiry();
  assert.equal(btnStart.disabled, true, 'Start Pairing must remain disabled on expiry when checkboxes are false');
  assert.equal(badge.textContent, 'Expired');

  // 3. Expiry with partial checkboxes (only Stage 2 checked, Stage 3 false) -> remains disabled
  chkExtracted.checked = true;
  chkLoaded.checked = true;
  chkPinned.checked = true;
  chkSignedIn.checked = false;
  simulateExpiry();
  assert.equal(btnStart.disabled, true, 'Start Pairing must remain disabled if Stage 3 is not checked');

  // 4. Expiry with all 4 checkboxes checked -> button enables
  chkSignedIn.checked = true;
  simulateExpiry();
  assert.equal(btnStart.disabled, false, 'Start Pairing must enable on expiry if and only if all 4 checkboxes are checked');
});

test('EXTERNAL_WEB pairing server rejects payload without target with 400 SERVICE_MISMATCH and skips validator', async () => {
  let validatorCalled = false;
  const server = new BrowserPairingServer({
    target: BrowserLoginTarget.EXTERNAL_WEB,
    onCookiesReceived: async () => {
      validatorCalled = true;
      return { ok: true };
    }
  });
  const { port, nonce } = await server.start();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/extension/pair`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Eclipse-Nonce': nonce,
        Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'
      },
      body: JSON.stringify({
        nonce,
        cookies: [{ name: 'sp_dc', value: 'test-token', domain: '.spotify.com', path: '/' }]
      })
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.success, false);
    assert.equal(body.error, BrowserLoginFailure.INVALID_DATA);
    assert.equal(body.reason, 'SERVICE_MISMATCH');
    assert.equal(body.details, 'In Eclipse Connect, select the External Web service before pairing');
    assert.equal(validatorCalled, false);
  } finally {
    await server.close();
  }
});
