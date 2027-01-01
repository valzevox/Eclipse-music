// test/tet-theme.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const H = require('../src/renderer/features/holiday.js');

const ROOT = path.join(__dirname, '..');
const readFile = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const day = (y, m, d) => new Date(y, m - 1, d, 12);

// ---------- 1. Pure season & Vietnam lunar table rules ----------
test('Tet 2027 season boundaries are Dec 28, 2026 through Feb 20, 2027', () => {
  assert.equal(H.TET_DAYS_BEFORE, 40);
  assert.equal(H.TET_DAYS_AFTER, 14);
  assert.deepEqual(H.TET[2027], [2, 6]);
  assert.deepEqual(
    [
      day(2026, 12, 27),
      day(2026, 12, 28),
      day(2026, 12, 31),
      day(2027, 1, 1),
      day(2027, 1, 6),
      day(2027, 1, 7),
      day(2027, 2, 6),
      day(2027, 2, 20),
      day(2027, 2, 21),
      day(2027, 7, 1),
      day(2027, 12, 17)
    ].map(H.tetSeason),
    [0, 2027, 2027, 2027, 2027, 2027, 2027, 2027, 0, 0, 2028]
  );
});

test('Multi-year Tet table (2027-2040) matches UTC+7 new moons and boundary offsets', () => {
  const rad = Math.PI / 180;
  const newMoon = (k) => {
    const t = k / 1236.85;
    const e = 1 - 0.002516 * t;
    const m = (2.5534 + 29.1053567 * k) * rad;
    const mm = (201.5643 + 385.81693528 * k) * rad;
    const f = (160.7108 + 390.67050284 * k) * rad;
    const om = (124.7746 - 1.56375588 * k) * rad;
    return 2451550.09766 + 29.530588861 * k + 0.00015437 * t * t
      - 0.4072 * Math.sin(mm) + 0.17241 * e * Math.sin(m) + 0.01608 * Math.sin(2 * mm)
      + 0.01039 * Math.sin(2 * f) + 0.00739 * e * Math.sin(mm - m) - 0.00514 * e * Math.sin(mm + m)
      + 0.00208 * e * e * Math.sin(2 * m) - 0.00111 * Math.sin(mm - 2 * f) - 0.00017 * Math.sin(om);
  };

  const years = Object.keys(H.TET).map(Number).sort((a, b) => a - b);
  assert.equal(years[0], 2027);
  assert.equal(years[years.length - 1], 2040);
  assert.equal(years.length, 14);

  for (const year of years) {
    const [month, date] = H.TET[year];
    const want = Date.UTC(year, month - 1, date);
    const k = Math.round((want / 864e5 + 2440587.5 - 2451550.09766) / 29.530588861);
    const vnDate = new Date((newMoon(k) - 2440587.5) * 864e5 - 75e3 + 7 * 36e5);
    assert.equal(vnDate.toISOString().slice(0, 10), new Date(want).toISOString().slice(0, 10), `year ${year}`);

    const start = new Date(year, month - 1, date - H.TET_DAYS_BEFORE, 12);
    const beforeStart = new Date(year, month - 1, date - H.TET_DAYS_BEFORE - 1, 12);
    const end = new Date(year, month - 1, date + H.TET_DAYS_AFTER, 12);
    const afterEnd = new Date(year, month - 1, date + H.TET_DAYS_AFTER + 1, 12);
    assert.equal(H.tetSeason(beforeStart), 0, `${year} before start`);
    assert.equal(H.tetSeason(start), year, `${year} start`);
    assert.equal(H.tetSeason(end), year, `${year} end`);
    assert.equal(H.tetSeason(afterEnd), 0, `${year} after end`);
  }
});

test('Tet preference helpers handle off/0/on/1/null and separate announcement markers', () => {
  const inTet = day(2027, 1, 15);
  const outTet = day(2027, 7, 1);

  assert.equal(H.isTetOff('off'), true);
  assert.equal(H.isTetOff('0'), true);
  assert.equal(H.isTetOff('on'), false);
  assert.equal(H.isTetOff('1'), false);
  assert.equal(H.isTetOff(null), false);

  assert.equal(H.isTetOn(null, inTet), true);
  assert.equal(H.isTetOn(null, outTet), false);
  assert.equal(H.isTetOn('off', inTet), false);
  assert.equal(H.isTetOn('0', inTet), false);
  assert.equal(H.isTetOn('on', outTet), true);
  assert.equal(H.isTetOn('1', outTet), true);

  assert.equal(H.tetSavedFor(true, inTet), null);
  assert.equal(H.tetSavedFor(true, outTet), 'on');
  assert.equal(H.tetSavedFor(false, inTet), 'off');

  assert.equal(H.shouldAnnounceTet(null, null, inTet), true);
  assert.equal(H.shouldAnnounceTet(null, '2026', inTet), true);
  assert.equal(H.shouldAnnounceTet(null, '2027', inTet), false);
  assert.equal(H.shouldAnnounceTet('off', null, inTet), false);
  assert.equal(H.shouldAnnounceTet('0', null, inTet), false);
  assert.equal(H.shouldAnnounceTet('on', null, outTet), false);
});

