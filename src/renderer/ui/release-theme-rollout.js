// src/renderer/ui/release-theme-rollout.js
// Durable post-update theme rollout state machine & allowlisted adapters.
(function (root) {
  'use strict';

  const STATE_KEY = 'eclipse_release_theme_rollout_state';

  function parseSemver(v) {
    return String(v || '0.0.0')
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  }

  function compareVersions(a, b) {
    const pa = parseSemver(a);
    const pb = parseSemver(b);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const na = pa[i] || 0;
      const nb = pb[i] || 0;
      if (na > nb) return 1;
      if (na < nb) return -1;
    }
    return 0;
  }

  function createStorageAdapter(storage) {
    const s = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    return {
      get(key) {
        try { return s ? s.getItem(key) : null; } catch (_) { return null; }
      },
      set(key, val) {
        try { if (s) s.setItem(key, String(val)); } catch (_) {}
      },
      remove(key) {
        try { if (s) s.removeItem(key); } catch (_) {}
      }
    };
  }

  function readState(store) {
    const raw = store.get(STATE_KEY);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_) { return null; }
  }

  function writeState(store, state) {
    store.set(STATE_KEY, JSON.stringify(state));
  }

  const ALLOWLISTED_ADAPTERS = {
    'holiday-tet': {
      backup(store) {
        return {
          tetPref: store.get('eclipse_tet'),
          xmasPref: store.get('eclipse_holiday')
        };
      },
      apply(ctx) {
        const holiday = ctx.root && ctx.root.EclipseHoliday;
        if (holiday && typeof holiday.setTet === 'function') {
          holiday.setTet(true);
          if (typeof holiday.sync === 'function') holiday.sync();
          return true;
        }
        ctx.store.set('eclipse_tet', 'on');
        if (holiday && typeof holiday.sync === 'function') holiday.sync();
        return true;
      },
      revert(ctx, backup) {
        const prev = backup && backup.tetPref;
        const holiday = ctx.root && ctx.root.EclipseHoliday;
        if (prev === null || prev === undefined) {
          ctx.store.remove('eclipse_tet');
        } else {
          ctx.store.set('eclipse_tet', prev);
          if (holiday && typeof holiday.setTet === 'function') {
            holiday.setTet(prev === 'on' || prev === '1');
          }
        }
        if (holiday && typeof holiday.sync === 'function') holiday.sync();
      }
    },
    'holiday-christmas': {
      backup(store) {
        return {
          xmasPref: store.get('eclipse_holiday')
        };
      },
      apply(ctx) {
        const holiday = ctx.root && ctx.root.EclipseHoliday;
        if (holiday && typeof holiday.set === 'function') {
          holiday.set(true);
          if (typeof holiday.sync === 'function') holiday.sync();
          return true;
        }
        ctx.store.set('eclipse_holiday', 'on');
        if (holiday && typeof holiday.sync === 'function') holiday.sync();
        return true;
      },
      revert(ctx, backup) {
        const prev = backup && backup.xmasPref;
        const holiday = ctx.root && ctx.root.EclipseHoliday;
        if (prev === null || prev === undefined) {
          ctx.store.remove('eclipse_holiday');
        } else {
          ctx.store.set('eclipse_holiday', prev);
          if (holiday && typeof holiday.set === 'function') {
            holiday.set(prev === 'on');
          }
        }
        if (holiday && typeof holiday.sync === 'function') holiday.sync();
      }
    }
  };

  function getAdapter(themeId) {
    if (!themeId || typeof themeId !== 'string') return null;
    if (ALLOWLISTED_ADAPTERS[themeId]) return ALLOWLISTED_ADAPTERS[themeId];
    if (themeId.startsWith('preset:')) {
      const presetId = themeId.slice('preset:'.length);
      if (!presetId) return null;
      return {
        backup(store) {
          return { preset: store.get('eclipse_theme_preset') };
        },
        apply(ctx) {
          if (ctx.root && typeof ctx.root.applyThemePreset === 'function') {
            ctx.root.applyThemePreset(presetId);
            return true;
          }
          ctx.store.set('eclipse_theme_preset', presetId);
          return true;
        },
        revert(ctx, backup) {
          const prev = backup && backup.preset;
          if (prev === null || prev === undefined) {
            ctx.store.remove('eclipse_theme_preset');
          } else {
            ctx.store.set('eclipse_theme_preset', prev);
            if (ctx.root && typeof ctx.root.applyThemePreset === 'function') {
              ctx.root.applyThemePreset(prev);
            }
          }
        }
      };
    }
    return null;
  }

  function evaluateUpgradeRollout(opts) {
    const options = opts || {};
    const currentVersion = String(options.currentVersion || '').replace(/^v/i, '');
    const lastSeenVersion = options.lastSeenVersion ? String(options.lastSeenVersion).replace(/^v/i, '') : '';
    const registry = options.registry || { schemaVersion: 1, releases: {} };
    const store = createStorageAdapter(options.storage);
    const ctxRoot = options.root || root;

    if (!currentVersion) return { active: false, reason: 'missing-current-version' };

    const existing = readState(store);
    if (existing && existing.version === currentVersion) {
      if (existing.status === 'resolved' || existing.status === 'reverted') {
        return { active: false, reason: 'already-' + existing.status, state: existing };
      }
      if (existing.status === 'applied') {
        const entry = registry.releases && registry.releases[currentVersion];
        return { active: true, state: existing, entry: entry || null };
      }
      if (existing.status === 'pending_apply') {
        const adapter = getAdapter(existing.themeId);
        if (!adapter) return { active: false, reason: 'unknown-adapter' };
        adapter.apply({ store, root: ctxRoot });
        existing.status = 'applied';
        existing.appliedAt = Date.now();
        writeState(store, existing);
        const entry = registry.releases && registry.releases[currentVersion];
        return { active: true, state: existing, entry: entry || null, retried: true };
      }
    }

    // Never fire on first install, downgrade, or same-version restart
    if (!lastSeenVersion) return { active: false, reason: 'first-install' };
    const cmp = compareVersions(currentVersion, lastSeenVersion);
    if (cmp <= 0) return { active: false, reason: cmp === 0 ? 'same-version' : 'downgrade' };

    const entry = registry.releases && registry.releases[currentVersion];
    if (!entry || !entry.autoApplyOnUpgrade || !entry.featuredThemeId) {
      return { active: false, reason: 'no-rollout-configured' };
    }

    const adapter = getAdapter(entry.featuredThemeId);
    if (!adapter) return { active: false, reason: 'unallowlisted-theme' };

    const state = {
      version: currentVersion,
      previousVersion: lastSeenVersion,
      themeId: entry.featuredThemeId,
      status: 'pending_apply',
      backup: adapter.backup(store),
      createdAt: Date.now()
    };
    writeState(store, state);

    adapter.apply({ store, root: ctxRoot });
    state.status = 'applied';
    state.appliedAt = Date.now();
    writeState(store, state);

    return { active: true, state, entry };
  }

  function keepRolloutTheme(opts) {
    const store = createStorageAdapter(opts && opts.storage);
    const state = readState(store);
    if (!state) return null;
    state.status = 'resolved';
    state.resolvedAt = Date.now();
    writeState(store, state);
    return state;
  }

  function revertRolloutTheme(opts) {
    const options = opts || {};
    const store = createStorageAdapter(options.storage);
    const ctxRoot = options.root || root;
    const state = readState(store);
    if (!state) return null;
    const adapter = getAdapter(state.themeId);
    if (adapter) {
      adapter.revert({ store, root: ctxRoot }, state.backup || {});
    }
    state.status = 'reverted';
    state.revertedAt = Date.now();
    writeState(store, state);
    return state;
  }

  const api = {
    STATE_KEY,
    compareVersions,
    getAdapter,
    evaluateUpgradeRollout,
    keepRolloutTheme,
    revertRolloutTheme
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.EclipseReleaseThemeRollout = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
