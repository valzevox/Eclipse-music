const test = require('node:test');
const assert = require('node:assert/strict');

const registry = require('../src/shared/locale-registry');
const core = require('../src/shared/locale-core');

test('UI_LOCALES excludes romaji while LYRICS_TRANSLATION_TARGETS includes it', () => {
  const uiCodes = registry.getUiLocales().map(l => l.code);
  assert.equal(uiCodes.includes('romaji'), false);
  assert.equal(registry.isTransliterationMode('romaji'), true);
  assert.equal(registry.isSupportedUiLocale('romaji'), false);

  const lyricsCodes = registry.getLyricsTranslationTargets().map(l => l.code);
  assert.equal(lyricsCodes.includes('romaji'), true);
});

test('BCP-47 normalization and deterministic fallback', () => {
  assert.equal(core.normalizeBcp47('vi_VN'), 'vi-VN');
  assert.equal(core.normalizeBcp47('zh-Hant-TW'), 'zh-TW');
  assert.equal(core.normalizeBcp47('zh-Hans-CN'), 'zh-CN');
  assert.equal(core.normalizeBcp47('pt_br'), 'pt-BR');

  assert.equal(core.resolveUiLocale('vi-VN'), 'vi');
  assert.equal(core.resolveUiLocale('zh-Hant-TW'), 'zh-TW');
  assert.equal(core.resolveUiLocale('ar-SA'), 'ar');
  assert.equal(core.resolveUiLocale('romaji'), 'en');
  assert.equal(core.resolveUiLocale('xx-UNKNOWN'), 'en');
});

test('First-run detection respects eclipse_ui_lang precedence and local signals', () => {
  const explicit = core.detectFirstRunLocale({
    savedUiLang: 'ja',
    appLocale: 'vi-VN',
    navigatorLanguages: ['ko-KR'],
    regionHint: 'SA'
  });
  assert.equal(explicit.locale, 'ja');
  assert.equal(explicit.source, 'eclipse_ui_lang');

  const fromApp = core.detectFirstRunLocale({
    savedUiLang: '',
    appLocale: 'vi-VN',
    navigatorLanguages: ['ko-KR']
  });
  assert.equal(fromApp.locale, 'vi');
  assert.equal(fromApp.source, 'app.getLocale');

  const fromNav = core.detectFirstRunLocale({
    savedUiLang: '',
    appLocale: '',
    navigatorLanguages: ['ko-KR', 'en-US']
  });
  assert.equal(fromNav.locale, 'ko');
  assert.equal(fromNav.source, 'navigator.languages');

  const fromRegion = core.detectFirstRunLocale({
    savedUiLang: '',
    appLocale: '',
    navigatorLanguages: [],
    regionHint: 'TW'
  });
  assert.equal(fromRegion.locale, 'zh-TW');
  assert.equal(fromRegion.source, 'regionHint');
});

test('syncDocumentDirection sets lang and dir=rtl for Arabic and dir=ltr for others', () => {
  const mockDoc = { documentElement: { lang: '', dir: '' } };
  assert.equal(core.syncDocumentDirection('ar-SA', mockDoc), 'rtl');
  assert.equal(mockDoc.documentElement.lang, 'ar');
  assert.equal(mockDoc.documentElement.dir, 'rtl');

  assert.equal(core.syncDocumentDirection('vi-VN', mockDoc), 'ltr');
  assert.equal(mockDoc.documentElement.lang, 'vi');
  assert.equal(mockDoc.documentElement.dir, 'ltr');
});
