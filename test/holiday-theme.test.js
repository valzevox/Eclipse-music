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
  assert.equal(holiday.flakeCount({ cores: 4, memory: 8 }), 24);
  assert.equal(holiday.flakeCount({ cores: 8, memory: 16 }), 50);
  assert.equal(holiday.adapt(50, 30), 50);
  assert.equal(holiday.adapt(50, 80), 25);
  assert.equal(holiday.adapt(12, 80), 18);
  assert.equal(holiday.adapt(20, 80), 18);
  assert.equal(holiday.adapt(10, 20), 18);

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

test('holiday.js swaps #nav-home-app-icon src and calls electronAPI.setHolidayIcon', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer/features/holiday.js'), 'utf8');
  assert.ok(src.includes("getElementById('nav-home-app-icon')"));
  assert.ok(src.includes('../../assets/icon-christmas.png'));
  assert.ok(src.includes('dataset.originalSrc'));
  assert.ok(src.includes('window.electronAPI?.setHolidayIcon?.(on)'));
});
