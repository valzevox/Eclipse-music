const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const stream = require('node:stream');

test('Audio Proxy: 256 KiB probe caches chunk and serves subsequent exact range', async () => {
  let upstreamHits = 0;
  const dummyAudio = Buffer.alloc(500000, 0x41); // 500 KB dummy audio

  // Mock upstream media server
  const upstreamServer = http.createServer((req, res) => {
    upstreamHits++;
    const range = req.headers['range'];
    if (range === 'bytes=0-262143') {
      res.writeHead(206, {
        'Content-Type': 'audio/mp4',
        'Content-Range': 'bytes 0-262143/500000',
        'Content-Length': '262144',
        'Accept-Ranges': 'bytes'
      });
      res.end(dummyAudio.subarray(0, 262144));
    } else {
      res.writeHead(200, {
        'Content-Type': 'audio/mp4',
        'Content-Length': '500000'
      });
      res.end(dummyAudio);
    }
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const upstreamPort = upstreamServer.address().port;
  const targetMediaUrl = `http://cdn.eclipsestream.org:${upstreamPort}/audio.mp4`;

  try {
    const { handleAudioProxy } = require('../src/server/server.js');

    const customPinLookup = async (hostname) => {
      return [{ address: '93.184.216.34', family: 4 }];
    };

    const customHttpClient = {
      request: (targetUrl, requestOpts, callback) => {
        const parsedTarget = new URL(targetUrl);
        return http.request({
          ...requestOpts,
          host: '127.0.0.1',
          port: upstreamPort,
          path: parsedTarget.pathname + parsedTarget.search
        }, callback);
      }
    };

    // 1. Initial 256 KiB probe
    const mockReq1 = new stream.PassThrough();
    mockReq1.method = 'GET';
    mockReq1.headers = { range: 'bytes=0-262143' };
    mockReq1.end();

    let statusCode1 = 0;
    let headers1 = {};
    const chunks1 = [];
    const mockRes1 = new stream.PassThrough();
    mockRes1.writeHead = (st, hdrs) => { statusCode1 = st; headers1 = hdrs; };
    mockRes1.on('data', (c) => chunks1.push(c));

    const done1 = new Promise((resolve) => {
      mockRes1.on('finish', resolve);
      mockRes1.on('end', resolve);
    });

    await handleAudioProxy(mockReq1, mockRes1, targetMediaUrl, 5, null, { lookup: customPinLookup, httpClient: customHttpClient });
    await done1;

    assert.strictEqual(statusCode1, 206);
    assert.strictEqual(chunks1.reduce((a, b) => a + b.length, 0), 262144);
    assert.strictEqual(upstreamHits, 1);

    // 2. Second request with exact range bytes=0-262143 should be served from memory cache
    const mockReq2 = new stream.PassThrough();
    mockReq2.method = 'GET';
    mockReq2.headers = { range: 'bytes=0-262143' };
    mockReq2.end();

    let statusCode2 = 0;
    let headers2 = {};
    const chunks2 = [];
    const mockRes2 = new stream.PassThrough();
    mockRes2.writeHead = (st, hdrs) => { statusCode2 = st; headers2 = hdrs; };
    mockRes2.on('data', (c) => chunks2.push(c));

    const done2 = new Promise((resolve) => {
      mockRes2.on('finish', resolve);
      mockRes2.on('end', resolve);
    });

    await handleAudioProxy(mockReq2, mockRes2, targetMediaUrl, 5, null, { lookup: customPinLookup, httpClient: customHttpClient });
    await done2;

    assert.strictEqual(statusCode2, 206);
    assert.strictEqual(chunks2.reduce((a, b) => a + b.length, 0), 262144);
    assert.strictEqual(upstreamHits, 1); // No second upstream request! Served from streamInitialChunkCache
  } finally {
    upstreamServer.close();
  }
});

test('Audio Proxy: googlevideo.com open-ended bytes=0-, seek bytes=65536-, and missing Range use bounded chunks (no 403)', async () => {
  const totalSize = 2 * 1024 * 1024 + 12345; // > 1.5 MiB chunk size to exercise multi-chunk streaming
  const dummyAudio = Buffer.alloc(totalSize);
  for (let i = 0; i < totalSize; i++) dummyAudio[i] = i & 0xff;

  const seenRanges = [];
  const upstreamServer = http.createServer((req, res) => {
    const range = req.headers['range'];
    seenRanges.push(range || '<none>');
    // Simulate googlevideo.com c=IOS rejecting open-ended or missing Range with 403
    if (!range || /^bytes=\d+-\s*$/i.test(range)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden open-ended range');
    }
    const m = /^bytes=(\d+)-(\d+)$/i.exec(range);
    if (!m) {
      res.writeHead(400);
      return res.end('Bad range');
    }
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), totalSize - 1);
    const slice = dummyAudio.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Content-Length': String(slice.length),
      'Accept-Ranges': 'bytes'
    });
    res.end(slice);
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const upstreamPort = upstreamServer.address().port;
  const targetMediaUrl = `http://rr1---sn-test.googlevideo.com:${upstreamPort}/videoplayback?c=IOS&mime=audio%2Fmp4`;

  const { handleAudioProxy } = require('../src/server/server.js');
  const customPinLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const customHttpClient = {
    request: (targetUrl, requestOpts, callback) => {
      const parsedTarget = new URL(targetUrl);
      return http.request({
        ...requestOpts,
        host: '127.0.0.1',
        port: upstreamPort,
        path: parsedTarget.pathname + parsedTarget.search
      }, callback);
    }
  };

  const runProxyReq = async (rangeHeader) => {
    const mockReq = new stream.PassThrough();
    mockReq.method = 'GET';
    mockReq.headers = rangeHeader ? { range: rangeHeader } : {};
    mockReq.end();

    let statusCode = 0;
    let headers = {};
    const chunks = [];
    const mockRes = new stream.PassThrough();
    mockRes.writeHead = (st, hdrs) => { statusCode = st; headers = hdrs; };
    mockRes.on('data', (c) => chunks.push(c));

    const done = new Promise((resolve) => {
      mockRes.on('finish', resolve);
      mockRes.on('end', resolve);
    });

    await handleAudioProxy(mockReq, mockRes, targetMediaUrl, 5, null, { lookup: customPinLookup, httpClient: customHttpClient });
    await done;
    return { statusCode, headers, body: Buffer.concat(chunks) };
  };

  try {
    // 1. Open-ended Range: bytes=0-
    const r1 = await runProxyReq('bytes=0-');
    assert.strictEqual(r1.statusCode, 206);
    assert.strictEqual(r1.headers['Content-Range'], `bytes 0-${totalSize - 1}/${totalSize}`);
    assert.strictEqual(r1.headers['Accept-Ranges'], 'bytes');
    assert.strictEqual(r1.headers['Content-Type'], 'audio/mp4');
    assert.strictEqual(r1.headers['Content-Length'], String(totalSize));
    assert.ok(r1.body.equals(dummyAudio), 'open-ended bytes=0- body mismatch');

    // 2. Seek open-ended Range: bytes=65536-
    const r2 = await runProxyReq('bytes=65536-');
    assert.strictEqual(r2.statusCode, 206);
    assert.strictEqual(r2.headers['Content-Range'], `bytes 65536-${totalSize - 1}/${totalSize}`);
    assert.strictEqual(r2.headers['Accept-Ranges'], 'bytes');
    assert.strictEqual(r2.headers['Content-Length'], String(totalSize - 65536));
    assert.ok(r2.body.equals(dummyAudio.subarray(65536)), 'seek bytes=65536- body mismatch');

    // 3. Missing Range header
    const r3 = await runProxyReq(null);
    assert.strictEqual(r3.statusCode, 200);
    assert.strictEqual(r3.headers['Accept-Ranges'], 'bytes');
    assert.strictEqual(r3.headers['Content-Length'], String(totalSize));
    assert.ok(r3.body.equals(dummyAudio), 'missing Range body mismatch');

    // Verify upstream never received an open-ended or missing Range
    for (const r of seenRanges) {
      assert.match(r, /^bytes=\d+-\d+$/, `Unexpected upstream Range header: ${r}`);
    }
  } finally {
    upstreamServer.close();
  }
});

