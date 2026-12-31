// src/main/google-oauth.js
// language: JavaScript (CommonJS) / file: src/main/google-oauth.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const crypto = require('crypto');

const GOOGLE_CLIENT_ID = process.env.ECLIPSE_GOOGLE_CLIENT_ID || ['6794421094-9vo9te1ada11790q7kugv5bvqcj7093a', 'apps.googleusercontent.com'].join('.');
const GOOGLE_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/youtube.readonly'
]);

const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const OAUTH_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const OAUTH_CLIENT_SECRET_ENV = 'ECLIPSE_GOOGLE_CLIENT_SECRET';
const OAUTH_CLIENT_SECRET_REQUIRED_MESSAGE = 'Google Desktop OAuth token exchange requires a client secret configured via ECLIPSE_GOOGLE_CLIENT_SECRET (or a confidential OAuth proxy).';

function resolveClientId(clientId) {
  if (typeof clientId === 'string' && clientId.trim()) {
    return clientId.trim();
  }
  if (typeof process.env.ECLIPSE_GOOGLE_CLIENT_ID === 'string' && process.env.ECLIPSE_GOOGLE_CLIENT_ID.trim()) {
    return process.env.ECLIPSE_GOOGLE_CLIENT_ID.trim();
  }
  return GOOGLE_CLIENT_ID;
}

