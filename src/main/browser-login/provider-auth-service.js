// src/main/browser-login/provider-auth-service.js
// language: JavaScript (CommonJS) / file: src/main/browser-login/provider-auth-service.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const crypto = require('crypto');
const {
  SessionLoginWindow,
  getProviderConfig,
  formatNetworkBlockedMessage,
  extractProviderCredentials
} = require('./session-login-window');
const { BrowserLoginFailure } = require('./browser-login-errors');

const SUPPORTED_PROVIDERS = Object.freeze(['youtube', 'spotify', 'soundcloud']);

const AuthState = Object.freeze({
  NOT_CONNECTED: 'NOT_CONNECTED',
  OPENING: 'OPENING',
  WAITING_FOR_USER: 'WAITING_FOR_USER',
  VERIFYING: 'VERIFYING',
  CONNECTED: 'CONNECTED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
  FAILED: 'FAILED',
  NETWORK_BLOCKED: 'NETWORK_BLOCKED'
});

const MAX_CANCELLED_OP_HISTORY = 256;
const DEFAULT_CONNECTED_CLOSE_DELAY_MS = 700;

function generateOperationId(provider) {
  return `${provider}_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
}

function normalizeProvider(provider) {
  return getProviderConfig(provider).id;
}

function sanitizeAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && raw.id.trim()
    ? raw.id.trim()
    : (typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : null);
  const displayName = typeof raw.displayName === 'string' && raw.displayName.trim()
    ? raw.displayName.trim()
    : (typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null);
  const avatarUrl = typeof raw.avatarUrl === 'string' && raw.avatarUrl.startsWith('https://')
    ? raw.avatarUrl
    : (typeof raw.avatar === 'string' && raw.avatar.startsWith('https://') ? raw.avatar : null);
  const handle = typeof raw.handle === 'string' && raw.handle.trim() ? raw.handle.trim() : null;
  return {
    id,
    displayName,
    avatarUrl,
    handle,
    expired: Boolean(raw.expired)
  };
}

function sanitizeAccountsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.map(sanitizeAccount).filter(Boolean);
}

function sanitizeCandidates(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.map((item, idx) => ({
    index: Number.isInteger(item && item.index) ? item.index : idx,
    displayName: item && typeof item.displayName === 'string' ? item.displayName.trim() : 'YouTube Account',
    handle: item && typeof item.handle === 'string' ? item.handle.trim() : null,
    avatarUrl: item && typeof item.avatarUrl === 'string' && item.avatarUrl.startsWith('https://')
      ? item.avatarUrl
      : null
  }));
}

function createInitialSlot(provider) {
  return {
    provider,
    state: AuthState.NOT_CONNECTED,
    operationId: null,
    connected: false,
    account: null,
    accounts: [],
    pendingBrandAccounts: false,
    pendingCandidates: [],
    errorCode: null,
    errorMessage: null,
    unreachable: false,
    lastVerifiedAt: null,
    updatedAt: Date.now(),
    // Internal runtime fields (never serialized by getStatus)
    _generation: 0,
    _active: null
  };
}

function sanitizeProviderStatus(slot) {
  return {
    provider: slot.provider,
    state: slot.state,
    operationId: slot.operationId,
    connected: slot.state === AuthState.CONNECTED && Boolean(slot.connected),
    account: slot.account ? { ...slot.account } : null,
    accounts: slot.accounts.map((a) => ({ ...a })),
    pendingBrandAccounts: Boolean(slot.pendingBrandAccounts),
    pendingCandidates: slot.pendingCandidates.map((c) => ({ ...c })),
    errorCode: slot.errorCode,
    errorMessage: slot.errorMessage,
    unreachable: Boolean(slot.unreachable),
    lastVerifiedAt: slot.lastVerifiedAt,
    updatedAt: slot.updatedAt
  };
}

function classifyAdapterError(err, providerDisplayName) {
  if (!err || typeof err !== 'object') {
    return { state: AuthState.FAILED, code: 'AUTH_FAILED', message: 'Sign-in failed. Please try again.', unreachable: false };
  }
  const code = typeof err.code === 'string' ? err.code : (typeof err.reason === 'string' ? err.reason : 'AUTH_FAILED');
  if (err.unreachable === true || code === 'NETWORK_BLOCKED' || code === 'ENOTFOUND' || code === 'ECONNREFUSED') {
    return {
      state: AuthState.NETWORK_BLOCKED,
      code: 'NETWORK_BLOCKED',
      message: typeof err.message === 'string' && err.message.trim()
        ? err.message.trim()
        : formatNetworkBlockedMessage(providerDisplayName),
      unreachable: true
    };
  }
  if (err.cancelled === true || code === 'LOGIN_WINDOW_CANCELLED' || code === 'LOGIN_WINDOW_CLOSED' || code === BrowserLoginFailure.PAIRING_CANCELLED) {
    return {
      state: AuthState.CANCELLED,
      code,
      message: 'Sign-in cancelled',
      unreachable: false
    };
  }
  if (code === 'EXPIRED' || code === 'SIGNED_OUT' || code === 'AUTH' || err.expired === true || err.status === 'EXPIRED') {
    return {
      state: AuthState.EXPIRED,
      code: 'EXPIRED',
      message: typeof err.message === 'string' && err.message.trim()
        ? err.message.trim()
        : `Your ${providerDisplayName} session has expired. Please sign in again.`,
      unreachable: false
    };
  }
  if (code === BrowserLoginFailure.ACCOUNT_PERSISTENCE_FAILED) {
    return {
      state: AuthState.FAILED,
      code: BrowserLoginFailure.ACCOUNT_PERSISTENCE_FAILED,
      message: 'Failed to save your encrypted account session.',
      unreachable: false
    };
  }
  return {
    state: AuthState.FAILED,
    code,
    message: typeof err.message === 'string' && err.message.trim()
      ? err.message.trim()
      : 'Sign-in failed. Please try again.',
    unreachable: false
  };
}

class ProviderAuthService {
  constructor(options = {}) {
    this.parentWindow = options.parentWindow || null;
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
    this.connectedCloseDelayMs = Number.isFinite(options.connectedCloseDelayMs) && options.connectedCloseDelayMs >= 0
      ? options.connectedCloseDelayMs
      : DEFAULT_CONNECTED_CLOSE_DELAY_MS;

    this._openPopup = typeof options.openPopup === 'function'
      ? options.openPopup
      : (provider, popupOpts) => new SessionLoginWindow({
        provider,
        parentWindow: this.parentWindow,
        keepOpenOnCapture: popupOpts.keepOpenOnCapture,
        onPhase: popupOpts.onPhase
      });

    this._adapters = {
      youtube: options.youtubeAdapter || null,
      spotify: options.spotifyAdapter || null,
      soundcloud: options.soundcloudAdapter || null
    };

    this._slots = {
      youtube: createInitialSlot('youtube'),
      spotify: createInitialSlot('spotify'),
      soundcloud: createInitialSlot('soundcloud')
    };

    this._cancelledOps = new Set();
    this._cancelledOrder = [];
    this._pendingTokens = new Map();
    this._disposed = false;
  }

  getStatus(provider) {
    const id = normalizeProvider(provider);
    return sanitizeProviderStatus(this._slots[id]);
  }

  getAllStatuses() {
    return {
      youtube: this.getStatus('youtube'),
      spotify: this.getStatus('spotify'),
      soundcloud: this.getStatus('soundcloud')
    };
  }

  async connect(provider, options = {}) {
    if (this._disposed) {
      throw new Error('ProviderAuthService has been disposed');
    }

    const id = normalizeProvider(provider);
    const config = getProviderConfig(id);
    const slot = this._slots[id];
    const replaceExisting = Boolean(options && options.replaceExisting);

    const requestedOpId = options && options.operationId !== undefined ? options.operationId : undefined;
    let operationId;
    if (requestedOpId === undefined) {
      operationId = generateOperationId(id);
    } else if (typeof requestedOpId === 'string' && requestedOpId.trim().length > 0) {
      operationId = requestedOpId.trim();
    } else {
      throw new TypeError('operationId must be a non-empty string');
    }

    if (this._cancelledOps.has(operationId)) {
      return {
        started: false,
        ignored: true,
        reason: 'OPERATION_CANCELLED',
        status: sanitizeProviderStatus(slot)
      };
    }

    // Prevent duplicate concurrent popups for the same provider.
    if (slot._active && !slot._active.cancelled) {
      if (!replaceExisting) {
        return {
          started: false,
          duplicate: true,
          operationId: slot._active.operationId,
          status: sanitizeProviderStatus(slot)
        };
      }
      this.cancel(id, slot._active.operationId);
    }

    const adapter = this._adapters[id];
    if (!adapter) {
      this._setSlotState(slot, {
        state: AuthState.FAILED,
        operationId,
        connected: false,
        errorCode: 'ADAPTER_UNAVAILABLE',
        errorMessage: `${config.displayName} authentication adapter is not configured.`,
        unreachable: false
      });
      return {
        started: false,
        errorCode: 'ADAPTER_UNAVAILABLE',
        status: sanitizeProviderStatus(slot)
      };
    }

    const generation = ++slot._generation;
    const activeCtx = {
      operationId,
      generation,
      popup: null,
      cancelled: false
    };
    slot._active = activeCtx;
    this._clearPendingForProvider(id);

    this._setSlotState(slot, {
      state: AuthState.OPENING,
      operationId,
      connected: false,
      pendingBrandAccounts: false,
      pendingCandidates: [],
      errorCode: null,
      errorMessage: null,
      unreachable: false
    });

    const onPhase = (phase, info) => {
      if (!this._isActiveOp(id, operationId, generation)) return;
      if (phase === 'WAITING_FOR_USER') {
        this._setSlotState(slot, {
          state: AuthState.WAITING_FOR_USER,
          operationId,
          connected: false,
          errorCode: null,
          errorMessage: null,
          unreachable: false
        });
      } else if (phase === 'NETWORK_BLOCKED') {
        this._setSlotState(slot, {
          state: AuthState.NETWORK_BLOCKED,
          operationId,
          connected: false,
          errorCode: 'NETWORK_BLOCKED',
          errorMessage: (info && typeof info.message === 'string' && info.message.trim())
            ? info.message.trim()
            : formatNetworkBlockedMessage(config.displayName),
          unreachable: true
        });
      }
    };

    let popup = null;
    try {
      const opened = this._openPopup(id, {
        operationId,
        keepOpenOnCapture: true,
        onPhase
      });

      let capturePromise;
      if (opened && typeof opened.open === 'function') {
        popup = opened;
        activeCtx.popup = popup;
        capturePromise = Promise.resolve(popup.open());
      } else {
        capturePromise = Promise.resolve(opened);
      }

      const rawCapture = await capturePromise;

      if (!this._isActiveOp(id, operationId, generation)) {
        this._safeClosePopup(popup);
        return {
          started: true,
          ignored: true,
          reason: 'OPERATION_SUPERSEDED',
          status: sanitizeProviderStatus(slot)
        };
      }

      // Defense in depth: re-validate cookies & strict domain rules before calling adapter.
      const validated = this._validateCapturePayload(id, rawCapture);
      if (!validated) {
        const isOAuth = id === 'youtube' && rawCapture && rawCapture.authMode === 'google_oauth_desktop';
        const code = isOAuth ? 'OAUTH_TOKEN_MISSING' : BrowserLoginFailure.COOKIE_FORMAT_INVALID;
        const msg = isOAuth
          ? 'Google authorization did not return a valid OAuth token.'
          : `${config.displayName} did not return a valid session cookie.`;
        this._safePopupCall(popup, 'setFailed', msg);
        this._clearActive(id, operationId, generation);
        this._setSlotState(slot, {
          state: AuthState.FAILED,
          operationId,
          connected: false,
          errorCode: code,
          errorMessage: msg,
          unreachable: false
        });
        this._safeClosePopup(popup);
        return {
          started: true,
          connected: false,
          errorCode: code,
          status: sanitizeProviderStatus(slot)
        };
      }

      this._setSlotState(slot, {
        state: AuthState.VERIFYING,
        operationId,
        connected: false,
        errorCode: null,
        errorMessage: null,
        unreachable: false
      });
      this._safePopupCall(popup, 'setVerifying', `Verifying your ${config.displayName} account...`);

      const adapterResult = await this._runAdapterVerifyAndPersist(adapter, validated, {
        provider: id,
        operationId
      }, generation);

      // Strict operationId fence after async verification & persistence!
      if (!this._isActiveOp(id, operationId, generation)) {
        this._safeClosePopup(popup);
        return {
          started: true,
          ignored: true,
          reason: 'OPERATION_SUPERSEDED',
          status: sanitizeProviderStatus(slot)
        };
      }

      // YouTube Brand Account selection flow.
      if (adapterResult && Array.isArray(adapterResult.pendingCandidates) && adapterResult.pendingCandidates.length > 0 && adapterResult.pendingToken) {
        const candidates = sanitizeCandidates(adapterResult.pendingCandidates);
        this._pendingTokens.set(adapterResult.pendingToken, {
          provider: id,
          operationId,
          generation
        });
        this._safeClosePopup(popup);
        this._setSlotState(slot, {
          state: AuthState.VERIFYING,
          operationId,
          connected: false,
          pendingBrandAccounts: true,
          pendingCandidates: candidates,
          errorCode: null,
          errorMessage: null,
          unreachable: false
        });
        return {
          started: true,
          connected: false,
          pendingBrandAccounts: true,
          pendingToken: adapterResult.pendingToken,
          candidates,
          status: sanitizeProviderStatus(slot)
        };
      }

      // Strict CONNECTED gate: adapter verification AND encrypted vault persistence MUST succeed.
      const account = sanitizeAccount(adapterResult && adapterResult.account);
      const persisted = Boolean(adapterResult && adapterResult.persisted === true);
      if (!account || !persisted) {
        const code = persisted ? 'ACCOUNT_PROFILE_UNAVAILABLE' : BrowserLoginFailure.ACCOUNT_PERSISTENCE_FAILED;
        const msg = persisted
          ? `Could not verify your ${config.displayName} account profile.`
          : 'Failed to save your encrypted account session.';
        this._safePopupCall(popup, 'setFailed', msg);
        this._clearActive(id, operationId, generation);
        this._setSlotState(slot, {
          state: AuthState.FAILED,
          operationId,
          connected: false,
          errorCode: code,
          errorMessage: msg,
          unreachable: false
        });
        this._safeClosePopup(popup);
        return {
          started: true,
          connected: false,
          errorCode: code,
          status: sanitizeProviderStatus(slot)
        };
      }

      const accounts = Array.isArray(adapterResult.accounts)
        ? sanitizeAccountsList(adapterResult.accounts)
        : this._mergeAccountList(slot.accounts, account);

      this._clearActive(id, operationId, generation);
      this._setSlotState(slot, {
        state: AuthState.CONNECTED,
        operationId,
        connected: true,
        account,
        accounts,
        pendingBrandAccounts: false,
        pendingCandidates: [],
        errorCode: null,
        errorMessage: null,
        unreachable: false,
        lastVerifiedAt: Date.now()
      });

      if (popup && typeof popup.setConnected === 'function') {
        await Promise.resolve(popup.setConnected(account, this.connectedCloseDelayMs)).catch(() => {});
      }

      return {
        started: true,
        connected: true,
        status: sanitizeProviderStatus(slot)
      };
    } catch (err) {
      this._safeClosePopup(popup);

      if (!this._isActiveOp(id, operationId, generation)) {
        return {
          started: true,
          ignored: true,
          reason: 'OPERATION_SUPERSEDED',
          status: sanitizeProviderStatus(slot)
        };
      }

      const classified = classifyAdapterError(err, config.displayName);
      this._clearActive(id, operationId, generation);
      this._setSlotState(slot, {
        state: classified.state,
        operationId,
        connected: false,
        pendingBrandAccounts: false,
        pendingCandidates: [],
        errorCode: classified.code,
        errorMessage: classified.message,
        unreachable: classified.unreachable
      });

      return {
        started: true,
        connected: false,
        cancelled: classified.state === AuthState.CANCELLED,
        unreachable: classified.unreachable,
        errorCode: classified.code,
        status: sanitizeProviderStatus(slot)
      };
    }
  }

  async confirmCandidate(pendingToken, candidateIndex) {
    if (this._disposed) {
      throw new Error('ProviderAuthService has been disposed');
    }
    if (typeof pendingToken !== 'string' || !pendingToken.trim()) {
      return { confirmed: false, ignored: true, reason: 'INVALID_PENDING_TOKEN' };
    }
    if (!Number.isInteger(candidateIndex) || candidateIndex < 0) {
      return { confirmed: false, ignored: true, reason: 'INVALID_CANDIDATE_INDEX' };
    }

    const entry = this._pendingTokens.get(pendingToken);
    if (!entry) {
      return { confirmed: false, ignored: true, reason: 'PENDING_TOKEN_NOT_FOUND' };
    }

    const { provider, operationId, generation } = entry;
    if (!this._isActiveOp(provider, operationId, generation)) {
      this._pendingTokens.delete(pendingToken);
      return { confirmed: false, ignored: true, reason: 'OPERATION_SUPERSEDED' };
    }

    const adapter = this._adapters[provider];
    const slot = this._slots[provider];
    const config = getProviderConfig(provider);
    if (!adapter || typeof adapter.confirmCandidate !== 'function') {
      this._pendingTokens.delete(pendingToken);
      this._clearActive(provider, operationId, generation);
      this._setSlotState(slot, {
        state: AuthState.FAILED,
        operationId,
        connected: false,
        pendingBrandAccounts: false,
        pendingCandidates: [],
        errorCode: 'CANDIDATE_CONFIRM_UNAVAILABLE',
        errorMessage: 'Account selection is not available.',
        unreachable: false
      });
      return { confirmed: false, status: sanitizeProviderStatus(slot) };
    }

    try {
      const result = await Promise.resolve(adapter.confirmCandidate(pendingToken, candidateIndex, { operationId }));
      this._pendingTokens.delete(pendingToken);

      if (!this._isActiveOp(provider, operationId, generation)) {
        return { confirmed: false, ignored: true, reason: 'OPERATION_SUPERSEDED' };
      }

      const account = sanitizeAccount(result && result.account);
      const persisted = Boolean(result && result.persisted === true);
      if (!account || !persisted) {
        this._clearActive(provider, operationId, generation);
        this._setSlotState(slot, {
          state: AuthState.FAILED,
          operationId,
          connected: false,
          pendingBrandAccounts: false,
          pendingCandidates: [],
          errorCode: persisted ? 'ACCOUNT_PROFILE_UNAVAILABLE' : BrowserLoginFailure.ACCOUNT_PERSISTENCE_FAILED,
          errorMessage: persisted
            ? `Could not verify the selected ${config.displayName} account.`
            : 'Failed to save your encrypted account session.',
          unreachable: false
        });
        return { confirmed: false, status: sanitizeProviderStatus(slot) };
      }

      const accounts = Array.isArray(result.accounts)
        ? sanitizeAccountsList(result.accounts)
        : this._mergeAccountList(slot.accounts, account);

      this._clearActive(provider, operationId, generation);
      this._setSlotState(slot, {
        state: AuthState.CONNECTED,
        operationId,
        connected: true,
        account,
        accounts,
        pendingBrandAccounts: false,
        pendingCandidates: [],
        errorCode: null,
        errorMessage: null,
        unreachable: false,
        lastVerifiedAt: Date.now()
      });

      return { confirmed: true, connected: true, status: sanitizeProviderStatus(slot) };
    } catch (err) {
      this._pendingTokens.delete(pendingToken);
      if (!this._isActiveOp(provider, operationId, generation)) {
        return { confirmed: false, ignored: true, reason: 'OPERATION_SUPERSEDED' };
      }
      const classified = classifyAdapterError(err, config.displayName);
      this._clearActive(provider, operationId, generation);
      this._setSlotState(slot, {
        state: classified.state,
        operationId,
        connected: false,
        pendingBrandAccounts: false,
        pendingCandidates: [],
        errorCode: classified.code,
        errorMessage: classified.message,
        unreachable: classified.unreachable
      });
      return { confirmed: false, status: sanitizeProviderStatus(slot) };
    }
  }

  cancel(provider, operationId) {
    const id = normalizeProvider(provider);
    const slot = this._slots[id];

    // Strict fence: missing, empty, or mismatched operationId NEVER mutates current state.
    if (typeof operationId !== 'string' || !operationId.trim()) {
      return {
        cancelled: false,
        ignored: true,
        reason: 'OPERATION_ID_MISSING',
        status: sanitizeProviderStatus(slot)
      };
    }

    const cleanOpId = operationId.trim();
    if (!slot._active || slot._active.operationId !== cleanOpId) {
      return {
        cancelled: false,
        ignored: true,
        reason: 'OPERATION_ID_MISMATCH',
        status: sanitizeProviderStatus(slot)
      };
    }

    const activeCtx = slot._active;
    activeCtx.cancelled = true;
    slot._active = null;
    slot._generation += 1;
    this._recordCancelledOp(cleanOpId);
    this._clearPendingForProvider(id);

    const popup = activeCtx.popup;
    activeCtx.popup = null;
    this._safePopupCall(popup, 'cancel', 'LOGIN_WINDOW_CANCELLED');

    const keepBlocked = slot.state === AuthState.NETWORK_BLOCKED;
    this._setSlotState(slot, {
      state: keepBlocked ? AuthState.NETWORK_BLOCKED : AuthState.CANCELLED,
      operationId: cleanOpId,
      connected: false,
      pendingBrandAccounts: false,
      pendingCandidates: [],
      errorCode: keepBlocked ? 'NETWORK_BLOCKED' : 'LOGIN_WINDOW_CANCELLED',
      errorMessage: keepBlocked ? slot.errorMessage : 'Sign-in cancelled',
      unreachable: keepBlocked
    });

    return {
      cancelled: true,
      status: sanitizeProviderStatus(slot)
    };
  }

  async disconnect(provider, accountId = null) {
    const id = normalizeProvider(provider);
    const slot = this._slots[id];
    const adapter = this._adapters[id];

    if (slot._active) {
      this.cancel(id, slot._active.operationId);
    }
    this._clearPendingForProvider(id);

    let remaining = slot.accounts;
    let activeAccount = null;

    if (adapter && typeof adapter.disconnect === 'function') {
      const res = await Promise.resolve(adapter.disconnect(accountId));
      if (res && Array.isArray(res.accounts)) {
        remaining = sanitizeAccountsList(res.accounts);
      } else if (accountId) {
        remaining = slot.accounts.filter((a) => a.id !== accountId);
      } else {
        remaining = [];
      }
      if (res && res.activeAccount) {
        activeAccount = sanitizeAccount(res.activeAccount);
      } else if (remaining.length > 0 && accountId && slot.account && slot.account.id !== accountId) {
        activeAccount = slot.account;
      }
    } else if (accountId) {
      remaining = slot.accounts.filter((a) => a.id !== accountId);
      if (slot.account && slot.account.id !== accountId) {
        activeAccount = slot.account;
      }
    } else {
      remaining = [];
    }

    const stillConnected = Boolean(activeAccount);
    this._setSlotState(slot, {
      state: stillConnected ? (activeAccount.expired ? AuthState.EXPIRED : AuthState.CONNECTED) : AuthState.NOT_CONNECTED,
      operationId: null,
      connected: stillConnected && !activeAccount.expired,
      account: activeAccount,
      accounts: remaining,
      pendingBrandAccounts: false,
      pendingCandidates: [],
      errorCode: null,
      errorMessage: null,
      unreachable: false
    });

    return sanitizeProviderStatus(slot);
  }

  async switchAccount(provider, accountId) {
    const id = normalizeProvider(provider);
    const slot = this._slots[id];
    const adapter = this._adapters[id];

    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new TypeError('accountId must be a non-empty string');
    }
    const cleanId = accountId.trim();
    if (!adapter || typeof adapter.switchAccount !== 'function') {
      throw new Error(`Account switching is not available for ${id}`);
    }

    const res = await Promise.resolve(adapter.switchAccount(cleanId));
    const account = sanitizeAccount(res && (res.account || res.activeAccount));
    if (!account) {
      throw new Error('Switched account profile unavailable');
    }
    const accounts = res && Array.isArray(res.accounts)
      ? sanitizeAccountsList(res.accounts)
      : this._mergeAccountList(slot.accounts, account);

    this._setSlotState(slot, {
      state: account.expired ? AuthState.EXPIRED : AuthState.CONNECTED,
      operationId: null,
      connected: !account.expired,
      account,
      accounts,
      pendingBrandAccounts: false,
      pendingCandidates: [],
      errorCode: account.expired ? 'EXPIRED' : null,
      errorMessage: null,
      unreachable: false,
      lastVerifiedAt: account.expired ? slot.lastVerifiedAt : Date.now()
    });

    return sanitizeProviderStatus(slot);
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._pendingTokens.clear();

    for (const id of SUPPORTED_PROVIDERS) {
      const slot = this._slots[id];
      if (slot._active) {
        const ctx = slot._active;
        ctx.cancelled = true;
        slot._active = null;
        slot._generation += 1;
        this._recordCancelledOp(ctx.operationId);
        this._safeClosePopup(ctx.popup);
      }
    }
  }

  async _runAdapterVerifyAndPersist(adapter, validated, ctx, generation) {
    if (typeof adapter.verifyAndPersist === 'function') {
      return Promise.resolve(adapter.verifyAndPersist(validated, ctx));
    }
    if (typeof adapter.verify !== 'function') {
      throw new Error('Adapter must implement verifyAndPersist() or verify()');
    }

    const verified = await Promise.resolve(adapter.verify(validated, ctx));
    if (verified && Array.isArray(verified.pendingCandidates) && verified.pendingCandidates.length > 0 && verified.pendingToken) {
      return verified;
    }
    if (!verified || verified.valid === false || !verified.account) {
      return { account: null, persisted: false };
    }

    if (typeof adapter.persist !== 'function') {
      return { account: verified.account, persisted: verified.persisted === true, accounts: verified.accounts };
    }

    if (!this._isActiveOp(ctx.provider, ctx.operationId, generation)) {
      return { account: null, persisted: false };
    }

    const persistedRes = await Promise.resolve(adapter.persist(verified, validated, ctx));
    return {
      account: (persistedRes && persistedRes.account) || verified.account,
      persisted: Boolean(persistedRes && (persistedRes === true || persistedRes.persisted === true || persistedRes.saved === true)),
      accounts: (persistedRes && persistedRes.accounts) || verified.accounts
    };
  }

  _validateCapturePayload(provider, rawCapture) {
    if (!rawCapture || typeof rawCapture !== 'object') return null;
    if (provider === 'youtube' && (rawCapture.authMode === 'google_oauth_desktop' || rawCapture.authMode === 'yt_tv_device_oauth')) {
      const tokens = rawCapture.tokens;
      if (!tokens || typeof tokens !== 'object' || typeof tokens.accessToken !== 'string' || !tokens.accessToken.trim()) {
        return null;
      }
      return {
        provider: 'youtube',
        authMode: rawCapture.authMode,
        tokens: {
          accessToken: tokens.accessToken.trim(),
          refreshToken: typeof tokens.refreshToken === 'string' && tokens.refreshToken.trim() ? tokens.refreshToken.trim() : null,
          expiresAt: Number.isFinite(tokens.expiresAt) ? tokens.expiresAt : null,
          scope: typeof tokens.scope === 'string' ? tokens.scope : null,
          tokenType: typeof tokens.tokenType === 'string' ? tokens.tokenType : 'Bearer'
        },
        capabilities: rawCapture.capabilities && typeof rawCapture.capabilities === 'object' ? { ...rawCapture.capabilities } : null,
        limitations: Array.isArray(rawCapture.limitations) ? rawCapture.limitations.slice() : []
      };
    }
    if (Array.isArray(rawCapture.cookies) && rawCapture.cookies.length > 0) {
      return extractProviderCredentials(provider, rawCapture.cookies);
    }
    return null;
  }

  _isActiveOp(provider, operationId, generation) {
    if (this._disposed) return false;
    if (typeof operationId !== 'string' || !operationId) return false;
    if (this._cancelledOps.has(operationId)) return false;
    const slot = this._slots[provider];
    if (!slot || !slot._active) return false;
    return (
      !slot._active.cancelled &&
      slot._active.operationId === operationId &&
      slot._active.generation === generation
    );
  }

  _clearActive(provider, operationId, generation) {
    const slot = this._slots[provider];
    if (!slot || !slot._active) return;
    if (slot._active.operationId === operationId && slot._active.generation === generation) {
      slot._active = null;
    }
  }

  _recordCancelledOp(operationId) {
    if (this._cancelledOps.has(operationId)) return;
    this._cancelledOps.add(operationId);
    this._cancelledOrder.push(operationId);
    if (this._cancelledOrder.length > MAX_CANCELLED_OP_HISTORY) {
      const oldest = this._cancelledOrder.shift();
      this._cancelledOps.delete(oldest);
    }
  }

  _clearPendingForProvider(provider) {
    for (const [token, meta] of this._pendingTokens.entries()) {
      if (meta.provider === provider) {
        this._pendingTokens.delete(token);
      }
    }
  }

  _mergeAccountList(existing, account) {
    if (!account || !account.id) return existing.slice();
    const next = existing.filter((a) => a.id !== account.id);
    next.unshift(account);
    return next;
  }

  _setSlotState(slot, patch) {
    Object.assign(slot, patch, { updatedAt: Date.now() });
    if (this.onStateChange && !this._disposed) {
      const snapshot = sanitizeProviderStatus(slot);
      try {
        this.onStateChange(snapshot);
      } catch (_) {}
    }
  }

  _safePopupCall(popup, method, ...args) {
    if (popup && typeof popup[method] === 'function') {
      try {
        const res = popup[method](...args);
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch (_) {}
    }
  }

  _safeClosePopup(popup) {
    if (!popup) return;
    if (typeof popup.close === 'function') {
      try { popup.close(); } catch (_) {}
    } else if (typeof popup.cancel === 'function') {
      try { popup.cancel('OPERATION_SUPERSEDED'); } catch (_) {}
    }
  }
}

module.exports = {
  ProviderAuthService,
  AuthState,
  SUPPORTED_PROVIDERS,
  sanitizeAccount,
  sanitizeProviderStatus
};
