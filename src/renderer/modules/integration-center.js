// src/renderer/modules/integration-center.js
// JavaScript (Browser ES2020) / src/renderer/modules/integration-center.js / Electron Renderer / Eclipse PC
(function initUnifiedIntegrationCenter() {
  'use strict';

  const STATES = Object.freeze({
    DISCONNECTED: 'DISCONNECTED',
    CONFIG_REQUIRED: 'CONFIG_REQUIRED',
    READY: 'READY',
    OPENING_BROWSER: 'OPENING_BROWSER',
    WAITING_FOR_USER: 'WAITING_FOR_USER',
    WAITING_FOR_CALLBACK: 'WAITING_FOR_CALLBACK',
    PAIRING: 'PAIRING',
    VERIFYING: 'VERIFYING',
    CONNECTED: 'CONNECTED',
    REAUTH_REQUIRED: 'REAUTH_REQUIRED',
    CANCELLED: 'CANCELLED',
    ERROR: 'ERROR'
  });

  const VALID_STATES = new Set(Object.values(STATES));
  const PROVIDERS = ['youtube', 'spotify', 'soundcloud'];
  const SPOTIFY_CLIENT_ID_RE = /^[a-f0-9]{32}$/i;
  const SOUNDCLOUD_BLOCKED_DEFAULT_MSG =
    'SoundCloud account login requires an Eclipse OAuth broker server because SoundCloud requires a confidential client secret for token exchange and refresh.';
  const SPOTIFY_LEGACY_REAUTH_MSG =
    'Legacy web session preserved — reconnect with official Spotify OAuth or disconnect';
  const SPOTIFY_REDIRECT_HINT = 'http://127.0.0.1:<ephemeral-port>/callback';
  const MAX_CANCELLED_OP_HISTORY = 40;

  let opCounter = 0;
  let listenersAttached = false;
  let initialized = false;
  let unsubscribers = [];
  let activeProvider = 'youtube';
  let previouslyFocusedEl = null;
  let ytmPairingTimer = null;
  let ytmPairingExpiresAt = 0;
  let ytmExportedPath = '';
  let ytmCandidatesToken = '';
  let ytmProfilesFetchSeq = 0;
  let spClientIdDirty = false;

  const cancelledOpIds = new Set();

  function rememberCancelledOp(opId) {
    if (!opId) return;
    cancelledOpIds.add(String(opId));
    if (cancelledOpIds.size > MAX_CANCELLED_OP_HISTORY) {
      const oldest = cancelledOpIds.values().next().value;
      cancelledOpIds.delete(oldest);
    }
  }

  function createOperationId(provider) {
    opCounter += 1;
    const rand = Math.random().toString(16).slice(2, 8);
    return `${provider}-${Date.now()}-${opCounter}-${rand}`;
  }

  function createProviderModel(defaultState) {
    return {
      state: defaultState,
      connected: false,
      configured: false,
      operationId: null,
      statusFetchSeq: 0,
      account: null,
      message: '',
      error: '',
      errorCode: '',
      reauthRequired: false,
      legacyWebSessionPreserved: false,
      googleDataOAuth: null,
      clientIdConfigured: false,
      redirectUriHint: SPOTIFY_REDIRECT_HINT,
      brokerMessage: SOUNDCLOUD_BLOCKED_DEFAULT_MSG,
      busy: false,
      inMemoryOnly: false,
      storageWarning: ''
    };
  }

  const models = {
    youtube: createProviderModel(STATES.DISCONNECTED),
    spotify: createProviderModel(STATES.CONFIG_REQUIRED),
    soundcloud: createProviderModel(STATES.CONFIG_REQUIRED)
  };

  function getApi() {
    return window.electronAPI || window.eclipseAPI || null;
  }

  function tr(key, fallback) {
    if (typeof window.t === 'function') {
      const out = window.t(key);
      if (out && typeof out === 'string') return out;
    }
    return fallback !== undefined ? fallback : key;
  }

  function notifyToast(msg, kind) {
    if (typeof window.showToast === 'function' && msg) {
      window.showToast(msg, kind || 'info');
    }
  }

  function setHidden(el, hidden) {
    if (!el) return;
    el.classList.toggle('hidden', Boolean(hidden));
  }

  function setText(el, value) {
    if (!el) return;
    el.textContent = value == null ? '' : String(value);
  }

  function getStateLabel(state) {
    switch (state) {
      case STATES.DISCONNECTED: return 'Not connected';
      case STATES.CONFIG_REQUIRED: return 'Setup required';
      case STATES.READY: return 'Ready';
      case STATES.OPENING_BROWSER: return 'Opening browser';
      case STATES.WAITING_FOR_USER: return 'Waiting for sign-in';
      case STATES.WAITING_FOR_CALLBACK: return 'Waiting for callback';
      case STATES.PAIRING: return 'Pairing';
      case STATES.VERIFYING: return 'Verifying';
      case STATES.CONNECTED: return 'Connected';
      case STATES.REAUTH_REQUIRED: return 'Reconnect required';
      case STATES.CANCELLED: return 'Cancelled';
      case STATES.ERROR: return 'Error';
      default: return 'Not connected';
    }
  }

  function getStateTone(state) {
    switch (state) {
      case STATES.CONNECTED: return 'connected';
      case STATES.READY: return 'ready';
      case STATES.OPENING_BROWSER:
      case STATES.WAITING_FOR_USER:
      case STATES.WAITING_FOR_CALLBACK:
      case STATES.PAIRING:
      case STATES.VERIFYING:
        return 'pending';
      case STATES.REAUTH_REQUIRED:
      case STATES.CONFIG_REQUIRED:
        return 'warning';
      case STATES.ERROR:
        return 'error';
      case STATES.CANCELLED:
      case STATES.DISCONNECTED:
      default:
        return 'idle';
    }
  }

  function isActiveFlowState(state) {
    return (
      state === STATES.OPENING_BROWSER ||
      state === STATES.WAITING_FOR_USER ||
      state === STATES.WAITING_FOR_CALLBACK ||
      state === STATES.PAIRING ||
      state === STATES.VERIFYING
    );
  }

  function normalizeState(rawState, fallback) {
    const upper = typeof rawState === 'string' ? rawState.trim().toUpperCase() : '';
    if (VALID_STATES.has(upper)) return upper;
    if (upper === 'BLOCKED_CONFIG') return STATES.CONFIG_REQUIRED;
    if (upper === 'NOT_CONFIGURED') return STATES.CONFIG_REQUIRED;
    if (upper === 'UNPAIRED') return STATES.DISCONNECTED;
    if (upper === 'READY_CONNECTED') return STATES.CONNECTED;
    if (upper === 'SIGNING_IN') return STATES.WAITING_FOR_CALLBACK;
    if (upper === 'EXPIRED') return STATES.REAUTH_REQUIRED;
    if (upper === 'CANCELED') return STATES.CANCELLED;
    return fallback || STATES.DISCONNECTED;
  }

  function sanitizeAccount(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const displayName =
      (typeof raw.displayName === 'string' && raw.displayName.trim()) ||
      (typeof raw.name === 'string' && raw.name.trim()) ||
      (typeof raw.username === 'string' && raw.username.trim()) ||
      (typeof raw.handle === 'string' && raw.handle.trim()) ||
      (typeof raw.email === 'string' && raw.email.trim()) ||
      '';
    const sub =
      (typeof raw.email === 'string' && raw.email.trim() && raw.email.trim() !== displayName ? raw.email.trim() : '') ||
      (typeof raw.handle === 'string' && raw.handle.trim() && raw.handle.trim() !== displayName ? raw.handle.trim() : '') ||
      (typeof raw.id === 'string' && raw.id.trim() ? '' : '');
    const avatarUrl =
      (typeof raw.avatarUrl === 'string' && /^https?:\/\//i.test(raw.avatarUrl) ? raw.avatarUrl : '') ||
      (typeof raw.avatar === 'string' && /^https?:\/\//i.test(raw.avatar) ? raw.avatar : '') ||
      '';
    if (!displayName && !sub && !avatarUrl) return null;
    return {
      displayName: displayName || 'Connected account',
      sub,
      avatarUrl
    };
  }

  function getEl(id) {
    return document.getElementById(id);
  }

  function dom() {
    return {
      dialog: getEl('integration-center-dialog'),
      btnClose: getEl('ic-btn-close'),
      btnRefreshAll: getEl('ic-refresh-all'),
      tabsBar: getEl('ic-tabs'),
      tabYoutube: getEl('ic-tab-youtube'),
      tabSpotify: getEl('ic-tab-spotify'),
      tabSoundcloud: getEl('ic-tab-soundcloud'),
      paneYoutube: getEl('ic-pane-youtube'),
      paneSpotify: getEl('ic-pane-spotify'),
      paneSoundcloud: getEl('ic-pane-soundcloud'),
      tabDotYoutube: getEl('ic-tab-dot-youtube'),
      tabDotSpotify: getEl('ic-tab-dot-spotify'),
      tabDotSoundcloud: getEl('ic-tab-dot-soundcloud'),

      // Settings cards
      settingsYtmStatus: getEl('settings-ytm-account-status'),
      settingsYtmBtn: getEl('btn-settings-connect-ytm'),
      settingsSpStatus: getEl('settings-spotify-account-status'),
      settingsSpBtn: getEl('btn-open-external-session'),
      settingsScStatus: getEl('settings-soundcloud-account-status'),
      settingsScBtn: getEl('btn-settings-connect-soundcloud'),

      // YouTube Music
      ytmBadge: getEl('ic-ytm-state-badge'),
      ytmGoogleOauthBadge: getEl('ic-ytm-google-oauth-badge'),
      ytmAccountBox: getEl('ic-ytm-account-box'),
      ytmAccountName: getEl('ic-ytm-account-name'),
      ytmAccountMeta: getEl('ic-ytm-account-meta'),
      ytmOpenBrowser: getEl('ic-ytm-open-browser'),
      ytmStartPairing: getEl('ic-ytm-start-pairing'),
      ytmCancelPairing: getEl('ic-ytm-cancel-pairing'),
      ytmExportExt: getEl('ic-ytm-export-ext'),
      ytmRevealExt: getEl('ic-ytm-reveal-ext'),
      ytmOpenChromeExt: getEl('ic-ytm-open-chrome-ext'),
      ytmOpenEdgeExt: getEl('ic-ytm-open-edge-ext'),
      ytmOpenBraveExt: getEl('ic-ytm-open-brave-ext'),
      ytmPairingInfo: getEl('ic-ytm-pairing-info'),
      ytmPairingPort: getEl('ic-ytm-pairing-port'),
      ytmPairingNonce: getEl('ic-ytm-pairing-nonce'),
      ytmPairingCountdown: getEl('ic-ytm-pairing-countdown'),
      ytmCopyPort: getEl('ic-ytm-copy-port'),
      ytmCopyNonce: getEl('ic-ytm-copy-nonce'),
      ytmCopyAll: getEl('ic-ytm-copy-all'),
      ytmRefreshProfiles: getEl('ic-ytm-refresh-profiles'),
      ytmProfilesList: getEl('ic-ytm-profiles-list'),
      ytmCandidatesWrap: getEl('ic-ytm-candidates-wrap'),
      ytmCandidatesList: getEl('ic-ytm-candidates-list'),
      ytmRetry: getEl('ic-ytm-retry'),
      ytmDisconnect: getEl('ic-ytm-disconnect'),
      ytmMessage: getEl('ic-ytm-message'),
      ytmOpenImport: getEl('ic-ytm-open-import'),

      // Spotify
      spBadge: getEl('ic-sp-state-badge'),
      spReauthBanner: getEl('ic-sp-reauth-banner'),
      spStorageBanner: getEl('ic-sp-storage-banner'),
      spAccountBox: getEl('ic-sp-account-box'),
      spAccountAvatar: getEl('ic-sp-account-avatar'),
      spAccountName: getEl('ic-sp-account-name'),
      spAccountMeta: getEl('ic-sp-account-meta'),
      spClientId: getEl('ic-sp-client-id'),
      spSaveClientId: getEl('ic-sp-save-client-id'),
      spClientIdHint: getEl('ic-sp-client-id-hint'),
      spRedirectHint: getEl('ic-sp-redirect-hint'),
      spIncludeLibrary: getEl('ic-sp-include-library'),
      spConnect: getEl('ic-sp-connect'),
      spCancel: getEl('ic-sp-cancel'),
      spRetry: getEl('ic-sp-retry'),
      spDisconnect: getEl('ic-sp-disconnect'),
      spMessage: getEl('ic-sp-message'),
      spOpenImport: getEl('ic-sp-open-import'),

      // SoundCloud
      scBadge: getEl('ic-sc-state-badge'),
      scConfigBanner: getEl('ic-sc-config-banner'),
      scAccountBox: getEl('ic-sc-account-box'),
      scAccountAvatar: getEl('ic-sc-account-avatar'),
      scAccountName: getEl('ic-sc-account-name'),
      scAccountMeta: getEl('ic-sc-account-meta'),
      scConnect: getEl('ic-sc-connect'),
      scCancel: getEl('ic-sc-cancel'),
      scRetry: getEl('ic-sc-retry'),
      scDisconnect: getEl('ic-sc-disconnect'),
      scMessage: getEl('ic-sc-message'),
      scOpenImport: getEl('ic-sc-open-import')
    };
  }

  function isEventStale(provider, payload) {
    if (!payload || typeof payload !== 'object') return true;
    const opId = typeof payload.operationId === 'string' && payload.operationId.trim()
      ? payload.operationId.trim()
      : null;
    if (!opId) return false;
    if (cancelledOpIds.has(opId)) return true;
    const activeOpId = models[provider].operationId;
    if (activeOpId && opId !== activeOpId) {
      return true;
    }
    return false;
  }

  function stopYtmPairingCountdown() {
    if (ytmPairingTimer) {
      clearInterval(ytmPairingTimer);
      ytmPairingTimer = null;
    }
    ytmPairingExpiresAt = 0;
  }

  function startYtmPairingCountdown(expiresAt) {
    stopYtmPairingCountdown();
    const fallback = Date.now() + 120000;
    ytmPairingExpiresAt = typeof expiresAt === 'number' && expiresAt > Date.now() ? expiresAt : fallback;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((ytmPairingExpiresAt - Date.now()) / 1000));
      setText(dom().ytmPairingCountdown, `${remaining}`);
      if (remaining <= 0) {
        stopYtmPairingCountdown();
        const m = models.youtube;
        if (m.state === STATES.PAIRING) {
          m.state = STATES.ERROR;
          m.busy = false;
          m.operationId = null;
          m.error = 'Pairing timed out. Start pairing again and approve in your browser extension.';
          renderAll();
        }
      }
    };
    tick();
    ytmPairingTimer = setInterval(tick, 1000);
  }

  function dispatchStateChange(provider) {
    try {
      window.dispatchEvent(new CustomEvent('eclipse:integration-state-change', {
        detail: {
          provider,
          state: models[provider].state,
          connected: models[provider].connected,
          configured: models[provider].configured,
          reauthRequired: models[provider].reauthRequired,
          legacyWebSessionPreserved: models[provider].legacyWebSessionPreserved
        }
      }));
    } catch (_) {}
  }

  function updateBadgeEl(el, state, customLabel) {
    if (!el) return;
    const tone = getStateTone(state);
    el.textContent = customLabel || getStateLabel(state);
    el.dataset.state = state;
    el.dataset.tone = tone;
  }

  function setInlineMessage(el, text, tone) {
    if (!el) return;
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) {
      el.textContent = '';
      el.classList.add('hidden');
      el.dataset.tone = 'info';
      return;
    }
    el.textContent = clean;
    el.dataset.tone = tone || 'info';
    el.classList.remove('hidden');
  }

  function updateSettingsCards() {
    const d = dom();

    // YouTube Music card
    const ytm = models.youtube;
    if (d.settingsYtmStatus) {
      if (ytm.connected) {
        d.settingsYtmStatus.textContent = ytm.account && ytm.account.displayName
          ? `Connected: ${ytm.account.displayName}`
          : tr('Connected', 'Connected');
        d.settingsYtmStatus.style.color = '#4caf50';
      } else if (ytm.state === STATES.REAUTH_REQUIRED) {
        d.settingsYtmStatus.textContent = 'Reconnect required';
        d.settingsYtmStatus.style.color = '#ffb74d';
      } else if (isActiveFlowState(ytm.state)) {
        d.settingsYtmStatus.textContent = getStateLabel(ytm.state);
        d.settingsYtmStatus.style.color = 'var(--md-sys-color-primary)';
      } else if (ytm.state === STATES.ERROR) {
        d.settingsYtmStatus.textContent = ytm.error || 'Connection error';
        d.settingsYtmStatus.style.color = '#ef5350';
      } else {
        d.settingsYtmStatus.textContent = tr('Not connected', 'Not connected');
        d.settingsYtmStatus.style.color = 'var(--md-sys-color-outline)';
      }
    }
    if (d.settingsYtmBtn) {
      d.settingsYtmBtn.textContent = ytm.connected ? tr('Manage', 'Manage') : tr('Connect', 'Connect');
      d.settingsYtmBtn.disabled = false;
    }

    // Spotify card
    const sp = models.spotify;
    if (d.settingsSpStatus) {
      if (sp.connected) {
        d.settingsSpStatus.textContent = sp.account && sp.account.displayName
          ? `Connected: ${sp.account.displayName}`
          : tr('Connected', 'Connected');
        d.settingsSpStatus.style.color = '#1ed760';
      } else if (sp.legacyWebSessionPreserved || sp.state === STATES.REAUTH_REQUIRED) {
        d.settingsSpStatus.textContent = 'Reconnect required';
        d.settingsSpStatus.style.color = '#ffb74d';
      } else if (isActiveFlowState(sp.state)) {
        d.settingsSpStatus.textContent = getStateLabel(sp.state);
        d.settingsSpStatus.style.color = 'var(--md-sys-color-primary)';
      } else if (sp.state === STATES.CONFIG_REQUIRED) {
        d.settingsSpStatus.textContent = 'Client ID required';
        d.settingsSpStatus.style.color = 'var(--md-sys-color-outline)';
      } else if (sp.state === STATES.ERROR) {
        d.settingsSpStatus.textContent = 'Connection error';
        d.settingsSpStatus.style.color = '#ef5350';
      } else {
        d.settingsSpStatus.textContent = tr('Not connected', 'Not connected');
        d.settingsSpStatus.style.color = 'var(--md-sys-color-outline)';
      }
    }
    if (d.settingsSpBtn) {
      d.settingsSpBtn.textContent = sp.connected ? tr('Manage', 'Manage') : tr('Connect', 'Connect');
      d.settingsSpBtn.disabled = false;
    }

    // SoundCloud card
    const sc = models.soundcloud;
    if (d.settingsScStatus) {
      if (sc.connected) {
        d.settingsScStatus.textContent = sc.account && sc.account.displayName
          ? `Connected: ${sc.account.displayName}`
          : tr('Connected', 'Connected');
        d.settingsScStatus.style.color = '#ff8a50';
      } else if (sc.state === STATES.CONFIG_REQUIRED || !sc.configured) {
        d.settingsScStatus.textContent = 'OAuth broker required';
        d.settingsScStatus.style.color = '#ffb74d';
      } else if (sc.state === STATES.REAUTH_REQUIRED) {
        d.settingsScStatus.textContent = 'Reconnect required';
        d.settingsScStatus.style.color = '#ffb74d';
      } else if (isActiveFlowState(sc.state)) {
        d.settingsScStatus.textContent = getStateLabel(sc.state);
        d.settingsScStatus.style.color = 'var(--md-sys-color-primary)';
      } else if (sc.state === STATES.ERROR) {
        d.settingsScStatus.textContent = 'Connection error';
        d.settingsScStatus.style.color = '#ef5350';
      } else {
        d.settingsScStatus.textContent = tr('Not connected', 'Not connected');
        d.settingsScStatus.style.color = 'var(--md-sys-color-outline)';
      }
    }
    if (d.settingsScBtn) {
      d.settingsScBtn.textContent = sc.connected ? tr('Manage', 'Manage') : tr('Connect', 'Connect');
      d.settingsScBtn.disabled = false;
    }
  }

  function renderTabDots(d) {
    const map = [
      [d.tabDotYoutube, models.youtube],
      [d.tabDotSpotify, models.spotify],
      [d.tabDotSoundcloud, models.soundcloud]
    ];
    for (const [dot, m] of map) {
      if (!dot) continue;
      dot.dataset.tone = getStateTone(m.state);
    }
  }

  function renderYoutube(d) {
    const m = models.youtube;
    updateBadgeEl(d.ytmBadge, m.state);

    if (d.ytmGoogleOauthBadge) {
      if (m.googleDataOAuth && typeof m.googleDataOAuth === 'object') {
        const linked = m.googleDataOAuth.hasRefreshToken === true;
        d.ytmGoogleOauthBadge.textContent = linked
          ? 'Google Data OAuth: Authorized (separate from YouTube Music)'
          : 'Google Data OAuth: Not linked';
        d.ytmGoogleOauthBadge.dataset.tone = linked ? 'connected' : 'idle';
        setHidden(d.ytmGoogleOauthBadge, false);
      } else {
        setHidden(d.ytmGoogleOauthBadge, true);
      }
    }

    const showAccount = m.connected && m.account;
    setHidden(d.ytmAccountBox, !m.connected);
    if (m.connected) {
      setText(d.ytmAccountName, showAccount ? m.account.displayName : 'YouTube Music connected');
      setText(d.ytmAccountMeta, (showAccount && m.account.sub) ? m.account.sub : 'Session verified via OS-encrypted store');
    }

    const isPairing = m.state === STATES.PAIRING;
    const isVerifying = m.state === STATES.VERIFYING;
    const isOpening = m.state === STATES.OPENING_BROWSER;

    if (d.ytmOpenBrowser) d.ytmOpenBrowser.disabled = isOpening;
    if (d.ytmStartPairing) d.ytmStartPairing.disabled = isPairing || isVerifying;
    setHidden(d.ytmCancelPairing, !isPairing && !isVerifying);
    if (d.ytmPairingInfo && !isPairing) {
      setHidden(d.ytmPairingInfo, true);
    }
    setHidden(d.ytmRevealExt, !ytmExportedPath);

    const showRetry = m.state === STATES.ERROR || m.state === STATES.CANCELLED || m.state === STATES.REAUTH_REQUIRED;
    setHidden(d.ytmRetry, !showRetry);
    setHidden(d.ytmDisconnect, !m.connected && m.state !== STATES.REAUTH_REQUIRED);

    if (m.error) {
      setInlineMessage(d.ytmMessage, m.error, 'error');
    } else if (m.message) {
      setInlineMessage(d.ytmMessage, m.message, m.state === STATES.CONNECTED ? 'success' : 'info');
    } else {
      setInlineMessage(d.ytmMessage, '', 'info');
    }
  }

  function renderSpotify(d) {
    const m = models.spotify;
    updateBadgeEl(d.spBadge, m.state);

    const showReauthBanner = Boolean(m.legacyWebSessionPreserved || m.state === STATES.REAUTH_REQUIRED);
    if (d.spReauthBanner) {
      d.spReauthBanner.textContent = m.legacyWebSessionPreserved
        ? SPOTIFY_LEGACY_REAUTH_MSG
        : (m.message || 'Spotify session expired or needs re-authorization. Connect again with official Spotify OAuth.');
      setHidden(d.spReauthBanner, !showReauthBanner);
    }

    if (d.spStorageBanner) {
      const warn = m.storageWarning || (m.inMemoryOnly ? 'Secure OS credential storage is unavailable; this session is held in memory only.' : '');
      d.spStorageBanner.textContent = warn;
      setHidden(d.spStorageBanner, !warn);
    }

    setHidden(d.spAccountBox, !m.connected);
    if (m.connected) {
      const name = (m.account && m.account.displayName) || 'Spotify account connected';
      setText(d.spAccountName, name);
      setText(d.spAccountMeta, (m.account && m.account.sub) ? m.account.sub : 'Authorized via Spotify OAuth 2.0 PKCE');
      if (d.spAccountAvatar) {
        if (m.account && m.account.avatarUrl) {
          d.spAccountAvatar.src = m.account.avatarUrl;
          d.spAccountAvatar.style.display = 'block';
        } else {
          d.spAccountAvatar.removeAttribute('src');
          d.spAccountAvatar.style.display = 'none';
        }
      }
    }

    setText(d.spRedirectHint, m.redirectUriHint || SPOTIFY_REDIRECT_HINT);

    const typedId = d.spClientId ? d.spClientId.value.trim() : '';
    const validTyped = SPOTIFY_CLIENT_ID_RE.test(typedId);
    const activeFlow = isActiveFlowState(m.state);

    if (d.spClientIdHint) {
      if (!typedId) {
        setText(d.spClientIdHint, 'Enter your 32-character hexadecimal Spotify App Client ID (no client secret needed).');
        d.spClientIdHint.dataset.tone = 'muted';
      } else if (!validTyped) {
        setText(d.spClientIdHint, 'Client ID must be exactly 32 hexadecimal characters (0-9, a-f).');
        d.spClientIdHint.dataset.tone = 'error';
      } else {
        setText(d.spClientIdHint, m.clientIdConfigured ? 'Saved to Eclipse config (non-secret).' : 'Valid format — click Save or Connect.');
        d.spClientIdHint.dataset.tone = m.clientIdConfigured ? 'success' : 'muted';
      }
    }

    if (d.spConnect) {
      d.spConnect.disabled = activeFlow || (!validTyped && !m.clientIdConfigured);
      d.spConnect.textContent = m.connected ? 'Reconnect with Spotify' : 'Connect with Spotify';
    }
    if (d.spSaveClientId) {
      d.spSaveClientId.disabled = activeFlow || (typedId.length > 0 && !validTyped);
    }
    setHidden(d.spCancel, !activeFlow);
    const showRetry = m.state === STATES.ERROR || m.state === STATES.CANCELLED || m.state === STATES.REAUTH_REQUIRED;
    setHidden(d.spRetry, !showRetry || (!validTyped && !m.clientIdConfigured));
    setHidden(d.spDisconnect, !m.connected && !m.legacyWebSessionPreserved && m.state !== STATES.REAUTH_REQUIRED);

    if (m.error) {
      setInlineMessage(d.spMessage, m.error, 'error');
    } else if (m.message && m.state !== STATES.REAUTH_REQUIRED) {
      setInlineMessage(d.spMessage, m.message, m.state === STATES.CONNECTED ? 'success' : 'info');
    } else {
      setInlineMessage(d.spMessage, '', 'info');
    }
  }

  function renderSoundCloud(d) {
    const m = models.soundcloud;
    updateBadgeEl(d.scBadge, m.state);

    const blocked = !m.configured || m.state === STATES.CONFIG_REQUIRED;
    if (d.scConfigBanner) {
      d.scConfigBanner.textContent = m.brokerMessage || SOUNDCLOUD_BLOCKED_DEFAULT_MSG;
      setHidden(d.scConfigBanner, !blocked);
    }

    setHidden(d.scAccountBox, !m.connected);
    if (m.connected) {
      const name = (m.account && m.account.displayName) || 'SoundCloud account connected';
      setText(d.scAccountName, name);
      setText(d.scAccountMeta, (m.account && m.account.sub) ? m.account.sub : 'Authorized via Eclipse OAuth broker');
      if (d.scAccountAvatar) {
        if (m.account && m.account.avatarUrl) {
          d.scAccountAvatar.src = m.account.avatarUrl;
          d.scAccountAvatar.style.display = 'block';
        } else {
          d.scAccountAvatar.removeAttribute('src');
          d.scAccountAvatar.style.display = 'none';
        }
      }
    }

    const activeFlow = isActiveFlowState(m.state);
    if (d.scConnect) {
      d.scConnect.disabled = blocked || activeFlow;
      d.scConnect.textContent = m.connected ? 'Reconnect SoundCloud' : 'Connect SoundCloud';
    }
    setHidden(d.scCancel, !activeFlow);
    const showRetry = !blocked && (m.state === STATES.ERROR || m.state === STATES.CANCELLED || m.state === STATES.REAUTH_REQUIRED);
    setHidden(d.scRetry, !showRetry);
    setHidden(d.scDisconnect, !m.connected && m.state !== STATES.REAUTH_REQUIRED);

    if (m.error) {
      setInlineMessage(d.scMessage, m.error, 'error');
    } else if (m.message && !blocked) {
      setInlineMessage(d.scMessage, m.message, m.state === STATES.CONNECTED ? 'success' : 'info');
    } else {
      setInlineMessage(d.scMessage, '', 'info');
    }
  }

  function renderAll() {
    const d = dom();
    renderTabDots(d);
    renderYoutube(d);
    renderSpotify(d);
    renderSoundCloud(d);
    updateSettingsCards();
  }

  function applyYoutubeStatusPayload(payload, fromEvent) {
    if (!payload || typeof payload !== 'object') return;
    if (fromEvent && isEventStale('youtube', payload)) return;

    const m = models.youtube;
    if (payload.googleDataOAuth && typeof payload.googleDataOAuth === 'object') {
      m.googleDataOAuth = {
        hasRefreshToken: Boolean(payload.googleDataOAuth.hasRefreshToken)
      };
    } else if (payload.hasRefreshToken !== undefined && !payload.ytmConnected && !payload.loggedIn) {
      m.googleDataOAuth = {
        hasRefreshToken: Boolean(payload.hasRefreshToken)
      };
    }

    const isConnected = Boolean(
      payload.ytmConnected === true ||
      payload.loggedIn === true ||
      (payload.status === 'READY_CONNECTED' && payload.ytmConnected !== false) ||
      (payload.connected === true && payload.ytmConnected !== false)
    );

    if (payload.success === false && payload.cancelled === true) {
      stopYtmPairingCountdown();
      m.state = STATES.CANCELLED;
      m.connected = false;
      m.busy = false;
      m.operationId = null;
      m.error = '';
      m.message = 'Connection cancelled.';
      renderAll();
      dispatchStateChange('youtube');
      return;
    }

    if (payload.needsAccountSelection && payload.pendingToken && Array.isArray(payload.candidates)) {
      stopYtmPairingCountdown();
      m.state = STATES.VERIFYING;
      m.busy = false;
      m.error = '';
      m.message = 'Multiple accounts found. Select the YouTube Music channel to connect.';
      renderCandidates(payload.candidates, payload.pendingToken);
      renderAll();
      dispatchStateChange('youtube');
      return;
    }

    if (isConnected || (fromEvent && payload.success === true)) {
      stopYtmPairingCountdown();
      clearCandidates();
      m.state = STATES.CONNECTED;
      m.connected = true;
      m.busy = false;
      m.operationId = null;
      m.account = sanitizeAccount(payload.ytmAccount || payload.account || payload.user);
      m.error = '';
      m.message = 'YouTube Music session verified and connected.';
      renderAll();
      dispatchStateChange('youtube');
      if (fromEvent && typeof window.checkGoogleAuthStatus === 'function') {
        try { window.checkGoogleAuthStatus(); } catch (_) {}
      }
      return;
    }

    if (payload.success === false || payload.error || payload.status === 'ERROR') {
      stopYtmPairingCountdown();
      m.state = STATES.ERROR;
      m.connected = false;
      m.busy = false;
      m.operationId = null;
      m.error = payload.error || payload.message || 'YouTube Music sign-in did not complete.';
      m.message = '';
      renderAll();
      dispatchStateChange('youtube');
      return;
    }

    const mapped = normalizeState(payload.state || payload.status, m.connected ? STATES.CONNECTED : STATES.DISCONNECTED);
    if (
      payload.status === 'SECURE_STORAGE_UNAVAILABLE' ||
      payload.status === 'MASTER_KEY_RECOVERY_REQUIRED' ||
      payload.status === 'CORRUPTED_OR_RECOVERY_REQUIRED'
    ) {
      m.state = STATES.ERROR;
      m.connected = false;
      m.error = payload.error || 'OS secure credential storage needs recovery before connecting.';
      m.message = '';
    } else if (mapped === STATES.DISCONNECTED && isActiveFlowState(m.state) && !fromEvent) {
      // Do not clobber an active browser/pairing flow with an idle snapshot poll.
      return;
    } else {
      m.state = mapped;
      m.connected = mapped === STATES.CONNECTED;
      if (mapped === STATES.DISCONNECTED) {
        m.account = null;
        m.error = '';
      }
    }

    renderAll();
    dispatchStateChange('youtube');
  }

  function applySpotifyStatusPayload(payload, fromEvent) {
    if (!payload || typeof payload !== 'object') return;
    if (fromEvent && isEventStale('spotify', payload)) return;

    const statusObj = (payload.status && typeof payload.status === 'object') ? payload.status : payload;
    const m = models.spotify;

    if (typeof statusObj.clientIdConfigured === 'boolean') {
      m.clientIdConfigured = statusObj.clientIdConfigured;
      m.configured = statusObj.clientIdConfigured;
    } else if (typeof payload.configured === 'boolean') {
      m.clientIdConfigured = payload.configured;
      m.configured = payload.configured;
    }

    const legacyPreserved = Boolean(
      statusObj.legacyWebSessionPreserved === true ||
      payload.legacyWebSessionPreserved === true
    );
    m.legacyWebSessionPreserved = legacyPreserved;
    m.inMemoryOnly = Boolean(statusObj.inMemoryOnly || payload.inMemoryOnly);
    m.storageWarning = typeof (statusObj.storageWarning || payload.storageWarning) === 'string'
      ? (statusObj.storageWarning || payload.storageWarning)
      : '';

    const rawAccount = statusObj.account || statusObj.profile || payload.account || payload.profile;
    if (rawAccount) {
      m.account = sanitizeAccount(rawAccount);
    }

    const rawState = statusObj.state || payload.state || statusObj.sessionStatus || '';
    const connected = Boolean(statusObj.connected === true || (fromEvent && payload.success === true));

    if (payload.canceled === true || payload.cancelled === true || rawState === 'CANCELLED' || rawState === 'CANCELED') {
      m.state = STATES.CANCELLED;
      m.connected = false;
      m.busy = false;
      m.operationId = null;
      m.error = '';
      m.message = 'Spotify sign-in cancelled.';
      renderAll();
      dispatchStateChange('spotify');
      return;
    }

    if (connected) {
      m.state = STATES.CONNECTED;
      m.connected = true;
      m.busy = false;
      m.operationId = null;
      m.reauthRequired = false;
      m.legacyWebSessionPreserved = false;
      m.error = '';
      m.message = 'Connected to Spotify via official OAuth 2.0 PKCE.';
      renderAll();
      dispatchStateChange('spotify');
      return;
    }

    if (legacyPreserved || normalizeState(rawState) === STATES.REAUTH_REQUIRED || statusObj.errorCode === 'EXPIRED') {
      if (isActiveFlowState(m.state) && !fromEvent) {
        return;
      }
      m.state = STATES.REAUTH_REQUIRED;
      m.connected = false;
      m.reauthRequired = true;
      m.busy = false;
      m.operationId = null;
      m.error = '';
      m.message = legacyPreserved ? SPOTIFY_LEGACY_REAUTH_MSG : (statusObj.error || payload.error || 'Reconnect required.');
      renderAll();
      dispatchStateChange('spotify');
      return;
    }

    if (payload.success === false || statusObj.error || payload.error || normalizeState(rawState) === STATES.ERROR) {
      m.state = STATES.ERROR;
      m.connected = false;
      m.busy = false;
      m.operationId = null;
      m.error = statusObj.error || payload.error || 'Spotify authorization failed.';
      m.message = '';
      renderAll();
      dispatchStateChange('spotify');
      return;
    }

    const mapped = normalizeState(rawState, m.clientIdConfigured ? STATES.READY : STATES.CONFIG_REQUIRED);
    if (!fromEvent && isActiveFlowState(m.state) && !isActiveFlowState(mapped)) {
      return;
    }
    m.state = mapped;
    m.connected = false;
    m.reauthRequired = false;
    if (mapped === STATES.DISCONNECTED || mapped === STATES.CONFIG_REQUIRED || mapped === STATES.READY) {
      m.account = null;
      m.busy = false;
      m.error = '';
    }
    renderAll();
    dispatchStateChange('spotify');
  }

  function applySoundCloudStatusPayload(payload, fromEvent) {
    if (!payload || typeof payload !== 'object') return;
    if (fromEvent && isEventStale('soundcloud', payload)) return;

    const m = models.soundcloud;
    const isBlocked = (
      payload.status === 'BLOCKED_CONFIG' ||
      payload.state === 'CONFIG_REQUIRED' ||
      payload.configured === false
    );

    if (isBlocked) {
      m.state = STATES.CONFIG_REQUIRED;
      m.status = 'BLOCKED_CONFIG';
      m.configured = false;
      m.connected = false;
      m.busy = false;
      m.operationId = null;
      m.account = null;
      m.brokerMessage = (typeof payload.message === 'string' && payload.message.trim())
        ? payload.message.trim()
        : SOUNDCLOUD_BLOCKED_DEFAULT_MSG;
      m.error = '';
      renderAll();
      dispatchStateChange('soundcloud');
      return;
    }

    m.configured = true;
    m.inMemoryOnly = Boolean(payload.inMemoryOnly);
    m.storageWarning = typeof payload.storageWarning === 'string' ? payload.storageWarning : '';
    if (payload.account) m.account = sanitizeAccount(payload.account);

    if (payload.success === false || payload.error) {
      m.state = STATES.ERROR;
      m.connected = payload.connected === true;
      m.busy = false;
      m.operationId = null;
      m.error = payload.error || payload.message || 'SoundCloud sign-in failed.';
      m.message = '';
      renderAll();
      dispatchStateChange('soundcloud');
      return;
    }

    if (payload.connected === true || payload.state === 'CONNECTED') {
      m.state = STATES.CONNECTED;
      m.connected = true;
      m.busy = false;
      m.operationId = null;
      m.reauthRequired = false;
      m.error = '';
      m.message = 'Connected to SoundCloud via Eclipse OAuth broker.';
      renderAll();
      dispatchStateChange('soundcloud');
      return;
    }

    const mapped = normalizeState(payload.state || payload.status, STATES.READY);
    if (mapped === STATES.CANCELLED) {
      m.state = STATES.CANCELLED;
      m.connected = false;
      m.busy = false;
      m.operationId = null;
      m.error = '';
      m.message = 'SoundCloud sign-in cancelled.';
    } else if (mapped === STATES.REAUTH_REQUIRED || payload.reauthRequired === true) {
      m.state = STATES.REAUTH_REQUIRED;
      m.connected = false;
      m.reauthRequired = true;
      m.busy = false;
      m.operationId = null;
      m.message = payload.message || 'SoundCloud session expired. Reconnect to continue.';
      m.error = '';
    } else if (mapped === STATES.ERROR) {
      m.state = STATES.ERROR;
      m.connected = false;
      m.busy = false;
      m.operationId = null;
      m.error = payload.message || payload.error || 'SoundCloud sign-in failed.';
      m.message = '';
    } else {
      if (!fromEvent && isActiveFlowState(m.state) && !isActiveFlowState(mapped)) {
        return;
      }
      m.state = mapped === STATES.DISCONNECTED ? STATES.READY : mapped;
      m.connected = false;
      m.reauthRequired = false;
      m.error = '';
      if (!isActiveFlowState(m.state)) {
        m.busy = false;
      }
    }
    renderAll();
    dispatchStateChange('soundcloud');
  }

  function clearCandidates() {
    ytmCandidatesToken = '';
    const d = dom();
    if (d.ytmCandidatesList) d.ytmCandidatesList.innerHTML = '';
    setHidden(d.ytmCandidatesWrap, true);
  }

  function renderCandidates(candidates, pendingToken) {
    const d = dom();
    ytmCandidatesToken = pendingToken || '';
    if (!d.ytmCandidatesList || !d.ytmCandidatesWrap) return;
    d.ytmCandidatesList.innerHTML = '';

    candidates.forEach((cand, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ic-candidate-row';

      const name = document.createElement('span');
      name.className = 'ic-candidate-name';
      name.textContent = (cand && (cand.name || cand.displayName || cand.handle)) || `Account ${idx + 1}`;
      btn.appendChild(name);

      if (cand && (cand.handle || cand.sub || cand.email)) {
        const meta = document.createElement('span');
        meta.className = 'ic-candidate-meta';
        meta.textContent = cand.handle || cand.sub || cand.email;
        btn.appendChild(meta);
      }

      btn.addEventListener('click', async () => {
        const api = getApi();
        if (!api || typeof api.browserLoginConfirmCandidate !== 'function') return;
        const opId = createOperationId('youtube');
        models.youtube.operationId = opId;
        models.youtube.state = STATES.VERIFYING;
        models.youtube.busy = true;
        clearCandidates();
        renderAll();
        try {
          const res = await api.browserLoginConfirmCandidate(ytmCandidatesToken || pendingToken, idx);
          if (models.youtube.operationId !== opId) return;
          applyYoutubeStatusPayload({ ...res, operationId: opId }, true);
        } catch (err) {
          if (models.youtube.operationId !== opId) return;
          models.youtube.state = STATES.ERROR;
          models.youtube.busy = false;
          models.youtube.operationId = null;
          models.youtube.error = (err && err.message) || 'Failed to confirm selected account.';
          renderAll();
        }
      });

      d.ytmCandidatesList.appendChild(btn);
    });

    setHidden(d.ytmCandidatesWrap, candidates.length === 0);
  }

  async function loadSpotifyConfig() {
    const api = getApi();
    const d = dom();
    if (!api || typeof api.externalSessionGetConfig !== 'function') return;
    try {
      const cfg = await api.externalSessionGetConfig();
      if (!cfg || typeof cfg !== 'object') return;
      models.spotify.clientIdConfigured = Boolean(cfg.configured);
      models.spotify.configured = Boolean(cfg.configured);
      if (typeof cfg.redirectUriHint === 'string' && cfg.redirectUriHint.trim()) {
        models.spotify.redirectUriHint = cfg.redirectUriHint.trim();
      }
      if (
        d.spClientId &&
        typeof cfg.clientId === 'string' &&
        cfg.clientId.trim() &&
        !spClientIdDirty &&
        document.activeElement !== d.spClientId
      ) {
        d.spClientId.value = cfg.clientId.trim();
      }
      renderSpotify(d);
    } catch (_) {}
  }

  async function refreshAll() {
    const api = getApi();
    if (!api) {
      renderAll();
      return;
    }

    const ytmSeq = ++models.youtube.statusFetchSeq;
    const spSeq = ++models.spotify.statusFetchSeq;
    const scSeq = ++models.soundcloud.statusFetchSeq;

    if (typeof api.integrationGetAllStatuses === 'function') {
      try {
        const all = await api.integrationGetAllStatuses();
        if (all && typeof all === 'object') {
          if ((all.youtube || all.ytm) && ytmSeq === models.youtube.statusFetchSeq) {
            applyYoutubeStatusPayload(all.youtube || all.ytm, false);
          }
          if (all.spotify && spSeq === models.spotify.statusFetchSeq) {
            applySpotifyStatusPayload(all.spotify, false);
          }
          if (all.soundcloud && scSeq === models.soundcloud.statusFetchSeq) {
            applySoundCloudStatusPayload(all.soundcloud, false);
          }
          await loadSpotifyConfig();
          return;
        }
      } catch (_) {}
    }

    const tasks = [];
    if (typeof api.googleAuthStatus === 'function') {
      tasks.push(
        api.googleAuthStatus()
          .then((res) => {
            if (ytmSeq === models.youtube.statusFetchSeq) applyYoutubeStatusPayload(res, false);
          })
          .catch(() => {})
      );
    }
    if (typeof api.externalSessionGetStatus === 'function') {
      tasks.push(
        api.externalSessionGetStatus()
          .then((res) => {
            if (spSeq === models.spotify.statusFetchSeq) applySpotifyStatusPayload(res, false);
          })
          .catch(() => {})
      );
    }
    if (typeof api.soundcloudGetStatus === 'function') {
      tasks.push(
        api.soundcloudGetStatus()
          .then((res) => {
            if (scSeq === models.soundcloud.statusFetchSeq) applySoundCloudStatusPayload(res, false);
          })
          .catch(() => {})
      );
    }
    tasks.push(loadSpotifyConfig());
    await Promise.all(tasks);
  }

  async function refreshYoutubeProfiles() {
    const api = getApi();
    const d = dom();
    if (!d.ytmProfilesList) return;
    const fetchSeq = ++ytmProfilesFetchSeq;
    d.ytmProfilesList.innerHTML = '';

    const loading = document.createElement('div');
    loading.className = 'ic-empty-note';
    loading.textContent = 'Scanning browser profiles...';
    d.ytmProfilesList.appendChild(loading);

    if (!api || typeof api.browserLoginGetProfiles !== 'function') {
      d.ytmProfilesList.innerHTML = '';
      const empty = document.createElement('div');
      empty.className = 'ic-empty-note';
      empty.textContent = 'Browser profile discovery is unavailable in this environment.';
      d.ytmProfilesList.appendChild(empty);
      return;
    }

    try {
      const res = await api.browserLoginGetProfiles();
      if (fetchSeq !== ytmProfilesFetchSeq) return;
      d.ytmProfilesList.innerHTML = '';
      const profiles = (res && Array.isArray(res.profiles)) ? res.profiles : [];
      if (!profiles.length) {
        const empty = document.createElement('div');
        empty.className = 'ic-empty-note';
        empty.textContent = 'No importable browser profiles found. Use Eclipse Connect Extension pairing above for Chromium browsers.';
        d.ytmProfilesList.appendChild(empty);
        return;
      }

      for (const p of profiles) {
        if (!p || typeof p !== 'object') continue;
        const row = document.createElement('div');
        row.className = 'ic-profile-row';

        const info = document.createElement('div');
        info.className = 'ic-profile-info';

        const title = document.createElement('div');
        title.className = 'ic-profile-name';
        const browserLabel = typeof p.browser === 'string' && p.browser.trim() ? p.browser.trim() : 'Browser';
        const profileLabel = typeof p.profileName === 'string' && p.profileName.trim()
          ? p.profileName.trim()
          : (typeof p.displayName === 'string' && p.displayName.trim() ? p.displayName.trim() : 'Profile');
        title.textContent = `${browserLabel} — ${profileLabel}`;

        const status = document.createElement('div');
        status.className = 'ic-profile-meta';
        if (p.requiresExtension) {
          status.textContent = 'Requires Eclipse Connect Extension pairing';
        } else if (p.status === 'COOKIES_FOUND') {
          status.textContent = 'Session detected — ready to import';
        } else {
          status.textContent = 'Available';
        }

        info.appendChild(title);
        info.appendChild(status);
        row.appendChild(info);

        const actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        actionBtn.className = 'btn-outline-pill ic-btn-sm';

        if (p.requiresExtension) {
          actionBtn.textContent = 'Pair Extension';
          actionBtn.addEventListener('click', () => {
            startYoutubePairing();
          });
        } else if (p.profileId) {
          actionBtn.textContent = 'Import';
          actionBtn.addEventListener('click', async () => {
            await importYoutubeProfile(String(p.profileId), actionBtn);
          });
        } else {
          actionBtn.textContent = 'Unavailable';
          actionBtn.disabled = true;
        }

        row.appendChild(actionBtn);
        d.ytmProfilesList.appendChild(row);
      }
    } catch (err) {
      if (fetchSeq !== ytmProfilesFetchSeq) return;
      d.ytmProfilesList.innerHTML = '';
      const errNote = document.createElement('div');
      errNote.className = 'ic-empty-note';
      errNote.textContent = (err && err.message) || 'Failed to read browser profiles.';
      d.ytmProfilesList.appendChild(errNote);
    }
  }

  async function importYoutubeProfile(profileId, buttonEl) {
    const api = getApi();
    if (!api || typeof api.browserLoginImportProfile !== 'function' || !profileId) return;

    const opId = createOperationId('youtube');
    const m = models.youtube;
    m.statusFetchSeq += 1;
    m.operationId = opId;
    m.state = STATES.VERIFYING;
    m.busy = true;
    m.error = '';
    m.message = 'Importing session from selected browser profile...';
    if (buttonEl) {
      buttonEl.disabled = true;
      buttonEl.textContent = 'Importing...';
    }
    renderAll();

    try {
      // Strictly send sanitized profileId + operationId only (never filesystem paths).
      const res = await api.browserLoginImportProfile({ profileId, operationId: opId });
      if (m.operationId !== opId) return;
      applyYoutubeStatusPayload({ ...res, operationId: opId }, true);
      if (res && res.success) {
        notifyToast('Connected YouTube Music account.', 'success');
      }
    } catch (err) {
      if (m.operationId !== opId) return;
      m.state = STATES.ERROR;
      m.busy = false;
      m.operationId = null;
      m.error = (err && err.message) || 'Failed to import browser profile.';
      renderAll();
    } finally {
      if (buttonEl) {
        buttonEl.disabled = false;
        buttonEl.textContent = 'Import';
      }
    }
  }

  async function openYoutubeSystemBrowser() {
    const api = getApi();
    const m = models.youtube;
    m.statusFetchSeq += 1;
    m.state = STATES.OPENING_BROWSER;
    m.error = '';
    m.message = 'Opening YouTube Music in your system browser...';
    renderAll();

    try {
      if (api && typeof api.browserLoginOpenSystemBrowser === 'function') {
        const res = await api.browserLoginOpenSystemBrowser('YOUTUBE');
        if (res && res.success === false) {
          m.state = STATES.ERROR;
          m.error = res.error || 'Could not open YouTube Music in your system browser.';
          m.message = '';
          renderAll();
          return;
        }
      } else if (api && typeof api.openExternal === 'function') {
        api.openExternal('https://music.youtube.com');
      } else {
        m.state = STATES.ERROR;
        m.error = 'System browser launcher is unavailable.';
        m.message = '';
        renderAll();
        return;
      }

      // Opening the browser never implies connected — wait for user pairing or profile import.
      m.state = STATES.WAITING_FOR_USER;
      m.connected = false;
      m.message = 'Sign in to YouTube Music in your system browser, then return here to pair the Eclipse Connect Extension or import a browser profile.';
      renderAll();
    } catch (err) {
      m.state = STATES.ERROR;
      m.connected = false;
      m.error = (err && err.message) || 'Could not open your system browser.';
      m.message = '';
      renderAll();
    }
  }

  async function startYoutubePairing() {
    const api = getApi();
    const d = dom();
    if (!api || typeof api.browserLoginStartPairing !== 'function') {
      models.youtube.state = STATES.ERROR;
      models.youtube.error = 'Extension pairing is unavailable in this environment.';
      renderAll();
      return;
    }

    const opId = createOperationId('youtube');
    const m = models.youtube;
    m.statusFetchSeq += 1;
    m.operationId = opId;
    m.state = STATES.PAIRING;
    m.busy = true;
    m.error = '';
    m.message = 'Waiting for Eclipse Connect Extension pairing approval...';
    clearCandidates();
    renderAll();

    try {
      const res = await api.browserLoginStartPairing({ operationId: opId });
      if (m.operationId !== opId) return;
      if (!res || res.success === false) {
        m.state = STATES.ERROR;
        m.busy = false;
        m.operationId = null;
        m.error = (res && res.error) || 'Failed to start extension pairing.';
        m.message = '';
        renderAll();
        return;
      }

      setText(d.ytmPairingPort, res.port != null ? String(res.port) : '--');
      setText(d.ytmPairingNonce, res.nonce || '--');
      setHidden(d.ytmPairingInfo, false);
      startYtmPairingCountdown(res.expiresAt);
      renderAll();
    } catch (err) {
      if (m.operationId !== opId) return;
      m.state = STATES.ERROR;
      m.busy = false;
      m.operationId = null;
      m.error = (err && err.message) || 'Failed to start extension pairing.';
      m.message = '';
      renderAll();
    }
  }

  async function cancelYoutubeFlow() {
    const api = getApi();
    const m = models.youtube;
    const oldOpId = m.operationId;
    rememberCancelledOp(oldOpId);
    m.statusFetchSeq += 1;
    m.operationId = null;
    m.busy = false;
    stopYtmPairingCountdown();
    setHidden(dom().ytmPairingInfo, true);
    clearCandidates();
    m.state = STATES.CANCELLED;
    m.error = '';
    m.message = 'Pairing cancelled.';
    renderAll();

    if (api && typeof api.browserLoginCancelPairing === 'function') {
      try { await api.browserLoginCancelPairing(oldOpId || undefined); } catch (_) {}
    }
  }

  async function disconnectYoutube() {
    const api = getApi();
    const m = models.youtube;
    if (!api || typeof api.googleLogout !== 'function') {
      m.error = 'Disconnecting YouTube Music is unavailable in this environment.';
      renderAll();
      return;
    }

    try {
      const res = await api.googleLogout();
      if (res && res.success === false) {
        m.error = res.error || 'Failed to disconnect YouTube Music.';
        renderAll();
        notifyToast(m.error, 'error');
        return;
      }
    } catch (err) {
      m.error = (err && err.message) || 'Failed to disconnect YouTube Music.';
      renderAll();
      notifyToast(m.error, 'error');
      return;
    }

    rememberCancelledOp(m.operationId);
    m.statusFetchSeq += 1;
    m.operationId = null;
    stopYtmPairingCountdown();
    clearCandidates();
    setHidden(dom().ytmPairingInfo, true);
    m.state = STATES.DISCONNECTED;
    m.connected = false;
    m.account = null;
    m.busy = false;
    m.error = '';
    m.message = 'YouTube Music disconnected.';
    renderAll();
    dispatchStateChange('youtube');
    if (typeof window.checkGoogleAuthStatus === 'function') {
      try { window.checkGoogleAuthStatus(); } catch (_) {}
    }
    notifyToast('Disconnected YouTube Music account.', 'info');
  }

  async function saveSpotifyClientId(silent) {
    const api = getApi();
    const d = dom();
    if (!d.spClientId) return { ok: false };
    const value = d.spClientId.value.trim();
    if (value && !SPOTIFY_CLIENT_ID_RE.test(value)) {
      models.spotify.error = 'Spotify Client ID must be a 32-character hexadecimal string.';
      renderAll();
      return { ok: false };
    }
    if (!api || typeof api.externalSessionSetClientId !== 'function') {
      if (!silent) {
        models.spotify.error = 'Saving Spotify Client ID is unavailable in this environment.';
        renderAll();
      }
      return { ok: false };
    }
    try {
      const res = await api.externalSessionSetClientId(value);
      if (!res || res.ok === false) {
        models.spotify.error = (res && res.error) || 'Failed to save Spotify Client ID.';
        renderAll();
        return { ok: false };
      }
      spClientIdDirty = false;
      models.spotify.clientIdConfigured = Boolean(res.configured);
      models.spotify.configured = Boolean(res.configured);
      models.spotify.error = '';
      if (!models.spotify.connected && !models.spotify.legacyWebSessionPreserved && !isActiveFlowState(models.spotify.state)) {
        models.spotify.state = res.configured ? STATES.READY : STATES.CONFIG_REQUIRED;
      }
      if (!silent) {
        models.spotify.message = res.configured ? 'Spotify Client ID saved.' : 'Spotify Client ID cleared.';
      }
      renderAll();
      dispatchStateChange('spotify');
      return { ok: true, clientId: value };
    } catch (err) {
      models.spotify.error = (err && err.message) || 'Failed to save Spotify Client ID.';
      renderAll();
      return { ok: false };
    }
  }

  async function startSpotifyConnect() {
    const api = getApi();
    const d = dom();
    if (!api || typeof api.externalSessionStartPkce !== 'function') {
      models.spotify.state = STATES.ERROR;
      models.spotify.error = 'Spotify OAuth 2.0 PKCE is unavailable in this environment.';
      renderAll();
      return;
    }

    const clientId = d.spClientId ? d.spClientId.value.trim() : '';
    if (!SPOTIFY_CLIENT_ID_RE.test(clientId)) {
      models.spotify.state = STATES.CONFIG_REQUIRED;
      models.spotify.error = 'Enter a valid 32-character hexadecimal Spotify Client ID first.';
      renderAll();
      return;
    }

    const saved = await saveSpotifyClientId(true);
    if (!saved.ok) return;

    const includeLibraryScopes = Boolean(d.spIncludeLibrary && d.spIncludeLibrary.checked);
    const opId = createOperationId('spotify');
    const m = models.spotify;
    m.statusFetchSeq += 1;
    m.operationId = opId;
    m.state = STATES.OPENING_BROWSER;
    m.busy = true;
    m.error = '';
    m.message = 'Opening Spotify OAuth 2.0 PKCE sign-in in your system browser...';
    renderAll();

    try {
      const res = await api.externalSessionStartPkce({
        clientId,
        includeLibraryScopes,
        operationId: opId
      });
      if (m.operationId !== opId) return;
      if (res && res.success === false) {
        if (res.canceled || res.cancelled) {
          m.state = STATES.CANCELLED;
          m.message = 'Spotify sign-in cancelled.';
          m.error = '';
        } else {
          m.state = STATES.ERROR;
          m.error = res.error || 'Failed to start Spotify OAuth sign-in.';
          m.message = '';
        }
        m.busy = false;
        m.operationId = null;
        renderAll();
        return;
      }
      if (res && (res.connected === true || res.state === 'CONNECTED')) {
        applySpotifyStatusPayload({ ...res, operationId: opId }, true);
        return;
      }
      m.state = STATES.WAITING_FOR_CALLBACK;
      m.message = 'Complete sign-in in your system browser and approve the callback to Eclipse (127.0.0.1).';
      renderAll();
    } catch (err) {
      if (m.operationId !== opId) return;
      m.state = STATES.ERROR;
      m.busy = false;
      m.operationId = null;
      m.error = (err && err.message) || 'Failed to start Spotify OAuth sign-in.';
      m.message = '';
      renderAll();
    }
  }

  async function cancelSpotifyFlow() {
    const api = getApi();
    const m = models.spotify;
    rememberCancelledOp(m.operationId);
    m.statusFetchSeq += 1;
    m.operationId = null;
    m.busy = false;
    m.state = m.legacyWebSessionPreserved ? STATES.REAUTH_REQUIRED : STATES.CANCELLED;
    m.error = '';
    m.message = m.legacyWebSessionPreserved ? SPOTIFY_LEGACY_REAUTH_MSG : 'Spotify sign-in cancelled.';
    renderAll();

    if (api && typeof api.externalSessionCancelPairing === 'function') {
      try { await api.externalSessionCancelPairing(); } catch (_) {}
    }
  }

  async function disconnectSpotify() {
    const api = getApi();
    const m = models.spotify;
    if (!api || typeof api.externalSessionLogout !== 'function') {
      m.error = 'Disconnecting Spotify is unavailable in this environment.';
      renderAll();
      return;
    }

    try {
      const res = await api.externalSessionLogout();
      if (res && res.success === false) {
        m.error = res.error || 'Failed to disconnect Spotify.';
        renderAll();
        notifyToast(m.error, 'error');
        return;
      }
    } catch (err) {
      m.error = (err && err.message) || 'Failed to disconnect Spotify.';
      renderAll();
      notifyToast(m.error, 'error');
      return;
    }

    rememberCancelledOp(m.operationId);
    m.statusFetchSeq += 1;
    m.operationId = null;
    m.state = m.clientIdConfigured ? STATES.READY : STATES.CONFIG_REQUIRED;
    m.connected = false;
    m.account = null;
    m.reauthRequired = false;
    m.legacyWebSessionPreserved = false;
    m.busy = false;
    m.error = '';
    m.message = 'Spotify disconnected.';
    renderAll();
    dispatchStateChange('spotify');
    notifyToast('Disconnected Spotify account.', 'info');
  }

  async function startSoundCloudConnect() {
    const api = getApi();
    const m = models.soundcloud;
    if (!m.configured || m.state === STATES.CONFIG_REQUIRED) {
      return;
    }
    if (!api || typeof api.soundcloudStartLogin !== 'function') {
      m.state = STATES.ERROR;
      m.error = 'SoundCloud login is unavailable in this environment.';
      renderAll();
      return;
    }

    const opId = createOperationId('soundcloud');
    m.statusFetchSeq += 1;
    m.operationId = opId;
    m.state = STATES.OPENING_BROWSER;
    m.busy = true;
    m.error = '';
    m.message = 'Opening SoundCloud sign-in in your system browser...';
    renderAll();

    try {
      const res = await api.soundcloudStartLogin({ operationId: opId });
      if (m.operationId !== opId) return;
      applySoundCloudStatusPayload({ ...res, operationId: opId }, true);
    } catch (err) {
      if (m.operationId !== opId) return;
      m.state = STATES.ERROR;
      m.busy = false;
      m.operationId = null;
      m.error = (err && err.message) || 'Failed to start SoundCloud sign-in.';
      m.message = '';
      renderAll();
    }
  }

  async function cancelSoundCloudFlow() {
    const api = getApi();
    const m = models.soundcloud;
    rememberCancelledOp(m.operationId);
    m.statusFetchSeq += 1;
    m.operationId = null;
    m.busy = false;
    m.state = m.configured ? STATES.CANCELLED : STATES.CONFIG_REQUIRED;
    m.error = '';
    m.message = 'SoundCloud sign-in cancelled.';
    renderAll();

    if (api && typeof api.soundcloudCancelLogin === 'function') {
      try { await api.soundcloudCancelLogin('user_cancelled'); } catch (_) {}
    }
  }

  async function disconnectSoundCloud() {
    const api = getApi();
    const m = models.soundcloud;
    if (!api || typeof api.soundcloudDisconnect !== 'function') {
      m.error = 'Disconnecting SoundCloud is unavailable in this environment.';
      renderAll();
      return;
    }

    try {
      const res = await api.soundcloudDisconnect();
      if (res && res.success === false) {
        m.error = res.error || 'Failed to disconnect SoundCloud.';
        renderAll();
        notifyToast(m.error, 'error');
        return;
      }
    } catch (err) {
      m.error = (err && err.message) || 'Failed to disconnect SoundCloud.';
      renderAll();
      notifyToast(m.error, 'error');
      return;
    }

    rememberCancelledOp(m.operationId);
    m.statusFetchSeq += 1;
    m.operationId = null;
    m.state = m.configured ? STATES.READY : STATES.CONFIG_REQUIRED;
    m.connected = false;
    m.account = null;
    m.reauthRequired = false;
    m.busy = false;
    m.error = '';
    m.message = 'SoundCloud disconnected.';
    renderAll();
    dispatchStateChange('soundcloud');
    notifyToast('Disconnected SoundCloud account.', 'info');
  }

  function copyTextWithFeedback(btn, value) {
    const clean = (value || '').trim();
    if (!clean || clean === '--') return;
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return;
    navigator.clipboard.writeText(clean).then(() => {
      if (!btn) return;
      const orig = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = orig; }, 1200);
    }).catch(() => {});
  }

  function selectProvider(provider, focusTab) {
    if (!PROVIDERS.includes(provider)) provider = 'youtube';
    activeProvider = provider;
    const d = dom();
    const tabMap = {
      youtube: [d.tabYoutube, d.paneYoutube],
      spotify: [d.tabSpotify, d.paneSpotify],
      soundcloud: [d.tabSoundcloud, d.paneSoundcloud]
    };
    for (const key of PROVIDERS) {
      const [tab, pane] = tabMap[key];
      const active = key === provider;
      if (tab) {
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
        tab.setAttribute('tabindex', active ? '0' : '-1');
        if (active && focusTab) tab.focus();
      }
      setHidden(pane, !active);
    }
    if (provider === 'youtube') {
      refreshYoutubeProfiles();
    } else if (provider === 'spotify') {
      loadSpotifyConfig();
    }
  }

  function attachIpcListenersOnce() {
    if (listenersAttached) return;
    const api = getApi();
    if (!api) return;
    listenersAttached = true;

    const ytmSub = api.onBrowserLoginPairingResult || api.onBrowserLoginResult;
    if (typeof ytmSub === 'function') {
      const unsub = ytmSub.call(api, (payload) => applyYoutubeStatusPayload(payload, true));
      if (typeof unsub === 'function') unsubscribers.push(unsub);
    }

    if (typeof api.onExternalSessionResult === 'function') {
      const unsub = api.onExternalSessionResult((payload) => applySpotifyStatusPayload(payload, true));
      if (typeof unsub === 'function') unsubscribers.push(unsub);
    }

    if (typeof api.onExternalSessionState === 'function') {
      const unsub = api.onExternalSessionState((payload) => applySpotifyStatusPayload(payload, true));
      if (typeof unsub === 'function') unsubscribers.push(unsub);
    }

    if (typeof api.onSoundCloudState === 'function') {
      const unsub = api.onSoundCloudState((payload) => applySoundCloudStatusPayload(payload, true));
      if (typeof unsub === 'function') unsubscribers.push(unsub);
    }
  }

  function getFocusableElements(container) {
    if (!container) return [];
    return Array.from(
      container.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
    ).filter((el) => el.offsetParent !== null && !el.closest('.hidden'));
  }

  function handleGlobalKeydown(e) {
    const d = dom();
    if (!d.dialog || !d.dialog.classList.contains('visible')) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }

    if (e.key === 'Tab') {
      const focusables = getFocusableElements(d.dialog);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  function attachDomListenersOnce() {
    if (initialized) return;
    const d = dom();
    if (!d.dialog) return;
    initialized = true;

    if (d.btnClose) d.btnClose.addEventListener('click', close);
    if (d.btnRefreshAll) d.btnRefreshAll.addEventListener('click', () => refreshAll());

    d.dialog.addEventListener('click', (e) => {
      // Backdrop click dismisses cleanly without marking connected or breaking active flows.
      if (e.target === d.dialog) close();
    });

    document.addEventListener('keydown', handleGlobalKeydown);

    if (d.tabYoutube) d.tabYoutube.addEventListener('click', () => selectProvider('youtube', false));
    if (d.tabSpotify) d.tabSpotify.addEventListener('click', () => selectProvider('spotify', false));
    if (d.tabSoundcloud) d.tabSoundcloud.addEventListener('click', () => selectProvider('soundcloud', false));

    if (d.tabsBar) {
      d.tabsBar.addEventListener('keydown', (e) => {
        const idx = PROVIDERS.indexOf(activeProvider);
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          selectProvider(PROVIDERS[(idx + 1) % PROVIDERS.length], true);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          selectProvider(PROVIDERS[(idx - 1 + PROVIDERS.length) % PROVIDERS.length], true);
        } else if (e.key === 'Home') {
          e.preventDefault();
          selectProvider(PROVIDERS[0], true);
        } else if (e.key === 'End') {
          e.preventDefault();
          selectProvider(PROVIDERS[PROVIDERS.length - 1], true);
        }
      });
    }

    // YouTube Music actions
    if (d.ytmOpenBrowser) d.ytmOpenBrowser.addEventListener('click', openYoutubeSystemBrowser);
    if (d.ytmStartPairing) d.ytmStartPairing.addEventListener('click', startYoutubePairing);
    if (d.ytmCancelPairing) d.ytmCancelPairing.addEventListener('click', cancelYoutubeFlow);
    if (d.ytmRetry) d.ytmRetry.addEventListener('click', startYoutubePairing);
    if (d.ytmDisconnect) d.ytmDisconnect.addEventListener('click', disconnectYoutube);
    if (d.ytmRefreshProfiles) d.ytmRefreshProfiles.addEventListener('click', refreshYoutubeProfiles);
    if (d.ytmCopyPort) d.ytmCopyPort.addEventListener('click', () => copyTextWithFeedback(d.ytmCopyPort, d.ytmPairingPort ? d.ytmPairingPort.textContent : ''));
    if (d.ytmCopyNonce) d.ytmCopyNonce.addEventListener('click', () => copyTextWithFeedback(d.ytmCopyNonce, d.ytmPairingNonce ? d.ytmPairingNonce.textContent : ''));
    if (d.ytmCopyAll) {
      d.ytmCopyAll.addEventListener('click', () => {
        const port = d.ytmPairingPort ? d.ytmPairingPort.textContent.trim() : '';
        const nonce = d.ytmPairingNonce ? d.ytmPairingNonce.textContent.trim() : '';
        if (port && port !== '--' && nonce && nonce !== '--') {
          copyTextWithFeedback(d.ytmCopyAll, `Port: ${port}\nNonce: ${nonce}`);
        }
      });
    }
    if (d.ytmExportExt) {
      d.ytmExportExt.addEventListener('click', async () => {
        const api = getApi();
        if (!api || typeof api.browserLoginExportExtension !== 'function') return;
        d.ytmExportExt.disabled = true;
        try {
          const res = await api.browserLoginExportExtension();
          if (res && res.success) {
            ytmExportedPath = res.filePath || res.path || 'exported';
            setHidden(d.ytmRevealExt, false);
            notifyToast('Eclipse Connect Extension exported.', 'success');
          } else {
            models.youtube.error = (res && res.error) || 'Failed to export extension.';
            renderAll();
          }
        } catch (err) {
          models.youtube.error = (err && err.message) || 'Failed to export extension.';
          renderAll();
        } finally {
          d.ytmExportExt.disabled = false;
        }
      });
    }
    if (d.ytmRevealExt) {
      d.ytmRevealExt.addEventListener('click', async () => {
        const api = getApi();
        if (api && typeof api.browserLoginRevealExportedExtension === 'function') {
          try { await api.browserLoginRevealExportedExtension(); } catch (_) {}
        }
      });
    }
    const openExtMgr = async (browser) => {
      const api = getApi();
      if (api && typeof api.browserLoginOpenExtensionManager === 'function') {
        try { await api.browserLoginOpenExtensionManager(browser); } catch (_) {}
      }
    };
    if (d.ytmOpenChromeExt) d.ytmOpenChromeExt.addEventListener('click', () => openExtMgr('chrome'));
    if (d.ytmOpenEdgeExt) d.ytmOpenEdgeExt.addEventListener('click', () => openExtMgr('edge'));
    if (d.ytmOpenBraveExt) d.ytmOpenBraveExt.addEventListener('click', () => openExtMgr('brave'));
    if (d.ytmOpenImport) {
      d.ytmOpenImport.addEventListener('click', () => {
        close();
        const btn = getEl('btn-open-ytm-import');
        if (btn) btn.click();
      });
    }

    // Spotify actions
    if (d.spClientId) {
      d.spClientId.addEventListener('input', () => {
        spClientIdDirty = true;
        models.spotify.error = '';
        renderSpotify(d);
      });
    }
    if (d.spSaveClientId) d.spSaveClientId.addEventListener('click', () => saveSpotifyClientId(false));
    if (d.spConnect) d.spConnect.addEventListener('click', startSpotifyConnect);
    if (d.spCancel) d.spCancel.addEventListener('click', cancelSpotifyFlow);
    if (d.spRetry) d.spRetry.addEventListener('click', startSpotifyConnect);
    if (d.spDisconnect) d.spDisconnect.addEventListener('click', disconnectSpotify);
    if (d.spOpenImport) {
      d.spOpenImport.addEventListener('click', () => {
        close();
        const btn = getEl('btn-open-spotify-import');
        if (btn) btn.click();
      });
    }

    // SoundCloud actions
    if (d.scConnect) d.scConnect.addEventListener('click', startSoundCloudConnect);
    if (d.scCancel) d.scCancel.addEventListener('click', cancelSoundCloudFlow);
    if (d.scRetry) d.scRetry.addEventListener('click', startSoundCloudConnect);
    if (d.scDisconnect) d.scDisconnect.addEventListener('click', disconnectSoundCloud);
    if (d.scOpenImport) {
      d.scOpenImport.addEventListener('click', () => {
        close();
        const btn = getEl('btn-open-sc-import');
        if (btn) btn.click();
      });
    }

    // Settings SoundCloud Connect button (YTM and Spotify hook up in import.js / app.js)
    if (d.settingsScBtn) {
      d.settingsScBtn.addEventListener('click', () => open('soundcloud'));
    }
  }

  function open(provider) {
    attachDomListenersOnce();
    attachIpcListenersOnce();
    const d = dom();
    if (!d.dialog) return;
    if (!d.dialog.classList.contains('visible')) {
      previouslyFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    d.dialog.classList.remove('hidden');
    d.dialog.classList.add('visible');
    selectProvider(provider || activeProvider || 'youtube', true);
    refreshAll();
  }

  function close() {
    const d = dom();
    if (!d.dialog) return;
    d.dialog.classList.remove('visible');
    d.dialog.classList.add('hidden');
    if (previouslyFocusedEl && typeof previouslyFocusedEl.focus === 'function') {
      try { previouslyFocusedEl.focus(); } catch (_) {}
    }
    previouslyFocusedEl = null;
  }

  function getState(provider) {
    if (provider && models[provider]) {
      return { ...models[provider] };
    }
    return {
      youtube: { ...models.youtube },
      spotify: { ...models.spotify },
      soundcloud: { ...models.soundcloud }
    };
  }

  function bootstrap() {
    attachDomListenersOnce();
    attachIpcListenersOnce();
    renderAll();
    refreshAll();
  }

  window.IntegrationCenter = {
    STATES,
    open,
    close,
    refreshAll,
    getState,
    selectProvider
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  } else {
    bootstrap();
  }
})();
