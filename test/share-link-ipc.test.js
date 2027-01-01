'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createDeepLinkRouter,
  registerProtocol,
  parseDeepLink,
  extractDeepLinkFromArgv,
} = require('../src/main/deep-link');

const ROOT = path.join(__dirname, '..');

test('parseDeepLink accepts valid eclipse:// playlist URLs and rejects unsafe schemes/hosts', () => {
  assert.deepEqual(parseDeepLink('eclipse://playlist?p=yAbC_12-3'), {
    type: 'playlist',
    payload: 'yAbC_12-3',
  });
  assert.deepEqual(parseDeepLink('eclipse://playlist#p=zXYZ987'), {
    type: 'playlist',
    payload: 'zXYZ987',
  });
  assert.equal(parseDeepLink('http://playlist?p=yAbC'), null);
  assert.equal(parseDeepLink('https://eclipse-player.vercel.app/play/#p=yAbC'), null);
  assert.equal(parseDeepLink('javascript:alert(1)'), null);
  assert.equal(parseDeepLink('eclipse://evil?p=yAbC'), null);
  assert.equal(parseDeepLink('eclipse://playlist?x=yAbC'), null);
  assert.equal(parseDeepLink('eclipse://playlist?p=bad'), null);
  assert.equal(parseDeepLink(`eclipse://playlist?p=y${'A'.repeat(400001)}`), null);
});

test('extractDeepLinkFromArgv selects first valid eclipse:// playlist arg', () => {
  const valid = 'eclipse://playlist?p=yValidArg123';
  const found = extractDeepLinkFromArgv([
    'Eclipse.exe',
    '--allow-file-access-from-files',
    'eclipse://unknown?p=yNope',
    valid,
  ]);
  assert.equal(found, valid);
  assert.equal(extractDeepLinkFromArgv(['Eclipse.exe', '--flag']), null);
});

test('deep-link router queues cold-start links, consumes once, then dispatches live', () => {
  const dispatched = [];
  let canDispatch = true;
  const router = createDeepLinkRouter({
    onDispatch: (entry) => {
      if (!canDispatch) return false;
      dispatched.push(entry);
      return true;
    },
  });

  // Cold start queues until consumePending().
  assert.equal(router.handleArgv(['Eclipse.exe', 'eclipse://playlist?p=yColdStart1']), true);
  assert.equal(dispatched.length, 0);
  assert.equal(router.getState().hasPending, true);

  const firstConsume = router.consumePending();
  assert.deepEqual(firstConsume, { type: 'playlist', payload: 'yColdStart1' });
  assert.equal(router.consumePending(), null);

  // Live dispatch after renderer ready.
  assert.equal(router.handleUrl('eclipse://playlist?p=zLiveLink2'), true);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].payload, 'zLiveLink2');

  // If live dispatch fails (window loading), re-queues safely.
  canDispatch = false;
  assert.equal(router.handleUrl('eclipse://playlist?p=jQueuedAgain3'), true);
  assert.equal(router.getState().hasPending, true);
  assert.deepEqual(router.consumePending(), { type: 'playlist', payload: 'jQueuedAgain3' });

  // resetRendererReady returns router to queueing mode.
  canDispatch = true;
  router.resetRendererReady();
  assert.equal(router.handleUrl('eclipse://playlist?p=yAfterReload4'), true);
  assert.equal(dispatched.length, 1);
  assert.deepEqual(router.consumePending(), { type: 'playlist', payload: 'yAfterReload4' });

  // Invalid URLs are ignored.
  assert.equal(router.handleUrl('javascript:alert(1)'), false);
});

