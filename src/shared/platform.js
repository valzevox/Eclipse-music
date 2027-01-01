const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';

const DEFAULT_DATA_DIR = IS_WIN
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Eclipse')
  : process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support', 'Eclipse')
  : path.join(os.homedir(), '.cache', 'devsize');

const CONFIG_DIR = IS_WIN
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Eclipse')
  : process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support', 'Eclipse')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'devsize');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

function readConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function resolveDataDir() {
  const override = process.env.ECLIPSE_DATA_DIR;
  if (override && override.trim()) {
    try { return path.resolve(override.trim()); } catch (e) {}
  }
  const configured = readConfig().dataDir;
  if (configured && typeof configured === 'string' && configured.trim()) {
    try { return path.resolve(configured.trim()); } catch (e) {}
  }
  return DEFAULT_DATA_DIR;
}

function setDataDir(dir) {
  const cfg = readConfig();
  if (dir && String(dir).trim()) cfg.dataDir = path.resolve(String(dir).trim());
  else delete cfg.dataDir;
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf-8');
  return cfg.dataDir || DEFAULT_DATA_DIR;
}

function resolveDownloadDir() {
  const configured = readConfig().downloadDir;
  if (configured && typeof configured === 'string' && configured.trim()) {
    try { return path.resolve(configured.trim()); } catch (e) {}
  }
  return null;
}

function setDownloadDir(dir) {
  const cfg = readConfig();
  if (dir && String(dir).trim()) cfg.downloadDir = path.resolve(String(dir).trim());
  else delete cfg.downloadDir;
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf-8');
  return cfg.downloadDir || null;
}

const DATA_DIR = resolveDataDir();

const CACHE_DIR = path.join(DATA_DIR, 'tracks');
const CUSTOM_LYRICS_DIR = path.join(DATA_DIR, 'custom-lyrics');
const LYRICS_DIR = path.join(DATA_DIR, 'lyrics');
const THUMBNAILS_DIR = path.join(DATA_DIR, 'thumbnails');
const METADATA_PATH = path.join(DATA_DIR, 'metadata.json');
const LIBRARY_DIR = path.join(DATA_DIR, 'library');
const LIBRARY_PATH = path.join(DATA_DIR, 'library.json');
const BIN_DIR = path.join(DATA_DIR, 'bin');
const TUTORIAL_MARKER = IS_WIN ? 'C:\\Eclipse\\.eclipsetutorial' : path.join(os.homedir(), '.eclipsetutorial');
const TUTORIAL_MARKER_FALLBACK = path.join(DATA_DIR, '.eclipsetutorial');
const STARTUP_PATH = path.join(DATA_DIR, 'startup.json');
function readStartupConfig() { try { return JSON.parse(fs.readFileSync(STARTUP_PATH, 'utf8')) || {}; } catch (e) { return {}; } }
function writeStartupConfig(patch) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STARTUP_PATH, JSON.stringify({ ...readStartupConfig(), ...patch }));
    return true;
  } catch (e) { return false; }
}
function safeExists(filePath, existsFn = fs.existsSync) {
  try {
    return Boolean(filePath && existsFn(filePath));
  } catch (_) {
    return false;
  }
}

function isNonEmptyJsonFile(filePath, existsFn = fs.existsSync, readFileFn = fs.readFileSync) {
  if (!safeExists(filePath, existsFn)) return false;
  try {
    const raw = readFileFn(filePath, 'utf8');
    if (typeof raw !== 'string' || !raw.trim()) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    return Object.keys(parsed).length > 0;
  } catch (_) {
    return false;
  }
}

function isNonEmptySqliteFile(filePath, existsFn = fs.existsSync, statFn = fs.statSync, openFn = fs.openSync, readFn = fs.readSync, closeFn = fs.closeSync) {
  if (!safeExists(filePath, existsFn)) return false;
  let fd = null;
  try {
    const st = statFn(filePath);
    if (!st || (typeof st.isFile === 'function' && !st.isFile()) || st.size < 16) return false;
    fd = openFn(filePath, 'r');
    const header = Buffer.alloc(16);
    const bytesRead = readFn(fd, header, 0, 16, 0);
    if (bytesRead < 16) return false;
    return header.toString('utf8') === 'SQLite format 3\0';
  } catch (_) {
    return false;
  } finally {
    if (fd !== null) {
      try { closeFn(fd); } catch (_) {}
    }
  }
}

