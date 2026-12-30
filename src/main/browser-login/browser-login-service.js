'use strict';

const crypto = require('crypto');
const {
  BrowserLoginTarget,
  DEFAULT_TRUSTED_CHROME_EXTENSION_ID,
  resolveTargetHost,
  resolveSystemBrowserTargetUrl
} = require('./browser-login-targets');
const { BrowserProfileRepository } = require('./browser-profile-repository');
const { readGeckoCookies } = require('./browser-cookie-reader');
const { BrowserPairingServer } = require('./browser-pairing-server');
const { buildCookieHeader, buildNetscapeJar, extractSapisidCredential } = require('./browser-cookie-record');
const { BrowserLoginFailure, BrowserLoginException } = require('./browser-login-errors');

function createOperationId() {
  return `op_${crypto.randomBytes(12).toString('hex')}`;
}

function sanitizePublicProfile(profile, fallbackTarget) {
  const browser = String((profile && profile.browser) || 'Unknown');
  const profileName = String((profile && (profile.profileName || profile.displayName)) || 'Default');
  const displayName = String((profile && (profile.displayName || profileName)) || 'Default');
  const label = String((profile && profile.label) || `${browser} (${displayName})`);
  return {
    profileId: String(profile.profileId),
    target: (profile && profile.target) || fallbackTarget,
    browser,
    type: String((profile && profile.type) || 'unknown'),
    profileName,
    displayName,
    label,
    isDefault: Boolean(profile && profile.isDefault),
    requiresExtension: Boolean(profile && profile.requiresExtension),
    status: profile && profile.status
  };
}

function buildRequestSignal(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  return timeoutSignal;
}

class BrowserLoginService {
  constructor({
    ytmAuthUrl,
    isPackaged = false,
    allowedExtensionIds,
    allowNullOriginInDev = true,
    profileRepository
  } = {}) {
    this.ytmAuthUrl = ytmAuthUrl || 'http://127.0.0.1:38472/api/ytm/intercept-cookie';
    this.isPackaged = Boolean(isPackaged);
    this.allowNullOriginInDev = allowNullOriginInDev !== false;
    if (Array.isArray(allowedExtensionIds)) {
      this.allowedExtensionIds = allowedExtensionIds
        .map((id) => String(id).trim().toLowerCase())
        .filter(Boolean);
    } else if (this.isPackaged) {
      this.allowedExtensionIds = [DEFAULT_TRUSTED_CHROME_EXTENSION_ID];
    } else {
      this.allowedExtensionIds = [];
    }
    this.profileRepository = profileRepository || new BrowserProfileRepository();
    this.activePairingServer = null;
    this._generation = 0;
    this._activeOperationId = null;
  }

  getSystemBrowserTargetUrl(target = BrowserLoginTarget.YOUTUBE) {
    return resolveSystemBrowserTargetUrl(target);
  }

  async getProfiles(target = BrowserLoginTarget.YOUTUBE) {
    resolveTargetHost(target);
    const profiles = await this.profileRepository.refreshProfiles(target);
    if (!Array.isArray(profiles)) return [];
    return profiles
      .filter((p) => p && typeof p.profileId === 'string' && p.profileId.trim().length > 0)
      .map((p) => sanitizePublicProfile(p, target));
  }

  async startPairingSession(onSuccess, onError, options = {}) {
    const gen = ++this._generation;
    const operationId = (options && typeof options.operationId === 'string' && options.operationId.trim())
      ? options.operationId.trim()
      : createOperationId();
    this._activeOperationId = operationId;

    this.profileRepository.cancelImport();
    if (this.activePairingServer) {
      this.activePairingServer.close(BrowserLoginFailure.PAIRING_CANCELLED);
      this.activePairingServer = null;
    }

    const server = new BrowserPairingServer({
      target: BrowserLoginTarget.YOUTUBE,
      isPackaged: this.isPackaged,
      allowedExtensionIds: this.allowedExtensionIds,
      allowNullOriginInDev: this.allowNullOriginInDev,
      timeoutMs: options && options.timeoutMs,
      operationId,
      onCookiesReceived: async (cookieRecords) => {
        if (gen !== this._generation) {
          throw new BrowserLoginException(BrowserLoginFailure.PAIRING_CANCELLED, 'Pairing session superseded');
        }
        try {
          const authResult = await this.authenticateWithRecords(cookieRecords);
          if (gen !== this._generation) {
            throw new BrowserLoginException(BrowserLoginFailure.PAIRING_CANCELLED, 'Pairing session superseded');
          }
          const resultWithOp = { ...authResult, operationId };
          if (typeof onSuccess === 'function') onSuccess(resultWithOp);
          return resultWithOp;
        } catch (err) {
          if (gen === this._generation && typeof onError === 'function') {
            onError(err);
          }
          throw err;
        }
      }
    });

    this.activePairingServer = server;
    try {
      const sessionInfo = await server.start();
      if (gen !== this._generation) {
        server.close(BrowserLoginFailure.PAIRING_CANCELLED);
        throw new BrowserLoginException(BrowserLoginFailure.PAIRING_CANCELLED, 'Pairing session superseded');
      }
      return { ...sessionInfo, operationId };
    } catch (err) {
      if (this.activePairingServer === server) {
        this.activePairingServer = null;
      }
      if (this._activeOperationId === operationId) {
        this._activeOperationId = null;
      }
      throw err;
    }
  }

