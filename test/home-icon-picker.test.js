const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rootDir = path.join(__dirname, '..');

test('ECLIPSE_APP_ICONS includes icon-christmas.png', () => {
  const appJs = fs.readFileSync(path.join(rootDir, 'src/renderer/app.js'), 'utf8');
  const match = appJs.match(/const\s+ECLIPSE_APP_ICONS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(match, 'ECLIPSE_APP_ICONS array should exist in src/renderer/app.js');
  assert.match(
    match[1],
    /\{\s*id:\s*['"]icon-christmas\.png['"]\s*,\s*label:\s*['"]Christmas \(Eclipse\)['"]\s*\}/,
    'ECLIPSE_APP_ICONS should include Christmas (Eclipse) icon-christmas.png'
  );
  assert.ok(
    fs.existsSync(path.join(rootDir, 'assets/icon-christmas.png')),
    'assets/icon-christmas.png should exist'
  );
  assert.equal(
    fs.existsSync(path.join(rootDir, 'assets/icon-christmas.ico')),
    false,
    'assets/icon-christmas.ico should be deleted'
  );
});

test('app:set-holiday-icon and setHolidayIcon are removed from main and preload', () => {
  const mainJs = fs.readFileSync(path.join(rootDir, 'src/main/main.js'), 'utf8');
  const preloadJs = fs.readFileSync(path.join(rootDir, 'src/main/preload.js'), 'utf8');
  assert.equal(mainJs.includes('app:set-holiday-icon'), false, 'main.js should not contain app:set-holiday-icon');
  assert.equal(preloadJs.includes('app:set-holiday-icon'), false, 'preload.js should not contain app:set-holiday-icon');
  assert.equal(preloadJs.includes('setHolidayIcon'), false, 'preload.js should not contain setHolidayIcon');
});