test('Deterministic overlap resolver never allows dual themes across Dec 27 - Feb 21', () => {
  const dec27 = day(2026, 12, 27); // Christmas only
  const dec28 = day(2026, 12, 28); // Overlap start
  const jan01 = day(2027, 1, 1);   // Overlap mid
  const jan06 = day(2027, 1, 6);   // Overlap end
  const jan07 = day(2027, 1, 7);   // Tet only
  const feb20 = day(2027, 2, 20);  // Tet last day
  const feb21 = day(2027, 2, 21);  // Neither
  const july1 = day(2027, 7, 1);   // Neither

  // Dec 27: Christmas only
  assert.equal(H.resolveHoliday(null, null, dec27), 'christmas');
  assert.equal(H.resolveHoliday('off', null, dec27), 'none');
  assert.equal(H.resolveHoliday(null, 'off', dec27), 'christmas');

  // Overlap Dec 28 - Jan 6: Tet wins unless explicitly disabled ('off' or '0')
  for (const d of [dec28, jan01, jan06]) {
    assert.equal(H.resolveHoliday(null, null, d), 'tet');
    assert.equal(H.resolveHoliday('on', null, d), 'tet');
    assert.equal(H.resolveHoliday('off', null, d), 'tet');
    assert.equal(H.resolveHoliday(null, 'on', d), 'tet');
    assert.equal(H.resolveHoliday(null, '1', d), 'tet');
    assert.equal(H.resolveHoliday(null, 'off', d), 'christmas');
    assert.equal(H.resolveHoliday(null, '0', d), 'christmas');
    assert.equal(H.resolveHoliday('on', 'off', d), 'christmas');
    assert.equal(H.resolveHoliday('off', 'off', d), 'none');
    assert.equal(H.resolveHoliday('off', '0', d), 'none');
  }

  // Jan 7 - Feb 20: Tet operates independently
  for (const d of [jan07, feb20]) {
    assert.equal(H.resolveHoliday(null, null, d), 'tet');
    assert.equal(H.resolveHoliday('off', null, d), 'tet');
    assert.equal(H.resolveHoliday(null, 'off', d), 'none');
    assert.equal(H.resolveHoliday('on', 'off', d), 'christmas');
  }

  // Outside both seasons
  for (const d of [feb21, july1]) {
    assert.equal(H.resolveHoliday(null, null, d), 'none');
    assert.equal(H.resolveHoliday('on', null, d), 'christmas');
    assert.equal(H.resolveHoliday(null, 'on', d), 'tet');
    assert.equal(H.resolveHoliday('on', 'on', d), 'tet');
  }
});

test('Petal rules, physics, and adaptive cap behave cleanly', () => {
  const ok = { on: true, hidden: false, covered: false, perf: false, reduced: false, lowBattery: false };
  assert.equal(H.falling(ok), true);
  assert.equal(H.falling({ ...ok, on: false }), false);
  for (const k of ['hidden', 'covered', 'perf', 'reduced', 'lowBattery']) {
    assert.equal(H.falling({ ...ok, [k]: true }), false, k);
  }

  assert.equal(H.petalCount({ cores: 4, memory: 8 }), 22);
  assert.equal(H.petalCount({ cores: 8, memory: 2 }), 22);
  assert.equal(H.petalCount({ cores: 8, memory: 8 }), 45);
  assert.equal(H.adaptPetals(45, 34), 45);
  const steps = [];
  for (let n = 45; n > 0;) { n = H.adaptPetals(n, 90); steps.push(n); }
  assert.deepEqual(steps, [22, 11, 0]);

  let seed = 13;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  let p = H.makePetal(1280, 720, rnd, true);
  let wraps = 0;
  for (let i = 0; i < 6000; i++) {
    const next = H.movePetal(p, 0.033, 1280, 720, rnd);
    if (next !== p) { wraps++; assert.ok(next.y < 0); }
    p = next;
    assert.ok(p.y <= 735 && p.x >= 0 && p.x <= 1280);
  }
  assert.ok(wraps >= 2);
});

