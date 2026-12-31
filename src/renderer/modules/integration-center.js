// src/renderer/modules/integration-center.js
// JavaScript (Browser ES2020) / src/renderer/modules/integration-center.js / Electron Renderer / Eclipse PC
(function initUnifiedIntegrationCenter() {
  'use strict';

  const STATES = Object.freeze({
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

  const VALID_STATES = new Set(Object.values(STATES));
  const PROVIDERS = ['youtube', 'spotify', 'soundcloud'];
  const MAX_CANCELLED_OP_HISTORY = 40;
  const CLOSE_TRANSITION_MS = 200;

  const PROVIDER_META = Object.freeze({
    youtube: {
      name: 'YouTube Music',
      connectLabel: 'Connect YouTube Music',
      reconnectLabel: 'Reconnect YouTube Music',
      statusAccent: '#4ade80',
      connectedFallback: 'YouTube Music session verified and connected.',
      waitingMessage: 'Complete Google authorization in your default browser to connect YouTube Music.',
      verifyingMessage: 'Verifying your YouTube Music session...'
    },
    spotify: {
      name: 'Spotify',
      connectLabel: 'Connect Spotify',
      reconnectLabel: 'Reconnect Spotify',
      statusAccent: '#1ed760',
      connectedFallback: 'Spotify session verified and connected.',
      waitingMessage: 'Finish signing in to Spotify in the popup window.',
      verifyingMessage: 'Verifying your Spotify session...'
    },
    soundcloud: {
      name: 'SoundCloud',
      connectLabel: 'Connect SoundCloud',
      reconnectLabel: 'Reconnect SoundCloud',
      statusAccent: '#ff8a50',
      connectedFallback: 'SoundCloud session verified and connected.',
      waitingMessage: 'Finish signing in to SoundCloud in the popup window.',
      verifyingMessage: 'Verifying your SoundCloud session...'
    }
  });

  const YTM_PHASE_MESSAGES = Object.freeze({
    requesting_code: 'Requesting code...',
    opening_browser: 'Opening browser...',
    waiting_for_authorization: 'Waiting for Google authorization...',
    callback_received: 'Authorization received...',
    exchanging_token: 'Exchanging authorization token...',
    verifying_account: 'Verifying Google / YouTube account...',
    persisting: 'Saving encrypted session...'
  });
  const YTM_MASTER_KEY_RECOVERY_MESSAGE =
    'Your existing encrypted YouTube Music account file was preserved and cannot be decrypted with the current key. Restore the matching key or reconnect manually after backing up the file.';
  const YTM_OAUTH_CLIENT_SECRET_REQUIRED_MESSAGE =
    "Google Desktop OAuth token exchange requires ECLIPSE_GOOGLE_CLIENT_SECRET (or a confidential OAuth proxy) because Google's token endpoint requires a client secret for Desktop clients.";
  const YTM_YOUTUBE_SIGNUP_REQUIRED_MESSAGE =
    'This Google account does not have a YouTube channel yet. Create a channel on YouTube, then try connecting again.';
  const YTM_OAUTH_SUPPORTED_SUMMARY =
    'Supported via Google Desktop OAuth: Account identity, Liked songs (up to 1,000), Playlists.';
  const YTM_OAUTH_UNAVAILABLE_FALLBACK =
    'Unavailable without session cookies: Saved albums, InnerTube-only data, Playback stream auth, Brand Account switcher.';

  let opCounter = 0;
  let listenersAttached = false;
  let initialized = false;
  let unsubscribers = [];
  let activeProvider = 'youtube';
  let previouslyFocusedEl = null;
  let closeTimer = null;
  let openRafToken = 0;
  let openRaf1 = 0;
  let openRaf2 = 0;
  let resizeBound = false;

  const cancelledOpIds = new Set();

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatNetworkBlockedMessage(provider) {
    const meta = PROVIDER_META[provider] || PROVIDER_META.youtube;
    return `${meta.name} can't be reached on this network. Some internet providers block it. Switch to another network or turn on a VPN, then try again.`;
  }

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

  function createProviderModel() {
    return {
      state: STATES.NOT_CONNECTED,
      connected: false,
      operationId: null,
      statusFetchSeq: 0,
      account: null,
      accounts: [],
      activeAccountId: null,
      pendingToken: '',
      candidates: [],
      googleDataOAuth: null,
      message: '',
      error: '',
      errorCode: '',
      unreachable: false,
      inMemoryOnly: false,
      storageWarning: '',
      ytmPhase: '',
      authMode: '',
      userCode: '',
      limitations: [],
      busy: false
    };
  }

  const models = {
    youtube: createProviderModel(),
    spotify: createProviderModel(),
    soundcloud: createProviderModel()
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

  function getEl(id) {
    return document.getElementById(id);
  }

  function setHidden(el, hidden) {
    if (!el) return;
    el.classList.toggle('hidden', Boolean(hidden));
  }

  function setText(el, value) {
    if (!el) return;
    el.textContent = value == null ? '' : String(value);
  }

  function shouldSkipTransitions() {
    if (typeof window !== 'undefined' && window.matchMedia) {
      try {
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true;
      } catch (_) {}
    }
    const html = document.documentElement;
    const body = document.body;
    if (html && html.classList.contains('eclipse-governor-paused')) return true;
    if (!body) return false;
    return (
      body.classList.contains('perf') ||
      body.classList.contains('unfocused') ||
      body.classList.contains('app-paused') ||
      body.classList.contains('hidden-window')
    );
  }

  function getStateLabel(state) {
    switch (state) {
      case STATES.OPENING: return 'Opening sign-in';
      case STATES.WAITING_FOR_USER: return 'Waiting for sign-in';
      case STATES.VERIFYING: return 'Verifying';
      case STATES.CONNECTED: return 'Connected';
      case STATES.EXPIRED: return 'Expired';
      case STATES.CANCELLED: return 'Cancelled';
      case STATES.FAILED: return 'Failed';
      case STATES.NETWORK_BLOCKED: return 'Unreachable';
      case STATES.NOT_CONNECTED:
      default:
        return 'Not connected';
    }
  }

  function getStateTone(state) {
    switch (state) {
      case STATES.CONNECTED: return 'connected';
      case STATES.OPENING:
      case STATES.WAITING_FOR_USER:
      case STATES.VERIFYING:
        return 'pending';
      case STATES.EXPIRED:
        return 'warning';
      case STATES.FAILED:
      case STATES.NETWORK_BLOCKED:
        return 'error';
      case STATES.CANCELLED:
      case STATES.NOT_CONNECTED:
      default:
        return 'idle';
    }
  }

  function isActiveFlowState(state) {
    return (
      state === STATES.OPENING ||
      state === STATES.WAITING_FOR_USER ||
      state === STATES.VERIFYING
    );
  }

  function normalizeState(rawState, fallback) {
    const upper = typeof rawState === 'string' ? rawState.trim().toUpperCase() : '';
    if (VALID_STATES.has(upper)) return upper;
    if (upper === 'OPENING_BROWSER' || upper === 'LAUNCHING') return STATES.OPENING;
    if (upper === 'WAITING_FOR_CALLBACK' || upper === 'PAIRING' || upper === 'SIGNING_IN') return STATES.WAITING_FOR_USER;
    if (upper === 'READY_CONNECTED') return STATES.CONNECTED;
    if (upper === 'REAUTH_REQUIRED') return STATES.EXPIRED;
    if (upper === 'CANCELED') return STATES.CANCELLED;
    if (upper === 'ERROR') return STATES.FAILED;
    if (upper === 'DISCONNECTED' || upper === 'UNPAIRED' || upper === 'READY') return STATES.NOT_CONNECTED;
    return fallback || STATES.NOT_CONNECTED;
  }

  function sanitizeAvatarUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!trimmed) return '';
    return /^https:\/\//i.test(trimmed) ? trimmed : '';
  }

  function sanitizeAccount(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : (typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : '');
    const displayName =
      (typeof raw.displayName === 'string' && raw.displayName.trim()) ||
      (typeof raw.name === 'string' && raw.name.trim()) ||
      (typeof raw.username === 'string' && raw.username.trim()) ||
      (typeof raw.handle === 'string' && raw.handle.trim()) ||
      (typeof raw.email === 'string' && raw.email.trim()) ||
      '';
    const sub =
      (typeof raw.handle === 'string' && raw.handle.trim() && raw.handle.trim() !== displayName ? raw.handle.trim() : '') ||
      (typeof raw.email === 'string' && raw.email.trim() && raw.email.trim() !== displayName ? raw.email.trim() : '') ||
      '';
    const avatarUrl = sanitizeAvatarUrl(raw.avatarUrl || raw.avatar || '');
    if (!id && !displayName && !sub && !avatarUrl) return null;
    return {
      id,
      displayName: displayName || 'Connected account',
      sub,
      avatarUrl,
      expired: Boolean(raw.expired),
      isActive: Boolean(raw.isActive)
    };
  }

  function sanitizeAccountsList(rawList, activeId) {
    if (!Array.isArray(rawList)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
      const clean = sanitizeAccount(item);
      if (!clean) continue;
      if (clean.id) {
        if (seen.has(clean.id)) continue;
        seen.add(clean.id);
      }
      if (activeId && clean.id === activeId) {
        clean.isActive = true;
      }
      out.push(clean);
    }
    return out;
  }

  function getPrefix(provider) {
    if (provider === 'youtube') return 'ic-ytm';
    if (provider === 'spotify') return 'ic-sp';
    return 'ic-sc';
  }

  function dom() {
    return {
      dialog: getEl('integration-center-dialog'),
      btnClose: getEl('ic-btn-close'),
      btnRefreshAll: getEl('ic-refresh-all'),
      tabsBar: getEl('ic-tabs'),
      body: getEl('ic-body'),
      tabs: {
        youtube: getEl('ic-tab-youtube'),
        spotify: getEl('ic-tab-spotify'),
        soundcloud: getEl('ic-tab-soundcloud')
      },
      panes: {
        youtube: getEl('ic-pane-youtube'),
        spotify: getEl('ic-pane-spotify'),
        soundcloud: getEl('ic-pane-soundcloud')
      },
      tabDots: {
        youtube: getEl('ic-tab-dot-youtube'),
        spotify: getEl('ic-tab-dot-spotify'),
        soundcloud: getEl('ic-tab-dot-soundcloud')
      },
      settings: {
        youtube: { status: getEl('settings-ytm-account-status'), btn: getEl('btn-settings-connect-ytm') },
        spotify: { status: getEl('settings-spotify-account-status'), btn: getEl('btn-open-external-session') },
        soundcloud: { status: getEl('settings-soundcloud-account-status'), btn: getEl('btn-settings-connect-soundcloud') }
      },
      ytmGoogleOauthBadge: getEl('ic-ytm-google-oauth-badge'),
      ytmCandidatesWrap: getEl('ic-ytm-candidates-wrap'),
      ytmCandidatesList: getEl('ic-ytm-candidates-list')
    };
  }

  function getProviderDom(provider) {
    const p = getPrefix(provider);
    return {
      badge: getEl(`${p}-state-badge`),
      blockedBanner: getEl(`${p}-blocked-banner`),
      blockedText: getEl(`${p}-blocked-text`),
      blockedRetry: getEl(`${p}-blocked-retry`),
      blockedClose: getEl(`${p}-blocked-close`),
      storageBanner: getEl(`${p}-storage-banner`),
      accountSection: getEl(`${p}-account-section`),
      accountAvatar: getEl(`${p}-account-avatar`),
      accountName: getEl(`${p}-account-name`),
      accountMeta: getEl(`${p}-account-meta`),
      accountStatusPill: getEl(`${p}-account-status-pill`),
      accountList: getEl(`${p}-accounts-list`),
      disconnect: getEl(`${p}-disconnect`),
      connect: getEl(`${p}-connect`),
      cancel: getEl(`${p}-cancel`),
      message: getEl(`${p}-message`),
      openImport: getEl(`${p}-open-import`)
    };
  }

  function isEventStale(provider, payload) {
    if (!payload || typeof payload !== 'object') return true;
    const m = models[provider];
    const opId = typeof payload.operationId === 'string' && payload.operationId.trim()
      ? payload.operationId.trim()
      : null;
    if (!opId) {
      // Never allow an unfenced event without operationId to override an active or recently cancelled flow.
      if (m.operationId || isActiveFlowState(m.state) || m.state === STATES.CANCELLED) {
        return true;
      }
      return false;
    }
    if (cancelledOpIds.has(opId)) return true;
    if (m.operationId && opId !== m.operationId) return true;
    return false;
  }

  function dispatchStateChange(provider) {
    const m = models[provider];
    try {
      window.dispatchEvent(new CustomEvent('eclipse:integration-state-change', {
        detail: {
          provider,
          state: m.state,
          connected: m.connected,
          account: m.account ? { ...m.account } : null,
          accounts: m.accounts.map((a) => ({ ...a })),
          activeAccountId: m.activeAccountId,
          errorCode: m.errorCode,
          unreachable: m.unreachable
        }
      }));
    } catch (_) {}
  }

  function updateBadgeEl(el, state) {
    if (!el) return;
    el.textContent = getStateLabel(state);
    el.dataset.state = state;
    el.dataset.tone = getStateTone(state);
  }

  function setInlineMessage(el, text, tone) {
    if (!el) return;
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) {
      el.textContent = '';
      el.dataset.tone = 'info';
      el.classList.add('hidden');
      return;
    }
    el.textContent = clean;
    el.dataset.tone = tone || 'info';
    el.classList.remove('hidden');
  }

  function updateSettingsCards() {
    const d = dom();
    for (const provider of PROVIDERS) {
      const card = d.settings[provider];
      const meta = PROVIDER_META[provider];
      const m = models[provider];
      if (card.status) {
        if (m.connected) {
          card.status.textContent = (m.account && m.account.displayName)
            ? `Connected: ${m.account.displayName}`
            : tr('Connected', 'Connected');
          card.status.style.color = meta.statusAccent;
        } else if (m.state === STATES.EXPIRED) {
          card.status.textContent = 'Reconnect required';
          card.status.style.color = '#fbbf24';
        } else if (provider === 'youtube' && m.errorCode === 'MASTER_KEY_RECOVERY_REQUIRED') {
          card.status.textContent = 'Recovery required';
          card.status.style.color = '#fbbf24';
        } else if (provider === 'youtube' && m.errorCode === 'OAUTH_CLIENT_SECRET_REQUIRED') {
          card.status.textContent = 'Configuration required';
          card.status.style.color = '#fbbf24';
        } else if (provider === 'youtube' && m.errorCode === 'YOUTUBE_SIGNUP_REQUIRED') {
          card.status.textContent = 'Channel required';
          card.status.style.color = '#fbbf24';
        } else if (isActiveFlowState(m.state)) {
          card.status.textContent = getStateLabel(m.state);
          card.status.style.color = 'var(--md-sys-color-primary)';
        } else if (m.state === STATES.NETWORK_BLOCKED) {
          card.status.textContent = 'Unreachable on this network';
          card.status.style.color = '#f87171';
        } else if (m.state === STATES.FAILED) {
          card.status.textContent = 'Connection failed';
          card.status.style.color = '#f87171';
        } else {
          card.status.textContent = tr('Not connected', 'Not connected');
          card.status.style.color = 'var(--md-sys-color-outline)';
        }
      }
      if (card.btn) {
        if (m.connected) {
          card.btn.textContent = tr('Manage', 'Manage');
        } else if (m.state === STATES.EXPIRED) {
          card.btn.textContent = tr('Reconnect', 'Reconnect');
        } else {
          card.btn.textContent = tr('Connect', 'Connect');
        }
        card.btn.disabled = false;
      }
    }
  }

  function renderTabDots(d) {
    for (const provider of PROVIDERS) {
      const dot = d.tabDots[provider];
      if (!dot) continue;
      dot.dataset.tone = getStateTone(models[provider].state);
    }
  }

  function renderAccountSwitcher(provider, pd, m) {
    if (!pd.accountList) return;
    pd.accountList.textContent = '';

    const accounts = Array.isArray(m.accounts) ? m.accounts : [];
    const activeId = m.activeAccountId || (m.account && m.account.id) || '';
    const inactiveAccounts = accounts.filter((acc) => !activeId || acc.id !== activeId);

    if (accounts.length <= 1 || inactiveAccounts.length === 0) {
      setHidden(pd.accountList, true);
      return;
    }

    const label = document.createElement('div');
    label.className = 'ic-switcher-label';
    label.textContent = 'Switch account';
    pd.accountList.appendChild(label);

    for (const acc of inactiveAccounts) {
      const row = document.createElement('div');
      row.className = 'ic-account-row';

      const switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.className = 'ic-account-switch-btn';
      switchBtn.disabled = isActiveFlowState(m.state);

      if (acc.avatarUrl) {
        const img = document.createElement('img');
        img.className = 'ic-avatar ic-avatar-sm';
        img.src = acc.avatarUrl;
        img.alt = '';
        img.addEventListener('error', () => { img.style.display = 'none'; }, { once: true });
        switchBtn.appendChild(img);
      }

      const info = document.createElement('span');
      info.className = 'ic-account-info';

      const name = document.createElement('span');
      name.className = 'ic-account-name';
      name.textContent = acc.displayName || 'Saved account';
      info.appendChild(name);

      if (acc.expired || acc.sub) {
        const sub = document.createElement('span');
        sub.className = 'ic-account-meta';
        sub.textContent = acc.expired ? 'Expired — sign in again' : acc.sub;
        info.appendChild(sub);
      }

      switchBtn.appendChild(info);

      const actionHint = document.createElement('span');
      actionHint.className = 'ic-switch-pill';
      actionHint.textContent = acc.expired ? 'Reconnect' : 'Switch';
      switchBtn.appendChild(actionHint);

      switchBtn.addEventListener('click', () => {
        if (acc.expired) {
          connectProvider(provider);
        } else if (acc.id) {
          switchAccount(provider, acc.id);
        }
      });

      row.appendChild(switchBtn);

      if (acc.id) {
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'btn-outline-pill ic-btn-xs ic-btn-danger';
        removeBtn.textContent = 'Remove';
        removeBtn.setAttribute('aria-label', `Remove ${acc.displayName || 'saved account'}`);
        removeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          disconnectProvider(provider, acc.id);
        });
        row.appendChild(removeBtn);
      }

      pd.accountList.appendChild(row);
    }

    setHidden(pd.accountList, false);
  }

  function renderCandidates(d) {
    if (!d.ytmCandidatesWrap || !d.ytmCandidatesList) return;
    const m = models.youtube;
    d.ytmCandidatesList.textContent = '';

    if (!Array.isArray(m.candidates) || m.candidates.length === 0) {
      setHidden(d.ytmCandidatesWrap, true);
      return;
    }

    m.candidates.forEach((cand, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ic-candidate-row';

      const identity = document.createElement('span');
      identity.className = 'ic-account-identity';

      const avatar = sanitizeAvatarUrl(cand && (cand.avatarUrl || cand.avatar));
      if (avatar) {
        const img = document.createElement('img');
        img.className = 'ic-avatar ic-avatar-sm';
        img.src = avatar;
        img.alt = '';
        img.addEventListener('error', () => { img.style.display = 'none'; }, { once: true });
        identity.appendChild(img);
      }

      const info = document.createElement('span');
      info.className = 'ic-account-info';

      const name = document.createElement('span');
      name.className = 'ic-candidate-name';
      name.textContent = (cand && (cand.displayName || cand.name || cand.handle)) || `Account ${idx + 1}`;
      info.appendChild(name);

      if (cand && (cand.handle || cand.sub || cand.email)) {
        const meta = document.createElement('span');
        meta.className = 'ic-candidate-meta';
        meta.textContent = cand.handle || cand.sub || cand.email;
        info.appendChild(meta);
      }

      identity.appendChild(info);
      btn.appendChild(identity);

      const candidateIndex = Number.isInteger(cand && cand.index) ? cand.index : idx;
      const tokenForRow = (cand && typeof cand.pendingToken === 'string' && cand.pendingToken.trim())
        ? cand.pendingToken.trim()
        : m.pendingToken;

      btn.addEventListener('click', () => {
        confirmYoutubeCandidate(tokenForRow, candidateIndex);
      });

      d.ytmCandidatesList.appendChild(btn);
    });

    setHidden(d.ytmCandidatesWrap, false);
  }

  function renderYoutubeCapabilitiesNote(pd, m) {
    const hasLimitations = Array.isArray(m.limitations) && m.limitations.length > 0;
    const isTvOAuth = m.authMode === 'yt_tv_device_oauth';
    const isDesktopOAuth = m.authMode === 'google_oauth_desktop';
    const shouldShow = isTvOAuth || isDesktopOAuth || hasLimitations;
    let note = getEl('ic-ytm-capabilities-note');
    if (!shouldShow) {
      if (note) {
        note.textContent = '';
        setHidden(note, true);
      }
      return;
    }
    if (!note && pd.message && pd.message.parentNode && typeof pd.message.parentNode.insertBefore === 'function') {
      note = document.createElement('div');
      note.id = 'ic-ytm-capabilities-note';
      note.className = 'ic-inline-msg';
      note.dataset.tone = 'info';
      note.setAttribute('role', 'note');
      pd.message.parentNode.insertBefore(note, pd.message.nextSibling || null);
    }
    if (!note) return;
    note.textContent = '';
    note.dataset.tone = 'info';

    const supportedLine = document.createElement('div');
    supportedLine.className = 'ic-footnote';
    supportedLine.textContent = isTvOAuth
      ? 'Supported via YouTube TV OAuth: Account identity, Home, Liked songs, Playlists.'
      : YTM_OAUTH_SUPPORTED_SUMMARY;
    note.appendChild(supportedLine);

    const unavailableLine = document.createElement('div');
    unavailableLine.className = 'ic-footnote';
    unavailableLine.textContent = isTvOAuth
      ? 'Unavailable without browser cookies: Full WEB_REMIX cookies, Saved albums parity, Lyrics, Uploads.'
      : YTM_OAUTH_UNAVAILABLE_FALLBACK;
    note.appendChild(unavailableLine);

    if (hasLimitations) {
      const detailLine = document.createElement('div');
      detailLine.className = 'ic-footnote';
      detailLine.textContent = `Limitations: ${m.limitations.join(' · ')}`;
      note.appendChild(detailLine);
    }

    setHidden(note, false);
  }

  function renderProvider(provider, d) {
    const pd = getProviderDom(provider);
    const meta = PROVIDER_META[provider];
    const m = models[provider];
    const isYtmRecovery = provider === 'youtube' && m.errorCode === 'MASTER_KEY_RECOVERY_REQUIRED';
    const isYtmOAuthSecretRequired = provider === 'youtube' && m.errorCode === 'OAUTH_CLIENT_SECRET_REQUIRED';
    const isYtmSignupRequired = provider === 'youtube' && m.errorCode === 'YOUTUBE_SIGNUP_REQUIRED';

    if (isYtmRecovery && pd.badge) {
      pd.badge.textContent = 'Recovery required';
      pd.badge.dataset.state = m.state;
      pd.badge.dataset.tone = 'warning';
    } else if (isYtmOAuthSecretRequired && pd.badge) {
      pd.badge.textContent = 'Setup required';
      pd.badge.dataset.state = m.state;
      pd.badge.dataset.tone = 'warning';
    } else if (isYtmSignupRequired && pd.badge) {
      pd.badge.textContent = 'Channel required';
      pd.badge.dataset.state = m.state;
      pd.badge.dataset.tone = 'warning';
    } else {
      updateBadgeEl(pd.badge, m.state);
    }

    if (provider === 'youtube' && d.ytmGoogleOauthBadge) {
      if (m.googleDataOAuth && m.googleDataOAuth.hasRefreshToken === true) {
        d.ytmGoogleOauthBadge.textContent = 'Legacy Google Data OAuth present (separate from YouTube Music)';
        d.ytmGoogleOauthBadge.dataset.tone = 'idle';
        setHidden(d.ytmGoogleOauthBadge, false);
      } else {
        setHidden(d.ytmGoogleOauthBadge, true);
      }
    }

    const isBlocked = m.state === STATES.NETWORK_BLOCKED;
    if (pd.blockedBanner) {
      setText(pd.blockedText, formatNetworkBlockedMessage(provider));
      setHidden(pd.blockedBanner, !isBlocked);
    }

    if (pd.storageBanner) {
      const warn = m.storageWarning || (m.inMemoryOnly ? 'OS secure credential storage is unavailable; this session is held in memory only.' : '');
      setText(pd.storageBanner, warn);
      setHidden(pd.storageBanner, !warn);
    }

    const hasAccount = Boolean(m.account && (m.connected || m.state === STATES.EXPIRED));
    const hasSavedList = m.accounts.length > 0;
    setHidden(pd.accountSection, !hasAccount && !hasSavedList);

    if (hasAccount) {
      setText(pd.accountName, m.account.displayName || `${meta.name} connected`);
      setText(
        pd.accountMeta,
        m.state === STATES.EXPIRED
          ? 'Session expired — reconnect to continue syncing'
          : (m.account.sub || 'Verified via OS-encrypted vault')
      );
      if (pd.accountStatusPill) {
        pd.accountStatusPill.textContent = m.state === STATES.EXPIRED ? 'Expired' : 'Active';
        pd.accountStatusPill.dataset.tone = m.state === STATES.EXPIRED ? 'warning' : 'connected';
        setHidden(pd.accountStatusPill, false);
      }
      if (pd.accountAvatar) {
        if (m.account.avatarUrl) {
          pd.accountAvatar.src = m.account.avatarUrl;
          pd.accountAvatar.style.display = 'block';
        } else {
          pd.accountAvatar.removeAttribute('src');
          pd.accountAvatar.style.display = 'none';
        }
      }
      setHidden(pd.disconnect, false);
    } else {
      setText(pd.accountName, `${meta.name} account`);
      setText(pd.accountMeta, hasSavedList ? 'Select a saved account below or connect a new one' : '');
      if (pd.accountStatusPill) setHidden(pd.accountStatusPill, true);
      if (pd.accountAvatar) {
        pd.accountAvatar.removeAttribute('src');
        pd.accountAvatar.style.display = 'none';
      }
      setHidden(pd.disconnect, !m.connected);
    }

    renderAccountSwitcher(provider, pd, m);

    if (provider === 'youtube') {
      renderCandidates(d);
    }

    const activeFlow = isActiveFlowState(m.state);
    if (pd.connect) {
      pd.connect.disabled = activeFlow;
      if (m.state === STATES.EXPIRED || isYtmRecovery) {
        pd.connect.textContent = meta.reconnectLabel;
      } else if (m.state === STATES.FAILED || m.state === STATES.NETWORK_BLOCKED) {
        pd.connect.textContent = 'Try again';
      } else if (m.connected) {
        pd.connect.textContent = 'Connect another account';
      } else {
        pd.connect.textContent = meta.connectLabel;
      }
    }
    setHidden(pd.cancel, !activeFlow);

    const isYtmWarningError = isYtmRecovery || isYtmOAuthSecretRequired || isYtmSignupRequired;
    if (isBlocked) {
      setInlineMessage(pd.message, '', 'info');
    } else if (m.error) {
      setInlineMessage(pd.message, m.error, isYtmWarningError ? 'warning' : 'error');
    } else if (m.message) {
      setInlineMessage(pd.message, m.message, m.state === STATES.CONNECTED ? 'success' : 'info');
    } else {
      setInlineMessage(pd.message, '', 'info');
    }

    if (provider === 'youtube') {
      renderYoutubeCapabilitiesNote(pd, m);
    }
  }

  function renderAll() {
    const d = dom();
    renderTabDots(d);
    for (const provider of PROVIDERS) {
      renderProvider(provider, d);
    }
    updateSettingsCards();
  }

  function applyProviderPayload(provider, rawPayload, fromEvent) {
    if (!PROVIDERS.includes(provider)) return;
    if (!rawPayload || typeof rawPayload !== 'object') return;
    if (fromEvent && isEventStale(provider, rawPayload)) return;

    const payload = (rawPayload.status && typeof rawPayload.status === 'object' && !rawPayload.state)
      ? { ...rawPayload.status, ...rawPayload }
      : rawPayload;

    const m = models[provider];
    const meta = PROVIDER_META[provider];

    let hasYtmAuthMode = false;
    let hasYtmLimitations = false;
    if (provider === 'youtube') {
      if (payload.googleDataOAuth && typeof payload.googleDataOAuth === 'object') {
        m.googleDataOAuth = { hasRefreshToken: payload.googleDataOAuth.hasRefreshToken === true };
      } else if (payload.hasRefreshToken === true && payload.ytmConnected !== true && payload.loggedIn !== true) {
        m.googleDataOAuth = { hasRefreshToken: true };
      }
      if (typeof payload.authMode === 'string') {
        hasYtmAuthMode = true;
        m.authMode = payload.authMode.trim().toLowerCase();
        if (m.authMode !== 'google_oauth_desktop' && m.authMode !== 'yt_tv_device_oauth' && !Array.isArray(payload.limitations)) {
          m.limitations = [];
        }
      }
      if (typeof payload.userCode === 'string' && payload.userCode.trim()) {
        m.userCode = payload.userCode.trim().slice(0, 32);
      } else if (payload.userCode === null || payload.connected === true) {
        m.userCode = '';
      } else if (payload.authMode === null) {
        hasYtmAuthMode = true;
        m.authMode = '';
        if (!Array.isArray(payload.limitations)) {
          m.limitations = [];
        }
      }
      if (Array.isArray(payload.limitations)) {
        hasYtmLimitations = true;
        m.limitations = payload.limitations
          .map((item) => (typeof item === 'string' ? item.trim() : ''))
          .filter(Boolean)
          .slice(0, 12);
      }
    }

    if (typeof payload.inMemoryOnly === 'boolean') {
      m.inMemoryOnly = payload.inMemoryOnly;
    }
    if (typeof payload.storageWarning === 'string') {
      m.storageWarning = payload.storageWarning;
    }

    if (typeof payload.activeAccountId === 'string' && payload.activeAccountId.trim()) {
      m.activeAccountId = payload.activeAccountId.trim();
    }

    if (Array.isArray(payload.accounts)) {
      m.accounts = sanitizeAccountsList(payload.accounts, m.activeAccountId);
    }

    const rawAccount = payload.account || payload.ytmAccount || payload.profile || payload.user || null;
    if (rawAccount) {
      const clean = sanitizeAccount(rawAccount);
      if (clean) {
        m.account = clean;
        if (!m.activeAccountId && clean.id) {
          m.activeAccountId = clean.id;
        }
      }
    } else if (m.activeAccountId && m.accounts.length > 0) {
      const found = m.accounts.find((a) => a.id === m.activeAccountId);
      if (found) m.account = found;
    }

    const rawCandidates = Array.isArray(payload.pendingCandidates) && payload.pendingCandidates.length
      ? payload.pendingCandidates
      : (Array.isArray(payload.candidates) && payload.candidates.length ? payload.candidates : []);
    const incomingToken = typeof payload.pendingToken === 'string' ? payload.pendingToken.trim() : '';

    if (provider === 'youtube' && (payload.needsAccountSelection || payload.pendingBrandAccounts || rawCandidates.length > 0)) {
      if (rawCandidates.length > 0) {
        m.candidates = rawCandidates;
        if (incomingToken) m.pendingToken = incomingToken;
        m.state = STATES.VERIFYING;
        m.connected = false;
        m.busy = false;
        m.error = '';
        m.errorCode = '';
        m.unreachable = false;
        m.message = 'Multiple YouTube Music accounts found. Choose the account to connect.';
        renderAll();
        dispatchStateChange(provider);
        return;
      }
    }

    const errorCode = typeof payload.errorCode === 'string' && payload.errorCode.trim()
      ? payload.errorCode.trim().toUpperCase()
      : (typeof payload.code === 'string' ? payload.code.trim().toUpperCase() : '');
    const rawError = typeof payload.errorMessage === 'string' && payload.errorMessage.trim()
      ? payload.errorMessage.trim()
      : (typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : '');
    const rawMessage = typeof payload.message === 'string' ? payload.message.trim() : '';
    const rawYtmPhase = provider === 'youtube'
      ? (
          (typeof payload.ytmPhase === 'string' && payload.ytmPhase.trim()) ||
          (payload.diagnostics && typeof payload.diagnostics.ytmPhase === 'string' && payload.diagnostics.ytmPhase.trim()) ||
          ''
        ).toLowerCase()
      : '';
    const ytmPhaseMsg = (provider === 'youtube' && rawYtmPhase && Object.prototype.hasOwnProperty.call(YTM_PHASE_MESSAGES, rawYtmPhase))
      ? YTM_PHASE_MESSAGES[rawYtmPhase]
      : '';
    const rawStateToken = String(payload.state || payload.status || payload.sessionStatus || '').trim().toUpperCase();

    const normalized = normalizeState(
      payload.state || payload.status || payload.sessionStatus,
      payload.connected === true || payload.ytmConnected === true || payload.loggedIn === true
        ? STATES.CONNECTED
        : STATES.NOT_CONNECTED
    );

    const isCancelled = Boolean(
      payload.cancelled === true ||
      payload.canceled === true ||
      normalized === STATES.CANCELLED
    );
    const isNetworkBlocked = Boolean(
      payload.unreachable === true ||
      normalized === STATES.NETWORK_BLOCKED ||
      errorCode === 'NETWORK_BLOCKED' ||
      errorCode === 'ENOTFOUND' ||
      errorCode === 'ECONNREFUSED'
    );

    if (isNetworkBlocked) {
      m.state = STATES.NETWORK_BLOCKED;
      m.connected = false;
      m.busy = false;
      m.operationId = null;
      m.unreachable = true;
      m.errorCode = 'NETWORK_BLOCKED';
      if (provider === 'youtube') m.ytmPhase = '';
      m.error = formatNetworkBlockedMessage(provider);
      m.message = '';
      renderAll();
      dispatchStateChange(provider);
      return;
    }

    if (isCancelled) {
      m.state = STATES.CANCELLED;
      m.busy = false;
      m.operationId = null;
      m.unreachable = false;
      m.errorCode = errorCode;
      if (provider === 'youtube') m.ytmPhase = '';
      m.error = '';
      m.message = `${meta.name} sign-in cancelled.`;
      renderAll();
      dispatchStateChange(provider);
      return;
    }

    const isConnected = Boolean(
      normalized === STATES.CONNECTED ||
      payload.connected === true ||
      (provider === 'youtube' && (payload.ytmConnected === true || payload.loggedIn === true))
    );

    if (isConnected) {
      if (provider === 'youtube') {
        m.candidates = [];
        m.pendingToken = '';
        m.ytmPhase = '';
      }
      m.state = STATES.CONNECTED;
      m.connected = true;
      m.busy = false;
      m.operationId = null;
      m.unreachable = false;
      m.errorCode = '';
      m.error = '';
      m.message = rawMessage || meta.connectedFallback;
      if (fromEvent && provider === 'youtube' && typeof window.checkGoogleAuthStatus === 'function') {
        try { window.checkGoogleAuthStatus(); } catch (_) {}
      }
      renderAll();
      dispatchStateChange(provider);
      return;
    }

    if (normalized === STATES.EXPIRED || errorCode === 'EXPIRED' || errorCode === 'AUTH' || errorCode === 'SIGNED_OUT') {
      if (!fromEvent && isActiveFlowState(m.state)) return;
      m.state = STATES.EXPIRED;
      m.connected = false;
      m.busy = false;
      m.operationId = null;
      m.unreachable = false;
      m.errorCode = 'EXPIRED';
      if (provider === 'youtube') m.ytmPhase = '';
      m.error = '';
      m.message = rawError || rawMessage || `Your ${meta.name} session expired. Reconnect to continue.`;
      renderAll();
      dispatchStateChange(provider);
      return;
    }

    if (isActiveFlowState(normalized)) {
      if (typeof payload.operationId === 'string' && payload.operationId.trim()) {
        m.operationId = payload.operationId.trim();
      }
      m.state = normalized;
      m.connected = false;
      m.busy = true;
      m.unreachable = false;
      m.errorCode = '';
      m.error = '';
      if (provider === 'youtube') {
        m.ytmPhase = (rawYtmPhase && ytmPhaseMsg) ? rawYtmPhase : '';
      }
      if (provider === 'youtube' && ytmPhaseMsg) {
        m.message = (rawYtmPhase === 'waiting_for_authorization' && m.userCode)
          ? `Enter code ${m.userCode} at youtube.com/activate`
          : ytmPhaseMsg;
      } else if (normalized === STATES.OPENING) {
        m.message = rawMessage || `Opening ${meta.name} sign-in...`;
      } else if (normalized === STATES.WAITING_FOR_USER) {
        m.message = rawMessage || meta.waitingMessage;
      } else {
        m.message = rawMessage || meta.verifyingMessage;
      }
      renderAll();
      dispatchStateChange(provider);
      return;
    }

    const isYtmMasterKeyRecovery = provider === 'youtube' && (
      errorCode === 'MASTER_KEY_RECOVERY_REQUIRED' ||
      rawStateToken === 'MASTER_KEY_RECOVERY_REQUIRED'
    );
    const isYtmOAuthSecretRequired = provider === 'youtube' && (
      errorCode === 'OAUTH_CLIENT_SECRET_REQUIRED' ||
      rawStateToken === 'OAUTH_CLIENT_SECRET_REQUIRED'
    );
    const isYtmSignupRequired = provider === 'youtube' && (
      errorCode === 'YOUTUBE_SIGNUP_REQUIRED' ||
      rawStateToken === 'YOUTUBE_SIGNUP_REQUIRED'
    );

    if (
      normalized === STATES.FAILED ||
      payload.success === false ||
      Boolean(rawError) ||
      isYtmMasterKeyRecovery ||
      isYtmOAuthSecretRequired ||
      isYtmSignupRequired
    ) {
      if (!fromEvent && isActiveFlowState(m.state)) return;
      m.state = STATES.FAILED;
      m.connected = false;
      m.busy = false;
      m.operationId = null;
      m.unreachable = false;
      if (isYtmMasterKeyRecovery) {
        m.errorCode = 'MASTER_KEY_RECOVERY_REQUIRED';
        m.ytmPhase = '';
        m.error = YTM_MASTER_KEY_RECOVERY_MESSAGE;
      } else if (isYtmOAuthSecretRequired) {
        m.errorCode = 'OAUTH_CLIENT_SECRET_REQUIRED';
        m.ytmPhase = '';
        m.error = YTM_OAUTH_CLIENT_SECRET_REQUIRED_MESSAGE;
      } else if (isYtmSignupRequired) {
        m.errorCode = 'YOUTUBE_SIGNUP_REQUIRED';
        m.ytmPhase = '';
        m.error = YTM_YOUTUBE_SIGNUP_REQUIRED_MESSAGE;
      } else {
        m.errorCode = errorCode || 'AUTH_FAILED';
        if (provider === 'youtube') m.ytmPhase = '';
        m.error = rawError || rawMessage || `${meta.name} sign-in did not complete.`;
      }
      m.message = '';
      renderAll();
      dispatchStateChange(provider);
      return;
    }

    if (!fromEvent && isActiveFlowState(m.state)) {
      return;
    }

    m.state = STATES.NOT_CONNECTED;
    m.connected = false;
    m.busy = false;
    m.operationId = null;
    m.unreachable = false;
    m.errorCode = '';
    m.error = '';
    if (m.accounts.length === 0) {
      m.account = null;
      m.activeAccountId = null;
    }
    if (provider === 'youtube') {
      m.candidates = [];
      m.pendingToken = '';
      m.ytmPhase = '';
      if (!hasYtmAuthMode) m.authMode = '';
      if (!hasYtmLimitations) m.limitations = [];
    }
    m.message = rawMessage || '';
    renderAll();
    dispatchStateChange(provider);
  }

  async function refreshAll() {
    const api = getApi();
    if (!api) {
      renderAll();
      return;
    }

    const seqs = {
      youtube: ++models.youtube.statusFetchSeq,
      spotify: ++models.spotify.statusFetchSeq,
      soundcloud: ++models.soundcloud.statusFetchSeq
    };

    if (typeof api.integrationGetAllStatuses === 'function') {
      try {
        const all = await api.integrationGetAllStatuses();
        if (all && typeof all === 'object') {
          const map = {
            youtube: all.youtube || all.ytm,
            spotify: all.spotify,
            soundcloud: all.soundcloud
          };
          for (const provider of PROVIDERS) {
            if (map[provider] && seqs[provider] === models[provider].statusFetchSeq) {
              applyProviderPayload(provider, map[provider], false);
            }
          }
          return;
        }
      } catch (_) {}
    }

    if (typeof api.integrationGetStatus === 'function') {
      const tasks = PROVIDERS.map((provider) =>
        api.integrationGetStatus(provider)
          .then((res) => {
            if (res && seqs[provider] === models[provider].statusFetchSeq) {
              applyProviderPayload(provider, res, false);
            }
          })
          .catch(() => {})
      );
      await Promise.all(tasks);
      return;
    }

    renderAll();
  }

  async function connectProvider(provider) {
    if (!PROVIDERS.includes(provider)) return;
    const api = getApi();
    const m = models[provider];
    const meta = PROVIDER_META[provider];

    if (isActiveFlowState(m.state)) return;

    if (!api || typeof api.integrationConnect !== 'function') {
      m.state = STATES.FAILED;
      m.error = `${meta.name} sign-in is unavailable in this environment.`;
      m.message = '';
      renderAll();
      return;
    }

    const opId = createOperationId(provider);
    m.statusFetchSeq += 1;
    m.operationId = opId;
    m.state = STATES.OPENING;
    m.busy = true;
    m.error = '';
    m.errorCode = '';
    m.unreachable = false;
    m.message = provider === 'youtube' ? YTM_PHASE_MESSAGES.opening_browser : `Opening ${meta.name} sign-in...`;
    if (provider === 'youtube') {
      m.candidates = [];
      m.pendingToken = '';
      m.ytmPhase = 'opening_browser';
    }
    renderAll();

    try {
      const res = await api.integrationConnect({ provider, operationId: opId });
      if (cancelledOpIds.has(opId) || (m.operationId && m.operationId !== opId)) return;
      if (res && typeof res === 'object') {
        applyProviderPayload(provider, { ...res, operationId: res.operationId || opId }, true);
      }
    } catch (err) {
      if (cancelledOpIds.has(opId) || (m.operationId && m.operationId !== opId)) return;
      const errMsg = (err && err.message) || `Failed to connect ${meta.name}.`;
      const unreachable = Boolean(err && (err.unreachable || err.code === 'NETWORK_BLOCKED'));
      applyProviderPayload(provider, {
        operationId: opId,
        state: unreachable ? STATES.NETWORK_BLOCKED : STATES.FAILED,
        errorCode: unreachable ? 'NETWORK_BLOCKED' : ((err && err.code) || 'AUTH_FAILED'),
        errorMessage: unreachable ? formatNetworkBlockedMessage(provider) : errMsg,
        unreachable
      }, true);
    }
  }

  async function cancelProvider(provider) {
    if (!PROVIDERS.includes(provider)) return;
    const api = getApi();
    const m = models[provider];
    const meta = PROVIDER_META[provider];
    const oldOpId = m.operationId;
    rememberCancelledOp(oldOpId);
    m.statusFetchSeq += 1;
    m.operationId = null;
    m.busy = false;
    m.unreachable = false;
    m.error = '';
    m.errorCode = '';
    if (provider === 'youtube') {
      m.candidates = [];
      m.pendingToken = '';
      m.ytmPhase = '';
      m.authMode = '';
      m.limitations = [];
    }
    m.state = STATES.CANCELLED;
    m.message = `${meta.name} sign-in cancelled.`;
    renderAll();
    dispatchStateChange(provider);

    if (api && typeof api.integrationCancel === 'function') {
      try {
        await api.integrationCancel({ provider, operationId: oldOpId || undefined });
      } catch (_) {}
    }
  }

  async function disconnectProvider(provider, accountId) {
    if (!PROVIDERS.includes(provider)) return;
    const api = getApi();
    const m = models[provider];
    const meta = PROVIDER_META[provider];
    const targetId = typeof accountId === 'string' && accountId.trim() ? accountId.trim() : undefined;

    if (!api || typeof api.integrationDisconnect !== 'function') {
      m.error = `Disconnecting ${meta.name} is unavailable in this environment.`;
      renderAll();
      return;
    }

    try {
      const res = await api.integrationDisconnect({ provider, accountId: targetId });
      if (res && res.success === false) {
        m.error = res.errorMessage || res.error || `Failed to disconnect ${meta.name}.`;
        renderAll();
        notifyToast(m.error, 'error');
        return;
      }
      rememberCancelledOp(m.operationId);
      m.statusFetchSeq += 1;
      m.operationId = null;
      m.busy = false;
      m.error = '';
      m.errorCode = '';
      m.unreachable = false;
      if (provider === 'youtube') {
        m.candidates = [];
        m.pendingToken = '';
        m.ytmPhase = '';
      }

      if (res && typeof res === 'object' && (res.state || Array.isArray(res.accounts) || res.connected !== undefined)) {
        applyProviderPayload(provider, res, true);
      } else {
        m.state = STATES.NOT_CONNECTED;
        m.connected = false;
        if (targetId) {
          m.accounts = m.accounts.filter((a) => a.id !== targetId);
          if (m.activeAccountId === targetId) {
            m.activeAccountId = null;
            m.account = null;
          }
        } else {
          m.accounts = [];
          m.activeAccountId = null;
          m.account = null;
          if (provider === 'youtube') {
            m.authMode = '';
            m.limitations = [];
          }
        }
        m.message = `${meta.name} disconnected.`;
        renderAll();
        dispatchStateChange(provider);
      }

      if (provider === 'youtube' && typeof window.checkGoogleAuthStatus === 'function') {
        try { window.checkGoogleAuthStatus(); } catch (_) {}
      }
      notifyToast(`Disconnected ${meta.name}.`, 'info');
    } catch (err) {
      m.error = (err && err.message) || `Failed to disconnect ${meta.name}.`;
      renderAll();
      notifyToast(m.error, 'error');
    }
  }

  async function switchAccount(provider, accountId) {
    if (!PROVIDERS.includes(provider) || !accountId) return;
    const api = getApi();
    const m = models[provider];
    const meta = PROVIDER_META[provider];

    if (!api || typeof api.integrationSwitchAccount !== 'function') {
      m.error = `Switching ${meta.name} accounts is unavailable in this environment.`;
      renderAll();
      return;
    }

    const fetchSeq = ++m.statusFetchSeq;
    m.error = '';
    m.message = `Switching ${meta.name} account...`;
    renderAll();

    try {
      const res = await api.integrationSwitchAccount({ provider, accountId: String(accountId) });
      if (fetchSeq !== m.statusFetchSeq) return;
      if (res && res.success === false) {
        m.error = res.errorMessage || res.error || `Failed to switch ${meta.name} account.`;
        m.message = '';
        renderAll();
        return;
      }
      if (res && typeof res === 'object') {
        applyProviderPayload(provider, res, true);
      } else {
        refreshAll();
      }
    } catch (err) {
      if (fetchSeq !== m.statusFetchSeq) return;
      m.error = (err && err.message) || `Failed to switch ${meta.name} account.`;
      m.message = '';
      renderAll();
    }
  }

  async function confirmYoutubeCandidate(pendingToken, candidateIndex) {
    const api = getApi();
    const m = models.youtube;
    if (!api || typeof api.integrationConfirmCandidate !== 'function') {
      m.state = STATES.FAILED;
      m.error = 'Account selection is unavailable in this environment.';
      renderAll();
      return;
    }
    if (!pendingToken || !Number.isInteger(candidateIndex) || candidateIndex < 0) {
      m.state = STATES.FAILED;
      m.error = 'This account selection session expired. Please try connecting again.';
      m.candidates = [];
      m.pendingToken = '';
      renderAll();
      return;
    }

    const opId = createOperationId('youtube');
    m.statusFetchSeq += 1;
    m.operationId = opId;
    m.state = STATES.VERIFYING;
    m.busy = true;
    m.candidates = [];
    m.pendingToken = '';
    m.ytmPhase = '';
    m.error = '';
    m.message = 'Confirming selected YouTube Music account...';
    renderAll();

    try {
      const res = await api.integrationConfirmCandidate({ pendingToken, candidateIndex });
      if (cancelledOpIds.has(opId) || (m.operationId && m.operationId !== opId)) return;
      applyProviderPayload('youtube', { ...(res || {}), operationId: opId }, true);
    } catch (err) {
      if (cancelledOpIds.has(opId) || (m.operationId && m.operationId !== opId)) return;
      applyProviderPayload('youtube', {
        operationId: opId,
        state: STATES.FAILED,
        errorMessage: (err && err.message) || 'Failed to confirm selected account.'
      }, true);
    }
  }

  function syncTabOrientation() {
    const d = dom();
    if (!d.tabsBar) return;
    d.tabsBar.setAttribute('aria-orientation', window.innerWidth <= 600 ? 'horizontal' : 'vertical');
  }

  function selectProvider(provider, focusTab) {
    if (!PROVIDERS.includes(provider)) provider = 'youtube';
    activeProvider = provider;
    const d = dom();
    for (const key of PROVIDERS) {
      const tab = d.tabs[key];
      const pane = d.panes[key];
      const active = key === provider;
      if (tab) {
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
        tab.setAttribute('tabindex', active ? '0' : '-1');
        if (active && focusTab) tab.focus();
      }
      if (pane) {
        pane.classList.toggle('active', active);
        pane.classList.toggle('hidden', !active);
      }
    }
    if (d.body) {
      d.body.scrollTop = 0;
    }
  }

  function attachIpcListenersOnce() {
    if (listenersAttached) return;
    const api = getApi();
    if (!api) return;
    listenersAttached = true;

    if (typeof api.onIntegrationState === 'function') {
      const unsub = api.onIntegrationState((payload) => {
        if (!payload || typeof payload !== 'object') return;
        const provider = typeof payload.provider === 'string' ? payload.provider.trim().toLowerCase() : '';
        if (PROVIDERS.includes(provider)) {
          applyProviderPayload(provider, payload, true);
        } else if (payload.youtube || payload.spotify || payload.soundcloud) {
          for (const key of PROVIDERS) {
            if (payload[key]) applyProviderPayload(key, payload[key], true);
          }
        }
      });
      if (typeof unsub === 'function') {
        unsubscribers.push(unsub);
      }
    }
  }

  function getFocusableElements(container) {
    if (!container) return [];
    return Array.from(
      container.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
    ).filter((el) => el.offsetParent !== null && !el.closest('.hidden'));
  }

  function isDialogOpen(dialog) {
    return Boolean(dialog && (dialog.classList.contains('visible') || !dialog.classList.contains('hidden')));
  }

  function handleGlobalKeydown(e) {
    const d = dom();
    if (!isDialogOpen(d.dialog)) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      if (isActiveFlowState(models[activeProvider].state)) {
        cancelProvider(activeProvider);
      }
      close();
      return;
    }

    if (e.key === 'Tab') {
      const focusables = getFocusableElements(d.dialog);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (!d.dialog.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  function bindSettingsTrigger(btnEl, provider) {
    if (!btnEl || btnEl.dataset.icBound === '1') return;
    btnEl.dataset.icBound = '1';
    btnEl.addEventListener('click', () => open(provider));
  }

  function attachDomListenersOnce() {
    if (initialized) return;
    const d = dom();
    if (!d.dialog) return;
    initialized = true;

    if (d.btnClose) d.btnClose.addEventListener('click', close);
    if (d.btnRefreshAll) d.btnRefreshAll.addEventListener('click', () => refreshAll());

    d.dialog.addEventListener('click', (e) => {
      if (e.target === d.dialog) close();
    });

    document.addEventListener('keydown', handleGlobalKeydown, true);

    if (!resizeBound) {
      resizeBound = true;
      window.addEventListener('resize', syncTabOrientation);
    }
    syncTabOrientation();

    for (const provider of PROVIDERS) {
      const tab = d.tabs[provider];
      if (tab) {
        tab.addEventListener('click', () => selectProvider(provider, false));
      }
    }

    if (d.tabsBar) {
      d.tabsBar.addEventListener('keydown', (e) => {
        const idx = PROVIDERS.indexOf(activeProvider);
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          e.preventDefault();
          selectProvider(PROVIDERS[(idx + 1) % PROVIDERS.length], true);
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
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

    const importBtnTargets = {
      youtube: 'btn-open-ytm-import',
      spotify: 'btn-open-spotify-import',
      soundcloud: 'btn-open-sc-import'
    };

    for (const provider of PROVIDERS) {
      const pd = getProviderDom(provider);
      if (pd.connect) pd.connect.addEventListener('click', () => connectProvider(provider));
      if (pd.cancel) pd.cancel.addEventListener('click', () => cancelProvider(provider));
      if (pd.disconnect) pd.disconnect.addEventListener('click', () => {
        const activeId = models[provider].activeAccountId || (models[provider].account && models[provider].account.id) || undefined;
        disconnectProvider(provider, activeId);
      });
      if (pd.blockedRetry) pd.blockedRetry.addEventListener('click', () => connectProvider(provider));
      if (pd.blockedClose) pd.blockedClose.addEventListener('click', close);
      if (pd.openImport) {
        pd.openImport.addEventListener('click', () => {
          close();
          const btn = getEl(importBtnTargets[provider]);
          if (btn) btn.click();
        });
      }
      bindSettingsTrigger(d.settings[provider].btn, provider);
    }
  }

  function clearOpenRafs() {
    openRafToken += 1;
    if (openRaf1) { cancelAnimationFrame(openRaf1); openRaf1 = 0; }
    if (openRaf2) { cancelAnimationFrame(openRaf2); openRaf2 = 0; }
  }

  function open(provider) {
    attachDomListenersOnce();
    attachIpcListenersOnce();
    const d = dom();
    if (!d.dialog) return;

    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    clearOpenRafs();

    if (!d.dialog.classList.contains('visible')) {
      previouslyFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }

    syncTabOrientation();
    d.dialog.classList.remove('hidden');
    selectProvider(provider || activeProvider || 'youtube', false);

    const finalizeOpenFocus = () => {
      const activeTab = dom().tabs[activeProvider];
      if (activeTab && typeof activeTab.focus === 'function') {
        try { activeTab.focus(); } catch (_) {}
      }
    };

    if (shouldSkipTransitions()) {
      d.dialog.classList.add('visible');
      finalizeOpenFocus();
    } else {
      const token = openRafToken;
      openRaf1 = requestAnimationFrame(() => {
        openRaf1 = 0;
        if (token !== openRafToken) return;
        openRaf2 = requestAnimationFrame(() => {
          openRaf2 = 0;
          if (token !== openRafToken) return;
          d.dialog.classList.add('visible');
          finalizeOpenFocus();
        });
      });
    }

    refreshAll();
  }

  function close() {
    const d = dom();
    if (!d.dialog) return;

    clearOpenRafs();
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }

    d.dialog.classList.remove('visible');

    const restoreFocus = () => {
      if (previouslyFocusedEl && typeof previouslyFocusedEl.focus === 'function') {
        try { previouslyFocusedEl.focus(); } catch (_) {}
      }
      previouslyFocusedEl = null;
    };

    if (shouldSkipTransitions()) {
      d.dialog.classList.add('hidden');
      restoreFocus();
      return;
    }

    closeTimer = setTimeout(() => {
      closeTimer = null;
      d.dialog.classList.add('hidden');
      restoreFocus();
    }, CLOSE_TRANSITION_MS);
  }

  function getState(provider) {
    if (provider && models[provider]) {
      return {
        ...models[provider],
        account: models[provider].account ? { ...models[provider].account } : null,
        accounts: models[provider].accounts.map((a) => ({ ...a })),
        candidates: models[provider].candidates.map((c) => ({ ...c })),
        limitations: Array.isArray(models[provider].limitations) ? [...models[provider].limitations] : []
      };
    }
    return {
      youtube: getState('youtube'),
      spotify: getState('spotify'),
      soundcloud: getState('soundcloud')
    };
  }

  function destroy() {
    clearOpenRafs();
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    for (const unsub of unsubscribers) {
      try { unsub(); } catch (_) {}
    }
    unsubscribers = [];
    listenersAttached = false;
    if (initialized) {
      document.removeEventListener('keydown', handleGlobalKeydown, true);
      initialized = false;
    }
    if (resizeBound) {
      window.removeEventListener('resize', syncTabOrientation);
      resizeBound = false;
    }
    const capabilitiesNote = getEl('ic-ytm-capabilities-note');
    if (capabilitiesNote && capabilitiesNote.parentNode && typeof capabilitiesNote.parentNode.removeChild === 'function') {
      capabilitiesNote.parentNode.removeChild(capabilitiesNote);
    }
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
    selectProvider,
    destroy,
    _escapeHtml: escapeHtml
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  } else {
    bootstrap();
  }
})();
