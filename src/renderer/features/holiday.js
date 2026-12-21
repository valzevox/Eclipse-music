// d:\Eclipse\eclipse-pc\src\renderer\features\holiday.js
// Christmas theme: Namida-inspired winter sky, snowmen, string lights, and falling snow behind the app.
// Auto-enables Dec 1 - Jan 6 when eclipse_holiday is absent; respects explicit 'off'/'on' across restarts.
// Never mutates eclipse_theme_mode or accent color.
(function (root) {
  'use strict';

  const KEY = 'eclipse_holiday'; // 'on' | 'off'; absent = auto-enable in season
  const SEEN = 'eclipse_holiday_seen'; // season year string
  const FRAME_MS = 33; // ~30fps cap (Normal Mode)
  const PERF_FRAME_MS = 50; // ~20fps cap (Performance Mode)
  const POPUP_MS = 10000; // ~10s auto-dismiss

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

  const MIN_FLAKES = 45;

  function flakeCount(env) {
    const small = (env && env.cores && env.cores <= 4) || (env && env.memory && env.memory <= 3);
    const base = small ? 70 : 120;
    const areaRatio = env && env.width && env.height
      ? Math.min(1.25, Math.max(0.5, (env.width * env.height) / (1280 * 720)))
      : 1;
    return Math.max(MIN_FLAKES, Math.min(150, Math.round(base * areaRatio)));
  }

  function adapt(count, averageMs) {
    if (averageMs <= FRAME_MS * 1.8) return Math.max(MIN_FLAKES, count);
    return Math.max(MIN_FLAKES, Math.floor(count / 2));
  }

  const snowing = (s) => !!s.on && !s.hidden && !s.covered && !s.reduced;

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

  const core = {
    KEY,
    SEEN,
    FRAME_MS,
    POPUP_MS,
    MIN_FLAKES,
    season,
    isOn,
    savedFor,
    shouldAnnounce,
    flakeCount,
    adapt,
    snowing,
    makeFlake,
    moveFlake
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
  let layer = null;
  let canvas = null;
  let ctx = null;
  let flakes = [];
  let count = flakeCount({ cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory });
  let rafId = 0;
  let animationRunning = false;
  let startedAt = 0;
  let last = 0;
  let lastFrameRendered = 0;
  let lastError = null;
  let slow = { frames: 0, ms: 0 };
  let announceTimer = 0;
  let destroyed = false;

  const active = () => isOn(read(KEY), new Date());
  const isPerfMode = () =>
    document.body.classList.contains('perf') ||
    read('eclipse_perf_mode') === '1';
  const isReducedMotion = () =>
    document.documentElement.classList.contains('force-reduced-motion') ||
    !!(reducedQuery && reducedQuery.matches);

  function targetCount(perf) {
    const base = flakeCount({
      cores: navigator.hardwareConcurrency,
      memory: navigator.deviceMemory,
      width: root.innerWidth || 1280,
      height: root.innerHeight || 720
    });
    if (perf) return Math.max(MIN_FLAKES, Math.min(60, Math.round(base * 0.55)));
    return Math.max(70, Math.min(120, base));
  }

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

  function build() {
    layer = document.createElement('div');
    layer.id = 'holiday-bg';
    layer.setAttribute('aria-hidden', 'true');
    layer.innerHTML = `<div class="holiday-sky"></div>${hillsSvg()}${lightsSvg()}`;
    const after = document.getElementById('cover-bg');
    if (after) after.after(layer);
    else document.body.prepend(layer);

    canvas = document.createElement('canvas');
    canvas.className = 'holiday-snow-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.position = 'absolute';
    canvas.style.inset = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';
    layer.appendChild(canvas);
    try {
      ctx = canvas.getContext('2d');
      if (!ctx) lastError = '2d context unavailable';
    } catch (err) {
      ctx = null;
      lastError = err && err.message ? err.message : String(err);
    }
  }

  function stopSnow() {
    if (rafId && root.cancelAnimationFrame) root.cancelAnimationFrame(rafId);
    rafId = 0;
    animationRunning = false;
    last = 0;
    if (canvas && ctx) {
      try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
      }
    }
  }

  function startSnow() {
    if (destroyed || !canvas || animationRunning) return;
    animationRunning = true;
    slow = { frames: 0, ms: 0 };
    startedAt = performance.now();
    last = 0;
    rafId = root.requestAnimationFrame(tick);
  }

  function tick(now) {
    if (destroyed || !canvas || !animationRunning) {
      rafId = 0;
      animationRunning = false;
      return;
    }

    const perf = isPerfMode();
    const frameInterval = perf ? PERF_FRAME_MS : FRAME_MS;
    if (last && now - last < frameInterval) {
      rafId = root.requestAnimationFrame(tick);
      return;
    }

    const w = root.innerWidth || 1280;
    const h = root.innerHeight || 720;
    const dpr = Math.max(1, Math.min(2, root.devicePixelRatio || 1));
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    if (last && now - startedAt > 8000 && now - last < 500) {
      slow.frames++;
      slow.ms += now - last;
      if (slow.frames >= 120) {
        count = adapt(count, slow.ms / slow.frames);
        slow = { frames: 0, ms: 0 };
        if (!count) { stopSnow(); return; }
      }
    }

    const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
    last = now;

    const desired = targetCount(perf);
    if (count !== desired) count = desired;
    while (flakes.length < count) flakes.push(makeFlake(w, h, Math.random, true));
    if (flakes.length > count) flakes.length = count;

    if (!ctx) {
      try {
        ctx = canvas.getContext('2d');
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
      }
    }

    if (ctx) {
      try {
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
        lastFrameRendered = Date.now();
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
      }
    }

    rafId = root.requestAnimationFrame(tick);
  }

  function sync() {
    if (destroyed) return;
    const on = active();
    if (on && !layer) build();
    if (!on && (layer || canvas)) {
      stopSnow();
      if (layer) layer.remove();
      if (canvas) canvas.remove();
      layer = null;
      canvas = null;
      ctx = null;
      flakes = [];
    }
    document.body.classList.toggle('holiday-on', on);

    const btn = document.getElementById('btn-holiday-theme');
    if (btn) {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    }

    const perf = isPerfMode();
    const reduced = isReducedMotion();

    if (layer) layer.classList.toggle('still', reduced || perf);

    count = targetCount(perf);
    const fall = count > 0 && snowing({
      on,
      hidden: document.hidden,
      covered: false,
      perf,
      reduced
    });

    if (fall) {
      startSnow();
    } else {
      stopSnow();
    }
  }

  function set(on) {
    write(KEY, savedFor(on, new Date()));
    if (on) count = Math.max(MIN_FLAKES, count || flakeCount({ cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory }));
    sync();
  }

  const covered = () =>
    document.hidden ||
    !!document.getElementById('splash') ||
    !!document.querySelector('.modal-backdrop.visible, #eclipse-update-modal, #update-modal');

  function openThemeSettings() {
    const settingsBtn = document.querySelector('[data-nav="settings"], #nav-settings, #btn-settings');
    if (settingsBtn && typeof settingsBtn.click === 'function') settingsBtn.click();
    const themeTab = document.querySelector('.settings-nav-item[data-cat="theme"], [data-settings-cat="theme"]');
    if (themeTab && typeof themeTab.click === 'function') themeTab.click();
    const card = document.getElementById('btn-holiday-theme');
    if (card && typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function popup() {
    const box = document.getElementById('toast-container');
    if (!box || document.querySelector('.holiday-toast')) return;

    const t = document.createElement('div');
    t.className = 'eclipse-toast info holiday-toast';
    t.setAttribute('role', 'status');
    t.innerHTML =
      `<span class="toast-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M3.3 7l17.4 10M20.7 7 3.3 17M9 3.5l3 2.5 3-2.5M9 20.5l3-2.5 3 2.5"/></svg></span>` +
      `<span class="toast-text">Christmas Theme is on</span>` +
      `<button type="button" class="holiday-toast-settings">Open Theme Settings</button>` +
      `<button type="button" class="holiday-toast-off">Turn off</button>`;

    let gone = false;
    let clock = 0;
    const close = () => {
      if (gone) return;
      gone = true;
      clearInterval(clock);
      t.classList.add('leaving');
      setTimeout(() => t.remove(), 220);
    };

    t.querySelector('.holiday-toast-settings').addEventListener('click', (e) => {
      e.stopPropagation();
      openThemeSettings();
      close();
    });

    t.querySelector('.holiday-toast-off').addEventListener('click', (e) => {
      e.stopPropagation();
      set(false);
      close();
    });

    t.addEventListener('click', close);
    box.appendChild(t);

    let left = POPUP_MS;
    let at = performance.now();
    clock = setInterval(() => {
      if (destroyed) { clearInterval(clock); return; }
      const now = performance.now();
      const wait = covered();
      t.classList.toggle('waiting', wait);
      if (!wait) left -= Math.min(500, now - at);
      at = now;
      if (left <= 0) close();
    }, 200);
  }

  function announce() {
    if (destroyed) return;
    if (!shouldAnnounce(read(KEY), read(SEEN), new Date())) return;
    if (covered()) {
      announceTimer = setTimeout(announce, 1000);
      return;
    }
    write(SEEN, String(season(new Date())));
    popup();
  }

  const btn = document.getElementById('btn-holiday-theme');
  const onBtnClick = () => set(!active());
  if (btn) btn.addEventListener('click', onBtnClick);

  const watch = new MutationObserver(sync);
  watch.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', sync);
  if (reducedQuery && reducedQuery.addEventListener) reducedQuery.addEventListener('change', sync);

  function destroy() {
    destroyed = true;
    clearTimeout(announceTimer);
    stopSnow();
    watch.disconnect();
    document.removeEventListener('visibilitychange', sync);
    if (reducedQuery && reducedQuery.removeEventListener) reducedQuery.removeEventListener('change', sync);
    if (btn) btn.removeEventListener('click', onBtnClick);
    if (layer) {
      layer.remove();
      layer = null;
    }
    if (canvas) {
      canvas.remove();
      canvas = null;
    }
    ctx = null;
    flakes = [];
    document.body.classList.remove('holiday-on');
  }

  function debugState() {
    return {
      active: active(),
      savedPreference: read(KEY),
      season: season(new Date()),
      holidayClass: document.body.classList.contains('holiday-on'),
      perfMode: isPerfMode(),
      reducedMotion: isReducedMotion(),
      documentHidden: !!document.hidden,
      canvasMounted: !!(canvas && canvas.isConnected),
      canvasWidth: canvas ? canvas.width : 0,
      canvasHeight: canvas ? canvas.height : 0,
      flakeCount: animationRunning ? flakes.length : 0,
      animationRunning,
      lastFrameRendered,
      lastError
    };
  }

  sync();
  announceTimer = setTimeout(announce, 3500);
  root.EclipseHoliday = {
    set,
    active,
    sync,
    destroy,
    startSnow,
    stopSnow,
    debugState,
    flakes: () => (animationRunning ? flakes.length : 0)
  };
})(typeof window !== 'undefined' ? window : globalThis);
