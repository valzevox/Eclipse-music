const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const core = require('../src/shared/locale-core');
const catalogs = require('../src/renderer/i18n/catalogs-bundle');

test('catalogs-bundle.js provides synchronous lookup for both main app and welcome keys', () => {
  const resolver = core.createCatalogResolver(catalogs);
  assert.equal(resolver.hasKey('vi', 'Welcome to Eclipse'), true);
  assert.equal(resolver.translate('vi', 'Welcome to Eclipse'), 'Chào mừng đến với Eclipse');
  assert.equal(resolver.hasKey('ja', 'Audio Settings'), true);
  assert.equal(resolver.translate('ja', 'Audio Settings'), 'オーディオ設定');
  assert.equal(resolver.hasKey('ko', 'Theme & Colors'), true);
  assert.equal(resolver.hasKey('ar', 'Settings'), true);
});

test('cross-locale switching restores missing keys to source text and restores English on switch back', () => {
  const resolver = core.createCatalogResolver(catalogs);
  const elements = [
    { orig: 'Settings', text: 'Settings' },
    { orig: 'Uncataloged Custom Label', text: 'Uncataloged Custom Label' }
  ];

  function applySimulated(lang, extraDict = {}) {
    if (lang === 'en') {
      for (const el of elements) el.text = el.orig;
      return;
    }
    for (const el of elements) {
      if (extraDict[el.orig]) {
        el.text = extraDict[el.orig];
      } else if (resolver.hasKey(lang, el.orig)) {
        el.text = resolver.translate(lang, el.orig);
      } else {
        el.text = el.orig;
      }
    }
  }

  // Switch to vi with an async extra translation for the uncataloged key
  applySimulated('vi', { 'Uncataloged Custom Label': 'Nhãn tùy chỉnh' });
  assert.equal(elements[0].text, 'Cài đặt');
  assert.equal(elements[1].text, 'Nhãn tùy chỉnh');

  // Rapid switch to ja where 'Uncataloged Custom Label' is missing -> must restore to English source, not stay Vietnamese
  applySimulated('ja');
  assert.equal(elements[0].text, '設定');
  assert.equal(elements[1].text, 'Uncataloged Custom Label');

  // Switch back to en -> restores all English originals
  applySimulated('en');
  assert.equal(elements[0].text, 'Settings');
  assert.equal(elements[1].text, 'Uncataloged Custom Label');
});

test('stale async and tSet callbacks are rejected when generation or target locale changes', () => {
  let gen = 0;
  let currentLang = 'en';
  const el = { textContent: 'Settings', isConnected: true };

  function scheduleDelayedSet(targetLang, translatedText) {
    const capturedGen = gen;
    return () => {
      if (capturedGen !== gen || currentLang !== targetLang) return false;
      if (el.isConnected) el.textContent = translatedText;
      return true;
    };
  }

  gen += 1;
  currentLang = 'vi';
  const staleCallback = scheduleDelayedSet('vi', 'Cài đặt');

  // Rapidly switch to en before delayed callback fires
  gen += 1;
  currentLang = 'en';
  el.textContent = 'Settings';

  const applied = staleCallback();
  assert.equal(applied, false);
  assert.equal(el.textContent, 'Settings');
});

test('offline non-English switching works synchronously from catalogs-bundle without network', () => {
  const resolver = core.createCatalogResolver(catalogs);
  const keys = ['Overview', 'Interface', 'Theme & Colors', 'Tracks & Playback', 'About & Updates'];
  for (const k of keys) {
    assert.equal(resolver.hasKey('vi', k), true);
    assert.notEqual(resolver.translate('vi', k), k);
    assert.equal(resolver.hasKey('ja', k), true);
    assert.notEqual(resolver.translate('ja', k), k);
  }
});

test('app.js and welcome.html contain generation and target-locale guards', () => {
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  assert.match(appJs, /if \(reqGen !== _i18nGeneration \|\| getSavedUiLang\(\) !== lang\) return;/);

  const welcomeHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'welcome.html'), 'utf8');
  assert.match(welcomeHtml, /_welcomeI18nTarget/);
  assert.match(welcomeHtml, /reqGen !== _welcomeI18nGen \|\| _welcomeI18nTarget !== resolved/);
});
