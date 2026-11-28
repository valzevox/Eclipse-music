'use strict';

function createTeardownHelper() {
  let teardownPromise = null;

  return function teardownWindowsAndAudio({ windows = [], ipcMain = null, timeoutMs = 300 } = {}) {
    if (teardownPromise) return teardownPromise;

    const boundedMs = Math.min(300, Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 300));
    const list = Array.isArray(windows) ? windows.filter((w) => w && typeof w.isDestroyed === 'function' && !w.isDestroyed()) : [];

    teardownPromise = (async () => {
      let notified = 0;
      for (const win of list) {
        try {
          if (win.webContents && typeof win.webContents.isDestroyed === 'function' && !win.webContents.isDestroyed()) {
            win.webContents.send('prepare-quit');
            notified++;
          }
        } catch (_) {}
      }

      if (notified > 0 && boundedMs > 0) {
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
          const onAck = () => finish();
          if (ipcMain && typeof ipcMain.once === 'function') {
            try { ipcMain.once('prepare-quit-ack', onAck); } catch (_) {}
          }
          timer = setTimeout(finish, boundedMs);
          if (timer && typeof timer.unref === 'function') timer.unref();
        });
      }

      for (const win of list) {
        try {
          if (!win.isDestroyed() && typeof win.destroy === 'function') {
            win.destroy();
          }
        } catch (_) {}
      }
    })();

    return teardownPromise;
  };
}

const teardownWindowsAndAudio = createTeardownHelper();

module.exports = {
  createTeardownHelper,
  teardownWindowsAndAudio
};
