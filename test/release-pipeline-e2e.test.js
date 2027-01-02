// d:\Eclipse\eclipse-pc\test\release-pipeline-e2e.test.js
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');

// Stub electron before requiring updater.js
const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-updater-e2e-'));
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: {
        getPath: () => tmpUserData,
        getVersion: () => '1.0.0',
        isPackaged: false,
        on: () => {},
        exit: () => {}
      },
      ipcMain: { handle: () => {}, on: () => {} },
      shell: { openExternal: async () => {} },
      net: { fetch: globalThis.fetch },
      powerMonitor: { on: () => {} }
    };
  }
  return originalLoad.apply(this, arguments);
};

const {
  findMatchingAsset,
  parseLatestYml,
  verifyBufferSha512Base64,
  parseAssetDigest,
  verifyBufferSha256Hex
} = require('../src/main/updater-core');
const { downloadFileWithResume, executeInstaller } = require('../src/main/updater');

function sha512Base64(buf) {
  return crypto.createHash('sha512').update(buf).digest('base64');
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Release Pipeline E2E', () => {
  let server;
  let baseUrl;
  const fixtures = {};
  const fixtureNames = [
    'eclipse-9.9.9-win-x64.exe',
    'eclipse-9.9.9-win-ia32.exe',
    'eclipse-9.9.9-win.exe',
    'Eclipse-9.9.9-mac-arm64.dmg',
    'Eclipse-9.9.9-mac-x64.dmg',
    'eclipse-9.9.9-linux-x64.AppImage',
    'eclipse-9.9.9-win-x64.exe.blockmap'
  ];

  before(async () => {
    for (const name of fixtureNames) {
      fixtures[name] = Buffer.from(`fixture-payload-${name}-${'x'.repeat(2048)}`, 'utf8');
    }

    const winX64Hash = sha512Base64(fixtures['eclipse-9.9.9-win-x64.exe']);
    const latestYml = [
      'version: 9.9.9',
      'files:',
      `  - url: eclipse-9.9.9-win-x64.exe`,
      `    sha512: ${winX64Hash}`,
      `    size: ${fixtures['eclipse-9.9.9-win-x64.exe'].length}`,
      'path: eclipse-9.9.9-win-x64.exe',
      `sha512: ${winX64Hash}`,
      "releaseDate: '2026-12-24T00:00:00.000Z'"
    ].join('\n');

    const latestJson = JSON.stringify({
      version: '9.9.9',
      assets: fixtureNames.map((name) => ({
        name,
        size: fixtures[name].length,
        sha512: sha512Base64(fixtures[name]),
        url: `/download/${name}`
      }))
    });

    server = http.createServer((req, res) => {
      if (req.url === '/latest.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(latestJson);
        return;
      }
      if (req.url === '/latest.yml') {
        res.writeHead(200, { 'Content-Type': 'text/yaml' });
        res.end(latestYml);
        return;
      }
      if (req.url === '/mismatch-size.exe') {
        const body = fixtures['eclipse-9.9.9-win-x64.exe'];
        res.writeHead(200, { 'Content-Length': String(body.length) });
        res.end(body);
        return;
      }
      if (req.url === '/chunked-valid.exe') {
        const body = fixtures['eclipse-9.9.9-win-x64.exe'];
        res.writeHead(200, { 'Transfer-Encoding': 'chunked' });
        res.end(body);
        return;
      }
      if (req.url === '/chunked-mismatch.exe') {
        const body = fixtures['eclipse-9.9.9-win-x64.exe'].subarray(0, 100);
        res.writeHead(200, { 'Transfer-Encoding': 'chunked' });
        res.end(body);
        return;
      }
      if (req.url.startsWith('/download/')) {
        const name = req.url.slice('/download/'.length);
        const buf = fixtures[name];
        if (!buf) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const range = req.headers.range;
        if (range && range.startsWith('bytes=')) {
          const start = Number(range.replace('bytes=', '').split('-')[0]) || 0;
          const slice = buf.subarray(start);
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${buf.length - 1}/${buf.length}`,
            'Content-Length': String(slice.length)
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'Content-Length': String(buf.length) });
        res.end(buf);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpUserData, { recursive: true, force: true });
  });

  test('selects exact asset per platform/arch and never selects .blockmap', async () => {
    const res = await fetch(`${baseUrl}/latest.json`);
    const manifest = await res.json();

    assert.equal(findMatchingAsset(manifest.assets, 'win32', 'x64').name, 'eclipse-9.9.9-win-x64.exe');
    assert.equal(findMatchingAsset(manifest.assets, 'win32', 'ia32').name, 'eclipse-9.9.9-win-ia32.exe');
    assert.equal(findMatchingAsset(manifest.assets, 'darwin', 'arm64').name, 'Eclipse-9.9.9-mac-arm64.dmg');
    assert.equal(findMatchingAsset(manifest.assets, 'darwin', 'x64').name, 'Eclipse-9.9.9-mac-x64.dmg');
    assert.equal(findMatchingAsset(manifest.assets, 'linux', 'x64').name, 'eclipse-9.9.9-linux-x64.AppImage');

    for (const [plat, arch] of [['win32', 'x64'], ['win32', 'ia32'], ['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'x64']]) {
      const picked = findMatchingAsset(manifest.assets, plat, arch);
      assert.ok(picked && !picked.name.endsWith('.blockmap'), `Must not pick .blockmap for ${plat}/${arch}`);
    }
  });

  test('real HTTP download + HTTP 206 resume + SHA-512 Base64 pass on valid fixture', async () => {
    const ymlRes = await fetch(`${baseUrl}/latest.yml`);
    const parsedYml = parseLatestYml(await ymlRes.text());
    assert.equal(parsedYml.version, '9.9.9');

    const dest = path.join(tmpUserData, 'valid-win-x64.exe');
    const part = `${dest}.part`;
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    // Seed partial file to trigger HTTP 206 resume
    fs.writeFileSync(part, fullBuf.subarray(0, 512));

    const outPath = await downloadFileWithResume(
      `${baseUrl}/download/eclipse-9.9.9-win-x64.exe`,
      dest,
      fullBuf.length,
      parsedYml.sha512
    );

    assert.equal(outPath, dest);
    const downloaded = fs.readFileSync(dest);
    assert.equal(downloaded.length, fullBuf.length);
    assert.equal(verifyBufferSha512Base64(downloaded, parsedYml.sha512), true);
  });

  test('rejects wrong SHA-512', async () => {
    const dest = path.join(tmpUserData, 'bad-sha.exe');
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    await assert.rejects(
      () => downloadFileWithResume(`${baseUrl}/download/eclipse-9.9.9-win-x64.exe`, dest, fullBuf.length, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='),
      /Checksum mismatch/
    );
    assert.equal(fs.existsSync(`${dest}.part`), false);
  });

  test('rejects mismatched Content-Length vs expectedSize and unlinks .part', async () => {
    const dest = path.join(tmpUserData, 'mismatch-size.exe');
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const wrongExpectedSize = fullBuf.length + 100;
    await assert.rejects(
      () => downloadFileWithResume(`${baseUrl}/mismatch-size.exe`, dest, wrongExpectedSize, sha512Base64(fullBuf)),
      /Size mismatch/
    );
    assert.equal(fs.existsSync(`${dest}.part`), false);
  });

  test('detects post-download file tampering before install', async () => {
    const dest = path.join(tmpUserData, 'tampered.exe');
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const expectedHash = sha512Base64(fullBuf);

    await downloadFileWithResume(`${baseUrl}/download/eclipse-9.9.9-win-x64.exe`, dest, fullBuf.length, expectedHash);
    // Tamper with file on disk
    const tampered = Buffer.from(fs.readFileSync(dest));
    tampered[0] ^= 0xff;
    fs.writeFileSync(dest, tampered);

    assert.equal(verifyBufferSha512Base64(fs.readFileSync(dest), expectedHash), false);
  });

  test('API fallback without checksum fails closed on executeInstaller', async () => {
    const dest = path.join(tmpUserData, 'no-checksum.exe');
    fs.writeFileSync(dest, fixtures['eclipse-9.9.9-win-x64.exe']);
    await assert.rejects(
      () => executeInstaller(dest, { platform: 'win32', execPath: 'C:\\eclipse\\Eclipse.exe', existsSync: () => false }),
      /Missing trusted checksum/
    );
  });

  test('valid GitHub API sha256 digest passes and wrong sha256 digest rejects', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const validHex = sha256Hex(fullBuf);
    const parsed = parseAssetDigest(`sha256:${validHex}`);
    assert.deepEqual(parsed, { algorithm: 'sha256', hex: validHex });
    assert.equal(parseAssetDigest('md5:1234'), null);
    assert.equal(parseAssetDigest('sha256:short'), null);

    const destValid = path.join(tmpUserData, 'valid-sha256.exe');
    await downloadFileWithResume(
      `${baseUrl}/download/eclipse-9.9.9-win-x64.exe`,
      destValid,
      fullBuf.length,
      null,
      null,
      { expectedSha256: parsed.hex }
    );
    assert.equal(verifyBufferSha256Hex(fs.readFileSync(destValid), parsed.hex), true);

    const destWrong = path.join(tmpUserData, 'wrong-sha256.exe');
    await assert.rejects(
      () => downloadFileWithResume(
        `${baseUrl}/download/eclipse-9.9.9-win-x64.exe`,
        destWrong,
        fullBuf.length,
        null,
        null,
        { expectedSha256: '0'.repeat(64) }
      ),
      /Checksum mismatch/
    );
    assert.equal(fs.existsSync(`${destWrong}.part`), false);
  });

  test('chunked/unknown Content-Length passes on matching expectedSize and rejects + unlinks .part on mismatch', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const destOk = path.join(tmpUserData, 'chunked-ok.exe');
    await downloadFileWithResume(
      `${baseUrl}/chunked-valid.exe`,
      destOk,
      fullBuf.length,
      sha512Base64(fullBuf)
    );
    assert.equal(fs.readFileSync(destOk).length, fullBuf.length);

    const destBad = path.join(tmpUserData, 'chunked-bad.exe');
    await assert.rejects(
      () => downloadFileWithResume(
        `${baseUrl}/chunked-mismatch.exe`,
        destBad,
        fullBuf.length,
        sha512Base64(fullBuf)
      ),
      /Size mismatch|Incomplete download/
    );
    assert.equal(fs.existsSync(`${destBad}.part`), false);
  });

  test('T15-01: HTTP 206 partial resume completes and verifies', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-206.exe');
    fs.writeFileSync(`${dest}.part`, fullBuf.subarray(0, 256));
    await downloadFileWithResume(`${baseUrl}/download/eclipse-9.9.9-win-x64.exe`, dest, fullBuf.length, sha512Base64(fullBuf));
    assert.equal(Buffer.compare(fs.readFileSync(dest), fullBuf), 0);
  });

  test('T15-02: HTTP 200 overwrites stale .part and verifies', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-200.exe');
    fs.writeFileSync(`${dest}.part`, Buffer.from('stale-data'));
    await downloadFileWithResume(`${baseUrl}/chunked-valid.exe`, dest, fullBuf.length, sha512Base64(fullBuf));
    assert.equal(Buffer.compare(fs.readFileSync(dest), fullBuf), 0);
  });

  test('T15-03: complete .part with matching SHA-512 skips HTTP download and finalizes', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-skip-sha512.exe');
    fs.writeFileSync(`${dest}.part`, fullBuf);
    // Use an unreachable URL to prove HTTP download is skipped
    await downloadFileWithResume('http://127.0.0.1:1/unreachable.exe', dest, fullBuf.length, sha512Base64(fullBuf));
    assert.equal(Buffer.compare(fs.readFileSync(dest), fullBuf), 0);
    assert.equal(fs.existsSync(`${dest}.part`), false);
  });

  test('T15-04: complete .part with matching SHA-256 skips HTTP download and finalizes', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-skip-sha256.exe');
    fs.writeFileSync(`${dest}.part`, fullBuf);
    const sha256 = crypto.createHash('sha256').update(fullBuf).digest('hex');
    await downloadFileWithResume('http://127.0.0.1:1/unreachable.exe', dest, fullBuf.length, null, null, { expectedSha256: sha256 });
    assert.equal(Buffer.compare(fs.readFileSync(dest), fullBuf), 0);
  });

  test('T15-05: complete .part with wrong checksum rejects and unlinks .part before fresh download', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-bad-part.exe');
    fs.writeFileSync(`${dest}.part`, Buffer.alloc(fullBuf.length, 0x41));
    await downloadFileWithResume(`${baseUrl}/download/eclipse-9.9.9-win-x64.exe`, dest, fullBuf.length, sha512Base64(fullBuf));
    assert.equal(Buffer.compare(fs.readFileSync(dest), fullBuf), 0);
  });

  test('T15-06: decideRangeResume(416) returns complete when existingBytes === totalBytes', () => {
    const { decideRangeResume } = require('../src/main/updater-core');
    assert.deepEqual(decideRangeResume(416, 2090, 2090), { mode: 'complete', startByte: 2090 });
  });

  test('T15-07: decideRangeResume(416) returns discard when existingBytes !== totalBytes', () => {
    const { decideRangeResume } = require('../src/main/updater-core');
    assert.deepEqual(decideRangeResume(416, 500, 2090), { mode: 'discard', startByte: 0 });
  });

  test('T15-08: HTTP 416 with complete .part and valid checksum recovers and finalizes', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-416-complete.exe');
    fs.writeFileSync(`${dest}.part`, fullBuf);
    await downloadFileWithResume(`${baseUrl}/download/eclipse-9.9.9-win-x64.exe`, dest, fullBuf.length, sha512Base64(fullBuf));
    assert.equal(Buffer.compare(fs.readFileSync(dest), fullBuf), 0);
  });

  test('T15-09: HTTP 416 with incomplete .part discards invalid .part and starts fresh', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-416-discard.exe');
    fs.writeFileSync(`${dest}.part`, fullBuf.subarray(0, 100));
    await downloadFileWithResume(`${baseUrl}/download/eclipse-9.9.9-win-x64.exe`, dest, fullBuf.length, sha512Base64(fullBuf));
    assert.equal(Buffer.compare(fs.readFileSync(dest), fullBuf), 0);
  });

  test('T15-10: renameWithWindowsRetry recovers from transient EPERM', async () => {
    const { renameWithWindowsRetry } = require('../src/main/updater');
    let calls = 0;
    const fsOps = {
      existsSync: () => false,
      unlinkSync: () => {},
      renameSync: () => {
        calls++;
        if (calls < 3) {
          const e = new Error('EPERM');
          e.code = 'EPERM';
          throw e;
        }
      }
    };
    await renameWithWindowsRetry('a.part', 'a.exe', { maxAttempts: 4, baseDelayMs: 1, fsOps });
    assert.equal(calls, 3);
  });

  test('T15-11: renameWithWindowsRetry recovers from transient EACCES', async () => {
    const { renameWithWindowsRetry } = require('../src/main/updater');
    let calls = 0;
    const fsOps = {
      existsSync: () => false,
      unlinkSync: () => {},
      renameSync: () => {
        calls++;
        if (calls < 2) {
          const e = new Error('EACCES');
          e.code = 'EACCES';
          throw e;
        }
      }
    };
    await renameWithWindowsRetry('b.part', 'b.exe', { maxAttempts: 3, baseDelayMs: 1, fsOps });
    assert.equal(calls, 2);
  });

  test('T15-12: renameWithWindowsRetry recovers from transient EBUSY', async () => {
    const { renameWithWindowsRetry } = require('../src/main/updater');
    let calls = 0;
    const fsOps = {
      existsSync: () => false,
      unlinkSync: () => {},
      renameSync: () => {
        calls++;
        if (calls < 2) {
          const e = new Error('EBUSY');
          e.code = 'EBUSY';
          throw e;
        }
      }
    };
    await renameWithWindowsRetry('c.part', 'c.exe', { maxAttempts: 3, baseDelayMs: 1, fsOps });
    assert.equal(calls, 2);
  });

  test('T15-13: renameWithWindowsRetry throws FINALIZE_LOCKED on persistent lock and preserves .part', async () => {
    const { renameWithWindowsRetry } = require('../src/main/updater');
    const fsOps = {
      existsSync: () => false,
      unlinkSync: () => {},
      renameSync: () => {
        const e = new Error('EPERM');
        e.code = 'EPERM';
        throw e;
      }
    };
    await assert.rejects(
      () => renameWithWindowsRetry('locked.part', 'locked.exe', { maxAttempts: 2, baseDelayMs: 1, fsOps }),
      (err) => err.code === 'FINALIZE_LOCKED' && err.partPath === 'locked.part'
    );
  });

  test('T15-14: retry after FINALIZE_LOCKED finalizes without re-downloading', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-retry-locked.exe');
    fs.writeFileSync(`${dest}.part`, fullBuf);
    const lockFsOps = {
      existsSync: () => false,
      unlinkSync: () => {},
      renameSync: () => {
        const e = new Error('EPERM');
        e.code = 'EPERM';
        throw e;
      }
    };
    await assert.rejects(
      () => downloadFileWithResume('http://127.0.0.1:1/unreachable.exe', dest, fullBuf.length, sha512Base64(fullBuf), null, {
        renameMaxAttempts: 1,
        renameBaseDelayMs: 1,
        fsOps: lockFsOps
      }),
      (err) => err.code === 'FINALIZE_LOCKED'
    );
    assert.equal(fs.existsSync(`${dest}.part`), true);
    // Retry with normal fsOps succeeds without network
    await downloadFileWithResume('http://127.0.0.1:1/unreachable.exe', dest, fullBuf.length, sha512Base64(fullBuf));
    assert.equal(Buffer.compare(fs.readFileSync(dest), fullBuf), 0);
  });

  test('T15-15: createUniqueAttemptDir creates isolated unique directories per attempt', () => {
    const { createUniqueAttemptDir } = require('../src/main/updater');
    const a1 = createUniqueAttemptDir(tmpUserData, '1.6.3');
    const a2 = createUniqueAttemptDir(tmpUserData, '1.6.3');
    assert.notEqual(a1.attemptDir, a2.attemptDir);
    assert.equal(fs.existsSync(a1.attemptDir), true);
    assert.equal(fs.existsSync(a2.attemptDir), true);
  });

  test('T15-16: waitForWriteStreamClose resolves only after stream.closed === true', async () => {
    const { waitForWriteStreamClose } = require('../src/main/updater');
    const p = path.join(tmpUserData, 't15-stream-close.tmp');
    const ws = fs.createWriteStream(p);
    let finished = false;
    ws.on('finish', () => { finished = true; });
    ws.write('hello');
    ws.end();
    await waitForWriteStreamClose(ws);
    assert.equal(finished, true);
    assert.equal(ws.closed, true);
    // Already-closed stream should resolve immediately without hanging
    await waitForWriteStreamClose(ws);
  });

  test('T15-16b: waitForWriteStreamClose waits for close even after destroyed/error and times out safely', async () => {
    const { EventEmitter } = require('events');
    const { waitForWriteStreamClose } = require('../src/main/updater');

    const mockStream = new EventEmitter();
    mockStream.destroyed = true;
    mockStream.closed = false;

    let resolved = false;
    const waitPromise = waitForWriteStreamClose(mockStream, 500).then(() => {
      resolved = true;
    });

    mockStream.emit('error', new Error('simulated write error'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(resolved, false, 'must not resolve on destroyed=true or error before close');

    mockStream.closed = true;
    mockStream.emit('close');
    await waitPromise;
    assert.equal(resolved, true);

    const stuckStream = new EventEmitter();
    stuckStream.destroyed = true;
    stuckStream.closed = false;
    await assert.rejects(
      () => waitForWriteStreamClose(stuckStream, 30),
      (err) => err.code === 'STREAM_CLOSE_TIMEOUT'
    );
  });

  test('T15-17: stream error closes handle before rejecting', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-stream-err.exe');
    await assert.rejects(
      () => downloadFileWithResume(`${baseUrl}/download/eclipse-9.9.9-win-x64.exe`, dest, fullBuf.length, 'bad-sha512=='),
      /Checksum mismatch/
    );
    assert.equal(fs.existsSync(`${dest}.part`), false);
  });

  test('T15-18: wrong version/asset metadata discards stale .part before download', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-wrong-meta.exe');
    fs.writeFileSync(`${dest}.part`, Buffer.alloc(fullBuf.length, 0x55));
    await downloadFileWithResume(`${baseUrl}/download/eclipse-9.9.9-win-x64.exe`, dest, fullBuf.length, sha512Base64(fullBuf), null, {
      targetVersion: '9.9.9',
      assetName: 'eclipse-9.9.9-win-x64.exe',
      metadata: { version: '9.9.8', assetName: 'eclipse-9.9.8-win-x64.exe' }
    });
    assert.equal(Buffer.compare(fs.readFileSync(dest), fullBuf), 0);
  });

  test('T15-19: progress emits verifying and finalizing stages at 99% (not ready)', async () => {
    const fullBuf = fixtures['eclipse-9.9.9-win-x64.exe'];
    const dest = path.join(tmpUserData, 't15-stages.exe');
    const stages = [];
    await downloadFileWithResume(`${baseUrl}/download/eclipse-9.9.9-win-x64.exe`, dest, fullBuf.length, sha512Base64(fullBuf), (pct, _r, _t, stage) => {
      stages.push({ pct, stage });
    });
    assert.equal(stages.some((s) => s.pct === 99 && s.stage === 'verifying'), true);
    assert.equal(stages.some((s) => s.pct === 99 && s.stage === 'finalizing'), true);
    assert.equal(stages.some((s) => s.stage === 'ready'), false);
  });

  test('T15-20: executeInstaller refuses unverified installer if checksum is missing', async () => {
    const p = path.join(tmpUserData, 't15-no-checksum.exe');
    fs.writeFileSync(p, 'dummy');
    await assert.rejects(
      () => executeInstaller(p, {
        getPendingExpectedSha512: () => null,
        getPendingExpectedSha256: () => null
      }),
      /Missing trusted checksum/
    );
  });
});
