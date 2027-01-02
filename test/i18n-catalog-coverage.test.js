const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const registry = require('../src/shared/locale-registry');
const core = require('../src/shared/locale-core');

const CATALOG_DIR = path.join(__dirname, '..', 'src', 'renderer', 'i18n', 'catalogs');
const EXPECTED_LOCALES = ['en', 'vi', 'ja', 'ko', 'zh-CN', 'zh-TW', 'ar'];

function extractPlaceholders(str) {
  const matches = str.match(/\{[a-zA-Z0-9_]+\}/g) || [];
  return matches.sort();
}

test('All UI locale catalogs exist, are complete, and preserve placeholders', () => {
  const enCatalog = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, 'en.json'), 'utf8'));
  const enKeys = Object.keys(enCatalog);
  assert.ok(enKeys.length > 0, 'en.json must not be empty');

  for (const locale of EXPECTED_LOCALES) {
    assert.equal(registry.isSupportedUiLocale(locale), true, `${locale} must be in UI_LOCALES`);
    const filePath = path.join(CATALOG_DIR, `${locale}.json`);
    assert.equal(fs.existsSync(filePath), true, `Missing catalog: ${filePath}`);

    const catalog = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    for (const key of enKeys) {
      assert.equal(typeof catalog[key], 'string', `${locale}.json missing key: ${key}`);
      assert.ok(catalog[key].trim().length > 0, `${locale}.json has empty value for: ${key}`);
      assert.deepEqual(
        extractPlaceholders(catalog[key]),
        extractPlaceholders(enCatalog[key]),
        `${locale}.json placeholder mismatch for key: ${key}`
      );
    }
  }
});

test('createCatalogResolver resolves synchronously and interpolates placeholders', () => {
  const catalogs = {};
  for (const locale of EXPECTED_LOCALES) {
    catalogs[locale] = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, `${locale}.json`), 'utf8'));
  }
  const resolver = core.createCatalogResolver(catalogs);

  assert.equal(
    resolver.translate('vi-VN', 'Language detected: {language}', { language: 'Tiếng Việt' }),
    'Ngôn ngữ đã phát hiện: Tiếng Việt'
  );
  assert.equal(
    resolver.translate('ar-SA', 'Settings'),
    'الإعدادات'
  );
  assert.equal(
    resolver.translate('zh-Hant-TW', 'Library'),
    '媒體庫'
  );
  assert.equal(
    resolver.translate('xx-UNKNOWN', 'Settings'),
    'Settings'
  );
});
