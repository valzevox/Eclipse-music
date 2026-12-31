// src/main/browser-login/ytm-handoff-preload.js
// language: JavaScript (CommonJS) / file: src/main/browser-login/ytm-handoff-preload.js / runtime: Electron Preload (Sandboxed) / target: Eclipse PC
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const IPC_CHANNELS = Object.freeze({
  CANCEL: 'ytm-handoff:cancel',
  RETRY: 'ytm-handoff:retry',
  CLOSE: 'ytm-handoff:close',
  OPEN_EXTENSION_FOLDER: 'ytm-handoff:open-extension-folder',
  STATE: 'ytm-handoff:state'
});

function sanitizeCompanionDiagnostics(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    diagnosticCategory: typeof raw.diagnosticCategory === 'string' ? raw.diagnosticCategory : null,
    ytmPhase: typeof raw.ytmPhase === 'string' ? raw.ytmPhase : null,
    bridgeDetected: Boolean(raw.bridgeDetected),
    browserType: typeof raw.browserType === 'string' ? raw.browserType : 'system_default',
    electronVersion: typeof raw.electronVersion === 'string' ? raw.electronVersion : '',
    chromiumVersion: typeof raw.chromiumVersion === 'string' ? raw.chromiumVersion : '',
    os: typeof raw.os === 'string' ? raw.os : ''
  };
}

function sanitizeCompanionState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    ytmPhase: typeof s.ytmPhase === 'string' ? s.ytmPhase : 'opening_browser',
    statusText: typeof s.statusText === 'string' ? s.statusText : 'Opening browser...',
    helperText: typeof s.helperText === 'string' ? s.helperText : '',
    errorMessage: typeof s.errorMessage === 'string' ? s.errorMessage : '',
    bridgeDetected: Boolean(s.bridgeDetected),
    canRetry: Boolean(s.canRetry),
    showExtensionHelp: Boolean(s.showExtensionHelp),
    busy: Boolean(s.busy),
    connected: Boolean(s.connected),
    failed: Boolean(s.failed),
    cancelled: Boolean(s.cancelled),
    diagnostics: sanitizeCompanionDiagnostics(s.diagnostics)
  };
}

contextBridge.exposeInMainWorld('ytmHandoffCompanion', Object.freeze({
  cancel() {
    ipcRenderer.send(IPC_CHANNELS.CANCEL);
  },

  retry() {
    ipcRenderer.send(IPC_CHANNELS.RETRY);
  },

  close() {
    ipcRenderer.send(IPC_CHANNELS.CLOSE);
  },

  openExtensionFolder() {
    ipcRenderer.send(IPC_CHANNELS.OPEN_EXTENSION_FOLDER);
  },

  onState(cb) {
    if (typeof cb !== 'function') {
      return () => {};
    }
    const listener = (_event, payload) => {
      cb(sanitizeCompanionState(payload));
    };
    ipcRenderer.on(IPC_CHANNELS.STATE, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.STATE, listener);
    };
  }
}));
