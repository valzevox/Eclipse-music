'use strict';

function isWindowAlive(win) {
  return Boolean(win && typeof win.isDestroyed === 'function' && !win.isDestroyed());
}

function isWebContentsAlive(win) {
  return Boolean(
    isWindowAlive(win) &&
    win.webContents &&
    typeof win.webContents.isDestroyed === 'function' &&
    !win.webContents.isDestroyed()
  );
}

function matchesSender(wc, sender) {
  if (!wc || !sender) return false;
  if (wc === sender) return true;
  if (wc.id != null && sender.id != null && wc.id === sender.id) return true;
  return false;
}

function createTeardownHelper() {
  let teardownPromise = null;

  return function teardownWindowsAndAudio({
    windows = [],
    audioOwnerWindow = null,
    ackWindows = null,
    ipcMain = null,
    timeoutMs = 300
  } = {}) {
    if (teardownPromise) return teardownPromise;

    const boundedMs = Math.min(300, Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 300));
    const list = Array.isArray(windows) ? windows.filter(isWindowAlive) : [];

    let targets;
    if (Array.isArray(ackWindows)) {
      targets = ackWindows.filter(isWebContentsAlive);
    } else if (audioOwnerWindow !== null && audioOwnerWindow !== undefined) {
      targets = isWebContentsAlive(audioOwnerWindow) ? [audioOwnerWindow] : [];
    } else {
      targets = list.filter(isWebContentsAlive);
    }

    const pendingWebContents = [];
    for (const win of targets) {
      if (!pendingWebContents.some((wc) => matchesSender(wc, win.webContents))) {
        pendingWebContents.push(win.webContents);
      }
    }

    teardownPromise = (async () => {
      const awaiting = new Set();
      for (const wc of pendingWebContents) {
        try {
          wc.send('prepare-quit');
          awaiting.add(wc);
        } catch (_) {}
      }

      if (awaiting.size > 0 && boundedMs > 0) {
        await new Promise((resolve) => {
          let done = false;
          let timer = null;
          const finish = () => {
            if (done) return;
            done = true;
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            if (ipcMain && typeof ipcMain.removeListener === 'function') {
              try { ipcMain.removeListener('prepare-quit-ack', onAck); } catch (_) {}
            }
            resolve();
          };
          const onAck = (event) => {
            const sender = event && event.sender ? event.sender : null;
            if (sender) {
              for (const wc of awaiting) {
                if (matchesSender(wc, sender)) {
                  awaiting.delete(wc);
                  break;
                }
              }
            } else if (awaiting.size === 1) {
              awaiting.clear();
            }
            if (awaiting.size === 0) finish();
          };
          if (ipcMain && typeof ipcMain.on === 'function') {
            try { ipcMain.on('prepare-quit-ack', onAck); } catch (_) {}
          } else if (ipcMain && typeof ipcMain.once === 'function') {
            try { ipcMain.once('prepare-quit-ack', onAck); } catch (_) {}
          }
          timer = setTimeout(finish, boundedMs);
          if (timer && typeof timer.unref === 'function') timer.unref();
        });
      }

      for (const win of list) {
        try {
          if (isWindowAlive(win) && typeof win.destroy === 'function') {
            win.destroy();
          }
        } catch (_) {}
      }
    })();

    return teardownPromise;
  };
}

function createShutdownCoordinator({
  app = null,
  ipcMain = null,
  getWindows = () => [],
  getAudioOwnerWindow = () => null,
  stopBackgroundWork = null,
  onBeforeExit = null,
  shouldDeferBeforeQuit = null,
  timeoutMs = 300,
  exitFn = null
} = {}) {
  const teardown = createTeardownHelper();
  let shutdownPromise = null;
  let shuttingDown = false;
  let relaunchRequested = false;

  function shutdown({
    reason = 'quit',
    relaunch = false,
    skipExit = false,
    windows = null,
    audioOwnerWindow = undefined,
    ackWindows = null
  } = {}) {
    if (relaunch) relaunchRequested = true;
    if (shutdownPromise) return shutdownPromise;

    shuttingDown = true;
    shutdownPromise = (async () => {
      if (typeof stopBackgroundWork === 'function') {
        try { await stopBackgroundWork({ reason }); } catch (_) {}
      }

      const resolvedWindows = Array.isArray(windows)
        ? windows
        : (typeof getWindows === 'function' ? getWindows() : []);
      const resolvedAudioOwner = audioOwnerWindow !== undefined
        ? audioOwnerWindow
        : (typeof getAudioOwnerWindow === 'function' ? getAudioOwnerWindow() : null);

      await teardown({
        windows: resolvedWindows,
        audioOwnerWindow: resolvedAudioOwner,
        ackWindows,
        ipcMain,
        timeoutMs
      });

      if (typeof onBeforeExit === 'function') {
        try { await onBeforeExit({ reason, relaunch: relaunchRequested }); } catch (_) {}
      }

      if (relaunchRequested && app && typeof app.relaunch === 'function') {
        try { app.relaunch(); } catch (_) {}
      }

      if (!skipExit) {
        if (typeof exitFn === 'function') {
          exitFn(0);
        } else if (app && typeof app.exit === 'function') {
          try { app.exit(0); } catch (_) { process.exit(0); }
        } else {
          process.exit(0);
        }
      }
    })();

    return shutdownPromise;
  }

  function handleBeforeQuit(event) {
    if (event && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    if (!shuttingDown && typeof shouldDeferBeforeQuit === 'function') {
      try {
        if (shouldDeferBeforeQuit()) return null;
      } catch (_) {}
    }
    return shutdown({ reason: 'before-quit' });
  }

  return {
    isShuttingDown: () => shuttingDown,
    shutdown,
    handleBeforeQuit
  };
}

const teardownWindowsAndAudio = createTeardownHelper();

module.exports = {
  createTeardownHelper,
  createShutdownCoordinator,
  teardownWindowsAndAudio
};
