'use strict';

const BrowserLoginTarget = Object.freeze({
  YOUTUBE: 'YOUTUBE',
  EXTERNAL_WEB: 'EXTERNAL_WEB'
});

const TARGET_HOST_MAP = Object.freeze({
  [BrowserLoginTarget.YOUTUBE]: 'music.youtube.com',
  [BrowserLoginTarget.EXTERNAL_WEB]: 'open.spotify.com'
});

const YOUTUBE_MUSIC_REQUEST_HOST = 'music.youtube.com';

// Bare 32-character Chromium extension ID derived from the public RSA-2048 SPKI
// key pinned in src/extensions/eclipse-connect/manifest.json (private key discarded).
const DEFAULT_TRUSTED_CHROME_EXTENSION_ID = 'dlpjpcmoblibaemmceehdaffmkkfkjne';

const SYSTEM_BROWSER_TARGET_URLS = Object.freeze({
  [BrowserLoginTarget.YOUTUBE]: 'https://music.youtube.com/',
  [BrowserLoginTarget.EXTERNAL_WEB]: 'https://open.spotify.com/'
});

function resolveTargetHost(target) {
  if (!Object.prototype.hasOwnProperty.call(TARGET_HOST_MAP, target)) {
    throw new Error(`Unsupported browser login target: ${target}`);
  }
  return TARGET_HOST_MAP[target];
}

function resolveSystemBrowserTargetUrl(target = BrowserLoginTarget.YOUTUBE) {
  if (!Object.prototype.hasOwnProperty.call(SYSTEM_BROWSER_TARGET_URLS, target)) {
    throw new Error(`Unsupported browser login target: ${target}`);
  }
  return SYSTEM_BROWSER_TARGET_URLS[target];
}

module.exports = {
  BrowserLoginTarget,
  TARGET_HOST_MAP,
  YOUTUBE_MUSIC_REQUEST_HOST,
  DEFAULT_TRUSTED_CHROME_EXTENSION_ID,
  SYSTEM_BROWSER_TARGET_URLS,
  resolveTargetHost,
  resolveSystemBrowserTargetUrl
};
