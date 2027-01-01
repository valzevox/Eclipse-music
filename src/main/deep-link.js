'use strict';

const path = require('path');
const { parseDeepLink, extractDeepLinkFromArgv } = require('../shared/share-link');

function registerProtocol(appObj, proc = process) {
  if (!appObj || typeof appObj.setAsDefaultProtocolClient !== 'function') return false;
  try {
    if (proc && proc.defaultApp && Array.isArray(proc.argv) && proc.argv.length >= 2) {
      return Boolean(appObj.setAsDefaultProtocolClient('eclipse', proc.execPath, [path.resolve(proc.argv[1])]));
    }
    return Boolean(appObj.setAsDefaultProtocolClient('eclipse'));
  } catch (_) {
    return false;
  }
}

function createDeepLinkRouter({ onDispatch } = {}) {
  let pending = null;
  let rendererReady = false;

  function handleUrl(rawUrl) {
    const parsed = parseDeepLink(rawUrl);
    if (!parsed) return false;
    if (rendererReady && typeof onDispatch === 'function') {
      try {
        if (onDispatch(parsed)) return true;
      } catch (_) {
        // Fall through to pending queue if live dispatch fails.
      }
    }
    pending = parsed;
    return true;
  }

  function handleArgv(argv) {
    const found = extractDeepLinkFromArgv(argv);
    if (!found) return false;
    return handleUrl(found);
  }

  function consumePending() {
    rendererReady = true;
    const item = pending;
    pending = null;
    return item;
  }

  function resetRendererReady() {
    rendererReady = false;
  }

  function getState() {
    return {
      hasPending: pending !== null,
      rendererReady,
    };
  }

  return {
    handleUrl,
    handleArgv,
    consumePending,
    resetRendererReady,
    getState,
    parseDeepLink,
  };
}

module.exports = {
  registerProtocol,
  createDeepLinkRouter,
  parseDeepLink,
  extractDeepLinkFromArgv,
};
