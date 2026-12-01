// d:\Eclipse\eclipse-pc\src\server\ytm-sapisid-auth.js
// Pure SAPISIDHASH / SAPISID1PHASH / SAPISID3PHASH authorization helper.
'use strict';

const crypto = require('crypto');

const DEFAULT_ORIGIN = 'https://music.youtube.com';

const COOKIE_SCHEME_ORDER = [
  ['SAPISID', 'SAPISIDHASH'],
  ['__Secure-1PAPISID', 'SAPISID1PHASH'],
  ['__Secure-3PAPISID', 'SAPISID3PHASH'],
];

/**
 * Parses a Cookie header string into a name -> value map without mutating values.
 * Handles extra whitespace, multiple '=' in cookie values, and unrelated cookies.
 */
function parseCookieHeader(cookieHeader) {
  const cookies = Object.create(null);
  if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) {
    return cookies;
  }
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const name = pair.slice(0, idx).trim();
    if (!name) continue;
    const value = pair.slice(idx + 1).trim();
    if (value && !(name in cookies)) {
      cookies[name] = value;
    }
  }
  return cookies;
}

function resolveTimestamp(timestamp) {
  if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
    return Math.floor(timestamp);
  }
  return Math.floor(Date.now() / 1000);
}

function computeSapisidDigest(cookieValue, origin, timestamp) {
  const hash = crypto
    .createHash('sha1')
    .update(`${timestamp} ${cookieValue} ${origin}`)
    .digest('hex');
  return `${timestamp}_${hash}`;
}

/**
 * Builds an Authorization header value from a Cookie header string (or parsed cookie map).
 * Emits all present schemes in deterministic order:
 *   SAPISID -> SAPISIDHASH
 *   __Secure-1PAPISID -> SAPISID1PHASH
 *   __Secure-3PAPISID -> SAPISID3PHASH
 * Returns { authenticated: false, authorization: null, schemes: [], timestamp } when unauthenticated.
 */
function buildSapisidAuthorization(cookieInput, options = {}) {
  const origin = typeof options.origin === 'string' && options.origin.trim()
    ? options.origin.trim()
    : DEFAULT_ORIGIN;
  const timestamp = resolveTimestamp(options.timestamp);

  let cookies;
  if (typeof cookieInput === 'string') {
    cookies = parseCookieHeader(cookieInput);
  } else if (cookieInput && typeof cookieInput === 'object') {
    cookies = cookieInput;
  } else {
    cookies = Object.create(null);
  }

  const entries = [];
  const schemes = [];

  for (const [cookieName, scheme] of COOKIE_SCHEME_ORDER) {
    const rawVal = cookies[cookieName];
    if (typeof rawVal !== 'string') continue;
    const val = rawVal.trim();
    if (!val) continue;
    entries.push(`${scheme} ${computeSapisidDigest(val, origin, timestamp)}`);
    schemes.push(scheme);
  }

  if (entries.length === 0) {
    return {
      authenticated: false,
      authorization: null,
      schemes: [],
      timestamp,
    };
  }

  return {
    authenticated: true,
    authorization: entries.join(' '),
    schemes,
    timestamp,
  };
}

function buildSapisidAuthorizationHeader(cookieInput, options = {}) {
  return buildSapisidAuthorization(cookieInput, options).authorization;
}

module.exports = {
  DEFAULT_ORIGIN,
  COOKIE_SCHEME_ORDER,
  parseCookieHeader,
  computeSapisidDigest,
  buildSapisidAuthorization,
  buildSapisidAuthorizationHeader,
};
