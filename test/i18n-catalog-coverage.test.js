const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const registry = require('../src/shared/locale-registry');
const core = require('../src/shared/locale-core');

const CATALOG_DIR = path.join(__dirname, '..', 'src', 'renderer', 'i18n', 'catalogs');
const BUNDLE_PATH = path.join(__dirname, '..', 'src', 'renderer', 'i18n', 'catalogs-bundle.js');
const WELCOME_HTML_PATH = path.join(__dirname, '..', 'src', 'renderer', 'welcome.html');
const INDEX_HTML_PATH = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
const EXPECTED_LOCALES = ['en', 'vi', 'ja', 'ko', 'zh-CN', 'zh-TW', 'ar'];

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function extractPlaceholders(str) {
  const matches = str.match(/\{[a-zA-Z0-9_]+\}/g) || [];
  return matches.sort();
}

function extractHtmlI18nStrings(html) {
  const withoutScripts = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  const strings = new Set();
  const tagRe = /<([a-zA-Z0-9-]+)([^>]*\bdata-i18n(?:="[^"]*")?[^>]*)>([\s\S]*?)<\/\1>/g;
  let m;
  while ((m = tagRe.exec(withoutScripts)) !== null) {
    // Skip container elements that hold nested child elements with their own data-i18n
    if (m[3].includes('data-i18n')) continue;
    const inner = m[3].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const val = decodeHtmlEntities(inner).trim();
    if (val) strings.add(val);
  }
  const lines = withoutScripts.split(/\r?\n/);
  for (const line of lines) {
    const attrMatch = line.match(/data-i18n-attr="([^"]+)"/);
    if (attrMatch) {
      for (const attr of attrMatch[1].split(',').map(s => s.trim()).filter(Boolean)) {
        const valMatch = line.match(new RegExp(`${attr}="([^"]+)"`));
        if (valMatch && valMatch[1].trim()) {
          strings.add(decodeHtmlEntities(valMatch[1].trim()));
        }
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
  const welcomeStrings = extractHtmlI18nStrings(welcomeHtml);
  assert.ok(welcomeStrings.length > 0, 'welcome.html must contain data-i18n strings');
  for (const str of welcomeStrings) {
    assert.equal(typeof enCatalog[str], 'string', `en.json missing welcome.html string: ${str}`);
  }

  const indexHtml = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const indexStrings = extractHtmlI18nStrings(indexHtml);
  assert.ok(indexStrings.length > 0, 'index.html must contain data-i18n strings');
  for (const str of indexStrings) {
    assert.equal(typeof enCatalog[str], 'string', `en.json missing index.html string: ${str}`);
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