// ---------- 2. Full DOM / lifecycle / power / modal harness ----------
function createTetHarness(options = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const observers = [];
  const timeouts = new Map();
  const intervals = new Map();
  let nextTimerId = 1;
  let nextRafId = 1;
  const rafQueue = new Map();
  let currentNow = options.startNow ?? 1000;
  let powerUnsubCalled = 0;
  let batteryStateCb = null;
  let batteryObj = null;
  let createdCanvases = 0;
  let spriteContexts = 0;
  const drawImageCalls = [];
  const transforms = [];
  const storageWrites = [];

  let body = null;
  const allModalNodes = [];

  const matchesSelector = (el, sel) => {
    const raw = sel.trim();
    if (!raw) return false;
    const negations = [];
    const base = raw.replace(/:not\(([^)]+)\)/g, (_m, inner) => {
      negations.push(inner.trim());
      return '';
    });
    const parts = base.split(/(?=[.#])/).filter(Boolean);
    for (const part of parts) {
      if (part.startsWith('#') && el.id !== part.slice(1)) return false;
      else if (part.startsWith('.') && !el.classList.contains(part.slice(1))) return false;
      else if (!part.startsWith('#') && !part.startsWith('.') && el.tagName !== part.toUpperCase()) return false;
    }
    for (const neg of negations) {
      if (matchesSelector(el, neg)) return false;
    }
    return true;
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
    add(c) { this._set.add(c); el.className = Array.from(this._set).join(' '); },
    remove(c) { this._set.delete(c); el.className = Array.from(this._set).join(' '); },
    contains(c) { return this._set.has(c); }
  });

  const makeEl = (tag) => {
    if (tag.toLowerCase() === 'canvas') createdCanvases++;
    let _w = 0;
    let _h = 0;
    let _html = '';
    let _className = '';
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      attributes: {},
      get className() { return _className; },
      set className(v) {
        _className = String(v || '');
        this.classList._set = new Set(_className.split(/\s+/).filter(Boolean));
      },
      style: { setProperty(k, v) { this[k] = v; } },
      children: [],
      parentNode: null,
      get parentElement() { return this.parentNode; },
      get width() { return _w; },
      set width(v) { _w = v; },
      get height() { return _h; },
      set height(v) { _h = v; },
      get innerHTML() { return _html; },
      set innerHTML(v) {
        _html = String(v);
        if (this.id === 'holiday-bg') {
          this.children = [];
          const sky = makeEl('div');
          sky.classList.add('holiday-sky');
          this.appendChild(sky);
        }
        if (this.classList.contains('holiday-toast')) {
          this.children = [];
          const sBtn = makeEl('button');
          sBtn.classList.add('holiday-toast-settings');
          const offBtn = makeEl('button');
          offBtn.classList.add('holiday-toast-off');
          this.appendChild(sBtn);
          this.appendChild(offBtn);
        }
      },
      get isConnected() {
        let cur = this;
        while (cur) { if (cur === body) return true; cur = cur.parentNode; }
        return false;
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { if (listeners.has(type)) listeners.get(type).delete(fn); },
      click() {
        const set = listeners.get('click');
        if (set) for (const fn of set) fn({ stopPropagation() {} });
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
      querySelector(sel) {
        const parts = sel.split(',').map((p) => p.trim());
        for (const p of parts) {
          const hit = findDescendant(this, (node) => matchesSelector(node, p));
          if (hit) return hit;
        }
        return null;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: global.window.innerWidth, height: global.window.innerHeight };
      },
      getContext(type) {
        if (type !== '2d') return null;
        const isMain = this.id === 'holiday-snow-overlay';
        if (!isMain) spriteContexts++;
        return {
          fillStyle: '',
          globalAlpha: 1,
          setTransform(...args) { if (isMain) transforms.push(args); },
          clearRect() {},
          beginPath() {},
          arc() {},
          ellipse() {},
          fill() {},
          translate() {},
          rotate() {},
          scale() {},
          drawImage(...args) { if (isMain) drawImageCalls.push(args); }
        };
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

  const toastBox = makeEl('div');
  toastBox.id = 'toast-container';
  body.appendChild(toastBox);

  const btnXmas = makeEl('button');
  btnXmas.id = 'btn-holiday-theme';
  body.appendChild(btnXmas);

  const btnTet = makeEl('button');
  btnTet.id = 'btn-tet-theme';
  body.appendChild(btnTet);

  const modal = makeEl('div');
  modal.classList.add('modal-backdrop');
  if (options.modalVisible) modal.classList.add('visible');
  body.appendChild(modal);
  allModalNodes.push(modal);

  let updateModal = null;
  if (options.includeUpdateModal) {
    updateModal = makeEl('div');
    updateModal.id = 'update-modal';
    updateModal.className = options.updateModalHidden === false
      ? 'modal-backdrop ota-update-backdrop'
      : 'modal-backdrop ota-update-backdrop hidden';
    body.appendChild(updateModal);
  }

  let splashEl = null;
  if (options.includeSplash) {
    splashEl = makeEl('div');
    splashEl.id = 'splash';
    if (options.splashHidden !== false) splashEl.classList.add('hide');
    body.appendChild(splashEl);
  }

  if (options.lightTheme) body.classList.add('theme-light');
  if (options.perfClass) body.classList.add('perf');

  const storage = new Map();
  if (options.storage) {
    for (const [k, v] of Object.entries(options.storage)) {
      if (v !== null && v !== undefined) storage.set(k, String(v));
    }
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
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
    setInterval: global.setInterval,
    clearInterval: global.clearInterval,
    Date: global.Date
  };

  if (options.fixedDate) {
    const ms = options.fixedDate.getTime();
    const RealDate = orig.Date;
    function MockDate(...args) { return args.length === 0 ? new RealDate(ms) : new RealDate(...args); }
    MockDate.now = () => ms;
    MockDate.parse = RealDate.parse;
    MockDate.UTC = RealDate.UTC;
    MockDate.prototype = RealDate.prototype;
    global.Date = MockDate;
  }

  const addTo = (map, type, fn) => { if (!map.has(type)) map.set(type, new Set()); map.get(type).add(fn); };
  const removeFrom = (map, type, fn) => { if (map.has(type)) map.get(type).delete(fn); };

  global.setTimeout = (fn, ms) => { const id = nextTimerId++; timeouts.set(id, { fn, ms }); return id; };
  global.clearTimeout = (id) => { timeouts.delete(id); };
  global.setInterval = (fn, ms) => { const id = nextTimerId++; intervals.set(id, { fn, ms }); return id; };
  global.clearInterval = (id) => { intervals.delete(id); };

  global.document = {
    body,
    documentElement: docEl,
    hidden: !!options.hidden,
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => findDescendant(body, (n) => n.id === id),
    querySelector: (sel) => {
      const parts = sel.split(',').map((p) => p.trim());
      for (const p of parts) {
        const hit = findDescendant(body, (n) => matchesSelector(n, p));
        if (hit) return hit;
      }
      return null;
    },
    querySelectorAll: (sel) => {
      const parts = sel.split(',').map((p) => p.trim()).filter(Boolean);
      const seen = new Set();
      return findAll(body, (n) => {
        if (seen.has(n)) return false;
        if (parts.some((p) => matchesSelector(n, p))) { seen.add(n); return true; }
        return false;
      });
    },
    addEventListener: (type, fn) => addTo(docListeners, type, fn),
    removeEventListener: (type, fn) => removeFrom(docListeners, type, fn)
  };
  global.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storageWrites.push({ op: 'set', key: k, value: String(v) }); storage.set(k, String(v)); },
    removeItem: (k) => { storageWrites.push({ op: 'remove', key: k }); storage.delete(k); }
  };

  const nav = { hardwareConcurrency: options.cores ?? 8, deviceMemory: options.memory ?? 16 };
  if (options.withBatteryApi) {
    const batListeners = new Map();
    batteryObj = {
      charging: !!options.batteryCharging,
      level: options.batteryLevel ?? 1,
      listeners: batListeners,
      addEventListener(type, fn) { addTo(batListeners, type, fn); },
      removeEventListener(type, fn) { removeFrom(batListeners, type, fn); },
      emit(type) { const s = batListeners.get(type); if (s) for (const fn of s) fn(); }
    };
    nav.getBattery = () => Promise.resolve(batteryObj);
  }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, enumerable: true, writable: true, value: nav });

  global.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.disconnected = false; this.observed = []; observers.push(this); }
    observe(target, config) { this.observed.push({ target, config }); }
    disconnect() { this.disconnected = true; }
  };
  global.requestAnimationFrame = (cb) => { const id = nextRafId++; rafQueue.set(id, cb); return id; };
  global.cancelAnimationFrame = (id) => { rafQueue.delete(id); };

  const electronAPI = options.withElectronPower
    ? {
        isOnBatteryPower: () => Promise.resolve(!!options.initialOnBattery),
        onBatteryState: (cb) => {
          batteryStateCb = cb;
          return () => { powerUnsubCalled++; batteryStateCb = null; };
        }
      }
    : undefined;

  global.window = {
    electronAPI,
    innerWidth: options.width ?? 1280,
    innerHeight: options.height ?? 720,
    devicePixelRatio: options.dpr ?? 2,
    performance: { now: () => currentNow },
    matchMedia: () => ({
      get matches() { return reducedMatches; },
      addEventListener(type, fn) { if (type === 'change') mediaListeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'change') mediaListeners.delete(fn); }
    }),
    getComputedStyle: () => ({ zIndex: '0' }),
    addEventListener: (type, fn) => addTo(winListeners, type, fn),
    removeEventListener: (type, fn) => removeFrom(winListeners, type, fn),
    requestAnimationFrame: global.requestAnimationFrame,
    cancelAnimationFrame: global.cancelAnimationFrame
  };

  const modPath = require.resolve('../src/renderer/features/holiday.js');
  delete require.cache[modPath];
  require(modPath);

  return {
    api: global.window.EclipseHoliday,
    body, docEl, modal, updateModal, splashEl, toastBox, btnXmas, btnTet, makeEl,
    storage, storageWrites, rafQueue, observers, docListeners, winListeners, mediaListeners,
    timeouts, intervals, drawImageCalls, transforms,
    get createdCanvases() { return createdCanvases; },
    get spriteContexts() { return spriteContexts; },
    get powerUnsubCalled() { return powerUnsubCalled; },
    get batteryObj() { return batteryObj; },
    emitBatteryState(val) { if (batteryStateCb) batteryStateCb(val); },
    triggerMutations() { for (const o of observers) if (!o.disconnected) o.cb([{ type: 'attributes' }]); },
    stepFrame(deltaMs = 40) {
      currentNow += deltaMs;
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(currentNow);
    },
    runTimeouts() {
      const entries = Array.from(timeouts.entries());
      timeouts.clear();
      for (const [, t] of entries) t.fn();
    },
    runIntervals(advanceMs = 200) {
      currentNow += advanceMs;
      for (const item of Array.from(intervals.values())) item.fn();
    },
    dispatchDoc(type) { const s = docListeners.get(type); if (s) for (const fn of s) fn(); },
    dispatchWin(type, e) { const s = winListeners.get(type); if (s) for (const fn of s) fn(e); },
    setReduced(val) { reducedMatches = val; for (const fn of mediaListeners) fn({ matches: val }); },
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
      global.setTimeout = orig.setTimeout;
      global.clearTimeout = orig.clearTimeout;
      global.setInterval = orig.setInterval;
      global.clearInterval = orig.clearInterval;
      global.Date = orig.Date;
    }
  };
}

