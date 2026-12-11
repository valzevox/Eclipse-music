// JavaScript / stream-timeout.js / Browser & Node / Unified Stream Timeout Helper
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    const api = factory();
    root.EclipseStreamTimeout = api;
    root.getStreamTimeoutSec = api.getStreamTimeoutSec;
    root.getStreamTimeoutMs = api.getStreamTimeoutMs;
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const STORAGE_KEY = 'eclipse_stream_timeout_sec';
  const MIN_SEC = 5;
  const MAX_SEC = 30;
  const DEFAULT_SEC = 20;

  function clampStreamTimeoutSec(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return DEFAULT_SEC;
    return Math.max(MIN_SEC, Math.min(MAX_SEC, Math.round(num)));
  }

  function getStreamTimeoutSec() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw !== null && raw !== '') {
          return clampStreamTimeoutSec(raw);
        }
      }
    } catch (_) {}
    return DEFAULT_SEC;
  }

  function getStreamTimeoutMs() {
    return getStreamTimeoutSec() * 1000;
  }

  function setStreamTimeoutSec(val) {
    const clamped = clampStreamTimeoutSec(val);
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        localStorage.setItem(STORAGE_KEY, String(clamped));
      }
    } catch (_) {}
    return clamped;
  }

  return {
    STORAGE_KEY,
    MIN_SEC,
    MAX_SEC,
    DEFAULT_SEC,
    clampStreamTimeoutSec,
    getStreamTimeoutSec,
    getStreamTimeoutMs,
    setStreamTimeoutSec
  };
}));
