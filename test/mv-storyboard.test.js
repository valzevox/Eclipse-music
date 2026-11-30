const test = require('node:test');
const assert = require('node:assert/strict');
const ytmMv = require('../src/server/ytm-mv');

test('P2-A: parseStoryboardSpec parses multi-level spec and skips invalid levels', () => {
  const spec = [
    'https://i.ytimg.com/sb/dQw4w9WgXcQ/storyboard3_L$L/$N.jpg?sqp=-oaymwENSDfyq4qpAwVwAcABBqLzl_8DBgjP47KvBg==',
    '48#27#100#10#10#0#default#rs$AOn4CLAbc123',
    '80#45#100#10#10#2000#M$M#rs$AOn4CLDef456',
    '160#90#50#5#5#5000#M$M#rs$AOn4CLGhi789'
  ].join('|');

  const parsed = ytmMv.parseStoryboardSpec(spec);
  assert.ok(parsed);
  assert.equal(parsed.levels.length, 3);
  assert.equal(parsed.levels[0].width, 48);
  assert.equal(parsed.levels[2].width, 160);
  assert.equal(parsed.levels[2].cols, 5);
  assert.equal(parsed.levels[2].rows, 5);
  assert.equal(parsed.levels[2].intervalMs, 5000);
  assert.equal(parsed.levels[2].sigh, 'rs$AOn4CLGhi789');
});

test('P2-A: parseStoryboardSpec returns null on malformed or untrusted spec', () => {
  assert.equal(ytmMv.parseStoryboardSpec(''), null);
  assert.equal(ytmMv.parseStoryboardSpec(null), null);
  assert.equal(ytmMv.parseStoryboardSpec('not-a-spec'), null);
  assert.equal(
    ytmMv.parseStoryboardSpec('https://evil.example.com/sb/$L/$N.jpg|160#90#10#5#5#2000#M$M#rs$abc'),
    null
  );
  assert.equal(
    ytmMv.parseStoryboardSpec('http://i.ytimg.com/sb/$L/$N.jpg|160#90#10#5#5#2000#M$M#rs$abc'),
    null
  );
});

test('P2-A: isTrustedStoryboardUrl allows only HTTPS *.ytimg.com', () => {
  assert.equal(ytmMv.isTrustedStoryboardUrl('https://i.ytimg.com/sb/abc/storyboard3_L2/M0.jpg'), true);
  assert.equal(ytmMv.isTrustedStoryboardUrl('https://i9.ytimg.com/sb/abc/M0.jpg'), true);
  assert.equal(ytmMv.isTrustedStoryboardUrl('http://i.ytimg.com/sb/abc/M0.jpg'), false);
  assert.equal(ytmMv.isTrustedStoryboardUrl('https://ytimg.com.evil.com/sb/M0.jpg'), false);
  assert.equal(ytmMv.isTrustedStoryboardUrl('javascript:alert(1)'), false);
});

test('P2-A: resolveStoryboardFrame computes sheet, row, col, and clamps start/end', () => {
  const spec = [
    'https://i.ytimg.com/sb/dQw4w9WgXcQ/storyboard3_L$L/$N.jpg?sqp=-oaymwEN',
    '160#90#30#5#5#2000#M$M#rs$AOn4CLTestSigh'
  ].join('|');
  const parsed = ytmMv.parseStoryboardSpec(spec);

  // Start clamp: negative time -> frame 0, sheet 0, row 0, col 0
  const startFrame = ytmMv.resolveStoryboardFrame(parsed, -5, 60);
  assert.equal(startFrame.frameIndex, 0);
  assert.equal(startFrame.sheetIndex, 0);
  assert.equal(startFrame.row, 0);
  assert.equal(startFrame.col, 0);
  assert.equal(startFrame.x, 0);
  assert.equal(startFrame.y, 0);
  assert.ok(startFrame.sheetUrl.includes('storyboard3_L0/M0.jpg'));
  assert.ok(startFrame.sheetUrl.includes('sigh=rs%24AOn4CLTestSigh'));

  // Middle: 54s -> frame 27 -> sheet 1 (25 per sheet), local index 2 -> row 0, col 2
  const midFrame = ytmMv.resolveStoryboardFrame(parsed, 54, 60);
  assert.equal(midFrame.frameIndex, 27);
  assert.equal(midFrame.sheetIndex, 1);
  assert.equal(midFrame.row, 0);
  assert.equal(midFrame.col, 2);
  assert.equal(midFrame.x, 320);
  assert.equal(midFrame.y, 0);
  assert.ok(midFrame.sheetUrl.includes('storyboard3_L0/M1.jpg'));

  // End clamp: beyond duration -> clamped to last frame (29)
  const endFrame = ytmMv.resolveStoryboardFrame(parsed, 999, 60);
  assert.equal(endFrame.frameIndex, 29);
  assert.equal(endFrame.sheetIndex, 1);
  assert.equal(endFrame.row, 0);
  assert.equal(endFrame.col, 4);
});

test('P2-A: resolveStoryboardSpec handles missing storyboard, caching, concurrent dedup, and stale generation', async () => {
  ytmMv.clearCache();
  const originalFetch = global.fetch;
  let fetchCount = 0;

  try {
    // 1. Missing storyboard returns null without throwing
    global.fetch = async () => ({
      ok: true,
      json: async () => ({ videoDetails: { videoId: 'dQw4w9WgXcQ' } })
    });
    const missing = await ytmMv.resolveStoryboardSpec('dQw4w9WgXcQ');
    assert.equal(missing, null);

    // 2. Concurrent requests share single inflight fetch and populate cache
    ytmMv.clearCache();
    fetchCount = 0;
    global.fetch = async () => {
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        ok: true,
        json: async () => ({
          storyboards: {
            playerStoryboardSpecRenderer: {
              spec: 'https://i.ytimg.com/sb/dQw4w9WgXcQ/storyboard3_L$L/$N.jpg|160#90#10#5#5#2000#M$M#rs$AOn4CLOk'
            }
          }
        })
      };
    };

    const [a, b] = await Promise.all([
      ytmMv.resolveStoryboardSpec('dQw4w9WgXcQ'),
      ytmMv.resolveStoryboardSpec('dQw4w9WgXcQ')
    ]);
    assert.equal(fetchCount, 1);
    assert.ok(a && b);
    assert.equal(a.levels[0].width, 160);

    // Cached hit does not re-fetch
    const c = await ytmMv.resolveStoryboardSpec('dQw4w9WgXcQ');
    assert.equal(fetchCount, 1);
    assert.ok(c);

    // 3. Stale generation: clearCache() mid-flight does not poison cache
    ytmMv.clearCache();
    let resolveSlow;
    global.fetch = () => new Promise((resolve) => {
      resolveSlow = resolve;
    });
    const pending = ytmMv.resolveStoryboardSpec('dQw4w9WgXcQ');
    ytmMv.clearCache();
    resolveSlow({
      ok: true,
      json: async () => ({
        storyboards: {
          playerStoryboardSpecRenderer: {
            spec: 'https://i.ytimg.com/sb/dQw4w9WgXcQ/storyboard3_L$L/$N.jpg|160#90#10#5#5#2000#M$M#rs$AOn4CLStale'
          }
        }
      })
    });
    await pending;
    let reFetched = false;
    global.fetch = async () => {
      reFetched = true;
      return { ok: true, json: async () => ({}) };
    };
    const afterClear = await ytmMv.resolveStoryboardSpec('dQw4w9WgXcQ');
    assert.equal(reFetched, true);
    assert.equal(afterClear, null);
  } finally {
    global.fetch = originalFetch;
    ytmMv.clearCache();
  }
});
