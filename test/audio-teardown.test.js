'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

require('../src/renderer/audio/audio.js');
const { createTeardownHelper } = require('../src/main/teardown.js');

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

test('teardownWindowsAndAudio notifies windows, resolves on ack, destroys windows, and is idempotent', async () => {
  const teardown = createTeardownHelper();
  const ipcMain = new EventEmitter();

  const sent = [];
  const destroyed = [];
  const makeWin = (name, isDestroyed = false) => ({
    isDestroyed: () => isDestroyed,
    destroy: () => { destroyed.push(name); },
    webContents: {
      isDestroyed: () => isDestroyed,
      send: (ch) => {
        sent.push(`${name}:${ch}`);
        if (name === 'main') {
          setImmediate(() => ipcMain.emit('prepare-quit-ack'));
        }
      }
    }
  });

  const wins = [makeWin('floating'), makeWin('main'), makeWin('alreadyGone', true)];
  await Promise.all([
    teardown({ windows: wins, ipcMain, timeoutMs: 300 }),
    teardown({ windows: wins, ipcMain, timeoutMs: 300 })
  ]);

  assert.deepEqual(sent, ['floating:prepare-quit', 'main:prepare-quit']);
  assert.deepEqual(destroyed, ['floating', 'main']);
});

test('teardownWindowsAndAudio bounds wait to <= 300ms when renderer does not ack', async () => {
  const teardown = createTeardownHelper();
  const ipcMain = new EventEmitter();
  let destroyed = false;

  const win = {
    isDestroyed: () => false,
    destroy: () => { destroyed = true; },
    webContents: {
      isDestroyed: () => false,
      send: () => {}
    }
  };

  const start = Date.now();
  await teardown({ windows: [win], ipcMain, timeoutMs: 5000 });
  const elapsed = Date.now() - start;

  assert.equal(destroyed, true);
  assert.ok(elapsed < 450, `expected bounded <=300ms teardown, got ${elapsed}ms`);
});