test('Overlap Dec 28 - Jan 6 renders Tet only, preserves eclipse_holiday, and falls back when Tet is off', () => {
  // Default overlap (Dec 31, 2026): Tet wins, zero dual render, eclipse_holiday untouched
  const h = createTetHarness({ fixedDate: day(2026, 12, 31), storage: { eclipse_holiday: 'on' } });
  try {
    h.stepFrame(40);
    const dbg = h.api.debugState();
    assert.equal(dbg.activeTheme, 'tet');
    assert.equal(dbg.tetActive, true);
    assert.equal(dbg.active, false);
    assert.equal(dbg.tetClass, true);
    assert.equal(dbg.holidayClass, false);
    assert.equal(h.body.classList.contains('tet-on'), true);
    assert.equal(h.body.classList.contains('holiday-on'), false);
    assert.equal(h.btnTet.getAttribute('aria-pressed'), 'true');
    assert.equal(h.btnXmas.getAttribute('data-overridden'), 'tet');
    assert.equal(h.body.children.filter((c) => c.id === 'holiday-bg').length, 1);
    assert.equal(h.body.children.filter((c) => c.id === 'holiday-snow-overlay').length, 1);
    const bg = h.body.children.find((c) => c.id === 'holiday-bg');
    assert.equal(bg.classList.contains('holiday-tet'), true);
    assert.equal(bg.classList.contains('holiday-christmas'), false);
    assert.ok(bg.innerHTML.includes('holiday-lantern'));
    assert.ok(bg.innerHTML.includes('holiday-branch'));
    assert.equal(h.storage.get('eclipse_holiday'), 'on');
    assert.equal(h.storageWrites.some((w) => w.key === 'eclipse_holiday'), false);

    // Explicitly turn Tet off: Christmas takes over immediately and eclipse_holiday stays untouched!
    h.api.setTet(false);
    assert.equal(h.storage.get('eclipse_tet'), 'off');
    assert.equal(h.storage.get('eclipse_holiday'), 'on');
    assert.equal(h.storageWrites.some((w) => w.key === 'eclipse_holiday'), false);
    const afterOff = h.api.debugState();
    assert.equal(afterOff.activeTheme, 'christmas');
    assert.equal(afterOff.holidayClass, true);
    assert.equal(afterOff.tetClass, false);
    assert.equal(bg.classList.contains('holiday-christmas'), true);
    assert.equal(bg.classList.contains('holiday-tet'), false);
    assert.ok(bg.innerHTML.includes('holiday-snowman'));
  } finally {
    h.cleanup();
  }

  // Flag form eclipse_tet === '0' also disables Tet during overlap
  const hZero = createTetHarness({ fixedDate: day(2027, 1, 3), storage: { eclipse_tet: '0' } });
  try {
    assert.equal(hZero.api.debugState().activeTheme, 'christmas');
    assert.equal(hZero.storage.get('eclipse_tet'), '0');
    assert.equal(hZero.storageWrites.some((w) => w.key === 'eclipse_holiday'), false);
  } finally {
    hZero.cleanup();
  }

  // Jan 7, 2027: Tet runs independently even if Christmas is explicitly off
  const hJan7 = createTetHarness({ fixedDate: day(2027, 1, 7), storage: { eclipse_holiday: 'off' } });
  try {
    assert.equal(hJan7.api.debugState().activeTheme, 'tet');
    assert.equal(hJan7.storage.get('eclipse_holiday'), 'off');
  } finally {
    hJan7.cleanup();
  }
});

