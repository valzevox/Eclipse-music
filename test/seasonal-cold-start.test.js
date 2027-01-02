const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const appJsPath = path.join(ROOT, 'src', 'renderer', 'app.js');
const holidayJsPath = path.join(ROOT, 'src', 'renderer', 'features', 'holiday.js');
const indexHtmlPath = path.join(ROOT, 'src', 'renderer', 'index.html');

test('index.html loads holiday.js before app.js', () => {
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const holidayIdx = html.indexOf('src="features/holiday.js"');
  const appIdx = html.indexOf('src="app.js"');
  assert.ok(holidayIdx !== -1, 'holiday.js script tag should exist');
  assert.ok(appIdx !== -1, 'app.js script tag should exist');
  assert.ok(holidayIdx < appIdx, 'holiday.js should load before app.js');
});

test('app.js reconciles seasonal app icon for tet, christmas, and none/null with IPC dedupe', () => {
  const appSrc = fs.readFileSync(appJsPath, 'utf8');
  assert.match(appSrc, /_lastSeasonalIpcSeason/);
  assert.match(appSrc, /if \(normalized === _lastSeasonalIpcSeason\) return;/);
  assert.match(appSrc, /setSeasonalAppIcon\(activeHoliday === 'tet' \|\| activeHoliday === 'christmas' \? activeHoliday : null\);/);
});

test('holiday.js never mutates eclipse_app_icon or #nav-home-app-icon directly', () => {
  const holidaySrc = fs.readFileSync(holidayJsPath, 'utf8');
  assert.equal(holidaySrc.includes('eclipse_app_icon'), false);
  assert.equal(holidaySrc.includes('nav-home-app-icon'), false);
});
