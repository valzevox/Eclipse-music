const { contextBridge, ipcRenderer, webFrame } = require('electron');


contextBridge.exposeInMainWorld('electronAPI', {
  serverToken: (() => {
    try {
      const arg = process.argv.find((a) => a.startsWith('--eclipse-token='));
      if (arg) {
        const eq = arg.indexOf('=');
        if (eq !== -1) return arg.slice(eq + 1);
      }
      return ipcRenderer.sendSync('get-server-token-sync') || '';
    } catch (_) {
      return '';
    }
  })(),
  getServerToken: () => ipcRenderer.invoke('get-server-token'),
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  maximizeWindow: () => ipcRenderer.send('window-maximize'),
  closeWindow: () => ipcRenderer.send('window-close'),
  getServerPort: () => ipcRenderer.invoke('get-server-port'),
  setAppProxy: (proxyUrl) => ipcRenderer.invoke('set-app-proxy', proxyUrl),
  getGpuCompositing: () => ipcRenderer.invoke('get-gpu-compositing'),
  pickMedia: () => ipcRenderer.invoke('pick-media'),
  importAudioFiles: () => ipcRenderer.invoke('import-audio-files'),
  pickLocalFiles: () => ipcRenderer.invoke('pick-local-files'),
  pickLocalFolder: () => ipcRenderer.invoke('pick-local-folder'),
  rescanLocalMetadata: (paths) => ipcRenderer.invoke('rescan-local-metadata', paths),
  onWindowVisibility: (callback) => {
    ipcRenderer.on('window-visibility', (event, visible) => callback(visible));
  },
  setZoomFactor: (factor) => {
    try {
      webFrame.setZoomFactor(factor);
    } catch (e) {}
  },
  getZoomFactor: () => {
    try {
      return webFrame.getZoomFactor();
    } catch (e) {
      return 1.0;
    }
  },
  clearWebFrameCache: () => {
    try {
      webFrame.clearCache();
    } catch (_) {}
  },

  updateThumbar: (isPlaying) => ipcRenderer.send('update-thumbar', isPlaying),
  discordRpcUpdate: (trackInfo) => ipcRenderer.send('discord-rpc-update', trackInfo),
  discordRpcClear: () => ipcRenderer.send('discord-rpc-clear'),
  discordRpcSetEnabled: (enabled) => ipcRenderer.send('discord-rpc-set-enabled', enabled),
  discordRpcGetEnabled: () => ipcRenderer.invoke('discord-rpc-get-enabled'),
  discordRpcGetConnected: () => ipcRenderer.invoke('discord-rpc-get-connected'),
  discordRpcReconnect: () => ipcRenderer.invoke('discord-rpc-reconnect'),
  discordRpcSetClientId: (clientId) => ipcRenderer.invoke('discord-rpc-set-client-id', clientId),
  discordRpcGetClientId: () => ipcRenderer.invoke('discord-rpc-get-client-id'),
  getCacheSize: () => ipcRenderer.invoke('get-cache-size'),
  clearCache: () => ipcRenderer.invoke('clear-cache'),
  getDataDir: () => ipcRenderer.invoke('get-data-dir'),
  pickDataDir: () => ipcRenderer.invoke('pick-data-dir'),
  setDataDir: (dir, move) => ipcRenderer.invoke('set-data-dir', { dir, move }),
  getDownloadDir: () => ipcRenderer.invoke('get-download-dir'),
  pickDownloadDir: () => ipcRenderer.invoke('pick-download-dir'),
  setDownloadDir: (dir) => ipcRenderer.invoke('set-download-dir', { dir }),
  resetDownloadDir: () => ipcRenderer.invoke('set-download-dir', { reset: true }),
  restartApp: () => ipcRenderer.send('restart-app'),
  onPrepareQuit: (cb) => ipcRenderer.on('prepare-quit', () => cb()),
  notifyQuitReady: () => ipcRenderer.send('prepare-quit-ack'),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  checkForUpdates: () => ipcRenderer.invoke('update-check'),
  cleanOldVersions: () => ipcRenderer.invoke('clean-old-versions'),
  updateAction: (action) => ipcRenderer.send('update-action', action),
  installUpdateNow: () => ipcRenderer.invoke('install-update-now'),
  installUpdateOnQuit: () => ipcRenderer.invoke('install-update-on-quit'),
  syncPlaybackState: (state) => ipcRenderer.send('playback-state-sync', state),
  onPlaybackPersistReq: (cb) => ipcRenderer.on('playback-persist-req', () => cb()),
  onUpdateMandatory: (cb) => ipcRenderer.on('update-mandatory', (e, d) => cb(d)),
  onUpdateCurrentBlocked: (cb) => ipcRenderer.on('update-current-blocked', (e, d) => cb(d)),
  onUpdateNoSafeTarget: (cb) => ipcRenderer.on('update-no-safe-target', (e, d) => cb(d)),
  onUpdateAvailable: (cb) => ipcRenderer.on('update-available', (e, d) => cb(d)),
  onUpdateDownloaded: (cb) => ipcRenderer.on('update-downloaded', (e, d) => cb(d)),
  onUpdateProgress: (cb) => ipcRenderer.on('update-progress', (e, d) => cb(d)),
  onUpdateReady: (cb) => ipcRenderer.on('update-ready', (e, d) => cb(d)),
  onUpdateError: (cb) => ipcRenderer.on('update-error', (e, d) => cb(d)),
  onUpdateNotAvailable: (cb) => ipcRenderer.on('update-not-available', (e, d) => cb(d)),
  setTrayOnClose: (enabled) => ipcRenderer.send('set-tray-on-close', enabled),
  getMultiInstance: () => ipcRenderer.invoke('get-multi-instance'),
  setMultiInstance: (v) => ipcRenderer.send('set-multi-instance', v),
  onMediaCommand: (cb) => ipcRenderer.on('media-command', (e, cmd) => cb(cmd)),
  onMediaControl: (cb) => ipcRenderer.on('media-control', (e, action) => cb(action)),
  toggleFloatingLyrics: () => ipcRenderer.invoke('toggle-floating-lyrics'),
  onFloatingLyricsState: (cb) => ipcRenderer.on('floating-lyrics-state', (e, state) => cb(state)),
  onFloatingLyricsRequestSync: (cb) => ipcRenderer.on('floating-lyrics-request-sync', () => cb()),
  floatingLyricsReady: () => ipcRenderer.send('floating-lyrics-ready'),
  updateFloatingLyrics: (data) => ipcRenderer.send('floating-lyrics-update', data),
  onFloatingLyricsUpdate: (cb) => ipcRenderer.on('floating-lyrics-data', (e, d) => cb(d)),
  floatingCommand: (cmd) => ipcRenderer.send('floating-command', cmd),
  closeFloatingLyrics: () => ipcRenderer.send('close-floating-lyrics'),
  toggleMiniWindow: () => ipcRenderer.invoke('toggle-mini-window'),
  setMiniLyrics: (enabled) => ipcRenderer.invoke('set-mini-lyrics', enabled),
  isWindows: process.platform === 'win32',
  setMediaKeys: (v) => ipcRenderer.send('set-media-keys', v),
  mediaKeysActive: () => ipcRenderer.send('media-keys-active'),
  welcomeFinish: (detail) => ipcRenderer.send('welcome-finish', detail),
  onWelcomeResult: (cb) => ipcRenderer.on('welcome-result', (e, d) => cb(d)),
  getLauncherInfo: () => ipcRenderer.invoke('launcher-info'),
  installLauncher: () => ipcRenderer.invoke('install-launcher'),
  listThemes: () => ipcRenderer.invoke('themes-list'),
  importThemes: () => ipcRenderer.invoke('themes-import'),
  setThemeEnabled: (id, on) => ipcRenderer.send('themes-set-enabled', id, on),
  disableAllThemes: () => ipcRenderer.send('themes-disable-all'),
  removeTheme: (id) => ipcRenderer.send('themes-remove', id),
  listPlugins: () => ipcRenderer.invoke('plugins-list'),
  setPluginEnabled: (file, on) => ipcRenderer.send('plugins-set-enabled', file, on),
  disableAllPlugins: () => ipcRenderer.send('plugins-disable-all'),
  openPluginsFolder: () => ipcRenderer.send('plugins-open-folder'),
  removePlugin: (file) => ipcRenderer.send('plugins-remove', file),
  importPlugins: () => ipcRenderer.invoke('plugins-import'),
  getAppCss: () => ipcRenderer.invoke('read-app-css'),
  openExternal: (u) => ipcRenderer.send('open-external', u),
  logError: (level, message, stack) => ipcRenderer.send('log-error', { level, message, stack }),
  openLogsFolder: () => ipcRenderer.send('open-logs-folder'),
  getDiagnostics: () => ipcRenderer.invoke('get-diagnostics'),
  getAudioOutputInfo: () => ipcRenderer.invoke('get-audio-output-info'),
  googleLogin: () => ipcRenderer.invoke('google-login'),
  googleImportCookieText: (cookieText) => ipcRenderer.invoke('google-import-cookie-text', cookieText),
  googleLogout: () => ipcRenderer.invoke('google-logout'),
  googleAuthStatus: () => ipcRenderer.invoke('google-auth-status'),
  googleAccountInfo: () => ipcRenderer.invoke('google-account-info'),
  browserLoginGetProfiles: () => ipcRenderer.invoke('browser-login:get-profiles'),
  browserLoginOpenSystemBrowser: (target) => ipcRenderer.invoke('browser-login:open-system-browser', target),
  browserLoginStartPairing: (opts) => ipcRenderer.invoke('browser-login:start-pairing', opts),
  browserLoginCancelPairing: (opts) => ipcRenderer.invoke('browser-login:cancel-pairing', opts),
  browserLoginConfirmCandidate: (pendingToken, candidateIndex) => ipcRenderer.invoke('browser-login:confirm-candidate', { pendingToken, candidateIndex }),
  browserLoginImportProfile: (payload) => ipcRenderer.invoke('browser-login:import-profile', payload),
  browserLoginOpenExtensionManager: (browser) => ipcRenderer.invoke('browser-login:open-extension-manager', browser),
  browserLoginExportExtension: () => ipcRenderer.invoke('browser-login:export-extension'),
  browserLoginRevealExportedExtension: () => ipcRenderer.invoke('browser-login:reveal-exported-extension'),
  onBrowserLoginPairingResult: (cb) => {
    const sub = (e, d) => cb(d);
    ipcRenderer.on('browser-login:pairing-result', sub);
    return () => ipcRenderer.removeListener('browser-login:pairing-result', sub);
  },
  externalSessionStartPkce: (opts) => ipcRenderer.invoke('external-session:start-pkce', opts),
  externalSessionStartPairing: (opts) => ipcRenderer.invoke('external-session:start-pairing', opts),
  externalSessionCancelPairing: () => ipcRenderer.invoke('external-session:cancel-pairing'),
  externalSessionGetStatus: () => ipcRenderer.invoke('external-session:get-status'),
  externalSessionGetConfig: () => ipcRenderer.invoke('external-session:get-config'),
  externalSessionSetClientId: (clientId) => ipcRenderer.invoke('external-session:set-client-id', clientId),
  externalSessionLogout: () => ipcRenderer.invoke('external-session:logout'),
  externalSessionOpenLoginWindow: (opts) => ipcRenderer.invoke('external-session:open-login-window', opts),
  externalSessionGetProfiles: () => ipcRenderer.invoke('external-session:get-profiles'),
  externalSessionGetProfile: () => ipcRenderer.invoke('external-session:get-profile'),
  externalSessionGetPlaylists: (opts) => ipcRenderer.invoke('external-session:get-playlists', opts),
  externalSessionGetLikedTracks: (opts) => ipcRenderer.invoke('external-session:get-liked-tracks', opts),
  externalSessionGetSavedAlbums: (opts) => ipcRenderer.invoke('external-session:get-saved-albums', opts),
  externalFetchSavedAlbums: (opts) => ipcRenderer.invoke('external-session:get-saved-albums', opts),
  externalSessionGetPlaylistItems: (opts) => ipcRenderer.invoke('external-session:get-playlist-items', opts),
  onExternalSessionResult: (cb) => {
    const sub = (e, d) => cb(d);
    ipcRenderer.on('external-session:pairing-result', sub);
    return () => ipcRenderer.removeListener('external-session:pairing-result', sub);
  },
  onExternalSessionState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const sub = (e, d) => cb(d);
    ipcRenderer.on('external-session:state', sub);
    return () => ipcRenderer.removeListener('external-session:state', sub);
  },
  soundcloudGetStatus: () => ipcRenderer.invoke('soundcloud:get-status'),
  soundcloudStartLogin: (opts) => ipcRenderer.invoke('soundcloud:start-login', opts),
  soundcloudCancelLogin: (reason) => ipcRenderer.invoke('soundcloud:cancel-login', reason),
  soundcloudDisconnect: () => ipcRenderer.invoke('soundcloud:disconnect'),
  soundcloudGetLikedTracks: (opts) => ipcRenderer.invoke('soundcloud:get-liked-tracks', opts),
  soundcloudGetLikedPlaylists: (opts) => ipcRenderer.invoke('soundcloud:get-liked-playlists', opts),
  soundcloudGetUserUploads: (opts) => ipcRenderer.invoke('soundcloud:get-user-uploads', opts),
  soundcloudGetUserPlaylists: (opts) => ipcRenderer.invoke('soundcloud:get-user-playlists', opts),
  onSoundCloudState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const sub = (e, d) => cb(d);
    ipcRenderer.on('soundcloud:state', sub);
    return () => ipcRenderer.removeListener('soundcloud:state', sub);
  },
  integrationGetAllStatuses: () => ipcRenderer.invoke('integration:get-all-statuses'),
  googleImportLibrary: (opts) => ipcRenderer.invoke('google-import-library', opts),
  cancelLibrarySync: (requestId) => ipcRenderer.invoke('cancel-library-sync', requestId),
  ytmPlaylistTracksPage: (playlistId, opts) => ipcRenderer.invoke('ytm-playlist-tracks-page', playlistId, opts),
  ytmPublicAlbum: (albumId, opts) => ipcRenderer.invoke('ytm-public-album', albumId, opts),
  fetchYouTubeAlbumTracks: (albumId, opts) => ipcRenderer.invoke('fetch-youtube-album-tracks', albumId, opts),
  savePlaylistsJson: (payload) => ipcRenderer.invoke('save-playlists-json', payload),
  showPlaylistContextMenu: (playlistId) => ipcRenderer.invoke('show-playlist-context-menu', playlistId),
  accountExport: (payload) => ipcRenderer.invoke('account-export', payload),
  accountImport: () => ipcRenderer.invoke('account-import'),
  storageInitSync: () => ipcRenderer.sendSync('storage-get-all-sync'),
  storageSaveBatch: (data) => ipcRenderer.send('storage-save-batch', data),
  storageSaveSync: (data) => ipcRenderer.sendSync('storage-save-sync', data),
  getI18nDictSync: (lang) => ipcRenderer.sendSync('get-i18n-dict-sync', lang),
  getI18nDict: (lang) => ipcRenderer.invoke('get-i18n-dict', lang),
  libraryDb: {
    loadAll: (accountId) => ipcRenderer.invoke('library-db:load-all', accountId),
    saveAlbums: (albums, accountId) => ipcRenderer.invoke('library-db:save-albums', { albums, accountId }),
    replaceAlbums: (albums, accountId) => ipcRenderer.invoke('library-db:replace-albums', { albums, accountId }),
    replaceAllAlbums: (albums) => ipcRenderer.invoke('library-db:replace-all-albums', { albums }),
    deleteAlbum: (id, accountId, entityType) => ipcRenderer.invoke('library-db:delete-album', { id, accountId, entityType }),
    savePlaylists: (playlists, accountId) => ipcRenderer.invoke('library-db:save-playlists', { playlists, accountId }),
    replacePlaylists: (playlists, accountId) => ipcRenderer.invoke('library-db:replace-playlists', { playlists, accountId }),
    replaceAllPlaylists: (playlists) => ipcRenderer.invoke('library-db:replace-all-playlists', { playlists }),
    deletePlaylist: (id) => ipcRenderer.invoke('library-db:delete-playlist', { id }),
    saveFavorites: (tracks, accountId) => ipcRenderer.invoke('library-db:save-favorites', { tracks, accountId }),
    addFavorite: (track, accountId) => ipcRenderer.invoke('library-db:add-favorite', { track, accountId }),
    removeFavorite: (trackId, accountId) => ipcRenderer.invoke('library-db:remove-favorite', { trackId, accountId }),
    recordHistory: (track, source) => ipcRenderer.invoke('library-db:record-history', { track, source }),
    getHistory: (limit) => ipcRenderer.invoke('library-db:get-history', { limit }),
    migrateLegacy: (payload, accountId) => ipcRenderer.invoke('library-db:migrate-legacy', { payload, accountId })
  },
  separation: {
    getCapabilities: () => ipcRenderer.invoke('separation:get-capabilities'),
    getModels: () => ipcRenderer.invoke('separation:get-models'),
    getCacheStats: () => ipcRenderer.invoke('separation:get-cache-stats'),
    getInitStatus: () => ipcRenderer.invoke('separation:get-init-status'),
    importModel: (opts) => ipcRenderer.invoke('separation:import-model', opts || {}),
    downloadModel: (modelId) => ipcRenderer.invoke('separation:download-model', modelId),
    getStatus: (trackIdOrJobId) => ipcRenderer.invoke('separation:get-status', trackIdOrJobId),
    start: (trackId, modelId, options) => ipcRenderer.invoke('separation:start', trackId, modelId, options),
    cancel: (payload) => ipcRenderer.invoke('separation:cancel', payload),
    getStemFiles: (trackIdOrPayload) => ipcRenderer.invoke('separation:get-stem-files', trackIdOrPayload),
    setActiveMode: (trackIdOrPayload, mode, gains) => {
      const payload = (trackIdOrPayload && typeof trackIdOrPayload === 'object')
        ? trackIdOrPayload
        : { trackId: trackIdOrPayload, mode, gains };
      return ipcRenderer.invoke('separation:set-active-mode', payload);
    },
    deleteCache: (trackIdOrPayload) => ipcRenderer.invoke('separation:delete-cache', trackIdOrPayload),
    onProgress: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on('separation:progress', handler);
      return () => ipcRenderer.removeListener('separation:progress', handler);
    }
  },
  lanSync: {
    getInfo: () => ipcRenderer.invoke('lanSync:getInfo'),
    scanDevices: () => ipcRenderer.invoke('lanSync:scanDevices'),
    connectIp: (ipOrHost) => ipcRenderer.invoke('lanSync:connectIp', ipOrHost),
    handoffToDevice: (payload) => ipcRenderer.invoke('lanSync:handoffToDevice', payload),
    pullFromDevice: (payload) => ipcRenderer.invoke('lanSync:pullFromDevice', payload),
    mergeWithDevice: (payload) => ipcRenderer.invoke('lanSync:mergeWithDevice', payload),
    updatePlaybackState: (payload) => ipcRenderer.send('lanSync:updatePlaybackState', payload),
    replyState: (requestId, stateData) => ipcRenderer.send('lanSync:stateReply', { requestId, state: stateData }),
    replyMerge: (requestId, result) => ipcRenderer.send('lanSync:mergeReply', { requestId, result }),
    onRemoteHandoff: (cb) => ipcRenderer.on('lanSync:remoteHandoff', (_e, data) => cb(data)),
    onMergeRequest: (cb) => ipcRenderer.on('lanSync:mergeRequest', (_e, data) => cb(data)),
    onStateRequest: (cb) => ipcRenderer.on('lanSync:stateRequest', (_e, data) => cb(data))
  }
});
