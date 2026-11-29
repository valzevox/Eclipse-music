'use strict';

const FIREFOX_AUTH_UA_BY_PLATFORM = {
  darwin: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:136.0) Gecko/20100101 Firefox/136.0',
  linux: 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0',
  win32: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0'
};

const STRIPPED_HEADER_NAMES = new Set([
  'x-requested-with',
  'x-browser-channel',
  'x-browser-year',
  'x-browser-validation',
  'x-client-data'
]);

const AUTH_SESSION_URL_FILTERS = [
  '*://*.google.com/*',
  '*://*.youtube.com/*',
  '*://*.googleapis.com/*',
  '*://*.gstatic.com/*'
];

function buildGoogleAuthStealthScript(options = {}) {
  const disableWebAuthn = options.disableWebAuthn === true;
  return `
(() => {
  const host = (window.location && window.location.hostname) || '';
  const allowed = host === '' || /(?:^|\\.)(?:google\\.com|youtube\\.com|gstatic\\.com)$/i.test(host);
  if (!allowed) return;
  try {
    const hasNativeWebAuthn = typeof window.PublicKeyCredential === 'function'
      && navigator.credentials
      && typeof navigator.credentials.get === 'function';
    if (${disableWebAuthn ? 'true' : 'false'} || !hasNativeWebAuthn) {
      const rejectWebAuthn = () => Promise.reject(new DOMException('The operation either timed out or was not allowed.', 'NotSupportedError'));
      if (${disableWebAuthn ? 'true' : 'false'}) {
        try { delete window.PublicKeyCredential; } catch (_) {}
        try {
          Object.defineProperty(window, 'PublicKeyCredential', {
            get: () => undefined,
            set: () => {},
            configurable: true
          });
        } catch (_) {}
      }
      if (navigator.credentials && (${disableWebAuthn ? 'true' : 'false'} || typeof navigator.credentials.get !== 'function')) {
        try {
          Object.defineProperty(navigator, 'credentials', {
            value: {
              get: rejectWebAuthn,
              create: rejectWebAuthn,
              store: rejectWebAuthn,
              preventSilentAccess: () => Promise.resolve()
            },
            configurable: true
          });
        } catch (_) {
          try {
            navigator.credentials.get = rejectWebAuthn;
            navigator.credentials.create = rejectWebAuthn;
            navigator.credentials.store = rejectWebAuthn;
            navigator.credentials.preventSilentAccess = () => Promise.resolve();
          } catch (__) {}
        }
      }
    }
    try { Object.defineProperty(navigator, 'webdriver', { get: () => false, configurable: true }); } catch (_) {}
    try { Object.defineProperty(navigator, 'vendor', { get: () => '', configurable: true }); } catch (_) {}
    try { delete window.chrome; } catch (_) { try { window.chrome = undefined; } catch (__) {} }
  } catch (_) {}
})();
`;
}

const GOOGLE_AUTH_STEALTH_SCRIPT = buildGoogleAuthStealthScript();

function getGoogleAuthUserAgent(platform = process.platform) {
  if (platform === 'darwin') return FIREFOX_AUTH_UA_BY_PLATFORM.darwin;
  if (platform === 'linux') return FIREFOX_AUTH_UA_BY_PLATFORM.linux;
  return FIREFOX_AUTH_UA_BY_PLATFORM.win32;
}

function getGoogleAuthPlatform(platform = process.platform) {
  if (platform === 'darwin') return 'MacIntel';
  if (platform === 'linux') return 'Linux x86_64';
  return 'Win32';
}

function isAllowedHostSuffix(hostname, suffix) {
  return hostname === suffix || hostname.endsWith('.' + suffix);
}

function isGoogleAuthUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      isAllowedHostSuffix(host, 'google.com') ||
      isAllowedHostSuffix(host, 'youtube.com') ||
      isAllowedHostSuffix(host, 'gstatic.com') ||
      isAllowedHostSuffix(host, 'googleapis.com')
    );
  } catch (_) {
    return false;
  }
}

function isGoogleAuthLoginUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'accounts.google.com' || host === 'accounts.youtube.com') return true;
    if (isAllowedHostSuffix(host, 'youtube.com') && /^\/signin(?:\/|$)/i.test(parsed.pathname || '')) {
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

function sanitizeGoogleAuthHeaders(headers, rawUrl, platform = process.platform) {
  const out = Object.assign({}, headers || {});
  for (const key of Object.keys(out)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('sec-ch-ua') || STRIPPED_HEADER_NAMES.has(lower)) {
      delete out[key];
    }
  }
  if (isGoogleAuthLoginUrl(rawUrl)) {
    for (const key of Object.keys(out)) {
      if (key.toLowerCase() === 'user-agent') {
        delete out[key];
      }
    }
    out['User-Agent'] = getGoogleAuthUserAgent(platform);
  }
  return out;
}

const patchedAuthSessions = new WeakSet();

function installGoogleAuthSessionHooks(ses, options = {}) {
  if (!ses || patchedAuthSessions.has(ses)) return false;
  patchedAuthSessions.add(ses);
  const platform = options.platform || process.platform;

  try {
    if (ses.webRequest && typeof ses.webRequest.onBeforeSendHeaders === 'function') {
      ses.webRequest.onBeforeSendHeaders(
        { urls: AUTH_SESSION_URL_FILTERS },
        (details, callback) => {
          const sanitized = sanitizeGoogleAuthHeaders(
            details && details.requestHeaders,
            details && details.url,
            platform
          );
          callback({ requestHeaders: sanitized });
        }
      );
    }
  } catch (_) {}

  return true;
}

const attachedWebContents = new WeakSet();

function attachGoogleAuthCompatibility(win, options = {}) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed()) || !win.webContents) {
    return false;
  }
  const wc = win.webContents;
  if (attachedWebContents.has(wc)) return false;
  attachedWebContents.add(wc);

  const platform = options.platform || process.platform;
  const ua = getGoogleAuthUserAgent(platform);
  const navPlatform = getGoogleAuthPlatform(platform);
  const targetSession = options.session || wc.session;
  const stealthScript = buildGoogleAuthStealthScript({
    disableWebAuthn: options.disableWebAuthn === true
  });
  const enableVirtualAuthenticator = options.enableVirtualAuthenticator === true;

  installGoogleAuthSessionHooks(targetSession, { platform });
  try {
    if (options.overrideWindowUserAgent !== false && typeof wc.setUserAgent === 'function') {
      wc.setUserAgent(ua);
    }
  } catch (_) {}

  let attachedByUs = false;
  let cdpInitialized = false;

  const isAlive = () => {
    const winAlive = typeof win.isDestroyed !== 'function' || !win.isDestroyed();
    const wcAlive = typeof wc.isDestroyed !== 'function' || !wc.isDestroyed();
    return winAlive && wcAlive;
  };

  const applyCdpStealth = async () => {
    if (!isAlive() || !wc.debugger) return;
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach('1.3');
        attachedByUs = true;
      }
      if (cdpInitialized) return;
      cdpInitialized = true;

      await Promise.resolve(wc.debugger.sendCommand('Page.enable')).catch(() => {});
      await Promise.resolve(
        wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
          source: stealthScript
        })
      ).catch(() => {});
      if (enableVirtualAuthenticator) {
        await Promise.resolve(
          wc.debugger.sendCommand('WebAuthn.enable', { enableUI: false })
        ).catch(() => {});
        await Promise.resolve(
          wc.debugger.sendCommand('WebAuthn.addVirtualAuthenticator', {
            options: {
              protocol: 'ctap2',
              transport: 'internal',
              hasResidentKey: false,
              hasUserVerification: false,
              isUserVerified: false,
              automaticPresenceSimulation: false
            }
          })
        ).catch(() => {});
      }
    } catch (_) {}
  };

  const onDidStartNavigation = (_event, navUrl) => {
    if (!isAlive() || !navUrl) return;
    if (isGoogleAuthLoginUrl(navUrl)) {
      applyCdpStealth().then(() => {
        if (!isAlive() || !wc.debugger || !wc.debugger.isAttached()) return;
        Promise.resolve(wc.debugger.sendCommand('Network.enable')).catch(() => {});
        Promise.resolve(
          wc.debugger.sendCommand('Network.setUserAgentOverride', {
            userAgent: ua,
            acceptLanguage: 'en-US,en;q=0.9',
            platform: navPlatform
          })
        ).catch(() => {});
      }).catch(() => {});
      try {
        if (typeof wc.executeJavaScript === 'function') {
          Promise.resolve(wc.executeJavaScript(stealthScript, true)).catch(() => {});
        }
      } catch (_) {}
    }
  };

  const onDomReady = () => {
    if (!isAlive()) return;
    const curUrl = typeof wc.getURL === 'function' ? (wc.getURL() || '') : '';
    if (isGoogleAuthUrl(curUrl)) {
      try {
        if (typeof wc.executeJavaScript === 'function') {
          Promise.resolve(wc.executeJavaScript(stealthScript, true)).catch(() => {});
        }
      } catch (_) {}
    }
  };

  const onDidNavigate = () => {
    if (!isAlive()) return;
    const curUrl = typeof wc.getURL === 'function' ? (wc.getURL() || '') : '';
    if (isGoogleAuthUrl(curUrl) && typeof options.onAuthNavigation === 'function') {
      try {
        options.onAuthNavigation(curUrl);
      } catch (_) {}
    }
  };

  wc.on('did-start-navigation', onDidStartNavigation);
  wc.on('dom-ready', onDomReady);
  wc.on('did-navigate', onDidNavigate);

  applyCdpStealth().catch(() => {});

  if (typeof win.once === 'function') {
    win.once('closed', () => {
      try {
        if (typeof wc.removeListener === 'function') {
          wc.removeListener('did-start-navigation', onDidStartNavigation);
          wc.removeListener('dom-ready', onDomReady);
          wc.removeListener('did-navigate', onDidNavigate);
        }
      } catch (_) {}
      try {
        if (attachedByUs && wc.debugger && wc.debugger.isAttached()) {
          wc.debugger.detach();
        }
      } catch (_) {}
    });
  }

  return true;
}