test('Tet sprites are built once per palette, reused across frames, and preserve HiDPI DPR transform', () => {
  const h = createTetHarness({ fixedDate: day(2027, 2, 6), dpr: 2 });
  try {
    const canvasesBefore = h.createdCanvases; // includes main overlay canvas
    h.stepFrame(40);
    assert.equal(h.api.debugState().spriteCount, 4);
    assert.equal(h.api.debugState().petalCount, 45);
    assert.equal(h.api.debugState().renderedPetalCount, 45);
    assert.equal(h.drawImageCalls.length, 45);
    const createdAfterFirst = h.createdCanvases;
    assert.equal(createdAfterFirst - canvasesBefore, 4, 'exactly 4 offscreen sprites created');
    assert.ok(h.transforms.every((t) => t[0] === 2 && t[3] === 2), 'DPR=2 preserved on every reset');

    // Second and third frames reuse the exact 4 sprites with zero new canvas allocations
    h.stepFrame(40);
    h.stepFrame(40);
    assert.equal(h.createdCanvases, createdAfterFirst);
    assert.equal(h.drawImageCalls.length, 135);

    // Light theme builds light sprite set once and reuses it
    h.body.classList.add('theme-light');
    h.stepFrame(40);
    assert.equal(h.createdCanvases, createdAfterFirst + 4);
    h.stepFrame(40);
    assert.equal(h.createdCanvases, createdAfterFirst + 4);
  } finally {
    h.cleanup();
  }
});

