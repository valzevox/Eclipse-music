'use strict';

// Network/cookie boundary constants for External Web Session bridge
const EXTERNAL_WEB_ORIGIN = 'https://open.spotify.com/';
const EXTERNAL_WEB_COOKIE_URLS = [
  'https://open.spotify.com/',
  'https://accounts.spotify.com/',
  'https://spotify.com/'
];
const EXTERNAL_WEB_COOKIE_NAME = 'sp_dc';
const LOOPBACK_ORIGIN_PATTERN = 'http://127.0.0.1/*';
const EXTERNAL_WEB_PERMISSION_ORIGINS = [
  LOOPBACK_ORIGIN_PATTERN,
  'https://open.spotify.com/*',
  'https://accounts.spotify.com/*',
  'https://spotify.com/*'
];
const NONCE_HEX_REGEX = /^[0-9a-f]{64}$/i;
const YTM_COOKIE_DOMAINS = Object.freeze(['.youtube.com', 'youtube.com']);

const SAFE_PAIRING_ERROR_MESSAGES = Object.freeze({
  ORIGIN_REJECTED: 'This extension build is not authorized to pair with Eclipse.',
  INVALID_NONCE: 'The pairing nonce is invalid. Restart sign-in from Eclipse.',
  PAIRING_EXPIRED: 'This pairing session has expired. Restart sign-in from Eclipse.',
  PAIRING_REPLAYED: 'This pairing nonce was already used. Restart sign-in from Eclipse.',
  NO_ACTIVE_OPERATION: 'No active YouTube Music sign-in is waiting in Eclipse.',
  RATE_LIMITED: 'Too many pairing attempts. Wait a moment and try again.',
  INVALID_PROVIDER: 'The pairing request provider does not match Eclipse.',
  INVALID_COOKIES: 'No valid YouTube Music session cookies were found. Sign in first.',
  PAYLOAD_TOO_LARGE: 'The pairing payload exceeded the maximum allowed size.',
  HOST_REJECTED: 'Invalid loopback host.',
  SERVICE_MISMATCH: 'The active pairing session in Eclipse is for a different service.'
});

// Feature-detection compatibility helpers (no UA sniffing)
function getExtensionApi() {
  if (typeof globalThis.chrome !== 'undefined' && globalThis.chrome) {
    return globalThis.chrome;
  }
  if (typeof globalThis.browser !== 'undefined' && globalThis.browser) {
    return globalThis.browser;
  }
  return null;
}

function hasPermissionsApi(api) {
  return Boolean(api && api.permissions && typeof api.permissions.request === 'function');
}

function hasCookiesApi(api) {
  return Boolean(api && api.cookies && typeof api.cookies.getAll === 'function');
}