function buildExternalCdpCompatCommands(options = {}) {
  const platform = options.platform || process.platform;
  const startId = Number.isInteger(options.startId) ? options.startId : 100;
  const ua = getGoogleAuthUserAgent(platform);
  const navPlatform = getGoogleAuthPlatform(platform);
  const stealthScript = buildGoogleAuthStealthScript({
    disableWebAuthn: options.disableWebAuthn === true
  });

  const cmds = [
    { id: startId, method: 'Page.enable' },
    {
      id: startId + 1,
      method: 'Page.addScriptToEvaluateOnNewDocument',
      params: { source: stealthScript }
    },
    { id: startId + 2, method: 'Network.enable' },
    {
      id: startId + 3,
      method: 'Network.setUserAgentOverride',
      params: {
        userAgent: ua,
        acceptLanguage: 'en-US,en;q=0.9',
        platform: navPlatform
      }
    }
  ];

  if (options.enableVirtualAuthenticator === true) {
    cmds.push(
      { id: startId + 4, method: 'WebAuthn.enable', params: { enableUI: false } },
      {
        id: startId + 5,
        method: 'WebAuthn.addVirtualAuthenticator',
        params: {
          options: {
            protocol: 'ctap2',
            transport: 'internal',
            hasResidentKey: false,
            hasUserVerification: false,
            isUserVerified: false,
            automaticPresenceSimulation: false
          }
        }
      }
    );
  }

  return cmds;
}

