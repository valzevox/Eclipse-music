const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const registry = require('../src/shared/locale-registry');
const core = require('../src/shared/locale-core');

const CATALOG_DIR = path.join(__dirname, '..', 'src', 'renderer', 'i18n', 'catalogs');
const BUNDLE_PATH = path.join(__dirname, '..', 'src', 'renderer', 'i18n', 'catalogs-bundle.js');
const WELCOME_HTML_PATH = path.join(__dirname, '..', 'src', 'renderer', 'welcome.html');
const EXPECTED_LOCALES = ['en', 'vi', 'ja', 'ko', 'zh-CN', 'zh-TW', 'ar'];

function extractPlaceholders(str) {
  const matches = str.match(/\{[a-zA-Z0-9_]+\}/g) || [];
  return matches.sort();
}

function extractWelcomeI18nStrings(html) {
  const withoutScripts = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  const strings = new Set();
  const textRe = /data-i18n(?:="[^"]*")?[^>]*>([^<]+)</g;
  let m;
  while ((m = textRe.exec(withoutScripts)) !== null) {
    const val = m[1].trim();
    if (val) strings.add(val);
  }
  const lines = withoutScripts.split('\n');
  for (const line of lines) {
    const attrMatch = line.match(/data-i18n-attr="([^"]+)"/);
    if (attrMatch) {
      const attr = attrMatch[1];
      const valMatch = line.match(new RegExp(`${attr}="([^"]+)"`));
      if (valMatch && valMatch[1].trim()) {
        strings.add(valMatch[1].trim());
      }
    }
  }
  return [...strings];
}

test('All UI locale catalogs exist, are complete, and preserve placeholders', () => {
  const enCatalog = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, 'en.json'), 'utf8'));
  const enKeys = Object.keys(enCatalog);
  assert.ok(enKeys.length > 0, 'en.json must not be empty');

  const welcomeHtml = fs.readFileSync(WELCOME_HTML_PATH, 'utf8');
  const welcomeStrings = extractWelcomeI18nStrings(welcomeHtml);
  assert.ok(welcomeStrings.length > 0, 'welcome.html must contain data-i18n strings');
  for (const str of welcomeStrings) {
    assert.equal(typeof enCatalog[str], 'string', `en.json missing welcome.html string: ${str}`);
  }

  const bundle = require(BUNDLE_PATH);
  for (const locale of EXPECTED_LOCALES) {
    assert.equal(registry.isSupportedUiLocale(locale), true, `${locale} must be in UI_LOCALES`);
    const filePath = path.join(CATALOG_DIR, `${locale}.json`);
    assert.equal(fs.existsSync(filePath), true, `Missing catalog: ${filePath}`);

    const catalog = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.deepEqual(bundle[locale], catalog, `catalogs-bundle.js out of sync for ${locale}`);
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
