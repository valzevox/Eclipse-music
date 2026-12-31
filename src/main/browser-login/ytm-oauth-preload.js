// src/main/browser-login/ytm-oauth-preload.js
// language: JavaScript (CommonJS) / file: src/main/browser-login/ytm-oauth-preload.js / runtime: Electron Preload (Sandboxed) / target: Eclipse PC
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const IPC_CHANNELS = Object.freeze({
  CANCEL: 'ytm-oauth:cancel',
  RETRY: 'ytm-oauth:retry',
  CLOSE: 'ytm-oauth:close',
  STATE: 'ytm-oauth:state'
});

const ALLOWED_PHASES = new Set([
  'opening_browser',
  'waiting_for_authorization',
  'callback_received',
  'exchanging_token',
  'verifying_account',
  'persisting',
  'CONNECTED',
  'CANCELLED',
  'FAILED',
  'NETWORK_BLOCKED'
]);

function sanitizeAccountBadge(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const displayName = typeof raw.displayName === 'string' && raw.displayName.trim()
    ? raw.displayName.trim().slice(0, 120)
    : null;
  const handle = typeof raw.handle === 'string' && raw.handle.trim()
    ? raw.handle.trim().slice(0, 120)
    : null;
  if (!displayName && !handle) return null;
  return { displayName, handle };
}

function sanitizeCompanionState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const phase = typeof s.ytmPhase === 'string' && ALLOWED_PHASES.has(s.ytmPhase)
    ? s.ytmPhase
    : 'opening_browser';
  return {
    ytmPhase: phase,
    statusText: typeof s.statusText === 'string' ? s.statusText.slice(0, 160) : 'Opening browser...',
    helperText: typeof s.helperText === 'string' ? s.helperText.slice(0, 400) : '',
    errorMessage: typeof s.errorMessage === 'string' ? s.errorMessage.slice(0, 400) : '',
    errorCode: typeof s.errorCode === 'string' ? s.errorCode.slice(0, 80) : null,
    diagnosticCategory: typeof s.diagnosticCategory === 'string' ? s.diagnosticCategory.slice(0, 80) : null,
    canRetry: Boolean(s.canRetry),
    busy: Boolean(s.busy),
    connected: Boolean(s.connected),
    failed: Boolean(s.failed),
    cancelled: Boolean(s.cancelled),
    account: sanitizeAccountBadge(s.account)
  };
}

contextBridge.exposeInMainWorld('ytmOAuthCompanion', Object.freeze({
  cancel() {
    ipcRenderer.send(IPC_CHANNELS.CANCEL);
  },

  retry() {
    ipcRenderer.send(IPC_CHANNELS.RETRY);
  },

  close() {
    ipcRenderer.send(IPC_CHANNELS.CLOSE);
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
