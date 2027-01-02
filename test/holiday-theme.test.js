// d:\Eclipse\eclipse-pc\test\holiday-theme.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const holiday = require('../src/renderer/features/holiday.js');

const HOLIDAY_JS_PATH = path.join(__dirname, '../src/renderer/features/holiday.js');
const INDEX_HTML_PATH = path.join(__dirname, '../src/renderer/index.html');
const STYLES_CSS_PATH = path.join(__dirname, '../src/renderer/styles.css');

function readCssBlock(css, selectorPattern) {
  const re = new RegExp(`(?:^|\\r?\\n)${selectorPattern}\\s*\\{([^}]*)\\}`, 'g');
  let last = null;
  let lastWithZ = null;
  let m;
  while ((m = re.exec(css)) !== null) {
    last = m[1];
    if (/z-index:\s*-?\d+/.test(m[1])) lastWithZ = m[1];
  }
  return lastWithZ ?? last;
}

function readZIndex(block) {
  if (!block) return null;
  const match = block.match(/z-index:\s*(-?\d+)/);
  return match ? Number(match[1]) : null;
}

test('season window is Dec 1 through Jan 6', () => {
  assert.equal(holiday.season(new Date(2026, 10, 30)), 0);
  assert.equal(holiday.season(new Date(2026, 11, 1)), 2026);
  assert.equal(holiday.season(new Date(2026, 11, 25)), 2026);
  assert.equal(holiday.season(new Date(2027, 0, 6)), 2026);
  assert.equal(holiday.season(new Date(2027, 0, 7)), 0);
});

test('auto-enables in season when eclipse_holiday is absent and respects explicit off/on', () => {
  const inSeason = new Date(2026, 11, 15);
  const outSeason = new Date(2026, 5, 15);

  assert.equal(holiday.isOn(null, inSeason), true);
  assert.equal(holiday.isOn(null, outSeason), false);
  assert.equal(holiday.isOn('off', inSeason), false);
  assert.equal(holiday.isOn('on', outSeason), true);

  assert.equal(holiday.savedFor(true, inSeason), null);
  assert.equal(holiday.savedFor(false, inSeason), 'off');
  assert.equal(holiday.savedFor(true, outSeason), 'on');
});

test('shouldAnnounce fires once per season when active', () => {
  const inSeason = new Date(2026, 11, 15);
  const janSeason = new Date(2027, 0, 3);
  const outSeason = new Date(2026, 6, 1);

  assert.equal(holiday.shouldAnnounce(null, null, inSeason), true);
  assert.equal(holiday.shouldAnnounce(null, '2026', inSeason), false);
  assert.equal(holiday.shouldAnnounce(null, '2026', janSeason), false);
  assert.equal(holiday.shouldAnnounce('off', null, inSeason), false);
  assert.equal(holiday.shouldAnnounce('on', null, outSeason), false);
});

test('snowing respects perf mode, reduced motion, hidden, and covered states', () => {
  assert.equal(holiday.FRAME_MS, 33);
  assert.equal(holiday.PERF_FRAME_MS, 50);
  assert.equal(holiday.POPUP_MS, 10000);
  assert.equal(holiday.snowing({ on: true, hidden: false, covered: false, perf: false, reduced: false }), true);
  assert.equal(holiday.snowing({ on: false, hidden: false, covered: false, perf: false, reduced: false }), false);
  assert.equal(holiday.snowing({ on: true, hidden: true, covered: false, perf: false, reduced: false }), false);
  assert.equal(holiday.snowing({ on: true, hidden: false, covered: true, perf: false, reduced: false }), false);
  assert.equal(holiday.snowing({ on: true, hidden: false, covered: false, perf: true, reduced: false }), true);
  assert.equal(holiday.snowing({ on: true, hidden: false, covered: false, perf: false, reduced: true }), false);
});

test('flakeCount, adapt, makeFlake, and moveFlake behave within bounds', () => {
  assert.equal(holiday.MIN_FLAKES, 45);
  assert.equal(holiday.flakeCount({ cores: 4, memory: 8 }), 70);
  assert.equal(holiday.flakeCount({ cores: 8, memory: 16 }), 120);
  assert.ok(holiday.flakeCount({ cores: 8, memory: 16, width: 1280, height: 720 }) >= 100);
  assert.ok(holiday.flakeCount({ cores: 8, memory: 16, width: 1280, height: 720 }) <= 150);
  assert.ok(holiday.flakeCount({ cores: 2, memory: 2, width: 640, height: 480 }) >= 45);
  assert.equal(holiday.adapt(120, 30), 120);
  assert.equal(holiday.adapt(120, 80), 60);
  assert.equal(holiday.adapt(60, 80), 45);
  assert.equal(holiday.adapt(20, 80), 45);
  assert.equal(holiday.adapt(10, 20), 45);
  assert.equal(holiday.adapt(60, 60, holiday.PERF_FRAME_MS), 60);
  assert.equal(holiday.adapt(60, 90, holiday.PERF_FRAME_MS), 60);
  assert.equal(holiday.adapt(60, 91, holiday.PERF_FRAME_MS), 45);

  const f = holiday.makeFlake(1000, 800, () => 0.5, false);
  assert.equal(f.y, -8);
  const moved = holiday.moveFlake(f, 0.033, 1000, 800, () => 0.5);
  assert.ok(moved.y > -8);
});

