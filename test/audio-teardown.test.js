'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

require('../src/renderer/audio/audio.js');
const { createTeardownHelper, createShutdownCoordinator } = require('../src/main/teardown.js');

function makeMockWindow(name, { isDestroyed = false, onSend = null } = {}) {
  let destroyed = isDestroyed;
  const webContents = {
    id: name,
    isDestroyed: () => destroyed,
    send: (ch) => {
      if (onSend) onSend(ch, webContents);
    }
  };
  return {
    name,
    isDestroyed: () => destroyed,
    destroy: () => { destroyed = true; },
    webContents
  };
}

test('EclipseAudioEngine.dispose() pauses elements, clears timers, disconnects nodes, and closes ctx idempotently', async () => {
  const engine = new globalThis.EclipseAudioEngine();

  let closeCalls = 0;
  const ctx = {
    state: 'running',
    close: async () => {
      closeCalls++;
      ctx.state = 'closed';
    }
  };
  engine.ctx = ctx;

  let pausedPrimary = 0;
  let pausedAux = 0;
  engine._attachedElement = { pause: () => { pausedPrimary++; } };
  engine._auxAudioElement = { pause: () => { pausedAux++; } };

  let timerFired = false;
  engine._suspendTimer = setTimeout(() => { timerFired = true; }, 5000);

  let disconnected = 0;
  const makeNode = () => ({ disconnect: () => { disconnected++; } });
  engine.mediaSource = makeNode();
  engine.deckAGain = makeNode();
  engine.masterGain = makeNode();
  engine.eqBands = [makeNode(), makeNode()];
  engine.sleepFadeGain = makeNode();
  engine.graphInitialized = true;

  await Promise.all([engine.dispose(), engine.dispose()]);
  await engine.dispose();

  assert.equal(closeCalls, 1);
  assert.equal(ctx.state, 'closed');
  assert.equal(pausedPrimary, 1);
  assert.equal(pausedAux, 1);
  assert.equal(disconnected, 6);
  assert.equal(engine._suspendTimer, null);
  assert.equal(engine.graphInitialized, false);
  assert.equal(timerFired, false);
});

test('EclipseAudioEngine.dispose() skips ctx.close() when ctx is already closed', async () => {
  const engine = new globalThis.EclipseAudioEngine();
  let closeCalls = 0;
  engine.ctx = {
    state: 'closed',
    close: async () => { closeCalls++; }
  };

  await engine.dispose();
  assert.equal(closeCalls, 0);
});

test('teardownWindowsAndAudio tracks audioOwnerWindow ACK, skips already-destroyed windows, and destroys all live windows', async () => {
  const teardown = createTeardownHelper();
  const ipcMain = new EventEmitter();

  const sent = [];
  const destroyed = [];
  const floating = makeMockWindow('floating', {
    onSend: (ch) => sent.push(`floating:${ch}`)
  });
  const main = makeMockWindow('main', {
    onSend: (ch, wc) => {
      sent.push(`main:${ch}`);
      setImmediate(() => ipcMain.emit('prepare-quit-ack', { sender: wc }));
    }
  });
  const alreadyGone = makeMockWindow('alreadyGone', { isDestroyed: true });

  const origDestroyFloating = floating.destroy;
  floating.destroy = () => { destroyed.push('floating'); origDestroyFloating(); };
  const origDestroyMain = main.destroy;
  main.destroy = () => { destroyed.push('main'); origDestroyMain(); };
  alreadyGone.destroy = () => { destroyed.push('alreadyGone'); };

  await Promise.all([
    teardown({ windows: [floating, main, alreadyGone], audioOwnerWindow: main, ipcMain, timeoutMs: 300 }),
    teardown({ windows: [floating, main, alreadyGone], audioOwnerWindow: main, ipcMain, timeoutMs: 300 })
  ]);

  assert.deepEqual(sent, ['main:prepare-quit']);
  assert.deepEqual(destroyed, ['floating', 'main']);
});

