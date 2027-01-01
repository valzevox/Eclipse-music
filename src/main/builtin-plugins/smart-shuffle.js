/**
 * @name Smart Shuffle
 * @author Eclipse
 * @version 1.0.0
 * @description Offline weighted shuffle with artist spacing, favorites/history boost, and decaying skip penalty.
 */
const Eclipse = globalThis.Eclipse || (typeof Riff !== 'undefined' ? Riff : undefined);
const STORAGE_KEY = 'smart_shuffle_state_v1';
const SKIP_HALF_LIFE_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_RECENT_TRACKS = 12;
const MAX_RECENT_ARTISTS = 4;

function trackKey(track) {
  if (!track) return '';
  if (track.id) return String(track.id);
  if (track.url) return String(track.url);
  return `${track.title || ''}::${track.artist || ''}`.toLowerCase();
}

function normArtist(artist) {
  return String(artist || '').trim().toLowerCase();
}

function loadPersisted() {
  try {
    const raw = Eclipse.storage.get(STORAGE_KEY, null);
    if (raw && typeof raw === 'object') {
      return {
        skips: raw.skips && typeof raw.skips === 'object' ? raw.skips : {},
        recentTracks: Array.isArray(raw.recentTracks) ? raw.recentTracks : [],
        recentArtists: Array.isArray(raw.recentArtists) ? raw.recentArtists : []
      };
    }
  } catch (e) {}
  return { skips: {}, recentTracks: [], recentArtists: [] };
}

function savePersisted(data) {
  try {
    Eclipse.storage.set(STORAGE_KEY, data);
  } catch (e) {}
}

function decayedSkipFactor(entry, now) {
  if (!entry || !entry.count) return 0;
  const age = Math.max(0, now - (entry.updatedAt || now));
  const decay = Math.pow(0.5, age / SKIP_HALF_LIFE_MS);
  return entry.count * decay;
}

const persisted = loadPersisted();
let roundPlayed = new Set();
let lastTrack = null;
let lastTrackStartedAt = 0;

function recordPlayed(track) {
  const key = trackKey(track);
  if (!key) return;
  roundPlayed.add(key);
  persisted.recentTracks = [key, ...persisted.recentTracks.filter((k) => k !== key)].slice(0, MAX_RECENT_TRACKS);
  const artist = normArtist(track.artist);
  if (artist) {
    persisted.recentArtists = [artist, ...persisted.recentArtists.filter((a) => a !== artist)].slice(0, MAX_RECENT_ARTISTS);
  }
  savePersisted(persisted);
}

const offTrack = Eclipse.on('trackchange', (track) => {
  const now = Date.now();
  if (lastTrack && lastTrackStartedAt > 0) {
    const elapsed = now - lastTrackStartedAt;
    const audio = typeof Eclipse.audio === 'function' ? Eclipse.audio() : null;
    const durationMs = audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration * 1000 : 0;
    const ended = audio ? !!audio.ended : false;
    const isEarlySkip = !ended && elapsed > 500 && elapsed < 15000 && (!durationMs || elapsed < durationMs * 0.3);
    if (isEarlySkip) {
      const prevKey = trackKey(lastTrack);
      if (prevKey) {
        const prev = persisted.skips[prevKey];
        const decayed = decayedSkipFactor(prev, now);
        persisted.skips[prevKey] = { count: decayed + 1, updatedAt: now };
        savePersisted(persisted);
      }
    }
  }
  lastTrack = track || null;
  lastTrackStartedAt = track ? now : 0;
  if (track) recordPlayed(track);
});

const offProvider = Eclipse.shuffle.setProvider(({ queue, current }) => {
  if (!Array.isArray(queue) || queue.length === 0) return null;
  const currentKey = trackKey(current);
  let eligible = queue.filter((t) => t && trackKey(t) !== currentKey);
  if (eligible.length === 0) eligible = queue.filter(Boolean);
  if (eligible.length === 0) return null;

  let pool = eligible.filter((t) => !roundPlayed.has(trackKey(t)));
  if (pool.length === 0) {
    roundPlayed = new Set(currentKey ? [currentKey] : []);
    pool = eligible;
  }

  const favSet = new Set((Eclipse.library && typeof Eclipse.library.favorites === 'function' ? Eclipse.library.favorites() : []).map(trackKey));
  const histSet = new Set((Eclipse.library && typeof Eclipse.library.history === 'function' ? Eclipse.library.history() : []).map(trackKey));
  const currentArtist = normArtist(current && current.artist);
  const now = Date.now();

  const nonSameArtist = pool.filter((t) => {
    const a = normArtist(t.artist);
    return !a || a !== currentArtist;
  });
  const candidates = nonSameArtist.length > 0 ? nonSameArtist : pool;

  const weights = candidates.map((t) => {
    const key = trackKey(t);
    const artist = normArtist(t.artist);
    let w = 1.0;
    if (favSet.has(key)) w *= 1.6;
    if (histSet.has(key)) w *= 1.25;
    if (artist && persisted.recentArtists.includes(artist)) {
      const idx = persisted.recentArtists.indexOf(artist);
      w *= Math.max(0.25, 0.4 + idx * 0.15);
    }
    if (persisted.recentTracks.includes(key)) {
      const idx = persisted.recentTracks.indexOf(key);
      w *= Math.max(0.15, 0.25 + idx * 0.06);
    }
    const skipFactor = decayedSkipFactor(persisted.skips[key], now);
    if (skipFactor > 0) {
      w *= Math.max(0.1, 1 / (1 + skipFactor * 0.8));
    }
    return Math.max(0.01, w);
  });

  const total = weights.reduce((acc, w) => acc + w, 0);
  let r = Math.random() * total;
  for (let i = 0; i < candidates.length; i++) {
    r -= weights[i];
    if (r <= 0) return candidates[i];
  }
  return candidates[candidates.length - 1];
});

return {
  stop() {
    if (typeof offTrack === 'function') offTrack();
    if (typeof offProvider === 'function') offProvider();
  }
};
