// d:\Eclipse\eclipse-pc\test\holiday-theme.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const holiday = require('../src/renderer/features/holiday.js');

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

  const f = holiday.makeFlake(1000, 800, () => 0.5, false);
  assert.equal(f.y, -8);
  const moved = holiday.moveFlake(f, 0.033, 1000, 800, () => 0.5);
  assert.ok(moved.y > -8);
});

test('holiday.js never mutates eclipse_theme_mode or accent', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer/features/holiday.js'), 'utf8');
  assert.equal(/localStorage\.setItem\(['"]eclipse_theme_mode['"]/.test(src), false);
  assert.equal(/localStorage\.setItem\(['"]eclipse_accent/.test(src), false);
});

test('Settings > Theme includes Seasonal Effects and holiday.js script', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  assert.ok(html.includes('id="setting-seasonal-effects"'));
  assert.ok(html.includes('id="btn-holiday-theme"'));
  assert.ok(html.includes('Seasonal Effects'));
  assert.ok(html.includes('Christmas Theme'));
  assert.ok(html.includes('src="features/holiday.js"'));
});

test('CSS stacking makes app-layout and main-content transparent and removes Santa hat ::after', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/styles.css'), 'utf8');
  assert.match(css, /#holiday-bg\s*\{[^}]*pointer-events:\s*none;/s);
  assert.match(css, /body\.holiday-on\s+\.app-layout,\s*body\.holiday-on\s+\.main-content\s*\{[^}]*background:\s*transparent;/s);
  assert.equal(/body\.holiday-on\s+#nav-discover\s+\.nav-indicator::after/.test(css), false);
});

test('holiday.js does not mutate #nav-home-app-icon or call electronAPI.setHolidayIcon', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer/features/holiday.js'), 'utf8');
  assert.equal(src.includes("getElementById('nav-home-app-icon')"), false);
  assert.equal(src.includes('dataset.originalSrc'), false);
  assert.equal(src.includes('setHolidayIcon'), false);
});

test('CSS defines #holiday-bg (z-index: 0, pointer-events: none) behind .app-layout (z-index: 1) and no #holiday-snow-overlay', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/styles.css'), 'utf8');
  assert.match(css, /#holiday-bg\s*\{[^}]*z-index:\s*0;/s);
  assert.match(css, /#holiday-bg\s*\{[^}]*pointer-events:\s*none;/s);
  assert.match(css, /\.app-layout\s*\{[^}]*z-index:\s*1;/s);
  assert.equal(css.includes('#holiday-snow-overlay'), false);
});

function createHolidayHarness(options = {}) {
  const listeners = new Map();
  let nextRafId = 1;
  const rafQueue = new Map();
  let currentNow = 1000;

  const ctxCalls = {
    clearRect: 0,
    beginPath: 0,
    arc: 0,
    fill: 0,
    setTransform: 0,
    shadowBlurSet: 0,
    shadowColorSet: 0
  };

  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      attributes: {},
      className: '',
      innerHTML: '',
      width: 0,
      height: 0,
      style: {},
      children: [],
      parentNode: null,
      get isConnected() {
        let cur = this;
        while (cur) {
          if (cur === body) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      classList: {
        _set: new Set(),
        toggle(c, force) {
          if (force === undefined) {
            if (this._set.has(c)) this._set.delete(c);
            else this._set.add(c);
          } else if (force) this._set.add(c);
          else this._set.delete(c);
        },
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      addEventListener() {},
      removeEventListener() {},
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      prepend(child) { this.children.unshift(child); child.parentNode = this; },
      after() {},
      remove() {
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        }
        this.parentNode = null;
      },
      getContext(type) {
        if (type !== '2d') return null;
        return {
          setTransform() { ctxCalls.setTransform++; },
          clearRect() { ctxCalls.clearRect++; },
          beginPath() { ctxCalls.beginPath++; },
          arc() { ctxCalls.arc++; },
          fill() { ctxCalls.fill++; },
          fillStyle: '',
          globalAlpha: 1,
          set shadowBlur(_) { ctxCalls.shadowBlurSet++; },
          set shadowColor(_) { ctxCalls.shadowColorSet++; }
        };
      }
    };
    return el;
  };

  const body = makeEl('body');
  const docEl = makeEl('html');
  const storage = new Map([['eclipse_holiday', 'on']]);
  if (options.perf) storage.set('eclipse_perf_mode', '1');

  let reducedMatches = !!options.reduced;
  const mediaListeners = new Set();

  const orig = {
    window: global.window,
    document: global.document,
    localStorage: global.localStorage,
    navigator: global.navigator,
    MutationObserver: global.MutationObserver,
    requestAnimationFrame: global.requestAnimationFrame,
    cancelAnimationFrame: global.cancelAnimationFrame
  };

  global.document = {
    body,
    documentElement: docEl,
    hidden: !!options.hidden,
    createElement: (tag) => makeEl(tag),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    }
  };
  global.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k)
  };
  global.navigator = { hardwareConcurrency: 8, deviceMemory: 16 };
  global.MutationObserver = class { observe() {} disconnect() {} };
  global.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  global.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };
  global.window = {
    innerWidth: options.width || 1280,
    innerHeight: options.height || 720,
    devicePixelRatio: 1,
    matchMedia: () => ({
      get matches() { return reducedMatches; },
      addEventListener(type, fn) { if (type === 'change') mediaListeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'change') mediaListeners.delete(fn); }
    }),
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
    storage,
    ctxCalls,
    rafQueue,
    stepFrame(deltaMs = 40) {
      currentNow += deltaMs;
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(currentNow);
    },
    dispatchDoc(type) {
      const set = listeners.get(type);
      if (set) for (const fn of set) fn();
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
      global.navigator = orig.navigator;
      global.MutationObserver = orig.MutationObserver;
      global.requestAnimationFrame = orig.requestAnimationFrame;
      global.cancelAnimationFrame = orig.cancelAnimationFrame;
    }
  };
}