test('registerProtocol handles dev, packaged, and failing environments safely', () => {
  const calls = [];
  const mockApp = {
    setAsDefaultProtocolClient: (...args) => {
      calls.push(args);
      return true;
    },
  };
  assert.equal(registerProtocol(mockApp, { defaultApp: true, execPath: 'electron.exe', argv: ['electron.exe', '.'] }), true);
  assert.equal(calls[0][0], 'eclipse');
  assert.equal(calls[0][1], 'electron.exe');
  assert.equal(Array.isArray(calls[0][2]), true);

  assert.equal(registerProtocol(mockApp, { defaultApp: false, execPath: 'Eclipse.exe', argv: ['Eclipse.exe'] }), true);
  assert.deepEqual(calls[1], ['eclipse']);

  const throwingApp = {
    setAsDefaultProtocolClient: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(registerProtocol(throwingApp, { defaultApp: false, argv: [] }), false);
  assert.equal(registerProtocol(null), false);
});

test('main.js, preload.js, and package.json wire single deep-link handler cleanly', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'src/main/preload.js'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  assert.equal((mainSrc.match(/app\.on\('second-instance'/g) || []).length, 1);
  assert.equal((mainSrc.match(/app\.on\('open-url'/g) || []).length, 1);
  assert.match(mainSrc, /if\s*\(allowMulti\)\s*return;/);
  assert.match(mainSrc, /deepLinkRouter\.handleArgv\(argv\)/);
  assert.match(mainSrc, /deepLinkRouter\.handleArgv\(process\.argv\)/);
  assert.match(mainSrc, /ipcMain\.handle\('deep-link:consume-pending'/);
  assert.match(mainSrc, /registerProtocol\(app,\s*process\)/);

  assert.match(preloadSrc, /consumePendingDeepLink:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('deep-link:consume-pending'\)/);
  assert.match(preloadSrc, /onDeepLinkPlaylist:/);
  assert.match(preloadSrc, /removeListener\('deep-link:playlist'/);

  assert.ok(Array.isArray(pkg.build.protocols));
  assert.equal(pkg.build.protocols.length, 1);
  assert.deepEqual(pkg.build.protocols[0].schemes, ['eclipse']);
});

test('renderer wiring preserves export UI, avoids innerHTML in preview modal, and hooks share-link entries', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
  const importSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/modules/import.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/app.js'), 'utf8');

  const shareScriptIdx = html.indexOf('src="../shared/share-link.js"');
  const importScriptIdx = html.indexOf('src="modules/import.js"');
  const appScriptIdx = html.indexOf('src="app.js"');
  const modalIdx = html.indexOf('id="shared-playlist-preview-modal"');

  assert.ok(shareScriptIdx > 0 && shareScriptIdx < importScriptIdx && importScriptIdx < appScriptIdx);
  assert.ok(modalIdx > 0 && modalIdx < appScriptIdx);
  assert.ok(html.includes('id="btn-export-playlist"'));
  assert.ok(html.includes('id="btn-share-playlist-link"'));

  // Preview modal renderer must escape via textContent only (zero innerHTML in the function body).
  const fnStart = importSrc.indexOf('async function openSharedPlaylistFromPayload(');
  const fnEnd = importSrc.indexOf('function commitSharedPlaylistImport(');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const previewBody = importSrc.slice(fnStart, fnEnd);
  assert.equal(previewBody.includes('innerHTML'), false);
  assert.ok(previewBody.includes('.textContent'));

  // Commit path resolves name collision rather than overwriting existing playlist.
  const commitEnd = importSrc.indexOf('const btnSharePlaylistLink');
  const commitBody = importSrc.slice(fnEnd, commitEnd);
  assert.ok(commitBody.includes('resolveUniquePlaylistName'));
  assert.ok(commitBody.includes('state.playlists.push(newPl)'));

  // Entry points wired in import modal, search bar, and deep-link IPC.
  assert.match(importSrc, /typeof window !== 'undefined' && window\.EclipseShare && typeof window\.EclipseShare\.payloadFrom === 'function'/);
  assert.match(importSrc, /EclipseShare\.payloadFrom\(url\)/);
  assert.match(appSrc, /\/\[#\?&\]p=\/\.test\(query\)/);
  assert.match(appSrc, /EclipseShare\.payloadFrom\(query\)/);
  assert.match(appSrc, /onDeepLinkPlaylist/);
  assert.match(appSrc, /consumePendingDeepLink/);
});
