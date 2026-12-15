'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  isAllowedFacebookPageUrl,
  isAllowedFacebookCdnUrl,
  extractFacebookVideoId,
  isFacebookStreamExpired,
  extractFacebookAudio,
  refreshFacebookTrack,
} = require('../src/server/facebook-video');

const {
  isAllowedTikTokUrl,
  extractTikTokVideoId,
  extractTikTokAudio,
} = require('../src/server/tiktok-video');

test('Facebook URL and CDN validation rejects private/invalid/foreign hosts', () => {
  assert.ok(isAllowedFacebookPageUrl('https://www.facebook.com/watch?v=123456789'));
  assert.ok(isAllowedFacebookPageUrl('https://www.facebook.com/reel/987654321'));
  assert.ok(isAllowedFacebookPageUrl('https://fb.watch/abc123XYZ/'));
  assert.equal(isAllowedFacebookPageUrl('http://127.0.0.1/watch?v=123456'), null);
  assert.equal(isAllowedFacebookPageUrl('http://localhost/reel/123456'), null);
  assert.equal(isAllowedFacebookPageUrl('https://evil.example.com/watch?v=123456'), null);

  assert.equal(isAllowedFacebookCdnUrl('https://video.xx.fbcdn.net/v/t42.1790-2/123.mp4?oe=6A000000'), true);
  assert.equal(isAllowedFacebookCdnUrl('https://cdn.evil.com/123.mp4'), false);
  assert.equal(isAllowedFacebookCdnUrl('http://192.168.1.1/123.mp4'), false);
});

test('Facebook video ID extraction and audio import with oe expiry refresh', async () => {
  assert.equal(extractFacebookVideoId('https://www.facebook.com/watch?v=1122334455'), '1122334455');
  assert.equal(extractFacebookVideoId('https://www.facebook.com/reel/5544332211'), '5544332211');
  assert.equal(extractFacebookVideoId('https://fb.watch/shortId99/'), 'shortId99');

  const futureOe = (Math.floor(Date.now() / 1000) + 3600).toString(16).toUpperCase();
  const pastOe = (Math.floor(Date.now() / 1000) - 10).toString(16).toUpperCase();
  assert.equal(isFacebookStreamExpired(`https://video.xx.fbcdn.net/a.mp4?oe=${futureOe}`), false);
  assert.equal(isFacebookStreamExpired(`https://video.xx.fbcdn.net/a.mp4?oe=${pastOe}`), true);

  let callCount = 0;
  const mockFetch = async () => {
    callCount += 1;
    const oe = callCount === 1 ? pastOe : futureOe;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => `
        <html>
          <head><meta property="og:title" content="Test FB Reel | Facebook"></head>
          <script>{"playable_url":"https:\\/\\/video.xx.fbcdn.net\\/v\\/audio_${callCount}.mp4?oe=${oe}"}</script>
        </html>
      `,
    };
  };

  const track = await extractFacebookAudio('https://www.facebook.com/reel/5544332211', { fetchImpl: mockFetch });
  assert.equal(track.id, 'fb_5544332211');
  assert.equal(track.platform, 'facebook');
  assert.equal(track.title, 'Test FB Reel');
  assert.ok(track.streamUrl.includes('audio_1.mp4'));

  const refreshed = await refreshFacebookTrack(track, { fetchImpl: mockFetch });
  assert.ok(refreshed.streamUrl.includes('audio_2.mp4'));
  assert.equal(isFacebookStreamExpired(refreshed.streamUrl), false);
});

test('TikTok URL validation, redirect/SSRF guard, and TikWM adapter', async () => {
  assert.ok(isAllowedTikTokUrl('https://www.tiktok.com/@user/video/7300000000000000001'));
  assert.ok(isAllowedTikTokUrl('https://vm.tiktok.com/ZM123456/'));
  assert.equal(isAllowedTikTokUrl('http://10.0.0.1/@user/video/123'), null);
  assert.equal(extractTikTokVideoId('https://www.tiktok.com/@user/video/7300000000000000001'), '7300000000000000001');

  // Short-link redirect to unsafe host must be rejected
  await assert.rejects(
    () => extractTikTokAudio('https://vm.tiktok.com/ZM123456/', {
      fetchImpl: async () => ({
        status: 302,
        headers: { get: () => 'http://127.0.0.1/internal' },
      }),
    }),
    (err) => err && err.code === 'unsafe_tiktok_redirect'
  );

  // Prefer data.music over data.music_info.play
  const track1 = await extractTikTokAudio('https://www.tiktok.com/@user/video/7300000000000000001', {
    providerImpl: async () => ({
      id: '7300000000000000001',
      title: 'Clip Title',
      music: 'https://sf16-ies-music.tiktokcdn.com/primary.mp3',
      music_info: {
        play: 'https://sf16-ies-music.tiktokcdn.com/fallback.mp3',
        title: 'Sound Title',
        author: 'Creator',
        duration: 18,
      },
    }),
  });
  assert.equal(track1.id, 'tt_7300000000000000001');
  assert.equal(track1.platform, 'tiktok');
  assert.equal(track1.streamUrl, 'https://sf16-ies-music.tiktokcdn.com/primary.mp3');

  // Fallback to data.music_info.play
  const track2 = await extractTikTokAudio('https://www.tiktok.com/@user/video/7300000000000000002', {
    providerImpl: async () => ({
      id: '7300000000000000002',
      music: '',
      music_info: {
        play: 'https://sf16-ies-music.tiktokcdn.com/fallback.mp3',
        title: 'Fallback Sound',
      },
    }),
  });
  assert.equal(track2.streamUrl, 'https://sf16-ies-music.tiktokcdn.com/fallback.mp3');

  // Missing both -> audio_unavailable
  await assert.rejects(
    () => extractTikTokAudio('https://www.tiktok.com/@user/video/7300000000000000003', {
      providerImpl: async () => ({ id: '7300000000000000003', music: '', music_info: {} }),
    }),
    (err) => err && err.code === 'audio_unavailable'
  );
});

test('server.js and index.html wire up Facebook and TikTok import routes and UI', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', 'server.js'), 'utf8');
  assert.ok(serverSrc.includes("'/api/facebook-import'"));
  assert.ok(serverSrc.includes("'/api/tiktok-import'"));

  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  assert.ok(htmlSrc.includes('Import audio from videos'));
  assert.ok(htmlSrc.includes('id="card-tiktok-import"'));
  assert.ok(htmlSrc.includes('id="card-facebook-import"'));
  assert.ok(htmlSrc.includes('data-platform="tiktok"'));
  assert.ok(htmlSrc.includes('data-platform="facebook"'));
});