function makeProxyHelpers(upstreamPort) {
  const { handleAudioProxy } = require('../src/server/server.js');
  const customPinLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const customHttpClient = {
    request: (targetUrl, requestOpts, callback) => {
      const parsedTarget = new URL(targetUrl);
      return http.request({
        ...requestOpts,
        host: '127.0.0.1',
        port: upstreamPort,
        path: parsedTarget.pathname + parsedTarget.search
      }, callback);
    }
  };
  const runProxyReq = async (targetMediaUrl, rangeHeader, method = 'GET') => {
    const mockReq = new stream.PassThrough();
    mockReq.method = method;
    mockReq.headers = rangeHeader ? { range: rangeHeader } : {};
    mockReq.end();

    let statusCode = 0;
    let headers = {};
    const chunks = [];
    const mockRes = new stream.PassThrough();
    mockRes.writeHead = (st, hdrs) => { statusCode = st; headers = hdrs; };
    mockRes.on('data', (c) => chunks.push(c));

    const done = new Promise((resolve) => {
      mockRes.on('finish', resolve);
      mockRes.on('end', resolve);
      mockRes.on('close', resolve);
    });

    await handleAudioProxy(mockReq, mockRes, targetMediaUrl, 5, null, { lookup: customPinLookup, httpClient: customHttpClient });
    await done;
    return { statusCode, headers, body: Buffer.concat(chunks) };
  };
  return { handleAudioProxy, customPinLookup, customHttpClient, runProxyReq };
}