test('A. Christmas active + Normal Mode: snowing true, 70-120 flakes, arc/fill called, debugState accurate', () => {
  const h = createHolidayHarness();
  try {
    h.stepFrame(40);
    const dbg = h.api.debugState();
    assert.equal(dbg.active, true);
    assert.equal(dbg.holidayClass, true);
    assert.equal(dbg.perfMode, false);
    assert.equal(dbg.reducedMotion, false);
    assert.equal(dbg.documentHidden, false);
    assert.equal(dbg.canvasMounted, true);
    assert.ok(dbg.canvasWidth > 0 && dbg.canvasHeight > 0);
    assert.ok(dbg.flakeCount >= 70 && dbg.flakeCount <= 120, `expected 70-120 flakes, got ${dbg.flakeCount}`);
    assert.equal(dbg.animationRunning, true);
    assert.ok(dbg.lastFrameRendered > 0);
    assert.equal(dbg.lastError, null);
    assert.ok(h.ctxCalls.arc >= dbg.flakeCount, 'arc() should be called for each flake');
    assert.ok(h.ctxCalls.fill >= dbg.flakeCount, 'fill() should be called for each flake');
  } finally {
    h.cleanup();
  }
});

test('B. Christmas active + Performance Mode: snowing true, >= 45 flakes, ~20 FPS target, no shadow/blur', () => {
  const h = createHolidayHarness({ perf: true });
  try {
    h.stepFrame(60); // initial frame
    const initialFill = h.ctxCalls.fill;
    assert.ok(initialFill >= 45, `expected >= 45 flakes in perf mode, got ${initialFill}`);

    h.stepFrame(35); // < 50ms perf interval -> should skip draw
    assert.equal(h.ctxCalls.fill, initialFill, '35ms delta should be skipped under ~20 FPS perf cap');

    h.stepFrame(20); // total 55ms >= 50ms -> should draw
    assert.ok(h.ctxCalls.fill > initialFill, '55ms total delta should render next frame in perf mode');

    const dbg = h.api.debugState();
    assert.equal(dbg.perfMode, true);
    assert.equal(dbg.animationRunning, true);
    assert.ok(dbg.flakeCount >= 45 && dbg.flakeCount <= 60, `expected 45-60 flakes in perf mode, got ${dbg.flakeCount}`);
    assert.equal(h.ctxCalls.shadowBlurSet, 0);
    assert.equal(h.ctxCalls.shadowColorSet, 0);
  } finally {
    h.cleanup();
  }
});

