const { app, BrowserWindow, clipboard, dialog, ipcMain, protocol, screen, shell, Tray, Menu, nativeImage, globalShortcut, powerMonitor, session, safeStorage, utilityProcess } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const url = require('url');
const { pathToFileURL } = url;
const { spawn, execFile, execSync, execFileSync } = require('child_process');
const crypto = require('crypto');
const zlib = require('zlib');
const { executeGoogleLogout, refreshAccessToken, revokeToken } = require('./google-oauth');
const { fetchChannelIdentity, fetchYouTubeLibrary, YTM_OAUTH_CAPABILITIES, YTM_OAUTH_LIMITATIONS } = require('./youtube-data');
const { LibraryDatabase } = require('./db/library-database');
const { DEFAULT_ID, validId, assertValidId, getProfileVaultPaths, removeProfileVaultDirs, resolveActiveProfileIdFromStorage } = require('./profile-paths');
const { createLastFmVault } = require('./lastfm-vault');
const { ACTIVE_KEY: PROFILE_ACTIVE_KEY, BACKUP_MAX_BYTES, list: listProfiles, validateProfileBackup } = require('../shared/profiles-core');
const syncCore = require('../shared/sync-core');
const { SyncVaultService } = require('./sync-vault');

function isSafeExternalHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch (_) {
    return false;
  }
}

function extractEclipseLinkCode(argsOrUrl) {
  const candidates = Array.isArray(argsOrUrl) ? argsOrUrl : [argsOrUrl];
  for (const item of candidates) {
    if (typeof item !== 'string' || !item.toLowerCase().startsWith('eclipse://')) continue;
    try {
      const parsed = new URL(item);
      if (parsed.protocol !== 'eclipse:') continue;
      if (parsed.hostname.toLowerCase() !== 'link') continue;
      const rawCode = parsed.searchParams.get('code') || '';
      const normalized = syncCore.normalizeLinkCode(rawCode);
      if (syncCore.isValidLinkCode(normalized)) return normalized;
    } catch (_) {}
  }
  return null;
}
// Legacy .rfacc uses a fixed key solely for backward-compatible file parsing; it provides no secrecy for credentials.
const RFACC_KEY = crypto.createHash('sha256').update('riff-account-key-v1').digest();

function encryptAccount(dataObj) {
  const jsonStr = typeof dataObj === 'string' ? dataObj : JSON.stringify(dataObj);
  const compressed = zlib.deflateRawSync(Buffer.from(jsonStr, 'utf8'));
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', RFACC_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  const header = Buffer.from('RFAC');
  return Buffer.concat([header, iv, tag, encrypted]);
}

function decryptAccount(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) throw new Error('Invalid account file');
  if (buffer.subarray(0, 4).toString('utf8') !== 'RFAC') throw new Error('Invalid file header');
  const iv = buffer.subarray(4, 16);
  const tag = buffer.subarray(16, 32);
  const encrypted = buffer.subarray(32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', RFACC_KEY, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  const decompressed = zlib.inflateRawSync(decrypted);
  return JSON.parse(decompressed.toString('utf8'));
}
const { LIBRARY_DIR, DATA_DIR, resolveBinary, tutorialDone, markTutorialDone, readStartupConfig, writeStartupConfig } = require('../shared/platform');
const { getTempCookieManager } = require('../shared/temp-cookie-manager');
const { ExternalSessionService, sanitizeExternalSessionStatus } = require('./browser-login/external-session-service');
const { SoundCloudSessionService } = require('./external-session/soundcloud-session-service');
const { ProviderAuthService } = require('./browser-login/provider-auth-service');
const { SessionLoginWindow } = require('./browser-login/session-login-window');
const { YtmOAuthDesktop, readGoogleOAuthVault, writeGoogleOAuthVault, removeGoogleOAuthVault } = require('./browser-login/ytm-oauth-desktop');
const {
  YtmTvDeviceAuth,
  YtmTvSessionManager,
  YTM_TV_OAUTH_CAPABILITIES,
  YTM_TV_OAUTH_LIMITATIONS,
  fetchTvAccount,
  fetchTvLibrary,
  classifyTvLibraryError,
  revokeToken: revokeTvToken,
  readTvOAuthVault,
  writeTvOAuthVault,
  removeTvOAuthVault
} = require('./browser-login/ytm-tv-device-auth');
const { BrowserCookieRecord, buildCookieHeader, extractSapisidCredential } = require('./browser-login/browser-cookie-record');
const mainTempCookieMgr = getTempCookieManager(DATA_DIR);
try {
  mainTempCookieMgr.sweepStaleCookieJars();
  const legacyJar = path.join(DATA_DIR, 'yt-cookies.txt');
  if (fs.existsSync(legacyJar)) fs.unlinkSync(legacyJar);
} catch (_) {}
const { getLauncherInfo, installLauncher } = require('./launcher');
const { getSystemAudioOutputInfo } = require('../shared/audio-output');
const { log, tail, LOG_DIR } = require('../shared/logger');
const logger = { log, tail, LOG_DIR, error: (msg, err) => log('ERROR', `${msg}: ${err && err.message ? err.message : err}`) };

process.on('uncaughtException', (err) => {
  try { logger.error('Uncaught exception in main', err); } catch (_) {}
});
process.on('unhandledRejection', (reason) => {
  try {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    logger.error('Unhandled rejection in main', err);
  } catch (_) {}
});

function safeSend(win, channel, ...args) {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, ...args);
    }
  } catch (_) {}
}

const enabledFeatures = ['MemoryPurgeInBackground'];
if (process.platform === 'linux') {
  enabledFeatures.push('WaylandWindowDecorations', 'UseOzonePlatform', 'WaylandFractionalScaleV1', 'MediaSessionService', 'HardwareMediaKeyHandling');
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('disable-features', 'Vulkan,AudioServiceOutOfProcess');

  if (process.env.RIFF_SKIP_GPU_BUFFER_FLAGS !== '1') {
    app.commandLine.appendSwitch('disable-gpu-memory-buffer-video-frames');
    app.commandLine.appendSwitch('disable-gpu-memory-buffer-compositor-resources');
  }
}

if (process.platform === 'win32') {
  enabledFeatures.push('HardwareMediaKeyHandling', 'MediaSessionService');
}

if (enabledFeatures.length > 0) {
  app.commandLine.appendSwitch('enable-features', enabledFeatures.join(','));
}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('renderer-process-limit', '1');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-domain-reliability');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('disable-speech-api');
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=512 --expose-gc');
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('disk-cache-size', '52428800');
app.commandLine.appendSwitch('media-cache-size', '52428800');

function performAppMemoryTrim() {
  try {
    if (global.gc) global.gc();
  } catch (_) {}
}

setInterval(performAppMemoryTrim, 180000);
app.on('ready', () => {
  const cleanUA = (app.userAgentFallback || '').replace(/\s*Electron\/[^\s]+/gi, '').replace(/\s*(?:riff|eclipse)\/[^\s]+/gi, '');
  if (cleanUA) app.userAgentFallback = cleanUA;
});

const extraFlags = (process.env.RIFF_FLAGS || '').split(';').map((s) => s.trim()).filter(Boolean);
for (const flag of extraFlags) {
  const eq = flag.indexOf('=');
  if (eq > 0) app.commandLine.appendSwitch(flag.slice(0, eq), flag.slice(eq + 1));
  else app.commandLine.appendSwitch(flag);
}

if (protocol && typeof protocol.registerSchemesAsPrivileged === 'function') {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'eclipse-stem',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true
      }
    }
  ]);
}

if (process.env.RIFF_DEBUG === '1') {
  app.whenReady().then(async () => {
    console.log('[gpu] features', JSON.stringify(app.getGPUFeatureStatus()));
    try {
      console.log('[gpu] info', JSON.stringify(await app.getGPUInfo('basic')));
    } catch (e) {}
    setInterval(() => {
      const rows = app.getAppMetrics().map((m) => `${m.type}:${Math.round(m.cpu.percentCPUUsage)}%`);
      console.log('[cpu]', rows.join('  '));
    }, 5000).unref();
  });
}

if (process.argv.includes('lyrics') || process.argv.includes('--lyrics')) {
  const cliPath = path.join(__dirname, 'cli.js');
  const child = spawn(process.execPath, [cliPath, 'lyrics'], { stdio: 'inherit', env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }) });
  child.on('exit', (code) => process.exit(code || 0));
} else {
  runGUI();
}