test('Tet pauses cleanly for hidden tab, modal-covered, Perf Mode, reduced motion, and battery/power signals', async () => {
  const h = createTetHarness({
    fixedDate: day(2027, 1, 20),
    withElectronPower: true,
    initialOnBattery: false,
    withBatteryApi: true,
    batteryCharging: true,
    batteryLevel: 0.9
  });
  try {
    for (let i = 0; i < 6; i++) await Promise.resolve();
    h.stepFrame(40);
    assert.equal(h.api.debugState().animationRunning, true);

    // Hidden tab stops animation
    global.document.hidden = true;
    h.dispatchDoc('visibilitychange');
    assert.equal(h.api.debugState().animationRunning, false);
    global.document.hidden = false;
    h.dispatchDoc('visibilitychange');
    assert.equal(h.api.debugState().animationRunning, true);

    // Visible modal stops animation and sets debugState().covered === true
    h.modal.classList.add('visible');
    h.triggerMutations();
    assert.equal(h.api.debugState().covered, true);
    assert.equal(h.api.debugState().animationRunning, false);
    h.modal.classList.remove('visible');
    h.triggerMutations();
    assert.equal(h.api.debugState().covered, false);
    assert.equal(h.api.debugState().animationRunning, true);

    // Performance Mode stops Tet petals (unlike Christmas snow)
    h.body.classList.add('perf');
    h.triggerMutations();
    assert.equal(h.api.debugState().animationRunning, false);
    h.body.classList.remove('perf');
    h.triggerMutations();
    assert.equal(h.api.debugState().animationRunning, true);

    // Reduced motion stops Tet petals
    h.setReduced(true);
    assert.equal(h.api.debugState().animationRunning, false);
    h.setReduced(false);
    assert.equal(h.api.debugState().animationRunning, true);

    // Electron powerMonitor on-battery pauses petals, on-ac resumes
    h.emitBatteryState(true);
    assert.equal(h.api.debugState().onBattery, true);
    assert.equal(h.api.debugState().animationRunning, false);
    h.emitBatteryState(false);
    assert.equal(h.api.debugState().onBattery, false);
    assert.equal(h.api.debugState().animationRunning, true);

    // navigator.getBattery() low battery fallback pauses petals, charging resumes
    h.batteryObj.charging = false;
    h.batteryObj.level = 0.12;
    h.batteryObj.emit('levelchange');
    assert.equal(h.api.debugState().lowBattery, true);
    assert.equal(h.api.debugState().animationRunning, false);
    h.batteryObj.charging = true;
    h.batteryObj.emit('chargingchange');
    assert.equal(h.api.debugState().lowBattery, false);
    assert.equal(h.api.debugState().animationRunning, true);

    // destroy() unsubscribes IPC and battery listeners cleanly
    h.api.destroy();
    assert.equal(h.powerUnsubCalled, 1);
    assert.equal(h.batteryObj.listeners.get('levelchange').size, 0);
    assert.equal(h.batteryObj.listeners.get('chargingchange').size, 0);
    assert.ok(h.observers.every((o) => o.disconnected));
    assert.equal(h.docListeners.get('visibilitychange').size, 0);
    assert.equal(h.winListeners.get('resize').size, 0);
    assert.equal(h.winListeners.get('storage').size, 0);
    assert.equal(h.mediaListeners.size, 0);
  } finally {
    h.cleanup();
  }
});