  cancelPairingSession(operationId) {
    if (operationId && this._activeOperationId && operationId !== this._activeOperationId) {
      return false;
    }
    this._generation += 1;
    this._activeOperationId = null;
    if (this.activePairingServer) {
      this.activePairingServer.close(BrowserLoginFailure.PAIRING_CANCELLED);
      this.activePairingServer = null;
    }
    return true;
  }

  cancelImport(operationId) {
    const cancelled = this.profileRepository.cancelImport(operationId);
    if (cancelled) {
      this._generation += 1;
      if (!operationId || this._activeOperationId === operationId) {
        this._activeOperationId = null;
      }
    }
    return cancelled;
  }

  async importFromProfileId(profileId, { target = BrowserLoginTarget.YOUTUBE, operationId } = {}) {
    if (profileId && typeof profileId === 'object') {
      throw new BrowserLoginException(
        BrowserLoginFailure.INVALID_DATA,
        'Raw profile objects and profilePath values are not accepted; pass an opaque profileId string'
      );
    }
    if (typeof profileId !== 'string' || !profileId.trim()) {
      throw new BrowserLoginException(
        BrowserLoginFailure.INVALID_DATA,
        'profileId must be a non-empty opaque string'
      );
    }
    resolveTargetHost(target);
    if (target !== BrowserLoginTarget.YOUTUBE) {
      throw new BrowserLoginException(
        BrowserLoginFailure.INVALID_DATA,
        `BrowserLoginService only supports ${BrowserLoginTarget.YOUTUBE} imports`
      );
    }

    let importGen = null;
    let importOpId = null;
    let repoResult;
    try {
      repoResult = await this.profileRepository.importSelectedProfile(
        profileId,
        target,
        async (internalProfile, ctx) => {
          if (internalProfile.type !== 'gecko' || internalProfile.requiresExtension) {
            throw new BrowserLoginException(
              BrowserLoginFailure.UNSUPPORTED_ENCRYPTION,
              'This browser requires Eclipse Connect extension pairing'
            );
          }
          if (typeof internalProfile.profilePath !== 'string' || !internalProfile.profilePath.trim()) {
            throw new BrowserLoginException(
              BrowserLoginFailure.NO_BROWSER_PROFILES,
              'Selected browser profile has no readable cookie store'
            );
          }

          importGen = ++this._generation;
          importOpId = ctx.operationId;
          this._activeOperationId = ctx.operationId;
          if (this.activePairingServer) {
            this.activePairingServer.close(BrowserLoginFailure.PAIRING_CANCELLED);
            this.activePairingServer = null;
          }

          const records = await readGeckoCookies(internalProfile.profilePath, target);
          if (ctx.signal.aborted || importGen !== this._generation) {
            return { success: false, cancelled: true };
          }
          ctx.setVerifying();
          const authResult = await this.authenticateWithRecords(records, { signal: ctx.signal });
          if (ctx.signal.aborted || importGen !== this._generation) {
            return { success: false, cancelled: true };
          }
          return authResult;
        },
        { operationId }
      );
    } finally {
      if (importOpId && this._activeOperationId === importOpId) {
        this._activeOperationId = null;
      }
    }

    if (importGen !== null && this._generation !== importGen && repoResult.connected) {
      return {
        operationId: repoResult.operationId,
        profileId: repoResult.profileId,
        target: repoResult.target,
        status: 'CANCELLED',
        connected: false,
        success: false,
        account: null
      };
    }

    return {
      ...repoResult,
      success: Boolean(repoResult.connected)
    };
  }

