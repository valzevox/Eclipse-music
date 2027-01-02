// src/renderer/features/holiday.js
// Seasonal themes for Eclipse PC: Vietnamese Tet (Lunar New Year) and Christmas.
// Tet runs 40 days before Lunar New Year through the 15th day of the new year (Vietnam table 2027-2040).
// Christmas runs Dec 1 - Jan 6. During the Dec 28 - Jan 6 overlap, Tet takes precedence unless explicitly disabled.
// Separate storage keys ensure Tet never mutates eclipse_holiday, eclipse_holiday_seen, theme mode, or accent color.
(function (root) {
  'use strict';

  // Christmas constants & keys (preserved)
  const KEY = 'eclipse_holiday'; // 'on' | 'off'; absent = auto-enable in season
  const SEEN = 'eclipse_holiday_seen'; // Christmas season year string
  const FRAME_MS = 33; // ~30fps cap (Normal Mode)
  const PERF_FRAME_MS = 50; // ~20fps cap (Performance Mode)
  const POPUP_MS = 10000; // ~10s auto-dismiss
  const MIN_FLAKES = 45;

  // Vietnamese Tet constants & keys (separate from Christmas)
  const TET_KEY = 'eclipse_tet'; // 'on' | 'off' (also honors '0' as off, '1' as on); absent = auto-enable in season
  const TET_SEEN = 'eclipse_tet_seen'; // Tet lunar year string
  const TET_FRAME_MS = 33; // ~30fps cap
  const TET_DAYS_BEFORE = 40;
  const TET_DAYS_AFTER = 14; // 15th day of the 1st lunar month

  // First day of the lunar year in Vietnam (UTC+7), [month, day].
  const TET = {
    2027: [2, 6],
    2028: [1, 26],
    2029: [2, 13],
    2030: [2, 2],
    2031: [1, 23],
    2032: [2, 11],
    2033: [1, 31],
    2034: [2, 19],
    2035: [2, 8],
    2036: [1, 28],
    2037: [2, 15],
    2038: [2, 4],
    2039: [1, 24],
    2040: [2, 12]
  };

  // ---------- Christmas pure rules ----------
  // Returns the year the season began in (Jan 1-6 belongs to previous Dec), or 0 outside Dec 1 - Jan 6.
  function season(date) {
    const m = date.getMonth();
    const d = date.getDate();
    if (m === 11) return date.getFullYear();
    return m === 0 && d <= 6 ? date.getFullYear() - 1 : 0;
  }

  const isOn = (saved, date) => (saved === 'on' || saved === 'off' ? saved === 'on' : season(date) > 0);

  // In season, 'on' is the default so nothing is persisted and it ends naturally with the season.
  const savedFor = (on, date) => (on ? (season(date) ? null : 'on') : 'off');

  const shouldAnnounce = (saved, seen, date) =>
    !!season(date) && isOn(saved, date) && String(seen || '') !== String(season(date));

  function flakeCount(env) {
    const small = (env && env.cores && env.cores <= 4) || (env && env.memory && env.memory <= 3);
    const base = small ? 70 : 120;
    const areaRatio = env && env.width && env.height
      ? Math.min(1.25, Math.max(0.5, (env.width * env.height) / (1280 * 720)))
      : 1;
    return Math.max(MIN_FLAKES, Math.min(150, Math.round(base * areaRatio)));
  }

  function adapt(count, averageMs, frameMs) {
    const budget = (frameMs || FRAME_MS) * 1.8;
    if (averageMs <= budget) return Math.max(MIN_FLAKES, count);
    return Math.max(MIN_FLAKES, Math.floor(count / 2));
  }

  const snowing = (s) => !!s.on && !s.hidden && !s.covered && !s.reduced && !s.lowBattery;

  function makeFlake(w, h, rnd, anywhere) {
    const depth = rnd(); // 0 far/slow, 1 near/fast
    return {
      x: rnd() * w,
      y: anywhere ? rnd() * h : -8,
      r: 1.4 + depth * 2.6,
      v: 14 + depth * 30,
      sway: 6 + rnd() * 14,
      phase: rnd() * 6.28,
      a: 0.5 + depth * 0.45
    };
  }

  function moveFlake(f, dt, w, h, rnd) {
    f.y += f.v * dt;
    f.phase += dt * 0.8;
    return f.y > h + 8 ? makeFlake(w, h, rnd, false) : f;
  }

  // ---------- Vietnamese Tet pure rules ----------
  // Uses local calendar date mapped to UTC midnight so DST transitions never cause fractional-day drift.
  function tetSeason(date) {
    const today = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    for (const year of [date.getFullYear(), date.getFullYear() + 1]) {
      const tet = TET[year];
      if (!tet) continue;
      const days = (today - Date.UTC(year, tet[0] - 1, tet[1])) / 864e5;
      if (days >= -TET_DAYS_BEFORE && days <= TET_DAYS_AFTER) return year;
    }
    return 0;
  }

  const isTetOff = (saved) => saved === 'off' || saved === '0';
  const isTetExplicitOn = (saved) => saved === 'on' || saved === '1';

  const isTetOn = (saved, date) => {
    if (isTetExplicitOn(saved)) return true;
    if (isTetOff(saved)) return false;
    return tetSeason(date) > 0;
  };

  const tetSavedFor = (on, date) => (on ? (tetSeason(date) ? null : 'on') : 'off');

  const shouldAnnounceTet = (saved, seen, date) =>
    !!tetSeason(date) && isTetOn(saved, date) && String(seen || '') !== String(tetSeason(date));

  // Deterministic resolver: never renders two competing seasonal backgrounds simultaneously.
  // During Dec 28 - Jan 6 overlap, Tet takes precedence unless explicitly disabled ('off' / '0').
  function resolveHoliday(holidaySaved, tetSaved, date) {
    if (tetSeason(date) > 0 && !isTetOff(tetSaved)) return 'tet';
    if (isTetExplicitOn(tetSaved)) return 'tet';
    if (isOn(holidaySaved, date)) return 'christmas';
    return 'none';
  }

  function petalCount(env) {
    const small = (env && env.cores && env.cores <= 4) || (env && env.memory && env.memory <= 3);
    return small ? 22 : 45;
  }

  // Late frames halve petal count down to 0 so weaker devices stay responsive.
  function adaptPetals(count, averageMs, frameMs) {
    const budget = (frameMs || TET_FRAME_MS) * 1.8;
    if (averageMs <= budget) return count;
    return count > 12 ? Math.floor(count / 2) : 0;
  }

  const falling = (s) => !!s.on && !s.hidden && !s.covered && !s.perf && !s.reduced && !s.lowBattery;

  function makePetal(w, h, rnd, anywhere) {
    const depth = rnd(); // 0 far and slow, 1 near and fast
    // kind: 0 apricot petal, 1 peach petal, 2 whole apricot blossom, 3 whole peach blossom
    const kind = (rnd() < 0.5 ? 0 : 1) + (rnd() < 0.22 ? 2 : 0);
    return {
      x: rnd() * w,
      y: anywhere ? rnd() * h : -14,
      size: (kind > 1 ? 11 : 7) + depth * 5,
      v: 14 + depth * 24,
      sway: 10 + rnd() * 18,
      phase: rnd() * 6.28,
      turn: rnd() * 6.28,
      spin: rnd() * 1.6 - 0.8,
      a: 0.4 + depth * 0.45,
      kind
    };
  }

  function movePetal(p, dt, w, h, rnd) {
    p.y += p.v * dt;
    p.phase += dt * 0.9;
    p.turn += p.spin * dt;
    return p.y > h + 14 ? makePetal(w, h, rnd, false) : p;
  }

  const core = {
    KEY,
    SEEN,
    FRAME_MS,
    PERF_FRAME_MS,
    POPUP_MS,
    MIN_FLAKES,
    TET_KEY,
    TET_SEEN,
    TET_FRAME_MS,
    TET_DAYS_BEFORE,
    TET_DAYS_AFTER,
    TET,
    season,
    isOn,
    savedFor,
    shouldAnnounce,
    flakeCount,
    adapt,
    snowing,
    makeFlake,
    moveFlake,
    tetSeason,
    isTetOff,
    isTetOn,
    tetSavedFor,
    shouldAnnounceTet,
    resolveHoliday,
    petalCount,
    adaptPetals,
    falling,
    makePetal,
    movePetal
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = core;
  if (typeof document === 'undefined') return;

  // ---------- Browser / Renderer ----------
  const read = (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } };
  const write = (k, v) => {
    try {
      if (v == null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    } catch (_) {}
  };

  const reducedQuery = root.matchMedia ? root.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const clockNow = () => (root.performance && typeof root.performance.now === 'function' ? root.performance.now() : Date.now());

  let layer = null;
  let mountedTheme = null;
  let snowCanvas = null;
  let ctx = null;
  let contextAvailable = false;
  let flakes = [];
  let petals = [];
  let sprites = null;
  let spritesLight = null;
  let petalTarget = petalCount({ cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory });
  let adaptiveCap = null;
  let lastPerf = null;
  let logicalWidth = 0;
  let logicalHeight = 0;
  let rafId = 0;
  let animationRunning = false;
  let startedAt = 0;
  let last = 0;
  let lastFrameRendered = 0;
  let renderedFlakeCount = 0;
  let renderedPetalCount = 0;
  let lastError = null;
  let loggedError = null;
  let slow = { frames: 0, ms: 0 };
  let announceTimer = 0;
  let toastClock = 0;
  let toastRemoveTimer = 0;
  let onBattery = false;
  let lowBattery = false;
  let unsubPowerState = null;
  let batteryObj = null;
  let onBatteryChange = null;
  let destroyed = false;

  const currentTheme = () => resolveHoliday(read(KEY), read(TET_KEY), new Date());
  const active = () => currentTheme() === 'christmas';
  const tetActive = () => currentTheme() === 'tet';
  const isPerfMode = () => {
    const saved = read('eclipse_perf_mode');
    return document.body.classList.contains('perf') || saved === '1' || saved === 'true';
  };
  const isReducedMotion = () =>
    document.documentElement.classList.contains('force-reduced-motion') ||
    !!(reducedQuery && reducedQuery.matches);
  const isPowerSave = () => onBattery || lowBattery;
  const isModalCovered = () => {
    if (typeof document.getElementById === 'function') {
      const splash = document.getElementById('splash');
      if (splash && !(splash.classList && (splash.classList.contains('hide') || splash.classList.contains('hidden')))) {
        return true;
      }
    }
    return !!(
      typeof document.querySelector === 'function' &&
      document.querySelector('.modal-backdrop.visible, #eclipse-update-modal:not(.hidden), #update-modal:not(.hidden)')
    );
  };
  const covered = () => !!document.hidden || isModalCovered();

  function recordError(msg) {
    lastError = msg;
    if (loggedError !== msg && typeof console !== 'undefined' && console && typeof console.warn === 'function') {
      loggedError = msg;
      try { console.warn('[holiday] ' + msg); } catch (_) {}
    }
  }

  function baseTargetCount(perf) {
    const rawW = typeof root.innerWidth === 'number' ? root.innerWidth : 1280;
    const rawH = typeof root.innerHeight === 'number' ? root.innerHeight : 720;
    const base = flakeCount({
      cores: navigator.hardwareConcurrency,
      memory: navigator.deviceMemory,
      width: rawW > 0 ? rawW : 1280,
      height: rawH > 0 ? rawH : 720
    });
    if (perf) return Math.max(MIN_FLAKES, Math.min(60, Math.round(base * 0.55)));
    return Math.max(70, Math.min(120, base));
  }

  function effectiveTargetCount(perf) {
    const base = baseTargetCount(perf);
    if (adaptiveCap !== null) return Math.max(MIN_FLAKES, Math.min(base, adaptiveCap));
    return base;
  }

  // ---------- Christmas SVGs ----------
  function lightsSvg() {
    const colours = ['#ff5a5f', '#ffd166', '#5ee08a', '#6cb8ff', '#ff7ac6'];
    let wire = 'M0 3';
    let bulbs = '';
    for (let i = 0; i < 6; i++) {
      const x = i * 100;
      wire += ` Q${x + 50} 15 ${x + 100} 3`;
      [15, 38, 62, 85].forEach((dx, n) => {
        const t = dx / 100;
        const y = 2 * t * (1 - t) * 15 + (1 - 2 * t * (1 - t)) * 3;
        const c = colours[(i * 4 + n) % colours.length];
        bulbs += `<g class="holiday-bulb b${(i + n) % 3}" transform="translate(${x + dx} ${y.toFixed(1)}) scale(.8)">` +
          `<circle cy="6" r="8" fill="${c}" opacity=".22"/>` +
          `<rect x="-1.6" y="-.5" width="3.2" height="3" rx="1" fill="#6b7280"/>` +
          `<ellipse cy="6" rx="2.8" ry="4" fill="${c}"/>` +
          `</g>`;
      });
    }
    return `<svg class="holiday-lights" viewBox="0 0 600 24" preserveAspectRatio="xMidYMin meet"><path d="${wire}" fill="none" stroke="#4b5563" stroke-width="1.2"/>${bulbs}</svg>`;
  }

  function snowmanSvg(x, y, scale, scarfColor) {
    return `<g class="holiday-snowman" transform="translate(${x} ${y}) scale(${scale})">` +
      `<ellipse cx="0" cy="18" rx="14" ry="12" fill="var(--holiday-snow-body, rgba(240,246,255,0.88))"/>` +
      `<circle cx="0" cy="1" r="9.5" fill="var(--holiday-snow-body, rgba(240,246,255,0.92))"/>` +
      `<circle cx="0" cy="-12" r="7" fill="var(--holiday-snow-body, rgba(245,249,255,0.95))"/>` +
      `<rect x="-6.5" y="-21" width="13" height="2.4" rx="1" fill="#1f2937"/>` +
      `<rect x="-4.5" y="-28" width="9" height="7.5" rx="1" fill="#1f2937"/>` +
      `<rect x="-4.5" y="-22.5" width="9" height="1.6" fill="${scarfColor}"/>` +
      `<circle cx="-2.3" cy="-13.5" r="1" fill="#111827"/>` +
      `<circle cx="2.3" cy="-13.5" r="1" fill="#111827"/>` +
      `<polygon points="0,-11.5 6,-10.5 0,-9.5" fill="#fb923c"/>` +
      `<rect x="-6" y="-5.5" width="12" height="2.8" rx="1.4" fill="${scarfColor}"/>` +
      `<rect x="2" y="-4" width="2.6" height="7" rx="1" fill="${scarfColor}"/>` +
      `<circle cx="0" cy="0" r="1" fill="#374151"/>` +
      `<circle cx="0" cy="4.5" r="1" fill="#374151"/>` +
      `</g>`;
  }

  function hillsSvg() {
    const fir = (x, y, s, c) =>
      `<g transform="translate(${x} ${y}) scale(${s})" fill="${c}"><path d="M0-62 15-36H8l14 22H11l15 22h-52l15-22h-11l14-22h-7z"/><rect x="-3" y="8" width="6" height="9"/></g>`;
    return `<svg class="holiday-hills" viewBox="0 0 400 150" preserveAspectRatio="xMidYMax slice">` +
      `<path class="far" d="M0 92Q90 48 190 86T400 70V150H0z"/>` +
      `${fir(48, 78, 0.62, 'var(--holiday-fir-far, rgba(30,58,88,0.45))')}` +
      `${fir(82, 72, 0.8, 'var(--holiday-fir-far, rgba(30,58,88,0.45))')}` +
      `${fir(318, 76, 0.72, 'var(--holiday-fir-far, rgba(30,58,88,0.45))')}` +
      `${fir(350, 72, 0.95, 'var(--holiday-fir, rgba(22,48,74,0.62))')}` +
      `${fir(22, 100, 1, 'var(--holiday-fir, rgba(22,48,74,0.62))')}` +
      `<path class="near" d="M0 116Q110 84 220 116T400 104V150H0z"/>` +
      `${snowmanSvg(34, 118, 0.85, '#ef4444')}` +
      `${snowmanSvg(368, 114, 0.78, '#38bdf8')}` +
      `</svg>`;
  }

  // ---------- Vietnamese Tet SVGs ----------
  function tetBlossomSvg(x, y, scale, petal, heart) {
    const leaves = [0, 72, 144, 216, 288]
      .map((r) => `<ellipse cy="-3.1" rx="2.3" ry="2.9" transform="rotate(${r})"/>`)
      .join('');
    return `<g transform="translate(${x} ${y}) rotate(${(x * 7) % 72}) scale(${scale})" fill="${petal}">${leaves}<circle r="1.5" fill="${heart}"/></g>`;
  }

  function tetLanternsSvg() {
    let cord = 'M0 3';
    let lamps = '';
    for (let i = 0; i < 8; i++) {
      const x = i * 100;
      cord += ` Q${x + 50} 13 ${x + 100} 3`;
      [22, 50, 78].forEach((dx, n) => {
        const t = dx / 100;
        const y = 2 * t * (1 - t) * 13 + (1 - 2 * t * (1 - t)) * 3;
        const c = (i * 3 + n) % 2 ? '#f0b429' : '#e5382c';
        const rib = (i * 3 + n) % 2 ? '#b7791f' : '#a3201a';
        lamps += `<g transform="translate(${x + dx} ${y.toFixed(1)}) scale(.86)">` +
          `<g class="holiday-lantern b${(i + n) % 3}">` +
          `<circle cy="7" r="10" fill="${c}" opacity=".2"/>` +
          `<rect x="-2" y="1" width="4" height="1.6" rx=".6" fill="#f6c945"/>` +
          `<ellipse cy="7" rx="5.4" ry="4.6" fill="${c}"/>` +
          `<path d="M0 2.4v9.2M-2.6 3q-2 4 0 8M2.6 3q2 4 0 8" fill="none" stroke="${rib}" stroke-width=".6"/>` +
          `<rect x="-2" y="11.4" width="4" height="1.4" rx=".6" fill="#f6c945"/>` +
          `<path d="M-1 12.8v4M0 12.8v5M1 12.8v4" stroke="#f6c945" stroke-width=".6"/>` +
          `</g></g>`;
      });
    }
    return `<svg class="holiday-lights" viewBox="0 0 800 26" preserveAspectRatio="xMidYMin meet"><path d="${cord}" fill="none" stroke="#8a5a2b" stroke-width="1"/>${lamps}</svg>`;
  }

  function tetBranchSvg(side, petal, heart) {
    const flowers = [
      [136, 30, 1.7], [112, 46, 1.35], [94, 40, 1.8], [72, 62, 1.5], [50, 58, 1.2],
      [28, 76, 1.6], [104, 74, 1.5], [88, 98, 1.25], [76, 118, 1.6], [128, 62, 1.1]
    ];
    const buds = [[60, 47], [14, 82], [66, 130], [120, 32], [40, 80], [98, 88]];
    return `<svg class="holiday-branch ${side}" viewBox="0 0 150 150">` +
      `<g fill="none" stroke="var(--holiday-wood)" stroke-linecap="round">` +
      `<path d="M154 22Q120 36 96 44T14 82" stroke-width="3.4"/>` +
      `<path d="M126 34Q108 62 98 84T66 130" stroke-width="2.4"/>` +
      `<path d="M82 50Q70 44 60 47M50 62Q44 70 40 80" stroke-width="1.6"/>` +
      `</g>` +
      `${flowers.map((f) => tetBlossomSvg(f[0], f[1], f[2], petal, heart)).join('')}` +
      `<g fill="${petal}">${buds.map((b) => `<circle cx="${b[0]}" cy="${b[1]}" r="2.6"/>`).join('')}</g>` +
      `</svg>`;
  }

  function tetHillsSvg() {
    const fruit = [
      [-4, -56], [9, -50], [-17, -45], [-5, -40], [19, -36], [6, -33],
      [-24, -29], [-11, -25], [24, -21], [11, -18], [-19, -13], [-2, -12]
    ];
    const tree = (x, y, s) =>
      `<g transform="translate(${x} ${y}) scale(${s})">` +
      `<g fill="var(--holiday-leaf)"><circle cy="-46" r="18"/><circle cx="-15" cy="-34" r="16"/><circle cx="15" cy="-34" r="16"/><circle cx="-17" cy="-18" r="16"/><circle cx="17" cy="-18" r="16"/><circle cy="-20" r="18"/></g>` +
      `<g fill="var(--holiday-fruit)">${fruit.map((f) => `<circle cx="${f[0]}" cy="${f[1]}" r="3.4"/>`).join('')}</g>` +
      `<rect x="-1.8" y="-4" width="3.6" height="12" fill="var(--holiday-wood)"/>` +
      `<path d="M-13 7h26l-4 17H-9z" fill="var(--holiday-pot)"/>` +
      `</g>`;
    const cake = (x, y, s) =>
      `<g transform="translate(${x} ${y}) scale(${s})">` +
      `<rect x="-13" y="-22" width="26" height="22" rx="2.5" fill="var(--holiday-leaf)"/>` +
      `<path d="M-4.5-22v22M4.5-22v22M-13-14.6h26M-13-7.4h26" stroke="var(--holiday-tie)" stroke-width="1.6"/>` +
      `</g>`;
    return `<svg class="holiday-hills" viewBox="0 0 800 160" preserveAspectRatio="xMidYMax slice">` +
      `<path class="far" d="M0 108Q180 68 380 102T800 88V160H0z"/>` +
      `<path class="near" d="M0 130Q220 98 440 130T800 118V160H0z"/>` +
      `${tree(96, 114, 0.68)}${tree(704, 114, 0.78)}${cake(166, 134, 0.68)}${cake(188, 138, 0.58)}` +
      `</svg>`;
  }

  function themeMarkup(theme) {
    if (theme === 'tet') {
      return `<div class="holiday-sky"></div>` +
        `${tetHillsSvg()}` +
        `${tetBranchSvg('left', '#ff9db5', '#c2185b')}` +
        `${tetBranchSvg('right', '#ffcf33', '#c65d00')}` +
        `${tetLanternsSvg()}`;
    }
    return `<div class="holiday-sky"></div>${hillsSvg()}${lightsSvg()}`;
  }

  // Build 4 reusable offscreen canvas sprites once per light/dark palette.
  function ensureSprites(light) {
    if (sprites && spritesLight === light) return sprites;
    const palette = light
      ? [['#f2b705', ''], ['#ec6f92', ''], ['#f2b705', '#b45309'], ['#ec6f92', '#9d174d']]
      : [['#ffd54a', ''], ['#ffa3ba', ''], ['#ffd54a', '#c65d00'], ['#ffa3ba', '#c2185b']];
    const next = [];
    for (let k = 0; k < palette.length; k++) {
      const [petalColor, heartColor] = palette[k];
      const c = document.createElement('canvas');
      c.width = 32;
      c.height = 32;
      const g = c && typeof c.getContext === 'function' ? c.getContext('2d') : null;
      if (!g || typeof g.translate !== 'function' || typeof g.ellipse !== 'function' || typeof g.arc !== 'function') {
        sprites = null;
        spritesLight = light;
        return null;
      }
      g.translate(16, 16);
      g.fillStyle = petalColor;
      const count = heartColor ? 5 : 1;
      for (let i = 0; i < count; i++) {
        g.beginPath();
        if (heartColor) g.ellipse(0, -8.5, 6, 7.5, 0, 0, 6.2831853);
        else g.ellipse(0, 0, 9, 14, 0, 0, 6.2831853);
        g.fill();
        if (typeof g.rotate === 'function') g.rotate(Math.PI * 0.4);
      }
      if (heartColor) {
        g.fillStyle = heartColor;
        g.beginPath();
        g.arc(0, 0, 3.6, 0, 6.2831853);
        g.fill();
      }
      next.push(c);
    }
    sprites = next;
    spritesLight = light;
    return sprites;
  }

  function acquireContext() {
    if (!snowCanvas) {
      ctx = null;
      contextAvailable = false;
      return null;
    }
    try {
      const nextCtx = snowCanvas.getContext('2d');
      if (!nextCtx) {
        ctx = null;
        contextAvailable = false;
        recordError('2d_context_unavailable');
        return null;
      }
      ctx = nextCtx;
      contextAvailable = true;
      if (lastError === '2d_context_unavailable') {
        lastError = null;
        loggedError = null;
      }
      return ctx;
    } catch (err) {
      ctx = null;
      contextAvailable = false;
      recordError(err && err.message ? err.message : String(err));
      return null;
    }
  }

  function resizeCanvas() {
    if (!snowCanvas) return { w: 0, h: 0, dpr: 1 };
    const rawW = typeof root.innerWidth === 'number' ? root.innerWidth : 1280;
    const rawH = typeof root.innerHeight === 'number' ? root.innerHeight : 720;
    const w = Math.max(0, rawW);
    const h = Math.max(0, rawH);
    const dpr = Math.max(1, Math.min(2, root.devicePixelRatio || 1));
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (snowCanvas.width !== pw || snowCanvas.height !== ph) {
      snowCanvas.width = pw;
      snowCanvas.height = ph;
    }
    if (w > 0 && h > 0 && logicalWidth > 0 && logicalHeight > 0 && (w !== logicalWidth || h !== logicalHeight)) {
      const sx = w / logicalWidth;
      const sy = h / logicalHeight;
      for (let i = 0; i < flakes.length; i++) {
        flakes[i].x *= sx;
        flakes[i].y *= sy;
      }
      for (let i = 0; i < petals.length; i++) {
        petals[i].x *= sx;
        petals[i].y *= sy;
      }
    }
    if (w > 0 && h > 0) {
      logicalWidth = w;
      logicalHeight = h;
    }
    return { w, h, dpr };
  }

  function build(theme) {
    const targetTheme = theme === 'tet' ? 'tet' : 'christmas';
    const existingBg = typeof document.getElementById === 'function' ? document.getElementById('holiday-bg') : null;
    layer = layer && layer.isConnected ? layer : existingBg;
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'holiday-bg';
      layer.setAttribute('aria-hidden', 'true');
      layer.innerHTML = themeMarkup(targetTheme);
      mountedTheme = targetTheme;
      const after = typeof document.getElementById === 'function' ? document.getElementById('cover-bg') : null;
      if (after && typeof after.after === 'function') after.after(layer);
      else if (typeof document.body.prepend === 'function') document.body.prepend(layer);
      else document.body.appendChild(layer);
    } else {
      const needsRebuild =
        mountedTheme !== targetTheme ||
        (typeof layer.querySelector === 'function' && !layer.querySelector('.holiday-sky'));
      if (typeof layer.querySelector === 'function') {
        const legacyCanvas = layer.querySelector('.holiday-snow-canvas');
        if (legacyCanvas && typeof legacyCanvas.remove === 'function') legacyCanvas.remove();
      }
      if (needsRebuild) {
        layer.innerHTML = themeMarkup(targetTheme);
        mountedTheme = targetTheme;
      }
    }
    layer.classList.toggle('holiday-tet', targetTheme === 'tet');
    layer.classList.toggle('holiday-christmas', targetTheme === 'christmas');

    const prevCanvas = snowCanvas;
    const existingCanvas = typeof document.getElementById === 'function' ? document.getElementById('holiday-snow-overlay') : null;
    snowCanvas = snowCanvas && snowCanvas.isConnected ? snowCanvas : existingCanvas;
    if (!snowCanvas) {
      snowCanvas = document.createElement('canvas');
      snowCanvas.id = 'holiday-snow-overlay';
      snowCanvas.setAttribute('aria-hidden', 'true');
      document.body.appendChild(snowCanvas);
    } else if (snowCanvas.parentElement !== document.body && typeof document.body.appendChild === 'function') {
      document.body.appendChild(snowCanvas);
    }
    if (typeof snowCanvas.setAttribute === 'function') {
      snowCanvas.setAttribute('data-theme', targetTheme);
    }

    resizeCanvas();
    if (snowCanvas !== prevCanvas || !ctx || !contextAvailable) acquireContext();
  }

  function removeLayers() {
    const bgEl = layer || (typeof document.getElementById === 'function' ? document.getElementById('holiday-bg') : null);
    if (bgEl && typeof bgEl.remove === 'function') bgEl.remove();
    const snowEl = snowCanvas || (typeof document.getElementById === 'function' ? document.getElementById('holiday-snow-overlay') : null);
    if (snowEl && typeof snowEl.remove === 'function') snowEl.remove();
    layer = null;
    mountedTheme = null;
    snowCanvas = null;
    ctx = null;
    contextAvailable = false;
    flakes = [];
    petals = [];
    logicalWidth = 0;
    logicalHeight = 0;
    renderedFlakeCount = 0;
    renderedPetalCount = 0;
    adaptiveCap = null;
    lastPerf = null;
  }

  function stopSnow() {
    if (rafId && root.cancelAnimationFrame) root.cancelAnimationFrame(rafId);
    rafId = 0;
    animationRunning = false;
    renderedFlakeCount = 0;
    renderedPetalCount = 0;
    last = 0;
    if (snowCanvas && ctx) {
      try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, snowCanvas.width, snowCanvas.height);
      } catch (err) {
        recordError(err && err.message ? err.message : String(err));
      }
    }
  }

  function canAnimateTheme(theme, perf, reduced) {
    if (theme === 'tet') {
      return petalTarget > 0 && falling({
        on: true,
        hidden: !!document.hidden,
        covered: isModalCovered(),
        perf,
        reduced,
        lowBattery: isPowerSave()
      });
    }
    if (theme === 'christmas') {
      return snowing({
        on: true,
        hidden: !!document.hidden,
        covered: isModalCovered(),
        perf,
        reduced,
        lowBattery: isPowerSave()
      });
    }
    return false;
  }

  function startSnow() {
    if (destroyed || !snowCanvas || animationRunning) return;
    const theme = currentTheme();
    const perf = isPerfMode();
    const reduced = isReducedMotion();
    if (!canAnimateTheme(theme, perf, reduced) || typeof root.requestAnimationFrame !== 'function') return;
    animationRunning = true;
    slow = { frames: 0, ms: 0 };
    startedAt = 0;
    last = 0;
    lastPerf = perf;
    rafId = root.requestAnimationFrame(tick);
  }

  function renderChristmas(w, h, dpr, dt, ts, perf) {
    if (lastPerf !== null && perf !== lastPerf) {
      adaptiveCap = null;
      slow = { frames: 0, ms: 0 };
      startedAt = ts;
    }
    lastPerf = perf;

    const frameInterval = perf ? PERF_FRAME_MS : FRAME_MS;
    if (last && ts - last < frameInterval - 6) return 'skip';
    if (!startedAt) startedAt = ts;

    if (last && ts - startedAt > 8000 && ts - last < 500) {
      slow.frames++;
      slow.ms += ts - last;
      if (slow.frames >= 120) {
        const current = effectiveTargetCount(perf);
        const nextCap = adapt(current, slow.ms / slow.frames, frameInterval);
        if (nextCap < current) adaptiveCap = Math.max(MIN_FLAKES, nextCap);
        slow = { frames: 0, ms: 0 };
      }
    }

    last = ts;
    const desired = effectiveTargetCount(perf);
    while (flakes.length < desired) flakes.push(makeFlake(w, h, Math.random, true));
    if (flakes.length > desired) flakes.length = desired;

    if (!ctx) acquireContext();
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = document.body.classList.contains('theme-light') ? '#8fb0dc' : '#ffffff';
      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i] = moveFlake(flakes[i], dt, w, h, Math.random);
        ctx.globalAlpha = f.a;
        ctx.beginPath();
        ctx.arc(f.x + Math.sin(f.phase) * f.sway, f.y, f.r, 0, 6.2831853);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      renderedFlakeCount = flakes.length;
      renderedPetalCount = 0;
      lastFrameRendered = Date.now();
    } else {
      renderedFlakeCount = 0;
      renderedPetalCount = 0;
    }
    return 'ok';
  }

  function renderTet(w, h, dpr, dt, ts) {
    if (last && ts - last < TET_FRAME_MS - 6) return 'skip';
    if (!startedAt) startedAt = ts;

    if (last && ts - startedAt > 8000 && ts - last < 500) {
      slow.frames++;
      slow.ms += ts - last;
      if (slow.frames >= 120) {
        petalTarget = adaptPetals(petalTarget, slow.ms / slow.frames, TET_FRAME_MS);
        slow = { frames: 0, ms: 0 };
        if (petalTarget <= 0) {
          stopSnow();
          return 'stop';
        }
      }
    }

    last = ts;
    while (petals.length < petalTarget) petals.push(makePetal(w, h, Math.random, true));
    if (petals.length > petalTarget) petals.length = petalTarget;

    if (!ctx) acquireContext();
    if (ctx) {
      const light = document.body.classList.contains('theme-light');
      const spriteSet = ensureSprites(light);
      const canDrawImage = !!(spriteSet && typeof ctx.drawImage === 'function' && typeof ctx.translate === 'function' && typeof ctx.rotate === 'function' && typeof ctx.scale === 'function');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      for (let i = 0; i < petals.length; i++) {
        const p = petals[i] = movePetal(petals[i], dt, w, h, Math.random);
        ctx.globalAlpha = p.a;
        const px = p.x + Math.sin(p.phase) * p.sway;
        if (canDrawImage) {
          ctx.translate(px, p.y);
          ctx.rotate(p.turn);
          ctx.scale(p.kind > 1 ? 1 : 0.45 + 0.55 * Math.abs(Math.cos(p.phase)), 1);
          ctx.drawImage(spriteSet[p.kind], -p.size / 2, -p.size / 2, p.size, p.size);
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        } else {
          const isApricot = p.kind === 0 || p.kind === 2;
          ctx.fillStyle = light
            ? (isApricot ? '#f2b705' : '#ec6f92')
            : (isApricot ? '#ffd54a' : '#ffa3ba');
          ctx.beginPath();
          ctx.arc(px, p.y, p.size * 0.45, 0, 6.2831853);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
      renderedPetalCount = petals.length;
      renderedFlakeCount = 0;
      lastFrameRendered = Date.now();
    } else {
      renderedPetalCount = 0;
      renderedFlakeCount = 0;
    }
    return 'ok';
  }

  function tick(now) {
    if (destroyed || !snowCanvas || !animationRunning) {
      rafId = 0;
      animationRunning = false;
      return;
    }

    try {
      const theme = currentTheme();
      const perf = isPerfMode();
      const reduced = isReducedMotion();
      if (!canAnimateTheme(theme, perf, reduced)) {
        stopSnow();
        return;
      }

      const ts = typeof now === 'number' ? now : clockNow();
      const { w, h, dpr } = resizeCanvas();
      if (w <= 0 || h <= 0) {
        renderedFlakeCount = 0;
        renderedPetalCount = 0;
        last = ts;
        rafId = root.requestAnimationFrame(tick);
        return;
      }

      const dt = last ? Math.min(0.1, Math.max(0, (ts - last) / 1000)) : 0;
      const result = theme === 'tet'
        ? renderTet(w, h, dpr, dt, ts)
        : renderChristmas(w, h, dpr, dt, ts, perf);
      if (result === 'stop') return;

      rafId = root.requestAnimationFrame(tick);
    } catch (err) {
      recordError(err && err.message ? err.message : String(err));
      if (rafId && root.cancelAnimationFrame) root.cancelAnimationFrame(rafId);
      rafId = 0;
      animationRunning = false;
      renderedFlakeCount = 0;
      renderedPetalCount = 0;
      last = 0;
    }
  }

  let _lastSeasonalIcon = undefined;
  function syncSeasonalIcon(theme) {
    const next = theme === 'tet' ? 'tet' : (theme === 'christmas' ? 'christmas' : null);
    if (next === _lastSeasonalIcon) return;
    _lastSeasonalIcon = next;
    try {
      if (typeof root.setSeasonalAppIcon === 'function') {
        root.setSeasonalAppIcon(next);
      }
    } catch (_) {}
  }

  function sync() {
    if (destroyed) return;
    const now = new Date();
    const xmasPref = read(KEY);
    const tetPref = read(TET_KEY);
    const theme = resolveHoliday(xmasPref, tetPref, now);
    const perf = isPerfMode();
    const reduced = isReducedMotion();

    if (theme !== 'none') {
      const themeChanged = mountedTheme !== null && mountedTheme !== theme;
      if (themeChanged) {
        stopSnow();
        flakes = [];
        petals = [];
        adaptiveCap = null;
        slow = { frames: 0, ms: 0 };
        startedAt = 0;
      }
      if (!layer || !layer.isConnected || !snowCanvas || !snowCanvas.isConnected || themeChanged) {
        adaptiveCap = null;
        build(theme);
      }
      if (lastPerf !== null && lastPerf !== perf) {
        adaptiveCap = null;
        slow = { frames: 0, ms: 0 };
        startedAt = 0;
      }
      lastPerf = perf;
    } else if (layer || snowCanvas || animationRunning ||
      (typeof document.getElementById === 'function' &&
        (document.getElementById('holiday-bg') || document.getElementById('holiday-snow-overlay')))) {
      stopSnow();
      removeLayers();
    }

    document.body.classList.toggle('holiday-on', theme === 'christmas');
    document.body.classList.toggle('tet-on', theme === 'tet');
    syncSeasonalIcon(theme);

    const btn = typeof document.getElementById === 'function' ? document.getElementById('btn-holiday-theme') : null;
    if (btn) {
      const xmasEnabled = isOn(xmasPref, now);
      const xmasShown = theme === 'christmas';
      btn.classList.toggle('active', xmasShown);
      btn.setAttribute('aria-pressed', String(xmasShown));
      btn.setAttribute('data-overridden', theme === 'tet' && xmasEnabled ? 'tet' : 'false');
    }

    const tetBtn = typeof document.getElementById === 'function' ? document.getElementById('btn-tet-theme') : null;
    if (tetBtn) {
      const tetShown = theme === 'tet';
      tetBtn.classList.toggle('active', tetShown);
      tetBtn.setAttribute('aria-pressed', String(tetShown));
    }

    if (layer) layer.classList.toggle('still', reduced || perf || isPowerSave());

    if (canAnimateTheme(theme, perf, reduced)) {
      startSnow();
    } else {
      stopSnow();
    }
  }

  function set(on) {
    if (destroyed) return;
    write(KEY, savedFor(on, new Date()));
    adaptiveCap = null;
    sync();
  }

  function setTet(on) {
    if (destroyed) return;
    write(TET_KEY, tetSavedFor(on, new Date()));
    if (on) {
      petalTarget = Math.max(12, petalCount({ cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory }));
      slow = { frames: 0, ms: 0 };
      startedAt = 0;
    }
    sync();
  }

  function openThemeSettings(targetId) {
    const settingsBtn = document.querySelector('[data-nav="settings"], #nav-settings, #btn-settings');
    if (settingsBtn && typeof settingsBtn.click === 'function') settingsBtn.click();
    const themeTab = document.querySelector('.settings-nav-btn[data-cat="theme"], [data-settings-cat="theme"]');
    if (themeTab && typeof themeTab.click === 'function') themeTab.click();
    const card = document.getElementById(targetId || 'btn-holiday-theme');
    if (card && typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function clearToastTimers() {
    clearInterval(toastClock);
    toastClock = 0;
    clearTimeout(toastRemoveTimer);
    toastRemoveTimer = 0;
  }

  function popup(theme) {
    const box = document.getElementById('toast-container');
    if (!box || document.querySelector('.holiday-toast')) return;

    const isTet = theme === 'tet';
    const t = document.createElement('div');
    t.className = isTet ? 'eclipse-toast info holiday-toast tet-toast' : 'eclipse-toast info holiday-toast';
    t.setAttribute('role', 'status');
    const iconSvg = isTet
      ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M12 10C8.5 6.5 9.5 3 12 3s3.5 3.5 0 7M13.9 11.4c1.2-4.8 4.9-5 5.7-2.6s-1.8 4.4-5.7 2.6M13.2 13.6c4.9.4 5.3 4 3.2 5.5s-4.8-.7-3.2-5.5M10.8 13.6c1.6 4.8-1.1 7-3.2 5.5s-1.7-5.1 3.2-5.5M10.1 11.4c-3.9 1.8-6.5-.2-5.7-2.6s4.5-2.2 5.7 2.6"/></svg>'
      : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M3.3 7l17.4 10M20.7 7 3.3 17M9 3.5l3 2.5 3-2.5M9 20.5l3-2.5 3 2.5"/></svg>';
    const label = isTet ? 'Vietnamese Tết Theme is on' : 'Christmas Theme is on';
    const progress = isTet ? '<span class="holiday-toast-time"></span>' : '';
    t.innerHTML =
      `<span class="toast-icon">${iconSvg}</span>` +
      `<span class="toast-text">${label}</span>` +
      `<button type="button" class="holiday-toast-settings">Open Theme Settings</button>` +
      `<button type="button" class="holiday-toast-off">Turn off</button>` +
      progress;

    if (t.style && typeof t.style.setProperty === 'function') {
      t.style.setProperty('--holiday-popup', `${POPUP_MS}ms`);
    }

    let gone = false;
    const close = () => {
      if (gone) return;
      gone = true;
      clearInterval(toastClock);
      toastClock = 0;
      t.classList.add('leaving');
      toastRemoveTimer = setTimeout(() => {
        toastRemoveTimer = 0;
        if (typeof t.remove === 'function') t.remove();
      }, 220);
    };

    t.querySelector('.holiday-toast-settings').addEventListener('click', (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      openThemeSettings(isTet ? 'btn-tet-theme' : 'btn-holiday-theme');
      close();
    });

    t.querySelector('.holiday-toast-off').addEventListener('click', (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      if (isTet) setTet(false);
      else set(false);
      close();
    });

    t.addEventListener('click', close);
    box.appendChild(t);

    let left = POPUP_MS;
    let at = clockNow();
    toastClock = setInterval(() => {
      if (destroyed) { clearToastTimers(); return; }
      const now = clockNow();
      const wait = covered();
      t.classList.toggle('waiting', wait);
      if (!wait) left -= Math.min(500, now - at);
      at = now;
      if (left <= 0) close();
    }, 200);
  }

  function announce() {
    if (destroyed) return;
    const now = new Date();
    const theme = currentTheme();
    if (theme === 'tet') {
      if (!shouldAnnounceTet(read(TET_KEY), read(TET_SEEN), now)) return;
      if (covered()) {
        announceTimer = setTimeout(announce, 1000);
        return;
      }
      write(TET_SEEN, String(tetSeason(now)));
      popup('tet');
      return;
    }
    if (theme === 'christmas') {
      if (!shouldAnnounce(read(KEY), read(SEEN), now)) return;
      if (covered()) {
        announceTimer = setTimeout(announce, 1000);
        return;
      }
      write(SEEN, String(season(now)));
      popup('christmas');
    }
  }

  const btn = document.getElementById('btn-holiday-theme');
  const onBtnClick = () => set(!isOn(read(KEY), new Date()));
  if (btn) btn.addEventListener('click', onBtnClick);

  const tetBtn = document.getElementById('btn-tet-theme');
  const onTetBtnClick = () => setTet(!isTetOn(read(TET_KEY), new Date()));
  if (tetBtn) tetBtn.addEventListener('click', onTetBtnClick);

  const onResize = () => {
    if (destroyed || !snowCanvas) return;
    resizeCanvas();
  };
  const onStorage = (e) => {
    if (destroyed) return;
    if (!e || e.key === null || e.key === KEY || e.key === TET_KEY || e.key === 'eclipse_perf_mode') sync();
  };

  const modalWatch = typeof MutationObserver === 'function' ? new MutationObserver(sync) : null;
  const observedModals = new Set();
  const observeOverlayNode = (node) => {
    if (!modalWatch || !node || observedModals.has(node) || typeof modalWatch.observe !== 'function') return;
    observedModals.add(node);
    try { modalWatch.observe(node, { attributes: true, attributeFilter: ['class'] }); } catch (_) {}
  };
  if (modalWatch) {
    if (typeof document.querySelectorAll === 'function') {
      const modals = document.querySelectorAll('.modal-backdrop, #update-modal, #eclipse-update-modal, #splash');
      for (let i = 0; i < modals.length; i++) observeOverlayNode(modals[i]);
    }
    if (typeof document.getElementById === 'function') {
      for (const id of ['update-modal', 'eclipse-update-modal', 'splash']) {
        observeOverlayNode(document.getElementById(id));
      }
    }
  }

  function isOverlayMutation(mutations) {
    if (!Array.isArray(mutations) || mutations.length === 0) return true;
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (!m) return true;
      if (m.type === 'attributes') return true;
      const nodes = [];
      if (m.addedNodes) for (let j = 0; j < m.addedNodes.length; j++) nodes.push(m.addedNodes[j]);
      if (m.removedNodes) for (let j = 0; j < m.removedNodes.length; j++) nodes.push(m.removedNodes[j]);
      for (let j = 0; j < nodes.length; j++) {
        const n = nodes[j];
        if (!n) continue;
        if (n.id === 'holiday-bg' || n.id === 'holiday-snow-overlay') continue;
        if (n.classList && n.classList.contains('holiday-toast')) continue;
        if (n.id === 'splash' || n.id === 'eclipse-update-modal' || n.id === 'update-modal' ||
          (n.classList && n.classList.contains('modal-backdrop'))) {
          observeOverlayNode(n);
          return true;
        }
      }
    }
    return false;
  }

  const watch = new MutationObserver((mutations) => {
    if (isOverlayMutation(mutations)) sync();
  });
  watch.observe(document.body, { attributes: true, attributeFilter: ['class'], childList: true });
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', sync);
  if (root.addEventListener) {
    root.addEventListener('resize', onResize);
    root.addEventListener('storage', onStorage);
  }
  if (reducedQuery && reducedQuery.addEventListener) reducedQuery.addEventListener('change', sync);

  // Optional Electron powerMonitor signal (gracefully absent in browser/unit environments)
  if (root.electronAPI) {
    if (typeof root.electronAPI.isOnBatteryPower === 'function') {
      Promise.resolve()
        .then(() => root.electronAPI.isOnBatteryPower())
        .then((val) => {
          if (destroyed) return;
          onBattery = !!val;
          sync();
        })
        .catch(() => {});
    }
    if (typeof root.electronAPI.onBatteryState === 'function') {
      const unsub = root.electronAPI.onBatteryState((val) => {
        if (destroyed) return;
        onBattery = !!val;
        sync();
      });
      if (typeof unsub === 'function') unsubPowerState = unsub;
    }
  }

  // Fallback Battery Status API signal
  if (navigator && typeof navigator.getBattery === 'function') {
    Promise.resolve()
      .then(() => navigator.getBattery())
      .then((b) => {
        if (destroyed || !b) return;
        batteryObj = b;
        onBatteryChange = () => {
          if (destroyed) return;
          lowBattery = !b.charging && b.level <= 0.15;
          sync();
        };
        onBatteryChange();
        if (typeof b.addEventListener === 'function') {
          b.addEventListener('levelchange', onBatteryChange);
          b.addEventListener('chargingchange', onBatteryChange);
        }
      })
      .catch(() => {});
  }

  function destroy() {
    destroyed = true;
    clearTimeout(announceTimer);
    announceTimer = 0;
    clearToastTimers();
    stopSnow();
    watch.disconnect();
    if (modalWatch) modalWatch.disconnect();
    observedModals.clear();
    document.removeEventListener('visibilitychange', sync);
    if (root.removeEventListener) {
      root.removeEventListener('resize', onResize);
      root.removeEventListener('storage', onStorage);
    }
    if (reducedQuery && reducedQuery.removeEventListener) reducedQuery.removeEventListener('change', sync);
    if (btn) btn.removeEventListener('click', onBtnClick);
    if (tetBtn) tetBtn.removeEventListener('click', onTetBtnClick);
    if (unsubPowerState) {
      try { unsubPowerState(); } catch (_) {}
      unsubPowerState = null;
    }
    if (batteryObj && onBatteryChange && typeof batteryObj.removeEventListener === 'function') {
      try { batteryObj.removeEventListener('levelchange', onBatteryChange); } catch (_) {}
      try { batteryObj.removeEventListener('chargingchange', onBatteryChange); } catch (_) {}
    }
    batteryObj = null;
    onBatteryChange = null;
    sprites = null;
    spritesLight = null;
    removeLayers();
    document.body.classList.remove('holiday-on');
    document.body.classList.remove('tet-on');
    syncSeasonalIcon('none');
  }

  function readZIndex(el) {
    if (!el || typeof root.getComputedStyle !== 'function') return null;
    try {
      const cs = root.getComputedStyle(el);
      return cs && cs.zIndex != null ? String(cs.zIndex) : null;
    } catch (_) {
      return null;
    }
  }

  function readRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try {
      const r = el.getBoundingClientRect();
      if (!r) return null;
      return {
        left: Math.round(r.left || 0),
        top: Math.round(r.top || 0),
        width: Math.round(r.width || 0),
        height: Math.round(r.height || 0)
      };
    } catch (_) {
      return null;
    }
  }

  function debugState() {
    const now = new Date();
    const perf = isPerfMode();
    const theme = currentTheme();
    const snowMounted = !!(snowCanvas && snowCanvas.isConnected);
    const parent = snowCanvas && snowCanvas.parentElement ? snowCanvas.parentElement : null;
    const parentLabel = parent ? (parent.id || (parent.tagName ? String(parent.tagName).toLowerCase() : null)) : null;
    const appEl = typeof document.querySelector === 'function' ? document.querySelector('.app-layout') : null;
    return {
      active: theme === 'christmas',
      activeTheme: theme,
      christmasActive: theme === 'christmas',
      tetActive: theme === 'tet',
      savedPreference: read(KEY),
      tetSavedPreference: read(TET_KEY),
      season: season(now),
      tetSeason: tetSeason(now),
      holidayClass: document.body.classList.contains('holiday-on'),
      tetClass: document.body.classList.contains('tet-on'),
      perfMode: perf,
      reducedMotion: isReducedMotion(),
      documentHidden: !!document.hidden,
      covered: isModalCovered(),
      onBattery,
      lowBattery,
      backgroundMounted: !!(layer && layer.isConnected),
      snowCanvasMounted: snowMounted,
      canvasMounted: snowMounted,
      snowCanvasParent: parentLabel,
      canvasWidth: snowCanvas ? snowCanvas.width : 0,
      canvasHeight: snowCanvas ? snowCanvas.height : 0,
      canvasRect: readRect(snowCanvas),
      animationRunning,
      rafScheduled: rafId !== 0,
      contextAvailable,
      flakeCount: animationRunning && theme === 'christmas' ? flakes.length : 0,
      petalCount: animationRunning && theme === 'tet' ? petals.length : 0,
      renderedFlakeCount,
      renderedPetalCount,
      spriteCount: sprites ? sprites.length : 0,
      lastFrameRendered,
      lastError,
      targetFps: theme === 'tet' ? 30 : (perf ? 20 : 30),
      adaptiveCap,
      computedSnowZIndex: readZIndex(snowCanvas),
      computedBackgroundZIndex: readZIndex(layer),
      computedAppZIndex: readZIndex(appEl)
    };
  }

  sync();
  announceTimer = setTimeout(announce, 3500);
  root.EclipseHoliday = {
    set,
    setTet,
    active,
    tetActive,
    activeTheme: currentTheme,
    sync,
    destroy,
    startSnow,
    stopSnow,
    debugState,
    flakes: () => (animationRunning && currentTheme() === 'christmas' ? flakes.length : 0),
    petals: () => (animationRunning && currentTheme() === 'tet' ? petals.length : 0)
  };
})(typeof window !== 'undefined' ? window : globalThis);