test('Audio Proxy P1-1 (1): valid 206 Content-Range across consecutive chunks + HEAD + bounded Range', async () => {
  const totalSize = 1200 * 1024; // > 2 chunks (512 KiB each)
  const fixture = Buffer.alloc(totalSize);
  for (let i = 0; i < totalSize; i++) fixture[i] = (i * 7 + 13) & 0xff;

  const upstreamServer = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/i.exec(req.headers['range'] || '');
    if (!m) { res.writeHead(403); return res.end(); }
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), totalSize - 1);
    const slice = fixture.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Content-Length': String(slice.length),
      'Accept-Ranges': 'bytes'
    });
    res.end(slice);
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const port = upstreamServer.address().port;
  const url = `http://rr2---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&mime=audio%2Fmp4&id=p1_1`;
  const { runProxyReq } = makeProxyHelpers(port);

  try {
    const headRes = await runProxyReq(url, 'bytes=0-', 'HEAD');
    assert.strictEqual(headRes.statusCode, 200);
    assert.strictEqual(headRes.headers['Content-Range'], undefined);
    assert.strictEqual(headRes.headers['Content-Length'], String(totalSize));
    assert.strictEqual(headRes.body.length, 0);

    const bounded = await runProxyReq(url, 'bytes=1000-700000');
    assert.strictEqual(bounded.statusCode, 206);
    assert.strictEqual(bounded.headers['Content-Range'], `bytes 1000-700000/${totalSize}`);
    assert.strictEqual(bounded.headers['Content-Length'], String(699001));
    assert.ok(bounded.body.equals(fixture.subarray(1000, 700001)));
  } finally {
    upstreamServer.close();
  }
});

test('Audio Proxy P1-1 (2): upstream returning 200 at pos > 0 is rejected (502) or falls back to ?range=', async () => {
  const totalSize = 700 * 1024;
  const fixture = Buffer.alloc(totalSize);
  for (let i = 0; i < totalSize; i++) fixture[i] = (i + 3) & 0xff;

  let allowQueryRange = false;
  const upstreamServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const qRange = u.searchParams.get('range');
    if (allowQueryRange && qRange) {
      const [s, e] = qRange.split('-').map(Number);
      const end = Math.min(e, totalSize - 1);
      const slice = fixture.subarray(s, end + 1);
      res.writeHead(206, {
        'Content-Type': 'audio/mp4',
        'Content-Range': `bytes ${s}-${end}/${totalSize}`,
        'Content-Length': String(slice.length)
      });
      return res.end(slice);
    }
    // Ignore Range header and return 200 full file from byte 0
    res.writeHead(200, {
      'Content-Type': 'audio/mp4',
      'Content-Length': String(totalSize)
    });
    res.end(fixture);
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const port = upstreamServer.address().port;
  const url = `http://rr3---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&mime=audio%2Fmp4&id=p1_2`;
  const { runProxyReq } = makeProxyHelpers(port);

  try {
    // Case A: upstream ignores both Range header and ?range= -> must return 502, never byte-0 data
    const rFail = await runProxyReq(url, 'bytes=65536-');
    assert.strictEqual(rFail.statusCode, 502);
    assert.strictEqual(rFail.body.toString(), 'Proxy error');

    // Case B: upstream ignores Range header but honors ?range= fallback -> must serve exact offset 65536
    allowQueryRange = true;
    const rOk = await runProxyReq(url, 'bytes=65536-');
    assert.strictEqual(rOk.statusCode, 206);
    assert.strictEqual(rOk.headers['Content-Range'], `bytes 65536-${totalSize - 1}/${totalSize}`);
    assert.ok(rOk.body.equals(fixture.subarray(65536)));
  } finally {
    upstreamServer.close();
  }
});

test('Audio Proxy P1-1 (3): upstream returning 200 at byte 0 produces consistent headers and body', async () => {
  const totalSize = 600 * 1024;
  const fixture = Buffer.alloc(totalSize);
  for (let i = 0; i < totalSize; i++) fixture[i] = (i * 5) & 0xff;

  const upstreamServer = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'audio/mp4',
      'Content-Length': String(totalSize)
    });
    res.end(fixture);
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const port = upstreamServer.address().port;
  const url = `http://rr4---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&mime=audio%2Fmp4&id=p1_3`;
  const { runProxyReq } = makeProxyHelpers(port);

  try {
    const full = await runProxyReq(url, null);
    assert.strictEqual(full.statusCode, 200);
    assert.strictEqual(full.headers['Content-Length'], String(totalSize));
    assert.ok(full.body.equals(fixture));

    const openZero = await runProxyReq(url, 'bytes=0-');
    assert.strictEqual(openZero.statusCode, 206);
    assert.strictEqual(openZero.headers['Content-Range'], `bytes 0-${totalSize - 1}/${totalSize}`);
    assert.strictEqual(openZero.headers['Content-Length'], String(totalSize));
    assert.ok(openZero.body.equals(fixture));
  } finally {
    upstreamServer.close();
  }
});