test('Tet adaptive petal cap steps down to 0 and recovers on explicit re-enable', () => {
  const h = createTetHarness({ fixedDate: day(2027, 2, 1) });
  try {
    h.stepFrame(40);
    for (let i = 0; i < 17; i++) h.stepFrame(500); // past 8s warm-up
    for (let i = 0; i < 120; i++) h.stepFrame(80); // 45 -> 22
    assert.equal(h.api.debugState().petalCount, 22);
    for (let i = 0; i < 120; i++) h.stepFrame(80); // 22 -> 11
    assert.equal(h.api.debugState().petalCount, 11);
    for (let i = 0; i < 120; i++) h.stepFrame(80); // 11 -> 0 (stops cleanly)
    assert.equal(h.api.debugState().animationRunning, false);
    assert.equal(h.api.petals(), 0);

    // Turn off and back on restores at least 12 petals
    h.api.setTet(false);
    h.api.setTet(true);
    h.stepFrame(40);
    assert.equal(h.api.debugState().animationRunning, true);
    assert.ok(h.api.petals() >= 11);
  } finally {
    h.cleanup();
  }
});

test('Tet announcement uses separate eclipse_tet_seen, waits while covered, and Turn off never touches eclipse_holiday', () => {
  const h = createTetHarness({
    fixedDate: day(2026, 12, 30),
    modalVisible: true,
    storage: { eclipse_holiday: 'on', eclipse_holiday_seen: '2026' }
  });
  try {
    // Wait past initial 3500ms delay while covered by modal: toast must NOT appear
    h.runTimeouts();
    assert.equal(h.toastBox.children.length, 0);
    assert.equal(h.storage.get('eclipse_tet_seen'), undefined);
    assert.equal(h.storage.get('eclipse_holiday_seen'), '2026');

    // Uncover modal and retry announce
    h.modal.classList.remove('visible');
    h.runTimeouts();
    assert.equal(h.toastBox.children.length, 1);
    assert.equal(h.storage.get('eclipse_tet_seen'), '2027');
    assert.equal(h.storage.get('eclipse_holiday_seen'), '2026');

    const toast = h.toastBox.children[0];
    assert.ok(toast.innerHTML.includes('Vietnamese Tết Theme is on'));

    // Click Turn off inside toast -> disables Tet only, preserves eclipse_holiday
    const offBtn = toast.querySelector('.holiday-toast-off');
    offBtn.click();
    assert.equal(h.storage.get('eclipse_tet'), 'off');
    assert.equal(h.storage.get('eclipse_holiday'), 'on');
    assert.equal(h.api.debugState().activeTheme, 'christmas');

    // destroy() clears remaining toast timers cleanly
    h.api.destroy();
    assert.equal(h.intervals.size, 0);
    assert.equal(h.timeouts.size, 0);
  } finally {
    h.cleanup();
  }
});

