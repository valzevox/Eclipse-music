'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const origFetch = global.fetch;
let mockFetch = null;
global.fetch = (...args) => (mockFetch ? mockFetch(...args) : origFetch(...args));

const { startServer, stopServer, getServerToken } = require('../src/server/server');

function request(port, method, path, body = null) {
  return new Promise((resolve, reject) => {
    const headers = { 'x-eclipse-token': getServerToken() };
    let payload = null;
    if (body !== null) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('GET /api/votes: missing videoId returns 400', async () => {
  const port = await startServer(0);
  try {
    const res = await request(port, 'GET', '/api/votes');
    assert.strictEqual(res.statusCode, 400);
    const json = JSON.parse(res.body);
    assert.strictEqual(json.success, false);
    assert.strictEqual(json.error, 'missing videoId');
  } finally {
    await stopServer();
  }
});

test('GET /api/votes: valid videoId with mocked fetch returns 200 and payload', async () => {
  const port = await startServer(0);
  mockFetch = async (url) => {
    assert.ok(String(url).includes('videoId=dQw4w9WgXcQ'));
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: 'dQw4w9WgXcQ', likes: 1234, dislikes: 56, rating: 4.8 })
    };
  };
  try {
    const res = await request(port, 'GET', '/api/votes?videoId=dQw4w9WgXcQ');
    assert.strictEqual(res.statusCode, 200);
    const json = JSON.parse(res.body);
    assert.strictEqual(json.success, true);
    assert.strictEqual(json.id, 'dQw4w9WgXcQ');
    assert.strictEqual(json.likes, 1234);
    assert.strictEqual(json.dislikes, 56);
  } finally {
    mockFetch = null;
    await stopServer();
  }
});

test('POST /api/listenbrainz/submit: missing X-Eclipse-Token returns 403', async () => {
  const port = await startServer(0);
  try {
    const res = await new Promise((resolve, reject) => {
      const payload = JSON.stringify({
        token: 'lb-secret-token',
        listen_type: 'single',
        payload: [{ listened_at: 1700000000, track_metadata: { artist_name: 'A', track_name: 'B' } }]
      });
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/listenbrainz/submit',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      }, (r) => {
        let data = '';
        r.on('data', (chunk) => (data += chunk));
        r.on('end', () => resolve({ statusCode: r.statusCode, body: data }));
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    assert.strictEqual(res.statusCode, 403);
    assert.ok(!res.body.includes('lb-secret-token'));
  } finally {
    await stopServer();
  }
});

test('POST /api/listenbrainz/submit: missing token returns 400', async () => {
  const port = await startServer(0);
  try {
    const res = await request(port, 'POST', '/api/listenbrainz/submit', {
      listen_type: 'single',
      payload: [{ listened_at: 1700000000, track_metadata: { artist_name: 'A', track_name: 'B' } }]
    });
    assert.strictEqual(res.statusCode, 400);
    const json = JSON.parse(res.body);
    assert.strictEqual(json.success, false);
    assert.strictEqual(json.error, 'missing token');
  } finally {
    await stopServer();
  }
});

test('POST /api/listenbrainz/submit: missing payload returns 400', async () => {
  const port = await startServer(0);
  const secretToken = 'lb-secret-token-xyz';
  try {
    const res = await request(port, 'POST', '/api/listenbrainz/submit', {
      token: secretToken,
      listen_type: 'single'
    });
    assert.strictEqual(res.statusCode, 400);
    assert.ok(!res.body.includes(secretToken), 'token must never appear in response body');
    const json = JSON.parse(res.body);
    assert.strictEqual(json.success, false);
    assert.strictEqual(json.error, 'missing payload');
  } finally {
    await stopServer();
  }
});

test('POST /api/listenbrainz/submit: valid request with mocked fetch returns 200 without leaking token', async () => {
  const port = await startServer(0);
  const secretToken = 'lb-secret-token-98765';
  mockFetch = async (url, opts) => {
    assert.strictEqual(url, 'https://api.listenbrainz.org/1/submit-listens');
    assert.strictEqual(opts.method, 'POST');
    assert.strictEqual(opts.headers.Authorization, `Token ${secretToken}`);
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok' })
    };
  };
  try {
    const res = await request(port, 'POST', '/api/listenbrainz/submit', {
      token: secretToken,
      listen_type: 'single',
      payload: [{ listened_at: 1700000000, track_metadata: { artist_name: 'Artist', track_name: 'Track' } }]
    });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(!res.body.includes(secretToken), 'token must never appear in response body');
    const json = JSON.parse(res.body);
    assert.strictEqual(json.success, true);
  } finally {
    mockFetch = null;
    await stopServer();
  }
});
