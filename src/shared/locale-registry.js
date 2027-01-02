(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseLocaleRegistry = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const RTL_LANGUAGES = new Set(['ar', 'he', 'iw', 'fa', 'ur', 'ps', 'sd', 'yi', 'ckb', 'dv', 'ug']);

  const UI_LOCALES = [
    {
      code: 'en',
      bcp47: 'en',
      name: 'English',
      nativeName: 'English',
      flag: '🇺🇸',
      dir: 'ltr',
      catalogReady: true,
      aliases: ['en-US', 'en-GB', 'en-AU', 'en-CA']
    },
    {
      code: 'vi',
      bcp47: 'vi',
      name: 'Vietnamese',
      nativeName: 'Tiếng Việt',
      flag: '🇻🇳',
      dir: 'ltr',
      catalogReady: true,
      aliases: ['vi-VN']
    },
    {
      code: 'ja',
      bcp47: 'ja',
      name: 'Japanese',
      nativeName: '日本語',
      flag: '🇯🇵',
      dir: 'ltr',
      catalogReady: true,
      aliases: ['ja-JP']
    },
    {
      code: 'ko',
      bcp47: 'ko',
      name: 'Korean',
      nativeName: '한국어',
      flag: '🇰🇷',
      dir: 'ltr',
      catalogReady: true,
      aliases: ['ko-KR']
    },
    {
      code: 'zh-CN',
      bcp47: 'zh-CN',
      name: 'Chinese (Simplified)',
      nativeName: '简体中文',
      flag: '🇨🇳',
      dir: 'ltr',
      catalogReady: true,
      aliases: ['zh', 'zh-Hans', 'zh-Hans-CN', 'zh-SG']
    },
    {
      code: 'zh-TW',
      bcp47: 'zh-TW',
      name: 'Chinese (Traditional)',
      nativeName: '繁體中文',
      flag: '🇹🇼',
      dir: 'ltr',
      catalogReady: true,
      aliases: ['zh-Hant', 'zh-Hant-TW', 'zh-HK', 'zh-MO']
    },
    {
      code: 'ar',
      bcp47: 'ar',
      name: 'Arabic',
      nativeName: 'العربية',
      flag: '🇸🇦',
      dir: 'rtl',
      catalogReady: true,
      aliases: ['ar-SA', 'ar-EG', 'ar-AE', 'ar-MA']
    }
  ];

  const TRANSLITERATION_MODES = [
    {
      code: 'romaji',
      name: 'Romanized (Romaji / Pinyin / Romaja)',
      nativeName: 'Romaji / Pinyin / Romaja',
      flag: '🔤',
      isTransliteration: true
    }
  ];

  const LYRICS_TRANSLATION_TARGETS = [
    ...TRANSLITERATION_MODES,
    ...UI_LOCALES.map(loc => ({
      code: loc.code,
      name: loc.name,
      nativeName: loc.nativeName,
      flag: loc.flag,
      dir: loc.dir
    }))
  ];

  const UI_LOCALE_MAP = new Map(UI_LOCALES.map(loc => [loc.code, loc]));
  const TRANSLITERATION_SET = new Set(TRANSLITERATION_MODES.map(m => m.code));

  function getUiLocales() {
    return UI_LOCALES.slice();
  }

  function getUiLocaleEntry(code) {
    if (!code || typeof code !== 'string') return null;
    return UI_LOCALE_MAP.get(code) || null;
  }

  function isSupportedUiLocale(code) {
    return Boolean(getUiLocaleEntry(code));
  }

  function isTransliterationMode(code) {
    if (!code || typeof code !== 'string') return false;
    return TRANSLITERATION_SET.has(code.trim().toLowerCase());
  }

  function getLyricsTranslationTargets() {
    return LYRICS_TRANSLATION_TARGETS.slice();
  }

  function getDirectionForLocale(code) {
    if (!code || typeof code !== 'string') return 'ltr';
    const entry = getUiLocaleEntry(code);
    if (entry && entry.dir) return entry.dir;
    const base = code.trim().toLowerCase().split(/[-_]/)[0];
    return RTL_LANGUAGES.has(base) ? 'rtl' : 'ltr';
  }

  return {
    RTL_LANGUAGES,
    UI_LOCALES,
    TRANSLITERATION_MODES,
    LYRICS_TRANSLATION_TARGETS,
    getUiLocales,
    getUiLocaleEntry,
    isSupportedUiLocale,
    isTransliterationMode,
    getLyricsTranslationTargets,
    getDirectionForLocale
  };
}));
