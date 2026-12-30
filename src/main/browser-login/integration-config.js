'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_CONFIG_FILENAME = 'integration-config.json';
const CONFIG_SCHEMA_VERSION = 1;
const SPOTIFY_CLIENT_ID_RE = /^[a-f0-9]{32}$/i;

const ALLOWED_PUBLIC_KEYS = new Set(['spotifyClientId', 'soundcloudBrokerUrl']);
const FORBIDDEN_SECRET_KEYS = new Set([
  'clientsecret',
  'client_secret',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'secret',
  'token',
  'cookie',
  'cookies',
  'spdc',
  'sp_dc',
  'password',
  'apikey',
  'api_key',
  'authorization',
  'oauthtoken',
  'oauth_token'
]);

function createEmptyConfig() {
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    updatedAt: null,
    spotifyClientId: '',
    soundcloudBrokerUrl: ''
  };
}

function assertNoSecretKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('Integration config patch must be a plain object');
  }
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      const err = new Error(`Refusing to store secret field "${key}" in non-secret integration config`);
      err.code = 'INTEGRATION_CONFIG_SECRET_FORBIDDEN';
      throw err;
    }
    if (!ALLOWED_PUBLIC_KEYS.has(key)) {
      const err = new Error(`Unsupported integration config key "${key}"`);
      err.code = 'INTEGRATION_CONFIG_INVALID_KEY';
      throw err;
    }
  }
}

function validateSpotifyClientId(rawValue) {
  if (rawValue === null || rawValue === undefined) {
    return { ok: true, value: '', error: null };
  }
  if (typeof rawValue !== 'string') {
    return { ok: false, value: '', error: 'Spotify Client ID must be a string' };
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: true, value: '', error: null };
  }
  if (!SPOTIFY_CLIENT_ID_RE.test(trimmed)) {
    return {
      ok: false,
      value: '',
      error: 'Spotify Client ID must be a 32-character hexadecimal string'
    };
  }
  return { ok: true, value: trimmed, error: null };
}

function validateSoundCloudBrokerUrl(rawValue) {
  if (rawValue === null || rawValue === undefined) {
    return { ok: true, value: '', error: null };
  }
  if (typeof rawValue !== 'string') {
    return { ok: false, value: '', error: 'SoundCloud broker URL must be a string' };
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: true, value: '', error: null };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { ok: false, value: '', error: 'SoundCloud broker URL is invalid' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, value: '', error: 'SoundCloud broker URL must not contain credentials' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, value: '', error: 'SoundCloud broker URL must not contain query parameters or fragments' };
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
  if (!isHttps && !isLoopbackHttp) {
    return {
      ok: false,
      value: '',
      error: 'SoundCloud broker URL must use HTTPS (or http://127.0.0.1 for local testing)'
    };
  }
  return { ok: true, value: parsed.toString().replace(/\/+$/, ''), error: null };
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const serialized = JSON.stringify(data, null, 2);
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch (_) {}
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
    throw err;
  }
}

class IntegrationConfig {
  constructor(options = {}) {
    if (typeof options.configPath === 'string' && options.configPath.trim()) {
      this.configPath = options.configPath.trim();
    } else if (typeof options.userDataDir === 'string' && options.userDataDir.trim()) {
      this.configPath = path.join(options.userDataDir.trim(), DEFAULT_CONFIG_FILENAME);
    } else {
      this.configPath = null;
    }
    this._memoryConfig = createEmptyConfig();
  }

  load() {
    if (!this.configPath) {
      return { ...this._memoryConfig };
    }
    if (!fs.existsSync(this.configPath)) {
      return createEmptyConfig();
    }
    try {
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return createEmptyConfig();
      }
      const spotifyCheck = validateSpotifyClientId(parsed.spotifyClientId);
      const scCheck = validateSoundCloudBrokerUrl(parsed.soundcloudBrokerUrl);
      return {
        schemaVersion: CONFIG_SCHEMA_VERSION,
        updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null,
        spotifyClientId: spotifyCheck.ok ? spotifyCheck.value : '',
        soundcloudBrokerUrl: scCheck.ok ? scCheck.value : ''
      };
    } catch (_) {
      return createEmptyConfig();
    }
  }

  getAll() {
    const cfg = this.load();
    return {
      spotifyClientId: cfg.spotifyClientId,
      soundcloudBrokerUrl: cfg.soundcloudBrokerUrl,
      updatedAt: cfg.updatedAt
    };
  }

  getSpotifyClientId() {
    return this.load().spotifyClientId;
  }

  getSoundCloudBrokerUrl() {
    return this.load().soundcloudBrokerUrl;
  }

  update(patch) {
    assertNoSecretKeys(patch);
    const current = this.load();
    const next = {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      updatedAt: Date.now(),
      spotifyClientId: current.spotifyClientId,
      soundcloudBrokerUrl: current.soundcloudBrokerUrl
    };

    if (Object.prototype.hasOwnProperty.call(patch, 'spotifyClientId')) {
      const check = validateSpotifyClientId(patch.spotifyClientId);
      if (!check.ok) {
        return { ok: false, code: 'PKCE_CLIENT_ID_INVALID', error: check.error, config: this.getAll() };
      }
      next.spotifyClientId = check.value;
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'soundcloudBrokerUrl')) {
      const check = validateSoundCloudBrokerUrl(patch.soundcloudBrokerUrl);
      if (!check.ok) {
        return { ok: false, code: 'SOUNDCLOUD_BROKER_URL_INVALID', error: check.error, config: this.getAll() };
      }
      next.soundcloudBrokerUrl = check.value;
    }

    if (this.configPath) {
      writeJsonAtomic(this.configPath, next);
    } else {
      this._memoryConfig = { ...next };
    }

    return {
      ok: true,
      persisted: Boolean(this.configPath),
      config: {
        spotifyClientId: next.spotifyClientId,
        soundcloudBrokerUrl: next.soundcloudBrokerUrl,
        updatedAt: next.updatedAt
      }
    };
  }

  setSpotifyClientId(clientId) {
    const res = this.update({ spotifyClientId: clientId });
    return {
      ok: res.ok,
      persisted: Boolean(res.persisted),
      spotifyClientId: res.config.spotifyClientId,
      configured: Boolean(res.config.spotifyClientId),
      ...(res.code ? { code: res.code } : {}),
      ...(res.error ? { error: res.error } : {})
    };
  }

  setSoundCloudBrokerUrl(brokerUrl) {
    const res = this.update({ soundcloudBrokerUrl: brokerUrl });
    return {
      ok: res.ok,
      persisted: Boolean(res.persisted),
      soundcloudBrokerUrl: res.config.soundcloudBrokerUrl,
      configured: Boolean(res.config.soundcloudBrokerUrl),
      ...(res.code ? { code: res.code } : {}),
      ...(res.error ? { error: res.error } : {})
    };
  }

  clear() {
    this._memoryConfig = createEmptyConfig();
    if (this.configPath && fs.existsSync(this.configPath)) {
      try {
        fs.unlinkSync(this.configPath);
      } catch (_) {}
    }
    return { ok: true };
  }
}

module.exports = {
  IntegrationConfig,
  DEFAULT_CONFIG_FILENAME,
  CONFIG_SCHEMA_VERSION,
  SPOTIFY_CLIENT_ID_RE,
  FORBIDDEN_SECRET_KEYS,
  validateSpotifyClientId,
  validateSoundCloudBrokerUrl
};
