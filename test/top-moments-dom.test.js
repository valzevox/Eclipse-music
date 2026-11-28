const test = require('node:test');
const assert = require('node:assert/strict');

const topMoments = require('../src/renderer/audio/top-moments');

function createMockStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _dump: () => Object.fromEntries(map.entries())
  };
}

function createMockElement(tagName, id = '') {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id,
    className: '',
    title: '',
    type: '',
    dataset: {},
    attributes: {},
    style: { cssText: '' },
    children: [],
    clientWidth: id === 'tvk-scrubber-track' ? 420 : 300,
    parentNode: null,
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    },
    querySelectorAll(selector) {
      const classes = selector.split(',').map((s) => s.trim().replace(/^\./, ''));
      return this.children.filter((c) => classes.some((cls) => c.className.split(/\s+/).includes(cls)));
    },
    dispatchEvent(evt) {
      if (evt.type === 'click' && typeof this.onclick === 'function') this.onclick(evt);
      if (evt.type === 'contextmenu' && typeof this.oncontextmenu === 'function') this.oncontextmenu(evt);
      if (evt.type === 'keydown' && typeof this.onkeydown === 'function') this.onkeydown(evt);
    }
  };
  return el;
}

function setupMockDom() {
  const scrubberTrack = createMockElement('div', 'scrubber-track');
  const tvkScrubberTrack = createMockElement('div', 'tvk-scrubber-track');
  const legacyProgressBar = createMockElement('div', 'progress-bar');
  const audio = createMockElement('audio', 'native-audio');
  audio.currentTime = 42.5;
  audio.duration = 200;

  const byId = {
    'scrubber-track': scrubberTrack,
    'tvk-scrubber-track': tvkScrubberTrack,
    'progress-bar': legacyProgressBar,
    'native-audio': audio
  };

  const prevDoc = global.document;
  const prevWin = global.window;
  const prevCanonical = global.getTrackCanonicalId;

  global.document = {
    getElementById: (id) => byId[id] || null,
    querySelector: () => null,
    createElement: (tag) => createMockElement(tag)
  };
  global.window = {
    showToast: () => {},
    getReliableTrackDuration: () => 200
  };

  return {
    scrubberTrack,
    tvkScrubberTrack,
    legacyProgressBar,
    audio,
    cleanup() {
      global.document = prevDoc;
      global.window = prevWin;
      global.getTrackCanonicalId = prevCanonical;
    }
  };
}

test('TopMoments DOM: mounts .eclipse-top-moment-pin on #scrubber-track and #tvk-scrubber-track, never #progress-bar', () => {
  topMoments.resetMigrationForTest();
  const dom = setupMockDom();
  try {
    const storage = createMockStorage();
    global.getTrackCanonicalId = (t) => `${t.platform || 'yt'}:${t.id}`;
    const track = { id: 'abc123', platform: 'yt', title: 'Neon Sky', artist: 'Eclipse', duration: 200 };

    topMoments.addMoment(track, { timeSec: 50, label: 'Chorus' }, storage);
    topMoments.addMoment(track, { timeSec: 120, label: 'Bridge' }, storage);

    const seekCalls = [];
    const total = topMoments.renderAllMarkers(track, 200, (sec) => seekCalls.push(sec), storage);

    assert.equal(total, 4);
    const mainPins = dom.scrubberTrack.querySelectorAll('.eclipse-top-moment-pin');
    const tvkPins = dom.tvkScrubberTrack.querySelectorAll('.eclipse-top-moment-pin');
    const legacyPins = dom.legacyProgressBar.querySelectorAll('.eclipse-top-moment-pin');

    assert.equal(mainPins.length, 2);
    assert.equal(tvkPins.length, 2);
    assert.equal(legacyPins.length, 0);

    mainPins[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.deepEqual(seekCalls, [50]);

    // Remove individual moment via contextmenu
    mainPins[0].dispatchEvent({ type: 'contextmenu', preventDefault() {}, stopPropagation() {} });
    assert.equal(dom.scrubberTrack.querySelectorAll('.eclipse-top-moment-pin').length, 1);
    assert.equal(dom.tvkScrubberTrack.querySelectorAll('.eclipse-top-moment-pin').length, 1);
    assert.equal(topMoments.getMoments(track, storage).length, 1);
    assert.equal(topMoments.getMoments(track, storage)[0].timeSec, 120);
  } finally {
    dom.cleanup();
  }
});

test('TopMoments migration: migrates eclipse_top_moments_v1, legacy track.id, and artist::title to canonical ID', () => {
  topMoments.resetMigrationForTest();
  const prevCanonical = global.getTrackCanonicalId;
  try {
    global.getTrackCanonicalId = (t) => `${t.platform || 'yt'}:${t.id}`;
    const storage = createMockStorage({
      eclipse_top_moments_v1: JSON.stringify({
        legacy_id_1: 33.5,
        'artist one::song one': [{ id: 'm_meta', timeSec: 88.2, label: 'Drop' }]
      })
    });

    const track = { id: 'legacy_id_1', platform: 'yt', title: 'Song One', artist: 'Artist One', duration: 180 };
    const moments = topMoments.getMoments(track, storage);

    assert.equal(moments.length, 2);
    assert.equal(moments[0].timeSec, 33.5);
    assert.equal(moments[1].timeSec, 88.2);
    assert.equal(storage.getItem('eclipse_top_moments_v1'), null);

    const persisted = JSON.parse(storage.getItem('eclipse_top_moments'));
    assert.ok(Array.isArray(persisted['yt:legacy_id_1']));
    assert.equal(persisted['yt:legacy_id_1'].length, 2);
    assert.equal(persisted.legacy_id_1, undefined);
  } finally {
    global.getTrackCanonicalId = prevCanonical;
  }
});

test('TopMoments persistence: preserves moments across source ID changes via canonical ID and metadata fallback', () => {
  topMoments.resetMigrationForTest();
  const prevCanonical = global.getTrackCanonicalId;
  try {
    global.getTrackCanonicalId = (t) => `${t.platform || 'yt'}:${t.id}`;
    const storage = createMockStorage();

    const originalTrack = { id: 'src_old_1', platform: 'yt', title: 'Midnight Drive', artist: 'Synthwave', duration: 210 };
    topMoments.addMoment(originalTrack, { timeSec: 64.0, label: 'Solo' }, storage);

    // Source ID changes after re-search
    const reSearchedTrack = { id: 'src_new_2', platform: 'yt', title: 'Midnight Drive', artist: 'Synthwave', duration: 210 };
    const moments = topMoments.getMoments(reSearchedTrack, storage);

    assert.equal(moments.length, 1);
    assert.equal(moments[0].timeSec, 64.0);
    assert.equal(moments[0].label, 'Solo');

    const persisted = JSON.parse(storage.getItem('eclipse_top_moments'));
    assert.ok(Array.isArray(persisted['yt:src_new_2']));
    assert.equal(persisted['yt:src_new_2'][0].timeSec, 64.0);
  } finally {
    global.getTrackCanonicalId = prevCanonical;
  }
});