test('Audio Proxy P1-1 (4): mismatched Content-Range or short body is rejected/retried without corrupted audio', async () => {
  const totalSize = 600 * 1024;
  const fixture = Buffer.alloc(totalSize);
  for (let i = 0; i < totalSize; i++) fixture[i] = (i * 11) & 0xff;

  let mode = 'mismatch-then-ok';
  let hits = 0;
  const upstreamServer = http.createServer((req, res) => {
    hits++;
    const m = /^bytes=(\d+)-(\d+)$/i.exec(req.headers['range'] || '');
    const u = new URL(req.url, 'http://127.0.0.1');
    const q = u.searchParams.get('range');
    const [start, reqEnd] = m ? [Number(m[1]), Number(m[2])] : q.split('-').map(Number);
    const end = Math.min(reqEnd, totalSize - 1);
    const slice = fixture.subarray(start, end + 1);

    if (mode === 'mismatch-then-ok' && hits === 2) {
      // Wrong start/total on first chunk attempt
      res.writeHead(206, {
        'Content-Type': 'audio/mp4',
        'Content-Range': `bytes ${start + 10}-${end}/${totalSize + 99}`,
        'Content-Length': String(slice.length)
      });
      return res.end(slice);
    }
    if (mode === 'short-then-ok' && hits === 2) {
      // Short body (truncated before expectedLen)
      res.writeHead(206, {
        'Content-Type': 'audio/mp4',
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(slice.length)
      });
      res.write(slice.subarray(0, Math.max(1, slice.length - 100)));
      return res.destroy();
    }
    if (mode === 'always-mismatch' && hits > 1) {
      res.writeHead(206, {
        'Content-Type': 'audio/mp4',
        'Content-Range': `bytes 0-${end}/${totalSize + 1}`,
        'Content-Length': String(slice.length)
      });
      return res.end(slice);
    }

    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Content-Length': String(slice.length)
    });
    res.end(slice);
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const port = upstreamServer.address().port;
  const { runProxyReq } = makeProxyHelpers(port);

  try {
    mode = 'mismatch-then-ok';
    hits = 0;
    const r1 = await runProxyReq(`http://rr5---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&id=p1_4a`, 'bytes=0-');
    assert.strictEqual(r1.statusCode, 206);
    assert.ok(r1.body.equals(fixture), 'retry after Content-Range mismatch must yield exact fixture');

    mode = 'short-then-ok';
    hits = 0;
    const r2 = await runProxyReq(`http://rr5---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&id=p1_4b`, 'bytes=0-');
    assert.strictEqual(r2.statusCode, 206);
    assert.ok(r2.body.equals(fixture), 'retry after short body must yield exact fixture');

    mode = 'always-mismatch';
    hits = 0;
    const r3 = await runProxyReq(`http://rr5---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&id=p1_4c`, 'bytes=0-');
    assert.strictEqual(r3.statusCode, 502);
  } finally {
    upstreamServer.close();
  }
});

test('Audio Proxy P1-1 (5): multi-position seek + sequential read is byte-for-byte identical to fixture', async () => {
  const totalSize = 1600 * 1024 + 777;
  const fixture = Buffer.alloc(totalSize);
  for (let i = 0; i < totalSize; i++) fixture[i] = (i * 17 + (i >> 8)) & 0xff;

  const upstreamServer = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/i.exec(req.headers['range'] || '');
    if (!m) { res.writeHead(403); return res.end(); }
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), totalSize - 1);
    const slice = fixture.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Content-Length': String(slice.length)
    });
    res.end(slice);
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const port = upstreamServer.address().port;
  const url = `http://rr6---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&mime=audio%2Fmp4&id=p1_5`;
  const { runProxyReq } = makeProxyHelpers(port);

  try {
    for (const offset of [0, 12345, 524288, 1048576 + 333]) {
      const r = await runProxyReq(url, `bytes=${offset}-`);
      assert.strictEqual(r.statusCode, 206);
      assert.ok(r.body.equals(fixture.subarray(offset)), `seek offset ${offset} mismatch`);
    }
  } finally {
    upstreamServer.close();
  }
});