  /**
   * @internal Direct filesystem path import for internal/test use only.
   * NEVER wire this method to IPC handlers — use importFromProfileId() instead.
   */
  async importFromGeckoProfile(profilePath) {
    const records = await readGeckoCookies(profilePath);
    return await this.authenticateWithRecords(records);
  }

  async authenticateWithRecords(cookieRecords, options = {}) {
    const targetHost = resolveTargetHost(BrowserLoginTarget.YOUTUBE);
    const endpointPath = '/getAccountSwitcherEndpoint';
    const cookieHeader = buildCookieHeader(cookieRecords, targetHost, endpointPath);
    const netscapeJar = buildNetscapeJar(cookieRecords, targetHost);
    const sapisidCredential = extractSapisidCredential(cookieRecords, targetHost, endpointPath);

    const hasSessionCookie = Boolean(cookieHeader && (cookieHeader.includes('SAPISID') || cookieHeader.includes('__Secure-1PAPISID') || cookieHeader.includes('__Secure-3PAPISID') || cookieHeader.includes('LOGIN_INFO')));
    if (!sapisidCredential && !hasSessionCookie) {
      throw new BrowserLoginException(BrowserLoginFailure.NO_YOUTUBE_COOKIES, 'No valid YouTube Music login cookies found in payload');
    }
    if (!sapisidCredential && cookieHeader && cookieHeader.includes('LOGIN_INFO')) {
      throw new BrowserLoginException(
        BrowserLoginFailure.NO_YOUTUBE_COOKIES,
        'Found LOGIN_INFO session cookie, but missing SAPISID, __Secure-1PAPISID, or __Secure-3PAPISID credential required to sign SAPISIDHASH'
      );
    }

    // Call backend InnerTube verifier
    let res;
    try {
      res = await fetch(this.ytmAuthUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookie: cookieHeader, netscapeJar, sapisidCredential }),
        signal: buildRequestSignal(20000, options && options.signal)
      });
    } catch (err) {
      throw new BrowserLoginException(BrowserLoginFailure.SESSION_REJECTED, `Network error contacting YTM backend: ${err.message}`);
    }

    // Read the response body exactly once
    let responseText = '';
    try {
      responseText = await res.text();
    } catch (readErr) {
      throw new BrowserLoginException(BrowserLoginFailure.SESSION_REJECTED, `Failed to read YTM verification response: ${readErr.message}`);
    }

    let data = null;
    try {
      data = JSON.parse(responseText);
    } catch (_) {
      data = { error: responseText };
    }

    if (!res.ok) {
      const code = data?.code || ('HTTP_' + res.status);
      const stage = data?.stage ? ' [stage: ' + data.stage + ']' : '';
      const safeError = data?.error ? String(data.error).replace(/(?:SAPISID|__Secure-1PAPISID|__Secure-3PAPISID|SID|SSID)=[^;\s]+/gi, '[REDACTED]') : ('HTTP ' + res.status);
      const details = {
        code,
        stage: data?.stage || 'unknown',
        pendingToken: data?.pendingToken || null,
        candidates: data?.candidates || null,
        upstreamStatus: data?.upstreamStatus || res.status,
        upstreamDiagnostic: data?.upstreamDiagnostic || null,
        diagnosticReadError: data?.diagnosticReadError || null,
        requestFingerprint: data?.requestFingerprint || null,
        fallbackError: data?.fallbackError || null
      };
      throw new BrowserLoginException(
        BrowserLoginFailure.SESSION_REJECTED,
        'YTM verification rejected (' + code + stage + '): ' + safeError,
        details
      );
    }

    if (!data || !data.success || !data.account) {
      throw new BrowserLoginException(
        BrowserLoginFailure.ACCOUNT_PROFILE_UNAVAILABLE,
        (data && data.error) || 'Could not verify YouTube Music account profile'
      );
    }

    return {
      success: true,
      account: {
        id: data.account.id,
        name: data.account.name || 'YouTube User',
        handle: data.account.handle || '',
        avatarUrl: data.account.avatarUrl || '',
        pageId: data.account.pageId || null,
        authUser: data.account.authUser ?? 0,
        identityType: data.account.identityType || (data.account.pageId ? 'brand_channel' : 'google_account'),
        candidates: data.account.candidates || []
      }
    };
  }
}

module.exports = {
  BrowserLoginService
};