function tutorialDone(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const pathImpl = opts.pathImpl || path;
  const existsFn = typeof opts.existsSync === 'function' ? opts.existsSync : fs.existsSync;
  const readFileFn = typeof opts.readFileSync === 'function' ? opts.readFileSync : fs.readFileSync;
  const statFn = typeof opts.statSync === 'function' ? opts.statSync : fs.statSync;
  const openFn = typeof opts.openSync === 'function' ? opts.openSync : fs.openSync;
  const readFn = typeof opts.readSync === 'function' ? opts.readSync : fs.readSync;
  const closeFn = typeof opts.closeSync === 'function' ? opts.closeSync : fs.closeSync;

  const dataDir = typeof opts.dataDir === 'string' && opts.dataDir.trim()
    ? pathImpl.resolve(pathImpl.normalize(opts.dataDir.trim()))
    : DATA_DIR;

  const rawUserDataPath = typeof opts.userDataPath === 'string'
    ? opts.userDataPath.trim()
    : '';
  const userDataPath = rawUserDataPath ? pathImpl.resolve(pathImpl.normalize(rawUserDataPath)) : '';

  const legacyMarker = IS_WIN ? 'C:\\Eclipse\\.rifftutorial' : pathImpl.join(os.homedir(), '.rifftutorial');
  const legacyFallback = pathImpl.join(dataDir, '.rifftutorial');
  const tutorialFallback = pathImpl.join(dataDir, '.eclipsetutorial');

  const markerCandidates = [
    TUTORIAL_MARKER,
    tutorialFallback,
    legacyMarker,
    legacyFallback,
  ];
  if (userDataPath) {
    markerCandidates.push(
      pathImpl.join(userDataPath, '.eclipsetutorial'),
      pathImpl.join(userDataPath, '.rifftutorial')
    );
  }
  if (markerCandidates.some((candidate) => safeExists(candidate, existsFn))) {
    return true;
  }

  const jsonCandidates = [
    pathImpl.join(dataDir, 'storage.json'),
    pathImpl.join(dataDir, 'profile-autosave.json'),
  ];
  if (typeof opts.fallbackStorageFile === 'string' && opts.fallbackStorageFile.trim()) {
    jsonCandidates.push(pathImpl.resolve(pathImpl.normalize(opts.fallbackStorageFile.trim())));
  }
  if (typeof opts.autosaveProfileFile === 'string' && opts.autosaveProfileFile.trim()) {
    jsonCandidates.push(pathImpl.resolve(pathImpl.normalize(opts.autosaveProfileFile.trim())));
  }
  if (userDataPath) {
    jsonCandidates.push(
      pathImpl.join(userDataPath, 'storage.json'),
      pathImpl.join(userDataPath, 'profile-autosave.json')
    );
  }
  if (jsonCandidates.some((candidate) => isNonEmptyJsonFile(candidate, existsFn, readFileFn))) {
    return true;
  }

  const dbCandidates = [
    pathImpl.join(dataDir, 'eclipse-library.db'),
  ];
  if (userDataPath) {
    dbCandidates.push(pathImpl.join(userDataPath, 'eclipse-library.db'));
  }
  if (dbCandidates.some((candidate) => isNonEmptySqliteFile(candidate, existsFn, statFn, openFn, readFn, closeFn))) {
    return true;
  }

  return false;
}
function markTutorialDone() {
  for (const file of [TUTORIAL_MARKER, TUTORIAL_MARKER_FALLBACK]) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '1'); return true; } catch (e) {}
  }
  return false;
}

async function copyDirContents(fromDir, toDir, skipNames = new Set(['config.json'])) {
  await fs.promises.mkdir(toDir, { recursive: true });
  const entries = await fs.promises.readdir(fromDir, { withFileTypes: true });
  for (const entry of entries) {
    if (skipNames.has(entry.name)) continue;
    const src = path.join(fromDir, entry.name);
    const dest = path.join(toDir, entry.name);
    if (entry.isDirectory()) await copyDirContents(src, dest, skipNames);
    else if (entry.isFile()) await fs.promises.copyFile(src, dest);
  }
}

async function removeDirContents(dir, skipNames = new Set(['config.json'])) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (skipNames.has(entry.name)) continue;
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await removeDirContents(target, skipNames);
      try { await fs.promises.rmdir(target); } catch (e) {}
    } else if (entry.isFile()) {
      try { await fs.promises.unlink(target); } catch (e) {}
    }
  }
}