test('teardownWindowsAndAudio requires per-window ACK across multiple windows so one ACK does not satisfy another', async () => {
  const teardown = createTeardownHelper();
  const ipcMain = new EventEmitter();

  let win2Acked = false;
  const win1 = makeMockWindow('win1', {
    onSend: (_ch, wc) => {
      setImmediate(() => ipcMain.emit('prepare-quit-ack', { sender: wc }));
    }
  });
  const win2 = makeMockWindow('win2', {
    onSend: (_ch, wc) => {
      setTimeout(() => {
        win2Acked = true;
        ipcMain.emit('prepare-quit-ack', { sender: wc });
      }, 40);
    }
  });

  await teardown({ windows: [win1, win2], ipcMain, timeoutMs: 300 });

  assert.equal(win2Acked, true);
  assert.equal(win1.isDestroyed(), true);
  assert.equal(win2.isDestroyed(), true);
});

test('teardownWindowsAndAudio bounds wait to <= 300ms when renderer does not ack', async () => {
  const teardown = createTeardownHelper();
  const ipcMain = new EventEmitter();
  const win = makeMockWindow('main');

  const start = Date.now();
  await teardown({ windows: [win], ipcMain, timeoutMs: 5000 });
  const elapsed = Date.now() - start;

  assert.equal(win.isDestroyed(), true);
  assert.ok(elapsed < 450, `expected bounded <=300ms teardown, got ${elapsed}ms`);
});

test('createShutdownCoordinator prevents default on first before-quit, shares promise on repeated close/quit, and exits once', async () => {
  const ipcMain = new EventEmitter();
  let stopCalls = 0;
  let exitCalls = 0;
  let quitCalls = 0;
  let relaunchCalls = 0;

  const main = makeMockWindow('main', {
    onSend: (_ch, wc) => {
      setImmediate(() => ipcMain.emit('prepare-quit-ack', { sender: wc }));
    }
  });
  const floating = makeMockWindow('floating');

  const app = {
    quit: () => { quitCalls++; },
    exit: () => { exitCalls++; },
    relaunch: () => { relaunchCalls++; }
  };

  const coordinator = createShutdownCoordinator({
    app,
    ipcMain,
    getWindows: () => [floating, main],
    getAudioOwnerWindow: () => main,
    stopBackgroundWork: () => { stopCalls++; },
    timeoutMs: 300
  });

  let prevented1 = false;
  let prevented2 = false;
  const p1 = coordinator.handleBeforeQuit({ preventDefault: () => { prevented1 = true; } });
  const p2 = coordinator.handleBeforeQuit({ preventDefault: () => { prevented2 = true; } });
  const p3 = coordinator.shutdown({ reason: 'window-close' });

  assert.equal(prevented1, true);
  assert.equal(prevented2, true);
  assert.equal(p1, p2);
  assert.equal(p2, p3);
  assert.equal(coordinator.isShuttingDown(), true);

  await p1;

  assert.equal(stopCalls, 1);
  assert.equal(exitCalls, 1);
  assert.equal(quitCalls, 0);
  assert.equal(relaunchCalls, 0);
  assert.equal(main.isDestroyed(), true);
  assert.equal(floating.isDestroyed(), true);
});

test('createShutdownCoordinator handles restart during close without running two coordinators in parallel', async () => {
  const ipcMain = new EventEmitter();
  let stopCalls = 0;
  let exitCalls = 0;
  let relaunchCalls = 0;
  let sendCount = 0;

  const main = makeMockWindow('main', {
    onSend: (_ch, wc) => {
      sendCount++;
      setTimeout(() => ipcMain.emit('prepare-quit-ack', { sender: wc }), 25);
    }
  });

  const app = {
    exit: () => { exitCalls++; },
    relaunch: () => { relaunchCalls++; }
  };

  const coordinator = createShutdownCoordinator({
    app,
    ipcMain,
    getWindows: () => [main],
    getAudioOwnerWindow: () => main,
    stopBackgroundWork: () => { stopCalls++; },
    timeoutMs: 300
  });

  const closePromise = coordinator.shutdown({ reason: 'window-close' });
  const restartPromise = coordinator.shutdown({ reason: 'restart-app', relaunch: true });

  assert.equal(closePromise, restartPromise);
  await Promise.all([closePromise, restartPromise]);

  assert.equal(sendCount, 1);
  assert.equal(stopCalls, 1);
  assert.equal(relaunchCalls, 1);
  assert.equal(exitCalls, 1);
  assert.equal(main.isDestroyed(), true);
});