function buildCdpBrowserLaunchArgs({ port, userDataDir, loginUrl }) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('Invalid ephemeral CDP port');
  }
  if (!userDataDir || typeof userDataDir !== 'string') {
    throw new Error('Invalid userDataDir');
  }
  if (!loginUrl || typeof loginUrl !== 'string') {
    throw new Error('Invalid loginUrl');
  }
  return [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--app=${loginUrl}`
  ];
}

function createCdpSessionCleanup({
  proc,
  userDataDir,
  getWs,
  clearTimers,
  fsImpl = require('fs'),
  softTimeoutMs = 800,
  forceTimeoutMs = 800,
  platform = process.platform,
  execFileImpl = require('child_process').execFile
} = {}) {
  let cleanupPromise = null;
  let dirRemoved = false;
  let exited = !proc || (proc.exitCode != null) || (proc.signalCode != null);

  const isProcAlive = () => Boolean(proc) && !exited && proc.exitCode == null && proc.signalCode == null;

  const removeUserDataDir = () => {
    if (dirRemoved || !userDataDir || isProcAlive()) return;
    dirRemoved = true;
    try {
      fsImpl.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (_) {}
  };

  const onEarlyExit = () => {
    exited = true;
  };

  const onEarlyError = () => {
    if (!proc.pid) exited = true;
  };

  if (proc && typeof proc.once === 'function' && !exited) {
    proc.once('exit', onEarlyExit);
    proc.once('close', onEarlyExit);
    proc.once('error', onEarlyError);
  }

  const detachEarlyListeners = () => {
    if (!proc) return;
    try {
      if (typeof proc.removeListener === 'function') {
        proc.removeListener('exit', onEarlyExit);
        proc.removeListener('close', onEarlyExit);
        proc.removeListener('error', onEarlyError);
      } else if (typeof proc.off === 'function') {
        proc.off('exit', onEarlyExit);
        proc.off('close', onEarlyExit);
        proc.off('error', onEarlyError);
      }
    } catch (_) {}
  };

  const waitForExit = (timeoutMs) => {
    if (!isProcAlive()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (didExit) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (proc) {
          try {
            if (typeof proc.removeListener === 'function') {
              proc.removeListener('exit', onDone);
              proc.removeListener('close', onDone);
              proc.removeListener('error', onError);
            } else if (typeof proc.off === 'function') {
              proc.off('exit', onDone);
              proc.off('close', onDone);
              proc.off('error', onError);
            }
          } catch (_) {}
        }
        resolve(didExit);
      };
      const onDone = () => {
        exited = true;
        done(true);
      };
      const onError = () => {
        if (!proc.pid) {
          exited = true;
          done(true);
        }
      };
      if (proc && typeof proc.once === 'function') {
        proc.once('exit', onDone);
        proc.once('close', onDone);
        proc.once('error', onError);
      }
      timer = setTimeout(() => done(!isProcAlive()), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
  };

  return () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      try { if (typeof clearTimers === 'function') clearTimers(); } catch (_) {}
      try {
        const ws = typeof getWs === 'function' ? getWs() : null;
        if (ws) {
          if (typeof ws.terminate === 'function') ws.terminate();
          else if (typeof ws.close === 'function') ws.close();
        }
      } catch (_) {}

      try {
        if (isProcAlive()) {
          try {
            if (typeof proc.kill === 'function') {
              proc.kill('SIGTERM');
            }
          } catch (_) {}

          await waitForExit(softTimeoutMs);

          if (isProcAlive()) {
            try {
              if (typeof proc.kill === 'function') {
                proc.kill('SIGKILL');
              }
            } catch (_) {}

            if (platform === 'win32' && Number.isInteger(proc.pid) && proc.pid > 0 && typeof execFileImpl === 'function') {
              try {
                execFileImpl('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
              } catch (_) {}
            }

            await waitForExit(forceTimeoutMs);
          }
        }
      } finally {
        detachEarlyListeners();
      }

      if (!isProcAlive()) {
        removeUserDataDir();
      } else if (proc && typeof proc.once === 'function') {
        proc.once('exit', () => {
          exited = true;
          removeUserDataDir();
        });
      }
    })();
    return cleanupPromise;
  };
}

module.exports = {
  GOOGLE_AUTH_STEALTH_SCRIPT,
  buildGoogleAuthStealthScript,
  getGoogleAuthUserAgent,
  getGoogleAuthPlatform,
  isGoogleAuthUrl,
  isGoogleAuthLoginUrl,
  sanitizeGoogleAuthHeaders,
  installGoogleAuthSessionHooks,
  attachGoogleAuthCompatibility,
  buildExternalCdpCompatCommands,
  buildCdpBrowserLaunchArgs,
  createCdpSessionCleanup
};
