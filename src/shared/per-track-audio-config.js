// JavaScript / per-track-audio-config.js / Node & Browser / Per-Track Audio Config Store (LRU + Versioned)
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipsePerTrackAudioConfig = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SCHEMA_VERSION = 1;
  const DEFAULT_MAX_ENTRIES = 500;

  function makeTrackKey(provider, canonicalTrackId) {
    const id = canonicalTrackId != null ? String(canonicalTrackId).trim() : '';
    if (!id) return null;
    const prov = provider != null && String(provider).trim() !== ''
      ? String(provider).trim().toLowerCase()
      : 'unknown';
    return `${prov}::${id}`;
  }

  function createEmptyStore(maxEntries) {
    const limit = Number.isFinite(Number(maxEntries)) && Number(maxEntries) > 0
      ? Math.floor(Number(maxEntries))
      : DEFAULT_MAX_ENTRIES;
    return {
      version: SCHEMA_VERSION,
      maxEntries: limit,
      order: [],
      entries: {}
    };
  }

  function migrateStore(rawData, maxEntries) {
    const limit = Number.isFinite(Number(maxEntries)) && Number(maxEntries) > 0
      ? Math.floor(Number(maxEntries))
      : DEFAULT_MAX_ENTRIES;

    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
      return createEmptyStore(limit);
    }

    // Already v1
    if (rawData.version === SCHEMA_VERSION && rawData.entries && typeof rawData.entries === 'object') {
      const storeLimit = Number.isFinite(Number(rawData.maxEntries)) && Number(rawData.maxEntries) > 0
        ? Math.floor(Number(rawData.maxEntries))
        : limit;
      const entries = {};
      const seen = new Set();
      const order = [];

      if (Array.isArray(rawData.order)) {
        for (let i = 0; i < rawData.order.length; i++) {
          const k = String(rawData.order[i]);
          if (Object.prototype.hasOwnProperty.call(rawData.entries, k) && !seen.has(k)) {
            seen.add(k);
            order.push(k);
            entries[k] = { ...rawData.entries[k] };
          }
        }
      }
      const keys = Object.keys(rawData.entries);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (!seen.has(k) && rawData.entries[k] && typeof rawData.entries[k] === 'object') {
          seen.add(k);
          order.push(k);
          entries[k] = { ...rawData.entries[k] };
        }
      }

      while (order.length > storeLimit) {
        const evicted = order.shift();
        delete entries[evicted];
      }

      return {
        version: SCHEMA_VERSION,
        maxEntries: storeLimit,
        order,
        entries
      };
    }

    // Legacy v0: either { entries: { ... } } or flat map { "provider::id": { ... } }
    const sourceMap = (rawData.entries && typeof rawData.entries === 'object' && !Array.isArray(rawData.entries))
      ? rawData.entries
      : rawData;

    const store = createEmptyStore(limit);
    const keys = Object.keys(sourceMap);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === 'version' || k === 'maxEntries' || k === 'order') continue;
      const val = sourceMap[k];
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const normalizedKey = k.includes('::') ? k : `unknown::${k}`;
      store.entries[normalizedKey] = {
        ...val,
        updatedAt: Number.isFinite(Number(val.updatedAt)) ? Number(val.updatedAt) : Date.now()
      };
      store.order.push(normalizedKey);
    }

    while (store.order.length > store.maxEntries) {
      const evicted = store.order.shift();
      delete store.entries[evicted];
    }

    return store;
  }

  function touchKey(store, key) {
    const idx = store.order.indexOf(key);
    if (idx !== -1) {
      store.order.splice(idx, 1);
    }
    store.order.push(key);
  }

  function getTrackOverride(store, provider, canonicalTrackId) {
    if (!store || !store.entries) return null;
    const key = makeTrackKey(provider, canonicalTrackId);
    if (!key || !Object.prototype.hasOwnProperty.call(store.entries, key)) return null;
    touchKey(store, key);
    return store.entries[key];
  }

  function setTrackOverride(store, provider, canonicalTrackId, override) {
    const target = store && store.version === SCHEMA_VERSION ? store : migrateStore(store);
    const key = makeTrackKey(provider, canonicalTrackId);
    if (!key) return target;

    const existing = Object.prototype.hasOwnProperty.call(target.entries, key)
      ? target.entries[key]
      : {};
    const patch = override && typeof override === 'object' ? override : {};

    target.entries[key] = {
      ...existing,
      ...patch,
      updatedAt: Date.now()
    };
    touchKey(target, key);

    const limit = target.maxEntries || DEFAULT_MAX_ENTRIES;
    while (target.order.length > limit) {
      const evicted = target.order.shift();
      delete target.entries[evicted];
    }

    return target;
  }

  function removeTrackOverride(store, provider, canonicalTrackId) {
    if (!store || !store.entries) return false;
    const key = makeTrackKey(provider, canonicalTrackId);
    if (!key || !Object.prototype.hasOwnProperty.call(store.entries, key)) return false;
    delete store.entries[key];
    const idx = store.order.indexOf(key);
    if (idx !== -1) store.order.splice(idx, 1);
    return true;
  }

  function resolveEffectiveConfig(store, globalConfig, provider, canonicalTrackId) {
    const base = globalConfig && typeof globalConfig === 'object' ? { ...globalConfig } : {};
    const override = getTrackOverride(store, provider, canonicalTrackId);
    if (!override) {
      return {
        ...base,
        _hasTrackOverride: false,
        _trackKey: makeTrackKey(provider, canonicalTrackId)
      };
    }

    const merged = { ...base, ...override };
    delete merged.updatedAt;
    merged._hasTrackOverride = true;
    merged._trackKey = makeTrackKey(provider, canonicalTrackId);
    return merged;
  }

  return {
    SCHEMA_VERSION,
    DEFAULT_MAX_ENTRIES,
    makeTrackKey,
    createEmptyStore,
    migrateStore,
    getTrackOverride,
    setTrackOverride,
    removeTrackOverride,
    resolveEffectiveConfig
  };
}));