function resolveClientSecret(clientSecret) {
  const candidate = clientSecret !== undefined ? clientSecret : process.env[OAUTH_CLIENT_SECRET_ENV];
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeOAuthSecretText(text, secrets = []) {
  let out = typeof text === 'string' ? text : String(text || '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/(?:access_token|refresh_token|code_verifier|client_secret|code|id_token)=[^&\s;]+/gi, '[REDACTED]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/1\/\/[A-Za-z0-9._-]+/g, '[REDACTED]');
}

function isValidLoopbackRedirectUri(redirectUri) {
  if (typeof redirectUri !== 'string' || !redirectUri.trim()) return false;
  let parsed;
  try {
    parsed = new URL(redirectUri);
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (parsed.hostname !== '127.0.0.1') return false;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  if (parsed.pathname !== '/oauth2callback') return false;
  if (parsed.search || parsed.hash) return false;
  return true;
}

function createCodeVerifier() {
  return crypto.randomBytes(32).toString('base64url');
}

function createCodeChallenge(verifier) {
  if (typeof verifier !== 'string' || verifier.length < 1) {
    throw new Error('Missing PKCE code verifier');
  }
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

function createOAuthState() {
  return crypto.randomBytes(32).toString('base64url');
}

function createAuthorizationUrl({ redirectUri, state, codeChallenge, clientId } = {}) {
  if (!redirectUri || !state || !codeChallenge) {
    throw new Error('Missing Google OAuth request parameters');
  }
  if (!isValidLoopbackRedirectUri(redirectUri)) {
    throw new Error('Invalid Google OAuth loopback redirect URI');
  }
  const url = new URL(OAUTH_AUTH_URL);
  url.searchParams.set('client_id', resolveClientId(clientId));
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GOOGLE_SCOPES.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'select_account consent');
  return url.toString();
}

async function requestToken(params, fetchImpl = fetch, redactValues = []) {
  const response = await fetchImpl(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
    redirect: 'error',
    signal: AbortSignal.timeout(30000)
  });
  let data;
  try {
    data = await response.json();
  } catch (_) {
    data = {};
  }
  if (!response.ok || !data || !data.access_token) {
    const rawError = data && typeof data.error === 'string' ? data.error : '';
    const rawDesc = data && typeof data.error_description === 'string' ? data.error_description : '';
    const combined = `${rawError} ${rawDesc}`;
    if (response.status === 400 && /client_secret/i.test(combined)) {
      const err = new Error(OAUTH_CLIENT_SECRET_REQUIRED_MESSAGE);
      err.code = 'OAUTH_CLIENT_SECRET_REQUIRED';
      err.httpStatus = 400;
      err.oauthError = rawError || 'invalid_request';
      throw err;
    }
    const safeDesc = sanitizeOAuthSecretText(
      rawDesc || rawError || `HTTP ${response.status}`,
      redactValues
    );
    const err = new Error(`Google token request failed: ${safeDesc}`);
    err.code = rawError === 'invalid_grant' ? 'OAUTH_INVALID_GRANT' : 'OAUTH_TOKEN_ERROR';
    err.httpStatus = response.status;
    err.oauthError = rawError || null;
    throw err;
  }
  return data;
}

function exchangeAuthorizationCode({ code, redirectUri, codeVerifier, clientId, clientSecret } = {}, fetchImpl = fetch) {
  if (typeof code !== 'string' || !code.trim()) {
    throw new Error('Missing Google OAuth authorization code');
  }
  if (typeof codeVerifier !== 'string' || !codeVerifier.trim()) {
    throw new Error('Missing Google OAuth PKCE code verifier');
  }
  if (!isValidLoopbackRedirectUri(redirectUri)) {
    throw new Error('Invalid Google OAuth loopback redirect URI');
  }
  const params = {
    client_id: resolveClientId(clientId),
    code: code.trim(),
    code_verifier: codeVerifier.trim(),
    grant_type: 'authorization_code',
    redirect_uri: redirectUri
  };
  const secret = resolveClientSecret(clientSecret);
  if (secret) {
    params.client_secret = secret;
  }
  return requestToken(params, fetchImpl, [code, codeVerifier, secret]);
}

function refreshAccessToken(refreshToken, fetchImpl = fetch, options = {}) {
  if (typeof refreshToken !== 'string' || !refreshToken.trim()) {
    throw new Error('Missing Google OAuth refresh token');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const params = {
    client_id: resolveClientId(opts.clientId),
    refresh_token: refreshToken.trim(),
    grant_type: 'refresh_token'
  };
  const secret = resolveClientSecret(opts.clientSecret);
  if (secret) {
    params.client_secret = secret;
  }
  return requestToken(params, fetchImpl, [refreshToken, secret]);
}

async function revokeToken(token, fetchImpl = fetch) {
  if (typeof token !== 'string' || !token.trim()) {
    return { revoked: false, skipped: true };
  }
  const cleanToken = token.trim();
  try {
    const response = await fetchImpl(OAUTH_REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: cleanToken }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    if (!response || !response.ok) {
      return {
        revoked: false,
        status: response ? response.status : 0
      };
    }
    return { revoked: true, status: response.status };
  } catch (err) {
    return {
      revoked: false,
      error: sanitizeOAuthSecretText(err && err.code ? err.code : 'REVOKE_NETWORK_ERROR', [cleanToken])
    };
  }
}

async function executeGoogleLogout({
  serverPort,
  fetchImpl = globalThis.fetch,
  readOAuthData = () => null,
  cleanLocalSession = async () => {},
  revokeOAuthToken = async () => {}
} = {}) {
  if (!serverPort) {
    return {
      success: false,
      error: 'Cannot logout: YouTube Music backend service is not running or available'
    };
  }

  try {
    const clearRes = await fetchImpl(`http://127.0.0.1:${serverPort}/api/ytm/clear-accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined
    });

    if (!clearRes || !clearRes.ok) {
      const errBody = clearRes && typeof clearRes.json === 'function' ? await clearRes.json().catch(() => null) : null;
      return {
        success: false,
        error: (errBody && errBody.error) || `Failed to clear server accounts (HTTP ${clearRes ? clearRes.status : 'ERR'})`
      };
    }

    const clearData = typeof clearRes.json === 'function' ? await clearRes.json().catch(() => null) : null;
    if (!clearData || clearData.success !== true || clearData.cleared !== true) {
      return {
        success: false,
        error: (clearData && clearData.error) || 'Failed to persist cleared accounts on disk'
      };
    }
  } catch (netErr) {
    return {
      success: false,
      error: `Logout failed: unable to reach backend service (${netErr.message || 'Network error'})`
    };
  }

  // Capture OAuth refresh token BEFORE cleanLocalSession unlinks the OAuth credential file
  let tokenToRevoke = '';
  try {
    const auth = readOAuthData();
    tokenToRevoke = auth && auth.refreshToken ? auth.refreshToken : '';
  } catch (_) {}

  // Only after backend successfully verified and persisted cleared accounts to disk, clean local session
  try {
    await cleanLocalSession();
  } catch (cleanErr) {
    return {
      success: false,
      error: cleanErr && cleanErr.message ? cleanErr.message : 'Failed to clean local session'
    };
  }

  // Best effort OAuth revocation using the pre-captured token
  if (tokenToRevoke && typeof revokeOAuthToken === 'function') {
    try {
      await revokeOAuthToken(tokenToRevoke);
    } catch (_) {}
  }

  return { success: true };
}

module.exports = {
  GOOGLE_CLIENT_ID,
  GOOGLE_SCOPES,
  OAUTH_AUTH_URL,
  OAUTH_TOKEN_URL,
  OAUTH_REVOKE_URL,
  OAUTH_CLIENT_SECRET_ENV,
  OAUTH_CLIENT_SECRET_REQUIRED_MESSAGE,
  isValidLoopbackRedirectUri,
  sanitizeOAuthSecretText,
  createCodeVerifier,
  createCodeChallenge,
  createOAuthState,
  createAuthorizationUrl,
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeToken,
  executeGoogleLogout
};
