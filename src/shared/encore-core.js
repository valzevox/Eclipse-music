// JavaScript / encore-core.js / Node & Browser / Pure Encore Actual-Listening Tracker Core
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseEncoreCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SCHEMA_VERSION = 1;
  const STORAGE_KEY = 'eclipse_listens_v1';
  const COUNT_AFTER = 30;
  const FLUSH_AFTER = 15;
  const MAX_DELTA_SEC = 3;
  const DEFAULT_KEEP_DAYS = 400;
  const QUOTA_KEEP_DAYS = 90;
  const DAY_MS = 864e5;
  const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
  const YT_URL_ID_RE = /(?:youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i;
  const SENSITIVE_PARAM_RE = /(?:^|[?&])(token|access_token|auth|signature|sig|lsig|cookie|sapisid|key|expires|x-eclipse-token)=/i;

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function toDate(input, fallback) {
    if (input instanceof Date && Number.isFinite(input.getTime())) return input;
    if (typeof input === 'number' && Number.isFinite(input)) return new Date(input);
    if (typeof input === 'string' && input.length > 0) {
      const parsed = Date.parse(input);
      if (Number.isFinite(parsed)) return new Date(parsed);
    }
    return fallback instanceof Date && Number.isFinite(fallback.getTime()) ? fallback : new Date();
  }

  function round2(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return 0;
    return Math.round(v * 100) / 100;
  }

  function safeNonNeg(n, fallback) {
    const v = Number(n);
    return Number.isFinite(v) && v >= 0 ? v : fallback;
  }

  function dayKey(dateInput) {
    const d = toDate(dateInput);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function parseDayKeyLocal(key) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
    if (!m) return NaN;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  }

  function createEmptyOld() {
    return { k: {}, h: new Array(24).fill(0), days: 0, secs: 0 };
  }

  function createEmptyDb() {
    return { v: SCHEMA_VERSION, tracks: {}, days: {} };
  }

  function normalizeHours(arr) {
    const out = new Array(24).fill(0);
    if (Array.isArray(arr)) {
      for (let i = 0; i < 24; i++) {
        const v = Number(arr[i]);
        out[i] = Number.isFinite(v) && v > 0 ? v : 0;
      }
    }
    return out;
  }

  function normalizeDb(raw) {
    if (!raw || typeof raw !== 'object' || raw.v !== SCHEMA_VERSION || !raw.days || typeof raw.days !== 'object' || Array.isArray(raw.days)) {
      return createEmptyDb();
    }
    const db = {
      v: SCHEMA_VERSION,
      tracks: (raw.tracks && typeof raw.tracks === 'object' && !Array.isArray(raw.tracks)) ? { ...raw.tracks } : {},
      days: {}
    };
    for (const [dKey, bucket] of Object.entries(raw.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dKey) || !bucket || typeof bucket !== 'object') continue;
      const kMap = {};
      if (bucket.k && typeof bucket.k === 'object' && !Array.isArray(bucket.k)) {
        for (const [tKey, pair] of Object.entries(bucket.k)) {
          if (!Array.isArray(pair)) continue;
          const plays = Math.max(0, Math.floor(Number(pair[0]) || 0));
          const secs = safeNonNeg(pair[1], 0);
          kMap[tKey] = [plays, round2(secs)];
        }
      }
      db.days[dKey] = { k: kMap, h: normalizeHours(bucket.h) };
    }
    if (raw.old && typeof raw.old === 'object' && !Array.isArray(raw.old)) {
      const old = {
        k: {},
        h: normalizeHours(raw.old.h),
        days: Math.max(0, Math.floor(Number(raw.old.days) || 0)),
        secs: round2(safeNonNeg(raw.old.secs, 0))
      };
      if (raw.old.k && typeof raw.old.k === 'object' && !Array.isArray(raw.old.k)) {
        for (const [tKey, pair] of Object.entries(raw.old.k)) {
          if (!Array.isArray(pair)) continue;
          const plays = Math.max(0, Math.floor(Number(pair[0]) || 0));
          const secs = safeNonNeg(pair[1], 0);
          old.k[tKey] = [plays, round2(secs)];
        }
      }
      db.old = old;
    }
    if (raw.imported === true) db.imported = true;
    return db;
  }

  function canonicalPlatform(track) {
    const raw = String(track.platform || track.sourceProvider || track.provenance || '').trim().toLowerCase();
    if (raw === 'local' || track.filePath || track.path) return 'local';
    if (!raw || raw === 'youtube' || raw === 'yt' || raw === 'ytm' || raw === 'ytmusic' || raw === 'ytm_library' || raw === 'ytm_search' || raw === 'music') {
      return 'youtube';
    }
    return raw;
  }

  function sanitizeTrackUrl(rawUrl) {
    const str = String(rawUrl || '').trim();
    if (!str) return '';
    if (/^data:/i.test(str)) return '';
    if (SENSITIVE_PARAM_RE.test(str)) {
      const qIdx = str.indexOf('?');
      return qIdx > 0 ? str.slice(0, qIdx) : '';
    }
    return str;
  }

  function extractYtId(value) {
    const str = String(value || '').trim();
    if (!str) return '';
    if (YT_ID_RE.test(str)) return str;
    const m = YT_URL_ID_RE.exec(str);
    return m ? m[1] : '';
  }

  function trackKey(track) {
    if (!track || typeof track !== 'object') return '';
    const p = canonicalPlatform(track);
    if (p === 'local') {
      const localRef = String(track.filePath || track.path || track.id || track.url || '').trim();
      if (localRef) return `local:${localRef}`;
      const lt = String(track.title || '').trim().toLowerCase();
      const la = String(track.artist || track.author || '').trim().toLowerCase();
      return (lt || la) ? `local:${lt}|${la}` : '';
    }
    const rawId = String(track.id || track.videoId || track.songId || '').trim();
    if (p === 'youtube') {
      const ytFromVideoId = extractYtId(track.videoId);
      if (ytFromVideoId) return `youtube:${ytFromVideoId}`;
      const ytFromId = extractYtId(rawId);
      if (ytFromId) return `youtube:${ytFromId}`;
      const ytFromUrl = extractYtId(track.url);
      if (ytFromUrl) return `youtube:${ytFromUrl}`;
      const ytFromMatched = extractYtId(track._matchedYtId);
      if (ytFromMatched) return `youtube:${ytFromMatched}`;
    }
    if (rawId) return `${p}:${rawId}`;
    const url = sanitizeTrackUrl(track.url);
    if (url) return `${p}:${url}`;
    const title = String(track.title || '').trim().toLowerCase();
    const artist = String(track.artist || track.author || '').trim().toLowerCase();
    return (title || artist) ? `${p}:${title}|${artist}` : '';
  }

  function trackMeta(track) {
    const p = canonicalPlatform(track || {});
    const dur = Number(track && track.duration);
    return {
      t: String((track && track.title) || ''),
      a: String((track && (track.artist || track.author)) || ''),
      th: String((track && (track.thumbnail || track.cover)) || ''),
      id: String((track && (track.videoId || track.id || track.songId)) || ''),
      p,
      u: sanitizeTrackUrl(track && track.url),
      d: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : 0
    };
  }

  function neededSeconds(durationSec) {
    const d = Number(durationSec);
    return d > 0 && Number.isFinite(d) ? Math.min(COUNT_AFTER, d * 0.5) : COUNT_AFTER;
  }

  function ensureBucket(db, dateInput) {
    const key = dayKey(dateInput);
    let bucket = db.days[key];
    if (!bucket || typeof bucket !== 'object') {
      bucket = { k: {}, h: new Array(24).fill(0) };
      db.days[key] = bucket;
    } else {
      if (!bucket.k || typeof bucket.k !== 'object') bucket.k = {};
      if (!Array.isArray(bucket.h) || bucket.h.length !== 24) bucket.h = normalizeHours(bucket.h);
    }
    return bucket;
  }

  function addEntry(db, key, plays, secs, dateInput) {
    if (!db || !key) return;
    const d = toDate(dateInput);
    const p = Math.max(0, Math.floor(Number(plays) || 0));
    const s = safeNonNeg(secs, 0);
    if (p === 0 && s === 0) return;
    const bucket = ensureBucket(db, d);
    const entry = bucket.k[key] || (bucket.k[key] = [0, 0]);
    entry[0] += p;
    entry[1] = round2(entry[1] + s);
    if (p > 0) {
      const hour = d.getHours();
      if (hour >= 0 && hour < 24) bucket.h[hour] += p;
    }
  }

  function rememberTrack(db, track) {
    const key = trackKey(track);
    if (!key) return '';
    db.tracks[key] = trackMeta(track);
    return key;
  }

  function compact(db, keepDays = DEFAULT_KEEP_DAYS, nowDate = new Date()) {
    if (!db || !db.days || typeof db.days !== 'object') return false;
    const keep = Number.isFinite(Number(keepDays)) && Number(keepDays) >= 0 ? Number(keepDays) : DEFAULT_KEEP_DAYS;
    const now = toDate(nowDate);
    const cutoff = dayKey(new Date(now.getTime() - keep * DAY_MS));
    let changed = false;

    for (const [d, bucket] of Object.entries(db.days)) {
      if (d >= cutoff) continue;
      const old = db.old || (db.old = createEmptyOld());
      if (!old.k || typeof old.k !== 'object') old.k = {};
      if (!Array.isArray(old.h) || old.h.length !== 24) old.h = normalizeHours(old.h);
      if (!Number.isFinite(old.days)) old.days = 0;
      if (!Number.isFinite(old.secs)) old.secs = 0;

      let any = false;
      for (const [k, pair] of Object.entries((bucket && bucket.k) || {})) {
        const n = Math.max(0, Math.floor(Number(pair && pair[0]) || 0));
        const sec = safeNonNeg(pair && pair[1], 0);
        if (n > 0 || sec > 20) any = true;
        if (n === 0) {
          old.secs = round2(old.secs + sec);
          continue;
        }
        const e = old.k[k] || (old.k[k] = [0, 0]);
        e[0] += n;
        e[1] = round2(e[1] + sec);
      }
      if (bucket && Array.isArray(bucket.h)) {
        for (let i = 0; i < 24; i++) {
          old.h[i] += Number(bucket.h[i]) || 0;
        }
      }
      if (any) old.days += 1;
      delete db.days[d];
      changed = true;
    }

    const used = new Set(Object.keys((db.old && db.old.k) || {}));
    for (const bucket of Object.values(db.days)) {
      for (const k of Object.keys((bucket && bucket.k) || {})) {
        used.add(k);
      }
    }
    if (db.tracks && typeof db.tracks === 'object') {
      for (const k of Object.keys(db.tracks)) {
        if (!used.has(k)) {
          delete db.tracks[k];
          changed = true;
        }
      }
    }
    return changed;
  }

  function seedFromHistory(db, historyItems) {
    if (!db || db.imported === true) return 0;
    const list = Array.isArray(historyItems) ? historyItems : [];
    let seeded = 0;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item || typeof item !== 'object') continue;
      const rawTs = item.playedAt || item.timestamp;
      const ts = typeof rawTs === 'number' && Number.isFinite(rawTs)
        ? rawTs
        : (typeof rawTs === 'string' ? Date.parse(rawTs) : NaN);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const key = rememberTrack(db, item);
      if (!key) continue;
      addEntry(db, key, 1, 0, new Date(ts));
      seeded += 1;
    }
    db.imported = true;
    return seeded;
  }

  function normalizePeriodDays(periodDays) {
    if (periodDays === 'all' || periodDays === Infinity || periodDays === null || periodDays === undefined) {
      return Infinity;
    }
    if (typeof periodDays === 'string') {
      const s = periodDays.trim().toLowerCase();
      if (s === 'week' || s === '7d') return 7;
      if (s === 'month' || s === '30d') return 30;
      if (s === '90d') return 90;
      if (s === 'year' || s === '365d') return 'year';
      const parsed = Number(s);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
      return 30;
    }
    const n = Number(periodDays);
    return Number.isFinite(n) && n > 0 ? n : Infinity;
  }

  function extractDecade(meta) {
    const src = `${(meta && meta.t) || ''} ${(meta && meta.a) || ''}`;
    const m = /\b(19[5-9]\d|20[0-2]\d)\b/.exec(src);
    const year = m ? Number(m[1]) : 2020;
    return `${Math.floor(year / 10) * 10}s`;
  }

  function summarizeForPeriod(db, periodDays = 30, nowDate = new Date()) {
    const safeDb = normalizeDb(db);
    const now = toDate(nowDate);
    const normPeriod = normalizePeriodDays(periodDays);
    const isAll = normPeriod === Infinity;

    let fromKey = '';
    let prevFromKey = '';
    if (!isAll) {
      if (normPeriod === 'year') {
        const yStart = new Date(now.getFullYear(), 0, 1);
        fromKey = dayKey(yStart);
        prevFromKey = dayKey(new Date(now.getFullYear() - 1, 0, 1));
      } else {
        const startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (Math.ceil(normPeriod) - 1));
        const prevStartDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (Math.ceil(normPeriod) * 2 - 1));
        fromKey = dayKey(startDate);
        prevFromKey = dayKey(prevStartDate);
      }
    }

    const perTrack = {};
    const hourly = new Array(24).fill(0);
    const activeDaysSet = new Set();
    let totalPlays = 0;
    let totalSecs = 0;
    let foldedDays = 0;
    let prevPlays = 0;
    let prevSecs = 0;

    for (const [d, bucket] of Object.entries(safeDb.days)) {
      if (!isAll && d < fromKey) {
        if (prevFromKey && d >= prevFromKey) {
          for (const pair of Object.values((bucket && bucket.k) || {})) {
            prevPlays += Number(pair && pair[0]) || 0;
            prevSecs += Number(pair && pair[1]) || 0;
          }
        }
        continue;
      }
      let any = false;
      for (const [k, pair] of Object.entries((bucket && bucket.k) || {})) {
        const n = Number(pair && pair[0]) || 0;
        const s = Number(pair && pair[1]) || 0;
        const entry = perTrack[k] || (perTrack[k] = { key: k, plays: 0, secs: 0 });
        entry.plays += n;
        entry.secs = round2(entry.secs + s);
        totalPlays += n;
        totalSecs += s;
        if (n > 0 || s > 20) any = true;
      }
      if (bucket && Array.isArray(bucket.h)) {
        for (let i = 0; i < 24; i++) {
          hourly[i] += Number(bucket.h[i]) || 0;
        }
      }
      if (any) activeDaysSet.add(d);
    }

    if (isAll && safeDb.old) {
      for (const [k, pair] of Object.entries(safeDb.old.k || {})) {
        const n = Number(pair && pair[0]) || 0;
        const s = Number(pair && pair[1]) || 0;
        const entry = perTrack[k] || (perTrack[k] = { key: k, plays: 0, secs: 0 });
        entry.plays += n;
        entry.secs = round2(entry.secs + s);
        totalPlays += n;
        totalSecs += s;
      }
      totalSecs += Number(safeDb.old.secs) || 0;
      if (Array.isArray(safeDb.old.h)) {
        for (let i = 0; i < 24; i++) {
          hourly[i] += Number(safeDb.old.h[i]) || 0;
        }
      }
      foldedDays = Number(safeDb.old.days) || 0;
    }

    const sortedDays = Array.from(activeDaysSet).sort();
    let streak = 0;
    let run = 0;
    let prevDayMs = null;
    for (let i = 0; i < sortedDays.length; i++) {
      const ms = parseDayKeyLocal(sortedDays[i]);
      run = prevDayMs !== null && (ms - prevDayMs) <= 26 * 3600e3 ? run + 1 : 1;
      if (run > streak) streak = run;
      prevDayMs = ms;
    }

    const trackRows = Object.values(perTrack)
      .filter((e) => e.plays > 0 && safeDb.tracks[e.key])
      .sort((a, b) => b.plays - a.plays || b.secs - a.secs)
      .map((e) => {
        const meta = safeDb.tracks[e.key];
        const title = String(meta.t || 'Untitled Track').trim() || 'Untitled Track';
        const artist = String(meta.a || 'Unknown Artist').trim() || 'Unknown Artist';
        return {
          key: e.key,
          id: meta.id || e.key,
          title,
          artist,
          thumbnail: meta.th || '',
          durationSec: Number(meta.d) || 0,
          plays: e.plays,
          secs: Math.round(e.secs),
          minutes: Math.round(e.secs / 60),
          decade: extractDecade(meta)
        };
      });

    const artistMap = new Map();
    const decadeMap = new Map();
    let decadeTotal = 0;
    for (let i = 0; i < trackRows.length; i++) {
      const row = trackRows[i];
      const artKey = row.artist.toLowerCase();
      const existing = artistMap.get(artKey) || {
        artist: row.artist,
        thumbnail: row.thumbnail || '',
        plays: 0,
        secs: 0,
        minutes: 0,
        trackCount: 0
      };
      existing.plays += row.plays;
      existing.secs += row.secs;
      existing.minutes = Math.round(existing.secs / 60);
      existing.trackCount += 1;
      artistMap.set(artKey, existing);

      decadeMap.set(row.decade, (decadeMap.get(row.decade) || 0) + row.plays);
      decadeTotal += row.plays;
    }

    const topArtists = Array.from(artistMap.values())
      .sort((a, b) => b.plays - a.plays || b.secs - a.secs);

    const decades = decadeTotal > 0
      ? Array.from(decadeMap.entries())
          .map(([decade, count]) => ({
            decade,
            count,
            percentage: Math.round((count / decadeTotal) * 100)
          }))
          .sort((a, b) => b.count - a.count)
      : [{ decade: '2020s', count: 1, percentage: 100 }];

    const roundedTotalSecs = Math.round(totalSecs);
    const roundedPrevSecs = Math.round(prevSecs);

    return {
      hasData: totalPlays > 0 || roundedTotalSecs >= 1,
      periodDays: normPeriod,
      totalPlays,
      totalSecs: roundedTotalSecs,
      totalMinutes: Math.round(totalSecs / 60),
      uniqueTracks: trackRows.length,
      uniqueArtists: artistMap.size,
      activeDays: activeDaysSet.size + foldedDays,
      streak,
      hourly,
      topTracks: trackRows,
      topArtists,
      decades,
      previous: {
        totalPlays: prevPlays,
        totalSecs: roundedPrevSecs,
        totalMinutes: Math.round(prevSecs / 60)
      }
    };
  }

  function createTracker(options = {}) {
    let db = normalizeDb(options.db);
    let cur = null;
    const onDirty = typeof options.onDirty === 'function' ? options.onDirty : null;
    const onPlayCounted = typeof options.onPlayCounted === 'function' ? options.onPlayCounted : null;
    const nowFn = typeof options.now === 'function' ? options.now : () => new Date();

    function flush(now) {
      if (!cur || !(cur.pending > 0)) return false;
      addEntry(db, cur.key, 0, cur.pending, toDate(now, nowFn()));
      cur.pending = 0;
      if (onDirty) onDirty(db, 'flush');
      return true;
    }

    function startTrack(track, currentTime = 0, now) {
      flush(now);
      if (!track || typeof track !== 'object') {
        cur = null;
        return null;
      }
      const key = rememberTrack(db, track);
      if (!key) {
        cur = null;
        return null;
      }
      cur = {
        key,
        track: { ...track },
        secs: 0,
        pending: 0,
        counted: false,
        ended: false,
        last: safeNonNeg(currentTime, 0)
      };
      return cur.key;
    }

    function onTimeUpdate(payload = {}) {
      if (!cur) return { counted: false, flushed: false, delta: 0, secs: 0, pending: 0 };
      const t = Number(payload.currentTime);
      if (!Number.isFinite(t) || t < 0) {
        return { counted: false, flushed: false, delta: 0, secs: cur.secs, pending: cur.pending };
      }
      const d = t - cur.last;
      cur.last = t;

      const rawDur = Number(payload.durationSec);
      if (Number.isFinite(rawDur) && rawDur > 0) {
        cur.track.duration = rawDur;
        if (db.tracks[cur.key] && !(db.tracks[cur.key].d > 0)) {
          db.tracks[cur.key].d = Math.round(rawDur);
        }
      }

      if (payload.paused || cur.ended || !(d > 0 && d < MAX_DELTA_SEC)) {
        return { counted: false, flushed: false, delta: 0, secs: cur.secs, pending: cur.pending };
      }

      cur.secs = round2(cur.secs + d);
      cur.pending = round2(cur.pending + d);

      const effectiveDur = (Number.isFinite(rawDur) && rawDur > 0) ? rawDur : (Number(cur.track.duration) || 0);
      let countedNow = false;
      if (!cur.counted && cur.secs >= neededSeconds(effectiveDur)) {
        cur.counted = true;
        countedNow = true;
        addEntry(db, cur.key, 1, 0, toDate(payload.now, nowFn()));
        if (onDirty) onDirty(db, 'play');
        if (onPlayCounted) onPlayCounted(cur.key, cur.track, db);
      }

      let flushed = false;
      if (cur.pending >= FLUSH_AFTER) {
        flushed = flush(payload.now);
      }

      return { counted: countedNow, flushed, delta: round2(d), secs: cur.secs, pending: cur.pending };
    }

    function onSeeked(currentTime) {
      if (!cur) return;
      const t = Number(currentTime);
      if (Number.isFinite(t) && t >= 0) cur.last = t;
    }

    function onEnded(now) {
      if (!cur) return false;
      const flushed = flush(now);
      cur.ended = true;
      return flushed;
    }

    function onPlayAfterEnded(track, currentTime = 0, now) {
      if (cur && cur.ended) {
        startTrack(track || cur.track, currentTime, now);
        return true;
      }
      if (!cur && track) {
        startTrack(track, currentTime, now);
        return true;
      }
      return false;
    }

    return {
      startTrack,
      onTimeUpdate,
      onSeeked,
      onEnded,
      onPlayAfterEnded,
      flush,
      getDb: () => db,
      setDb: (nextDb) => {
        cur = null;
        db = normalizeDb(nextDb);
        return db;
      },
      getCurrent: () => (cur ? {
        key: cur.key,
        secs: cur.secs,
        pending: cur.pending,
        counted: cur.counted,
        ended: cur.ended,
        last: cur.last
      } : null)
    };
  }

  return {
    SCHEMA_VERSION,
    STORAGE_KEY,
    COUNT_AFTER,
    FLUSH_AFTER,
    MAX_DELTA_SEC,
    DEFAULT_KEEP_DAYS,
    QUOTA_KEEP_DAYS,
    dayKey,
    createEmptyDb,
    normalizeDb,
    trackKey,
    trackMeta,
    neededSeconds,
    addEntry,
    rememberTrack,
    compact,
    seedFromHistory,
    summarizeForPeriod,
    createTracker
  };
}));
