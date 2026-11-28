'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { startServer, stopServer, getServerToken } = require('../src/server/server');
const { CUSTOM_LYRICS_DIR } = require('../src/shared/platform');

function lyricsKey(title, artist) {
  return crypto
    .createHash('sha1')
    .update(`${(artist || '').trim().toLowerCase()}\u0000${(title || '').trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 16);
}

function requestJson(port, method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = {
      'x-eclipse-token': getServerToken()
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method, headers },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch (err) {
            reject(new Error(`Invalid JSON (${res.statusCode}): ${data}`));
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Custom & Synced Lyrics Save/Load Normalization', () => {
  let port;
  const createdFiles = [];

  before(async () => {
    port = await startServer(0);
  });

  after(async () => {
    for (const filePath of createdFiles) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (_) {}
    }
    await stopServer();
  });

  test('saving custom/synced lyrics with (Official Video) and - Topic suffixes is found by /api/lyrics with source=custom and source=auto', async () => {
    const rawTitle = 'Eclipse Test Track (Official Video)';
    const rawArtist = 'Eclipse Test Artist - Topic';
    const cleanTitle = 'Eclipse Test Track';
    const cleanArtist = 'Eclipse Test Artist';
    const lrc = '[00:01.00]First synced line\n[00:05.50]Second synced line';

    createdFiles.push(path.join(CUSTOM_LYRICS_DIR, `${lyricsKey(cleanTitle, cleanArtist)}.lrc`));

    const saveRes = await requestJson(
      port,
      'POST',
      `/api/save-custom-lyrics?title=${encodeURIComponent(rawTitle)}&artist=${encodeURIComponent(rawArtist)}`,
      { lyrics: lrc }
    );
    assert.strictEqual(saveRes.status, 200);
    assert.strictEqual(saveRes.body.success, true);

    const customRes = await requestJson(
      port,
      'GET',
      `/api/lyrics?title=${encodeURIComponent(rawTitle)}&artist=${encodeURIComponent(rawArtist)}&source=custom&online=0`
    );
    assert.strictEqual(customRes.status, 200);
    assert.strictEqual(customRes.body.success, true);
    assert.strictEqual(customRes.body.isCustom, true);
    assert.strictEqual(customRes.body.provider, 'custom');
    assert.strictEqual(customRes.body.lyrics, lrc);

    const autoRes = await requestJson(
      port,
      'GET',
      `/api/lyrics?title=${encodeURIComponent(rawTitle)}&artist=${encodeURIComponent(rawArtist)}&source=auto&online=0`
    );
    assert.strictEqual(autoRes.status, 200);
    assert.strictEqual(autoRes.body.success, true);
    assert.strictEqual(autoRes.body.isCustom, true);
    assert.strictEqual(autoRes.body.provider, 'custom');
    assert.strictEqual(autoRes.body.lyrics, lrc);
  });

  test('falls back to raw-keyed custom lyrics file from older saves when normalized file does not exist', async () => {
    const rawTitle = 'Legacy Raw Track (Official Video)';
    const rawArtist = 'Legacy Raw Artist - Topic';
    const lrc = '[00:02.00]Legacy saved line';

    const rawFilePath = path.join(CUSTOM_LYRICS_DIR, `${lyricsKey(rawTitle, rawArtist)}.lrc`);
    fs.mkdirSync(CUSTOM_LYRICS_DIR, { recursive: true });
    fs.writeFileSync(rawFilePath, lrc, 'utf-8');
    createdFiles.push(rawFilePath);

    const customRes = await requestJson(
      port,
      'GET',
      `/api/lyrics?title=${encodeURIComponent(rawTitle)}&artist=${encodeURIComponent(rawArtist)}&source=custom&online=0`
    );
    assert.strictEqual(customRes.status, 200);
    assert.strictEqual(customRes.body.success, true);
    assert.strictEqual(customRes.body.isCustom, true);
    assert.strictEqual(customRes.body.lyrics, lrc);

    const autoRes = await requestJson(
      port,
      'GET',
      `/api/lyrics?title=${encodeURIComponent(rawTitle)}&artist=${encodeURIComponent(rawArtist)}&source=auto&online=0`
    );
    assert.strictEqual(autoRes.status, 200);
    assert.strictEqual(autoRes.body.success, true);
    assert.strictEqual(autoRes.body.isCustom, true);
    assert.strictEqual(autoRes.body.lyrics, lrc);
  });
});
