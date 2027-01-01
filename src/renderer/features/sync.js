// src/renderer/features/sync.js
// JavaScript (UMD) / src/renderer/features/sync.js / Chromium & Node / Eclipse PC
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../../shared/sync-core'),
      require('./sync-transport')
    );
  } else {
    root.EclipseSync = factory(root.EclipseSyncCore, root.EclipseSyncTransport);
  }
}(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function (syncCore, syncTransport) {
  'use strict';

  const META_STORAGE_KEY = 'eclipse_sync_meta_v1';
  const DISMISS_STORAGE_KEY = 'eclipse_sync_np_dismissed_at';
  const DEFAULT_RECONCILE_MS = 60 * 1000;
  const LOCAL_DEBOUNCE_MS = 400;

  function safeJsonParse(raw, fallback) {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
      return JSON.parse(raw);
    } catch (_) {
      return fallback;
    }
  }

  function createDefaultStorageAdapter() {
    return {
      getItem(key) {
        try { return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null; } catch (_) { return null; }
      },
      setItem(key, val) {
        try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, String(val)); } catch (_) {}
      },
      removeItem(key) {
        try { if (typeof localStorage !== 'undefined') localStorage.removeItem(key); } catch (_) {}
      },
      keys() {
        const out = [];
        try {
          if (typeof localStorage === 'undefined') return out;
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k) out.push(k);
          }
        } catch (_) {}
        return out;
      }
    };
  }

  function createDefaultLibraryPersistAdapter(getProfileId) {
    return {
      async persistPlaylists(playlists) {
        if (!Array.isArray(playlists)) return;
        const pid = getProfileId();
        const api = typeof window !== 'undefined' ? window.electronAPI && window.electronAPI.libraryDb : null;
        if (!api) return;
        const fn = api.replaceAllPlaylists || api.replacePlaylists || api.savePlaylists;
        if (typeof fn !== 'function') return;
        const runner = async () => {
          if (api.replaceAllPlaylists) return api.replaceAllPlaylists(playlists, pid);
          return fn(playlists, 'default', pid);
        };
        if (typeof window !== 'undefined' && typeof window.__eclipseEnqueueLibraryDbWrite === 'function') {
          await window.__eclipseEnqueueLibraryDbWrite('playlists', runner);
        } else {
          await runner();
        }
      },
      async persistFavorites(tracks) {
        if (!Array.isArray(tracks)) return;
        const pid = getProfileId();
        const api = typeof window !== 'undefined' ? window.electronAPI && window.electronAPI.libraryDb : null;
        if (!api || typeof api.saveFavorites !== 'function') return;
        const runner = async () => api.saveFavorites(tracks, 'default', pid);
        if (typeof window !== 'undefined' && typeof window.__eclipseEnqueueLibraryDbWrite === 'function') {
          await window.__eclipseEnqueueLibraryDbWrite('favorites', runner);
        } else {
          await runner();
        }
      },
      async persistAlbums(albums) {
        if (!Array.isArray(albums)) return;
        const pid = getProfileId();
        const api = typeof window !== 'undefined' ? window.electronAPI && window.electronAPI.libraryDb : null;
        if (!api) return;
        const fn = api.replaceAllAlbums || api.replaceAlbums || api.saveAlbums;
        if (typeof fn !== 'function') return;
        const runner = async () => {
          if (api.replaceAllAlbums) return api.replaceAllAlbums(albums, pid);
          return fn(albums, 'default', pid);
        };
        if (typeof window !== 'undefined' && typeof window.__eclipseEnqueueLibraryDbWrite === 'function') {
          await window.__eclipseEnqueueLibraryDbWrite('albums', runner);
        } else {
          await runner();
        }
      }
    };
  }

  function listKeyOf(item) {
    if (item && typeof item === 'object') {
      const id = item.id || item.videoId || item.browseId || item.channelId || item.key || item.name;
      if (typeof id === 'string' && id.trim()) return id.trim();
      if (typeof id === 'number' && Number.isFinite(id)) return String(id);
    }
    return syncCore.fingerprint(item);
  }

  function createEmptyMeta() {
    return {
      lists: {
        playlists: null,
        favorites: null,
        albums: null,
        artists: null,
        history: null
      },
      settings: null
    };
  }

  function createSyncCoordinator(opts) {
    const o = opts || {};
    const storage = o.storageAdapter || createDefaultStorageAdapter();
    const getProfileId = o.getProfileId || (() => {
      try {
        if (typeof window !== 'undefined' && window.EclipseProfiles && typeof window.EclipseProfiles.getActiveId === 'function') {
          return window.EclipseProfiles.getActiveId() || 'default';
        }
      } catch (_) {}
      return 'default';
    });
    const libraryPersist = o.libraryPersistAdapter || createDefaultLibraryPersistAdapter(getProfileId);
    const getEncore = o.getEncore || (() => (typeof window !== 'undefined' && window.EclipseEncore ? window.EclipseEncore : null));
    const cryptoProvider = o.cryptoProvider;
    const nowFn = o.now || (() => Date.now());
    const setTimer = o.setTimeoutImpl || ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = o.clearTimeoutImpl || ((id) => clearTimeout(id));
    const setIntervalImpl = o.setIntervalImpl || ((fn, ms) => setInterval(fn, ms));
    const clearIntervalImpl = o.clearIntervalImpl || ((id) => clearInterval(id));
    const reconcileIntervalMs = Number.isFinite(o.reconcileIntervalMs) && o.reconcileIntervalMs > 0
      ? o.reconcileIntervalMs
      : DEFAULT_RECONCILE_MS;
    const onStatus = typeof o.onStatus === 'function' ? o.onStatus : () => {};
    const onDataApplied = typeof o.onDataApplied === 'function' ? o.onDataApplied : () => {};
    const logFn = typeof o.logger === 'function' ? o.logger : () => {};

    let meta = loadMeta();
    let reconcileTimer = null;
    let debounceTimer = null;
    let pendingLocalCategories = new Set();
    let summaryCache = null;
    let started = false;
    let applyingRemote = false;

    function safeLog(level, msg, data) {
      try {
        logFn(level, msg, data !== undefined ? syncCore.redactForLog(data) : undefined);
      } catch (_) {}
    }

    function loadMeta() {
      const parsed = safeJsonParse(storage.getItem(META_STORAGE_KEY), null);
      const base = createEmptyMeta();
      if (!parsed || typeof parsed !== 'object') return base;
      if (parsed.lists && typeof parsed.lists === 'object') {
        for (const name of syncCore.SYNC_LIST_NAMES) {
          if (parsed.lists[name] && typeof parsed.lists[name] === 'object' && !Array.isArray(parsed.lists[name])) {
            base.lists[name] = parsed.lists[name];
          }
        }
      }
      if (parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)) {
        base.settings = parsed.settings;
      }
      return base;
    }

    function saveMeta() {
      const nowMs = nowFn();
      for (const name of syncCore.SYNC_LIST_NAMES) {
        if (meta.lists[name]) {
          meta.lists[name] = syncCore.pruneMeta(meta.lists[name], nowMs, syncCore.KEEP_TOMBSTONES_MS);
        }
      }
      if (meta.settings) {
        meta.settings = syncCore.pruneMeta(meta.settings, nowMs, syncCore.KEEP_TOMBSTONES_MS);
      }
      storage.setItem(META_STORAGE_KEY, JSON.stringify(meta));
    }

    function readList(listName) {
      const def = syncCore.SYNC_LIST_DEFS[listName];
      if (!def) return [];
      const raw = storage.getItem(def.key);
      if (raw !== null && raw !== undefined) {
        const parsed = safeJsonParse(raw, []);
        return Array.isArray(parsed) ? parsed : [];
      }
      for (const alias of def.aliases) {
        const aliasRaw = storage.getItem(alias);
        if (aliasRaw !== null && aliasRaw !== undefined) {
          const parsed = safeJsonParse(aliasRaw, []);
          if (Array.isArray(parsed)) return parsed;
        }
      }
      return [];
    }

    function readSyncableSettings() {
      const raw = {};
      for (const key of syncCore.SYNC_SETTINGS_ALLOWLIST) {
        const val = storage.getItem(key);
        if (val === null || val === undefined) continue;
        // Parse JSON objects/arrays for structured settings (e.g. eclipse_track_art).
        if (typeof val === 'string' && (val.startsWith('{') || val.startsWith('['))) {
          try {
            raw[key] = JSON.parse(val);
            continue;
          } catch (_) {}
        }
        raw[key] = val;
      }
      return syncCore.filterSyncSettings(raw);
    }

    function getCategories() {
      const cats = summaryCache && summaryCache.categories ? summaryCache.categories : null;
      return {
        library: cats ? cats.library !== false : true,
        history: cats ? cats.history !== false : true,
        settings: cats ? cats.settings !== false : true,
        continue: cats ? cats.continue !== false : true
      };
    }

    function stampAllLocal(baseTimestamp) {
      const nowMs = nowFn();
      const base = baseTimestamp !== undefined ? baseTimestamp : 1;
      for (const name of syncCore.SYNC_LIST_NAMES) {
        const items = readList(name);
        meta.lists[name] = syncCore.stampList(meta.lists[name], items, listKeyOf, nowMs, base);
      }
      const settings = readSyncableSettings();
      meta.settings = syncCore.stampMap(meta.settings, settings, nowMs, base);
      saveMeta();
    }

    function buildDeltaPayload(categoriesOverride) {
      if (!summaryCache || !summaryCache.groupId || !summaryCache.deviceId) return null;
      const cats = categoriesOverride || getCategories();
      stampAllLocal(1);
      const msg = {
        v: syncCore.SCHEMA_VERSION,
        type: 'delta',
        groupId: summaryCache.groupId,
        deviceId: summaryCache.deviceId,
        peerId: `eclipse-${summaryCache.deviceId}`,
        ts: nowFn()
      };
      const lists = {};
      let hasLists = false;
      for (const name of syncCore.SYNC_LIST_NAMES) {
        const def = syncCore.SYNC_LIST_DEFS[name];
        if (!cats[def.cat]) continue;
        const items = readList(name);
        const cap = def.cap || (name === 'playlists' ? syncCore.MAX_PLAYLISTS : syncCore.MAX_LIST_ITEMS);
        lists[name] = {
          items: items.slice(0, cap),
          meta: meta.lists[name] || {}
        };
        hasLists = true;
      }
      if (hasLists) msg.lists = lists;
      if (cats.settings) {
        msg.settings = {
          values: readSyncableSettings(),
          meta: meta.settings || {}
        };
      }
      if (!msg.lists && !msg.settings) return null;
      return msg;
    }

    function readEncoreDbIfAvailable() {
      const encore = getEncore();
      if (!encore || typeof encore.own !== 'function') return null;
      try {
        const raw = encore.own();
        const checked = syncCore.validateEncoreDb(raw);
        return checked.ok ? raw : null;
      } catch (_) {
        return null;
      }
    }

    function writeEncoreDbIfAvailable(mergedDb) {
      const encore = getEncore();
      if (!encore) return false;
      storage.setItem(syncCore.SYNC_SPECIAL_KEYS.listens.key, JSON.stringify(mergedDb));
      if (typeof encore.refresh === 'function') {
        try { encore.refresh(mergedDb); } catch (_) {}
      }
      return true;
    }

    async function applyIncomingDelta(msg) {
      const cats = getCategories();
      const changed = { lists: [], settings: [] };
      const nowMs = nowFn();
      applyingRemote = true;
      try {
        if (msg.lists && typeof msg.lists === 'object') {
          for (const name of Object.keys(msg.lists)) {
            const def = syncCore.SYNC_LIST_DEFS[name];
            if (!def || !cats[def.cat]) continue;
            const localItems = readList(name);
            const localMeta = syncCore.stampList(meta.lists[name], localItems, listKeyOf, nowMs, 1);
            const remoteSection = msg.lists[name];
            const sortFn = def.sortBy === 'playedAtDesc'
              ? (a, b) => (Number(b && b.playedAt) || 0) - (Number(a && a.playedAt) || 0)
              : undefined;
            const res = syncCore.mergeList(
              { items: localItems, meta: localMeta },
              { items: remoteSection.items, meta: remoteSection.meta },
              listKeyOf,
              { sort: sortFn, cap: def.cap }
            );
            meta.lists[name] = res.meta;
            if (res.changed) {
              storage.setItem(def.key, JSON.stringify(res.items));
              if (name === 'playlists') {
                await libraryPersist.persistPlaylists(res.items);
              } else if (name === 'favorites') {
                await libraryPersist.persistFavorites(res.items);
              } else if (name === 'albums') {
                await libraryPersist.persistAlbums(res.items);
              }
              changed.lists.push(name);
            }
          }
        }

        if (msg.settings && cats.settings) {
          const localValues = readSyncableSettings();
          const localMeta = syncCore.stampMap(meta.settings, localValues, nowMs, 1);
          const rValues = msg.settings.values || msg.settings;
          const rMeta = msg.settings.meta || {};
          const res = syncCore.mergeMap(
            { values: localValues, meta: localMeta },
            { values: rValues, meta: rMeta },
            { onlySyncable: true }
          );
          meta.settings = res.meta;
          if (res.changed) {
            for (const key of res.changedKeys) {
              const v = res.values[key];
              if (v === null || v === undefined) {
                storage.removeItem(key);
              } else if (typeof v === 'object') {
                storage.setItem(key, JSON.stringify(v));
              } else {
                storage.setItem(key, String(v));
              }
            }
            changed.settings.push(...res.changedKeys);
          }
        }

        saveMeta();
        if (changed.lists.length > 0 || changed.settings.length > 0) {
          onDataApplied({ kind: 'delta', changed, profileId: getProfileId() });
        }
      } finally {
        applyingRemote = false;
      }
      return changed;
    }

    function applyIncomingListens(msg) {
      if (!getCategories().history) return false;
      const encore = getEncore();
      if (!encore || typeof encore.own !== 'function') return false;
      const localDb = readEncoreDbIfAvailable();
      const checked = syncCore.validateEncoreDb(msg.listens);
      if (!checked.ok) return false;
      const merged = syncCore.mergeEncoreStats(localDb || { v: 1, tracks: {}, days: {} }, msg.listens);
      if (!merged || !merged.changed) return false;
      writeEncoreDbIfAvailable(merged.db);
      onDataApplied({ kind: 'listens', profileId: getProfileId() });
      return true;
    }

    function applyIncomingContinueListening(msg) {
      if (!getCategories().continue) return false;
      const localNp = safeJsonParse(storage.getItem(syncCore.SYNC_SPECIAL_KEYS.np.key), null);
      const dismissedAtRaw = Number(storage.getItem(DISMISS_STORAGE_KEY) || 0);
      const res = syncCore.mergeContinueListening(localNp, msg.np, nowFn(), dismissedAtRaw || 0);
      if (res.changed && res.value) {
        storage.setItem(syncCore.SYNC_SPECIAL_KEYS.np.key, JSON.stringify(res.value));
        onDataApplied({ kind: 'np', value: res.value, profileId: getProfileId() });
        return true;
      }
      return false;
    }

    const transport = syncTransport.createTransport({
      cryptoProvider,
      WebSocketImpl: o.WebSocketImpl,
      RTCPeerConnectionImpl: o.RTCPeerConnectionImpl,
      iceServers: o.iceServers,
      allowInsecureWs: o.allowInsecureWs,
      setTimeoutImpl: setTimer,
      clearTimeoutImpl: clearTimer,
      now: nowFn,
      rng: o.rng,
      logger: safeLog,
      onStateChange: (st) => {
        onStatus({ ...st, summary: summaryCache });
      },
      onPeerAuthenticated: () => {
        syncNow().catch(() => {});
      },
      onPaired: async (info) => {
        summaryCache = info.summary || (await cryptoProvider.getSummary());
        onStatus({ state: 'paired', role: info.role, deviceId: info.deviceId, summary: summaryCache });
        startReconcileTimer();
      },
      onPairingError: (err) => {
        onStatus({ state: 'pairing_error', error: err.reason, summary: summaryCache });
      },
      onMessage: ({ deviceId, message }) => {
        if (!message || !summaryCache) return;
        const guard = syncCore.canAcceptMessageForState({
          profileId: summaryCache.profileId || getProfileId(),
          group: { id: summaryCache.groupId },
          peers: Object.fromEntries((summaryCache.pairedDevices || []).map((d) => [d.deviceId, { name: d.name }]))
        }, message);
        if (!guard.ok) {
          safeLog('warn', 'Blocked incoming sync message', { deviceId, reason: guard.reason });
          return;
        }
        if (message.type === 'delta') {
          applyIncomingDelta(message).then((changed) => {
            if (changed.lists.length > 0 || changed.settings.length > 0) {
              transport.sendToPeer(deviceId, {
                v: syncCore.SCHEMA_VERSION,
                type: 'ack',
                groupId: summaryCache.groupId,
                deviceId: summaryCache.deviceId,
                ts: nowFn(),
                ackId: `${message.deviceId}-${message.ts}`
              });
            }
          }).catch((err) => safeLog('warn', 'Failed to apply delta', { err }));
        } else if (message.type === 'listens') {
          applyIncomingListens(message);
        } else if (message.type === 'np') {
          applyIncomingContinueListening(message);
        }
      },
      onRejected: (info) => {
        safeLog('warn', 'Peer rejected', info);
      }
    });

    function startReconcileTimer() {
      stopReconcileTimer();
      if (!started || !summaryCache || !summaryCache.enabled) return;
      reconcileTimer = setIntervalImpl(() => {
        if (transport.getAuthenticatedPeerIds().length > 0) {
          syncNow().catch(() => {});
        }
      }, reconcileIntervalMs);
      if (reconcileTimer && typeof reconcileTimer.unref === 'function') reconcileTimer.unref();
    }

    function stopReconcileTimer() {
      if (reconcileTimer) {
        clearIntervalImpl(reconcileTimer);
        reconcileTimer = null;
      }
    }

    async function refreshSummary() {
      summaryCache = await cryptoProvider.getSummary();
      onStatus({ state: transport.getState(), connectedPeers: transport.getAuthenticatedPeerIds(), summary: summaryCache });
      return summaryCache;
    }

    async function start() {
      started = true;
      meta = loadMeta();
      await refreshSummary();
      if (summaryCache && summaryCache.enabled && summaryCache.configured && summaryCache.signalingUrl) {
        const res = await transport.start(summaryCache.signalingUrl);
        startReconcileTimer();
        return res;
      }
      return { ok: true, idle: true };
    }

    function stop() {
      started = false;
      stopReconcileTimer();
      if (debounceTimer) {
        clearTimer(debounceTimer);
        debounceTimer = null;
      }
      pendingLocalCategories.clear();
      try { saveMeta(); } catch (_) {}
      transport.stop();
    }

    async function syncNow() {
      await refreshSummary();
      if (!summaryCache || !summaryCache.enabled || !summaryCache.configured) {
        return { ok: false, reason: 'disabled_or_unconfigured' };
      }
      const cats = getCategories();
      const delta = buildDeltaPayload(cats);
      let sent = 0;
      if (delta) {
        sent += transport.broadcast(delta);
      }
      if (cats.history) {
        const encoreDb = readEncoreDbIfAvailable();
        if (encoreDb) {
          sent += transport.broadcast({
            v: syncCore.SCHEMA_VERSION,
            type: 'listens',
            groupId: summaryCache.groupId,
            deviceId: summaryCache.deviceId,
            ts: nowFn(),
            listens: encoreDb
          });
        }
      }
      if (cats.continue) {
        const np = safeJsonParse(storage.getItem(syncCore.SYNC_SPECIAL_KEYS.np.key), null);
        if (np) {
          sent += transport.broadcast({
            v: syncCore.SCHEMA_VERSION,
            type: 'np',
            groupId: summaryCache.groupId,
            deviceId: summaryCache.deviceId,
            ts: nowFn(),
            np
          });
        }
      }
      return { ok: true, sent };
    }

    function notifyLocalChange(category) {
      if (applyingRemote || !started) return;
      if (category) pendingLocalCategories.add(category);
      if (debounceTimer) clearTimer(debounceTimer);
      debounceTimer = setTimer(() => {
        debounceTimer = null;
        pendingLocalCategories.clear();
        stampAllLocal(1);
        if (transport.getAuthenticatedPeerIds().length > 0) {
          syncNow().catch(() => {});
        }
      }, LOCAL_DEBOUNCE_MS);
      if (debounceTimer && typeof debounceTimer.unref === 'function') debounceTimer.unref();
    }

    function publishContinueListening(npEntry) {
      if (!npEntry || typeof npEntry !== 'object') return;
      storage.setItem(syncCore.SYNC_SPECIAL_KEYS.np.key, JSON.stringify(npEntry));
      storage.removeItem(DISMISS_STORAGE_KEY);
      if (started && summaryCache && summaryCache.enabled && getCategories().continue) {
        transport.broadcast({
          v: syncCore.SCHEMA_VERSION,
          type: 'np',
          groupId: summaryCache.groupId,
          deviceId: summaryCache.deviceId,
          ts: nowFn(),
          np: npEntry
        });
      }
    }

    function dismissContinueListening() {
      storage.setItem(DISMISS_STORAGE_KEY, String(nowFn()));
    }

    async function updateConfig(patch) {
      summaryCache = await cryptoProvider.updateConfig(patch);
      if (summaryCache.enabled && summaryCache.configured && summaryCache.signalingUrl && started) {
        await transport.start(summaryCache.signalingUrl);
        startReconcileTimer();
      } else if (!summaryCache.enabled) {
        stopReconcileTimer();
        transport.stop();
      }
      onStatus({ state: transport.getState(), connectedPeers: transport.getAuthenticatedPeerIds(), summary: summaryCache });
      return summaryCache;
    }

    async function leaveGroup() {
      stopReconcileTimer();
      transport.stop();
      summaryCache = await cryptoProvider.leaveGroup();
      meta = createEmptyMeta();
      storage.removeItem(META_STORAGE_KEY);
      onStatus({ state: 'stopped', connectedPeers: [], summary: summaryCache });
      return summaryCache;
    }

    async function unpairDevice(deviceId) {
      summaryCache = await cryptoProvider.removePairedDevice(deviceId);
      onStatus({ state: transport.getState(), connectedPeers: transport.getAuthenticatedPeerIds(), summary: summaryCache });
      return summaryCache;
    }

    return {
      start,
      stop,
      syncNow,
      notifyLocalChange,
      publishContinueListening,
      dismissContinueListening,
      refreshSummary,
      updateConfig,
      leaveGroup,
      unpairDevice,
      createPairingCode: () => transport.startPairingHost(),
      cancelPairingCode: () => transport.cancelPairingHost(),
      joinWithCode: (code, urlOverride) => transport.pairWithCode(code, urlOverride),
      notifyNetworkResume: () => transport.notifyNetworkResume(),
      getSummary: () => summaryCache,
      getConnectedPeers: () => transport.getAuthenticatedPeerIds(),
      transport
    };
  }

  function createIpcCryptoProvider() {
    const vault = typeof window !== 'undefined' && window.electronAPI ? window.electronAPI.syncVault : null;
    if (!vault) return null;
    return {
      getSummary: () => vault.getSummary(),
      getPeerAuthState: () => vault.getPeerAuthState(),
      ensureIdentity: () => vault.ensureIdentity(),
      updateConfig: (patch) => vault.updateConfig(patch),
      createGroup: (opts) => vault.createGroup(opts),
      leaveGroup: () => vault.leaveGroup(),
      removePairedDevice: (deviceId) => vault.removePairedDevice(deviceId),
      computeProof: (params) => vault.computeProof(params),
      verifyProof: (params) => vault.verifyProof(params),
      createPairingSession: () => vault.createPairingSession(),
      cancelPairingSession: () => vault.cancelPairingSession(),
      issuePairingChallenge: (params) => vault.issuePairingChallenge(params),
      verifyPairingAndAccept: (params) => vault.verifyPairingAndAccept(params),
      prepareJoinProof: (params) => vault.prepareJoinProof(params),
      acceptPairing: (params) => vault.acceptPairing(params)
    };
  }

  function mountBrowserSync() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return null;
    const cryptoProvider = createIpcCryptoProvider();
    if (!cryptoProvider) return null;

    let countdownTimer = null;
    let pendingConfirmCode = null;
    let activeCodeExpiresAt = 0;

    function clearEl(el) {
      if (!el) return;
      while (el.firstChild) el.removeChild(el.firstChild);
    }

    function setSwitchVisual(btn, on) {
      if (!btn) return;
      btn.classList.toggle('active', Boolean(on));
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }

    function notify(msg, type) {
      if (typeof window.showToast === 'function') {
        try { window.showToast(msg, type || 'info'); return; } catch (_) {}
      }
      if (type === 'error') console.error('[Sync]', msg);
      else console.info('[Sync]', msg);
    }

    function updateCountdown() {
      const cdEl = document.getElementById('p2p-sync-code-countdown');
      const box = document.getElementById('p2p-sync-code-box');
      if (!activeCodeExpiresAt) {
        if (cdEl) cdEl.textContent = '';
        if (box) box.classList.add('hidden');
        if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
        return;
      }
      const leftSec = Math.max(0, Math.ceil((activeCodeExpiresAt - Date.now()) / 1000));
      if (leftSec <= 0) {
        activeCodeExpiresAt = 0;
        if (cdEl) cdEl.textContent = 'Expired';
        const codeEl = document.getElementById('p2p-sync-code-display');
        if (codeEl) codeEl.textContent = '';
        if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
        return;
      }
      const m = Math.floor(leftSec / 60);
      const s = String(leftSec % 60).padStart(2, '0');
      if (cdEl) cdEl.textContent = `Expires in ${m}:${s}`;
    }

    function renderUI(statusObj) {
      const s = (statusObj && statusObj.summary) || coordinator.getSummary();
      const connectedPeers = (statusObj && statusObj.connectedPeers) || coordinator.getConnectedPeers();

      const statusEl = document.getElementById('p2p-sync-status');
      if (statusEl) {
        if (!s || !s.enabled) statusEl.textContent = 'Off';
        else if (s.vaultStatus === 'CORRUPTED_VAULT') statusEl.textContent = 'Vault Error';
        else if (!s.signalingUrl) statusEl.textContent = 'Needs signaling URL';
        else if (connectedPeers.length > 0) statusEl.textContent = `Connected (${connectedPeers.length})`;
        else if (statusObj && statusObj.state === 'reconnecting') statusEl.textContent = 'Reconnecting...';
        else if (s.configured) statusEl.textContent = 'Waiting for peer online';
        else statusEl.textContent = 'Not paired';
      }

      setSwitchVisual(document.getElementById('btn-p2p-sync-toggle'), Boolean(s && s.enabled));
      const serverInput = document.getElementById('p2p-sync-server-input');
      if (serverInput && document.activeElement !== serverInput && s) {
        serverInput.value = s.signalingUrl || '';
      }

      const cats = (s && s.categories) || {};
      for (const cat of ['library', 'history', 'settings', 'continue']) {
        setSwitchVisual(document.getElementById(`btn-p2p-cat-${cat}`), cats[cat] !== false);
      }

      const devicesEl = document.getElementById('p2p-sync-devices-list');
      if (devicesEl) {
        clearEl(devicesEl);
        const list = (s && s.pairedDevices) || [];
        if (list.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'p2p-sync-empty';
          empty.textContent = 'No paired devices yet.';
          devicesEl.appendChild(empty);
        } else {
          for (const d of list) {
            const row = document.createElement('div');
            row.className = 'p2p-sync-device-row';
            const info = document.createElement('div');
            info.className = 'p2p-sync-device-info';
            const name = document.createElement('span');
            name.className = 'p2p-sync-device-name';
            name.textContent = d.name || 'Paired Device';
            const meta = document.createElement('span');
            meta.className = 'p2p-sync-device-meta';
            const online = connectedPeers.includes(d.deviceId);
            meta.textContent = `${online ? 'Online' : 'Offline'} · ${d.deviceId.slice(0, 8)}`;
            info.appendChild(name);
            info.appendChild(meta);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-outline-pill p2p-sync-unpair-btn';
            btn.textContent = 'Unpair';
            btn.addEventListener('click', () => {
              coordinator.unpairDevice(d.deviceId).then(() => notify('Device unpaired', 'info')).catch((e) => notify(e.message, 'error'));
            });
            row.appendChild(info);
            row.appendChild(btn);
            devicesEl.appendChild(row);
          }
        }
      }
    }

    function showJoinConfirm(rawCode) {
      const code = syncCore.normalizeLinkCode(rawCode);
      if (!syncCore.isValidLinkCode(code)) {
        notify('Invalid 8-character link code', 'error');
        return;
      }
      pendingConfirmCode = code;
      const banner = document.getElementById('p2p-sync-confirm-banner');
      const codeText = document.getElementById('p2p-sync-confirm-code');
      if (codeText) codeText.textContent = code;
      if (banner) banner.classList.remove('hidden');
    }

    function hideJoinConfirm() {
      pendingConfirmCode = null;
      const banner = document.getElementById('p2p-sync-confirm-banner');
      if (banner) banner.classList.add('hidden');
    }

    const coordinator = createSyncCoordinator({
      cryptoProvider,
      onStatus: (st) => renderUI(st),
      onDataApplied: () => {
        try {
          if (typeof window.__eclipseOnSyncDataApplied === 'function') window.__eclipseOnSyncDataApplied();
        } catch (_) {}
      }
    });

    function bindUi() {
      const toggleBtn = document.getElementById('btn-p2p-sync-toggle');
      if (toggleBtn) {
        toggleBtn.addEventListener('click', async () => {
          const cur = coordinator.getSummary();
          const nextEnabled = !(cur && cur.enabled);
          try {
            await coordinator.updateConfig({ enabled: nextEnabled });
            notify(nextEnabled ? 'Peer-to-peer sync enabled' : 'Peer-to-peer sync paused', 'info');
          } catch (err) {
            notify(err && err.message ? err.message : 'Could not update sync state', 'error');
          }
        });
      }

      const saveServerBtn = document.getElementById('btn-p2p-sync-save-server');
      if (saveServerBtn) {
        saveServerBtn.addEventListener('click', async () => {
          const input = document.getElementById('p2p-sync-server-input');
          const url = input ? input.value.trim() : '';
          try {
            await coordinator.updateConfig({ signalingUrl: url });
            notify(url ? 'Signaling server saved' : 'Signaling server cleared', 'success');
          } catch (err) {
            notify(err && err.message ? err.message : 'Signaling URL must use wss://', 'error');
          }
        });
      }

      const genBtn = document.getElementById('btn-p2p-sync-gen-code');
      if (genBtn) {
        genBtn.addEventListener('click', async () => {
          const res = await coordinator.createPairingCode();
          if (!res || !res.ok) {
            notify((res && res.error) || 'Set a wss:// signaling server first', 'error');
            return;
          }
          activeCodeExpiresAt = res.expiresAt;
          const codeEl = document.getElementById('p2p-sync-code-display');
          const box = document.getElementById('p2p-sync-code-box');
          if (codeEl) codeEl.textContent = res.code;
          if (box) box.classList.remove('hidden');
          updateCountdown();
          if (countdownTimer) clearInterval(countdownTimer);
          countdownTimer = setInterval(updateCountdown, 1000);
        });
      }

      const cancelCodeBtn = document.getElementById('btn-p2p-sync-cancel-code');
      if (cancelCodeBtn) {
        cancelCodeBtn.addEventListener('click', async () => {
          await coordinator.cancelPairingCode();
          activeCodeExpiresAt = 0;
          updateCountdown();
        });
      }

      const joinBtn = document.getElementById('btn-p2p-sync-join');
      if (joinBtn) {
        joinBtn.addEventListener('click', () => {
          const input = document.getElementById('p2p-sync-join-input');
          showJoinConfirm(input ? input.value : '');
        });
      }

      const confirmBtn = document.getElementById('btn-p2p-sync-confirm-join');
      if (confirmBtn) {
        confirmBtn.addEventListener('click', async () => {
          const code = pendingConfirmCode;
          hideJoinConfirm();
          if (!code) return;
          const res = await coordinator.joinWithCode(code);
          if (!res || !res.ok) {
            notify((res && res.error) || 'Pairing failed (check code and wss:// signaling server)', 'error');
          } else {
            notify('Connecting to peer with link code...', 'info');
          }
        });
      }

      const cancelConfirmBtn = document.getElementById('btn-p2p-sync-cancel-join');
      if (cancelConfirmBtn) cancelConfirmBtn.addEventListener('click', hideJoinConfirm);

      const syncNowBtn = document.getElementById('btn-p2p-sync-now');
      if (syncNowBtn) {
        syncNowBtn.addEventListener('click', async () => {
          const res = await coordinator.syncNow();
          if (res && res.ok) notify(res.sent > 0 ? 'Sync update sent' : 'No paired peers currently online', 'info');
          else notify('Enable sync and pair a device first', 'error');
        });
      }

      const leaveBtn = document.getElementById('btn-p2p-sync-leave');
      if (leaveBtn) {
        leaveBtn.addEventListener('click', async () => {
          await coordinator.leaveGroup();
          activeCodeExpiresAt = 0;
          updateCountdown();
          notify('Left sync group and cleared encrypted vault', 'info');
        });
      }

      for (const cat of ['library', 'history', 'settings', 'continue']) {
        const btn = document.getElementById(`btn-p2p-cat-${cat}`);
        if (!btn) continue;
        btn.addEventListener('click', async () => {
          const cur = coordinator.getSummary();
          const curVal = cur && cur.categories ? cur.categories[cat] !== false : true;
          try {
            await coordinator.updateConfig({ categories: { [cat]: !curVal } });
          } catch (err) {
            notify(err && err.message ? err.message : 'Failed to update category', 'error');
          }
        });
      }

      const vault = window.electronAPI && window.electronAPI.syncVault;
      if (vault) {
        if (typeof vault.onDeepLinkCode === 'function') {
          vault.onDeepLinkCode((code) => {
            if (code) showJoinConfirm(code);
          });
        }
        if (typeof vault.consumePendingLink === 'function') {
          vault.consumePendingLink().then((res) => {
            if (res && res.code) showJoinConfirm(res.code);
          }).catch(() => {});
        }
        if (typeof vault.onPowerResume === 'function') {
          vault.onPowerResume(() => coordinator.notifyNetworkResume());
        }
      }
      window.addEventListener('online', () => coordinator.notifyNetworkResume());
    }

    const startAll = () => {
      bindUi();
      coordinator.start().catch(() => {});
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startAll);
    } else {
      startAll();
    }

    return {
      ...coordinator,
      showJoinConfirm,
      hideJoinConfirm,
      renderUI,
      createSyncCoordinator
    };
  }

  const browserInstance = (typeof window !== 'undefined' && typeof document !== 'undefined' && syncCore && syncTransport)
    ? mountBrowserSync()
    : null;

  if (browserInstance) {
    return browserInstance;
  }

  return Object.freeze({
    META_STORAGE_KEY,
    DISMISS_STORAGE_KEY,
    DEFAULT_RECONCILE_MS,
    createSyncCoordinator
  });
}));