function openExternalTab(api, url) {
  if (api && api.tabs && typeof api.tabs.create === 'function') {
    api.tabs.create({ url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

function isStrictExternalWebDomain(rawDomain) {
  const clean = String(rawDomain || '').trim().toLowerCase().replace(/^\./, '');
  return clean === 'open.spotify.com' || clean === 'accounts.spotify.com' || clean === 'spotify.com';
}

function isStrictYtmDomain(rawDomain) {
  const clean = String(rawDomain || '').trim().toLowerCase();
  return clean === 'youtube.com' || clean === '.youtube.com';
}

function isHeaderSafeCookie(name, value) {
  if (typeof name !== 'string' || !name || /[\s;=,\r\n]/.test(name)) return false;
  if (typeof value !== 'string' || !value || /[;\r\n]/.test(value)) return false;
  return true;
}

function parseYtmHandoffTabUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') return null;
  if (parsed.pathname !== '/ytm-handoff') return null;
  const tabPort = parseInt(parsed.port, 10);
  if (!Number.isInteger(tabPort) || tabPort <= 1024 || tabPort > 65535) return null;
  const hash = parsed.hash ? parsed.hash.slice(1) : '';
  if (!hash) return null;
  const hashParams = new URLSearchParams(hash);
  const portParam = parseInt(hashParams.get('port') || String(tabPort), 10);
  const nonce = String(hashParams.get('nonce') || '').trim();
  if (portParam !== tabPort || !NONCE_HEX_REGEX.test(nonce)) return null;
  return { port: tabPort, nonce };
}

function filterAndDedupeYtmCookies(rawCookies, nowSec) {
  if (!Array.isArray(rawCookies) || rawCookies.length === 0) return [];
  const deduped = new Map();
  for (const c of rawCookies) {
    if (!c || typeof c !== 'object') continue;
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    const value = typeof c.value === 'string' ? c.value : '';
    if (!name || !value.trim()) continue;
    if (!isHeaderSafeCookie(name, value)) continue;

    const rawExp = c.expirationDate;
    if (rawExp !== undefined && rawExp !== null && rawExp !== 0) {
      const exp = Number(rawExp);
      if (!Number.isFinite(exp) || exp <= nowSec) continue;
    }

    const rawDomain = String(c.domain || '').trim().toLowerCase();
    if (!isStrictYtmDomain(rawDomain)) continue;
    if (name.startsWith('__Secure-') && c.secure !== true) continue;

    const path = (typeof c.path === 'string' && c.path.startsWith('/')) ? c.path : '/';
    if (path !== '/' && path !== '/getAccountSwitcherEndpoint') continue;

    const dedupeKey = `${name}\0${rawDomain}\0${path}`;
    if (deduped.has(dedupeKey)) continue;

    deduped.set(dedupeKey, {
      name,
      value,
      domain: rawDomain,
      path,
      secure: c.secure === true,
      httpOnly: c.httpOnly === true,
      expirationDate: (c.expirationDate !== null && c.expirationDate !== undefined && Number.isFinite(Number(c.expirationDate)))
        ? Number(c.expirationDate)
        : null,
      hostOnly: c.hostOnly === true
    });
  }
  return Array.from(deduped.values());
}

function hasRequiredYtmCredentials(selectedCookies) {
  if (!Array.isArray(selectedCookies) || selectedCookies.length === 0) return false;
  const hasSapisid = selectedCookies.some((c) => (
    c.name === 'SAPISID' || c.name === '__Secure-1PAPISID' || c.name === '__Secure-3PAPISID'
  ));
  const hasSid = selectedCookies.some((c) => (
    c.name === 'SID' || c.name === '__Secure-3PSID'
  ));
  return hasSapisid && hasSid;
}

document.addEventListener('DOMContentLoaded', () => {
  const api = getExtensionApi();
  const serviceSelect = document.getElementById('service');
  const cookieNotice = document.getElementById('cookie-notice');
  const portInput = document.getElementById('port');
  const nonceInput = document.getElementById('nonce');
  const btnPair = document.getElementById('btn-pair');
  const missingActions = document.getElementById('missing-session-actions');
  const btnOpenLogin = document.getElementById('btn-open-login');
  const btnScanAgain = document.getElementById('btn-scan-again');
  const statusEl = document.getElementById('status');

  const YTM_OUTSIDE_HANDOFF_HINT = 'Open the Eclipse YouTube Music handoff tab in this browser, or enter the active pairing port and 64-hex nonce shown there.';

  function updateServiceUi() {
    const isExternal = serviceSelect.value === 'external_web';
    cookieNotice.style.display = isExternal ? 'block' : 'none';
    missingActions.style.display = 'none';
    if (!isExternal && !nonceInput.value.trim()) {
      showStatus(YTM_OUTSIDE_HANDOFF_HINT, 'warning');
    } else {
      showStatus('', '');
    }
  }

  serviceSelect.addEventListener('change', updateServiceUi);
  updateServiceUi();

  async function pingHello(port, nonce) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/extension/hello`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Eclipse-Nonce': nonce
        },
        body: JSON.stringify({ provider: 'youtube' })
      });
    } catch (_) {
      // Best-effort bridge presence ping; user can still click Connect directly.
    }
  }

  function detectActiveHandoffTab() {
    if (!api || !api.tabs || typeof api.tabs.query !== 'function') return;
    const applyTabList = (tabs) => {
      const activeTab = Array.isArray(tabs) ? tabs[0] : null;
      const parsed = activeTab && activeTab.url ? parseYtmHandoffTabUrl(activeTab.url) : null;
      if (!parsed) {
        if (serviceSelect.value === 'ytm' && !nonceInput.value.trim()) {
          showStatus(YTM_OUTSIDE_HANDOFF_HINT, 'warning');
        }
        return;
      }
      if (nonceInput.value === parsed.nonce && portInput.value === String(parsed.port)) return;
      serviceSelect.value = 'ytm';
      portInput.value = String(parsed.port);
      nonceInput.value = parsed.nonce;
      updateServiceUi();
      showStatus('Ready to connect YouTube Music with Eclipse.', 'loading');
      pingHello(parsed.port, parsed.nonce);
    };
    try {
      const queryResult = api.tabs.query({ active: true, currentWindow: true }, applyTabList);
      if (queryResult && typeof queryResult.then === 'function') {
        queryResult.then(applyTabList).catch(() => {});
      }
    } catch (_) {
      // Ignore unavailable tabs API.
    }
  }

  detectActiveHandoffTab();

  btnOpenLogin.addEventListener('click', () => {
    openExternalTab(api, EXTERNAL_WEB_ORIGIN);
  });

  btnScanAgain.addEventListener('click', () => {
    btnPair.click();
  });

  btnPair.addEventListener('click', async () => {
    const service = serviceSelect.value;
    const port = parseInt(portInput.value, 10);
    const nonce = nonceInput.value.trim();

    missingActions.style.display = 'none';

    if (!Number.isInteger(port) || port <= 1024 || port > 65535) {
      showStatus('Please enter a valid pairing port from Eclipse.', 'error');
      return;
    }
    if (service === 'external_web') {
      if (!nonce || nonce.length < 32) {
        showStatus('Please enter the one-time pairing nonce from Eclipse.', 'error');
        return;
      }
    } else if (!NONCE_HEX_REGEX.test(nonce)) {
      showStatus('Please enter the 64-character hex nonce from Eclipse.', 'error');
      return;
    }

    if (!hasPermissionsApi(api)) {
      showStatus('This browser does not support required extension permission APIs.', 'error');
      return;
    }

    // Call chrome.permissions.request synchronously inside click handler BEFORE any await
    const permissionRequest = service === 'external_web'
      ? { permissions: ['cookies'], origins: EXTERNAL_WEB_PERMISSION_ORIGINS }
      : { permissions: ['cookies'], origins: [LOOPBACK_ORIGIN_PATTERN] };

    const permissionPromise = api.permissions.request(permissionRequest);

    btnPair.disabled = true;
    showStatus('Requesting permissions...', 'loading');

    try {
      const granted = await permissionPromise;
      if (!granted) {
        showStatus('Required permissions were denied.', 'error');
        btnPair.disabled = false;
        return;
      }
      if (!hasCookiesApi(api)) {
        showStatus('Cookie API is unavailable in this browser.', 'error');
        btnPair.disabled = false;
        return;
      }

      if (service === 'external_web') {
        await handleExternalWebPairing(api, port, nonce);
      } else {
        await handleYtmPairing(api, port, nonce);
      }
    } catch (_) {
      showStatus('Could not reach Eclipse on this computer. Make sure sign-in is open.', 'error');
      btnPair.disabled = false;
    }
  });

  async function queryExternalWebCookies(extApi, usePartitionKey) {
    const collected = [];
    for (const url of EXTERNAL_WEB_COOKIE_URLS) {
      const query = { url, name: EXTERNAL_WEB_COOKIE_NAME };
      if (usePartitionKey) {
        query.partitionKey = { topLevelSite: 'https://spotify.com' };
      }
      try {
        const list = await extApi.cookies.getAll(query);
        if (Array.isArray(list)) {
          collected.push(...list);
        }
      } catch (_) {
        // Ignore unsupported partitionKey or individual origin query errors
      }
    }
    return collected;
  }

  function selectBestExternalWebCookie(rawCookies, nowSec) {
    if (!Array.isArray(rawCookies) || rawCookies.length === 0) return null;

    const seen = new Set();
    let matchedCookie = null;
    const priority = (cleanDomain) => {
      if (cleanDomain === 'open.spotify.com') return 3;
      if (cleanDomain === 'accounts.spotify.com') return 2;
      if (cleanDomain === 'spotify.com') return 1;
      return 0;
    };

    for (const c of rawCookies) {
      if (!c || c.name !== EXTERNAL_WEB_COOKIE_NAME || typeof c.value !== 'string' || !c.value) continue;
      if (!c.secure) continue;
      if (c.expirationDate && c.expirationDate <= nowSec) continue;
      if (!isStrictExternalWebDomain(c.domain)) continue;

      const normPath = (c.path && c.path.startsWith('/')) ? c.path : '/';
      const dedupeKey = `${c.name}|${c.domain}|${normPath}|${Boolean(c.hostOnly)}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const candidate = {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: normPath,
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        expirationDate: c.expirationDate || null,
        hostOnly: Boolean(c.hostOnly)
      };

      if (!matchedCookie) {
        matchedCookie = candidate;
      } else {
        const existingClean = String(matchedCookie.domain || '').replace(/^\./, '').toLowerCase();
        const currentClean = String(candidate.domain || '').replace(/^\./, '').toLowerCase();
        if (priority(currentClean) > priority(existingClean)) {
          matchedCookie = candidate;
        }
      }
    }

    return matchedCookie;
  }

  async function handleExternalWebPairing(extApi, port, nonce) {
    showStatus('Checking Spotify session...', 'loading');

    const now = Math.floor(Date.now() / 1000);
    const unpartitioned = await queryExternalWebCookies(extApi, false);
    let matchedCookie = selectBestExternalWebCookie(unpartitioned, now);

    if (!matchedCookie) {
      const partitioned = await queryExternalWebCookies(extApi, true);
      matchedCookie = selectBestExternalWebCookie(partitioned, now);
    }

    if (!matchedCookie) {
      showStatus('No active Spotify session found. Open open.spotify.com, sign in, then click Scan Again.', 'error');
      missingActions.style.display = 'block';
      btnPair.disabled = false;
      return;
    }

    await sendPairingPayload(port, nonce, {
      version: 1,
      target: 'EXTERNAL_WEB',
      cookies: [matchedCookie]
    });
  }

  async function handleYtmPairing(extApi, port, nonce) {
    showStatus('Checking YouTube Music session...', 'loading');

    const rawCookies = [];
    for (const domain of YTM_COOKIE_DOMAINS) {
      const cookies = await extApi.cookies.getAll({ domain });
      if (Array.isArray(cookies)) {
        rawCookies.push(...cookies);
      }
    }

    const now = Math.floor(Date.now() / 1000);
    const selectedCookies = filterAndDedupeYtmCookies(rawCookies, now);
    if (!hasRequiredYtmCredentials(selectedCookies)) {
      showStatus('No active YouTube Music sign-in found in this browser. Sign in to music.youtube.com first.', 'error');
      btnPair.disabled = false;
      return;
    }

    await sendPairingPayload(port, nonce, {
      provider: 'youtube',
      nonce,
      cookies: selectedCookies
    });
  }

  async function sendPairingPayload(port, nonce, payload) {
    showStatus('Connecting to Eclipse loopback service...', 'loading');

    const pairEndpoint = `http://127.0.0.1:${port}/api/extension/pair`;
    const response = await fetch(pairEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Eclipse-Nonce': nonce
      },
      body: JSON.stringify(payload)
    });

    const resJson = await response.json().catch(() => ({}));

    if (response.ok && (resJson.ok === true || resJson.success === true)) {
      showStatus('Session transferred to Eclipse! Verifying connection...', 'success');
      nonceInput.value = '';
      setTimeout(() => { window.close(); }, 1800);
      return;
    }

    const rawCode = typeof resJson.error === 'string'
      ? resJson.error
      : (typeof resJson.reason === 'string' ? resJson.reason : '');
    const safeMessage = Object.prototype.hasOwnProperty.call(SAFE_PAIRING_ERROR_MESSAGES, rawCode)
      ? SAFE_PAIRING_ERROR_MESSAGES[rawCode]
      : 'Pairing could not be completed. Restart sign-in from Eclipse.';
    showStatus(safeMessage, 'error');
    btnPair.disabled = false;
  }

  function showStatus(text, type) {
    statusEl.textContent = text;
    statusEl.className = type ? `status ${type}` : 'status';
  }
});

document.getElementById('btn-copy-diag')?.addEventListener('click', () => {
  const t = document.getElementById('diag-text');
  if (t && t.value) {
    navigator.clipboard.writeText(t.value).then(() => {
      const b = document.getElementById('btn-copy-diag');
      if (b) {
        b.textContent = 'Copied!';
        setTimeout(() => { b.textContent = 'Copy Diagnostic Info'; }, 2000);
      }
    });
  }
});
