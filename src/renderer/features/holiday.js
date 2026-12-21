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

  function adapt(count, averageMs, frameMs) {
    const budget = (frameMs || FRAME_MS) * 1.8;
    if (averageMs <= budget) return Math.max(MIN_FLAKES, count);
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
    PERF_FRAME_MS,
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
  const clockNow = () => (root.performance && typeof root.performance.now === 'function' ? root.performance.now() : Date.now());
  let layer = null;
  let snowCanvas = null;
  let ctx = null;
  let contextAvailable = false;
  let flakes = [];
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
  let lastError = null;
  let loggedError = null;
  let slow = { frames: 0, ms: 0 };
  let announceTimer = 0;
  let destroyed = false;

  const active = () => isOn(read(KEY), new Date());
  const isPerfMode = () => {
    const saved = read('eclipse_perf_mode');
    return document.body.classList.contains('perf') || saved === '1' || saved === 'true';
  };
  const isReducedMotion = () =>
    document.documentElement.classList.contains('force-reduced-motion') ||
    !!(reducedQuery && reducedQuery.matches);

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
    if (w > 0 && h > 0 && logicalWidth > 0 && logicalHeight > 0 && (w !== logicalWidth || h !== logicalHeight) && flakes.length) {
      const sx = w / logicalWidth;
      const sy = h / logicalHeight;
      for (let i = 0; i < flakes.length; i++) {
        flakes[i].x *= sx;
        flakes[i].y *= sy;
      }
    }
    if (w > 0 && h > 0) {
      logicalWidth = w;
      logicalHeight = h;
    }
    return { w, h, dpr };
  }

  function build() {
    const existingBg = typeof document.getElementById === 'function' ? document.getElementById('holiday-bg') : null;
    layer = layer && layer.isConnected ? layer : existingBg;
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'holiday-bg';
      layer.setAttribute('aria-hidden', 'true');
      layer.innerHTML = `<div class="holiday-sky"></div>${hillsSvg()}${lightsSvg()}`;
      const after = typeof document.getElementById === 'function' ? document.getElementById('cover-bg') : null;
      if (after && typeof after.after === 'function') after.after(layer);
      else if (typeof document.body.prepend === 'function') document.body.prepend(layer);
      else document.body.appendChild(layer);
    } else {
      if (typeof layer.querySelector === 'function') {
        const legacyCanvas = layer.querySelector('.holiday-snow-canvas');
        if (legacyCanvas && typeof legacyCanvas.remove === 'function') legacyCanvas.remove();
        if (!layer.querySelector('.holiday-sky')) {
          layer.innerHTML = `<div class="holiday-sky"></div>${hillsSvg()}${lightsSvg()}`;
        }
      }
    }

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

    resizeCanvas();
    if (snowCanvas !== prevCanvas || !ctx || !contextAvailable) acquireContext();
  }

  function removeLayers() {
    const bgEl = layer || (typeof document.getElementById === 'function' ? document.getElementById('holiday-bg') : null);
    if (bgEl && typeof bgEl.remove === 'function') bgEl.remove();
    const snowEl = snowCanvas || (typeof document.getElementById === 'function' ? document.getElementById('holiday-snow-overlay') : null);
    if (snowEl && typeof snowEl.remove === 'function') snowEl.remove();
    layer = null;
    snowCanvas = null;
    ctx = null;
    contextAvailable = false;
    flakes = [];
    logicalWidth = 0;
    logicalHeight = 0;
    renderedFlakeCount = 0;
    adaptiveCap = null;
    lastPerf = null;
  }

  function stopSnow() {
    if (rafId && root.cancelAnimationFrame) root.cancelAnimationFrame(rafId);
    rafId = 0;
    animationRunning = false;
    renderedFlakeCount = 0;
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

  function startSnow() {
    if (destroyed || !snowCanvas || animationRunning) return;
    const perf = isPerfMode();
    const canRun = snowing({
      on: active(),
      hidden: !!document.hidden,
      covered: false,
      perf,
      reduced: isReducedMotion()
    });
    if (!canRun || typeof root.requestAnimationFrame !== 'function') return;
    animationRunning = true;
    slow = { frames: 0, ms: 0 };
    startedAt = 0;
    last = 0;
    lastPerf = perf;
    rafId = root.requestAnimationFrame(tick);
  }

  function tick(now) {
    if (destroyed || !snowCanvas || !animationRunning) {
      rafId = 0;
      animationRunning = false;
      return;
    }

    try {
      const ts = typeof now === 'number' ? now : clockNow();
      const perf = isPerfMode();
      if (lastPerf !== null && perf !== lastPerf) {
        adaptiveCap = null;
        slow = { frames: 0, ms: 0 };
        startedAt = ts;
      }
      lastPerf = perf;

      const frameInterval = perf ? PERF_FRAME_MS : FRAME_MS;
      if (last && ts - last < frameInterval - 6) {
        rafId = root.requestAnimationFrame(tick);
        return;
      }

      if (!startedAt) startedAt = ts;

      const { w, h, dpr } = resizeCanvas();
      if (w <= 0 || h <= 0) {
        renderedFlakeCount = 0;
        last = ts;
        rafId = root.requestAnimationFrame(tick);
        return;
      }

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

      const dt = last ? Math.min(0.1, Math.max(0, (ts - last) / 1000)) : 0;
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
        lastFrameRendered = Date.now();
      } else {
        renderedFlakeCount = 0;
      }

      rafId = root.requestAnimationFrame(tick);
    } catch (err) {
      recordError(err && err.message ? err.message : String(err));
      if (rafId && root.cancelAnimationFrame) root.cancelAnimationFrame(rafId);
      rafId = 0;
      animationRunning = false;
      renderedFlakeCount = 0;
      last = 0;
    }
  }

  function sync() {
    if (destroyed) return;
    const on = active();
    const perf = isPerfMode();
    const reduced = isReducedMotion();

    if (on) {
      if (!layer || !layer.isConnected || !snowCanvas || !snowCanvas.isConnected) {
        adaptiveCap = null;
        build();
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

    document.body.classList.toggle('holiday-on', on);

    const btn = typeof document.getElementById === 'function' ? document.getElementById('btn-holiday-theme') : null;
    if (btn) {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    }

    if (layer) layer.classList.toggle('still', reduced || perf);

    const fall = snowing({
      on,
      hidden: !!document.hidden,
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
    if (destroyed) return;
    write(KEY, savedFor(on, new Date()));
    adaptiveCap = null;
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
    let at = clockNow();
    clock = setInterval(() => {
      if (destroyed) { clearInterval(clock); return; }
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

  const onResize = () => {
    if (destroyed || !snowCanvas) return;
    resizeCanvas();
  };
  const onStorage = (e) => {
    if (destroyed) return;
    if (!e || e.key === null || e.key === KEY || e.key === 'eclipse_perf_mode') sync();
  };

  const watch = new MutationObserver(sync);
  watch.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', sync);
  if (root.addEventListener) {
    root.addEventListener('resize', onResize);
    root.addEventListener('storage', onStorage);
  }
  if (reducedQuery && reducedQuery.addEventListener) reducedQuery.addEventListener('change', sync);

  function destroy() {
    destroyed = true;
    clearTimeout(announceTimer);
    stopSnow();
    watch.disconnect();
    document.removeEventListener('visibilitychange', sync);
    if (root.removeEventListener) {
      root.removeEventListener('resize', onResize);
      root.removeEventListener('storage', onStorage);
    }
    if (reducedQuery && reducedQuery.removeEventListener) reducedQuery.removeEventListener('change', sync);
    if (btn) btn.removeEventListener('click', onBtnClick);
    removeLayers();
    document.body.classList.remove('holiday-on');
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
    const perf = isPerfMode();
    const snowMounted = !!(snowCanvas && snowCanvas.isConnected);
    const parent = snowCanvas && snowCanvas.parentElement ? snowCanvas.parentElement : null;
    const parentLabel = parent ? (parent.id || (parent.tagName ? String(parent.tagName).toLowerCase() : null)) : null;
    const appEl = typeof document.querySelector === 'function' ? document.querySelector('.app-layout') : null;
    return {
      active: active(),
      savedPreference: read(KEY),
      season: season(new Date()),
      holidayClass: document.body.classList.contains('holiday-on'),
      perfMode: perf,
      reducedMotion: isReducedMotion(),
      documentHidden: !!document.hidden,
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
      flakeCount: animationRunning ? flakes.length : 0,
      renderedFlakeCount,
      lastFrameRendered,
      lastError,
      targetFps: perf ? 20 : 30,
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
    active,
    sync,
    destroy,
    startSnow,
    stopSnow,
    debugState,
    flakes: () => (animationRunning ? flakes.length : 0)
  };
})(typeof window !== 'undefined' ? window : globalThis);
