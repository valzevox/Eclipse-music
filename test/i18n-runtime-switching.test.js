const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const core = require('../src/shared/locale-core');
const registry = require('../src/shared/locale-registry');
const catalogs = require('../src/renderer/i18n/catalogs-bundle');

const APP_JS_PATH = path.join(__dirname, '..', 'src', 'renderer', 'app.js');
const WELCOME_HTML_PATH = path.join(__dirname, '..', 'src', 'renderer', 'welcome.html');

function extractBalanced(source, startRegex, openChar = '{', closeChar = '}') {
  const match = startRegex.exec(source);
  assert.ok(match, `Could not find ${startRegex}`);
  let idx = match.index + match[0].length - 1;
  if (openChar === '{') {
    // Skip past the parameter list (...) so default params like `opts = {}` don't confuse `{`
    let pIdx = match.index;
    while (pIdx < source.length && source[pIdx] !== '(') pIdx += 1;
    if (source[pIdx] === '(') {
      let pDepth = 0;
      for (; pIdx < source.length; pIdx += 1) {
        if (source[pIdx] === '(') pDepth += 1;
        else if (source[pIdx] === ')') {
          pDepth -= 1;
          if (pDepth === 0) {
            idx = pIdx + 1;
            break;
          }
        }
      }
    }
  }
  while (idx < source.length && source[idx] !== openChar) idx += 1;
  assert.equal(source[idx], openChar, `Expected ${openChar} for ${startRegex}`);

  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = idx; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inSingle || inDouble || inTemplate) && ch === '\\') {
      escaped = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTemplate = true; continue; }

    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        const candidate = source.slice(match.index, i + 1);
        try {
          new vm.Script(candidate);
          return candidate;
        } catch (_) {
          // False close inside a regex literal or similar; keep scanning
        }
      }
    }
  }
  throw new Error(`Unbalanced ${openChar}${closeChar} for ${startRegex}`);
}

function createMockElement(opts = {}) {
  const attrs = Object.assign({}, opts.attrs || {});
  const classes = new Set(opts.classes || []);
  const el = {
    tagName: (opts.tagName || 'DIV').toUpperCase(),
    id: opts.id || '',
    textContent: opts.textContent || '',
    placeholder: opts.placeholder || '',
    isConnected: opts.isConnected !== undefined ? opts.isConnected : true,
    children: opts.children || [],
    dataset: Object.assign({}, opts.dataset || {}),
    classList: {
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      }
    },
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    setAttribute: (k, v) => { attrs[k] = String(v); },
    closest: (sel) => {
      if (opts.closestMatch && opts.closestMatch(sel)) return el;
      return null;
    },
    matches: (sel) => {
      if (opts.matchesFn) return opts.matchesFn(sel);
      return false;
    },
    querySelectorAll: () => []
  };
  return el;
}