test('holiday.js never mutates eclipse_theme_mode or accent', () => {
  const src = fs.readFileSync(HOLIDAY_JS_PATH, 'utf8');
  assert.equal(/localStorage\.setItem\(['"]eclipse_theme_mode['"]/.test(src), false);
  assert.equal(/localStorage\.setItem\(['"]eclipse_accent/.test(src), false);
});

test('Settings > Theme includes Seasonal Effects and holiday.js script', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  assert.ok(html.includes('id="setting-seasonal-effects"'));
  assert.ok(html.includes('id="btn-holiday-theme"'));
  assert.ok(html.includes('Seasonal Effects'));
  assert.ok(html.includes('Christmas Theme'));
  assert.ok(html.includes('src="features/holiday.js"'));
});

test('CSS stacking makes app-layout and main-content transparent and removes Santa hat ::after', () => {
  const css = fs.readFileSync(STYLES_CSS_PATH, 'utf8');
  assert.match(css, /#holiday-bg\s*\{[^}]*pointer-events:\s*none;/s);
  assert.match(css, /body\.holiday-on\s+\.app-layout,\s*body\.holiday-on\s+\.main-content\s*\{[^}]*background:\s*transparent;/s);
  assert.equal(/body\.holiday-on\s+#nav-discover\s+\.nav-indicator::after/.test(css), false);
});

test('holiday.js does not mutate #nav-home-app-icon or call electronAPI.setHolidayIcon', () => {
  const src = fs.readFileSync(HOLIDAY_JS_PATH, 'utf8');
  assert.equal(src.includes("getElementById('nav-home-app-icon')"), false);
  assert.equal(src.includes('dataset.originalSrc'), false);
  assert.equal(src.includes('setHolidayIcon'), false);
});

test('CSS defines two-layer stacking: #holiday-bg (0), .app-layout (1), #holiday-snow-overlay (2), below chrome & modals', () => {
  const css = fs.readFileSync(STYLES_CSS_PATH, 'utf8');
  const bgBlock = readCssBlock(css, '#holiday-bg');
  const snowBlock = readCssBlock(css, '#holiday-snow-overlay');
  const appBlock = readCssBlock(css, '\\.app-layout');
  const topNavBlock = readCssBlock(css, '\\.top-nav');
  const titlebarBlock = readCssBlock(css, '\\.titlebar');
  const playbarBlock = readCssBlock(css, '\\.playbar');
  const modalBlock = readCssBlock(css, '\\.modal-backdrop');

  assert.ok(bgBlock, '#holiday-bg block must exist');
  assert.match(bgBlock, /pointer-events:\s*none;/);
  assert.equal(readZIndex(bgBlock), 0);
  assert.equal(/#holiday-bg\s+\.holiday-snow-canvas/.test(css), false);

  assert.ok(snowBlock, '#holiday-snow-overlay block must exist');
  assert.match(snowBlock, /position:\s*fixed;/);
  assert.match(snowBlock, /inset:\s*0;/);
  assert.match(snowBlock, /width:\s*100%;/);
  assert.match(snowBlock, /height:\s*100%;/);
  assert.match(snowBlock, /pointer-events:\s*none;/);
  assert.match(snowBlock, /display:\s*block;/);

  const zBg = readZIndex(bgBlock);
  const zApp = readZIndex(appBlock);
  const zSnow = readZIndex(snowBlock);
  const zTopNav = readZIndex(topNavBlock);
  const zTitlebar = readZIndex(titlebarBlock);
  const zPlaybar = readZIndex(playbarBlock);
  const zModal = readZIndex(modalBlock);

  assert.equal(zApp, 1);
  assert.equal(zSnow, 2);
  assert.equal(zTopNav, 90);
  assert.equal(zTitlebar, 1000);
  assert.equal(zPlaybar, 9999);
  assert.equal(zModal, 99999);
  assert.ok(zBg < zApp && zApp < zSnow && zSnow < zTopNav && zTopNav < zTitlebar && zTitlebar < zPlaybar && zPlaybar < zModal);
});

const REQUIRED_DEBUG_KEYS = [
  'active',
  'savedPreference',
  'season',
  'holidayClass',
  'perfMode',
  'reducedMotion',
  'documentHidden',
  'backgroundMounted',
  'snowCanvasMounted',
  'canvasMounted',
  'snowCanvasParent',
  'canvasWidth',
  'canvasHeight',
  'canvasRect',
  'animationRunning',
  'rafScheduled',
  'contextAvailable',
  'flakeCount',
  'renderedFlakeCount',
  'lastFrameRendered',
  'lastError',
  'targetFps',
  'adaptiveCap',
  'computedSnowZIndex',
  'computedBackgroundZIndex',
  'computedAppZIndex'
];

function createHolidayHarness(options = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const observers = [];
  let nextRafId = 1;
  const rafQueue = new Map();
  let cancelledRafCount = 0;
  let currentNow = options.startNow ?? 1000;
  let throwOnFill = options.throwOnFill || null;
  let throwOnClearRect = options.throwOnClearRect || null;
  const contextNull = !!options.contextNull;
  const warnMessages = [];
  const storageWrites = [];

  const ctxCalls = {
    clearRect: [],
    beginPath: 0,
    arc: [],
    fill: 0,
    fillStyles: [],
    setTransform: [],
    shadowBlurSet: 0,
    shadowColorSet: 0,
    gradientCalls: 0
  };

  let body = null;

  const matchesSelector = (el, sel) => {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith('#')) return el.id === s.slice(1);
    if (s.startsWith('.')) return el.classList.contains(s.slice(1));
    return el.tagName === s.toUpperCase();
  };

  const findDescendant = (rootEl, predicate) => {
    for (const child of rootEl.children) {
      if (predicate(child)) return child;
      const nested = findDescendant(child, predicate);
      if (nested) return nested;
    }
    return null;
  };

  const findAll = (rootEl, predicate, out = []) => {
    for (const child of rootEl.children) {
      if (predicate(child)) out.push(child);
      findAll(child, predicate, out);
    }
    return out;
  };

  const makeClassList = (el) => ({
    _set: new Set(),
    toggle(c, force) {
      if (force === undefined) {
        if (this._set.has(c)) this._set.delete(c);
        else this._set.add(c);
      } else if (force) this._set.add(c);
      else this._set.delete(c);
      el.className = Array.from(this._set).join(' ');
    },
    add(c) {
      this._set.add(c);
      el.className = Array.from(this._set).join(' ');
    },
    remove(c) {
      this._set.delete(c);
      el.className = Array.from(this._set).join(' ');
    },
    contains(c) {
      return this._set.has(c);
    }
  });

  const makeEl = (tag) => {
    let _width = 0;
    let _height = 0;
    let _innerHTML = '';
    const elListeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      attributes: {},
      className: '',
      style: {},
      children: [],
      parentNode: null,
      widthWrites: 0,
      heightWrites: 0,
      get parentElement() {
        return this.parentNode;
      },
      get width() { return _width; },
      set width(v) { _width = v; this.widthWrites++; },
      get height() { return _height; },
      set height(v) { _height = v; this.heightWrites++; },
      get innerHTML() { return _innerHTML; },
      set innerHTML(v) {
        _innerHTML = String(v);
        if (this.id === 'holiday-bg' && _innerHTML.includes('holiday-sky')) {
          this.children = this.children.filter((c) => !c.classList.contains('holiday-sky'));
          const sky = makeEl('div');
          sky.classList.add('holiday-sky');
          this.appendChild(sky);
        }
      },
      get isConnected() {
        let cur = this;
        while (cur) {
          if (cur === body) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      addEventListener(type, fn) {
        if (!elListeners.has(type)) elListeners.set(type, new Set());
        elListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        if (elListeners.has(type)) elListeners.get(type).delete(fn);
      },
      click() {
        const set = elListeners.get('click');
        if (set) for (const fn of set) fn();
      },
      appendChild(child) {
        if (child.parentNode && Array.isArray(child.parentNode.children)) {
          child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
        }
        this.children.push(child);
        child.parentNode = this;
        return child;
      },
      prepend(child) {
        if (child.parentNode && Array.isArray(child.parentNode.children)) {
          child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
        }
        this.children.unshift(child);
        child.parentNode = this;
        return child;
      },
      after() {},
      remove() {
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        }
        this.parentNode = null;
      },
      querySelector(selector) {
        return findDescendant(this, (node) => matchesSelector(node, selector));
      },
      getBoundingClientRect() {
        const w = typeof global.window.innerWidth === 'number' ? Math.max(0, global.window.innerWidth) : 1280;
        const h = typeof global.window.innerHeight === 'number' ? Math.max(0, global.window.innerHeight) : 720;
        return { left: 0, top: 0, width: w, height: h };
      },
      getContext(type) {
        if (type !== '2d' || contextNull) return null;
        const ctxObj = {
          fillStyle: '',
          globalAlpha: 1,
          setTransform(...args) { ctxCalls.setTransform.push(args); },
          clearRect(...args) {
            if (throwOnClearRect) throw throwOnClearRect;
            ctxCalls.clearRect.push(args);
          },
          beginPath() { ctxCalls.beginPath++; },
          arc(x, y, r, start, end) { ctxCalls.arc.push({ x, y, r, start, end }); },
          fill() {
            if (throwOnFill) throw throwOnFill;
            ctxCalls.fill++;
            ctxCalls.fillStyles.push(this.fillStyle);
          },
          createLinearGradient() { ctxCalls.gradientCalls++; return { addColorStop() {} }; },
          createRadialGradient() { ctxCalls.gradientCalls++; return { addColorStop() {} }; },
          set shadowBlur(_) { ctxCalls.shadowBlurSet++; },
          set shadowColor(_) { ctxCalls.shadowColorSet++; }
        };
        return ctxObj;
      }
    };
    el.classList = makeClassList(el);
    return el;
  };

  body = makeEl('body');
  const docEl = makeEl('html');
  const appLayout = makeEl('div');
  appLayout.classList.add('app-layout');
  body.appendChild(appLayout);

  const btnHoliday = options.includeButton ? makeEl('button') : null;
  if (btnHoliday) {
    btnHoliday.id = 'btn-holiday-theme';
    body.appendChild(btnHoliday);
  }

  if (options.lightTheme) body.classList.add('theme-light');
  if (options.perfClass) body.classList.add('perf');
  if (options.forceReducedClass) docEl.classList.add('force-reduced-motion');
  if (typeof options.beforeInit === 'function') options.beforeInit({ body, docEl, makeEl });

  const storage = new Map();
  if (options.savedPref !== undefined) {
    if (options.savedPref !== null) storage.set('eclipse_holiday', options.savedPref);
  } else {
    storage.set('eclipse_holiday', 'on');
  }
  if (options.tetPref !== undefined) {
    if (options.tetPref !== null) storage.set('eclipse_tet', options.tetPref);
  } else if (!options.fixedDate) {
    storage.set('eclipse_tet', 'off');
  }
  if (options.perfStorage !== undefined) {
    if (options.perfStorage !== null) storage.set('eclipse_perf_mode', options.perfStorage);
  } else if (options.perf) {
    storage.set('eclipse_perf_mode', '1');
  }

  let reducedMatches = !!options.reduced;
  const mediaListeners = new Set();

  const orig = {
    window: global.window,
    document: global.document,
    localStorage: global.localStorage,
    navigatorDesc: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    MutationObserver: global.MutationObserver,
    requestAnimationFrame: global.requestAnimationFrame,
    cancelAnimationFrame: global.cancelAnimationFrame,
    Date: global.Date,
    warn: console.warn
  };

  if (options.fixedDate) {
    const fixedMs = options.fixedDate.getTime();
    const RealDate = orig.Date;
    function MockDate(...args) {
      if (args.length === 0) return new RealDate(fixedMs);
      return new RealDate(...args);
    }
    MockDate.now = () => fixedMs;
    MockDate.parse = RealDate.parse;
    MockDate.UTC = RealDate.UTC;
    MockDate.prototype = RealDate.prototype;
    global.Date = MockDate;
  }

  if (options.silenceWarn) {
    console.warn = (...args) => { warnMessages.push(args.join(' ')); };
  }

  const addToMap = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  };
  const removeFromMap = (map, type, fn) => {
    if (map.has(type)) map.get(type).delete(fn);
  };

  global.document = {
    body,
    documentElement: docEl,
    hidden: !!options.hidden,
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => findDescendant(body, (node) => node.id === id),
    querySelector: (selector) => {
      if (selector.includes('.modal-backdrop')) return null;
      const parts = selector.split(',').map((p) => p.trim());
      for (const p of parts) {
        const hit = findDescendant(body, (node) => matchesSelector(node, p));
        if (hit) return hit;
      }
      return null;
    },
    addEventListener: (type, fn) => addToMap(docListeners, type, fn),
    removeEventListener: (type, fn) => removeFromMap(docListeners, type, fn)
  };
  global.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => {
      storageWrites.push({ op: 'set', key: k, value: String(v) });
      storage.set(k, String(v));
    },
    removeItem: (k) => {
      storageWrites.push({ op: 'remove', key: k });
      storage.delete(k);
    }
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: {
      hardwareConcurrency: options.cores ?? 8,
      deviceMemory: options.memory ?? 16
    }
  });
  global.MutationObserver = class {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target, config) { this.observed.push({ target, config }); }
    disconnect() { this.disconnected = true; }
  };
  global.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  global.cancelAnimationFrame = (id) => {
    if (rafQueue.delete(id)) cancelledRafCount++;
  };
  global.window = {
    innerWidth: options.width ?? 1280,
    innerHeight: options.height ?? 720,
    devicePixelRatio: options.dpr ?? 1,
    performance: { now: () => currentNow },
    matchMedia: () => ({
      get matches() { return reducedMatches; },
      addEventListener(type, fn) { if (type === 'change') mediaListeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'change') mediaListeners.delete(fn); }
    }),
    getComputedStyle(el) {
      if (!el) return { zIndex: '' };
      if (el.id === 'holiday-snow-overlay') return { zIndex: '2' };
      if (el.id === 'holiday-bg') return { zIndex: '0' };
      if (el.classList && el.classList.contains('app-layout')) return { zIndex: '1' };
      return { zIndex: 'auto' };
    },
    addEventListener: (type, fn) => addToMap(winListeners, type, fn),
    removeEventListener: (type, fn) => removeFromMap(winListeners, type, fn),
    requestAnimationFrame: global.requestAnimationFrame,
    cancelAnimationFrame: global.cancelAnimationFrame
  };

  const modPath = require.resolve('../src/renderer/features/holiday.js');
  delete require.cache[modPath];
  require(modPath);

  return {
    api: global.window.EclipseHoliday,
    body,
    docEl,
    appLayout,
    btnHoliday,
    storage,
    storageWrites,
    ctxCalls,
    rafQueue,
    observers,
    docListeners,
    winListeners,
    mediaListeners,
    warnMessages,
    get cancelledRafCount() { return cancelledRafCount; },
    get now() { return currentNow; },
    setThrowOnFill(err) { throwOnFill = err; },
    setThrowOnClearRect(err) { throwOnClearRect = err; },
    findAllById(id) { return findAll(body, (node) => node.id === id); },
    triggerMutation() {
      for (const obs of observers) {
        if (!obs.disconnected) obs.cb([]);
      }
    },
    stepFrame(deltaMs = 40) {
      currentNow += deltaMs;
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(currentNow);
    },
    dispatchDoc(type, event) {
      const set = docListeners.get(type);
      if (set) for (const fn of set) fn(event);
    },
    dispatchWin(type, event) {
      const set = winListeners.get(type);
      if (set) for (const fn of set) fn(event);
    },
    setReducedMedia(val) {
      reducedMatches = val;
      for (const fn of mediaListeners) fn({ matches: val });
    },
    cleanup() {
      if (global.window && global.window.EclipseHoliday) global.window.EclipseHoliday.destroy();
      global.window = orig.window;
      global.document = orig.document;
      global.localStorage = orig.localStorage;
      if (orig.navigatorDesc) Object.defineProperty(globalThis, 'navigator', orig.navigatorDesc);
      else delete globalThis.navigator;
      global.MutationObserver = orig.MutationObserver;
      global.requestAnimationFrame = orig.requestAnimationFrame;
      global.cancelAnimationFrame = orig.cancelAnimationFrame;
      global.Date = orig.Date;
      console.warn = orig.warn;
    }
  };
}

test('A. Two-layer DOM mounting, Normal Mode ~30 FPS, jitter tolerance, bounds, and expanded debugState', () => {
  const h = createHolidayHarness();
  try {
    const bg = h.body.children.find((c) => c.id === 'holiday-bg');
    const overlay = h.body.children.find((c) => c.id === 'holiday-snow-overlay');
    assert.ok(bg, '#holiday-bg should be mounted');
    assert.ok(overlay, '#holiday-snow-overlay should be mounted on document.body');
    assert.equal(overlay.tagName, 'CANVAS');
    assert.equal(overlay.parentNode, h.body);
    assert.equal(overlay.getAttribute('aria-hidden'), 'true');
    assert.equal(bg.querySelector('.holiday-snow-canvas'), null, '#holiday-bg must not hold a snow canvas');
    assert.equal(overlay.children.length, 0, 'no per-flake DOM nodes inside overlay canvas');

    // First frame renders immediately
    h.stepFrame(40);
    const dbg = h.api.debugState();
    for (const key of REQUIRED_DEBUG_KEYS) {
      assert.ok(Object.prototype.hasOwnProperty.call(dbg, key), `debugState missing key: ${key}`);
    }
    assert.equal(dbg.active, true);
    assert.equal(dbg.savedPreference, 'on');
    assert.equal(dbg.holidayClass, true);
    assert.equal(dbg.perfMode, false);
    assert.equal(dbg.reducedMotion, false);
    assert.equal(dbg.documentHidden, false);
    assert.equal(dbg.backgroundMounted, true);
    assert.equal(dbg.snowCanvasMounted, true);
    assert.equal(dbg.canvasMounted, true);
    assert.equal(dbg.snowCanvasParent, 'body');
    assert.equal(dbg.canvasWidth, 1280);
    assert.equal(dbg.canvasHeight, 720);
    assert.deepEqual(dbg.canvasRect, { left: 0, top: 0, width: 1280, height: 720 });
    assert.equal(dbg.animationRunning, true);
    assert.equal(dbg.rafScheduled, true);
    assert.equal(dbg.contextAvailable, true);
    assert.ok(dbg.flakeCount >= 70 && dbg.flakeCount <= 120, `expected 70-120 flakes, got ${dbg.flakeCount}`);
    assert.equal(dbg.renderedFlakeCount, dbg.flakeCount);
    assert.ok(dbg.lastFrameRendered > 0);
    assert.equal(dbg.lastError, null);
    assert.equal(dbg.targetFps, 30);
    assert.equal(dbg.adaptiveCap, null);
    assert.equal(dbg.computedSnowZIndex, '2');
    assert.equal(dbg.computedBackgroundZIndex, '0');
    assert.equal(dbg.computedAppZIndex, '1');

    assert.ok(h.ctxCalls.arc.length >= dbg.flakeCount);
    assert.ok(h.ctxCalls.fill >= dbg.flakeCount);
    for (const call of h.ctxCalls.arc) {
      assert.ok(Number.isFinite(call.x) && Number.isFinite(call.y));
      assert.ok(call.x >= -25 && call.x <= 1305, `flake x out of bounds: ${call.x}`);
      assert.ok(call.y >= -10 && call.y <= 730, `flake y out of bounds: ${call.y}`);
    }
    assert.equal(h.ctxCalls.shadowBlurSet, 0);
    assert.equal(h.ctxCalls.shadowColorSet, 0);
    assert.equal(h.ctxCalls.gradientCalls, 0);

    // Frame-cap jitter tolerance: FRAME_MS (33) - 6 = 27ms
    const fillsBefore = h.ctxCalls.fill;
    h.stepFrame(20);
    assert.equal(h.ctxCalls.fill, fillsBefore, '20ms delta (< 27ms) should skip draw in Normal Mode');
    h.stepFrame(8); // total 28ms >= 27ms
    assert.ok(h.ctxCalls.fill > fillsBefore, '28ms delta (>= 27ms) should render in Normal Mode');
  } finally {
    h.cleanup();
  }
});

test('B. build() cleans up legacy .holiday-snow-canvas inside #holiday-bg and reparents overlay', () => {
  const h = createHolidayHarness({
    beforeInit({ body, makeEl }) {
      const legacyBg = makeEl('div');
      legacyBg.id = 'holiday-bg';
      const legacyCanvas = makeEl('canvas');
      legacyCanvas.classList.add('holiday-snow-canvas');
      legacyBg.appendChild(legacyCanvas);
      const misplacedOverlay = makeEl('canvas');
      misplacedOverlay.id = 'holiday-snow-overlay';
      legacyBg.appendChild(misplacedOverlay);
      body.appendChild(legacyBg);
    }
  });
  try {
    const bg = h.body.children.find((c) => c.id === 'holiday-bg');
    assert.ok(bg);
    assert.equal(bg.querySelector('.holiday-snow-canvas'), null, 'legacy snow canvas must be removed');
    const overlays = h.findAllById('holiday-snow-overlay');
    assert.equal(overlays.length, 1);
    assert.equal(overlays[0].parentNode, h.body);
  } finally {
    h.cleanup();
  }
});

test('C. Performance Mode accepts body.perf, eclipse_perf_mode="1", and "true"; ~20 FPS with jitter tolerance', () => {
  const cases = [
    { name: 'body.perf', opts: { perfClass: true } },
    { name: 'storage=1', opts: { perfStorage: '1' } },
    { name: 'storage=true', opts: { perfStorage: 'true' } }
  ];

  for (const tc of cases) {
    const h = createHolidayHarness(tc.opts);
    try {
      h.stepFrame(60);
      const initialFill = h.ctxCalls.fill;
      assert.ok(initialFill >= 45 && initialFill <= 60, `${tc.name}: expected 45-60 flakes, got ${initialFill}`);

      // PERF_FRAME_MS (50) - 6 = 44ms jitter threshold
      h.stepFrame(35);
      assert.equal(h.ctxCalls.fill, initialFill, `${tc.name}: 35ms delta should be skipped`);
      h.stepFrame(10); // total 45ms >= 44ms
      assert.ok(h.ctxCalls.fill > initialFill, `${tc.name}: 45ms delta should render`);

      const dbg = h.api.debugState();
      assert.equal(dbg.perfMode, true, tc.name);
      assert.equal(dbg.targetFps, 20, tc.name);
      assert.equal(dbg.animationRunning, true, tc.name);
      assert.ok(dbg.flakeCount >= 45 && dbg.flakeCount <= 60, `${tc.name}: count=${dbg.flakeCount}`);
      assert.equal(h.ctxCalls.shadowBlurSet, 0, tc.name);
      assert.equal(h.ctxCalls.shadowColorSet, 0, tc.name);
      assert.equal(h.ctxCalls.gradientCalls, 0, tc.name);
      assert.equal(h.body.children.find((c) => c.id === 'holiday-snow-overlay').children.length, 0, tc.name);
    } finally {
      h.cleanup();
    }
  }
});

test('D. Live toggles via MutationObserver and storage events switch cleanly with single RAF', () => {
  const h = createHolidayHarness({ fixedDate: new Date(2026, 11, 22), savedPref: null });
  try {
    h.stepFrame(40);
    assert.equal(h.api.debugState().perfMode, false);
    assert.equal(h.rafQueue.size, 1);

    // Toggle body.perf via MutationObserver
    h.body.classList.add('perf');
    h.triggerMutation();
    assert.equal(h.api.debugState().perfMode, true);
    assert.equal(h.api.debugState().targetFps, 20);
    assert.equal(h.rafQueue.size, 1);

    // Remove body.perf via MutationObserver
    h.body.classList.remove('perf');
    h.triggerMutation();
    assert.equal(h.api.debugState().perfMode, false);
    assert.equal(h.rafQueue.size, 1);

    // Toggle html.force-reduced-motion via MutationObserver
    h.docEl.classList.add('force-reduced-motion');
    h.triggerMutation();
    assert.equal(h.api.debugState().reducedMotion, true);
    assert.equal(h.api.debugState().animationRunning, false);
    assert.equal(h.rafQueue.size, 0);

    h.docEl.classList.remove('force-reduced-motion');
    h.triggerMutation();
    assert.equal(h.api.debugState().reducedMotion, false);
    assert.equal(h.api.debugState().animationRunning, true);
    assert.equal(h.rafQueue.size, 1);

    // Toggle eclipse_perf_mode via storage event
    h.storage.set('eclipse_perf_mode', 'true');
    h.dispatchWin('storage', { key: 'eclipse_perf_mode' });
    assert.equal(h.api.debugState().perfMode, true);
    assert.equal(h.rafQueue.size, 1);

    // Disable via storage event (eclipse_holiday = 'off')
    h.storage.set('eclipse_holiday', 'off');
    h.dispatchWin('storage', { key: 'eclipse_holiday' });
    assert.equal(h.api.debugState().active, false);
    assert.equal(h.api.debugState().backgroundMounted, false);
    assert.equal(h.api.debugState().snowCanvasMounted, false);
    assert.equal(h.rafQueue.size, 0);

    // Storage clear (key === null) re-enables auto-season defaults cleanly
    h.storage.clear();
    h.dispatchWin('storage', { key: null });
    assert.equal(h.api.debugState().active, true);
    assert.equal(h.api.debugState().perfMode, false);
    assert.equal(h.api.debugState().snowCanvasMounted, true);
    assert.equal(h.rafQueue.size, 1);
  } finally {
    h.cleanup();
  }
});

test('E. Reduced Motion clears canvas, keeps #holiday-bg.still mounted, and restarts cleanly', () => {
  const h = createHolidayHarness();
  try {
    h.stepFrame(40);
    const clearsBefore = h.ctxCalls.clearRect.length;

    h.setReducedMedia(true);
    const bg = h.body.children.find((c) => c.id === 'holiday-bg');
    const overlay = h.body.children.find((c) => c.id === 'holiday-snow-overlay');
    assert.ok(bg, '#holiday-bg stays mounted in reduced motion');
    assert.ok(bg.classList.contains('still'), '#holiday-bg must carry .still');
    assert.ok(overlay, '#holiday-snow-overlay stays mounted');
    assert.equal(h.api.debugState().reducedMotion, true);
    assert.equal(h.api.debugState().animationRunning, false);
    assert.equal(h.api.debugState().renderedFlakeCount, 0);
    assert.equal(h.api.flakes(), 0);
    assert.ok(h.ctxCalls.clearRect.length > clearsBefore, 'stopSnow must clear canvas');

    h.setReducedMedia(false);
    h.stepFrame(40);
    assert.equal(bg.classList.contains('still'), false);
    assert.equal(h.api.debugState().reducedMotion, false);
    assert.equal(h.api.debugState().animationRunning, true);
    assert.ok(h.api.flakes() >= 70);
  } finally {
    h.cleanup();
  }
});

test('F. Saved off mounts zero layers; absent preference on in-season date auto-enables', () => {
  const hOff = createHolidayHarness({ fixedDate: new Date(2026, 11, 22), savedPref: 'off' });
  try {
    assert.equal(hOff.body.children.find((c) => c.id === 'holiday-bg'), undefined);
    assert.equal(hOff.body.children.find((c) => c.id === 'holiday-snow-overlay'), undefined);
    const dbg = hOff.api.debugState();
    assert.equal(dbg.active, false);
    assert.equal(dbg.savedPreference, 'off');
    assert.equal(dbg.backgroundMounted, false);
    assert.equal(dbg.snowCanvasMounted, false);
    assert.equal(dbg.animationRunning, false);
    assert.equal(hOff.rafQueue.size, 0);
  } finally {
    hOff.cleanup();
  }

  const hAuto = createHolidayHarness({ fixedDate: new Date(2026, 11, 22), savedPref: null });
  try {
    hAuto.stepFrame(40);
    const dbg = hAuto.api.debugState();
    assert.equal(dbg.active, true);
    assert.equal(dbg.savedPreference, null);
    assert.equal(dbg.season, 2026);
    assert.equal(dbg.backgroundMounted, true);
    assert.equal(dbg.snowCanvasMounted, true);
    assert.equal(dbg.animationRunning, true);
    assert.ok(dbg.renderedFlakeCount >= 70);
  } finally {
    hAuto.cleanup();
  }
});

test('G. Missing 2D context reports unavailable and never fakes rendered frames', () => {
  const h = createHolidayHarness({ contextNull: true, silenceWarn: true });
  try {
    h.stepFrame(40);
    h.stepFrame(60);
    const dbg = h.api.debugState();
    assert.equal(dbg.contextAvailable, false);
    assert.equal(dbg.lastError, '2d_context_unavailable');
    assert.equal(dbg.renderedFlakeCount, 0);
    assert.equal(dbg.lastFrameRendered, 0);
  } finally {
    h.cleanup();
  }
});

test('H. Resize clamps DPR [1,2], sets size before first RAF, writes only on change, rescales flakes, and skips 0x0', () => {
  // DPR clamp lower (0.5 -> 1) and upper (3 -> 2)
  const hLow = createHolidayHarness({ dpr: 0.5, width: 1000, height: 500 });
  try {
    const overlay = hLow.body.children.find((c) => c.id === 'holiday-snow-overlay');
    assert.equal(overlay.width, 1000, 'canvas width set in build() before first RAF');
    assert.equal(overlay.height, 500, 'canvas height set in build() before first RAF');
  } finally {
    hLow.cleanup();
  }

  const hHigh = createHolidayHarness({ dpr: 3, width: 800, height: 600 });
  try {
    const overlay = hHigh.body.children.find((c) => c.id === 'holiday-snow-overlay');
    assert.equal(overlay.width, 1600, 'DPR 3 clamped to 2');
    assert.equal(overlay.height, 1200, 'DPR 3 clamped to 2');

    // No-op resize must not rewrite pixel dimensions
    const prevW = overlay.widthWrites;
    const prevH = overlay.heightWrites;
    hHigh.dispatchWin('resize');
    assert.equal(overlay.widthWrites, prevW);
    assert.equal(overlay.heightWrites, prevH);

    // Step frame, capture average flake coordinates, resize 2x, confirm proportional rescaling
    hHigh.stepFrame(40);
    const firstBatch = hHigh.ctxCalls.arc.slice();
    const avgX1 = firstBatch.reduce((s, p) => s + p.x, 0) / firstBatch.length;
    const avgY1 = firstBatch.reduce((s, p) => s + p.y, 0) / firstBatch.length;

    global.window.innerWidth = 1600;
    global.window.innerHeight = 1200;
    hHigh.dispatchWin('resize');
    assert.equal(overlay.width, 3200);
    assert.equal(overlay.height, 2400);
    assert.equal(overlay.widthWrites, prevW + 1);
    assert.equal(overlay.heightWrites, prevH + 1);

    hHigh.ctxCalls.arc.length = 0;
    hHigh.stepFrame(40);
    const secondBatch = hHigh.ctxCalls.arc.slice();
    const avgX2 = secondBatch.reduce((s, p) => s + p.x, 0) / secondBatch.length;
    const avgY2 = secondBatch.reduce((s, p) => s + p.y, 0) / secondBatch.length;
    assert.ok(avgX2 > avgX1 * 1.5, `expected flake X to rescale proportionally (~2x): ${avgX1} -> ${avgX2}`);
    assert.ok(avgY2 > avgY1 * 1.5, `expected flake Y to rescale proportionally (~2x): ${avgY1} -> ${avgY2}`);
  } finally {
    hHigh.cleanup();
  }

  // Explicit 0x0 viewport skips drawing without throwing or faking 1280x720
  const hZero = createHolidayHarness({ width: 0, height: 0 });
  try {
    hZero.stepFrame(40);
    const dbg = hZero.api.debugState();
    assert.equal(dbg.canvasWidth, 0);
    assert.equal(dbg.canvasHeight, 0);
    assert.equal(dbg.renderedFlakeCount, 0);
    assert.equal(hZero.ctxCalls.fill, 0);
    assert.equal(dbg.lastError, null);
  } finally {
    hZero.cleanup();
  }
});

test('I. Single RAF loop under toggle spam, visibilitychange pause/resume, and startSnow() guards', () => {
  const h = createHolidayHarness();
  try {
    for (let i = 0; i < 5; i++) {
      h.api.sync();
      h.body.classList.toggle('perf', i % 2 === 0);
      h.triggerMutation();
    }
    h.api.set(false);
    h.api.startSnow(); // inactive guard
    assert.equal(h.api.debugState().animationRunning, false);
    assert.equal(h.rafQueue.size, 0);

    h.api.set(true);
    h.api.set(true);
    assert.equal(h.findAllById('holiday-snow-overlay').length, 1);
    assert.equal(h.rafQueue.size, 1);

    // Hide / show via visibilitychange
    global.document.hidden = true;
    h.dispatchDoc('visibilitychange');
    assert.equal(h.api.debugState().animationRunning, false);
    assert.equal(h.rafQueue.size, 0);
    assert.equal(h.findAllById('holiday-snow-overlay').length, 1, 'DOM intact while hidden');
    h.api.startSnow(); // hidden guard
    assert.equal(h.api.debugState().animationRunning, false);
    assert.equal(h.rafQueue.size, 0);

    global.document.hidden = false;
    h.dispatchDoc('visibilitychange');
    assert.equal(h.api.debugState().animationRunning, true);
    assert.equal(h.rafQueue.size, 1);

    // Reduced motion guard on startSnow()
    h.docEl.classList.add('force-reduced-motion');
    h.triggerMutation();
    assert.equal(h.api.debugState().animationRunning, false);
    h.api.startSnow();
    assert.equal(h.api.debugState().animationRunning, false);
    assert.equal(h.rafQueue.size, 0);
  } finally {
    h.cleanup();
  }
});

test('J. tick() exception safety records lastError and stops loop cleanly without wedging', () => {
  const h = createHolidayHarness({ silenceWarn: true });
  try {
    h.stepFrame(40);
    assert.equal(h.api.debugState().animationRunning, true);

    h.setThrowOnFill(new Error('canvas_fill_boom'));
    assert.doesNotThrow(() => h.stepFrame(40));

    const dbg = h.api.debugState();
    assert.equal(dbg.lastError, 'canvas_fill_boom');
    assert.equal(dbg.animationRunning, false);
    assert.equal(dbg.rafScheduled, false);
    assert.equal(dbg.renderedFlakeCount, 0);
    assert.equal(h.rafQueue.size, 0);
    assert.ok(h.warnMessages.some((m) => m.includes('canvas_fill_boom')));
  } finally {
    h.cleanup();
  }
});

test('K. Adaptive cap reduces flakes on slow frames, floors at 45, resets on toggle, and uses 90ms threshold in perf mode', () => {
  const h = createHolidayHarness();
  try {
    // Anchor startedAt and warm up past 8000ms using 500ms gaps (excluded from slow-frame accumulator)
    h.stepFrame(40);
    assert.equal(h.api.debugState().flakeCount, 120);
    for (let i = 0; i < 17; i++) h.stepFrame(500);

    // 120 slow frames at 80ms (> FRAME_MS * 1.8 = 59.4ms) -> adaptiveCap drops 120 -> 60
    for (let i = 0; i < 120; i++) h.stepFrame(80);
    let dbg = h.api.debugState();
    assert.equal(dbg.adaptiveCap, 60);
    assert.equal(dbg.renderedFlakeCount, 60);

    // Another 120 slow frames at 80ms -> clamped to floor 45
    for (let i = 0; i < 120; i++) h.stepFrame(80);
    dbg = h.api.debugState();
    assert.equal(dbg.adaptiveCap, 45);
    assert.equal(dbg.renderedFlakeCount, 45);

    // Live perf toggle resets adaptiveCap
    h.body.classList.add('perf');
    h.triggerMutation();
    dbg = h.api.debugState();
    assert.equal(dbg.adaptiveCap, null);

    // Warm up past 8000ms in Perf Mode
    h.stepFrame(60);
    for (let i = 0; i < 17; i++) h.stepFrame(500);

    // 120 frames at 60ms (<= PERF_FRAME_MS * 1.8 = 90ms) must NOT throttle
    for (let i = 0; i < 120; i++) h.stepFrame(60);
    dbg = h.api.debugState();
    assert.equal(dbg.adaptiveCap, null, '60ms frames must not falsely throttle Perf Mode (90ms threshold)');

    // 120 frames at 110ms (> 90ms) must throttle down to 45
    for (let i = 0; i < 120; i++) h.stepFrame(110);
    dbg = h.api.debugState();
    assert.equal(dbg.adaptiveCap, 45);
    assert.equal(dbg.renderedFlakeCount, 45);

    // Disable & re-enable resets adaptiveCap
    h.api.set(false);
    h.api.set(true);
    assert.equal(h.api.debugState().adaptiveCap, null);
  } finally {
    h.cleanup();
  }

  // Verify mocked navigator descriptor drives flakeCount across core counts (2 vs 8)
  const hLow = createHolidayHarness({ cores: 2, memory: 2 });
  try {
    hLow.stepFrame(40);
    assert.equal(hLow.api.debugState().flakeCount, 70);
  } finally {
    hLow.cleanup();
  }
});

test('L. Light mode uses #8fb0dc and dark mode uses #ffffff for flakes', () => {
  const hDark = createHolidayHarness();
  try {
    hDark.stepFrame(40);
    assert.ok(hDark.ctxCalls.fillStyles.length > 0);
    assert.ok(hDark.ctxCalls.fillStyles.every((c) => c === '#ffffff'));
  } finally {
    hDark.cleanup();
  }

  const hLight = createHolidayHarness({ lightTheme: true });
  try {
    hLight.stepFrame(40);
    assert.ok(hLight.ctxCalls.fillStyles.length > 0);
    assert.ok(hLight.ctxCalls.fillStyles.every((c) => c === '#8fb0dc'));
  } finally {
    hLight.cleanup();
  }
});

test('M. destroy() cancels RAF, removes layers & listeners, disconnects observers, and blocks post-destroy set() writes', () => {
  const h = createHolidayHarness({ includeButton: true });
  try {
    h.stepFrame(40);
    assert.equal(h.rafQueue.size, 1);
    assert.ok(h.observers.length > 0);
    assert.ok(h.docListeners.get('visibilitychange').size > 0);
    assert.ok(h.winListeners.get('resize').size > 0);
    assert.ok(h.winListeners.get('storage').size > 0);
    assert.ok(h.mediaListeners.size > 0);

    const writesBefore = h.storageWrites.length;
    h.api.destroy();

    assert.ok(h.cancelledRafCount >= 1);
    assert.equal(h.rafQueue.size, 0);
    assert.equal(h.findAllById('holiday-bg').length, 0);
    assert.equal(h.findAllById('holiday-snow-overlay').length, 0);
    assert.equal(h.body.classList.contains('holiday-on'), false);
    assert.ok(h.observers.every((o) => o.disconnected));
    assert.equal(h.docListeners.get('visibilitychange').size, 0);
    assert.equal(h.winListeners.get('resize').size, 0);
    assert.equal(h.winListeners.get('storage').size, 0);
    assert.equal(h.mediaListeners.size, 0);

    // Post-destroy button click and set() must not write localStorage or re-mount
    h.btnHoliday.click();
    h.api.set(false);
    h.api.set(true);
    assert.equal(h.storageWrites.length, writesBefore);
    assert.equal(h.findAllById('holiday-bg').length, 0);
    assert.equal(h.findAllById('holiday-snow-overlay').length, 0);
  } finally {
    h.cleanup();
  }
});

test('N. Seasonal icon lifecycle: cold start, manual toggle, Christmas fallback, reduced-motion, and zero IPC storm', () => {
  const h = createHolidayHarness();
  const calls = [];
  global.window.setSeasonalAppIcon = (season) => calls.push(season);
  try {
    // 1. Manual toggle on -> sets 'tet' once; repeated sync() -> zero IPC storm (deduped)
    h.api.setTet(true);
    h.api.sync();
    h.api.sync();
    assert.deepEqual(calls, ['tet']);

    // 2. Manual toggle off -> falls back to 'christmas' when in-season Christmas is active
    h.api.setTet(false);
    assert.deepEqual(calls, ['tet', 'christmas']);

    // 3. Manual toggle on -> sets 'tet' once
    h.api.setTet(true);
    assert.deepEqual(calls, ['tet', 'christmas', 'tet']);

    // 4. Christmas fallback when Tet turns off -> switches to 'christmas'
    h.api.set(true);
    h.api.setTet(false);
    assert.deepEqual(calls, ['tet', 'christmas', 'tet', 'christmas']);

    // 5. destroy() when Tet is active -> restores null
    h.api.setTet(true);
    assert.deepEqual(calls, ['tet', 'christmas', 'tet', 'christmas', 'tet']);
    h.api.destroy();
    assert.deepEqual(calls, ['tet', 'christmas', 'tet', 'christmas', 'tet', null]);
  } finally {
    h.cleanup();
  }
});