test('C. Reduced Motion: stops animation when enabled, restarts when disabled', () => {
  const h = createHolidayHarness();
  try {
    h.stepFrame(40);
    assert.equal(h.api.debugState().animationRunning, true);

    h.setReducedMedia(true);
    h.api.sync();
    assert.equal(h.api.debugState().reducedMotion, true);
    assert.equal(h.api.debugState().animationRunning, false);
    assert.equal(h.api.flakes(), 0);

    h.setReducedMedia(false);
    h.api.sync();
    h.stepFrame(40);
    assert.equal(h.api.debugState().reducedMotion, false);
    assert.equal(h.api.debugState().animationRunning, true);
    assert.ok(h.api.flakes() >= 45);
  } finally {
    h.cleanup();
  }
});

test('D. Lifecycle: disable/re-enable, live perf toggle without duplicate RAF loops, hide/show, resize', () => {
  const h = createHolidayHarness();
  try {
    h.stepFrame(40);
    assert.equal(h.rafQueue.size, 1, 'exactly one RAF loop should be scheduled');

    // Toggle Performance Mode live
    h.body.classList.add('perf');
    h.api.sync();
    assert.equal(h.rafQueue.size, 1, 'toggling perf mode live must not create duplicate RAF loops');
    h.stepFrame(60);
    assert.equal(h.rafQueue.size, 1);

    // Hide / show window
    global.document.hidden = true;
    h.dispatchDoc('visibilitychange');
    assert.equal(h.api.debugState().animationRunning, false);
    assert.equal(h.rafQueue.size, 0);

    global.document.hidden = false;
    h.dispatchDoc('visibilitychange');
    assert.equal(h.api.debugState().animationRunning, true);
    assert.equal(h.rafQueue.size, 1);

    // Resize updates canvas dimensions
    global.window.innerWidth = 1600;
    global.window.innerHeight = 900;
    h.stepFrame(60);
    assert.equal(h.api.debugState().canvasWidth, 1600);
    assert.equal(h.api.debugState().canvasHeight, 900);

    // Disable & re-enable
    h.api.set(false);
    assert.equal(h.body.children.some((c) => c.id === 'holiday-bg'), false);
    assert.equal(h.api.flakes(), 0);
    assert.equal(h.rafQueue.size, 0);

    h.api.set(true);
    h.stepFrame(60);
    assert.equal(h.body.children.some((c) => c.id === 'holiday-bg'), true);
    assert.equal(h.rafQueue.size, 1);
    assert.ok(h.api.flakes() >= 45);
  } finally {
    h.cleanup();
  }
});

test('E. Canvas stacking: canvas mounted inside #holiday-bg with pointer-events: none, no #holiday-snow-overlay', () => {
  const h = createHolidayHarness();
  try {
    const bg = h.body.children.find((c) => c.id === 'holiday-bg');
    const overlay = h.body.children.find((c) => c.id === 'holiday-snow-overlay');
    assert.ok(bg, '#holiday-bg should be mounted');
    assert.equal(overlay, undefined, '#holiday-snow-overlay should not exist');
    const canvas = bg.children.find((c) => c.tagName === 'CANVAS');
    assert.ok(canvas, 'canvas should be mounted inside #holiday-bg');
    assert.equal(canvas.parentNode, bg);
    assert.equal(canvas.style.pointerEvents, 'none');
    assert.equal(canvas.getAttribute('aria-hidden'), 'true');
  } finally {
    h.cleanup();
  }
});
