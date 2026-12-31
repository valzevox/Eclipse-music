// src/main/browser-login/session-login-shell-preload.js
// language: JavaScript (CommonJS) / file: src/main/browser-login/session-login-shell-preload.js / runtime: Electron Preload (Sandboxed) / target: Eclipse PC
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const IPC_CHANNELS = Object.freeze({
  CANCEL: 'session-login:cancel',
  RETRY: 'session-login:retry',
  CLOSE: 'session-login:close',
  SLOT_BOUNDS: 'session-login:slot-bounds',
  STATE: 'session-login:state'
});

function sanitizeShellState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    provider: typeof s.provider === 'string' ? s.provider : '',
    displayName: typeof s.displayName === 'string' ? s.displayName : '',
    phase: typeof s.phase === 'string' ? s.phase : 'OPENING',
    statusText: typeof s.statusText === 'string' ? s.statusText : '',
    helperText: typeof s.helperText === 'string' ? s.helperText : '',
    errorMessage: typeof s.errorMessage === 'string' ? s.errorMessage : '',
    networkBlocked: Boolean(s.networkBlocked),
    canRetry: Boolean(s.canRetry),
    retryLabel: typeof s.retryLabel === 'string' ? s.retryLabel : 'Try again',
    closeLabel: typeof s.closeLabel === 'string' ? s.closeLabel : 'Close',
    cancelLabel: typeof s.cancelLabel === 'string' ? s.cancelLabel : 'Cancel'
  };
}

contextBridge.exposeInMainWorld('sessionLoginShell', Object.freeze({
  cancel() {
    ipcRenderer.send(IPC_CHANNELS.CANCEL);
  },

  retry() {
    ipcRenderer.send(IPC_CHANNELS.RETRY);
  },

  close() {
    ipcRenderer.send(IPC_CHANNELS.CLOSE);
  },

  reportSlotBounds(rect) {
    if (!rect || typeof rect !== 'object') return;
    const x = Number(rect.x);
    const y = Number(rect.y);
    const width = Number(rect.width);
    const height = Number(rect.height);
    if (![x, y, width, height].every(Number.isFinite)) return;
    ipcRenderer.send(IPC_CHANNELS.SLOT_BOUNDS, {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height)
    });
  },

  onShellState(cb) {
    if (typeof cb !== 'function') {
      return () => {};
    }
    const listener = (_event, payload) => {
      cb(sanitizeShellState(payload));
    };
    ipcRenderer.on(IPC_CHANNELS.STATE, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.STATE, listener);
    };
  }
}));