function runGUI() {
  // Set AppUserModelId as early as possible so Windows Taskbar pins and icons associate correctly
  if (process.platform === 'win32') {
    app.setAppUserModelId('io.github.eclipse.app');
  }
  const { startServer, PORT, getServerToken, setActiveProfile: setServerActiveProfile } = require('../server/server');
  const discordRPC = require('./discord');
  const { createDeepLinkRouter, registerProtocol } = require('./deep-link');

  let mainWindow = null;
  let pendingSyncLinkCode = extractEclipseLinkCode(process.argv);
  let syncVaultService = null;
  const deepLinkRouter = createDeepLinkRouter({
    onDispatch: (entry) => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed() && !mainWindow.webContents.isLoading()) {
        safeSend(mainWindow, 'deep-link:playlist', entry);
        return true;
      }
      return false;
    }
  });
  const allowMulti = !!readStartupConfig().multiInstance;
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock && !allowMulti) { app.quit(); return; }
  if (!gotLock && allowMulti) app.setPath('userData', `${app.getPath('userData')}-instance-${process.pid}`);
  app.on('open-url', (event, rawUrl) => {
    event.preventDefault();
    const linkCode = extractEclipseLinkCode([rawUrl]);
    if (linkCode) {
      pendingSyncLinkCode = linkCode;
      if (mainWindow && !mainWindow.isDestroyed()) {
        safeSend(mainWindow, 'sync:deep-link-code', linkCode);
      }
    }
    deepLinkRouter.handleUrl(rawUrl);
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  app.on('second-instance', (_event, argv) => {
    if (allowMulti) return;
    const linkCode = extractEclipseLinkCode(argv);
    if (linkCode) {
      pendingSyncLinkCode = linkCode;
      if (mainWindow && !mainWindow.isDestroyed()) {
        safeSend(mainWindow, 'sync:deep-link-code', linkCode);
      }
    }
    deepLinkRouter.handleArgv(argv);
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  deepLinkRouter.handleArgv(process.argv);
  let serverPort = PORT;
  let tray = null;
  let isQuitting = false;
  let trayOnClose = process.platform !== 'linux';
  let isMiniWindow = false;
  let preMiniBounds = null;

  const windowStatePath = path.join(app.getPath('userData'), 'window-state.json');

  const PRIMARY_STORAGE_FILE = path.join(__dirname, '../storage.json');
  const FALLBACK_STORAGE_FILE = path.join(app.getPath('userData'), 'storage.json');
  const hasExplicitDataDir = Boolean(
    (process.env.ECLIPSE_DATA_DIR && String(process.env.ECLIPSE_DATA_DIR).trim()) ||
    (app.commandLine && typeof app.commandLine.hasSwitch === 'function' && app.commandLine.hasSwitch('user-data-dir')) ||
    process.argv.some((arg) => typeof arg === 'string' && (arg === '--user-data-dir' || arg.startsWith('--user-data-dir=')))
  );
  const AUTOSAVE_PROFILE_FILE = hasExplicitDataDir
    ? path.join(app.getPath('userData'), 'profile-autosave.json')
    : path.join(
        process.platform === 'win32'
          ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Eclipse')
          : process.platform === 'darwin'
          ? path.join(os.homedir(), 'Library', 'Application Support', 'Eclipse')
          : path.join(os.homedir(), '.config', 'eclipse'),
        'profile-autosave.json'
      );

  function getActiveStorageFile() {
    return FALLBACK_STORAGE_FILE;
  }

  function readStorageDiskSync() {
    const candidates = hasExplicitDataDir
      ? [FALLBACK_STORAGE_FILE, AUTOSAVE_PROFILE_FILE]
      : [
          FALLBACK_STORAGE_FILE,
          AUTOSAVE_PROFILE_FILE,
          path.join(app.getPath('appData'), 'riff', 'storage.json'),
          path.join(process.env.LOCALAPPDATA || '', 'Eclipse', 'storage.json'),
          path.join(process.env.LOCALAPPDATA || '', 'Riff', 'profile-autosave.json'),
          path.join(process.env.LOCALAPPDATA || '', 'Riff', 'storage.json'),
          PRIMARY_STORAGE_FILE
        ];

    for (const file of candidates) {
      try {
        if (file && fs.existsSync(file)) {
          const raw = fs.readFileSync(file, 'utf8').trim();
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
              writeStorageDiskSync(parsed);
              return parsed;
            }
          }
        }
      } catch (e) {
        console.warn('[eclipse] storage read warning for', file, e.message);
      }
    }
    return null;
  }

  function writeStorageDiskSync(data) {
    if (!data || typeof data !== 'object') return false;
    const targets = [FALLBACK_STORAGE_FILE, AUTOSAVE_PROFILE_FILE];
    let wroteAny = false;
    for (const file of targets) {
      try {
        const dir = path.dirname(file);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmpFile = file + '.tmp';
        fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmpFile, file);
        wroteAny = true;
      } catch (_) {
        try {
          fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
          wroteAny = true;
        } catch (_) {}
      }
    }
    return wroteAny;
  }

  let storageFlushTimer = null;
  let latestStorageSnapshot = readStorageDiskSync();
  let activeProfileId = resolveActiveProfileIdFromStorage(latestStorageSnapshot);
  let profileSwitchGeneration = 0;
  const lastfmVault = createLastFmVault({
    userDataDir: app.getPath('userData'),
    dataDir: DATA_DIR,
    safeStorage,
    getProfileId: () => activeProfileId
  });

  function resolveAuthorizedProfileId(candidate) {
    if (candidate === undefined || candidate === null || candidate === '') {
      return activeProfileId;
    }
    return assertValidId(String(candidate));
  }

  function stampAuthoritativeProfile(data) {
    if (!data || typeof data !== 'object') return data;
    if (data[PROFILE_ACTIVE_KEY] === activeProfileId) return data;
    return Object.assign({}, data, { [PROFILE_ACTIVE_KEY]: activeProfileId });
  }

  ipcMain.on('profiles-get-active-sync', (event) => {
    event.returnValue = activeProfileId;
  });

  ipcMain.handle('profiles:get-active', () => ({
    success: true,
    profileId: activeProfileId,
    generation: profileSwitchGeneration
  }));

  ipcMain.on('storage-get-all-sync', (event) => {
    if (!latestStorageSnapshot) {
      latestStorageSnapshot = readStorageDiskSync();
      activeProfileId = resolveActiveProfileIdFromStorage(latestStorageSnapshot);
    }
    event.returnValue = stampAuthoritativeProfile(latestStorageSnapshot);
  });

  let storageDirty = false;

  ipcMain.on('storage-save-batch', (event, data) => {
    if (!data || typeof data !== 'object') return;
    latestStorageSnapshot = stampAuthoritativeProfile(data);
    storageDirty = true;
    if (storageFlushTimer) clearTimeout(storageFlushTimer);
    storageFlushTimer = setTimeout(() => {
      storageFlushTimer = null;
      storageDirty = false;
      writeStorageDiskSync(latestStorageSnapshot);
    }, 250);
  });

  ipcMain.on('storage-save-sync', (event, data) => {
    if (storageFlushTimer) { clearTimeout(storageFlushTimer); storageFlushTimer = null; }
    let ok = true;
    if (data && typeof data === 'object') {
      latestStorageSnapshot = stampAuthoritativeProfile(data);
      storageDirty = false;
      ok = writeStorageDiskSync(latestStorageSnapshot);
    } else if (storageDirty && latestStorageSnapshot) {
      storageDirty = false;
      ok = writeStorageDiskSync(latestStorageSnapshot);
    }
    event.returnValue = ok;
  });

  const { createShutdownCoordinator } = require('./teardown');
  const shutdownCoordinator = createShutdownCoordinator({
    app,
    ipcMain,
    getWindows: () => [floatingLyricsWindow, mainWindow],
    getAudioOwnerWindow: () => mainWindow,
    shouldDeferBeforeQuit: () => {
      try {
        return Boolean(require('./updater').hasPendingQuitInstall?.());
      } catch (_) {
        return false;
      }
    },
    stopBackgroundWork: async () => {
      isQuitting = true;
      if (storageFlushTimer) {
        clearTimeout(storageFlushTimer);
        storageFlushTimer = null;
      }
      if (storageDirty && latestStorageSnapshot) {
        storageDirty = false;
        writeStorageDiskSync(latestStorageSnapshot);
      }
      if (libraryDb) {
        try { libraryDb.close(); } catch (_) {}
        libraryDb = null;
      }
      try { if (syncVaultService && typeof syncVaultService.dispose === 'function') syncVaultService.dispose(); } catch (_) {}
      try { discordRPC.destroyRPC(); } catch (_) {}
      if (typeof cleanupStemSubsystem === 'function') {
        await cleanupStemSubsystem(2000);
      }
    },
    timeoutMs: 300
  });

  app.on('before-quit', (event) => {
    shutdownCoordinator.handleBeforeQuit(event);
  });

  // --- SQLite Library Database (node:sqlite) ---
  let libraryDb = null;
  function getLibraryDb() {
    if (!libraryDb) {
      const dbPath = path.join(app.getPath('userData'), 'eclipse-library.db');
      libraryDb = new LibraryDatabase(dbPath);
    }
    return libraryDb;
  }

<<<<<<< HEAD
  ipcMain.handle('set-seasonal-app-icon', async (_event, season) => {
    try {
      const iconFile = season === 'tet' ? 'icon-tet.png' : (process.platform === 'win32' ? 'icon.ico' : 'icon.png');
      const candidate = path.join(__dirname, '..', '..', 'assets', iconFile);
      const fallback = path.join(__dirname, '..', '..', 'assets', 'icon.png');
      const targetPath = fs.existsSync(candidate) ? candidate : fallback;
      const img = nativeImage.createFromPath(targetPath);
      if (!img.isEmpty()) {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setIcon(img);
        if (tray && !tray.isDestroyed()) tray.setImage(img);
      }
      return { ok: true, iconPath: targetPath };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });
  ipcMain.handle('library-db:load-all', async (event, accountId = 'default') => {
=======
  ipcMain.handle('library-db:load-all', async (event, accountId = 'default', profileId) => {
>>>>>>> origin/main
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      return { success: true, data: getLibraryDb().loadAllLibrary(accountId, pid) };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:save-albums', async (event, { albums, accountId = 'default', profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().replaceSavedAlbums(accountId, albums, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:replace-albums', async (event, { albums, accountId = 'default', profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().replaceSavedAlbums(accountId, albums, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:replace-all-albums', async (event, { albums, profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().replaceAllSavedAlbums(albums, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:delete-album', async (event, { id, accountId = 'default', entityType = 'Album', profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().deleteAlbum(id, accountId, entityType, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:save-playlists', async (event, { playlists, accountId = 'default', profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().replacePlaylists(accountId, playlists, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:replace-playlists', async (event, { playlists, accountId = 'default', profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().replacePlaylists(accountId, playlists, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:replace-all-playlists', async (event, { playlists, profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().replaceAllPlaylists(playlists, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:delete-playlist', async (event, { id, profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().deletePlaylist(id, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:save-favorites', async (event, { tracks, accountId = 'default', profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().setFavorites(tracks, accountId, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:add-favorite', async (event, { track, accountId = 'default', profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().addFavorite(track, accountId, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:remove-favorite', async (event, { trackId, accountId = 'default', profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().removeFavorite(trackId, accountId, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:record-history', async (event, { track, source = null, profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      getLibraryDb().recordHistory(track, source, pid);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:get-history', async (event, { limit = 100, profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      return { success: true, data: getLibraryDb().getHistory(limit, pid) };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('library-db:migrate-legacy', async (event, { payload, accountId = 'default', profileId } = {}) => {
    try {
      const pid = resolveAuthorizedProfileId(profileId);
      const res = getLibraryDb().migrateFromLegacy(payload, accountId, pid);
      return res;
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  function readWindowState() {
    try {
      const raw = fs.readFileSync(windowStatePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      return parsed;
    } catch (error) {
      return null;
    }
  }

  function clampBoundsToDisplay(bounds) {
    const primaryDisplay = screen.getPrimaryDisplay();
    const primaryWorkArea = primaryDisplay.workArea;
    const scaleFactor = primaryDisplay.scaleFactor;

    const sourceBounds = bounds && Number.isFinite(bounds.width) && Number.isFinite(bounds.height)
    ? { ...bounds }
    : {};

    const minW = 800;
    const minH = 540;

    const width = Math.max(minW, Math.min(sourceBounds.width || 0, primaryWorkArea.width));
    const height = Math.max(minH, Math.min(sourceBounds.height || 0, primaryWorkArea.height));

    const display = screen.getDisplayMatching({
      x: sourceBounds.x ?? primaryWorkArea.x,
      y: sourceBounds.y ?? primaryWorkArea.y,
      width,
      height
    }) || primaryDisplay;

    const workArea = display.workArea;
    const x = Math.min(
      Math.max(sourceBounds.x ?? workArea.x + Math.round((workArea.width - width) / 2), workArea.x),
                       workArea.x + Math.max(0, workArea.width - width)
    );
    const y = Math.min(
      Math.max(sourceBounds.y ?? workArea.y + Math.round((workArea.height - height) / 2), workArea.y),
                       workArea.y + Math.max(0, workArea.height - height)
    );

    return { x, y, width, height };
  }

  function getResponsiveWindowBounds() {
    const { workArea } = screen.getPrimaryDisplay();
    const persisted = readWindowState();
    const responsiveBounds = {
      width: Math.round(workArea.width * 0.82),
      height: Math.round(workArea.height * 0.86),
      x: workArea.x + Math.round(workArea.width * 0.09),
      y: workArea.y + Math.round(workArea.height * 0.07)
    };
    const merged = {
      ...responsiveBounds,
      ...(persisted && persisted.bounds ? persisted.bounds : {})
    };
    return clampBoundsToDisplay(merged);
  }

  function persistWindowState() {
    if (isMiniWindow) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const isMaximized = mainWindow.isMaximized();
    const isFullScreen = mainWindow.isFullScreen();
    const bounds = isMaximized || isFullScreen ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    try {
      fs.mkdirSync(path.dirname(windowStatePath), { recursive: true });
      fs.writeFileSync(windowStatePath, JSON.stringify({
        bounds,
        isMaximized,
        isFullScreen
      }, null, 2));
    } catch (error) {
      console.warn('Failed to persist window state:', error);
    }
  }

  async function createWindow() {
    serverPort = await startServer(PORT, { userDataDir: app.getPath('userData'), profileId: activeProfileId, lastfmVault });
    const firstRun = !tutorialDone();
    const initialBounds = getResponsiveWindowBounds();
    const savedState = readWindowState();

    const primaryDisplay = screen.getPrimaryDisplay();
    const scaleFactor = primaryDisplay.scaleFactor;

    app.setAppUserModelId('io.github.eclipse.app');
    mainWindow = new BrowserWindow({
      x: initialBounds.x,
      y: initialBounds.y,
      width: initialBounds.width,
      height: initialBounds.height,
      minWidth: 800,
      minHeight: 540,
                                   backgroundColor: firstRun ? '#8d5ef2' : '#000000',
                                   title: 'Eclipse',
                                   icon: path.join(__dirname, '../../assets', (process.platform === 'win32' ? 'icon.ico' : 'icon.png')),
                                   frame: false,
                                   titleBarStyle: 'hidden',
                                   show: false,
                                   useContentSize: true,
                                   webPreferences: {
                                     preload: path.join(__dirname, 'preload.js'),
                                   additionalArguments: [`--eclipse-token=${getServerToken()}`],
                                   nodeIntegration: false,
                                   contextIsolation: true,
                                   webSecurity: false,
                                   webviewTag: true,
                                   backgroundThrottling: true,
                                   spellcheck: false
                                   }
    });

    if (savedState?.isMaximized) {
      mainWindow.maximize();
    }

    let hasShown = false;
    const forceShow = () => {
      if (hasShown || !mainWindow || mainWindow.isDestroyed()) return;
      hasShown = true;
      mainWindow.show();
      mainWindow.focus();
      try { updateThumbarButtons(false); } catch (_) {}
    };

    mainWindow.once('ready-to-show', forceShow);
    setTimeout(forceShow, 2000);

    mainWindow.loadFile(path.join(__dirname, '../renderer', firstRun ? 'welcome.html' : 'index.html'));
    if (firstRun) {
      ipcMain.removeAllListeners('welcome-finish');
      ipcMain.once('welcome-finish', (e, detail) => {
        markTutorialDone();
        if (detail && detail.launcher) installLauncher();
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const result = detail && !detail.skipped ? detail : null;
        mainWindow.setBackgroundColor('#000000');
        mainWindow.webContents.once('did-finish-load', () => { if (result) safeSend(mainWindow, 'welcome-result', result); });
        mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
        require('./updater').initUpdater(() => mainWindow, {
          beforeExit: () => { isQuitting = true; },
          getWindows: () => [floatingLyricsWindow, mainWindow],
          shutdown: (opts) => shutdownCoordinator.shutdown(opts)
        });
      });
    }

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalHttpsUrl(url)) {
        shell.openExternal(url);
      }
      return { action: 'deny' };
    });

    mainWindow.once('closed', () => {
      deepLinkRouter.resetRendererReady();
    });

    mainWindow.webContents.on('did-start-loading', () => {
      deepLinkRouter.resetRendererReady();
    });

    mainWindow.webContents.on('did-finish-load', () => {
      try {
        const curUrl = mainWindow.webContents.getURL() || '';
        if (curUrl.includes('index.html')) {
          if (mainWindow.webContents.navigationHistory?.clear) {
            mainWindow.webContents.navigationHistory.clear();
          } else if (mainWindow.webContents.clearHistory) {
            mainWindow.webContents.clearHistory();
          }
        }
      } catch (_) {}
    });

    mainWindow.on('minimize', () => {
      safeSend(mainWindow, 'window-visibility', false);
      if (global.gc) global.gc();
    });

    mainWindow.on('blur', () => {
      if (global.gc) global.gc();
    });

    mainWindow.on('restore', () => {
      safeSend(mainWindow, 'window-visibility', true);
    });

    mainWindow.on('hide', () => {
      safeSend(mainWindow, 'window-visibility', false);
    });

    mainWindow.on('show', () => {
      safeSend(mainWindow, 'window-visibility', true);
    });
    mainWindow.on('resize', persistWindowState);
    mainWindow.on('move', persistWindowState);
    mainWindow.on('maximize', persistWindowState);
    mainWindow.on('unmaximize', persistWindowState);
    mainWindow.on('enter-full-screen', persistWindowState);
    mainWindow.on('leave-full-screen', persistWindowState);
    mainWindow.on('close', (e) => {
      persistWindowState();
      if (trayOnClose && tray && !isQuitting) {
        e.preventDefault();
        mainWindow.hide();
        return;
      }
      if (shutdownCoordinator.isShuttingDown()) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      isQuitting = true;
      shutdownCoordinator.shutdown({ reason: 'window-close' });
    });

    mainWindow.on('closed', () => {
      if (stemIpcRegistration && typeof stemIpcRegistration.clearAllActivePins === 'function') {
        try { stemIpcRegistration.clearAllActivePins(); } catch (_) {}
      }
    });
    if (mainWindow.webContents && typeof mainWindow.webContents.on === 'function') {
      const clearStemPins = () => {
        if (stemIpcRegistration && typeof stemIpcRegistration.clearAllActivePins === 'function') {
          try { stemIpcRegistration.clearAllActivePins(); } catch (_) {}
        }
      };
      mainWindow.webContents.on('render-process-gone', clearStemPins);
      mainWindow.webContents.on('did-start-navigation', (detailsOrEvent, _url, isInPlace, isMainFrame) => {
        const mainFrame = typeof detailsOrEvent?.isMainFrame === 'boolean' ? detailsOrEvent.isMainFrame : Boolean(isMainFrame);
        const sameDoc = typeof detailsOrEvent?.isSameDocument === 'boolean' ? detailsOrEvent.isSameDocument : Boolean(isInPlace);
        if (mainFrame && !sameDoc) clearStemPins();
      });
    }

    discordRPC.initRPC();
  }

  ipcMain.removeHandler('get-server-port');
  ipcMain.removeHandler('get-server-token');
  ipcMain.removeAllListeners('get-server-token-sync');
  ipcMain.removeHandler('discord-rpc-get-enabled');
  ipcMain.removeHandler('discord-rpc-get-connected');
  ipcMain.removeHandler('discord-rpc-reconnect');
  ipcMain.removeHandler('account-export');
  ipcMain.removeHandler('account-import');
  ipcMain.removeHandler('pick-media');
  ipcMain.removeHandler('import-audio-files');
  ipcMain.removeHandler('pick-local-files');
  ipcMain.removeHandler('pick-local-folder');
  ipcMain.removeHandler('rescan-local-metadata');

  
const thumbarIconCache = new Map();
function createThumbarIcon(type) {
  if (thumbarIconCache.has(type)) return thumbarIconCache.get(type);
  const W = 32, H = 32;
  const raw = Buffer.alloc((W * 4 + 1) * H, 0);
  const setPx = (x, y, a = 255) => {
    const ix = Math.round(x), iy = Math.round(y);
    if (ix < 0 || ix >= W || iy < 0 || iy >= H) return;
    const off = iy * (W * 4 + 1) + 1 + ix * 4;
    raw[off] = 255; raw[off + 1] = 255; raw[off + 2] = 255;
    raw[off + 3] = Math.max(raw[off + 3], Math.min(255, Math.round(a)));
  };
  const fillRect = (x0, y0, w, h) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) setPx(x, y, 255);
  };
  const fillTri = (x1, y1, x2, y2, x3, y3) => {
    const minX = Math.floor(Math.min(x1, x2, x3)), maxX = Math.ceil(Math.max(x1, x2, x3));
    const minY = Math.floor(Math.min(y1, y2, y3)), maxY = Math.ceil(Math.max(y1, y2, y3));
    const edge = (ax, ay, bx, by, px, py) => (px - ax) * (by - ay) - (py - ay) * (bx - ax);
    const area = edge(x1, y1, x2, y2, x3, y3);
    const sign = area < 0 ? -1 : 1;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = edge(x2, y2, x3, y3, x + 0.5, y + 0.5) * sign;
        const w1 = edge(x3, y3, x1, y1, x + 0.5, y + 0.5) * sign;
        const w2 = edge(x1, y1, x2, y2, x + 0.5, y + 0.5) * sign;
        if (w0 >= 0 && w1 >= 0 && w2 >= 0) setPx(x, y, 255);
      }
    }
  };

  if (type === 'play') {
    fillTri(9, 6, 25, 16, 9, 26);
  } else if (type === 'pause') {
    fillRect(8, 6, 5, 20);
    fillRect(19, 6, 5, 20);
  } else if (type === 'prev') {
    fillRect(6, 7, 3, 18);
    fillTri(24, 7, 10, 16, 24, 25);
  } else if (type === 'next') {
    fillTri(8, 7, 22, 16, 8, 25);
    fillRect(23, 7, 3, 18);
  } else if (type === 'seek-back') {
    fillTri(16, 8, 5, 16, 16, 24);
    fillTri(27, 8, 16, 16, 27, 24);
  } else if (type === 'seek-forward') {
    fillTri(5, 8, 16, 16, 5, 24);
    fillTri(16, 8, 27, 16, 16, 24);
  }

  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (typeStr, dataBuf) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(dataBuf.length, 0);
    const tp = Buffer.from(typeStr, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([tp, dataBuf])), 0);
    return Buffer.concat([len, tp, dataBuf, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
  const img = nativeImage.createFromBuffer(png);
  thumbarIconCache.set(type, img);
  return img;
}

function updateThumbarButtons(isPlaying) {
  if (process.platform !== 'win32' || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.setThumbarButtons([
      {
        tooltip: 'Previous track',
        icon: createThumbarIcon('prev'),
        click() {
          safeSend(mainWindow, 'media-command', 'prev');
        }
      },
      {
        tooltip: 'Seek -5s',
        icon: createThumbarIcon('seek-back'),
        click() {
          safeSend(mainWindow, 'media-command', 'seek-back');
        }
      },
      {
        tooltip: isPlaying ? 'Pause' : 'Play',
        icon: createThumbarIcon(isPlaying ? 'pause' : 'play'),
        click() {
          safeSend(mainWindow, 'media-command', isPlaying ? 'pause' : 'play');
        }
      },
      {
        tooltip: 'Seek +5s',
        icon: createThumbarIcon('seek-forward'),
        click() {
          safeSend(mainWindow, 'media-command', 'seek-forward');
        }
      },
      {
        tooltip: 'Next track',
        icon: createThumbarIcon('next'),
        click() {
          safeSend(mainWindow, 'media-command', 'next');
        }
      }
    ]);
  } catch (err) {
    console.warn('[Thumbar] Error setting thumbar buttons:', err);
  }
}

ipcMain.on('update-thumbar', (event, isPlaying) => {
  updateThumbarButtons(!!isPlaying);
});


let floatingLyricsWindow = null;
const MINI_PLAYER_STATE_FILE = path.join(app.getPath('userData'), 'mini-player-state.json');

function loadMiniPlayerBounds() {
  try {
    if (fs.existsSync(MINI_PLAYER_STATE_FILE)) {
      const data = JSON.parse(fs.readFileSync(MINI_PLAYER_STATE_FILE, 'utf8'));
      if (data && typeof data.width === 'number' && typeof data.height === 'number') {
        const displays = screen.getAllDisplays();
        const minW = 220;
        const minH = 76;
        const w = Math.max(minW, data.width);
        const h = Math.max(minH, data.height);

        if (typeof data.x === 'number' && typeof data.y === 'number') {
          const isVisible = displays.some(d => {
            const b = d.bounds;
            return data.x >= b.x - 20 && data.x <= b.x + b.width - 50 &&
                   data.y >= b.y - 20 && data.y <= b.y + b.height - 50;
          });
          if (isVisible) {
            return { x: data.x, y: data.y, width: w, height: h };
          }
        }
        return { width: w, height: h };
      }
    }
  } catch (_) {}
  return null;
}

function saveMiniPlayerBounds() {
  if (!floatingLyricsWindow || floatingLyricsWindow.isDestroyed()) return;
  try {
    const b = floatingLyricsWindow.getBounds();
    fs.writeFileSync(MINI_PLAYER_STATE_FILE, JSON.stringify(b, null, 2), 'utf8');
  } catch (_) {}
}

function createFloatingLyricsWindow() {
  if (floatingLyricsWindow && !floatingLyricsWindow.isDestroyed()) {
    floatingLyricsWindow.show();
    floatingLyricsWindow.focus();
    return;
  }
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width: screenWidth, height: screenHeight } = primaryDisplay.workAreaSize;

  const savedBounds = loadMiniPlayerBounds();
  const initWidth = savedBounds ? savedBounds.width : 660;
  const initHeight = savedBounds ? savedBounds.height : 105;
  const initX = (savedBounds && typeof savedBounds.x === 'number') ? savedBounds.x : Math.round((screenWidth - initWidth) / 2);
  const initY = (savedBounds && typeof savedBounds.y === 'number') ? savedBounds.y : (screenHeight - initHeight - 55);

  floatingLyricsWindow = new BrowserWindow({
    width: initWidth,
    height: initHeight,
    minWidth: 220,
    minHeight: 76,
    x: initX,
    y: initY,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [`--eclipse-token=${getServerToken()}`],
      nodeIntegration: false,
      contextIsolation: true,
      spellcheck: false
    }
  });

  let saveTimer = null;
  const debounceSaveBounds = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveMiniPlayerBounds, 400);
  };

  floatingLyricsWindow.on('resize', debounceSaveBounds);
  floatingLyricsWindow.on('move', debounceSaveBounds);

  floatingLyricsWindow.loadFile(path.join(__dirname, '../renderer/floating-lyrics.html'));
  floatingLyricsWindow.once('ready-to-show', () => {
    if (floatingLyricsWindow && !floatingLyricsWindow.isDestroyed()) {
      floatingLyricsWindow.showInactive();
    }
  });

  floatingLyricsWindow.on('closed', () => {
    if (saveTimer) clearTimeout(saveTimer);
    floatingLyricsWindow = null;
    safeSend(mainWindow, 'floating-lyrics-state', false);
  });
}

ipcMain.handle('toggle-floating-lyrics', () => {
  if (floatingLyricsWindow && !floatingLyricsWindow.isDestroyed()) {
    floatingLyricsWindow.close();
    floatingLyricsWindow = null;
    return false;
  } else {
    createFloatingLyricsWindow();
    return true;
  }
});

ipcMain.on('floating-lyrics-ready', () => {
  safeSend(mainWindow, 'floating-lyrics-request-sync');
});

ipcMain.on('floating-lyrics-update', (event, data) => {
  safeSend(floatingLyricsWindow, 'floating-lyrics-data', data);
});

ipcMain.on('floating-command', (event, cmd) => {
  safeSend(mainWindow, 'media-command', cmd);
});

ipcMain.on('close-floating-lyrics', () => {
  if (floatingLyricsWindow && !floatingLyricsWindow.isDestroyed()) {
    floatingLyricsWindow.close();
    floatingLyricsWindow = null;
  }
});

ipcMain.on('window-minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });

    ipcMain.on('window-maximize', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        else mainWindow.maximize();
      }
    });

    ipcMain.on('window-close', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    });

    ipcMain.on('open-external', (e, u) => {
      const target = String(u || '');
      if (isSafeExternalHttpsUrl(target) && /^https:\/\/(?:accounts\.spotify\.com|(?:www\.)?last\.fm|github\.com)\//i.test(target)) {
        shell.openExternal(target);
      }
    });

    let mainLogCount = 0;
    let mainLogReset = Date.now();
    ipcMain.on('log-error', (e, data) => {
      const now = Date.now();
      if (now - mainLogReset > 60000) {
        mainLogReset = now;
        mainLogCount = 0;
      }
      if (mainLogCount < 20) {
        mainLogCount++;
        if (data && typeof data === 'object') {
          logger.log(data.level || 'ERROR', data.message || '', data.stack || null);
        }
      }
    });

    ipcMain.handle('get-diagnostics', async () => {
      const lines = [`Eclipse ${app.getVersion()}`, `OS ${process.platform} ${process.arch} ${os.release()}`, `Electron ${process.versions.electron} Chromium ${process.versions.chrome} Node ${process.versions.node}`, `Locale ${app.getLocale()}`, `Data ${DATA_DIR}`];
      for (const name of ['yt-dlp', 'ffmpeg']) {
        const bin = resolveBinary(name);
        lines.push(`${name}: ${bin || 'NOT FOUND'}`);
      }
      lines.push('--- last log lines ---', ...tail(60));
      return lines.join('\n');
    });
    ipcMain.on('open-logs-folder', () => { shell.openPath(LOG_DIR); });

      ipcMain.handle('get-server-port', () => serverPort);
      ipcMain.handle('get-server-token', () => getServerToken());
      ipcMain.on('get-server-token-sync', (event) => { event.returnValue = getServerToken(); });
      ipcMain.on('get-i18n-dict-sync', (event, lang) => {
        try {
          const safeLang = String(lang || 'en').replace(/[^a-zA-Z0-9_-]/g, '');
          const file = path.join(DATA_DIR, 'i18n', safeLang + '.json');
          if (fs.existsSync(file)) {
            event.returnValue = JSON.parse(fs.readFileSync(file, 'utf8'));
            return;
          }
        } catch (_) {}
        event.returnValue = null;
      });
      ipcMain.handle('get-i18n-dict', async (event, lang) => {
        try {
          const safeLang = String(lang || 'en').replace(/[^a-zA-Z0-9_-]/g, '');
          const file = path.join(DATA_DIR, 'i18n', safeLang + '.json');
          if (fs.existsSync(file)) {
            const raw = await fs.promises.readFile(file, 'utf8');
            return JSON.parse(raw);
          }
        } catch (_) {}
        return null;
      });
      let activeProxyAuth = null;
      app.on('login', (event, webContents, request, authInfo, callback) => {
        if (authInfo.isProxy && activeProxyAuth) {
          event.preventDefault();
          callback(activeProxyAuth.username, activeProxyAuth.password);
          return;
        }
      });

      ipcMain.handle('set-app-proxy', async (event, proxyUrl) => {
        try {
          const clean = String(proxyUrl || '').trim();
          let proxyRules = clean;
          activeProxyAuth = null;
          if (clean) {
            try {
              const u = new URL(clean);
              if (u.username || u.password) {
                activeProxyAuth = {
                  username: decodeURIComponent(u.username || ''),
                  password: decodeURIComponent(u.password || '')
                };
                proxyRules = u.protocol + '//' + u.host;
              }
            } catch (_) {}
          }
          const config = clean
            ? { proxyRules, proxyBypassRules: '<local>,127.0.0.1,localhost' }
            : { mode: 'direct' };
          await session.defaultSession.setProxy(config);
          const googlePart = getProfileVaultPaths({ userDataDir: app.getPath('userData'), dataDir: DATA_DIR }, activeProfileId).storagePartition;
          const googleSess = session.fromPartition(googlePart);
          if (googleSess) await googleSess.setProxy(config);
          return { success: true };
        } catch (e) {
          return { success: false, error: e.message };
        }
      });
      ipcMain.handle('get-gpu-compositing', () => { try { return String(app.getGPUFeatureStatus().gpu_compositing || ''); } catch (e) { return ''; } });
      ipcMain.handle('power:is-on-battery', () => {
        try {
          return !!(powerMonitor && typeof powerMonitor.isOnBatteryPower === 'function' && powerMonitor.isOnBatteryPower());
        } catch (_) {
          return false;
        }
      });
      ipcMain.handle('launcher-info', () => getLauncherInfo());
      ipcMain.handle('install-launcher', () => installLauncher());
      ipcMain.handle('get-audio-output-info', async () => getSystemAudioOutputInfo());
      require('./themes').register(() => mainWindow);
      require('./plugins').register(() => mainWindow);

      ipcMain.on('discord-rpc-update', (event, trackInfo) => {
        discordRPC.updatePresence(trackInfo);
      });

      ipcMain.on('discord-rpc-clear', () => {
        discordRPC.clearPresence();
      });

      ipcMain.on('discord-rpc-set-enabled', (event, enabled) => {
        discordRPC.setEnabled(enabled);
      });

      ipcMain.handle('discord-rpc-set-client-id', (event, clientId) => {
        if (discordRPC && discordRPC.setClientId) {
          discordRPC.setClientId(clientId);
          if (discordRPC.reconnectRPC) discordRPC.reconnectRPC();
          return true;
        }
        return false;
      });

      ipcMain.handle('discord-rpc-get-client-id', () => {
        return (discordRPC && discordRPC.getClientId) ? discordRPC.getClientId() : '';
      });

      ipcMain.handle('discord-rpc-get-enabled', () => discordRPC.getEnabled());
      ipcMain.handle('discord-rpc-get-connected', () => discordRPC.getConnected());
      ipcMain.handle('discord-rpc-reconnect', () => {
        if (discordRPC && discordRPC.reconnectRPC) discordRPC.reconnectRPC();
        return true;
      });
      ipcMain.on('discord-rpc-reconnect', () => {
        if (discordRPC && discordRPC.reconnectRPC) discordRPC.reconnectRPC();
      });

      ipcMain.handle('get-cache-size', async () => {
        const fs = require('fs');
        const path = require('path');
        const os = require('os');
        const { session } = require('electron');

        let webSize = 0;
        try { webSize = await session.defaultSession.getCacheSize(); } catch(e) {}

        let audioSize = 0;
        const tracksDir = require('../shared/platform').CACHE_DIR;
        const thumbnailsDir = require('../shared/platform').THUMBNAILS_DIR;
        const audioExtRegex = /\.(opus|webm|m4a|mp3)$/i;
        try {
          if (fs.existsSync(tracksDir)) {
            for (const file of fs.readdirSync(tracksDir)) {
              if (audioExtRegex.test(file)) {
                try { audioSize += fs.statSync(path.join(tracksDir, file)).size; } catch(e) {}
              }
            }
          }
        } catch(e) {}
        try {
          if (fs.existsSync(thumbnailsDir)) {
            for (const file of fs.readdirSync(thumbnailsDir)) {
              try { audioSize += fs.statSync(path.join(thumbnailsDir, file)).size; } catch(e) {}
            }
          }
        } catch(e) {}

        return { audio: audioSize, web: webSize };
      });

      ipcMain.handle('clear-cache', async () => {
        const fs = require('fs');
        const path = require('path');
        const os = require('os');
        const { session } = require('electron');
        
        try { await session.defaultSession.clearCache(); } catch(e) {}
        try { await session.defaultSession.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] }); } catch(e) {}

        const tracksDir = require('../shared/platform').CACHE_DIR;
        const thumbnailsDir = require('../shared/platform').THUMBNAILS_DIR;
        const audioExtRegex = /\.(opus|webm|m4a|mp3)$/i;
        try {
          if (fs.existsSync(tracksDir)) {
            for (const file of fs.readdirSync(tracksDir)) {
              if (audioExtRegex.test(file)) {
                try { fs.unlinkSync(path.join(tracksDir, file)); } catch(e) {}
              }
            }
          }
        } catch(e) {}
        try {
          if (fs.existsSync(thumbnailsDir)) {
            for (const file of fs.readdirSync(thumbnailsDir)) {
              try { fs.unlinkSync(path.join(thumbnailsDir, file)); } catch(e) {}
            }
          }
        } catch(e) {}

        return true;
      });

      ipcMain.handle('pick-media', async () => {
        const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: [{ name: 'Media', extensions: ['png','jpg','jpeg','webp','gif','mp4','webm'] }] });
        return r.canceled ? null : pathToFileURL(r.filePaths[0]).href;
      });

      ipcMain.handle('import-audio-files', async () => {
        const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections', 'openDirectory'], filters: [{ name: 'Audio', extensions: ['mp3','wav','flac','opus','ogg','oga','m4a','aac','webm','weba'] }] });
        if (r.canceled) return [];
        const AUDIO_EXT = new Set(['mp3','wav','flac','opus','ogg','oga','m4a','aac','webm','weba']);
        const sources = [];
        for (const p of r.filePaths) {
          const st = fs.statSync(p);
          if (st.isDirectory()) {
            for (const f of fs.readdirSync(p)) {
              const fp = path.join(p, f);
              if (AUDIO_EXT.has(path.extname(f).slice(1).toLowerCase()) && fs.statSync(fp).isFile()) sources.push(fp);
            }
          } else {
            sources.push(p);
          }
        }
        fs.mkdirSync(LIBRARY_DIR, { recursive: true });
        const out = [];
        for (const src of sources) {
          const st = fs.statSync(src), ext = path.extname(src).slice(1).toLowerCase();
          const id = 'local_' + crypto.createHash('sha1').update(path.basename(src) + st.size).digest('hex').slice(0, 12);
          const file = `${id}.${ext}`;
          if (!fs.existsSync(path.join(LIBRARY_DIR, file))) await fs.promises.copyFile(src, path.join(LIBRARY_DIR, file));
          out.push({ id, file, ext, name: path.basename(src, path.extname(src)) });
        }
        return out;
      });

      async function extractLocalTrackMetadata(filePath) {
        if (!filePath || typeof filePath !== 'string') return null;
        const coversDir = path.join(app.getPath('userData'), 'local-covers');
        fs.mkdirSync(coversDir, { recursive: true });

        const fileHash = crypto.createHash('md5').update(filePath).digest('hex');
        const coverOut = path.join(coversDir, fileHash + '.jpg');

        let title = '';
        let artist = '';
        let album = '';
        let trackNum = 0;
        let duration = 0;

        let fd = null;
        try {
          fd = fs.openSync(filePath, 'r');
          const header = Buffer.alloc(10);
          const bytesRead = fs.readSync(fd, header, 0, 10, 0);

          if (bytesRead >= 10 && header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33) {
            const id3Version = header[3];
            const id3Flags = header[5];
            const tagSize = (header[6] << 21) | (header[7] << 14) | (header[8] << 7) | header[9];
            const readLimit = Math.min(tagSize, 12 * 1024 * 1024);
            const tagBuf = Buffer.alloc(readLimit);
            fs.readSync(fd, tagBuf, 0, tagBuf.length, 10);

            let offset = 0;
            if (id3Flags & 0x40) {
              if (id3Version === 4 && offset + 4 <= tagBuf.length) {
                const extSize = (tagBuf[offset] << 21) | (tagBuf[offset + 1] << 14) | (tagBuf[offset + 2] << 7) | tagBuf[offset + 3];
                offset += extSize;
              } else if (id3Version === 3 && offset + 4 <= tagBuf.length) {
                const extSize = tagBuf.readUInt32BE(offset);
                offset += 4 + extSize;
              }
            }

            function decodeId3Text(buf) {
              if (!buf || buf.length <= 1) return '';
              const enc = buf[0];
              const data = buf.subarray(1);
              if (enc === 0) return data.toString('latin1').replace(/\0+$/, '');
              if (enc === 1) {
                if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
                  return data.swap16().toString('utf16le').replace(/\0+$/, '');
                }
                return data.toString('utf16le').replace(/\0+$/, '');
              }
              if (enc === 2) {
                return data.swap16().toString('utf16le').replace(/\0+$/, '');
              }
              if (enc === 3) return data.toString('utf8').replace(/\0+$/, '');
              return data.toString('utf8').replace(/\0+$/, '');
            }

            while (offset + 10 <= tagBuf.length) {
              if (tagBuf[offset] === 0) break;
              const frameId = tagBuf.toString('latin1', offset, offset + 4);
              if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
              let frameSize = 0;
              if (id3Version === 4) {
                frameSize = (tagBuf[offset + 4] << 21) | (tagBuf[offset + 5] << 14) | (tagBuf[offset + 6] << 7) | tagBuf[offset + 7];
              } else {
                frameSize = tagBuf.readUInt32BE(offset + 4);
              }
              offset += 10;
              if (frameSize <= 0 || offset + frameSize > tagBuf.length) break;

              const frameData = tagBuf.subarray(offset, offset + frameSize);
              if (frameId === 'TIT2' && !title) {
                title = decodeId3Text(frameData).trim();
              } else if (frameId === 'TPE1' && !artist) {
                artist = decodeId3Text(frameData).trim();
              } else if (frameId === 'TPE2' && !artist) {
                artist = decodeId3Text(frameData).trim();
              } else if (frameId === 'TALB' && !album) {
                album = decodeId3Text(frameData).trim();
              } else if (frameId === 'TRCK' && !trackNum) {
                const val = decodeId3Text(frameData).trim();
                const n = parseInt(val.split('/')[0], 10);
                if (!isNaN(n)) trackNum = n;
              } else if (frameId === 'TLEN' && !duration) {
                const ms = parseInt(decodeId3Text(frameData).trim(), 10);
                if (!isNaN(ms) && ms > 0) duration = ms / 1000;
              } else if (frameId === 'APIC' && !fs.existsSync(coverOut)) {
                try {
                  const enc = frameData[0];
                  let p = 1;
                  while (p < frameData.length && frameData[p] !== 0) p++;
                  p++;
                  p++;
                  if (enc === 1 || enc === 2) {
                    while (p + 1 < frameData.length && !(frameData[p] === 0 && frameData[p + 1] === 0)) p += 2;
                    p += 2;
                  } else {
                    while (p < frameData.length && frameData[p] !== 0) p++;
                    p++;
                  }
                  if (p < frameData.length) {
                    const imgBuf = frameData.subarray(p);
                    if (imgBuf.length > 32) {
                      fs.writeFileSync(coverOut, imgBuf);
                    }
                  }
                } catch (e) {}
              }
              offset += frameSize;
            }
          } else if (bytesRead >= 4 && header.subarray(0, 4).toString('latin1') === 'fLaC') {
            let pos = 4;
            let isLast = false;
            while (!isLast) {
              const blkHeader = Buffer.alloc(4);
              if (fs.readSync(fd, blkHeader, 0, 4, pos) < 4) break;
              pos += 4;
              isLast = (blkHeader[0] & 0x80) !== 0;
              const blockType = blkHeader[0] & 0x7F;
              const blockLength = (blkHeader[1] << 16) | (blkHeader[2] << 8) | blkHeader[3];

              if (blockType === 0 && blockLength >= 18) {
                const sBuf = Buffer.alloc(Math.min(blockLength, 34));
                fs.readSync(fd, sBuf, 0, sBuf.length, pos);
                const sampleRate = (sBuf[10] << 12) | (sBuf[11] << 4) | (sBuf[12] >> 4);
                const totalSamples = ((sBuf[13] & 0x0f) * 0x100000000) +
                  (sBuf[14] << 24 >>> 0) + (sBuf[15] << 16) + (sBuf[16] << 8) + sBuf[17];
                if (sampleRate > 0 && totalSamples > 0 && !duration) {
                  duration = totalSamples / sampleRate;
                }
              } else if (blockType === 4) {
                const vBuf = Buffer.alloc(Math.min(blockLength, 1024 * 1024));
                fs.readSync(fd, vBuf, 0, vBuf.length, pos);
                let vPos = 0;
                if (vPos + 4 <= vBuf.length) {
                  const vendorLen = vBuf.readUInt32LE(vPos);
                  vPos += 4 + vendorLen;
                  if (vPos + 4 <= vBuf.length) {
                    const count = vBuf.readUInt32LE(vPos);
                    vPos += 4;
                    for (let i = 0; i < count && vPos + 4 <= vBuf.length; i++) {
                      const commentLen = vBuf.readUInt32LE(vPos);
                      vPos += 4;
                      if (vPos + commentLen > vBuf.length) break;
                      const comment = vBuf.toString('utf8', vPos, vPos + commentLen);
                      vPos += commentLen;
                      const eq = comment.indexOf('=');
                      if (eq > 0) {
                        const key = comment.slice(0, eq).toUpperCase();
                        const val = comment.slice(eq + 1).trim();
                        if (key === 'TITLE' && !title) title = val;
                        else if (key === 'ARTIST' && !artist) artist = val;
                        else if (key === 'ALBUM' && !album) album = val;
                        else if (key === 'TRACKNUMBER' && !trackNum) {
                          const n = parseInt(val.split('/')[0], 10);
                          if (!isNaN(n)) trackNum = n;
                        }
                      }
                    }
                  }
                }
              } else if (blockType === 6 && !fs.existsSync(coverOut)) {
                try {
                  const pBuf = Buffer.alloc(Math.min(blockLength, 12 * 1024 * 1024));
                  fs.readSync(fd, pBuf, 0, pBuf.length, pos);
                  let pPos = 4;
                  const mimeLen = pBuf.readUInt32BE(pPos);
                  pPos += 4 + mimeLen;
                  const descLen = pBuf.readUInt32BE(pPos);
                  pPos += 4 + descLen + 16;
                  const picLen = pBuf.readUInt32BE(pPos);
                  pPos += 4;
                  if (picLen > 0 && pPos + picLen <= pBuf.length) {
                    fs.writeFileSync(coverOut, pBuf.subarray(pPos, pPos + picLen));
                  }
                } catch (e) {}
              }
              pos += blockLength;
            }
          }
        } catch (e) {
        } finally {
          if (fd !== null) {
            try { fs.closeSync(fd); } catch (e) {}
          }
        }

        const platform = require('../shared/platform');
        const ffprobeBin = platform.resolveBinary('ffprobe');
        const ffmpegBin = platform.resolveBinary('ffmpeg');

        if ((!title || !artist || !duration) && ffprobeBin) {
          await new Promise(resolve => {
            execFile(ffprobeBin, [
              '-v', 'quiet',
              '-print_format', 'json',
              '-show_format',
              '-show_streams',
              filePath
            ], { timeout: 5000 }, (err, stdout) => {
              if (!err && stdout) {
                try {
                  const info = JSON.parse(stdout);
                  const tags = (info.format && info.format.tags) || {};
                  const getTag = (name) => {
                    const k = Object.keys(tags).find(x => x.toLowerCase() === name.toLowerCase());
                    return k ? String(tags[k]).trim() : '';
                  };
                  if (!title) title = getTag('title');
                  if (!artist) artist = getTag('artist') || getTag('album_artist') || getTag('composer');
                  if (!album) album = getTag('album');
                  if (!trackNum) {
                    const trk = getTag('track');
                    const n = parseInt(trk.split('/')[0], 10);
                    if (!isNaN(n)) trackNum = n;
                  }
                  if (!duration && info.format && info.format.duration) {
                    const d = parseFloat(info.format.duration);
                    if (!isNaN(d) && d > 0) duration = d;
                  }
                } catch (e) {}
              }
              resolve();
            });
          });
        }

        if (!fs.existsSync(coverOut) && ffmpegBin) {
          await new Promise(resolve => {
            execFile(ffmpegBin, [
              '-y',
              '-i', filePath,
              '-an',
              '-vcodec', 'mjpeg',
              '-frames:v', '1',
              coverOut
            ], { timeout: 5000 }, () => resolve());
          });
        }

        const ext = path.extname(filePath);
        const base = path.basename(filePath, ext);
        if (!title) {
          if (base.includes(' - ')) {
            const parts = base.split(' - ');
            if (!artist) artist = parts[0].trim();
            title = parts.slice(1).join(' - ').trim();
          } else {
            title = base.trim();
          }
        }
        if (!artist) {
          artist = 'Unknown Artist';
        }

        return {
          id: 'local_' + fileHash,
          title,
          artist: artist || 'Unknown Artist',
          album: album || '',
          trackNumber: trackNum || 0,
          duration: Math.round(duration || 0),
          path: filePath,
          url: url.pathToFileURL(filePath).toString(),
          thumbnail: fs.existsSync(coverOut) ? url.pathToFileURL(coverOut).toString() : '',
          cover: fs.existsSync(coverOut) ? url.pathToFileURL(coverOut).toString() : '',
          platform: 'local'
        };
      }

      ipcMain.handle('pick-local-files', async () => {
        const r = await dialog.showOpenDialog(mainWindow, {
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'Audio', extensions: ['mp3', 'flac', 'wav', 'ogg', 'm4a', 'aac', 'opus', 'wma'] }]
        });
        if (r.canceled || !r.filePaths) return [];
        const tracks = [];
        for (const fp of r.filePaths) {
          try {
            const meta = await extractLocalTrackMetadata(fp);
            if (meta) tracks.push(meta);
          } catch (e) {}
        }
        return tracks;
      });

      ipcMain.handle('pick-local-folder', async () => {
        const r = await dialog.showOpenDialog(mainWindow, {
          properties: ['openDirectory', 'multiSelections']
        });
        if (r.canceled || !r.filePaths) return [];
        const AUDIO_EXT = new Set(['.mp3', '.flac', '.wav', '.ogg', '.m4a', '.aac', '.opus', '.wma']);
        const sources = [];

        function scanDir(dir) {
          try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
              const fullPath = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                scanDir(fullPath);
              } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (AUDIO_EXT.has(ext)) {
                  sources.push(fullPath);
                }
              }
            }
          } catch (e) {}
        }

        for (const dir of r.filePaths) {
          scanDir(dir);
        }

        const tracks = [];
        for (const fp of sources) {
          try {
            const meta = await extractLocalTrackMetadata(fp);
            if (meta) tracks.push(meta);
          } catch (e) {}
        }
        return tracks;
      });

      ipcMain.handle('rescan-local-metadata', async (event, paths) => {
        if (!Array.isArray(paths)) return [];
        const tracks = [];
        for (const fp of paths) {
          if (!fp || typeof fp !== 'string') continue;
          try {
            if (fs.existsSync(fp)) {
              const meta = await extractLocalTrackMetadata(fp);
              if (meta) tracks.push(meta);
            }
          } catch (e) {}
        }
        return tracks;
      });

      ipcMain.handle('get-data-dir', () => {
        const platform = require('../shared/platform');
        return {
          dir: platform.DATA_DIR,
          defaultDir: platform.DEFAULT_DATA_DIR,
          isCustom: platform.DATA_DIR !== platform.DEFAULT_DATA_DIR
        };
      });

      ipcMain.handle('pick-data-dir', async () => {
        const platform = require('../shared/platform');
        const r = await dialog.showOpenDialog(mainWindow, {
          title: 'Choose music folder',
          defaultPath: platform.DATA_DIR,
          properties: ['openDirectory', 'createDirectory']
        });
        return r.canceled ? null : r.filePaths[0];
      });

      ipcMain.handle('set-data-dir', async (event, payload) => {
        const platform = require('../shared/platform');
        const target = payload && payload.dir ? path.resolve(String(payload.dir)) : null;
        const move = !!(payload && payload.move);
        if (!target) return { ok: false, error: 'No folder selected' };

        const current = path.resolve(platform.DATA_DIR);
        if (target === current) return { ok: true, dir: target, moved: false };

        const rel = path.relative(current, target);
        const insideCurrent = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
        const relBack = path.relative(target, current);
        const currentInsideTarget = relBack === '' || (!relBack.startsWith('..') && !path.isAbsolute(relBack));
        if (insideCurrent || currentInsideTarget) {
          return { ok: false, error: 'Choose a folder outside the current music folder' };
        }

        try {
          fs.mkdirSync(target, { recursive: true });
          fs.accessSync(target, fs.constants.W_OK);
        } catch (e) {
          return { ok: false, error: 'That folder is not writable' };
        }

        if (move) {
          try {
            await platform.copyDirContents(current, target);
          } catch (e) {
            return { ok: false, error: 'Could not move files: ' + e.message };
          }
        }

        platform.setDataDir(target);

        if (move) {
          try { await platform.removeDirContents(current); } catch (e) {}
        }

        return { ok: true, dir: target, moved: move };
      });

      const defaultDownloadsDir = () => {
        try { return app.getPath('downloads'); } catch (e) { return null; }
      };

      ipcMain.handle('get-download-dir', () => {
        const platform = require('../shared/platform');
        const def = defaultDownloadsDir();
        const custom = platform.resolveDownloadDir();
        return {
          dir: custom || def,
          defaultDir: def,
          isCustom: !!custom
        };
      });

      ipcMain.handle('pick-download-dir', async () => {
        const platform = require('../shared/platform');
        const r = await dialog.showOpenDialog(mainWindow, {
          title: 'Choose download folder',
          defaultPath: platform.resolveDownloadDir() || defaultDownloadsDir() || undefined,
          properties: ['openDirectory', 'createDirectory']
        });
        return r.canceled ? null : r.filePaths[0];
      });

      ipcMain.handle('set-download-dir', async (event, payload) => {
        const platform = require('../shared/platform');
        const reset = !!(payload && payload.reset);
        if (reset) {
          platform.setDownloadDir(null);
          return { ok: true, dir: defaultDownloadsDir(), reset: true };
        }
        const target = payload && payload.dir ? path.resolve(String(payload.dir)) : null;
        if (!target) return { ok: false, error: 'No folder selected' };
        try {
          fs.mkdirSync(target, { recursive: true });
          fs.accessSync(target, fs.constants.W_OK);
        } catch (e) {
          return { ok: false, error: 'That folder is not writable' };
        }
        platform.setDownloadDir(target);
        return { ok: true, dir: target };
      });

      ipcMain.on('restart-app', async () => {
        isQuitting = true;
        await shutdownCoordinator.shutdown({ reason: 'restart-app', relaunch: true });
      });

      ipcMain.on('set-tray-on-close', (e, v) => {
        trayOnClose = !!v;
      });

      ipcMain.handle('get-multi-instance', () => !!readStartupConfig().multiInstance);
      ipcMain.on('set-multi-instance', (e, value) => { writeStartupConfig({ multiInstance: !!value }); });

      const MEDIA_KEYS = { MediaPlayPause: 'toggle', MediaNextTrack: 'next', MediaPreviousTrack: 'prev', MediaStop: 'stop' };
      let mediaKeysWanted = true;
      let mediaKeysActive = false;
      const sendMedia = (cmd) => {
        if (process.env.RIFF_DEBUG === '1') console.log('[media] globalShortcut', cmd);
        safeSend(mainWindow, 'media-command', cmd);
      };
      function unregisterMediaKeys() {
        for (const k of Object.keys(MEDIA_KEYS)) {
          try { globalShortcut.unregister(k); } catch (e) {}
        }
      }
      function registerMediaKeys() {
        if (process.platform !== 'win32') return;
        unregisterMediaKeys();
        if (!mediaKeysWanted || !mediaKeysActive) return;
        for (const [k, cmd] of Object.entries(MEDIA_KEYS)) {
          try {
            if (!globalShortcut.register(k, () => sendMedia(cmd))) {
              console.warn('[media] could not register', k);
            }
          } catch (e) {}
        }
      }
      ipcMain.on('set-media-keys', (e, enabled) => { mediaKeysWanted = !!enabled; registerMediaKeys(); });
      ipcMain.on('media-keys-active', () => { if (!mediaKeysActive) { mediaKeysActive = true; registerMediaKeys(); } });
      powerMonitor.on('resume', () => {
        registerMediaKeys();
        if (mainWindow && !mainWindow.isDestroyed()) safeSend(mainWindow, 'sync:power-resume');
      });
      powerMonitor.on('unlock-screen', () => {
        registerMediaKeys();
        if (mainWindow && !mainWindow.isDestroyed()) safeSend(mainWindow, 'sync:power-resume');
      });
      const onPowerBattery = () => safeSend(mainWindow, 'power:battery-state', true);
      const onPowerAc = () => safeSend(mainWindow, 'power:battery-state', false);
      if (powerMonitor && typeof powerMonitor.on === 'function') {
        powerMonitor.on('on-battery', onPowerBattery);
        powerMonitor.on('on-ac', onPowerAc);
      }
      let stemJobManager = null;
      let stemIpcRegistration = null;
      let stemShutdownPromise = null;
      let stemWillQuitDone = false;
      let stemInitStatus = { initialized: false, error: null, stemProtocolRegistered: false };
      function cleanupStemSubsystem(timeoutMs = 2000) {
        if (stemIpcRegistration) {
          try { stemIpcRegistration.clearAllActivePins?.(); } catch (_) {}
          try { stemIpcRegistration.dispose?.(); } catch (_) {}
          stemIpcRegistration = null;
        }
        if (stemShutdownPromise) return stemShutdownPromise;
        if (!stemJobManager || typeof stemJobManager.shutdown !== 'function') {
          stemShutdownPromise = Promise.resolve();
          return stemShutdownPromise;
        }
        const mgr = stemJobManager;
        stemShutdownPromise = Promise.race([
          Promise.resolve().then(() => mgr.shutdown()).catch(() => {}),
          new Promise((resolve) => {
            const t = setTimeout(resolve, timeoutMs);
            if (typeof t.unref === 'function') t.unref();
          }),
        ]);
        return stemShutdownPromise;
      }
      let externalSessionService = null;
      let soundCloudSessionService = null;
      let providerAuthService = null;
      let activeYtmOAuth = null;
      let latestYtmOAuthMeta = null;
      let activeProfilePaths = getProfileVaultPaths({ userDataDir: app.getPath('userData'), dataDir: DATA_DIR }, activeProfileId);
      let TV_OAUTH_FILE = activeProfilePaths.ytmTvOAuthEnc;
      let tvSessionManager = new YtmTvSessionManager({
        filePath: TV_OAUTH_FILE,
        safeStorage
      });
      app.on('will-quit', (event) => {
        if (powerMonitor && typeof powerMonitor.removeListener === 'function') {
          try { powerMonitor.removeListener('on-battery', onPowerBattery); } catch (_) {}
          try { powerMonitor.removeListener('on-ac', onPowerAc); } catch (_) {}
        }
        try {
          if (tvSessionManager && typeof tvSessionManager.dispose === 'function') {
            tvSessionManager.dispose();
          }
          tvSessionManager = null;
        } catch (_) {}
        try {
          if (activeYtmOAuth && typeof activeYtmOAuth.dispose === 'function') {
            activeYtmOAuth.dispose();
          }
          activeYtmOAuth = null;
        } catch (_) {}
        try {
          if (providerAuthService && typeof providerAuthService.dispose === 'function') {
            providerAuthService.dispose();
          }
        } catch (_) {}
        try {
          if (soundCloudSessionService && typeof soundCloudSessionService.dispose === 'function') {
            soundCloudSessionService.dispose();
          }
        } catch (_) {}
        try {
          if (syncVaultService && typeof syncVaultService.dispose === 'function') {
            syncVaultService.dispose();
          }
        } catch (_) {}
        try {
          globalShortcut.unregister('MediaPlayPause');
          globalShortcut.unregister('MediaNextTrack');
          globalShortcut.unregister('MediaPreviousTrack');
        } catch (e) {}
        globalShortcut.unregisterAll();
        try { require('./lan-sync').stop(); } catch (_) {}
        if (!stemWillQuitDone && stemJobManager && typeof stemJobManager.shutdown === 'function') {
          let pendingUpdater = false;
          try { pendingUpdater = Boolean(require('./updater').hasPendingQuitInstall?.()); } catch (_) {}
          if (pendingUpdater) {
            stemWillQuitDone = true;
            cleanupStemSubsystem(2000);
          } else {
            event.preventDefault();
            cleanupStemSubsystem(2000).finally(() => {
              stemWillQuitDone = true;
              app.quit();
            });
          }
        } else {
          cleanupStemSubsystem(2000);
        }
      });

      let preMiniLyricsH = null;
      ipcMain.removeHandler('toggle-mini-window');
      ipcMain.handle('toggle-mini-window', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        if (!isMiniWindow) {
          isMiniWindow = true;
          preMiniBounds = mainWindow.isMaximized() ? mainWindow.getNormalBounds() : mainWindow.getBounds();
          if (mainWindow.isMaximized()) mainWindow.unmaximize();
          mainWindow.setMinimumSize(280, 115);
          mainWindow.setSize(380, 160);
          mainWindow.setAlwaysOnTop(true);
          return true;
        } else {
          isMiniWindow = false;
          preMiniLyricsH = null;
          mainWindow.setAlwaysOnTop(false);
          mainWindow.setMinimumSize(800, 540);
          if (preMiniBounds) {
            mainWindow.setBounds(clampBoundsToDisplay(preMiniBounds));
          } else {
            mainWindow.setSize(1000, 700);
          }
          return false;
        }
      });

      ipcMain.removeHandler('set-mini-lyrics');
      ipcMain.handle('set-mini-lyrics', (e, enabled) => {
        if (!mainWindow || mainWindow.isDestroyed() || !isMiniWindow) return false;
        const bounds = mainWindow.getBounds();
        const display = screen.getDisplayMatching(bounds);
        const maxH = Math.floor(display.workArea.height * 0.9);
        if (enabled) {
          if (!preMiniLyricsH) preMiniLyricsH = bounds.height;
          mainWindow.setMinimumSize(320, 240);
          const targetH = Math.min(Math.max(bounds.height, 360), maxH);
          if (bounds.y + targetH > display.workArea.y + display.workArea.height) {
            const newY = Math.max(display.workArea.y, display.workArea.y + display.workArea.height - targetH);
            mainWindow.setBounds({ x: bounds.x, y: newY, width: bounds.width, height: targetH });
          } else {
            mainWindow.setSize(bounds.width, targetH);
          }
        } else {
          mainWindow.setMinimumSize(320, 140);
          const targetH = preMiniLyricsH || 160;
          mainWindow.setSize(bounds.width, targetH);
          preMiniLyricsH = null;
        }
        return true;
      });

      ipcMain.handle('get-app-version', () => app.getVersion());

      ipcMain.handle('deep-link:consume-pending', () => deepLinkRouter.consumePending());

      ipcMain.handle('save-playlists-json', async (event, payload) => {
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
        const defaultName = payload && payload.defaultName ? payload.defaultName : 'playlists.json';
        const content = payload && payload.content ? payload.content : '';
        const r = await dialog.showSaveDialog(win, {
          title: 'Export playlists as JSON',
          defaultPath: defaultName,
          filters: [{ name: 'JSON', extensions: ['json'] }]
        });
        if (r.canceled || !r.filePath) return { canceled: true };
        await fs.promises.writeFile(r.filePath, content, 'utf8');
        return { success: true, filePath: r.filePath };
      });

      ipcMain.handle('account-export', async (event, payload) => {
        try {
          const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
          const r = await dialog.showSaveDialog(win, {
            title: 'Export Eclipse account',
            defaultPath: 'eclipse-account.rfacc',
            filters: [{ name: 'Eclipse Account (.rfacc)', extensions: ['rfacc'] }]
          });
          if (r.canceled || !r.filePath) return { canceled: true };
          const buffer = encryptAccount(payload || {});
          await fs.promises.writeFile(r.filePath, buffer);
          return { success: true, filePath: r.filePath };
        } catch (err) {
          return { success: false, error: err.message };
        }
      });

      ipcMain.handle('account-import', async (event) => {
        try {
          const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
          const r = await dialog.showOpenDialog(win, {
            title: 'Import Eclipse account',
            properties: ['openFile'],
            filters: [{ name: 'Eclipse Account (.rfacc)', extensions: ['rfacc'] }]
          });
          if (r.canceled || !r.filePaths || !r.filePaths.length) return { canceled: true };
          const buffer = await fs.promises.readFile(r.filePaths[0]);
          const data = decryptAccount(buffer);
          return { success: true, data, filePath: r.filePaths[0] };
        } catch (err) {
          return { success: false, error: err.message };
        }
      });

      ipcMain.handle('show-playlist-context-menu', async (event) => {
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
        return new Promise((resolve) => {
          const menu = Menu.buildFromTemplate([
            {
              label: 'Export as JSON',
              click: () => resolve('export')
            }
          ]);
          menu.popup({
            window: win,
            callback: () => resolve(null)
          });
        });
      });

      let YT_LOGOUT_FLAG = activeProfilePaths.ytLogoutFlag;
      let GOOGLE_OAUTH_FILE = activeProfilePaths.googleOAuthEnc;

      function getTvOAuthVaultState() {
        return readTvOAuthVault({ filePath: TV_OAUTH_FILE, safeStorage });
      }

      function readTvOAuthData() {
        const state = getTvOAuthVaultState();
        return state && state.status === 'OK' ? state.data : null;
      }

      function getGoogleOAuthVaultState() {
        return readGoogleOAuthVault({ filePath: GOOGLE_OAUTH_FILE, safeStorage });
      }

      function readGoogleOAuthData() {
        const state = getGoogleOAuthVaultState();
        return state && state.status === 'OK' ? state.data : null;
      }

      async function getValidGoogleOAuthAccessToken() {
        const state = getGoogleOAuthVaultState();
        if (!state || state.status !== 'OK' || !state.data) {
          return {
            token: null,
            errorCode: state ? state.status : 'OAUTH_NOT_CONNECTED',
            error: (state && state.error) || 'Google Desktop OAuth session is not connected.'
          };
        }
        const data = state.data;
        if (typeof data.accessToken === 'string' && data.accessToken.trim() && Number.isFinite(data.expiresAt) && data.expiresAt > Date.now() + 60000) {
          return { token: data.accessToken.trim(), data };
        }
        if (typeof data.refreshToken === 'string' && data.refreshToken.trim()) {
          try {
            const refreshed = await refreshAccessToken(data.refreshToken.trim(), fetch);
            const expiresInSec = Number(refreshed.expires_in);
            const updated = {
              ...data,
              version: 1,
              authMode: 'google_oauth_desktop',
              accessToken: refreshed.access_token.trim(),
              refreshToken: typeof refreshed.refresh_token === 'string' && refreshed.refresh_token.trim()
                ? refreshed.refresh_token.trim()
                : data.refreshToken.trim(),
              expiresAt: Date.now() + ((Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec : 3600) * 1000),
              updatedAt: Date.now()
            };
            writeGoogleOAuthVault({ filePath: GOOGLE_OAUTH_FILE, safeStorage, payload: updated });
            return { token: updated.accessToken, data: updated };
          } catch (err) {
            return {
              token: null,
              errorCode: (err && err.code) || 'TOKEN_REFRESH_FAILED',
              error: sanitizeIntegrationErrorMessage(err)
            };
          }
        }
        return {
          token: null,
          errorCode: 'TOKEN_EXPIRED',
          error: 'Google OAuth session expired. Please sign in again.'
        };
      }

      function buildStrictYouTubeCookieHeader(cookies) {
        if (!Array.isArray(cookies) || cookies.length === 0) return null;
        const records = [];
        for (const c of cookies) {
          if (!c || typeof c !== 'object') continue;
          const domain = typeof c.domain === 'string' ? c.domain.trim().toLowerCase() : '';
          // Strictly accept youtube.com / .youtube.com only; never .google.com.
          if (domain !== 'youtube.com' && domain !== '.youtube.com') continue;
          if (typeof c.name !== 'string' || !c.name.trim() || typeof c.value !== 'string') continue;
          try {
            records.push(new BrowserCookieRecord({
              name: c.name,
              value: c.value,
              domain,
              path: c.path || '/',
              secure: c.secure === true,
              httpOnly: Boolean(c.httpOnly),
              expiry: c.expirationDate || c.expires || null,
              hostOnly: Boolean(c.hostOnly)
            }));
          } catch (_) {}
        }
        const targetHost = 'music.youtube.com';
        const cred = extractSapisidCredential(records, targetHost, '/getAccountSwitcherEndpoint');
        if (!cred) return null;
        const cookieHeader = buildCookieHeader(records, targetHost, '/');
        if (!cookieHeader || !cookieHeader.includes(`${cred.name}=${cred.value}`)) return null;
        return cookieHeader;
      }

      async function verifyAndPersistYtSession(cookieHeader) {
        if (!cookieHeader || typeof cookieHeader !== 'string' || !cookieHeader.trim()) {
          const err = new Error('Missing YouTube Music session cookie');
          err.code = 'MISSING_COOKIE';
          throw err;
        }
        if (!serverPort) {
          const err = new Error('YouTube Music backend service is unavailable');
          err.code = 'SERVER_UNAVAILABLE';
          throw err;
        }
        const res = await fetch(`http://127.0.0.1:${serverPort}/api/ytm/intercept-cookie`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cookie: cookieHeader }),
          signal: AbortSignal.timeout(15000)
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          if (res.status === 409 && body && body.pendingToken && Array.isArray(body.candidates)) {
            return {
              success: false,
              account: null,
              pendingToken: body.pendingToken,
              pendingCandidates: body.candidates,
              candidates: body.candidates,
              persisted: false
            };
          }
          const err = new Error((body && body.error) || `HTTP ${res.status}`);
          err.code = (body && body.code) || (res.status === 401 || res.status === 403 ? 'EXPIRED' : `HTTP_${res.status}`);
          err.httpStatus = res.status;
          throw err;
        }
        if (!body || !body.success || !body.account) {
          const err = new Error((body && body.error) || 'Unauthenticated YouTube Music profile');
          err.code = (body && body.code) || 'UNAUTHENTICATED';
          throw err;
        }
        try { if (fs.existsSync(YT_LOGOUT_FLAG)) fs.unlinkSync(YT_LOGOUT_FLAG); } catch (_) {}
        return {
          success: true,
          account: sanitizeYouTubeAccountSnapshot(body.account),
          pendingToken: null,
          pendingCandidates: [],
          candidates: [],
          persisted: true
        };
      }

      function isValidMainWindowIpcSender(event) {
        if (!event || !mainWindow || mainWindow.isDestroyed()) return false;
        const wc = mainWindow.webContents;
        if (!wc || wc.isDestroyed()) return false;
        if (event.sender !== wc) return false;
        const frame = event.senderFrame;
        if (!frame || frame !== wc.mainFrame) return false;
        return true;
      }

      function sanitizeSoundCloudErrorMessage(err) {
        const raw = err && err.message ? String(err.message) : 'SoundCloud request failed';
        return raw
          .replace(/(?:OAuth|Bearer)\s+\S+/gi, '[REDACTED]')
          .replace(/(?:access_token|refresh_token|oauth_token|client_secret)=[^&\s]+/gi, '[REDACTED]');
      }

      function sanitizeSoundCloudAccount(acc) {
        if (!acc || typeof acc !== 'object' || Array.isArray(acc)) return null;
        const id = acc.id !== undefined && acc.id !== null ? String(acc.id).trim() : null;
        const displayName = typeof acc.displayName === 'string' && acc.displayName.trim() ? acc.displayName.trim() : null;
        const username = typeof acc.username === 'string' && acc.username.trim() ? acc.username.trim() : null;
        const avatarUrl = typeof acc.avatarUrl === 'string' && acc.avatarUrl.startsWith('https://') ? acc.avatarUrl : null;
        return {
          id,
          username,
          handle: username,
          displayName,
          avatarUrl,
          expired: Boolean(acc.expired),
          lastVerifiedAt: Number.isFinite(acc.lastVerifiedAt) ? acc.lastVerifiedAt : null,
          isActive: Boolean(acc.isActive)
        };
      }

      function sanitizeSoundCloudStatus(status) {
        const s = status && typeof status === 'object' ? status : {};
        const acc = sanitizeSoundCloudAccount(s.account);
        const me = s.me && typeof s.me === 'object' && !Array.isArray(s.me)
          ? {
              id: s.me.id !== undefined && s.me.id !== null ? String(s.me.id).trim() : null,
              displayName: typeof s.me.displayName === 'string' && s.me.displayName.trim() ? s.me.displayName.trim() : null,
              username: typeof s.me.username === 'string' && s.me.username.trim() ? s.me.username.trim() : null,
              avatarUrl: typeof s.me.avatarUrl === 'string' && s.me.avatarUrl.startsWith('https://') ? s.me.avatarUrl : null
            }
          : null;
        const accounts = Array.isArray(s.accounts)
          ? s.accounts.map(sanitizeSoundCloudAccount).filter(Boolean)
          : [];
        const activeAccountId = typeof s.activeAccountId === 'string' && s.activeAccountId.trim()
          ? s.activeAccountId.trim()
          : (acc ? acc.id : null);
        return {
          provider: 'soundcloud',
          state: typeof s.state === 'string' ? s.state : 'NOT_CONNECTED',
          operationId: (typeof s.operationId === 'string' && s.operationId.trim()) || typeof s.operationId === 'number'
            ? s.operationId
            : null,
          connected: Boolean(s.connected),
          expired: Boolean(s.expired),
          activeAccountId,
          account: acc,
          me,
          accounts,
          lastVerifiedAt: Number.isFinite(s.lastVerifiedAt) ? s.lastVerifiedAt : null,
          inMemoryOnly: Boolean(s.inMemoryOnly),
          storageWarning: typeof s.storageWarning === 'string' ? s.storageWarning : null,
          errorCode: typeof s.errorCode === 'string' ? s.errorCode : null,
          message: typeof s.message === 'string' ? sanitizeSoundCloudErrorMessage({ message: s.message }) : null
        };
      }

      function sanitizeYouTubeAccountSnapshot(account) {
        if (!account || typeof account !== 'object' || Array.isArray(account)) return null;
        const id = account.id !== undefined && account.id !== null ? String(account.id) : null;
        const name = typeof account.name === 'string' && account.name.trim()
          ? account.name.trim()
          : (typeof account.displayName === 'string' && account.displayName.trim() ? account.displayName.trim() : null);
        const avatarUrl = typeof account.avatarUrl === 'string' && account.avatarUrl.startsWith('https://')
          ? account.avatarUrl
          : null;
        return {
          id,
          name,
          displayName: name,
          handle: typeof account.handle === 'string' ? account.handle : null,
          avatarUrl,
          pageId: typeof account.pageId === 'string' ? account.pageId : null,
          authUser: Number.isFinite(account.authUser) ? account.authUser : 0,
          identityType: typeof account.identityType === 'string' ? account.identityType : null
        };
      }

      function sanitizeIntegrationErrorMessage(err) {
        const raw = err && err.message ? String(err.message) : 'Integration request failed';
        return raw
          .replace(/(?:OAuth|Bearer)\s+\S+/gi, '[REDACTED]')
          .replace(/(?:SAPISID|__Secure-1PAPISID|__Secure-3PAPISID|SID|SSID|LOGIN_INFO|sp_dc|oauth_token|oauth_refresh_token|access_token|refresh_token|client_secret)=[^;\s&]+/gi, '[REDACTED]');
      }

      function attachYtmOAuthMeta(status) {
        if (!status || status.provider !== 'youtube') return status;
        const metaMatches = Boolean(
          latestYtmOAuthMeta &&
          status.operationId &&
          latestYtmOAuthMeta.operationId === status.operationId
        );
        const resolvedAuthMode = status.authMode || (metaMatches ? latestYtmOAuthMeta.authMode : null);
        const isTvOAuth = resolvedAuthMode === 'yt_tv_device_oauth';
        const isDesktopOAuth = resolvedAuthMode === 'google_oauth_desktop';
        if (!metaMatches && !isTvOAuth && !isDesktopOAuth) return status;
        const isActiveLogin = status.state === 'OPENING' || status.state === 'WAITING_FOR_USER' || status.state === 'VERIFYING';
        return {
          ...status,
          ...(isTvOAuth ? {
            authMode: 'yt_tv_device_oauth',
            capabilities: YTM_TV_OAUTH_CAPABILITIES,
            limitations: [...YTM_TV_OAUTH_LIMITATIONS]
          } : isDesktopOAuth ? {
            authMode: 'google_oauth_desktop',
            capabilities: YTM_OAUTH_CAPABILITIES,
            limitations: [...YTM_OAUTH_LIMITATIONS]
          } : {}),
          ...(metaMatches ? {
            ytmPhase: latestYtmOAuthMeta.ytmPhase,
            ytmStatusMessage: latestYtmOAuthMeta.message,
            diagnosticCategory: latestYtmOAuthMeta.diagnosticCategory || status.diagnosticCategory || null,
            ...(isActiveLogin && latestYtmOAuthMeta.userCode ? {
              userCode: latestYtmOAuthMeta.userCode,
              verificationUrl: latestYtmOAuthMeta.verificationUrl || 'https://www.youtube.com/activate'
            } : {})
          } : {})
        };
      }

      function emitIntegrationState(payload) {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const wc = mainWindow.webContents;
        if (!wc || wc.isDestroyed()) return;
        wc.send('integration:state', attachYtmOAuthMeta(payload));
      }

      function mapSpotifyStatusToAdapterResult(status) {
        const safe = sanitizeExternalSessionStatus(status);
        const activeAccount = safe.activeAccountId
          ? {
              id: safe.activeAccountId,
              displayName: safe.displayName || safe.activeAccountId,
              avatarUrl: safe.avatarUrl || null,
              expired: safe.state === 'EXPIRED'
            }
          : null;
        return {
          account: activeAccount,
          activeAccount,
          accounts: safe.accounts,
          persisted: safe.persisted === true
        };
      }

      function mapSoundCloudStatusToAdapterResult(status) {
        const safe = sanitizeSoundCloudStatus(status);
        const activeAccount = safe.account
          ? {
              id: safe.account.id,
              displayName: safe.account.displayName || safe.account.username || safe.account.id,
              handle: safe.account.username || null,
              avatarUrl: safe.account.avatarUrl || null,
              expired: safe.expired || safe.account.expired
            }
          : null;
        return {
          account: activeAccount,
          activeAccount,
          accounts: safe.accounts,
          persisted: safe.connected === true && safe.inMemoryOnly !== true
        };
      }

      const activeTvLibraryImports = new Map();

      function abortActiveTvLibraryImports() {
        for (const [reqId, controller] of activeTvLibraryImports.entries()) {
          try {
            if (controller && controller.signal && !controller.signal.aborted) {
              controller.abort();
            }
          } catch (_) {}
          activeTvLibraryImports.delete(reqId);
        }
      }

      async function executeYouTubeLogout() {
        abortActiveTvLibraryImports();
        if (tvSessionManager && typeof tvSessionManager.disconnect === 'function') {
          await tvSessionManager.disconnect().catch(() => {});
        }
        abortActiveTvLibraryImports();
        return await executeGoogleLogout({
          serverPort,
          fetchImpl: fetch,
          readOAuthData: readGoogleOAuthData,
          cleanLocalSession: async () => {
            abortActiveTvLibraryImports();
            fs.mkdirSync(path.dirname(YT_LOGOUT_FLAG), { recursive: true });
            fs.writeFileSync(YT_LOGOUT_FLAG, '1', 'utf8');
            if (!tvSessionManager) {
              removeTvOAuthVault(TV_OAUTH_FILE);
            }
            removeGoogleOAuthVault(GOOGLE_OAUTH_FILE);
            latestYtmOAuthMeta = null;
            if (typeof activeProfileId === 'undefined' || activeProfileId === DEFAULT_ID) {
              const legacyJar = path.join(DATA_DIR, 'yt-cookies.txt');
              if (fs.existsSync(legacyJar)) fs.unlinkSync(legacyJar);
            }
            mainTempCookieMgr.sweepStaleCookieJars();
            const partName = (typeof activeProfilePaths !== 'undefined' && activeProfilePaths && activeProfilePaths.storagePartition)
              ? activeProfilePaths.storagePartition
              : 'persist:eclipse-google';
            const s = session.fromPartition(partName);
            await s.clearStorageData();
          },
          revokeOAuthToken: async (token) => {
            await revokeToken(token, fetch);
          }
        });
      }

      function formatExternalListResult(result) {
        if (Array.isArray(result)) {
          return { success: true, items: result, albums: result, total: result.length };
        }
        return { success: true, ...(result && typeof result === 'object' ? result : {}) };
      }

      let externalVaultPath = activeProfilePaths.externalVaultJson;
      let externalQueryCachePath = activeProfilePaths.externalQueryCacheJson;

      function createProfileExternalServices(paths) {
        const ext = new ExternalSessionService({
          vaultPath: paths.externalVaultJson,
          queryCachePath: paths.externalQueryCacheJson,
          safeStorage,
          onStateChange: (status) => {
            const safe = sanitizeExternalSessionStatus(status);
            const slot = providerAuthService && providerAuthService.getStatus('spotify');
            const inActivePopup = Boolean(slot && ACTIVE_POPUP_STATES.has(slot.state));
            if (inActivePopup) return;
            if (safe.connected || safe.state === 'CONNECTED') {
              // Never bypass ProviderAuthService's operationId fence on out-of-band CONNECTED.
              if (!slot || slot.state === 'CANCELLED' || !safe.operationId || slot.operationId !== safe.operationId) {
                return;
              }
            }
            emitIntegrationState({
              provider: 'spotify',
              ...safe,
              account: safe.activeAccountId
                ? {
                    id: safe.activeAccountId,
                    displayName: safe.displayName || safe.activeAccountId,
                    avatarUrl: safe.avatarUrl || null,
                    expired: safe.state === 'EXPIRED'
                  }
                : null
            });
          }
        });
        const sc = new SoundCloudSessionService({
          vault: ext.getVault()
        });
        return { ext, sc };
      }

      {
        const initialExt = createProfileExternalServices(activeProfilePaths);
        externalSessionService = initialExt.ext;
        soundCloudSessionService = initialExt.sc;
      }

      const youtubeAdapter = {
        verifyAndPersist: async (creds, ctx) => {
          if (creds && creds.authMode === 'yt_tv_device_oauth') {
            const opId = ctx && typeof ctx.operationId === 'string' ? ctx.operationId : null;
            const tokens = creds.tokens;
            if (!tokens || typeof tokens.accessToken !== 'string' || !tokens.accessToken.trim()) {
              const err = new Error('YouTube TV authorization did not return a valid OAuth token.');
              err.code = 'OAUTH_TOKEN_MISSING';
              throw err;
            }
            const pushTvPhase = (ytmPhase, message, diagnosticCategory = null) => {
              if (opId) {
                latestYtmOAuthMeta = {
                  operationId: opId,
                  authMode: 'yt_tv_device_oauth',
                  ytmPhase,
                  message,
                  diagnosticCategory
                };
              }
              if (activeYtmOAuth && (!opId || activeYtmOAuth.operationId === opId) && typeof activeYtmOAuth.setPhase === 'function') {
                activeYtmOAuth.setPhase(ytmPhase, {
                  providerPhase: ytmPhase === 'FAILED' ? 'FAILED' : 'VERIFYING',
                  busy: ytmPhase !== 'FAILED',
                  failed: ytmPhase === 'FAILED',
                  userCode: null,
                  verificationUrl: null,
                  errorMessage: ytmPhase === 'FAILED' ? message : '',
                  diagnosticCategory
                });
              }
              if (providerAuthService) {
                const current = providerAuthService.getStatus('youtube');
                if (current && (!opId || current.operationId === opId)) {
                  emitIntegrationState(current);
                }
              }
            };
            try {
              pushTvPhase('verifying_account', 'Verifying YouTube account...');
              const sessionInit = await tvSessionManager.initializeWithCredentials({
                accessToken: tokens.accessToken,
                refreshToken: tokens.refreshToken,
                expiresAt: tokens.expiresAt,
                expiresIn: tokens.expiresIn,
                scope: tokens.scope || null,
                tokenType: tokens.tokenType || 'Bearer'
              }, { persist: true });
              const identity = sessionInit && sessionInit.account ? sessionInit.account : null;
              const safeAccount = sanitizeYouTubeAccountSnapshot({
                ...identity,
                name: identity?.displayName,
                identityType: 'yt_tv_device_oauth'
              });
              if (!safeAccount || !safeAccount.id) {
                const err = new Error('Could not verify your YouTube TV account identity.');
                err.code = 'NO_CHANNEL';
                throw err;
              }
              pushTvPhase('persisting', 'Saving encrypted session...');
              try { if (fs.existsSync(YT_LOGOUT_FLAG)) fs.unlinkSync(YT_LOGOUT_FLAG); } catch (_) {}
              return {
                success: true,
                authMode: 'yt_tv_device_oauth',
                account: safeAccount,
                persisted: true,
                capabilities: YTM_TV_OAUTH_CAPABILITIES,
                limitations: [...YTM_TV_OAUTH_LIMITATIONS]
              };
            } catch (err) {
              const diag = err && err.code === 'SECURE_STORAGE_UNAVAILABLE' ? 'VAULT_RECOVERY' : 'AUTH_FAILED';
              if (opId) {
                latestYtmOAuthMeta = {
                  operationId: opId,
                  authMode: 'yt_tv_device_oauth',
                  ytmPhase: 'FAILED',
                  message: sanitizeIntegrationErrorMessage(err),
                  diagnosticCategory: diag
                };
              }
              throw err;
            }
          }
          if (creds && creds.authMode === 'google_oauth_desktop') {
            const opId = ctx && typeof ctx.operationId === 'string' ? ctx.operationId : null;
            const tokens = creds.tokens;
            if (!tokens || typeof tokens.accessToken !== 'string' || !tokens.accessToken.trim()) {
              const err = new Error('Google authorization did not return a valid OAuth token.');
              err.code = 'OAUTH_TOKEN_MISSING';
              throw err;
            }
            const pushOAuthPhase = (ytmPhase, message, diagnosticCategory = null) => {
              if (opId) {
                latestYtmOAuthMeta = {
                  operationId: opId,
                  authMode: 'google_oauth_desktop',
                  ytmPhase,
                  message,
                  diagnosticCategory
                };
              }
              if (activeYtmOAuth && (!opId || activeYtmOAuth.operationId === opId) && typeof activeYtmOAuth.setPhase === 'function') {
                activeYtmOAuth.setPhase(ytmPhase, {
                  providerPhase: ytmPhase === 'FAILED' ? 'FAILED' : 'VERIFYING',
                  busy: ytmPhase !== 'FAILED',
                  failed: ytmPhase === 'FAILED',
                  errorMessage: ytmPhase === 'FAILED' ? message : '',
                  diagnosticCategory
                });
              }
              if (providerAuthService) {
                const current = providerAuthService.getStatus('youtube');
                if (current && (!opId || current.operationId === opId)) {
                  emitIntegrationState(current);
                }
              }
            };
            try {
              pushOAuthPhase('verifying_account', 'Verifying Google / YouTube account...');
              const identity = await fetchChannelIdentity(tokens.accessToken.trim(), fetch);
              const safeAccount = sanitizeYouTubeAccountSnapshot({
                ...identity,
                name: identity.displayName,
                identityType: 'google_oauth_desktop'
              });
              if (!safeAccount || !safeAccount.id) {
                const err = new Error('Could not verify your YouTube channel identity.');
                err.code = 'NO_CHANNEL';
                throw err;
              }
              pushOAuthPhase('persisting', 'Saving encrypted session...');
              writeGoogleOAuthVault({
                filePath: GOOGLE_OAUTH_FILE,
                safeStorage,
                payload: {
                  version: 1,
                  authMode: 'google_oauth_desktop',
                  accessToken: tokens.accessToken.trim(),
                  refreshToken: tokens.refreshToken || null,
                  expiresAt: Number.isFinite(tokens.expiresAt) ? tokens.expiresAt : null,
                  scope: tokens.scope || null,
                  tokenType: tokens.tokenType || 'Bearer',
                  account: safeAccount,
                  capabilities: YTM_OAUTH_CAPABILITIES,
                  limitations: [...YTM_OAUTH_LIMITATIONS],
                  updatedAt: Date.now()
                }
              });
              try { if (fs.existsSync(YT_LOGOUT_FLAG)) fs.unlinkSync(YT_LOGOUT_FLAG); } catch (_) {}
              return {
                success: true,
                authMode: 'google_oauth_desktop',
                account: safeAccount,
                persisted: true,
                capabilities: YTM_OAUTH_CAPABILITIES,
                limitations: [...YTM_OAUTH_LIMITATIONS]
              };
            } catch (err) {
              const diag = err && (err.code === 'YOUTUBE_SIGNUP_REQUIRED' || err.code === 'NO_CHANNEL')
                ? 'NO_YOUTUBE_CHANNEL'
                : (err && err.code === 'SECURE_STORAGE_UNAVAILABLE' ? 'VAULT_RECOVERY' : 'AUTH_FAILED');
              if (opId) {
                latestYtmOAuthMeta = {
                  operationId: opId,
                  authMode: 'google_oauth_desktop',
                  ytmPhase: 'FAILED',
                  message: sanitizeIntegrationErrorMessage(err),
                  diagnosticCategory: diag
                };
              }
              throw err;
            }
          }
          const cookieHeader = buildStrictYouTubeCookieHeader(creds && creds.cookies);
          if (!cookieHeader) {
            const err = new Error('Missing valid YouTube Music session cookies');
            err.code = 'MISSING_COOKIE';
            throw err;
          }
          return await verifyAndPersistYtSession(cookieHeader);
        },
        getStatus: async () => await queryYouTubeAuthStatus(),
        confirmCandidate: async (pendingToken, candidateIndex) => {
          if (!serverPort) {
            const err = new Error('YouTube Music backend service is unavailable');
            err.code = 'SERVER_UNAVAILABLE';
            throw err;
          }
          const res = await fetch(`http://127.0.0.1:${serverPort}/api/ytm/confirm-candidate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pendingToken, candidateIndex }),
            signal: AbortSignal.timeout(15000)
          });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data || !data.success || !data.account) {
            const err = new Error((data && data.error) || `HTTP ${res.status}`);
            err.code = (data && data.code) || `HTTP_${res.status}`;
            throw err;
          }
          try { if (fs.existsSync(YT_LOGOUT_FLAG)) fs.unlinkSync(YT_LOGOUT_FLAG); } catch (_) {}
          return {
            success: true,
            account: sanitizeYouTubeAccountSnapshot(data.account),
            persisted: true
          };
        },
        disconnect: async () => {
          const res = await executeYouTubeLogout();
          if (!res || res.success !== true) {
            const err = new Error((res && res.error) || 'Failed to disconnect YouTube Music account');
            err.code = 'DISCONNECT_FAILED';
            throw err;
          }
          return { accounts: [], activeAccount: null };
        }
      };

      const spotifyAdapter = {
        verifyAndPersist: async (creds, ctx) => {
          const status = await externalSessionService.verifyAndSaveWebSession({
            spDc: creds && creds.spDc,
            operationId: ctx && ctx.operationId,
            isCurrentOperation: () => {
              const slot = providerAuthService && providerAuthService.getStatus('spotify');
              return Boolean(slot && slot.state === 'VERIFYING' && ctx && ctx.operationId && slot.operationId === ctx.operationId);
            }
          });
          return mapSpotifyStatusToAdapterResult(status);
        },
        getStatus: () => sanitizeExternalSessionStatus(externalSessionService.getStatus()),
        switchAccount: (accountId) => mapSpotifyStatusToAdapterResult(externalSessionService.switchAccount(accountId)),
        removeAccount: (accountId) => {
          const status = externalSessionService.removeAccount(accountId);
          if (status && (status.success === false || status.state === 'ERROR')) {
            const err = new Error(status.error || status.storageWarning || 'Failed to remove Spotify account');
            err.code = status.errorCode || 'DISCONNECT_FAILED';
            throw err;
          }
          return mapSpotifyStatusToAdapterResult(status);
        },
        disconnect: (accountId) => {
          const status = accountId
            ? externalSessionService.removeAccount(accountId)
            : externalSessionService.disconnect();
          if (status && (status.success === false || status.state === 'ERROR')) {
            const err = new Error(status.error || status.storageWarning || 'Failed to disconnect Spotify account');
            err.code = status.errorCode || 'DISCONNECT_FAILED';
            throw err;
          }
          return mapSpotifyStatusToAdapterResult(status);
        }
      };

      const soundcloudAdapter = {
        verifyAndPersist: async (creds, ctx) => {
          const status = await soundCloudSessionService.verifyAndSaveSession({
            token: creds && (creds.token || creds.oauthToken),
            refresh: creds && (creds.refreshToken || creds.oauthRefreshToken),
            operationId: ctx && ctx.operationId,
            isCurrentOperation: (opId) => {
              const slot = providerAuthService && providerAuthService.getStatus('soundcloud');
              return Boolean(slot && slot.state === 'VERIFYING' && opId && slot.operationId === opId);
            }
          });
          // ProviderAuthService is the sole emitter of operationId-fenced CONNECTED state.
          return mapSoundCloudStatusToAdapterResult(status);
        },
        getStatus: () => sanitizeSoundCloudStatus(soundCloudSessionService.getStatus()),
        switchAccount: (accountId) => mapSoundCloudStatusToAdapterResult(soundCloudSessionService.switchAccount(accountId)),
        removeAccount: (accountId) => {
          const status = soundCloudSessionService.removeAccount(accountId);
          if (status && (status.success === false || status.state === 'FAILED' || (status.errorCode && status.state === 'EXPIRED' && !accountId))) {
            const err = new Error(status.error || status.message || status.storageWarning || 'Failed to remove SoundCloud account');
            err.code = status.errorCode || 'DISCONNECT_FAILED';
            throw err;
          }
          return mapSoundCloudStatusToAdapterResult(status);
        },
        disconnect: (accountId) => {
          const status = accountId
            ? soundCloudSessionService.removeAccount(accountId)
            : soundCloudSessionService.disconnect();
          if (status && (status.success === false || status.state === 'FAILED' || (!accountId && status.errorCode && (status.connected || status.activeAccountId)))) {
            const err = new Error(status.error || status.message || status.storageWarning || 'Failed to disconnect SoundCloud account');
            err.code = status.errorCode || 'DISCONNECT_FAILED';
            throw err;
          }
          return mapSoundCloudStatusToAdapterResult(status);
        }
      };

      function createProfileProviderAuthService() {
        return new ProviderAuthService({
        parentWindow: mainWindow,
        openPopup: (provider, popupOpts) => {
          const opts = popupOpts && typeof popupOpts === 'object' ? popupOpts : {};
          if (provider === 'youtube') {
            if (activeYtmOAuth && typeof activeYtmOAuth.dispose === 'function') {
              try { activeYtmOAuth.dispose(); } catch (_) {}
              activeYtmOAuth = null;
            }
            const opId = typeof opts.operationId === 'string' && opts.operationId.trim()
              ? opts.operationId.trim()
              : null;
            latestYtmOAuthMeta = opId
              ? {
                  operationId: opId,
                  authMode: 'yt_tv_device_oauth',
                  ytmPhase: 'requesting_code',
                  message: 'Requesting code...',
                  diagnosticCategory: null
                }
              : null;
            const handle = new YtmTvDeviceAuth({
              operationId: opId || undefined,
              parentWindow: mainWindow,
              shell,
              clipboard,
              ipcMain,
              BrowserWindow,
              fetchImpl: fetch,
              onPhase: (phase, info) => {
                if (info && typeof info === 'object') {
                  const infoOpId = typeof info.operationId === 'string' && info.operationId
                    ? info.operationId
                    : opId;
                  if (infoOpId) {
                    latestYtmOAuthMeta = {
                      operationId: infoOpId,
                      authMode: 'yt_tv_device_oauth',
                      ytmPhase: typeof info.ytmPhase === 'string' ? info.ytmPhase : null,
                      userCode: typeof info.userCode === 'string' ? info.userCode : null,
                      verificationUrl: typeof info.verificationUrl === 'string' ? info.verificationUrl : null,
                      message: typeof info.message === 'string' ? info.message : '',
                      diagnosticCategory: typeof info.diagnosticCategory === 'string' ? info.diagnosticCategory : null
                    };
                  }
                }
                if (typeof opts.onPhase === 'function') {
                  opts.onPhase(phase, info);
                }
                if (phase !== 'WAITING_FOR_USER' && phase !== 'NETWORK_BLOCKED' && providerAuthService) {
                  const current = providerAuthService.getStatus('youtube');
                  if (current && (!opId || current.operationId === opId)) {
                    emitIntegrationState(current);
                  }
                }
              },
              onRetry: () => {
                if (providerAuthService) {
                  setImmediate(() => {
                    providerAuthService.connect('youtube', { replaceExisting: true }).catch(() => {});
                  });
                }
              },
              onDispose: () => {
                if (activeYtmOAuth === handle) {
                  activeYtmOAuth = null;
                }
              }
            });
            activeYtmOAuth = handle;
            return handle;
          }
          return new SessionLoginWindow({
            provider,
            ...opts,
            parentWindow: mainWindow
          });
        },
        youtubeAdapter,
        spotifyAdapter,
        soundcloudAdapter,
        onStateChange: (status) => {
          emitIntegrationState(status);
        }
        });
      }

      providerAuthService = createProfileProviderAuthService();

      function rebindProfileServices(nextProfileId) {
        abortActiveTvLibraryImports();
        try {
          if (tvSessionManager && typeof tvSessionManager.dispose === 'function') tvSessionManager.dispose();
        } catch (_) {}
        try {
          if (activeYtmOAuth && typeof activeYtmOAuth.dispose === 'function') activeYtmOAuth.dispose();
          activeYtmOAuth = null;
        } catch (_) {}
        try {
          if (providerAuthService && typeof providerAuthService.dispose === 'function') providerAuthService.dispose();
        } catch (_) {}
        try {
          if (soundCloudSessionService && typeof soundCloudSessionService.dispose === 'function') soundCloudSessionService.dispose();
        } catch (_) {}
        try {
          if (syncVaultService && typeof syncVaultService.dispose === 'function') syncVaultService.dispose();
        } catch (_) {}
        latestYtmOAuthMeta = null;

        activeProfilePaths = getProfileVaultPaths({ userDataDir: app.getPath('userData'), dataDir: DATA_DIR }, nextProfileId);
        lastfmVault.clearPendingAuth();
        TV_OAUTH_FILE = activeProfilePaths.ytmTvOAuthEnc;
        YT_LOGOUT_FLAG = activeProfilePaths.ytLogoutFlag;
        GOOGLE_OAUTH_FILE = activeProfilePaths.googleOAuthEnc;
        externalVaultPath = activeProfilePaths.externalVaultJson;
        externalQueryCachePath = activeProfilePaths.externalQueryCacheJson;

        tvSessionManager = new YtmTvSessionManager({
          filePath: TV_OAUTH_FILE,
          safeStorage
        });
        const rebuiltExt = createProfileExternalServices(activeProfilePaths);
        externalSessionService = rebuiltExt.ext;
        soundCloudSessionService = rebuiltExt.sc;
        providerAuthService = createProfileProviderAuthService();
      }

      syncVaultService = new SyncVaultService({
        getProfilePaths: (pid) => getProfileVaultPaths({ userDataDir: app.getPath('userData'), dataDir: DATA_DIR }, pid),
        getProfileId: () => activeProfileId,
        safeStorage,
        isAppReady: () => Boolean(app && typeof app.isReady === 'function' ? app.isReady() : true),
        defaultDeviceName: `${os.hostname() || 'Eclipse'} (${process.platform})`
      });

      function registerSyncVaultIpc(channel, fn) {
        ipcMain.handle(channel, async (event, payload) => {
          if (!isValidMainWindowIpcSender(event)) {
            return { ok: false, success: false, reason: 'unauthorized_sender', error: 'UNAUTHORIZED_IPC_SENDER' };
          }
          try {
            return await fn(payload || {});
          } catch (err) {
            return {
              ok: false,
              success: false,
              reason: (err && err.code) || 'sync_vault_error',
              error: sanitizeIntegrationErrorMessage(err)
            };
          }
        });
      }

      registerSyncVaultIpc('sync:get-summary', () => syncVaultService.getSummary());
      registerSyncVaultIpc('sync:get-peer-auth-state', () => syncVaultService.getPeerAuthState());
      registerSyncVaultIpc('sync:ensure-identity', () => {
        syncVaultService.ensureIdentity();
        return syncVaultService.getSummary();
      });
      registerSyncVaultIpc('sync:update-config', (p) => syncVaultService.updateConfig(p));
      registerSyncVaultIpc('sync:create-group', (p) => syncVaultService.createGroup(p));
      registerSyncVaultIpc('sync:leave-group', () => syncVaultService.leaveGroup());
      registerSyncVaultIpc('sync:add-paired-device', (p) => syncVaultService.addPairedDevice(p));
      registerSyncVaultIpc('sync:remove-paired-device', (p) => syncVaultService.removePairedDevice(p.deviceId));
      registerSyncVaultIpc('sync:compute-proof', (p) => syncVaultService.computeProof(p));
      registerSyncVaultIpc('sync:verify-proof', (p) => syncVaultService.verifyProof(p));
      registerSyncVaultIpc('sync:create-pairing', () => syncVaultService.createPairingSession());
      registerSyncVaultIpc('sync:cancel-pairing', () => syncVaultService.cancelPairingSession());
      registerSyncVaultIpc('sync:issue-pairing-challenge', (p) => syncVaultService.issuePairingChallenge(p));
      registerSyncVaultIpc('sync:verify-pairing-challenge', (p) => syncVaultService.verifyPairingAndAccept(p));
      registerSyncVaultIpc('sync:prepare-join-proof', (p) => syncVaultService.prepareJoinProof(p));
      registerSyncVaultIpc('sync:accept-pairing', (p) => syncVaultService.acceptPairing(p));
      registerSyncVaultIpc('sync:consume-pending-link', () => {
        const code = pendingSyncLinkCode;
        pendingSyncLinkCode = null;
        return { ok: true, code };
      });

      ipcMain.handle('profiles:set-active', async (event, payload) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const nextProfileId = assertValidId(payload && typeof payload.profileId === 'string' ? payload.profileId.trim() : '');
          const baseSnapshot = (payload && payload.snapshot && typeof payload.snapshot === 'object' && !Array.isArray(payload.snapshot))
            ? payload.snapshot
            : (latestStorageSnapshot && typeof latestStorageSnapshot === 'object' ? latestStorageSnapshot : (readStorageDiskSync() || {}));

          const registered = listProfiles(baseSnapshot);
          if (!registered.some((p) => p.id === nextProfileId)) {
            return { success: false, code: 'PROFILE_NOT_FOUND', error: 'Profile not found' };
          }

          const gen = ++profileSwitchGeneration;
          const candidateSnapshot = Object.assign({}, baseSnapshot, { [PROFILE_ACTIVE_KEY]: nextProfileId });

          // Persist candidate snapshot BEFORE mutating authoritative in-memory state.
          const persisted = writeStorageDiskSync(candidateSnapshot);
          if (!persisted) {
            return { success: false, code: 'STORAGE_WRITE_FAILED', error: 'Failed to persist profile switch' };
          }

          if (storageFlushTimer) {
            clearTimeout(storageFlushTimer);
            storageFlushTimer = null;
          }
          latestStorageSnapshot = candidateSnapshot;
          activeProfileId = nextProfileId;
          storageDirty = false;

          try { discordRPC.clearPresence?.(); } catch (_) {}
          try { require('./lan-sync').stop?.(); } catch (_) {}

          rebindProfileServices(nextProfileId);
          await setServerActiveProfile(nextProfileId);
          if (gen !== profileSwitchGeneration) {
            return { success: false, code: 'SUPERSEDED', error: 'Profile switch superseded' };
          }

          if (!(payload && payload.reload === false) && mainWindow && !mainWindow.isDestroyed()) {
            setImmediate(() => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
              }
            });
          }
          return { success: true, profileId: nextProfileId, generation: gen };
        } catch (err) {
          return {
            success: false,
            code: (err && err.code) || 'PROFILE_SWITCH_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('lastfm:get-status', (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          return { success: true, status: lastfmVault.getPublicStatus(activeProfileId) };
        } catch (err) {
          return {
            success: false,
            code: (err && err.code) || 'LASTFM_STATUS_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('lastfm:save-credentials', (event, payload) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return { success: false, code: 'INVALID_CREDENTIALS', error: 'Invalid credentials payload' };
          }
          const status = lastfmVault.saveCredentials(activeProfileId, {
            apiKey: typeof payload.apiKey === 'string' ? payload.apiKey : '',
            apiSecret: typeof payload.apiSecret === 'string' ? payload.apiSecret : ''
          });
          return { success: true, status };
        } catch (err) {
          return {
            success: false,
            code: (err && err.code) || 'LASTFM_SAVE_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('lastfm:clear-session', (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const status = lastfmVault.clearSession(activeProfileId);
          return { success: true, status };
        } catch (err) {
          return {
            success: false,
            code: (err && err.code) || 'LASTFM_CLEAR_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('lastfm:clear-credentials', (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const status = lastfmVault.clearCredentials(activeProfileId);
          return { success: true, status };
        } catch (err) {
          return {
            success: false,
            code: (err && err.code) || 'LASTFM_CLEAR_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('profiles:delete-data', async (event, payload) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const targetId = assertValidId(payload && typeof payload.profileId === 'string' ? payload.profileId.trim() : '');
          if (targetId === DEFAULT_ID) {
            return { success: false, code: 'PROTECTED_PROFILE', error: 'Cannot delete the default profile' };
          }
          if (targetId === activeProfileId) {
            return { success: false, code: 'ACTIVE_PROFILE', error: 'Cannot delete the active profile' };
          }
          lastfmVault.clearPendingAuth(targetId);
          const deletedDb = getLibraryDb().deleteProfileData(targetId);
          const removedDirs = removeProfileVaultDirs({ userDataDir: app.getPath('userData'), dataDir: DATA_DIR }, targetId);
          try {
            const pSess = session.fromPartition(`persist:eclipse-google-${targetId}`);
            if (pSess) await pSess.clearStorageData();
          } catch (_) {}
          return { success: true, profileId: targetId, deletedDb, removedDirs };
        } catch (err) {
          return {
            success: false,
            code: (err && err.code) || 'PROFILE_DELETE_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('profiles:export-backup', async (event, payload) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
          const rawName = payload && typeof payload.fileName === 'string' ? payload.fileName.replace(/[^a-zA-Z0-9._-]/g, '_') : 'eclipse-profile-backup.json';
          const defaultName = rawName.endsWith('.json') ? rawName : `${rawName}.json`;
          const serialized = typeof payload?.content === 'string' ? payload.content : JSON.stringify(payload?.backup || {}, null, 2);
          if (Buffer.byteLength(serialized, 'utf8') > BACKUP_MAX_BYTES) {
            return { success: false, code: 'BACKUP_TOO_LARGE', error: 'Profile backup exceeds 8 MB limit' };
          }
          const validated = validateProfileBackup(serialized);
          if (!validated.ok) {
            return { success: false, code: validated.code, error: validated.error };
          }
          const r = await dialog.showSaveDialog(win, {
            title: 'Export Eclipse profile backup',
            defaultPath: defaultName,
            filters: [{ name: 'Eclipse Profile Backup (.json)', extensions: ['json'] }]
          });
          if (r.canceled || !r.filePath) return { canceled: true };
          await fs.promises.writeFile(r.filePath, JSON.stringify(validated.backup, null, 2), 'utf8');
          return { success: true, filePath: r.filePath };
        } catch (err) {
          return { success: false, error: err.message };
        }
      });

      ipcMain.handle('profiles:import-backup', async (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
          const r = await dialog.showOpenDialog(win, {
            title: 'Import Eclipse profile backup',
            properties: ['openFile'],
            filters: [{ name: 'Eclipse Profile Backup (.json)', extensions: ['json'] }]
          });
          if (r.canceled || !r.filePaths || !r.filePaths.length) return { canceled: true };
          const filePath = r.filePaths[0];
          const stat = await fs.promises.stat(filePath);
          if (stat.size > BACKUP_MAX_BYTES) {
            return { success: false, code: 'BACKUP_TOO_LARGE', error: 'Backup file exceeds 8 MB limit' };
          }
          const raw = await fs.promises.readFile(filePath, 'utf8');
          const validated = validateProfileBackup(raw);
          if (!validated.ok) {
            return { success: false, code: validated.code, error: validated.error };
          }
          return { success: true, backup: validated.backup, strippedKeys: validated.strippedKeys, filePath };
        } catch (err) {
          return { success: false, error: err.message };
        }
      });

      const ACTIVE_POPUP_STATES = new Set(['OPENING', 'WAITING_FOR_USER', 'VERIFYING', 'NETWORK_BLOCKED']);

      async function getUnifiedProviderStatus(provider) {
        const cleanProvider = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
        const popupStatus = providerAuthService.getStatus(cleanProvider);
        if (ACTIVE_POPUP_STATES.has(popupStatus.state) || popupStatus.pendingBrandAccounts) {
          return cleanProvider === 'youtube' ? attachYtmOAuthMeta(popupStatus) : popupStatus;
        }
        const hasTerminalPopupOutcome = popupStatus.state === 'CANCELLED' || popupStatus.state === 'FAILED';
        if (cleanProvider === 'youtube') {
          const yt = await queryYouTubeAuthStatus();
          const safeAccount = sanitizeYouTubeAccountSnapshot(yt.ytmAccount);
          const ytStorageErr = yt.status === 'SECURE_STORAGE_UNAVAILABLE' ||
            yt.status === 'MASTER_KEY_RECOVERY_REQUIRED' ||
            yt.status === 'CORRUPTED_OR_RECOVERY_REQUIRED' ||
            yt.status === 'CORRUPTED_VAULT' ||
            yt.status === 'PERSIST_FAILED';
          const resolvedCode = typeof yt.code === 'string'
            ? yt.code
            : (ytStorageErr ? yt.status : popupStatus.errorCode);
          const resolvedDiagnosticCategory = typeof yt.diagnosticCategory === 'string'
            ? yt.diagnosticCategory
            : (yt.status === 'MASTER_KEY_RECOVERY_REQUIRED' ? 'VAULT_RECOVERY' : null);
          const base = {
            ...popupStatus,
            provider: 'youtube',
            state: yt.ytmConnected ? 'CONNECTED' : (ytStorageErr ? 'FAILED' : popupStatus.state),
            connected: Boolean(yt.ytmConnected),
            loggedIn: Boolean(yt.loggedIn),
            ytmConnected: Boolean(yt.ytmConnected),
            ytmAccount: safeAccount,
            account: safeAccount,
            accounts: safeAccount ? [safeAccount] : popupStatus.accounts,
            status: typeof yt.status === 'string' ? yt.status : 'READY_SIGNED_OUT',
            code: typeof yt.code === 'string' ? yt.code : (ytStorageErr ? yt.status : null),
            error: typeof yt.error === 'string' ? yt.error : null,
            errorCode: resolvedCode || null,
            errorMessage: typeof yt.error === 'string' ? yt.error : popupStatus.errorMessage,
            recoveryRequired: Boolean(yt.recoveryRequired || yt.status === 'MASTER_KEY_RECOVERY_REQUIRED'),
            diagnosticCategory: resolvedDiagnosticCategory,
            authMode: typeof yt.authMode === 'string' ? yt.authMode : null,
            capabilities: yt.capabilities || null,
            limitations: Array.isArray(yt.limitations) ? yt.limitations : [],
            googleDataOAuth: { hasRefreshToken: Boolean(yt.googleDataOAuth && yt.googleDataOAuth.hasRefreshToken) }
          };
          return attachYtmOAuthMeta(base);
        }
        if (cleanProvider === 'spotify') {
          const sp = sanitizeExternalSessionStatus(externalSessionService.getStatus());
          if (hasTerminalPopupOutcome && !sp.connected && !sp.activeAccountId) {
            return popupStatus;
          }
          const spAccount = sp.activeAccountId
            ? {
                id: sp.activeAccountId,
                displayName: sp.displayName || sp.activeAccountId,
                avatarUrl: sp.avatarUrl || null,
                expired: sp.state === 'EXPIRED'
              }
            : null;
          return {
            ...popupStatus,
            ...sp,
            provider: 'spotify',
            account: spAccount,
            connected: Boolean(sp.connected)
          };
        }
        if (cleanProvider === 'soundcloud') {
          const sc = sanitizeSoundCloudStatus(soundCloudSessionService.getStatus());
          if (hasTerminalPopupOutcome && !sc.connected && !sc.activeAccountId) {
            return popupStatus;
          }
          return {
            ...popupStatus,
            ...sc,
            provider: 'soundcloud',
            connected: Boolean(sc.connected)
          };
        }
        return popupStatus;
      }

      ipcMain.handle('integration:connect', async (event, payload) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return { success: false, code: 'INVALID_ARGUMENT', error: 'Invalid connect payload' };
          }
          const provider = typeof payload.provider === 'string' ? payload.provider.trim().toLowerCase() : '';
          const operationId = typeof payload.operationId === 'string' && payload.operationId.trim()
            ? payload.operationId.trim()
            : undefined;
          const result = await providerAuthService.connect(provider, operationId ? { operationId } : {});
          return { success: Boolean(result && result.connected), ...result };
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'CONNECT_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('integration:cancel', async (event, payload) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return { success: false, code: 'INVALID_ARGUMENT', error: 'Invalid cancel payload' };
          }
          const provider = typeof payload.provider === 'string' ? payload.provider.trim().toLowerCase() : '';
          const operationId = typeof payload.operationId === 'string' && payload.operationId.trim()
            ? payload.operationId.trim()
            : undefined;
          const result = providerAuthService.cancel(provider, operationId);
          return { success: true, ...result };
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'CANCEL_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('integration:disconnect', async (event, payload) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return { success: false, code: 'INVALID_ARGUMENT', error: 'Invalid disconnect payload' };
          }
          const provider = typeof payload.provider === 'string' ? payload.provider.trim().toLowerCase() : '';
          const accountId = typeof payload.accountId === 'string' && payload.accountId.trim()
            ? payload.accountId.trim()
            : null;
          const status = await providerAuthService.disconnect(provider, accountId);
          return { success: true, status };
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'DISCONNECT_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('integration:switch-account', async (event, payload) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return { success: false, code: 'INVALID_ARGUMENT', error: 'Invalid switch-account payload' };
          }
          const provider = typeof payload.provider === 'string' ? payload.provider.trim().toLowerCase() : '';
          const accountId = typeof payload.accountId === 'string' ? payload.accountId.trim() : '';
          if (!accountId) {
            return { success: false, code: 'INVALID_ARGUMENT', error: 'Invalid accountId parameter' };
          }
          const status = await providerAuthService.switchAccount(provider, accountId);
          return { success: true, status };
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'SWITCH_ACCOUNT_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('integration:confirm-candidate', async (event, payload) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return { success: false, code: 'INVALID_ARGUMENT', error: 'Invalid confirm-candidate payload' };
          }
          const pendingToken = typeof payload.pendingToken === 'string' ? payload.pendingToken.trim() : '';
          const candidateIndex = payload.candidateIndex;
          if (!pendingToken) {
            return { success: false, code: 'INVALID_ARGUMENT', error: 'Invalid pendingToken parameter' };
          }
          if (!Number.isInteger(candidateIndex) || candidateIndex < 0) {
            return { success: false, code: 'INVALID_ARGUMENT', error: 'Invalid candidateIndex parameter' };
          }
          const result = await providerAuthService.confirmCandidate(pendingToken, candidateIndex);
          return {
            success: Boolean(result && result.confirmed),
            ...result,
            account: result && result.status ? result.status.account : null
          };
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'CONFIRM_CANDIDATE_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('integration:get-status', async (event, provider) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const status = await getUnifiedProviderStatus(provider);
          return { success: true, ...status, status };
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'INVALID_ARGUMENT',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('external-session:get-status', async (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        const status = sanitizeExternalSessionStatus(externalSessionService.getStatus());
        return { success: true, ...status, status };
      });

      ipcMain.handle('external-session:logout', async (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          await providerAuthService.disconnect('spotify');
          const status = sanitizeExternalSessionStatus(externalSessionService.getStatus());
          return { success: true, status };
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'DISCONNECT_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('external-session:get-profile', async (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const profile = await externalSessionService.getProfile();
          return { success: true, profile };
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'UPSTREAM_ERROR',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('external-session:get-playlists', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const result = await externalSessionService.getPlaylists({
            limit: opts && opts.limit,
            offset: opts && opts.offset
          });
          return formatExternalListResult(result);
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'UPSTREAM_ERROR',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('external-session:get-liked-tracks', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const result = await externalSessionService.getLikedTracks({
            limit: opts && opts.limit,
            offset: opts && opts.offset
          });
          return formatExternalListResult(result);
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'UPSTREAM_ERROR',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('external-session:get-saved-albums', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const result = await externalSessionService.getSavedAlbums({
            limit: opts && opts.limit,
            offset: opts && opts.offset
          });
          return formatExternalListResult(result);
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'UPSTREAM_ERROR',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('external-session:get-playlist-items', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        const playlistId = opts && typeof opts.playlistId === 'string' ? opts.playlistId.trim() : '';
        if (!playlistId) {
          return { success: false, code: 'INVALID_ARGUMENT', error: 'Missing playlistId' };
        }
        try {
          const result = await externalSessionService.getPlaylistItems(playlistId, {
            limit: opts.limit,
            offset: opts.offset
          });
          return formatExternalListResult(result);
        } catch (err) {
          return {
            success: false,
            code: err && err.code ? err.code : 'UPSTREAM_ERROR',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      });

      ipcMain.handle('soundcloud:get-status', async (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        const status = sanitizeSoundCloudStatus(soundCloudSessionService.getStatus());
        return { success: true, ...status };
      });

      ipcMain.handle('soundcloud:disconnect', async (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          await providerAuthService.disconnect('soundcloud');
          const status = sanitizeSoundCloudStatus(soundCloudSessionService.getStatus());
          return { success: true, ...status };
        } catch (err) {
          const currentStatus = sanitizeSoundCloudStatus(soundCloudSessionService.getStatus());
          return {
            success: false,
            ...currentStatus,
            code: err && err.code ? err.code : 'DISCONNECT_FAILED',
            error: sanitizeSoundCloudErrorMessage(err)
          };
        }
      });

      function pickSoundCloudListOpts(opts) {
        if (!opts || typeof opts !== 'object') return {};
        const picked = {};
        if (typeof opts.accountId === 'string' && opts.accountId.trim()) picked.accountId = opts.accountId.trim();
        if (Number.isFinite(opts.maxItems)) picked.maxItems = opts.maxItems;
        if (Number.isFinite(opts.pageSize)) picked.pageSize = opts.pageSize;
        if (typeof opts.nextHref === 'string' && opts.nextHref.trim()) picked.nextHref = opts.nextHref.trim();
        if (Number.isFinite(opts.timeoutMs)) picked.timeoutMs = opts.timeoutMs;
        return picked;
      }

      function formatSoundCloudListResult(result) {
        if (Array.isArray(result)) {
          return { success: true, items: result, collection: result };
        }
        return { success: true, ...(result && typeof result === 'object' ? result : {}) };
      }

      function formatSoundCloudListError(err) {
        return {
          success: false,
          code: err && err.code ? err.code : 'UPSTREAM_ERROR',
          status: err && err.status ? err.status : undefined,
          reason: err && err.reason ? err.reason : undefined,
          retryAfterMs: err && Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : undefined,
          error: sanitizeSoundCloudErrorMessage(err)
        };
      }

      ipcMain.handle('soundcloud:get-liked-tracks', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const result = await soundCloudSessionService.getLikedTracks(pickSoundCloudListOpts(opts));
          return formatSoundCloudListResult(result);
        } catch (err) {
          return formatSoundCloudListError(err);
        }
      });

      ipcMain.handle('soundcloud:get-liked-playlists', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const result = await soundCloudSessionService.getLikedPlaylists(pickSoundCloudListOpts(opts));
          return formatSoundCloudListResult(result);
        } catch (err) {
          return formatSoundCloudListError(err);
        }
      });

      ipcMain.handle('soundcloud:get-user-albums', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const result = await soundCloudSessionService.getUserAlbums(pickSoundCloudListOpts(opts));
          return formatSoundCloudListResult(result);
        } catch (err) {
          return formatSoundCloudListError(err);
        }
      });

      ipcMain.handle('soundcloud:get-user-uploads', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          if (typeof soundCloudSessionService.getUserUploads !== 'function') {
            return {
              success: false,
              code: 'NOT_SUPPORTED',
              error: 'SoundCloud user uploads are not available in web session mode'
            };
          }
          const result = await soundCloudSessionService.getUserUploads(pickSoundCloudListOpts(opts));
          return formatSoundCloudListResult(result);
        } catch (err) {
          return formatSoundCloudListError(err);
        }
      });

      ipcMain.handle('soundcloud:get-user-playlists', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const result = typeof soundCloudSessionService.getUserPlaylists === 'function'
            ? await soundCloudSessionService.getUserPlaylists(pickSoundCloudListOpts(opts))
            : await soundCloudSessionService.getLikedPlaylists(pickSoundCloudListOpts(opts));
          return formatSoundCloudListResult(result);
        } catch (err) {
          return formatSoundCloudListError(err);
        }
      });

      ipcMain.handle('soundcloud:get-play-history', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        try {
          const result = await soundCloudSessionService.getPlayHistory(pickSoundCloudListOpts(opts));
          return formatSoundCloudListResult(result);
        } catch (err) {
          return formatSoundCloudListError(err);
        }
      });

      ipcMain.handle('soundcloud:get-playlist-items', async (event, opts = {}) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        const playlistId = opts && typeof opts === 'object' && opts.playlistId !== undefined && opts.playlistId !== null
          ? String(opts.playlistId).trim()
          : '';
        if (!playlistId) {
          return { success: false, code: 'INVALID_ARGUMENT', error: 'Missing playlistId' };
        }
        try {
          const result = await soundCloudSessionService.getPlaylistItems(playlistId, pickSoundCloudListOpts(opts));
          return formatSoundCloudListResult(result);
        } catch (err) {
          return formatSoundCloudListError(err);
        }
      });

      async function queryYouTubeAuthStatus() {
        try {
          const oauthVault = getGoogleOAuthVaultState();
          const auth = oauthVault && oauthVault.status === 'OK' ? oauthVault.data : null;
          const googleDataOAuth = {
            hasRefreshToken: !!(auth && typeof auth.refreshToken === 'string' && auth.refreshToken.trim())
          };

          // YouTube Music cookie session status is strictly verified via backend /api/ytm/auth-status.
          // Never collapse legacy vault recovery errors into READY_SIGNED_OUT.
          let ytmConnected = false;
          let ytmAccount = null;
          let status = 'READY_SIGNED_OUT';
          let code = null;
          let error = null;
          let diagnosticCategory = null;
          let recoveryRequired = false;
          let authMode = null;
          let capabilities = null;
          let limitations = [];
          let authStatus = null;

          if (serverPort) {
            try {
              const aRes = await fetch(`http://127.0.0.1:${serverPort}/api/ytm/auth-status`, { signal: AbortSignal.timeout(3000) });
              if (aRes.ok) {
                authStatus = await aRes.json();
                if (authStatus && typeof authStatus.status === 'string') {
                  status = authStatus.status;
                }
                code = (authStatus && typeof authStatus.code === 'string') ? authStatus.code : null;
                error = (authStatus && typeof authStatus.error === 'string') ? authStatus.error : null;
                diagnosticCategory = (authStatus && typeof authStatus.diagnosticCategory === 'string')
                  ? authStatus.diagnosticCategory
                  : null;
                recoveryRequired = Boolean(authStatus && authStatus.recoveryRequired);

                if (status === 'READY_CONNECTED') {
                  ytmConnected = true;
                  try {
                    const sRes = await fetch(`http://127.0.0.1:${serverPort}/api/ytm/accounts`, { signal: AbortSignal.timeout(3000) });
                    if (sRes.ok) {
                      const sData = await sRes.json();
                      if (sData && sData.activeAccount && sData.activeAccount.id && sData.activeAccount.id !== 'unknown') {
                        ytmAccount = sData.activeAccount;
                        authMode = 'cookie_session';
                        // If backend has verified active account, clear stale logout flag
                        try { if (fs.existsSync(YT_LOGOUT_FLAG)) fs.unlinkSync(YT_LOGOUT_FLAG); } catch (_) {}
                      }
                    }
                  } catch (_) {}
                } else if (
                  status === 'LOADING' ||
                  status === 'SECURE_STORAGE_UNAVAILABLE' ||
                  status === 'MASTER_KEY_RECOVERY_REQUIRED' ||
                  status === 'CORRUPTED_OR_RECOVERY_REQUIRED' ||
                  status === 'CORRUPTED_VAULT'
                ) {
                  ytmConnected = false;
                  ytmAccount = null;
                }
              }
            } catch (_) {
              // If backend check threw network error, respect logout flag if present; otherwise LOADING so renderer retries
              if (fs.existsSync(YT_LOGOUT_FLAG)) {
                ytmConnected = false;
                ytmAccount = null;
                status = 'READY_SIGNED_OUT';
              } else {
                status = 'LOADING';
              }
            }
          } else if (!fs.existsSync(YT_LOGOUT_FLAG)) {
            status = 'LOADING';
          }

          // When no legacy cookie session is active and no legacy vault recovery error is active,
          // surface a verified Desktop OAuth session stored in google-oauth.enc.
          const hasLegacyVaultErr =
            status === 'SECURE_STORAGE_UNAVAILABLE' ||
            status === 'MASTER_KEY_RECOVERY_REQUIRED' ||
            status === 'CORRUPTED_OR_RECOVERY_REQUIRED' ||
            status === 'CORRUPTED_VAULT';
          if (!ytmConnected && !hasLegacyVaultErr && !fs.existsSync(YT_LOGOUT_FLAG)) {
            const tvStatus = tvSessionManager
              ? await tvSessionManager.getVerifiedStatus()
              : { connected: false, status: 'SIGNED_OUT' };
            if (tvStatus && tvStatus.connected && tvStatus.account && tvStatus.account.id && tvStatus.account.id !== 'unknown') {
              ytmConnected = true;
              ytmAccount = sanitizeYouTubeAccountSnapshot(tvStatus.account);
              status = 'READY_CONNECTED';
              code = null;
              error = null;
              diagnosticCategory = null;
              recoveryRequired = false;
              authMode = 'yt_tv_device_oauth';
              capabilities = YTM_TV_OAUTH_CAPABILITIES;
              limitations = [...YTM_TV_OAUTH_LIMITATIONS];
            } else if (tvStatus && (
              tvStatus.status === 'CORRUPTED_VAULT'
              || tvStatus.status === 'SECURE_STORAGE_UNAVAILABLE'
              || tvStatus.status === 'PERSIST_FAILED'
              || tvStatus.status === 'EXPIRED'
              || tvStatus.status === 'TRANSIENT_ERROR'
              || tvStatus.status === 'RATE_LIMITED'
              || tvStatus.status === 'ACCOUNT_VERIFY_FAILED'
              || tvStatus.status === 'ACCOUNT_PROFILE_UNAVAILABLE'
            )) {
              status = tvStatus.status;
              code = tvStatus.code || tvStatus.status;
              error = tvStatus.error || 'Unable to verify YouTube TV session.';
              diagnosticCategory = tvStatus.diagnosticCategory || 'AUTH_FAILED';
              recoveryRequired = Boolean(tvStatus.recoveryRequired);
              authMode = 'yt_tv_device_oauth';
            } else if (auth && auth.authMode === 'google_oauth_desktop' && auth.account && auth.account.id && auth.account.id !== 'unknown') {
              ytmConnected = true;
              ytmAccount = sanitizeYouTubeAccountSnapshot(auth.account);
              status = 'READY_CONNECTED';
              code = null;
              error = null;
              diagnosticCategory = null;
              recoveryRequired = false;
              authMode = 'google_oauth_desktop';
              capabilities = YTM_OAUTH_CAPABILITIES;
              limitations = [...YTM_OAUTH_LIMITATIONS];
            } else if (oauthVault && (oauthVault.status === 'CORRUPTED_VAULT' || oauthVault.status === 'SECURE_STORAGE_UNAVAILABLE')) {
              status = oauthVault.status;
              code = oauthVault.status;
              error = oauthVault.error || 'Unable to unlock google-oauth.enc.';
              diagnosticCategory = 'VAULT_RECOVERY';
              recoveryRequired = oauthVault.status === 'CORRUPTED_VAULT';
            }
          }

          // loggedIn is an alias of ytmConnected for backward compatibility
          return {
            loggedIn: ytmConnected,
            ytmConnected,
            ytmAccount,
            account: ytmAccount,
            status,
            code,
            error,
            diagnosticCategory,
            recoveryRequired,
            authMode,
            capabilities,
            limitations,
            authStatus,
            googleDataOAuth
          };
        } catch (e) {
          return {
            loggedIn: false,
            ytmConnected: false,
            ytmAccount: null,
            account: null,
            status: 'READY_SIGNED_OUT',
            code: null,
            error: null,
            diagnosticCategory: null,
            recoveryRequired: false,
            authMode: null,
            capabilities: null,
            limitations: [],
            authStatus: null,
            googleDataOAuth: { hasRefreshToken: false }
          };
        }
      }

      ipcMain.handle('integration:get-all-statuses', async (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        const [youtube, spotify, soundcloud] = await Promise.all([
          getUnifiedProviderStatus('youtube'),
          getUnifiedProviderStatus('spotify'),
          getUnifiedProviderStatus('soundcloud')
        ]);
        return { youtube, spotify, soundcloud };
      });

      ipcMain.handle('google-auth-status', async (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        return await queryYouTubeAuthStatus();
      });

      ipcMain.handle('google-account-info', async (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        if (!serverPort) return null;
        try {
          const res = await fetch(`http://127.0.0.1:${serverPort}/api/youtube-account-info`, {
            signal: AbortSignal.timeout(5000)
          });
          if (!res.ok) return null;
          const data = await res.json();
          return (data && data.user) ? data.user : null;
        } catch (_) {
          return null;
        }
      });

      ipcMain.handle('google-logout', async (event) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        const logoutResult = await executeYouTubeLogout();
        try {
          if (providerAuthService) {
            const slot = providerAuthService.getStatus('youtube');
            if (slot && (slot.connected || slot.pendingBrandAccounts || ACTIVE_POPUP_STATES.has(slot.state))) {
              if (slot.operationId) providerAuthService.cancel('youtube', slot.operationId);
            }
          }
        } catch (_) {}
        try {
          emitIntegrationState(await getUnifiedProviderStatus('youtube'));
        } catch (_) {}
        return logoutResult;
      });

      ipcMain.handle('cancel-library-sync', async (event, requestId) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        if (!requestId) return { success: false, cancelled: false };
        const tvController = activeTvLibraryImports.get(requestId);
        if (tvController) {
          tvController.abort();
          activeTvLibraryImports.delete(requestId);
          return { success: true, cancelled: true, requestId };
        }
        if (!serverPort) return { success: false, cancelled: false };
        try {
          const res = await fetch(`http://127.0.0.1:${serverPort}/api/ytm/library-cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId }),
            signal: AbortSignal.timeout(5000)
          });
          return await res.json();
        } catch (err) {
          return { success: false, cancelled: false, error: err.message };
        }
      });

      async function runGoogleOAuthLibraryImport({ doLikes, doPlaylists, doAlbums }) {
        const tokenState = await getValidGoogleOAuthAccessToken();
        if (!tokenState || !tokenState.token) {
          return {
            success: false,
            authMode: 'google_oauth_desktop',
            status: 401,
            httpStatus: 401,
            errorCode: (tokenState && tokenState.errorCode) || 'TOKEN_EXPIRED',
            error: (tokenState && tokenState.error) || 'Google OAuth session expired. Please sign in again.'
          };
        }
        try {
          const lib = await fetchYouTubeLibrary(tokenState.token, {
            platform: 'ytmusic',
            doLikes,
            doPlaylists
          }, fetch);
          const warnings = doAlbums
            ? ['Saved albums are unavailable via Google Desktop OAuth.', ...YTM_OAUTH_LIMITATIONS]
            : [...YTM_OAUTH_LIMITATIONS];
          return {
            success: true,
            authMode: 'google_oauth_desktop',
            partial: true,
            liked: lib.likedTracks,
            likes: lib.likedTracks,
            playlists: lib.playlists,
            albums: [],
            savedAlbums: [],
            likedTracksLimit: 1000,
            capabilities: YTM_OAUTH_CAPABILITIES,
            warnings
          };
        } catch (err) {
          return {
            success: false,
            authMode: 'google_oauth_desktop',
            status: (err && err.httpStatus) || 502,
            httpStatus: (err && err.httpStatus) || 502,
            errorCode: (err && err.code) || 'OAUTH_LIBRARY_FETCH_FAILED',
            error: sanitizeIntegrationErrorMessage(err)
          };
        }
      }

      ipcMain.handle('google-import-library', async (event, opts) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        const doLikes = !opts || opts.doLikes !== false;
        const doPlaylists = !opts || opts.doPlaylists !== false;
        const doAlbums = !opts || opts.doAlbums !== false;
        const includePlaylistTracks = Boolean(opts && opts.includePlaylistTracks === true);
        const expectedAccountId = (opts && (opts.expectedAccountId || opts.accountId)) || null;
        const requestId = (opts && opts.requestId) || null;

        const hasActiveOAuthDesktop = () => {
          if (fs.existsSync(YT_LOGOUT_FLAG)) return false;
          const v = getGoogleOAuthVaultState();
          return Boolean(v && v.status === 'OK' && v.data && v.data.authMode === 'google_oauth_desktop');
        };
        const hasActiveTvOAuth = () => {
          if (fs.existsSync(YT_LOGOUT_FLAG)) return false;
          const tvLast = tvSessionManager && tvSessionManager._lastStatus ? tvSessionManager._lastStatus.status : null;
          if (
            tvLast === 'PERSIST_FAILED'
            || tvLast === 'CORRUPTED_VAULT'
            || tvLast === 'SECURE_STORAGE_UNAVAILABLE'
            || tvLast === 'EXPIRED'
            || tvLast === 'TRANSIENT_ERROR'
            || tvLast === 'RATE_LIMITED'
          ) {
            return true;
          }
          const v = getTvOAuthVaultState();
          if (!v || v.status === 'MISSING') return false;
          if (v.status === 'CORRUPTED_VAULT' || v.status === 'SECURE_STORAGE_UNAVAILABLE') return true;
          return Boolean(v.status === 'OK' && v.data && v.data.authMode === 'yt_tv_device_oauth');
        };
        const runActiveOAuthImport = async () => {
          if (hasActiveTvOAuth() && tvSessionManager) {
            const trackingId = requestId || `tv_import_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
            const controller = new AbortController();
            activeTvLibraryImports.set(trackingId, controller);
            try {
              const tvRes = await fetchTvLibrary(tvSessionManager, {
                doLikes,
                doPlaylists,
                includePlaylistTracks,
                expectedAccountId,
                requestId,
                signal: controller.signal
              });
              if (controller.signal.aborted && (!tvRes || tvRes.errorCode !== 'CANCELLED')) {
                return {
                  success: false,
                  status: 499,
                  httpStatus: 499,
                  errorCode: 'CANCELLED',
                  error: 'Library sync was cancelled.'
                };
              }
              return tvRes;
            } catch (tvErr) {
              if (controller.signal.aborted || tvErr?.code === 'CANCELLED' || tvErr?.name === 'AbortError') {
                return {
                  success: false,
                  status: 499,
                  httpStatus: 499,
                  errorCode: 'CANCELLED',
                  error: 'Library sync was cancelled.'
                };
              }
              const classified = classifyTvLibraryError(tvErr);
              return {
                success: false,
                ...classified,
                error: sanitizeIntegrationErrorMessage(tvErr)
              };
            } finally {
              if (activeTvLibraryImports.get(trackingId) === controller) {
                activeTvLibraryImports.delete(trackingId);
              }
            }
          }
          if (hasActiveOAuthDesktop()) {
            return await runGoogleOAuthLibraryImport({ doLikes, doPlaylists, doAlbums });
          }
          return null;
        };

        if (!serverPort) {
          const oauthResult = await runActiveOAuthImport();
          if (oauthResult) return oauthResult;
          return { success: false, status: 503, httpStatus: 503, errorCode: 'BACKEND_UNAVAILABLE', error: 'Internal server not ready' };
        }
        try {
          const res = await fetch(`http://127.0.0.1:${serverPort}/api/ytm/library-full`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ doLikes, doPlaylists, doAlbums, includePlaylistTracks, expectedAccountId, requestId })
          });
          const data = await res.json().catch(() => ({ success: false, error: `HTTP ${res.status}` }));
          if (!res.ok) {
            const code = data && typeof data.errorCode === 'string' ? data.errorCode : '';
            const legacyUnauth = res.status === 401 || code === 'NOT_AUTHENTICATED' || code === 'INVALID_CREDENTIAL' || code === 'NO_ACCOUNT';
            if (legacyUnauth) {
              const oauthResult = await runActiveOAuthImport();
              if (oauthResult) return oauthResult;
            }
            return {
              ...data,
              success: false,
              status: data.status || res.status,
              httpStatus: data.httpStatus || res.status
            };
          }
          return data;
        } catch (err) {
          const oauthResult = await runActiveOAuthImport();
          if (oauthResult) return oauthResult;
          return {
            success: false,
            status: 502,
            httpStatus: 502,
            errorCode: err.name === 'AbortError' ? 'ABORTED' : 'BACKEND_FETCH_FAILED',
            error: err.message || 'Failed to contact YTM backend'
          };
        }
      });

      ipcMain.handle('ytm-playlist-tracks-page', async (event, playlistId, opts) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        if ((!playlistId || typeof playlistId !== 'string') && !(opts && opts.continuationToken)) {
          return { success: false, tracks: [], nextContinuationToken: null, complete: false, pagesFetched: 0, failed: true, errorCode: 'MISSING_ID', error: 'Invalid playlistId' };
        }
        if (!serverPort) {
          return { success: false, tracks: [], nextContinuationToken: null, complete: false, pagesFetched: 0, failed: true, errorCode: 'BACKEND_UNAVAILABLE', error: 'Internal server not ready' };
        }
        try {
          const payload = {
            playlistId: playlistId || '',
            expectedAccountId: (opts && (opts.expectedAccountId || opts.accountId)) || null,
            continuationToken: (opts && opts.continuationToken) || null,
            requestId: (opts && opts.requestId) || null
          };
          const res = await fetch(`http://127.0.0.1:${serverPort}/api/ytm/playlist-tracks-page`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          const data = await res.json().catch(() => ({ success: false, tracks: [], nextContinuationToken: null, complete: false, pagesFetched: 0, failed: true, error: `HTTP ${res.status}` }));
          if (!res.ok) {
            return {
              ...data,
              success: false,
              tracks: Array.isArray(data.tracks) ? data.tracks : [],
              complete: false,
              failed: true,
              status: data.status || res.status,
              httpStatus: data.httpStatus || res.status
            };
          }
          return data;
        } catch (err) {
          return { success: false, tracks: [], nextContinuationToken: null, complete: false, pagesFetched: 0, failed: true, errorCode: 'NETWORK_ERROR', error: err.message };
        }
      });

      ipcMain.handle('ytm-public-album', async (event, albumId, opts) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        if (!albumId || typeof albumId !== 'string') {
          return { success: false, tracks: [], complete: false, failed: true, errorCode: 'MISSING_ID', error: 'Invalid albumId' };
        }
        if (!serverPort) {
          return { success: false, tracks: [], complete: false, failed: true, errorCode: 'BACKEND_UNAVAILABLE', error: 'Internal server not ready' };
        }
        try {
          const res = await fetch(`http://127.0.0.1:${serverPort}/api/ytm/public-album`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ albumId })
          });
          const data = await res.json().catch(() => ({ success: false, tracks: [], complete: false, failed: true, error: `HTTP ${res.status}` }));
          if (!res.ok) {
            return {
              ...data,
              success: false,
              tracks: Array.isArray(data.tracks) ? data.tracks : [],
              complete: false,
              failed: true,
              status: data.status || res.status,
              httpStatus: data.httpStatus || res.status
            };
          }
          return data;
        } catch (err) {
          return { success: false, tracks: [], complete: false, failed: true, errorCode: 'NETWORK_ERROR', error: err.message };
        }
      });

      ipcMain.handle('fetch-youtube-album-tracks', async (event, albumId, opts) => {
        if (!isValidMainWindowIpcSender(event)) {
          return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' };
        }
        if (!albumId || typeof albumId !== 'string') {
          return { success: false, tracks: [], complete: false, failed: true, errorCode: 'MISSING_ID', error: 'Invalid albumId' };
        }
        if (!serverPort) {
          return { success: false, tracks: [], complete: false, failed: true, errorCode: 'BACKEND_UNAVAILABLE', error: 'Internal server not ready' };
        }
        try {
          const expectedAccountId = (opts && opts.accountId) || null;
          const res = await fetch(`http://127.0.0.1:${serverPort}/api/ytm/album-tracks`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ albumId, expectedAccountId })
          });
          const data = await res.json().catch(() => ({ success: false, tracks: [], complete: false, failed: true, error: `HTTP ${res.status}` }));
          if (!res.ok) {
            return {
              ...data,
              success: false,
              tracks: Array.isArray(data.tracks) ? data.tracks : [],
              complete: false,
              failed: true,
              status: data.status || res.status,
              httpStatus: data.httpStatus || res.status
            };
          }
          return data;
        } catch (err) {
          return {
            success: false,
            tracks: [],
            complete: false,
            failed: true,
            errorCode: err.name === 'AbortError' ? 'ABORTED' : 'BACKEND_FETCH_FAILED',
            error: err.message || 'Failed to fetch album tracks'
          };
        }
      });

      function setupTray() {
        try {
          const icoPath = path.join(__dirname, '../../assets', 'icon.ico');
          const pngPath = path.join(__dirname, '../../assets', 'icon.png');
          const targetPath = (process.platform === 'win32' && fs.existsSync(icoPath)) ? icoPath : (fs.existsSync(pngPath) ? pngPath : icoPath);
          let trayIcon = nativeImage.createFromPath(targetPath);
          tray = new Tray(trayIcon);
          tray.setToolTip('Eclipse');
          const contextMenu = Menu.buildFromTemplate([
            {
              label: 'Show/Hide',
              click: () => {
                if (!mainWindow || mainWindow.isDestroyed()) return;
                if (mainWindow.isVisible()) mainWindow.hide();
                else { mainWindow.show(); mainWindow.focus(); }
              }
            },
            {
              label: 'Play/Pause',
              click: () => {
                safeSend(mainWindow, 'media-command', 'toggle');
              }
            },
            { type: 'separator' },
            {
              label: 'Quit',
              click: () => {
                isQuitting = true;
                app.quit();
              }
            }
          ]);
          tray.setContextMenu(contextMenu);
          tray.on('click', () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            if (mainWindow.isVisible()) mainWindow.hide();
            else { mainWindow.show(); mainWindow.focus(); }
          });
        } catch (err) {
          console.warn('Tray creation failed:', err);
          tray = null;
        }
      }

      let stemIpcInitialized = false;
      app.whenReady().then(() => {
        registerProtocol(app, process);
        (async () => {
          try {
            await externalSessionService.initialize();
          } catch (err) {
            console.warn('[external-session] deferred init failed:', err && err.message ? err.message : 'init error');
          }
          try {
            await soundCloudSessionService.initialize();
            emitIntegrationState({
              provider: 'soundcloud',
              ...sanitizeSoundCloudStatus(soundCloudSessionService.getStatus())
            });
          } catch (err) {
            console.warn('[soundcloud] deferred init failed:', err && err.message ? err.message : 'init error');
          }
        })();
        if (!stemIpcInitialized) {
          stemIpcInitialized = true;
          (async () => {
            try {
              const { ModelManager } = require('./model-manager');
              const { StemCacheManager } = require('../server/stem-worker');
              const { StemSourceResolver } = require('./stem-source-resolver');
              const { StemJobManager } = require('./stem-job-manager');
              const { registerStemIpc } = require('./stem-ipc');
              const serverExports = require('../server/server');
              const { CACHE_DIR } = require('../shared/platform');

              const stemUserData = app.getPath('userData');
              const stemModelsDir = path.join(stemUserData, 'stem-models');
              const stemCacheDir = path.join(stemUserData, 'stem-cache');
              const stemStagingDir = path.join(stemUserData, 'stem-staging');

              const modelManager = new ModelManager({ modelsDir: stemModelsDir });
              const cacheManager = new StemCacheManager({ cacheRoot: stemCacheDir });
              if (typeof cacheManager.initialize === 'function') {
                try { cacheManager.initialize(); } catch (cacheInitErr) {
                  console.error('[stem] cache init failed:', cacheInitErr && cacheInitErr.message ? cacheInitErr.message : cacheInitErr);
                }
              }

              const sourceResolver = new StemSourceResolver({
                stagingDir: stemStagingDir,
                cacheDir: CACHE_DIR,
                libraryDir: LIBRARY_DIR,
                ffmpegPath: resolveBinary('ffmpeg'),
                serverHelpers: {
                  getLibraryItemPath: serverExports.getLibraryItemPath,
                  findCachedFile: serverExports.findCachedFile,
                  findDownloadedFileById: serverExports.findDownloadedFileById,
                  findDownloadedFile: serverExports.findDownloadedFile,
                  getDownloadsDir: serverExports.getDownloadsDir,
                  resolveAndDownloadTrack: serverExports.resolveAndDownloadTrack,
                },
              });
              try {
                await sourceResolver.sweepStagingDir();
              } catch (sweepErr) {
                console.error('[stem] staging sweep failed:', sweepErr && sweepErr.message ? sweepErr.message : sweepErr);
              }
              if (isQuitting) return;

              let emitStemProgress = () => {};
              stemJobManager = new StemJobManager({
                workerPath: path.join(__dirname, '..', 'server', 'stem-worker.js'),
                forkFn: (workerPath) => utilityProcess.fork(workerPath, [], { serviceName: 'Eclipse Stem Worker' }),
                modelManager,
                cacheManager,
                sourceResolver,
                cacheDir: stemCacheDir,
                maxCacheBytes: cacheManager.maxCacheBytes,
                onEvent: (eventName, payload) => {
                  emitStemProgress({ event: eventName, ...payload });
                },
                logger,
              });

              const registration = registerStemIpc({
                ipcMain,
                protocol,
                dialog,
                modelManager,
                cacheManager,
                jobManager: stemJobManager,
                getInitStatus: () => stemInitStatus,
                getTargetWindow: () => mainWindow,
              });
              stemIpcRegistration = registration;
              emitStemProgress = registration.emitProgress;
              stemInitStatus = {
                initialized: true,
                error: null,
                stemProtocolRegistered: Boolean(registration.stemProtocolRegistered),
              };
            } catch (stemErr) {
              const msg = stemErr && stemErr.message ? stemErr.message : String(stemErr);
              stemInitStatus = {
                initialized: false,
                error: msg,
                stemProtocolRegistered: false,
              };
              console.error('[stem] init failed:', stemErr);
            }
          })();
        }
        const sessionFetchFn = (urlStr, opts) => session.defaultSession.fetch(urlStr, opts);
        global.eclipseSessionFetch = sessionFetchFn;
        global.riffSessionFetch = sessionFetchFn;
        if (process.platform === 'darwin' && app.dock) {
          try {
            const dockIcon = nativeImage.createFromPath(path.join(__dirname, '../../assets', 'icon.png'));
            if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
          } catch (_) {}
        }
        setupTray();
        try {
          // Fix Error 153 for YouTube iframe embeds inside Electron
          session.defaultSession.webRequest.onBeforeSendHeaders(
            { urls: ['*://*.youtube.com/*', '*://*.youtube-nocookie.com/*'] },
            (details, callback) => {
              const h = details.requestHeaders || {};
              h['Origin'] = 'https://www.youtube.com';
              h['Referer'] = 'https://www.youtube.com/';
              callback({ requestHeaders: h });
            }
          );

          session.defaultSession.webRequest.onBeforeSendHeaders(
            { urls: ['*://*.googlevideo.com/*'] },
            (details, callback) => {
              const h = details.requestHeaders || {};
              try {
                const u = new URL(details.url);
                const c = (u.searchParams.get('c') || '').toUpperCase();
                if (c === 'ANDROID_VR') {
                  h['User-Agent'] = 'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';
                } else if (c === 'IOS') {
                  h['User-Agent'] = 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
                } else if (c === 'ANDROID_MUSIC') {
                  h['User-Agent'] = 'com.google.android.apps.youtube.music/7.27.52 (Linux; U; Android 14; en_US; sdk_gphone64_x86_64 Build/UE1A.230829.036) gzip';
                } else if (c === 'TVHTML5_SIMPLY_EMBEDDED_PLAYER' || c.startsWith('TVHTML5')) {
                  h['User-Agent'] = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.5 TV Safari/537.36';
                } else if (c === 'ANDROID_TESTSUITE') {
                  h['User-Agent'] = 'com.google.android.youtube/1.9 (Linux; U; Android 11; en_US) gzip';
                } else if (c.startsWith('ANDROID')) {
                  h['User-Agent'] = 'com.google.android.youtube/19.44.38 (Linux; U; Android 14; en_US; sdk_gphone64_x86_64 Build/UE1A.230829.036) gzip';
                }
                delete h['Origin'];
                delete h['origin'];
                delete h['Referer'];
                delete h['referer'];
              } catch (_) {}
              callback({ requestHeaders: h });
            }
          );
        } catch (_) {}
        try {
          session.defaultSession.webRequest.onHeadersReceived(
            {
              urls: [
                '*://*.youtube.com/*',
                '*://*.youtube-nocookie.com/*',
                '*://*.googlevideo.com/*',
                '*://*.ytimg.com/*',
                '*://*.ggpht.com/*',
                '*://*.googleusercontent.com/*',
                '*://*.scdn.co/*',
                '*://*.spotifycdn.com/*',
                '*://*.mzstatic.com/*',
                '*://*.sndcdn.com/*',
                '*://*.dzcdn.net/*',
                '*://*.yandex.net/*'
              ]
            },
            (details, callback) => {
              const rh = Object.assign({}, details.responseHeaders || {});
              delete rh['x-frame-options'];
              delete rh['X-Frame-Options'];
              delete rh['content-security-policy'];
              delete rh['Content-Security-Policy'];
              delete rh['access-control-allow-origin'];
              delete rh['Access-Control-Allow-Origin'];
              rh['Access-Control-Allow-Origin'] = ['*'];
              rh['Access-Control-Allow-Headers'] = ['*'];
              rh['Access-Control-Expose-Headers'] = ['Content-Length, Content-Range, Accept-Ranges'];
              callback({ responseHeaders: rh });
            }
          );
        } catch (_) {}
        createWindow();
        try { require('./lan-sync').register(() => mainWindow); } catch (_) {}
        try {
          globalShortcut.register('MediaPlayPause', () => {
            safeSend(mainWindow, 'media-control', 'play-pause');
          });
          globalShortcut.register('MediaNextTrack', () => {
            safeSend(mainWindow, 'media-control', 'next');
          });
          globalShortcut.register('MediaPreviousTrack', () => {
            safeSend(mainWindow, 'media-control', 'prev');
          });
        } catch (e) {}
        if (tutorialDone()) require('./updater').initUpdater(() => mainWindow, {
          beforeExit: () => { isQuitting = true; },
          getWindows: () => [floatingLyricsWindow, mainWindow],
          shutdown: (opts) => shutdownCoordinator.shutdown(opts)
        });
        app.on('activate', () => {
          if (BrowserWindow.getAllWindows().length === 0) createWindow();
        });
      });

      app.on('window-all-closed', () => {
        if (shutdownCoordinator.isShuttingDown()) return;
        discordRPC.destroyRPC();
        if (process.platform !== 'darwin') app.quit();
      });
}