function createAppHarness({ serverPort = 41234, fetchImpl = null, elements = {} } = {}) {
  const appJs = fs.readFileSync(APP_JS_PATH, 'utf8');
  const snippets = [
    extractBalanced(appJs, /function loadCachedI18nDict\s*\(/),
    extractBalanced(appJs, /function saveI18nCache\s*\(/),
    extractBalanced(appJs, /function getCatalogResolver\s*\(/),
    extractBalanced(appJs, /function getSavedUiLang\s*\(/),
    extractBalanced(appJs, /function t\s*\(str\)/),
    extractBalanced(appJs, /function tSet\s*\(el,\s*str\)/),
    extractBalanced(appJs, /function isDynamicNode\s*\(el\)/),
    `${extractBalanced(appJs, /const AUTO_I18N_SELECTORS\s*=\s*\[/, '[', ']')};`,
    extractBalanced(appJs, /function collectI18n\s*\(/),
    extractBalanced(appJs, /async function setInterfaceLocale\s*\(/),
    extractBalanced(appJs, /async function applyI18n\s*\(/)
  ];

  const storage = new Map();
  const timers = [];
  let nextTimerId = 1;
  const fetchCalls = [];

  const autoElements = elements.auto || [];
  const placeholderElements = elements.placeholders || [];
  const attrElements = elements.attrs || [];
  const navTitleElements = elements.navTitles || [];
  const byId = elements.byId || {};

  const docEl = {
    dir: 'ltr',
    lang: 'en',
    style: {},
    setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k]; }
  };

  const documentMock = {
    documentElement: docEl,
    getElementById: (id) => byId[id] || null,
    querySelectorAll: (selector) => {
      if (selector === 'input[placeholder], textarea[placeholder]') return placeholderElements;
      if (selector === '[data-i18n-attr]') return attrElements;
      if (selector === '.nav-item[title]') return navTitleElements;
      return autoElements;
    }
  };

  const localStorageMock = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); }
  };

  const windowMock = {
    EclipseLocaleCore: core,
    EclipseLocaleRegistry: registry,
    EclipseI18nCatalogs: catalogs,
    electronAPI: { serverToken: 'test-token' }
  };

  const context = vm.createContext({
    window: windowMock,
    document: documentMock,
    localStorage: localStorageMock,
    navigator: { languages: ['en-US'], language: 'en-US' },
    state: { serverPort, serverToken: 'test-token' },
    TRANSLATION_LANGUAGES: [
      { code: 'en', name: 'English', flag: '🇺🇸' },
      { code: 'vi', name: 'Vietnamese', flag: '🇻🇳' },
      { code: 'ja', name: 'Japanese', flag: '🇯🇵' }
    ],
    i18nSessionMap: new Map(),
    _catalogResolver: null,
    _i18nGeneration: 0,
    _lastSavedI18nLang: null,
    _applyingI18n: false,
    _i18nInitialCollected: false,
    i18nObserver: { takeRecords() {} },
    Element: Object,
    syncDocumentDirection: (lang) => core.syncDocumentDirection(lang, documentMock),
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      if (fetchImpl) return fetchImpl(url, init);
      return { json: async () => ({ success: false, translations: [] }) };
    },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const found = timers.find(t => t.id === id);
      if (found) found.cleared = true;
    },
    console,
    Map,
    Set,
    Array,
    Object,
    JSON,
    Promise
  });

  vm.runInContext(snippets.join('\n\n'), context, { filename: 'app.js-i18n-harness' });

  return {
    context,
    storage,
    fetchCalls,
    flushTimers: () => {
      for (const t of timers) {
        if (!t.cleared) t.fn();
      }
    }
  };
}

function createWelcomeHarness({ serverPort = 41234, fetchImpl = null, elements = {} } = {}) {
  const welcomeHtml = fs.readFileSync(WELCOME_HTML_PATH, 'utf8');
  const fnCode = extractBalanced(welcomeHtml, /async function translateWelcome\s*\(/);

  const storage = new Map();
  const fetchCalls = [];
  const i18nElements = elements.i18n || [];
  const attrElements = elements.attrs || [];
  const byId = elements.byId || {};

  const docEl = {
    dir: 'ltr',
    lang: 'en',
    setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k]; }
  };

  const documentMock = {
    documentElement: docEl,
    getElementById: (id) => byId[id] || null,
    querySelectorAll: (selector) => {
      if (selector === '[data-i18n]') return i18nElements;
      if (selector === '[data-i18n-attr]') return attrElements;
      return [];
    }
  };

  const windowMock = {
    EclipseLocaleCore: core,
    EclipseLocaleRegistry: registry,
    EclipseI18nCatalogs: catalogs,
    electronAPI: { serverToken: 'welcome-token' }
  };

  const context = vm.createContext({
    window: windowMock,
    document: documentMock,
    bridge: {
      set: (k, v) => storage.set(k, String(v)),
      serverPort: async () => serverPort
    },
    TRANSLATION_LANGUAGES: [
      { code: 'en', name: 'English', flag: '🇺🇸' },
      { code: 'vi', name: 'Vietnamese', flag: '🇻🇳' },
      { code: 'ja', name: 'Japanese', flag: '🇯🇵' }
    ],
    _welcomeI18nGen: 0,
    _welcomeI18nTarget: 'en',
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      if (fetchImpl) return fetchImpl(url, init);
      return { json: async () => ({ success: false, translations: [] }) };
    },
    JSON,
    Array,
    Object,
    Promise
  });

  vm.runInContext(fnCode, context, { filename: 'welcome.html-i18n-harness' });

  return { context, storage, fetchCalls };
}

