(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    const registry = require('./locale-registry');
    module.exports = factory(registry);
  } else {
    root.EclipseLocaleCore = factory(root.EclipseLocaleRegistry);
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function (registry) {
  'use strict';

  const DEFAULT_LOCALE = 'en';

  const SCRIPT_TO_LOCALE = {
    hans: 'zh-CN',
    hant: 'zh-TW'
  };

  const REGION_TO_LOCALE = {
    VN: 'vi',
    JP: 'ja',
    KR: 'ko',
    CN: 'zh-CN',
    SG: 'zh-CN',
    TW: 'zh-TW',
    HK: 'zh-TW',
    MO: 'zh-TW',
    SA: 'ar',
    EG: 'ar',
    AE: 'ar',
    US: 'en',
    GB: 'en',
    AU: 'en',
    CA: 'en'
  };

  function normalizeBcp47(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const cleaned = raw.trim().replace(/_/g, '-');
    if (!cleaned) return '';

    const parts = cleaned.split('-').filter(Boolean);
    if (parts.length === 0) return '';

    const lang = parts[0].toLowerCase();
    if (lang === 'iw') return 'he';
    if (lang === 'in') return 'id';
    if (lang === 'ji') return 'yi';

    if (lang === 'zh') {
      let script = '';
      let region = '';
      for (let i = 1; i < parts.length; i += 1) {
        const p = parts[i];
        if (p.length === 4) {
          script = p.toLowerCase();
        } else if (p.length === 2 || p.length === 3) {
          region = p.toUpperCase();
        }
      }
      if (script && SCRIPT_TO_LOCALE[script]) return SCRIPT_TO_LOCALE[script];
      if (region === 'TW' || region === 'HK' || region === 'MO') return 'zh-TW';
      if (region === 'CN' || region === 'SG') return 'zh-CN';
      return 'zh-CN';
    }

    if (parts.length >= 2) {
      const second = parts[1];
      if (second.length === 2) {
        return `${lang}-${second.toUpperCase()}`;
      }
      if (second.length === 4 && parts[2] && parts[2].length === 2) {
        return `${lang}-${parts[2].toUpperCase()}`;
      }
    }

    return lang;
  }

  function resolveUiLocale(rawTag, supportedList) {
    const supported = Array.isArray(supportedList) && supportedList.length > 0
      ? supportedList
      : (registry ? registry.getUiLocales().map(l => l.code) : [DEFAULT_LOCALE]);

    const supportedSet = new Set(supported);
    const normalized = normalizeBcp47(rawTag);
    if (!normalized) return DEFAULT_LOCALE;
    if (registry && registry.isTransliterationMode(normalized)) return DEFAULT_LOCALE;

    if (supportedSet.has(normalized)) return normalized;

    const base = normalized.split('-')[0];
    if (supportedSet.has(base)) return base;

    const nearest = supported.find(code => code.split('-')[0] === base);
    if (nearest) return nearest;

    return DEFAULT_LOCALE;
  }

  function detectFirstRunLocale(opts = {}) {
    const supported = Array.isArray(opts.supportedLocales) && opts.supportedLocales.length > 0
      ? opts.supportedLocales
      : (registry ? registry.getUiLocales().map(l => l.code) : [DEFAULT_LOCALE]);

    const saved = typeof opts.savedUiLang === 'string' ? opts.savedUiLang.trim() : '';
    if (saved) {
      return {
        locale: resolveUiLocale(saved, supported),
        source: 'eclipse_ui_lang',
        raw: saved
      };
    }

    const candidates = [];
    if (typeof opts.appLocale === 'string' && opts.appLocale.trim()) {
      candidates.push({ raw: opts.appLocale.trim(), source: 'app.getLocale' });
    }
    if (Array.isArray(opts.navigatorLanguages)) {
      opts.navigatorLanguages.forEach(lang => {
        if (typeof lang === 'string' && lang.trim()) {
          candidates.push({ raw: lang.trim(), source: 'navigator.languages' });
        }
      });
    }
    if (typeof opts.navigatorLanguage === 'string' && opts.navigatorLanguage.trim()) {
      candidates.push({ raw: opts.navigatorLanguage.trim(), source: 'navigator.language' });
    }

    for (const candidate of candidates) {
      const normalized = normalizeBcp47(candidate.raw);
      if (!normalized) continue;
      if (registry && registry.isTransliterationMode(normalized)) continue;
      const resolved = resolveUiLocale(normalized, supported);
      if (resolved !== DEFAULT_LOCALE || normalized === DEFAULT_LOCALE || normalized.startsWith('en-')) {
        return {
          locale: resolved,
          source: candidate.source,
          raw: candidate.raw
        };
      }
    }

    if (typeof opts.regionHint === 'string' && opts.regionHint.trim()) {
      const region = opts.regionHint.trim().toUpperCase();
      const mapped = REGION_TO_LOCALE[region];
      if (mapped) {
        return {
          locale: resolveUiLocale(mapped, supported),
          source: 'regionHint',
          raw: region
        };
      }
    }

    return {
      locale: DEFAULT_LOCALE,
      source: 'default',
      raw: DEFAULT_LOCALE
    };
  }

  function syncDocumentDirection(locale, doc) {
    const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
    if (!targetDoc || !targetDoc.documentElement) return 'ltr';
    const resolved = resolveUiLocale(locale);
    const dir = registry ? registry.getDirectionForLocale(resolved) : (resolved === 'ar' ? 'rtl' : 'ltr');
    targetDoc.documentElement.lang = resolved;
    targetDoc.documentElement.dir = dir;
    return dir;
  }

  function interpolate(template, params) {
    if (!template || typeof template !== 'string' || !params || typeof params !== 'object') {
      return template;
    }
    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => {
      return Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined && params[key] !== null
        ? String(params[key])
        : match;
    });
  }

  function createCatalogResolver(catalogs) {
    const store = catalogs && typeof catalogs === 'object' ? catalogs : {};

    function translate(locale, key, params) {
      if (!key || typeof key !== 'string') return key;
      const resolved = resolveUiLocale(locale, Object.keys(store));
      const base = resolved.split('-')[0];
      const candidates = [resolved, base, DEFAULT_LOCALE];

      for (const code of candidates) {
        const dict = store[code];
        if (dict && Object.prototype.hasOwnProperty.call(dict, key) && typeof dict[key] === 'string') {
          return interpolate(dict[key], params);
        }
      }
      return interpolate(key, params);
    }

    return {
      translate,
      hasKey(locale, key) {
        const resolved = resolveUiLocale(locale, Object.keys(store));
        const dict = store[resolved];
        return Boolean(dict && Object.prototype.hasOwnProperty.call(dict, key));
      }
    };
  }

  return {
    DEFAULT_LOCALE,
    REGION_TO_LOCALE,
    normalizeBcp47,
    resolveUiLocale,
    detectFirstRunLocale,
    syncDocumentDirection,
    interpolate,
    createCatalogResolver
  };
}));