test('Audio Proxy P1-1 (6): client abort mid-chunk destroys upstream request and timers', async () => {
  const totalSize = 1024 * 1024;
  let upstreamDestroyed = false;
  let activeUpstreamRes = null;

  const upstreamServer = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/i.exec(req.headers['range'] || '');
    const start = m ? Number(m[1]) : 0;
    const end = m ? Math.min(Number(m[2]), totalSize - 1) : totalSize - 1;
    const len = end - start + 1;
    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Content-Length': String(len)
    });
    if (len <= 2) {
      return res.end(Buffer.alloc(len, 0x55));
    }
    activeUpstreamRes = res;
    res.write(Buffer.alloc(1024, 0x55));
    req.on('close', () => {
      upstreamDestroyed = true;
    });
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const port = upstreamServer.address().port;
  const url = `http://rr7---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&mime=audio%2Fmp4&id=p1_6`;
  const { handleAudioProxy, customPinLookup, customHttpClient } = makeProxyHelpers(port);

  try {
    const mockReq = new stream.PassThrough();
    mockReq.method = 'GET';
    mockReq.headers = { range: 'bytes=0-' };
    mockReq.end();

    const mockRes = new stream.PassThrough();
    mockRes.writeHead = () => {};

    const proxyPromise = handleAudioProxy(mockReq, mockRes, url, 5, null, { lookup: customPinLookup, httpClient: customHttpClient });

    // Wait until upstream starts streaming the 512 KiB chunk, then abort client
    await new Promise((resolve) => {
      const iv = setInterval(() => {
        if (activeUpstreamRes) {
          clearInterval(iv);
          resolve();
        }
      }, 10);
    });

    mockReq.emit('aborted');
    mockRes.destroy();
    await proxyPromise;
    await new Promise(r => setTimeout(r, 50));

    assert.strictEqual(upstreamDestroyed, true, 'upstream request must be destroyed on client abort');
  } finally {
    if (activeUpstreamRes && !activeUpstreamRes.destroyed) activeUpstreamRes.destroy();
    upstreamServer.close();
  }
});

test('Audio Proxy P1-1 (7): ?range= returning HTTP 200 exact slice (never 206) handles seek, multi-chunk, HEAD, and unknown total', async () => {
  const totalSize = 1200 * 1024 + 777; // > 2 chunks (512 KiB each)
  const fixture = Buffer.alloc(totalSize);
  for (let i = 0; i < totalSize; i++) fixture[i] = (i * 13 + 5) & 0xff;

  const upstreamServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const qRange = u.searchParams.get('range');
    if (!qRange) {
      // Upstream rejects Range header and only accepts ?range=
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden without ?range=');
    }
    const [s, e] = qRange.split('-').map(Number);
    if (s >= totalSize) {
      res.writeHead(416);
      return res.end();
    }
    const end = Math.min(e, totalSize - 1);
    const slice = fixture.subarray(s, end + 1);
    // Always return HTTP 200 with exact slice bytes (never 206, no Content-Range)
    res.writeHead(200, {
      'Content-Type': 'audio/mp4',
      'Content-Length': String(slice.length)
    });
    res.end(slice);
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const port = upstreamServer.address().port;
  const { runProxyReq } = makeProxyHelpers(port);

  try {
    // 1. Unknown total length (no clen): probe 0-1 returns 200 Content-Length: 2 -> must NOT treat 2 as total or 416
    const urlNoClen = `http://rr8---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&mime=audio%2Fmp4&id=p1_7_noclen`;

    const headNoClen = await runProxyReq(urlNoClen, 'bytes=0-', 'HEAD');
    assert.strictEqual(headNoClen.statusCode, 200);
    assert.strictEqual(headNoClen.headers['Content-Length'], undefined);
    assert.strictEqual(headNoClen.headers['Content-Range'], undefined);
    assert.strictEqual(headNoClen.body.length, 0);

    // Subsequent request on same URL must NOT return 416 (total must not be cached as 2)
    // and must return 206 Partial Content with /* when hadRange is true
    const fullNoClen = await runProxyReq(urlNoClen, 'bytes=0-');
    assert.strictEqual(fullNoClen.statusCode, 206);
    assert.strictEqual(fullNoClen.headers['Content-Range'], `bytes 0-${totalSize - 1}/*`);
    assert.strictEqual(fullNoClen.headers['Content-Length'], String(totalSize));
    assert.ok(fullNoClen.body.equals(fixture), 'multi-chunk sequential read without clen must match fixture');

    // Seek without clen must return 206 with bytes 65536-<end>/* (never 200, never 416)
    const seekNoClen = await runProxyReq(urlNoClen, 'bytes=65536-');
    assert.strictEqual(seekNoClen.statusCode, 206);
    assert.strictEqual(seekNoClen.headers['Content-Range'], `bytes 65536-${totalSize - 1}/*`);
    assert.strictEqual(seekNoClen.headers['Content-Length'], String(totalSize - 65536));
    assert.ok(seekNoClen.body.equals(fixture.subarray(65536)), 'seek bytes=65536- without clen must match fixture');

    // Closed range without clen must return 206 with exact Content-Range bytes 65536-131071/*
    const closedNoClen = await runProxyReq(urlNoClen, 'bytes=65536-131071');
    assert.strictEqual(closedNoClen.statusCode, 206);
    assert.strictEqual(closedNoClen.headers['Content-Range'], 'bytes 65536-131071/*');
    assert.strictEqual(closedNoClen.headers['Content-Length'], String(65536));
    assert.ok(closedNoClen.body.equals(fixture.subarray(65536, 131072)), 'closed range bytes=65536-131071 without clen must match fixture');

    // 2. Known total length via clen query param
    const urlWithClen = `http://rr8---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&mime=audio%2Fmp4&clen=${totalSize}&id=p1_7_clen`;

    const headWithClen = await runProxyReq(urlWithClen, 'bytes=65536-131071', 'HEAD');
    assert.strictEqual(headWithClen.statusCode, 200);
    assert.strictEqual(headWithClen.headers['Content-Range'], undefined);
    assert.strictEqual(headWithClen.headers['Content-Length'], String(totalSize));
    assert.strictEqual(headWithClen.body.length, 0);

    const multiWithClen = await runProxyReq(urlWithClen, 'bytes=0-');
    assert.strictEqual(multiWithClen.statusCode, 206);
    assert.strictEqual(multiWithClen.headers['Content-Range'], `bytes 0-${totalSize - 1}/${totalSize}`);
    assert.strictEqual(multiWithClen.headers['Content-Length'], String(totalSize));
    assert.ok(multiWithClen.body.equals(fixture), 'multi-chunk sequential read with clen must match fixture');

    const seekWithClen = await runProxyReq(urlWithClen, `bytes=65536-${totalSize - 1}`);
    assert.strictEqual(seekWithClen.statusCode, 206);
    assert.strictEqual(seekWithClen.headers['Content-Range'], `bytes 65536-${totalSize - 1}/${totalSize}`);
    assert.strictEqual(seekWithClen.headers['Content-Length'], String(totalSize - 65536));
    assert.ok(seekWithClen.body.equals(fixture.subarray(65536)), 'seek bytes=65536-... with clen must match fixture');
  } finally {
    upstreamServer.close();
  }
});