test('Main app VM harness: en -> vi -> ja -> en restores missing keys, placeholders, titles, and excludes dynamic nodes', async () => {
  const staticSettings = createMockElement({ textContent: 'Settings', attrs: { 'data-i18n': 'Settings' } });
  const uncataloged = createMockElement({ textContent: 'Uncataloged Custom Label', attrs: { 'data-i18n': 'Uncataloged Custom Label' } });
  const dynamicTrack = createMockElement({ textContent: 'Bohemian Rhapsody', classes: ['track-title'] });
  const searchInput = createMockElement({ tagName: 'INPUT', placeholder: 'Search library...' });
  const attrEl = createMockElement({ attrs: { 'data-i18n-attr': 'title', title: 'Uncataloged Tooltip' } });
  const navEl = createMockElement({ classes: ['nav-item'], attrs: { title: 'Settings' } });

  const { context } = createAppHarness({
    serverPort: 0,
    elements: {
      auto: [staticSettings, uncataloged, dynamicTrack],
      placeholders: [searchInput],
      attrs: [attrEl],
      navTitles: [navEl]
    }
  });

  // Seed vi with an extra translation for the uncataloged key & tooltip
  const viDict = new Map([['Uncataloged Custom Label', 'Nhãn tùy chỉnh'], ['Uncataloged Tooltip', 'Chú giải tùy chỉnh']]);
  context.i18nSessionMap.set('vi', viDict);

  // 1. en -> vi: catalog + session translations applied synchronously
  await context.setInterfaceLocale('vi');
  assert.equal(staticSettings.textContent, 'Cài đặt');
  assert.equal(uncataloged.textContent, 'Nhãn tùy chỉnh');
  assert.equal(attrEl.getAttribute('title'), 'Chú giải tùy chỉnh');
  assert.equal(navEl.getAttribute('title'), 'Cài đặt');
  // 10. Dynamic music content remains excluded
  assert.equal(dynamicTrack.textContent, 'Bohemian Rhapsody');

  // 2. vi -> ja: keys missing in Japanese return to original English source instead of remaining Vietnamese
  await context.setInterfaceLocale('ja');
  assert.equal(staticSettings.textContent, '設定');
  assert.equal(uncataloged.textContent, 'Uncataloged Custom Label');
  // 9. Placeholder and title attributes restore original values when selected catalog lacks the key
  assert.equal(attrEl.getAttribute('title'), 'Uncataloged Tooltip');
  assert.equal(navEl.getAttribute('title'), '設定');

  // 3. Switch back to en: all original source text and attributes restored
  await context.setInterfaceLocale('en');
  assert.equal(staticSettings.textContent, 'Settings');
  assert.equal(uncataloged.textContent, 'Uncataloged Custom Label');
  assert.equal(searchInput.placeholder, 'Search library...');
  assert.equal(attrEl.getAttribute('title'), 'Uncataloged Tooltip');
  assert.equal(navEl.getAttribute('title'), 'Settings');
});

test('Main app VM harness: stale /api/i18n-batch response, delayed tSet(), and detached DOM elements are ignored', async () => {
  const uncataloged = createMockElement({ textContent: 'Uncataloged Banner', attrs: { 'data-i18n': 'Uncataloged Banner' } });
  const liveEl = createMockElement({ textContent: 'Uncataloged Banner', isConnected: true });
  const detachedEl = createMockElement({ textContent: 'Uncataloged Banner', isConnected: false });

  let resolveOldFetch;
  let fetchCount = 0;

  const { context, flushTimers } = createAppHarness({
    serverPort: 41234,
    fetchImpl: () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return new Promise((resolve) => { resolveOldFetch = resolve; });
      }
      return Promise.resolve({ json: async () => ({ success: false, translations: [] }) });
    },
    elements: { auto: [uncataloged] }
  });

  // Start switch to vi (triggers /api/i18n-batch)
  const viPromise = context.setInterfaceLocale('vi');
  context.tSet(liveEl, 'Uncataloged Banner');
  context.tSet(detachedEl, 'Uncataloged Banner');

  // Rapidly switch to ja before old vi fetch resolves
  await context.setInterfaceLocale('ja');

  // 4. Old /api/i18n-batch response arriving after locale switch does not overwrite newer locale
  resolveOldFetch({
    json: async () => ({ success: true, translations: ['Biểu ngữ cũ'] })
  });
  await viPromise;
  assert.equal(uncataloged.textContent, 'Uncataloged Banner');

  // 5. Delayed tSet() callback from old locale does not repaint stale text
  flushTimers();
  assert.equal(liveEl.textContent, 'Uncataloged Banner');

  // 6. Removed DOM element (isConnected = false) is not modified by delayed callback
  context.i18nSessionMap.set('ja', new Map([['Uncataloged Banner', 'バナー']]));
  context.tSet(detachedEl, 'Uncataloged Banner');
  flushTimers();
  assert.equal(detachedEl.textContent, 'バナー'); // synchronous t() sets initial, delayed callback skipped if disconnected
  // Verify disconnected guard specifically on delayed callback
  const delayedTarget = createMockElement({ textContent: 'Initial', isConnected: false });
  context.i18nSessionMap.get('ja').delete('Delayed Only Key');
  context.tSet(delayedTarget, 'Delayed Only Key');
  context.i18nSessionMap.get('ja').set('Delayed Only Key', 'Should Not Paint');
  flushTimers();
  assert.equal(delayedTarget.textContent, 'Delayed Only Key');
});

