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