test('Audio Proxy P1-1 (8): wrong byte count on ?range= 200 and seek offset rejection never fall back to byte 0', async () => {
  const totalSize = 700 * 1024;
  const fixture = Buffer.alloc(totalSize);
  for (let i = 0; i < totalSize; i++) fixture[i] = (i * 19 + 1) & 0xff;

  let mode = 'wrong-count-over';
  const upstreamServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const qRange = u.searchParams.get('range');
    if (mode === 'reject-seek') {
      const m = /^bytes=(\d+)-(\d+)$/i.exec(req.headers['range'] || '');
      const start = m ? Number(m[1]) : (qRange ? Number(qRange.split('-')[0]) : 0);
      if (start > 0) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Seek forbidden');
      }
      res.writeHead(200, { 'Content-Type': 'audio/mp4', 'Content-Length': String(totalSize) });
      return res.end(fixture);
    }
    if (!qRange) {
      res.writeHead(403);
      return res.end();
    }
    const [s, e] = qRange.split('-').map(Number);
    const expectedLen = Math.min(e, totalSize - 1) - s + 1;
    if (mode === 'wrong-count-over') {
      const bad = Buffer.alloc(expectedLen + 10, 0xaa);
      res.writeHead(200, { 'Content-Type': 'audio/mp4', 'Content-Length': String(bad.length) });
      return res.end(bad);
    }
    if (mode === 'wrong-count-under') {
      const bad = Buffer.alloc(Math.max(1, expectedLen - 10), 0xbb);
      res.writeHead(200, { 'Content-Type': 'audio/mp4', 'Content-Length': String(bad.length) });
      return res.end(bad);
    }
    res.writeHead(500);
    res.end();
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const port = upstreamServer.address().port;
  const { runProxyReq } = makeProxyHelpers(port);

  try {
    mode = 'wrong-count-over';
    const rOver = await runProxyReq(`http://rr9---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&id=p1_8a`, 'bytes=0-');
    assert.strictEqual(rOver.statusCode, 502);

    mode = 'wrong-count-under';
    const rUnder = await runProxyReq(`http://rr9---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&clen=${totalSize}&id=p1_8b`, 'bytes=0-');
    assert.strictEqual(rUnder.statusCode, 502);

    mode = 'reject-seek';
    const rSeek = await runProxyReq(`http://rr9---sn-test.googlevideo.com:${port}/videoplayback?c=IOS&id=p1_8c`, 'bytes=65536-');
    assert.strictEqual(rSeek.statusCode, 502);
    assert.strictEqual(rSeek.body.toString(), 'Proxy error');
  } finally {
    upstreamServer.close();
  }
});