test('Main app VM harness: offline switching translates catalog keys and leaves uncataloged keys readable', async () => {
  const cataloged = createMockElement({ textContent: 'Audio Settings', attrs: { 'data-i18n': 'Audio Settings' } });
  const uncataloged = createMockElement({ textContent: 'Custom Plugin Label', attrs: { 'data-i18n': 'Custom Plugin Label' } });

  const { context } = createAppHarness({
    serverPort: 41234,
    fetchImpl: async () => { throw new Error('Network offline'); },
    elements: { auto: [cataloged, uncataloged] }
  });

  // 7 & 8. Offline switching still translates available catalog keys; uncataloged keys remain readable
  await context.setInterfaceLocale('ja');
  assert.equal(cataloged.textContent, 'オーディオ設定');
  assert.equal(uncataloged.textContent, 'Custom Plugin Label');
});

test('Welcome VM harness: en -> vi -> ja -> en, placeholders, stale API rejection, offline fallback, and mode: ui', async () => {
  const heading = createMockElement({ textContent: 'Welcome to Eclipse', attrs: { 'data-i18n': 'Welcome to Eclipse' } });
  const uncataloged = createMockElement({ textContent: 'Uncataloged Welcome Note', attrs: { 'data-i18n': 'Uncataloged Welcome Note' } });
  const inputAttr = createMockElement({ attrs: { 'data-i18n-attr': 'placeholder', placeholder: 'Uncataloged Placeholder' } });

  let resolveFirstFetch;
  let fetchCount = 0;
  const { context, fetchCalls } = createWelcomeHarness({
    serverPort: 41234,
    fetchImpl: () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return new Promise((resolve) => { resolveFirstFetch = resolve; });
      }
      return Promise.reject(new Error('Offline'));
    },
    elements: {
      i18n: [heading, uncataloged],
      attrs: [inputAttr]
    }
  });

  // 1. en -> vi (triggers fetch for missing keys, with mode: 'ui')
  const viPromise = context.translateWelcome('vi');
  assert.equal(heading.textContent, 'Chào mừng đến với Eclipse');
  await new Promise((r) => setImmediate(r));

  // Rapidly switch to ja before vi fetch resolves
  await context.translateWelcome('ja');
  assert.equal(heading.textContent, 'Eclipseへようこそ');
  assert.equal(uncataloged.textContent, 'Uncataloged Welcome Note');

  // 4. Older API response resolved after newer locale request is rejected
  resolveFirstFetch({
    json: async () => ({ success: true, translations: ['Ghi chú cũ', 'Placeholder cũ'] })
  });
  await viPromise;
  assert.equal(uncataloged.textContent, 'Uncataloged Welcome Note');
  assert.equal(inputAttr.getAttribute('placeholder'), 'Uncataloged Placeholder');

  // 6. mode: 'ui' is retained in /api/i18n-batch request
  assert.ok(fetchCalls.length >= 1);
  const firstBody = JSON.parse(fetchCalls[0].init.body);
  assert.equal(firstBody.mode, 'ui');

  // 5. Offline API failure retains synchronous catalog translations
  assert.equal(heading.textContent, 'Eclipseへようこそ');

  // 2 & 3. Switch back to en restores original text and placeholder attributes
  await context.translateWelcome('en');
  assert.equal(heading.textContent, 'Welcome to Eclipse');
  assert.equal(uncataloged.textContent, 'Uncataloged Welcome Note');
  assert.equal(inputAttr.getAttribute('placeholder'), 'Uncataloged Placeholder');
});