function isExecutableFile(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    const stat = fs.statSync(p);
    if (!stat.isFile()) return false;
    // On Windows, pip-generated python launcher stubs are ~100KB and hardcode python.exe path,
    // breaking completely on systems without that python installation.
    // Real standalone yt-dlp.exe is >= 5MB.
    if (IS_WIN && path.basename(p).toLowerCase().startsWith('yt-dlp') && stat.size < 5 * 1024 * 1024) {
      return false;
    }
    return true;
  } catch (e) {
    return false;
  }
}

function findInPath(name, env = process.env, platform = process.platform) {
  const win = platform === 'win32';
  const dirs = (env.PATH || env.Path || '').split(win ? ';' : ':').filter(Boolean);
  const extra = platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [];
  const exts = win ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs.concat(extra)) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

const binaryCache = {};

function resolveBinary(name) {
  if (name in binaryCache) {
    const cached = binaryCache[name];
    // Re-validate cached paths: a managed binary can be removed or replaced
    // (e.g. by a failed self-update), which would otherwise keep spawning a
    // path that no longer exists until the app restarts.
    if (cached === null || isExecutableFile(cached)) return cached;
    delete binaryCache[name];
  }
  const exe = IS_WIN ? `${name}.exe` : name;
  const suffix = name.replace(/[^a-z0-9]/gi, '').toUpperCase();
  const envKey = `ECLIPSE_${suffix}`;
  const candidates = [
    process.env[envKey],
    path.join(BIN_DIR, exe),
    process.resourcesPath && path.join(process.resourcesPath, 'bin', exe),
    path.join(__dirname, '../../bin', exe)
  ].filter(Boolean);
  let found = candidates.find(isExecutableFile) || findInPath(name);
  if (!found && !IS_WIN) {
    const local = path.join(os.homedir(), '.local', 'bin', exe);
    if (isExecutableFile(local)) found = local;
  }
  binaryCache[name] = found || null;
  return binaryCache[name];
}

function ytDlpCommand(args) {
  const bin = resolveBinary('yt-dlp');
  if (!bin) {
    throw new Error('yt-dlp not found. Put yt-dlp and ffmpeg into the bin folder next to the app, or add them to PATH.');
  }
  const ffmpeg = resolveBinary('ffmpeg');
  const extra = ffmpeg && !findInPath('ffmpeg') ? ['--ffmpeg-location', path.dirname(ffmpeg)] : [];
  return { bin, args: extra.concat(args) };
}

function clearBinaryCache() {
  Object.keys(binaryCache).forEach((k) => delete binaryCache[k]);
}

// Returns true only for a real YouTube login inside a Netscape cookie jar.
// Browser exports that merely contain Google analytics/consent cookies (e.g.
// Vivaldi's __Secure-3PAPISID/__Secure-3PSID) must not count, otherwise
// yt-dlp fails with "The page needs to be reloaded.".
function cookieJarHasYtLogin(text) {
  try {
    let hasLoginInfo = false;
    let hasSapisid = false;
    let hasSid = false;
    for (const line of String(text || '').split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const parts = line.split('\t');
      if (parts.length < 7) continue;
      const domain = String(parts[0] || '').toLowerCase().replace(/^\./, '');
      if (domain !== 'youtube.com' && !domain.endsWith('.youtube.com')) continue;
      const name = parts[5];
      if (name === 'LOGIN_INFO') hasLoginInfo = true;
      else if (name === 'SAPISID') hasSapisid = true;
      else if (name === 'SID') hasSid = true;
    }
    return hasLoginInfo || (hasSapisid && hasSid);
  } catch (_) {
    return false;
  }
}

module.exports = {
  clearBinaryCache,
  IS_WIN, DATA_DIR, DEFAULT_DATA_DIR, CONFIG_PATH, BIN_DIR, CACHE_DIR, CUSTOM_LYRICS_DIR, LYRICS_DIR, THUMBNAILS_DIR, METADATA_PATH,
  LIBRARY_DIR, LIBRARY_PATH, STARTUP_PATH,
  findInPath, resolveBinary, ytDlpCommand, cookieJarHasYtLogin,
  tutorialDone, markTutorialDone,
  readStartupConfig, writeStartupConfig,
  readConfig, resolveDataDir, setDataDir, resolveDownloadDir, setDownloadDir, copyDirContents, removeDirContents
};