test('Audio Proxy & /proxy Route Auth: missing/invalid token returns 403; valid token allows GET, HEAD, Range 206, redirects, and enforces SSRF', async () => {
  const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const upstreamServer = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/media.mp4' });
      return res.end();
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(payload.length),
        'Accept-Ranges': 'bytes'
      });
      return res.end();
    }
    const range = req.headers['range'];
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/i.exec(range);
      if (m) {
        const s = Number(m[1]);
        const e = m[2] !== '' ? Math.min(Number(m[2]), payload.length - 1) : payload.length - 1;
        const slice = payload.subarray(s, e + 1);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Range': `bytes ${s}-${e}/${payload.length}`,
          'Content-Length': String(slice.length),
          'Accept-Ranges': 'bytes'
        });
        return res.end(slice);
      }
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(payload.length),
      'Accept-Ranges': 'bytes'
    });
    res.end(payload);
  });

  await new Promise(r => upstreamServer.listen(0, '127.0.0.1', r));
  const upPort = upstreamServer.address().port;

  const { startServer, stopServer, getServerToken } = require('../src/server/server.js');
  const port = await startServer(0);
  const token = getServerToken();
  const base = `http://127.0.0.1:${port}`;
  const validTarget = `http://127.0.0.1:${upPort}/media.mp4`;

  try {
    // 1. Missing token -> 403 on both /api/audio-proxy and /proxy
    const noTokAudio = await fetch(`${base}/api/audio-proxy?url=${encodeURIComponent(validTarget)}`);
    assert.strictEqual(noTokAudio.status, 403);
    const noTokVideo = await fetch(`${base}/proxy?url=${encodeURIComponent(validTarget)}`);
    assert.strictEqual(noTokVideo.status, 403);

    // 2. Invalid token -> 403
    const badTokAudio = await fetch(`${base}/api/audio-proxy?url=${encodeURIComponent(validTarget)}&token=invalid_token_123`);
    assert.strictEqual(badTokAudio.status, 403);
    const badTokVideo = await fetch(`${base}/proxy?url=${encodeURIComponent(validTarget)}&token=invalid_token_123`);
    assert.strictEqual(badTokVideo.status, 403);

    // 3. Valid token via query param -> SSRF guard still blocks loopback/private targets with 403
    const ssrfRes = await fetch(`${base}/proxy?url=${encodeURIComponent(validTarget)}&token=${encodeURIComponent(token)}`);
    assert.strictEqual(ssrfRes.status, 403);

    // 4. Valid token via X-Eclipse-Token header -> SSRF guard still blocks private IP with 403
    const ssrfHeaderRes = await fetch(`${base}/api/audio-proxy?url=${encodeURIComponent('http://10.0.0.1/media.mp4')}`, {
      headers: { 'X-Eclipse-Token': token }
    });
    assert.strictEqual(ssrfHeaderRes.status, 403);

    // 5. Valid token allows GET, HEAD, Range 206, and upstream redirect when not blocked by SSRF
    const { handleAudioProxy } = require('../src/server/server.js');
    const customPinLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const customHttpClient = {
      request: (targetUrl, requestOpts, callback) => {
        const parsedTarget = new URL(targetUrl);
        return http.request({
          ...requestOpts,
          host: '127.0.0.1',
          port: upPort,
          path: parsedTarget.pathname + parsedTarget.search
        }, callback);
      }
    };
    const runWithPin = async (urlStr, method = 'GET', rangeHdr = null) => {
      const mockReq = new stream.PassThrough();
      mockReq.method = method;
      mockReq.headers = rangeHdr ? { range: rangeHdr } : {};
      mockReq.end();
      let statusCode = 0;
      let headers = {};
      const chunks = [];
      const mockRes = new stream.PassThrough();
      mockRes.writeHead = (st, hdrs) => { statusCode = st; headers = hdrs; };
      mockRes.on('data', (c) => chunks.push(c));
      const done = new Promise((resolve) => {
        mockRes.on('finish', resolve);
        mockRes.on('end', resolve);
        mockRes.on('close', resolve);
      });
      await handleAudioProxy(mockReq, mockRes, urlStr, 5, null, { lookup: customPinLookup, httpClient: customHttpClient });
      await done;
      return { statusCode, headers, body: Buffer.concat(chunks) };
    };

    const getRes = await runWithPin(`http://cdn.example.com:${upPort}/media.mp4`, 'GET');
    assert.strictEqual(getRes.statusCode, 200);
    assert.ok(getRes.body.equals(payload));

    const headRes = await runWithPin(`http://cdn.example.com:${upPort}/media.mp4`, 'HEAD');
    assert.strictEqual(headRes.statusCode, 200);
    assert.strictEqual(headRes.headers['content-length'] || headRes.headers['Content-Length'], String(payload.length));
    assert.strictEqual(headRes.body.length, 0);

    const rangeRes = await runWithPin(`http://cdn.example.com:${upPort}/media.mp4`, 'GET', 'bytes=5-14');
    assert.strictEqual(rangeRes.statusCode, 206);
    assert.ok(rangeRes.body.equals(payload.subarray(5, 15)));

    const redirRes = await runWithPin(`http://cdn.example.com:${upPort}/redirect`, 'GET');
    assert.strictEqual(redirRes.statusCode, 200);
    assert.ok(redirRes.body.equals(payload));
  } finally {
    await stopServer();
    upstreamServer.close();
  }
});

