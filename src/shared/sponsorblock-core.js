// src/shared/sponsorblock-core.js
// JavaScript / sponsorblock-core.js / Browser & Node / Shared SponsorBlock validation, parsing & skip logic
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseSponsorBlockCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VALID_CATEGORIES = Object.freeze([
    'sponsor',
    'intro',
    'outro',
    'selfpromo',
    'music_offtopic',
    'interaction',
    'preview',
    'filler'
  ]);
  const VALID_CATEGORY_SET = new Set(VALID_CATEGORIES);

  const YOUTUBE_PLATFORMS = new Set([
    'youtube',
    'ytmusic',
    'ytm_library',
    'ytm_search',
    'ytm'
  ]);

  const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
  const YT_HOST_RE = /(?:^|\.)(?:youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com)$/i;
  const HASH_PREFIX_RE = /^[0-9a-f]{4}$/;

  const SKIP_END_GUARD_SEC = 0.5;
  const SKIP_START_LEAD_SEC = 0.25;

  function isValidCategory(category) {
    return typeof category === 'string' && VALID_CATEGORY_SET.has(category);
  }

  function isEnabledFromSetting(rawValue) {
    // Preserve existing PC default behavior: enabled unless explicitly set to '0'.
    return rawValue !== '0';
  }

  function isValidYouTubeVideoId(id) {
    return typeof id === 'string' && YT_ID_RE.test(id);
  }

  function isValidHashPrefix(prefix) {
    return typeof prefix === 'string' && HASH_PREFIX_RE.test(prefix);
  }

  function isYouTubeCompatibleUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return true;
    const trimmed = rawUrl.trim();
    if (!trimmed) return true;
    if (/^file:/i.test(trimmed)) return false;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      return YT_HOST_RE.test(parsed.hostname);
    } catch (_) {
      return false;
    }
  }

  function getEligibleVideoId(track) {
    if (!track || typeof track !== 'object') return '';
    if (track.isLocal === true || track.path || track.filePath) return '';

    const rawPlatform = track.platform || track.sourceProvider || track.provenance || '';
    const platform = String(rawPlatform).trim().toLowerCase();
    if (platform && !YOUTUBE_PLATFORMS.has(platform)) return '';

    if (!platform && !isYouTubeCompatibleUrl(track.url)) return '';
    if (platform && track.url && !isYouTubeCompatibleUrl(track.url)) return '';

    if (isValidYouTubeVideoId(track.videoId)) return track.videoId;
    if (isValidYouTubeVideoId(track.id)) return track.id;
    return '';
  }

  function isEligibleTrack(track) {
    return getEligibleVideoId(track) !== '';
  }

  function isSetLike(value) {
    return !!value && typeof value === 'object'
      && typeof value.has === 'function'
      && typeof value[Symbol.iterator] === 'function';
  }

  function isMutableSetLike(value) {
    return isSetLike(value) && typeof value.clear === 'function';
  }

  function parseEnabledCategories(raw) {
    if (isSetLike(raw)) {
      const out = new Set();
      for (const c of raw) {
        if (isValidCategory(c)) out.add(c);
      }
      return out;
    }
    if (Array.isArray(raw)) {
      const out = new Set();
      for (const c of raw) {
        if (isValidCategory(c)) out.add(c);
      }
      return out;
    }
    if (typeof raw === 'string' && raw.length > 0) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const out = new Set();
          for (const c of parsed) {
            if (isValidCategory(c)) out.add(c);
          }
          return out;
        }
      } catch (_) {}
    }
    return new Set(VALID_CATEGORIES);
  }

  function buildFallbackUuid(category, start, end) {
    return `sb_${category}_${start.toFixed(3)}_${end.toFixed(3)}`;
  }

  function getSegmentUuid(seg) {
    if (!seg || typeof seg !== 'object') return '';
    if (typeof seg.UUID === 'string' && seg.UUID.trim().length > 0) return seg.UUID.trim();
    if (typeof seg.uuid === 'string' && seg.uuid.trim().length > 0) return seg.uuid.trim();
    const cat = typeof seg.category === 'string' ? seg.category : '';
    const start = Number(seg.start);
    const end = Number(seg.end);
    if (isValidCategory(cat) && Number.isFinite(start) && start >= 0 && Number.isFinite(end) && end > start) {
      return buildFallbackUuid(cat, start, end);
    }
    return '';
  }

  function normalizeSegment(item) {
    if (!item || typeof item !== 'object') return null;
    const category = item.category;
    if (!isValidCategory(category)) return null;

    let start;
    let end;
    if (Array.isArray(item.segment) && item.segment.length >= 2) {
      start = item.segment[0];
      end = item.segment[1];
    } else {
      start = item.start;
      end = item.end;
    }

    if (typeof start !== 'number' || typeof end !== 'number') return null;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    if (start < 0 || end <= start) return null;

    const rawUuid = typeof item.UUID === 'string'
      ? item.UUID.trim()
      : (typeof item.uuid === 'string' ? item.uuid.trim() : '');
    const UUID = rawUuid.length > 0 ? rawUuid : buildFallbackUuid(category, start, end);

    return {
      category,
      start,
      end,
      UUID
    };
  }

  function parseSegments(rawEntries, videoId) {
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) return [];
    const hasValidVideoId = isValidYouTubeVideoId(videoId);

    // Detect hash-prefix bucket array: [{ videoID: '...', segments: [...] }, ...]
    const hasBuckets = rawEntries.some((entry) => entry && typeof entry === 'object' && Array.isArray(entry.segments));
    let candidates = [];

    if (hasBuckets) {
      if (!hasValidVideoId) return [];
      for (const bucket of rawEntries) {
        if (!bucket || typeof bucket !== 'object' || !Array.isArray(bucket.segments)) continue;
        if (bucket.videoID !== videoId) continue;
        for (const seg of bucket.segments) {
          candidates.push(seg);
        }
      }
    } else {
      for (const entry of rawEntries) {
        if (!entry || typeof entry !== 'object') continue;
        if (typeof entry.videoID === 'string') {
          if (!hasValidVideoId || entry.videoID !== videoId) continue;
        }
        candidates.push(entry);
      }
    }

    const seenUuids = new Set();
    const out = [];
    for (const item of candidates) {
      const normalized = normalizeSegment(item);
      if (!normalized) continue;
      if (seenUuids.has(normalized.UUID)) continue;
      seenUuids.add(normalized.UUID);
      out.push(normalized);
    }

    out.sort((a, b) => (a.start - b.start) || (b.end - a.end));
    return out;
  }

  function findSegmentToSkip(params) {
    if (!params || typeof params !== 'object') return null;
    const {
      currentTime,
      segments,
      enabledCategories = null,
      skippedUuids = null,
      skipBufferSec = SKIP_END_GUARD_SEC,
      startLeadSec = SKIP_START_LEAD_SEC
    } = params;

    if (typeof currentTime !== 'number' || !Number.isFinite(currentTime) || currentTime < 0) {
      return null;
    }
    if (!Array.isArray(segments) || segments.length === 0) return null;

    const buffer = (typeof skipBufferSec === 'number' && Number.isFinite(skipBufferSec) && skipBufferSec >= 0)
      ? skipBufferSec
      : SKIP_END_GUARD_SEC;
    const lead = (typeof startLeadSec === 'number' && Number.isFinite(startLeadSec) && startLeadSec >= 0)
      ? startLeadSec
      : SKIP_START_LEAD_SEC;

    const enabledSet = isSetLike(enabledCategories)
      ? enabledCategories
      : (Array.isArray(enabledCategories) ? new Set(enabledCategories) : VALID_CATEGORY_SET);

    const skippedSet = isSetLike(skippedUuids) ? skippedUuids : null;

    for (const seg of segments) {
      if (!seg || typeof seg !== 'object') continue;
      if (!isValidCategory(seg.category) || !enabledSet.has(seg.category)) continue;

      const start = seg.start;
      const end = seg.end;
      if (typeof start !== 'number' || typeof end !== 'number') continue;
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      if (start < 0 || end <= start) continue;

      const uuid = getSegmentUuid(seg);
      if (!uuid) continue;
      if (skippedSet && skippedSet.has(uuid)) continue;

      // Never seek into or out of a segment when <= buffer seconds remain (avoids end-boundary loops).
      if (end - currentTime <= buffer) continue;
      if (end <= currentTime) continue;

      const triggerStart = Math.max(0, start - lead);
      if (currentTime >= triggerStart && currentTime < end - buffer) {
        return {
          segment: seg,
          uuid,
          seekTo: end,
          category: seg.category
        };
      }
    }

    return null;
  }

  function resetSkippedForTrackChange(skippedUuids) {
    if (isMutableSetLike(skippedUuids)) {
      skippedUuids.clear();
      return skippedUuids;
    }
    return new Set();
  }

  function resetSkippedForRepeatOne(skippedUuids) {
    if (isMutableSetLike(skippedUuids)) {
      skippedUuids.clear();
      return skippedUuids;
    }
    return new Set();
  }

  // Manual seek policy: preserve skipped UUIDs so each valid segment is skipped
  // at most once per playback pass and seeking back into a skipped segment never loops.
  function handleManualSeek(skippedUuids) {
    return isSetLike(skippedUuids) ? skippedUuids : new Set();
  }

  return {
    VALID_CATEGORIES,
    SKIP_END_GUARD_SEC,
    SKIP_START_LEAD_SEC,
    isValidCategory,
    isEnabledFromSetting,
    isValidYouTubeVideoId,
    isValidHashPrefix,
    getEligibleVideoId,
    isEligibleTrack,
    parseEnabledCategories,
    getSegmentUuid,
    parseSegments,
    findSegmentToSkip,
    resetSkippedForTrackChange,
    resetSkippedForRepeatOne,
    handleManualSeek
  };
}));
