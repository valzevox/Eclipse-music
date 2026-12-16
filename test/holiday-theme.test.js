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
  assert.equal(holiday.snowing({ on: true, hidden: false, covered: false, perf: true, reduced: false }), false);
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

test('CSS defines #holiday-bg (z-index: 0) and #holiday-snow-overlay (z-index: 50, pointer-events: none)', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/styles.css'), 'utf8');
  assert.match(css, /#holiday-bg\s*\{[^}]*z-index:\s*0;/s);
  assert.match(css, /#holiday-snow-overlay\s*\{[^}]*z-index:\s*50;/s);
  assert.match(css, /#holiday-snow-overlay\s*\{[^}]*pointer-events:\s*none;/s);
});

test('holiday.js mounts #holiday-bg + #holiday-snow-overlay with non-zero canvas, >= 45 flakes, and cleans up on disable', () => {
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      attributes: {},
      className: '',
      innerHTML: '',
      width: 0,
      height: 0,
      children: [],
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
          clearRect() {},
          beginPath() {},
          arc() {},
          fill() {},
          fillStyle: '',
          globalAlpha: 1
        };
      }
    };
    return el;
  };

  const body = makeEl('body');
  const docEl = makeEl('html');
  const storage = new Map([['eclipse_holiday', 'on']]);

  const orig = {
    window: global.window,
    document: global.document,
    localStorage: global.localStorage,
    navigator: global.navigator,
    MutationObserver: global.MutationObserver,
    requestAnimationFrame: global.requestAnimationFrame,
    cancelAnimationFrame: global.cancelAnimationFrame
  };

  try {
    global.document = {
      body,
      documentElement: docEl,
      hidden: false,
      createElement: (tag) => makeEl(tag),
      getElementById: () => null,
      querySelector: () => null,
      addEventListener() {},
      removeEventListener() {}
    };
    global.localStorage = {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    };
    global.navigator = { hardwareConcurrency: 8, deviceMemory: 16 };
    global.MutationObserver = class { observe() {} disconnect() {} };
    global.requestAnimationFrame = () => 1;
    global.cancelAnimationFrame = () => {};
    global.window = {
      innerWidth: 1280,
      innerHeight: 720,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      requestAnimationFrame: global.requestAnimationFrame,
      cancelAnimationFrame: global.cancelAnimationFrame
    };

    const modPath = require.resolve('../src/renderer/features/holiday.js');
    delete require.cache[modPath];
    require(modPath);

    const api = global.window.EclipseHoliday;
    assert.ok(api, 'EclipseHoliday should attach to window');

    const bg = body.children.find((c) => c.id === 'holiday-bg');
    const overlay = body.children.find((c) => c.id === 'holiday-snow-overlay');
    assert.ok(bg, '#holiday-bg should be mounted');
    assert.ok(overlay, '#holiday-snow-overlay should be mounted');
    assert.equal(overlay.getAttribute('aria-hidden'), 'true');
    assert.ok(overlay.width > 0 && overlay.height > 0, 'snow overlay canvas should have non-zero dimensions');
    assert.ok(overlay.getContext('2d'), 'snow overlay canvas should provide 2d context');
    assert.ok(api.flakes() >= 45, `flake count should be >= 45, got ${api.flakes()}`);

    api.set(false);
    assert.equal(body.children.some((c) => c.id === 'holiday-bg'), false, '#holiday-bg should be removed on disable');
    assert.equal(body.children.some((c) => c.id === 'holiday-snow-overlay'), false, '#holiday-snow-overlay should be removed on disable');
    assert.equal(api.flakes(), 0, 'flakes should be 0 after disable');

    api.destroy();
  } finally {
    global.window = orig.window;
    global.document = orig.document;
    global.localStorage = orig.localStorage;
    global.navigator = orig.navigator;
    global.MutationObserver = orig.MutationObserver;
    global.requestAnimationFrame = orig.requestAnimationFrame;
    global.cancelAnimationFrame = orig.cancelAnimationFrame;
  }
});