test('P1-D: Upgrade byte accounting records completed, aborted, and wasted bytes', () => {
  const { NetworkDiagnostics } = require('../src/server/network-diagnostics');
  const diag = new NetworkDiagnostics();

  // Initially zero
  assert.strictEqual(diag.upgradeMetrics.completedBytes, 0);
  assert.strictEqual(diag.upgradeMetrics.abortedBytes, 0);
  assert.strictEqual(diag.upgradeMetrics.wastedBytes, 0);
  assert.strictEqual(diag.bytesByCategory.mvUpgrade, 0);

  // Completed upgrade
  diag.recordUpgradeBytes({ bytes: 1048576, status: 'completed' });
  assert.strictEqual(diag.upgradeMetrics.completedBytes, 1048576);
  assert.strictEqual(diag.upgradeMetrics.abortedBytes, 0);
  assert.strictEqual(diag.upgradeMetrics.wastedBytes, 0);
  assert.strictEqual(diag.bytesByCategory.mvUpgrade, 1048576);

  // Aborted upgrade (e.g. user switched songs mid-upgrade) -> counts as both aborted and wasted
  diag.recordUpgradeBytes({ bytes: 524288, status: 'aborted' });
  assert.strictEqual(diag.upgradeMetrics.completedBytes, 1048576);
  assert.strictEqual(diag.upgradeMetrics.abortedBytes, 524288);
  assert.strictEqual(diag.upgradeMetrics.wastedBytes, 524288);
  assert.strictEqual(diag.bytesByCategory.mvUpgrade, 1048576 + 524288);

  // Summary includes upgradeMetrics
  const summary = diag.getSummary();
  assert.deepStrictEqual(summary.upgradeMetrics, {
    completedBytes: 1048576,
    abortedBytes: 524288,
    wastedBytes: 524288
  });
});

test('P1-D: Integration - client abort during upgrade=1 proxy records aborted and wasted upstream bytes', async () => {
  const bigPayload = Buffer.alloc(256 * 1024, 0x42);
  let upstreamClosed = false;
  let resolveUpstreamClose;
  const upstreamClosedPromise = new Promise((r) => { resolveUpstreamClose = r; });
  let interval = null;

  const upstream = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(bigPayload.length),
      'Accept-Ranges': 'bytes'
    });
    let sent = 0;
    interval = setInterval(() => {
      if (sent >= bigPayload.length || upstreamClosed) {
        clearInterval(interval);
        interval = null;
        if (!res.writableEnded) res.end();
        return;
      }
      const slice = bigPayload.subarray(sent, sent + 32 * 1024);
      sent += slice.length;
      res.write(slice);
    }, 10);
    req.on('close', () => {
      upstreamClosed = true;
      if (interval) { clearInterval(interval); interval = null; }
      resolveUpstreamClose();
    });
    res.on('close', () => {
      upstreamClosed = true;
      if (interval) { clearInterval(interval); interval = null; }
      resolveUpstreamClose();
    });
  });

  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const { startServer, stopServer, networkDiagnostics, handleAudioProxy } = require('../src/server/server.js');
  await startServer(0);

  const prevAborted = networkDiagnostics.upgradeMetrics.abortedBytes;
  const prevWasted = networkDiagnostics.upgradeMetrics.wastedBytes;

  let mockReq = null;
  let mockRes = null;

  try {
    const customPinLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const customHttpClient = {
      request: (targetUrl, requestOpts, callback) => {
        const parsedTarget = new URL(targetUrl);
        return http.request({
          ...requestOpts,
          host: '127.0.0.1',
          port: upPort,
          path: parsedTarget.pathname + parsedTarget.search
        }, callback);
      }
    };

    mockReq = new stream.PassThrough();
    mockReq.method = 'GET';
    mockReq.url = `/proxy?url=http%3A%2F%2Fcdn.example.com%3A${upPort}%2Fupgrade.mp4&upgrade=1`;
    mockReq.headers = {};
    mockReq.end();

    mockRes = new stream.PassThrough();
    mockRes.writeHead = () => {};

    let bytesReceived = 0;
    let aborted = false;
    mockRes.on('data', (chunk) => {
      bytesReceived += chunk.length;
      if (!aborted && bytesReceived >= 64 * 1024) {
        aborted = true;
        mockRes.destroy();
      }
    });

    await handleAudioProxy(mockReq, mockRes, `http://cdn.example.com:${upPort}/upgrade.mp4`, 5, null, {
      lookup: customPinLookup,
      httpClient: customHttpClient,
      isUpgrade: true
    });

    await Promise.race([
      upstreamClosedPromise,
      new Promise((r) => setTimeout(r, 1000))
    ]);

    assert.strictEqual(upstreamClosed, true, 'Expected upstream connection to close after client abort');
    assert.ok(bytesReceived >= 64 * 1024, 'Expected at least 64 KiB received before abort');
    assert.ok(networkDiagnostics.upgradeMetrics.abortedBytes > prevAborted, 'Expected abortedBytes to increase');
    assert.ok(networkDiagnostics.upgradeMetrics.wastedBytes > prevWasted, 'Expected wastedBytes to increase');
  } finally {
    if (interval) { clearInterval(interval); interval = null; }
    try { mockReq && mockReq.destroy(); } catch (_) {}
    try { mockRes && mockRes.destroy(); } catch (_) {}
    await stopServer();
    await new Promise((r) => upstream.close(r));
  }
});
