'use strict';
// P0-A7: SoundCloud helpers must honor AbortSignal + absolute deadline at every step,
// never cache/remember results after cancellation, and handleStreamInfo must send at most one response.
// Fully offline: global fetch is replaced before server.js captures it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

let handler = () => Promise.reject(new Error('unexpected fetch'));
const calls = [];
globalThis.fetch = (url, opts = {}) => {
  calls.push(String(url));
  return handler(String(url), opts);
};

const {
  resolveScTranscodingServer,
  refreshSoundCloudClientId,
  fetchDirectSoundCloudStreamServer,
  scStreamMetaByUrl,
  handleStreamInfo
} = require('../src/server/server');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const reply = (body, { status = 200, delay = 0, jsonDelay = 0 } = {}) => sleep(delay).then(() => ({
  ok: status >= 200 && status < 300,
  status,
  json: () => sleep(jsonDelay).then(() => body),
  text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body))
}));
const hang = (signal) => new Promise((_, reject) => {
  if (!signal) return;
  if (signal.aborted) return reject(new Error('aborted'));
  signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
});
const currentClientId = () => refreshSoundCloudClientId(false, { signal: AbortSignal.abort() });

const TRACK = {
  id: 123456789,
  title: 'Supercar',
  user: { username: 'Sơn Tùng M-TP' },
  duration: 210000,
  media: { transcodings: [{ url: 'https://api-v2.soundcloud.com/media/x/stream/progressive', format: { protocol: 'progressive' } }] }
};
const STREAM = 'https://cf-media.sndcdn.com/abc.mp3?Policy=x';
const SC_HTML = '<script src="https://a-v2.sndcdn.com/assets/app-1.js"></script>';
const NEW_ID = 'N'.repeat(32);

function route({ html = '', script, track, transcoding, search }) {
  return (url, opts) => {
    if (url === 'https://soundcloud.com') return html === 'hang' ? hang(opts.signal) : reply(html);
    if (url.startsWith('https://a-v2.sndcdn.com/')) return script ? script(opts) : reply('');
    if (url.includes('/tracks/123456789')) return track ? track(opts) : reply(TRACK);
    if (url.includes('/search/tracks')) return search ? search(opts) : reply({ collection: [] });
    if (url.includes('/media/')) return transcoding ? transcoding(opts) : reply({ url: STREAM });
    return Promise.reject(new Error('unrouted ' + url));
  };
}

test.beforeEach(() => { calls.length = 0; scStreamMetaByUrl.clear(); });

test('A7 control: un-cancelled ID resolve returns URL and remembers meta (mocks are live)', async () => {
  handler = route({});
  const u = await fetchDirectSoundCloudStreamServer('https://api.soundcloud.com/tracks/123456789', '', {});
  assert.equal(u, STREAM);
  assert.equal(scStreamMetaByUrl.has(STREAM), true);
});

test('A7: abort during client-ID refresh leaves serverScClientId and cache untouched', async () => {
  const before = await currentClientId();
  const ac = new AbortController();
  handler = route({ script: () => { ac.abort(); return reply(`client_id:"${NEW_ID}"`); } });
  await refreshSoundCloudClientId(true, { signal: ac.signal });
  assert.equal(await currentClientId(), before);

  const ac2 = new AbortController();
  handler = route({ html: 'hang' });
  const p = refreshSoundCloudClientId(true, { signal: ac2.signal });
  await sleep(10);
  ac2.abort();
  assert.equal(await p, before);
  assert.equal(await currentClientId(), before);
});

test('A7: deadline expiring after a successful client-ID script fetch does not update the ID', async () => {
  const before = await currentClientId();
  handler = route({ html: SC_HTML, script: () => reply(`client_id:"${NEW_ID}"`, { delay: 40 }) });
  await refreshSoundCloudClientId(true, { deadlineAt: Date.now() + 15 });
  assert.equal(await currentClientId(), before);
});

test('A7: abort during track search returns null, no meta, no retry/fallback fetch', async () => {
  const ac = new AbortController();
  handler = route({ search: (o) => hang(o.signal) });
  const p = fetchDirectSoundCloudStreamServer('', 'Supercar', { signal: ac.signal, title: 'Supercar', artist: 'Sơn Tùng M-TP', duration: 210 });
  await sleep(10);
  const n = calls.length;
  ac.abort();
  assert.equal(await p, null);
  await sleep(20);
  assert.equal(calls.length, n, 'no fetch may start after abort');
  assert.equal(scStreamMetaByUrl.size, 0);
});

test('A7: abort during transcoding resolve returns null, no meta, no retry fetch', async () => {
  const ac = new AbortController();
  handler = route({ transcoding: (o) => hang(o.signal) });
  const p = fetchDirectSoundCloudStreamServer('https://api.soundcloud.com/tracks/123456789', '', { signal: ac.signal });
  await sleep(10);
  const n = calls.length;
  ac.abort();
  assert.equal(await p, null);
  await sleep(20);
  assert.equal(calls.length, n);
  assert.equal(scStreamMetaByUrl.size, 0);
});

test('A7: deadline passing between successful steps yields null (fetch, json, pre-return)', async () => {
  handler = route({ transcoding: () => reply({ url: STREAM }, { delay: 40 }) });
  assert.equal(await resolveScTranscodingServer(TRACK, 'cid', { deadlineAt: Date.now() + 15 }), null);

  handler = route({ transcoding: () => reply({ url: STREAM }, { jsonDelay: 40 }) });
  assert.equal(await resolveScTranscodingServer(TRACK, 'cid', { deadlineAt: Date.now() + 15 }), null);

  handler = route({ track: () => reply(TRACK, { delay: 40 }) });
  const u = await fetchDirectSoundCloudStreamServer('https://api.soundcloud.com/tracks/123456789', '', { deadlineAt: Date.now() + 15 });
  assert.equal(u, null);
  assert.equal(scStreamMetaByUrl.size, 0);
});

function fakeRes() {
  const res = new EventEmitter();
  res.writableEnded = false;
  res.heads = [];
  res.writeHead = (code) => { res.heads.push(code); };
  res.end = () => { res.writableEnded = true; setImmediate(() => res.emit('close')); };
  return res;
}
const scReq = (t) => ({ url: `/api/stream-info?platform=soundcloud&title=${encodeURIComponent(t)}` });

test('A7: client disconnect sends no response and starts no SoundCloud fetch', async () => {
  handler = route({ html: 'hang' });
  const title = 'disconnect-' + process.hrtime.bigint();
  const res = fakeRes();
  const p = handleStreamInfo(scReq(title), res, 'https://soundcloud.com/a/' + title, '', 'soundcloud', title, 'Artist', 200, '', 5);
  res.emit('close');
  await p;
  await sleep(20);
  assert.deepEqual(res.heads, []);
  assert.equal(calls.length, 0);
});

test('A7: deadline 504 is the only response even when resolver unwinds later', async () => {
  handler = route({ html: 'hang' });
  const title = 'timeout-' + process.hrtime.bigint();
  const res = fakeRes();
  // deadlineTimer is unref'd (the live HTTP server keeps the loop alive in prod); hold a ref'd handle here.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await handleStreamInfo(scReq(title), res, 'https://soundcloud.com/a/' + title, '', 'soundcloud', title, 'Artist', 200, '', 5);
    await sleep(50);
  } finally {
    clearInterval(keepAlive);
  }
  assert.deepEqual(res.heads, [504]);
  assert.equal(scStreamMetaByUrl.size, 0);
});
