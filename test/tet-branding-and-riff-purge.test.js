const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (/\.(js|css|html|json)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

test('Phase 1: Eclipse Tet assets and seasonal icon hooks exist', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'assets', 'eclipse-tet.svg')), 'assets/eclipse-tet.svg must exist');
  assert.ok(fs.existsSync(path.join(ROOT, 'assets', 'icon-tet.png')), 'assets/icon-tet.png must exist');
  assert.ok(fs.existsSync(path.join(ROOT, 'assets', 'eclipse.svg')), 'assets/eclipse.svg must remain');
  assert.ok(fs.existsSync(path.join(ROOT, 'assets', 'icon.png')), 'assets/icon.png must remain');

  const css = read('src/renderer/styles.css');
  assert.match(css, /body\.tet-on\s+\.titlebar-eclipse-icon/);
  assert.match(css, /assets\/eclipse-tet\.svg/);

  const appJs = read('src/renderer/app.js');
  assert.match(appJs, /function setSeasonalAppIcon\(/);
  assert.match(appJs, /icon-tet\.png/);

  const mainJs = read('src/main/main.js');
  assert.match(mainJs, /ipcMain\.handle\('set-seasonal-app-icon'/);

  const preloadJs = read('src/main/preload.js');
  assert.match(preloadJs, /setSeasonalAppIcon:/);
});

test('Phase 2: Dead riff assets and obsolete brand identifiers are purged', () => {
  const srcFiles = walkFiles(path.join(ROOT, 'src'));
  const obsoletePatterns = [
    /assets\/riff\.svg/,
    /assets\/liked\.png/,
    /riff-share-spinner-toast/,
    /riff-ctx-menu/,
    /riff-ctx-item/,
    /riff-ctx-divider/,
    /riff-tg-tip/,
    /riff-spin/,
    /\bRIFF_APP_ICONS\b/,
    /\bbuildRiffShareUrl\b/,
    /\bdefineRiffMonacoTheme\b/,
    /\bRiffShapes\b/,
    /\briffServerPort\b/,
    /riff-ffmpeg-/,
  ];

  for (const file of srcFiles) {
    const content = fs.readFileSync(file, 'utf8');
    for (const pat of obsoletePatterns) {
      assert.doesNotMatch(content, pat, `${path.relative(ROOT, file)} must not match ${pat}`);
    }
  }

  const appJs = read('src/renderer/app.js');
  assert.match(appJs, /\bECLIPSE_APP_ICONS\b/);
  assert.match(appJs, /\bbuildEclipseShareUrl\b/);
  assert.match(appJs, /window\.EclipseShapes\b/);

  const css = read('src/renderer/styles.css');
  assert.match(css, /assets\/eclipse\.svg/);
  assert.match(css, /\.eclipse-ctx-menu/);
  assert.match(css, /@keyframes eclipse-spin/);
});

test('Phase 3: Unicode emojis in target UI controls are replaced with inline SVGs', () => {
  const html = read('src/renderer/index.html');
  assert.match(html, /id="btn-bulk-clear"[^>]*><svg /);
  assert.match(html, /id="download-preview-fallback"><svg /);
  assert.match(html, /id="btn-close-share-lyrics"[^>]*><svg /);

  const appJs = read('src/renderer/app.js');
  assert.doesNotMatch(appJs, /<span class="pill-del">✕<\/span>/);
  assert.match(appJs, /<span class="pill-del"><svg /);
});

test('Phase 2: initAppIconPicker syncs with active Tet theme without overwriting eclipse_app_icon', () => {
  const appJs = read('src/renderer/app.js');
  const holidayJs = read('src/renderer/features/holiday.js');
  assert.match(holidayJs, /function syncSeasonalIcon\(theme\)/);
  assert.match(holidayJs, /_lastSeasonalIcon/);
  assert.match(appJs, /initAppIconPicker[\s\S]*applyHomeAppIcon\(saved\);[\s\S]*EclipseHoliday[\s\S]*setSeasonalAppIcon\('tet'\)/);
});