test('UI wiring, IPC powerMonitor plumbing, CSS gating, and zero competitor branding hold', () => {
  const html = readFile('src', 'renderer', 'index.html');
  const css = readFile('src', 'renderer', 'styles.css');
  const js = readFile('src', 'renderer', 'features', 'holiday.js');
  const settings = readFile('src', 'renderer', 'modules', 'settings-shell.js');
  const main = readFile('src', 'main', 'main.js');
  const preload = readFile('src', 'main', 'preload.js');

  assert.match(html, /id="setting-seasonal-effects"[\s\S]*id="btn-tet-theme"[\s\S]*badge-new">NEW</);
  assert.match(html, /id="btn-holiday-theme"/);
  assert.match(settings, /'tet', 'lunar new year'/);
  assert.match(settings, /classList\.contains\('holiday-on'\)\s*\|\|\s*document\.body\.classList\.contains\('tet-on'\)/);
  assert.match(main, /ipcMain\.handle\('power:is-on-battery'/);
  assert.match(main, /powerMonitor\.on\('on-battery'/);
  assert.match(main, /powerMonitor\.on\('on-ac'/);
  assert.match(main, /removeListener\('on-battery'/);
  assert.match(preload, /isOnBatteryPower:/);
  assert.match(preload, /onBatteryState:/);

  assert.match(css, /body\.theme-light #holiday-bg\.holiday-tet/);
  assert.match(css, /body\.perf #holiday-bg\.holiday-tet \.holiday-lantern\s*\{\s*animation:\s*none;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*#holiday-bg\.holiday-tet \.holiday-lantern\s*\{\s*animation:\s*none;/);

  assert.equal(/write\(['"]eclipse_holiday['"]/.test(js), false);
  assert.equal(/removeItem\(['"]eclipse_holiday['"]/.test(js), false);

  const bannedWords = [
    'bmFtaWRh', 'ZWNob211c2lj', 'c2ltcG11c2lj', 'dmltdXNpYw==', 'aW5uZXJ0dW5l',
    'bXVyaWVs', 'cmlmZg==', 'b3Zlcmdsb3c=', 'c3BvdGlmeQ==', 'c291bmRjbG91ZA=='
  ].map((s) => Buffer.from(s, 'base64').toString('utf8'));
  const banned = new RegExp(`\\b(${bannedWords.join('|')})\\b`, 'i');
  assert.equal(banned.test(js), false, 'holiday.js must contain zero third-party brand names');
});

test('Permanently mounted hidden #update-modal and #splash.hide do not block Tet or Christmas animation or toasts', () => {
  for (const themeCase of [
    { name: 'tet', date: day(2027, 1, 20), storage: {}, expectedTheme: 'tet', expectedToast: 'Vietnamese Tết Theme is on', expectedSeenKey: 'eclipse_tet_seen', expectedSeenVal: '2027' },
    { name: 'christmas', date: day(2026, 12, 22), storage: {}, expectedTheme: 'christmas', expectedToast: 'Christmas Theme is on', expectedSeenKey: 'eclipse_holiday_seen', expectedSeenVal: '2026' }
  ]) {
    const h = createTetHarness({
      fixedDate: themeCase.date,
      storage: themeCase.storage,
      includeUpdateModal: true,
      updateModalHidden: true,
      includeSplash: true,
      splashHidden: true
    });
    try {
      h.stepFrame(40);
      assert.equal(h.api.debugState().activeTheme, themeCase.expectedTheme, themeCase.name);
      assert.equal(h.api.debugState().covered, false, `${themeCase.name}: hidden #update-modal and #splash.hide must not cover`);
      assert.equal(h.api.debugState().animationRunning, true, `${themeCase.name}: animation must run when hidden`);

      // Toast fires cleanly when hidden update modal and hidden splash exist
      h.runTimeouts();
      assert.equal(h.toastBox.children.length, 1, `${themeCase.name}: announce toast must appear`);
      assert.ok(h.toastBox.children[0].innerHTML.includes(themeCase.expectedToast), themeCase.name);
      assert.equal(h.storage.get(themeCase.expectedSeenKey), themeCase.expectedSeenVal, themeCase.name);

      // Opening #update-modal (removing .hidden) pauses animation
      h.updateModal.classList.remove('hidden');
      h.triggerMutations();
      assert.equal(h.api.debugState().covered, true, `${themeCase.name}: visible #update-modal covers`);
      assert.equal(h.api.debugState().animationRunning, false, `${themeCase.name}: paused while #update-modal visible`);

      // Closing #update-modal (adding .hidden) resumes animation
      h.updateModal.classList.add('hidden');
      h.triggerMutations();
      assert.equal(h.api.debugState().covered, false, `${themeCase.name}: hidden #update-modal uncovers`);
      assert.equal(h.api.debugState().animationRunning, true, `${themeCase.name}: resumes after #update-modal hidden`);

      // Visible #splash (removing .hide) pauses animation; hiding resumes
      h.splashEl.classList.remove('hide');
      h.triggerMutations();
      assert.equal(h.api.debugState().covered, true, `${themeCase.name}: visible #splash covers`);
      assert.equal(h.api.debugState().animationRunning, false, `${themeCase.name}: paused while #splash visible`);
      h.splashEl.classList.add('hide');
      h.triggerMutations();
      assert.equal(h.api.debugState().covered, false, `${themeCase.name}: hidden #splash uncovers`);
      assert.equal(h.api.debugState().animationRunning, true, `${themeCase.name}: resumes after #splash hidden`);

      // Dynamic #eclipse-update-modal without .hidden covers; adding .hidden uncovers
      const dyn = h.makeEl('div');
      dyn.id = 'eclipse-update-modal';
      h.body.appendChild(dyn);
      for (const o of h.observers) if (!o.disconnected) o.cb([{ type: 'childList', addedNodes: [dyn], removedNodes: [] }]);
      assert.equal(h.api.debugState().covered, true, `${themeCase.name}: dynamic #eclipse-update-modal covers`);
      assert.equal(h.api.debugState().animationRunning, false, `${themeCase.name}: paused by dynamic #eclipse-update-modal`);
      const observedWithDyn = h.observers.flatMap((o) => o.observed.map((entry) => entry.target));
      assert.ok(observedWithDyn.includes(dyn), `${themeCase.name}: dynamic #eclipse-update-modal observed`);
      dyn.classList.add('hidden');
      h.triggerMutations();
      assert.equal(h.api.debugState().covered, false, `${themeCase.name}: hidden #eclipse-update-modal uncovers`);
      assert.equal(h.api.debugState().animationRunning, true, `${themeCase.name}: resumes after #eclipse-update-modal hidden`);

      // Verify modalWatch observed #update-modal and #splash and disconnects cleanly on destroy
      const observedTargets = h.observers.flatMap((o) => o.observed.map((entry) => entry.target));
      assert.ok(observedTargets.includes(h.updateModal), `${themeCase.name}: #update-modal observed`);
      assert.ok(observedTargets.includes(h.splashEl), `${themeCase.name}: #splash observed`);
      h.api.destroy();
      assert.ok(h.observers.every((o) => o.disconnected), `${themeCase.name}: observers disconnected`);
    } finally {
      h.cleanup();
    }
  }
});
