// src/renderer/modules/eq-editor.js
// Audio settings, HQ routing, loudness normalization, presets, and 10-band EQ editor.

let levelAvgDb = -120;
function normalizeEnabled() { return localStorage.getItem('eclipse_audio_normalize') === '1'; }
function resetLevelWatcher() { levelAvgDb = -120; if (audioEngine && audioEngine.setNormalizeGainDb) audioEngine.setNormalizeGainDb(0); }
const levelWatcherTimer = setInterval(() => {
  const audio = typeof el !== 'undefined' ? el.nativeAudio : null;
  if (typeof audioEngine === 'undefined' || !audioEngine || !audioEngine.getLevelDb || !audio || audio.paused || typeof state === 'undefined' || !state.isPlaying) return;
  const db = audioEngine.getLevelDb();
  if (normalizeEnabled()) {
    if (db > -50) {
      levelAvgDb = levelAvgDb <= -120 ? db : levelAvgDb + (db - levelAvgDb) * 0.05;
      const gainDb = Math.max(-9, Math.min(9, -17 - levelAvgDb));
      audioEngine.setNormalizeGainDb(gainDb);
    }
  } else if (levelAvgDb > -120) {
    resetLevelWatcher();
  }
}, 100);
if (levelWatcherTimer && typeof levelWatcherTimer.unref === 'function') {
  levelWatcherTimer.unref();
}

function initAudioContext() {
  audioEngine.init(el.nativeAudio);

  if (audioEngine.ctx && audioEngine.ctx.state === 'suspended') {
    audioEngine.ctx.resume().catch(() => {});
  }

  audioEngine.setHqEnabled(state.hqEnabled);
  audioEngine.setHqSettings(state.hqSettings);
  audioEngine.setAudioSettings(state.audioSettings);
  audioEngine.setVolume(state.volume, state.isMuted);

  startVisualizers();
}

function updateHqRouting() {
  audioEngine.setHqEnabled(state.hqEnabled);
  if (el.btnToggleHqAudio) el.btnToggleHqAudio.classList.toggle('active', !!state.hqEnabled);
  if (el.hqPanelWrapper) el.hqPanelWrapper.classList.toggle('expanded', !!state.hqEnabled);
  if (el.hqEnhancerCard) el.hqEnhancerCard.classList.toggle('is-expanded', !!state.hqEnabled);
}

let soundSettingsSaveTimer = null;
function persistSoundSettings() {
  if (!soundPersistenceEnabled) return;
  if (soundSettingsSaveTimer) clearTimeout(soundSettingsSaveTimer);
  soundSettingsSaveTimer = setTimeout(() => {
    soundSettingsSaveTimer = null;
    try {
      localStorage.setItem('eclipse_hq_enabled', state.hqEnabled ? '1' : '0');
      localStorage.setItem('eclipse_hq_settings', JSON.stringify(state.hqSettings));
      localStorage.setItem('eclipse_audio_settings', JSON.stringify(state.audioSettings));
      localStorage.setItem('eclipse_active_preset', state.activePresetId || '');
    } catch (e) {
      console.warn('Failed to save sound settings', e);
    }
  }, 300);
}

function applyHqSettings() {
  updateHqRouting();
  audioEngine.setHqSettings(state.hqSettings);
  persistSoundSettings();
}

function applyAudioSettings() {
  audioEngine.setAudioSettings(state.audioSettings);
  audioEngine.setVolume(state.volume, state.isMuted);
  audioEngine.applySettings(el.nativeAudio);
  persistSoundSettings();

  if (el.settingsModifiedDot) {
    if (audioEngine.isModified()) {
      el.settingsModifiedDot.classList.remove('hidden');
    } else {
      el.settingsModifiedDot.classList.add('hidden');
    }
  }
}

function getAllPresets() {
  return [...defaultPresets, ...state.customPresets];
}

function renderPresets() {
  if (!el.presetsContainer) return;
  el.presetsContainer.innerHTML = '';
  const all = getAllPresets();
  all.forEach(p => {
    const chip = document.createElement('div');
    chip.className = 'preset-chip';
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');
    chip.setAttribute('aria-pressed', state.activePresetId === p.id ? 'true' : 'false');
    chip.setAttribute('aria-label', `Audio preset ${p.name}`);
    if (state.activePresetId === p.id) chip.classList.add('active');

    const isCustom = p.id.startsWith('custom_');
    chip.dataset.isCustom = isCustom ? 'true' : 'false';
    chip.dataset.presetId = p.id;

    chip.innerHTML = `
      <span class="preset-name-label">${escapeHtml(p.name)}</span>
      ${isCustom ? `
        <div class="preset-actions">
          <button type="button" class="preset-btn-action btn-rename-p" title="Rename" aria-label="Rename preset">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>
          </button>
          <button type="button" class="preset-btn-action btn-delete-p" title="Delete" aria-label="Delete preset">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>` : ''}
    `;

    if (isCustom) {
      const btnRename = chip.querySelector('.btn-rename-p');
      const btnDelete = chip.querySelector('.btn-delete-p');
      if (btnRename) {
        btnRename.addEventListener('click', (e) => {
          e.stopPropagation();
          openRenamePresetModal(p);
        });
      }
      if (btnDelete) {
        btnDelete.addEventListener('click', (e) => {
          e.stopPropagation();
          openDeletePresetConfirm(p);
        });
      }
    }

    chip.addEventListener('click', (e) => {
      if (e.target.closest('.btn-delete-p') || e.target.closest('.btn-rename-p')) return;
      applyPreset(p);
    });

    chip.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        applyPreset(p);
      }
    });

    el.presetsContainer.appendChild(chip);
  });
  updatePresetsFade();
}

function updateFade(targetEl) {
  if (!targetEl) return;
  targetEl.classList.toggle('fade-top', targetEl.scrollTop > 4);
  targetEl.classList.toggle('fade-bottom', targetEl.scrollTop + targetEl.clientHeight < targetEl.scrollHeight - 4);
}
if (typeof window !== 'undefined') window.updateFade = updateFade;

function updatePresetsFade() {
  updateFade(document.getElementById('presets-container'));
}

let activeTweenRaf = null;
function tweenSettings(from, to, ms, apply) {
  if (activeTweenRaf) cancelAnimationFrame(activeTweenRaf);
  const t0 = performance.now();
  (function step(t) {
    const k = Math.min(1, (t - t0) / ms), e = k * k * (3 - 2 * k);
    const cur = {};
    for (const key in to) {
      if (typeof to[key] === 'number') cur[key] = from[key] + (to[key] - from[key]) * e;
      else if (Array.isArray(to[key])) {
        cur[key] = to[key].map((v, idx) => (from[key]?.[idx] ?? 0) + (v - (from[key]?.[idx] ?? 0)) * e);
      } else if (typeof to[key] === 'object' && to[key] !== null) {
        cur[key] = { ...from[key] };
        for (const subKey in to[key]) cur[key][subKey] = (from[key]?.[subKey] ?? 0) + (to[key][subKey] - (from[key]?.[subKey] ?? 0)) * e;
      } else cur[key] = to[key];
    }
    apply(cur);
    if (k < 1) activeTweenRaf = requestAnimationFrame(step);
    else activeTweenRaf = null;
  })(t0);
}

function applyPreset(preset) {
  const normalized = normalizePreset(preset);
  if (!normalized) return;
  state.activePresetId = normalized.id;
  initAudioContext();
  renderPresets();
  if (activeTweenRaf) { cancelAnimationFrame(activeTweenRaf); activeTweenRaf = null; }
  if (localStorage.getItem('eclipse_smooth_presets') === 'false') {
    state.audioSettings = { ...normalized.settings };
    syncSettingsSlidersToState();
    applyAudioSettings();
    return;
  }
  const fromAudio = JSON.parse(JSON.stringify(state.audioSettings));
  const toAudio = JSON.parse(JSON.stringify(normalized.settings));
  tweenSettings(fromAudio, toAudio, 400, (cur) => {
    state.audioSettings = { ...state.audioSettings, ...cur };
    syncSettingsSlidersToState();
    applyAudioSettings();
  });
}

function saveCustomPreset(name) {
  if (!name || !name.trim()) return;
  const newPreset = {
    id: 'custom_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    name: name.trim(),
    settings: {
      ...state.audioSettings,
      eq: { ...(state.audioSettings.eq || {}) },
      eqBands: [...(state.audioSettings.eqBands || [0, 0, 0, 0, 0, 0, 0, 0, 0, 0])]
    }
  };
  state.customPresets.push(newPreset);
  state.activePresetId = newPreset.id;
  localStorage.setItem('devsize_custom_presets', JSON.stringify(state.customPresets));
  renderPresets();
  persistSoundSettings();
}

function openRenamePresetModal(preset) {
  state.presetToRenameId = preset.id;
  if (el.renamePresetName) el.renamePresetName.value = preset.name;
  if (el.renamePresetModal) openModal(el.renamePresetModal);
  if (el.renamePresetName) el.renamePresetName.focus();
}

function renameCustomPreset(id, newName) {
  if (!newName || !newName.trim()) return;
  const p = state.customPresets.find(x => x.id === id);
  if (p) {
    p.name = newName.trim();
    localStorage.setItem('devsize_custom_presets', JSON.stringify(state.customPresets));
    renderPresets();
  }
}

function deleteCustomPreset(id) {
  state.customPresets = state.customPresets.filter(p => p.id !== id);
  if (state.activePresetId === id) state.activePresetId = 'p_default';
  localStorage.setItem('devsize_custom_presets', JSON.stringify(state.customPresets));
  renderPresets();
  persistSoundSettings();
}

function openDeletePresetConfirm(preset) {
  state.presetToDeleteId = preset.id;
  const msg = document.getElementById('delete-preset-msg');
  if (msg) msg.textContent = `Delete preset "${preset.name}"?`;
  const modal = document.getElementById('delete-preset-modal');
  if (modal) openModal(modal);
}

function init10BandEqUI() {
  if (!el.eqBands) return;

  el.eqBands.innerHTML = '';
  const currentBands = state.audioSettings.eqBands || [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  EQ_BAND_LABELS.forEach((freqLabel, i) => {
    const col = document.createElement('div');
    col.className = 'eq-band';

    const valSpan = document.createElement('span');
    valSpan.className = 'eq-band-val';
    const initialVal = currentBands[i] !== undefined ? currentBands[i] : 0;
    valSpan.textContent = `${initialVal > 0 ? '+' : ''}${initialVal} dB`;

    const sliderBox = document.createElement('div');
    sliderBox.className = 'eq-slider-box';

    const input = document.createElement('input');
    input.type = 'range';
    input.className = 'eq-band-range';
    input.min = '-12';
    input.max = '12';
    input.step = '1';
    input.value = String(initialVal);
    input.setAttribute('aria-label', `${freqLabel} equalizer band`);
    input.setAttribute('aria-valuemin', '-12');
    input.setAttribute('aria-valuemax', '12');
    input.setAttribute('aria-valuenow', String(initialVal));
    input.setAttribute('aria-valuetext', `${initialVal > 0 ? '+' : ''}${initialVal} dB`);
    sliderBox.appendChild(input);

    const freqSpan = document.createElement('span');
    freqSpan.className = 'eq-band-freq';
    freqSpan.textContent = freqLabel;

    const setBandValue = (val) => {
      const clamped = Math.max(-12, Math.min(12, Math.round(val)));
      initAudioContext();
      if (!Array.isArray(state.audioSettings.eqBands)) {
        state.audioSettings.eqBands = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      }
      state.audioSettings.eqBands[i] = clamped;
      input.value = String(clamped);
      input.setAttribute('aria-valuenow', String(clamped));
      input.setAttribute('aria-valuetext', `${clamped > 0 ? '+' : ''}${clamped} dB`);
      valSpan.textContent = `${clamped > 0 ? '+' : ''}${clamped} dB`;
      updateHueSegments(col, clamped, -12, 12);
      state.activePresetId = null;
      applyAudioSettings();
      renderPresets();
    };

    updateHueSegments(col, initialVal, -12, 12);

    input.addEventListener('input', (e) => {
      setBandValue(parseInt(e.target.value, 10));
    });

    input.addEventListener('dblclick', () => {
      setBandValue(0);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === '0' || e.key === 'Home' || e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        setBandValue(0);
      }
    });

    col.appendChild(valSpan);
    col.appendChild(sliderBox);
    col.appendChild(freqSpan);
    el.eqBands.appendChild(col);
  });

  if (el.btnResetEqBands) {
    el.btnResetEqBands.setAttribute('aria-label', 'Reset 10-band equalizer');
    el.btnResetEqBands.addEventListener('click', () => {
      initAudioContext();
      state.audioSettings.eqBands = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      const inputs = el.eqBands.querySelectorAll('.eq-band-range');
      const valLabels = el.eqBands.querySelectorAll('.eq-band-val');
      const cols = el.eqBands.querySelectorAll('.eq-band');
      inputs.forEach((input, i) => {
        input.value = '0';
        input.setAttribute('aria-valuenow', '0');
        input.setAttribute('aria-valuetext', '0 dB');
        if (valLabels[i]) valLabels[i].textContent = '0 dB';
        if (cols[i]) updateHueSegments(cols[i], 0, -12, 12);
      });
      state.activePresetId = null;
      applyAudioSettings();
      renderPresets();
    });
  }
}

// --- Section 8.3: Audio Editor UI Controls (Speed/Pitch Link, Ruler Ticks, Hue Segments, Connected Toggle, Offline Render, Reset & Reopen) ---

const DEFAULT_EDITOR_AUDIO_SETTINGS = {
  speed: 1.0,
  speedPitch: 1.0,
  pitch: 0,
  reverb: 0,
  distortion: 0,
  volume: 1.0,
  echo: 0,
  eq: { low: 0, mid: 0, high: 0 },
  eqBands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
};

let isSpeedLinkedToPitch = false;
let offlineRenderState = { status: 'idle', progress: 0, error: null };

function clampNumber(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function getHueSegmentColor(value, min = -12, max = 12) {
  const span = max - min || 1;
  const ratio = clampNumber((value - min) / span, 0, 1);
  // Dark Neon Glassmorphism palette: deep violet (265deg) -> electric cyan (190deg) -> neon magenta (315deg)
  const hue = Math.round(265 - (ratio - 0.5) * 110);
  const intensity = Math.round(Math.abs(ratio - 0.5) * 200);
  return { hue, intensity, css: `hsl(${hue}, 88%, ${58 + Math.round(intensity * 0.12)}%)` };
}

function updateHueSegments(targetEl, value, min = -12, max = 12) {
  if (!targetEl || !targetEl.style) return null;
  const seg = getHueSegmentColor(value, min, max);
  if (typeof targetEl.style.setProperty === 'function') {
    targetEl.style.setProperty('--eq-hue', String(seg.hue));
    targetEl.style.setProperty('--eq-intensity', `${seg.intensity}%`);
    targetEl.style.setProperty('--eq-accent', seg.css);
  }
  if (targetEl.dataset) {
    targetEl.dataset.hueSegment = String(seg.hue);
  }
  return seg;
}

function buildRulerTicks(container, options = {}) {
  if (!container) return [];
  const count = Math.max(3, options.count || 11);
  const majorEvery = Math.max(1, options.majorEvery || 5);
  const min = options.min ?? 0;
  const max = options.max ?? 100;
  container.innerHTML = '';
  container.setAttribute('aria-hidden', 'true');
  const ticks = [];
  for (let i = 0; i < count; i++) {
    const tick = document.createElement('span');
    const isMajor = i % majorEvery === 0 || i === count - 1;
    tick.className = isMajor ? 'eq-ruler-tick is-major' : 'eq-ruler-tick';
    const ratio = count > 1 ? i / (count - 1) : 0;
    const val = min + (max - min) * ratio;
    if (tick.dataset) tick.dataset.tickValue = String(Number(val.toFixed(2)));
    container.appendChild(tick);
    ticks.push(tick);
  }
  return ticks;
}

function getSpeedPitchLinked() {
  return isSpeedLinkedToPitch;
}

function toggleSpeedPitchLink(forceState) {
  isSpeedLinkedToPitch = typeof forceState === 'boolean' ? forceState : !isSpeedLinkedToPitch;
  if (typeof state !== 'undefined' && state.audioSettings) {
    state.audioSettings.isSpeedLinkedToPitch = isSpeedLinkedToPitch;
  }
  const btn = (typeof el !== 'undefined' && el.btnLinkSpeedPitch) ||
    (typeof document !== 'undefined' ? document.getElementById('btn-link-speed-pitch') : null);
  if (btn) {
    btn.classList.toggle('active', isSpeedLinkedToPitch);
    btn.setAttribute('aria-pressed', isSpeedLinkedToPitch ? 'true' : 'false');
    btn.setAttribute('aria-label', isSpeedLinkedToPitch ? 'Unlink speed and pitch' : 'Link speed and pitch');
  }
  return isSpeedLinkedToPitch;
}

function setEditorSpeed(rawSpeed) {
  const speed = Number(clampNumber(rawSpeed, 0.5, 2.0).toFixed(2));
  if (typeof state !== 'undefined' && state.audioSettings) {
    if (isSpeedLinkedToPitch) {
      state.audioSettings.speedPitch = speed;
      state.audioSettings.speed = 1.0;
      const semitones = Math.round(12 * Math.log2(speed));
      state.audioSettings.pitch = clampNumber(semitones, -12, 12);
    } else {
      state.audioSettings.speed = speed;
      state.audioSettings.speedPitch = 1.0;
    }
    state.activePresetId = null;
  }
  if (typeof el !== 'undefined') {
    if (el.sliderSpeed) {
      el.sliderSpeed.value = String(isSpeedLinkedToPitch ? 1.0 : speed);
      el.sliderSpeed.setAttribute('aria-valuenow', String(isSpeedLinkedToPitch ? 1.0 : speed));
    }
    if (el.valSpeed) el.valSpeed.textContent = `${(isSpeedLinkedToPitch ? 1.0 : speed).toFixed(2)}x`;
    if (el.sliderSpeedPitch) {
      el.sliderSpeedPitch.value = String(isSpeedLinkedToPitch ? speed : 1.0);
      el.sliderSpeedPitch.setAttribute('aria-valuenow', String(isSpeedLinkedToPitch ? speed : 1.0));
    }
    if (el.valSpeedPitch) el.valSpeedPitch.textContent = `${(isSpeedLinkedToPitch ? speed : 1.0).toFixed(2)}x`;
    if (isSpeedLinkedToPitch && typeof state !== 'undefined' && state.audioSettings) {
      const p = state.audioSettings.pitch;
      if (el.sliderPitch) {
        el.sliderPitch.value = String(p);
        el.sliderPitch.setAttribute('aria-valuenow', String(p));
      }
      if (el.valPitch) el.valPitch.textContent = `${p > 0 ? '+' : ''}${p} st`;
    }
  }
  if (typeof applyAudioSettings === 'function' && typeof audioEngine !== 'undefined') applyAudioSettings();
  if (typeof renderPresets === 'function' && typeof defaultPresets !== 'undefined') renderPresets();
  return speed;
}

function setEditorPitch(rawPitch) {
  const pitch = Math.round(clampNumber(rawPitch, -12, 12));
  if (typeof state !== 'undefined' && state.audioSettings) {
    state.audioSettings.pitch = pitch;
    if (isSpeedLinkedToPitch) {
      const linkedRate = Number(clampNumber(Math.pow(2, pitch / 12), 0.5, 2.0).toFixed(2));
      state.audioSettings.speedPitch = linkedRate;
      state.audioSettings.speed = 1.0;
    }
    state.activePresetId = null;
  }
  if (typeof el !== 'undefined') {
    if (el.sliderPitch) {
      el.sliderPitch.value = String(pitch);
      el.sliderPitch.setAttribute('aria-valuenow', String(pitch));
      el.sliderPitch.setAttribute('aria-valuetext', `${pitch > 0 ? '+' : ''}${pitch} semitones`);
    }
    if (el.valPitch) el.valPitch.textContent = `${pitch > 0 ? '+' : ''}${pitch} st`;
    if (isSpeedLinkedToPitch && typeof state !== 'undefined' && state.audioSettings) {
      const rate = state.audioSettings.speedPitch;
      if (el.sliderSpeedPitch) el.sliderSpeedPitch.value = String(rate);
      if (el.valSpeedPitch) el.valSpeedPitch.textContent = `${rate.toFixed(2)}x`;
    }
  }
  if (typeof applyAudioSettings === 'function' && typeof audioEngine !== 'undefined') applyAudioSettings();
  if (typeof renderPresets === 'function' && typeof defaultPresets !== 'undefined') renderPresets();
  return pitch;
}

function setOfflineRenderState(status, progress = 0, error = null) {
  const allowed = ['idle', 'rendering', 'done', 'error'];
  const nextStatus = allowed.includes(status) ? status : 'idle';
  offlineRenderState = {
    status: nextStatus,
    progress: clampNumber(progress, 0, 100),
    error: error ? String(error) : null
  };
  if (typeof document !== 'undefined') {
    const btn = document.getElementById('btn-offline-render');
    const statusEl = document.getElementById('offline-render-status');
    if (btn) {
      btn.disabled = nextStatus === 'rendering';
      btn.setAttribute('aria-busy', nextStatus === 'rendering' ? 'true' : 'false');
      btn.classList.toggle('is-rendering', nextStatus === 'rendering');
    }
    if (statusEl) {
      statusEl.dataset.renderStatus = nextStatus;
      statusEl.textContent = nextStatus === 'rendering'
        ? `Rendering ${Math.round(offlineRenderState.progress)}%`
        : nextStatus === 'done'
          ? 'Render complete'
          : nextStatus === 'error'
            ? (offlineRenderState.error || 'Render failed')
            : 'Ready';
    }
  }
  return { ...offlineRenderState };
}

function getOfflineRenderState() {
  return { ...offlineRenderState };
}

function resetAudioPreset() {
  isSpeedLinkedToPitch = false;
  if (typeof state !== 'undefined') {
    state.activePresetId = 'p_default';
    state.audioSettings = {
      ...DEFAULT_EDITOR_AUDIO_SETTINGS,
      eq: { ...DEFAULT_EDITOR_AUDIO_SETTINGS.eq },
      eqBands: [...DEFAULT_EDITOR_AUDIO_SETTINGS.eqBands],
      isSpeedLinkedToPitch: false
    };
  }
  toggleSpeedPitchLink(false);
  if (typeof syncSettingsSlidersToState === 'function') syncSettingsSlidersToState();
  if (typeof el !== 'undefined' && el.eqBands) {
    const inputs = el.eqBands.querySelectorAll('.eq-band-range');
    const valLabels = el.eqBands.querySelectorAll('.eq-band-val');
    const cols = el.eqBands.querySelectorAll('.eq-band');
    inputs.forEach((input, idx) => {
      input.value = '0';
      input.setAttribute('aria-valuenow', '0');
      input.setAttribute('aria-valuetext', '0 dB');
      if (valLabels[idx]) valLabels[idx].textContent = '0 dB';
      if (cols[idx]) updateHueSegments(cols[idx], 0, -12, 12);
    });
  }
  if (typeof applyAudioSettings === 'function' && typeof audioEngine !== 'undefined') applyAudioSettings();
  if (typeof renderPresets === 'function' && typeof defaultPresets !== 'undefined') renderPresets();
  return typeof state !== 'undefined' ? state.audioSettings : null;
}

function toggleConnectedAudioEditor(open) {
  if (typeof document === 'undefined') return false;
  const modal = (typeof el !== 'undefined' && el.audioSettingsModal) || document.getElementById('audio-settings-modal');
  const card = document.querySelector('.audio-menu-card') || (modal ? modal.querySelector('.audio-menu-card') : null);
  const playbar = document.getElementById('playbar');
  const btnOpen = (typeof el !== 'undefined' && el.btnOpenSettings) || document.getElementById('btn-open-settings');

  const currentlyOpen = Boolean(
    (card && card.classList.contains('connected-editor')) ||
    (modal && !modal.classList.contains('hidden'))
  );
  const shouldOpen = typeof open === 'boolean' ? open : !currentlyOpen;

  if (shouldOpen) {
    if (card && playbar && playbar.parentNode) {
      card.classList.remove('connected-closing');
      card.classList.add('connected-editor');
      card.setAttribute('aria-hidden', 'false');
      playbar.parentNode.insertBefore(card, playbar);
    } else if (modal) {
      modal.classList.remove('hidden');
      modal.setAttribute('aria-hidden', 'false');
    }
    if (btnOpen) btnOpen.setAttribute('aria-expanded', 'true');
    if (typeof ensureCompMeterLoop === 'function') ensureCompMeterLoop();
  } else {
    if (card && card.classList.contains('connected-editor')) {
      card.classList.remove('connected-editor', 'connected-closing');
      card.setAttribute('aria-hidden', 'true');
      if (modal && card.parentElement !== modal) modal.appendChild(card);
    }
    if (modal) {
      modal.classList.add('hidden');
      modal.setAttribute('aria-hidden', 'true');
    }
    if (btnOpen) btnOpen.setAttribute('aria-expanded', 'false');
    if (typeof stopCompMeterLoop === 'function') stopCompMeterLoop();
  }
  return shouldOpen;
}

function reopenAudioEditor() {
  toggleConnectedAudioEditor(false);
  const opened = toggleConnectedAudioEditor(true);
  if (typeof syncSettingsSlidersToState === 'function') syncSettingsSlidersToState();
  if (typeof syncAudioFxUiState === 'function') syncAudioFxUiState();
  if (typeof renderPresets === 'function' && typeof defaultPresets !== 'undefined') renderPresets();
  return opened;
}

function importApoPresetText(text) {
  const peqCore = typeof EclipsePeqCore !== 'undefined' ? EclipsePeqCore : null;
  if (!peqCore) return { preamp: 0, bands: [], errors: [{ line: 1, text: '', message: 'PEQ core not loaded' }], warnings: [] };
  return peqCore.parseApoText(text);
}

function exportApoPresetText(config) {
  const peqCore = typeof EclipsePeqCore !== 'undefined' ? EclipsePeqCore : null;
  if (!peqCore) return '';
  return peqCore.exportApoText(config);
}

function loadPerTrackConfigStore() {
  const ptc = typeof EclipsePerTrackAudioConfig !== 'undefined' ? EclipsePerTrackAudioConfig : null;
  if (!ptc) return null;
  try {
    const raw = localStorage.getItem('eclipse_per_track_audio_config');
    return ptc.migrateStore(raw ? JSON.parse(raw) : null);
  } catch (_) {
    return ptc.createEmptyStore();
  }
}

function savePerTrackConfigStore(store) {
  try {
    localStorage.setItem('eclipse_per_track_audio_config', JSON.stringify(store));
  } catch (e) {
    console.warn('Failed to save per-track audio config', e);
  }
}

function getAudioFxGlobal(name) {
  if (typeof window !== 'undefined' && window[name]) return window[name];
  if (typeof globalThis !== 'undefined' && globalThis[name]) return globalThis[name];
  return null;
}

function setSwitchState(btn, enabled) {
  if (!btn) return;
  btn.classList.toggle('active', !!enabled);
  btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  if (btn.getAttribute('role') === 'switch') {
    btn.setAttribute('aria-checked', enabled ? 'true' : 'false');
  }
}

function deriveCrossfeedPreset(level) {
  const n = Number(level);
  if (!Number.isFinite(n)) return null;
  if (Math.abs(n - 0.25) <= 0.03) return 'light';
  if (Math.abs(n - 0.45) <= 0.03) return 'medium';
  if (Math.abs(n - 0.65) <= 0.03) return 'strong';
  return null;
}

function formatCrossfeedPresetLabel(preset) {
  if (preset === 'light') return 'Light';
  if (preset === 'medium') return 'Medium';
  if (preset === 'strong') return 'Strong';
  return 'Custom';
}

function ensureFxAudioReady() {
  try {
    if (typeof audioEngine !== 'undefined' && audioEngine) {
      if (typeof el !== 'undefined' && el && el.nativeAudio && !audioEngine.ctx && typeof initAudioContext === 'function') {
        initAudioContext();
      } else if (audioEngine.ctx && audioEngine.ctx.state === 'suspended' && typeof audioEngine.ctx.resume === 'function') {
        audioEngine.ctx.resume().catch(() => {});
      }
    }
  } catch (_) {}
}

function clampFx(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function unitToPct(v, fallback = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return n > 1 ? clampFx(n, 0, 100, fallback) : clampFx(n * 100, 0, 100, fallback);
}

function compSecondsToMs(val, fallbackMs) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallbackMs;
  // AudioEngine uses seconds (<= 2); tolerate ms if a controller stores ms (> 2)
  return clampFx(n <= 2 ? n * 1000 : n, 1, 2000, fallbackMs);
}

function formatFreqLabel(freq) {
  const f = clampFx(freq, 20, 20000, 1000);
  if (f >= 1000) {
    const khz = f / 1000;
    return khz >= 10 ? `${khz.toFixed(0)}k` : `${khz.toFixed(khz % 1 === 0 ? 0 : 1)}k`;
  }
  return `${Math.round(f)}`;
}

function formatFreqFull(freq) {
  const f = clampFx(freq, 20, 20000, 1000);
  return f >= 1000 ? `${(f / 1000).toFixed(2).replace(/\.?0+$/, '')} kHz` : `${Math.round(f)} Hz`;
}

function setFxSliderValue(id, value, valLabelId, formattedText) {
  const slider = typeof document !== 'undefined' ? document.getElementById(id) : null;
  if (slider) slider.value = String(value);
  if (valLabelId) {
    const lbl = typeof document !== 'undefined' ? document.getElementById(valLabelId) : null;
    if (lbl) lbl.textContent = formattedText;
  }
}

const FX_META = {
  crossfeed: {
    global: 'EclipseCrossfeed',
    toggleId: 'toggle-crossfeed',
    valId: 'fx-val-crossfeed',
    sumId: 'fx-sum-crossfeed',
    title: 'Crossfeed',
    badge: null,
    desc: 'Subtle binaural blend between channels for natural headphone staging.',
    getFill: (s) => clampFx(s.level ?? 0.45, 0, 1, 0.45),
    getReadout: (s) => `${Math.round(clampFx(s.level ?? 0.45, 0, 1, 0.45) * 100)}%`,
    getSummary: (s) => {
      const lvl = clampFx(s.level ?? 0.45, 0, 1, 0.45);
      const preset = deriveCrossfeedPreset(lvl);
      const cutoff = Math.round(clampFx(s.cutoffHz ?? 700, 300, 2000, 700));
      return `${formatCrossfeedPresetLabel(preset)} · ${cutoff} Hz`;
    },
    applyDrag: (ctrl, ratio) => {
      const lvl = Math.round(clampFx(ratio, 0, 1, 0) * 100) / 100;
      if (ctrl && typeof ctrl.setLevel === 'function') ctrl.setLevel(lvl);
    }
  },
  'tube-warmth': {
    global: 'EclipseTubeWarmth',
    toggleId: 'toggle-tube-warmth',
    valId: 'fx-val-tube-warmth',
    sumId: 'fx-sum-tube-warmth',
    title: 'Tube Warmth',
    badge: null,
    desc: 'Soft even/odd harmonic saturation with gentle high-frequency roll-off.',
    getFill: (s) => clampFx(s.drive ?? 0.35, 0, 1, 0.35),
    getReadout: (s) => `${Math.round(clampFx(s.drive ?? 0.35, 0, 1, 0.35) * 100)}%`,
    getSummary: (s) => `Drive ${Math.round(unitToPct(s.drive, 35))}% · Mix ${Math.round(unitToPct(s.mix, 35))}%`,
    applyDrag: (ctrl, ratio) => {
      const drive = Math.round(clampFx(ratio, 0, 1, 0) * 100) / 100;
      if (ctrl && typeof ctrl.setDrive === 'function') ctrl.setDrive(drive);
      else if (ctrl && typeof ctrl.setParams === 'function') ctrl.setParams({ drive });
    }
  },
  'bass-enhancer': {
    global: 'EclipseBassEnhancer',
    toggleId: 'toggle-bass-enhancer',
    valId: 'fx-val-bass-enhancer',
    sumId: 'fx-sum-bass-enhancer',
    title: 'Bass Enhancer',
    badge: null,
    desc: 'Parallel low-shelf boost with headroom limiting for fuller low end.',
    getFill: (s) => clampFx(s.amount ?? 0.35, 0, 1, 0.35),
    getReadout: (s) => `${Math.round(clampFx(s.amount ?? 0.35, 0, 1, 0.35) * 100)}%`,
    getSummary: (s) => `${Math.round(unitToPct(s.amount, 35))}% · ${Math.round(clampFx(s.freq ?? 90, 40, 200, 90))} Hz`,
    applyDrag: (ctrl, ratio) => {
      const amount = Math.round(clampFx(ratio, 0, 1, 0) * 100) / 100;
      if (ctrl && typeof ctrl.setAmount === 'function') ctrl.setAmount(amount);
      else if (ctrl && typeof ctrl.setParams === 'function') ctrl.setParams({ amount });
    }
  },
  compressor: {
    global: 'EclipseCompressor',
    toggleId: 'toggle-compressor',
    valId: 'fx-val-compressor',
    sumId: 'fx-sum-compressor',
    title: 'Compressor',
    badge: null,
    desc: 'Smooth dynamics control with live gain reduction metering.',
    getFill: (s) => clampFx(-clampFx(s.threshold ?? -18, -60, 0, -18) / 60, 0, 1, 0.3),
    getReadout: (s) => `${Math.round(clampFx(s.threshold ?? -18, -60, 0, -18))} dB`,
    getSummary: (s) => {
      const thresh = Math.round(clampFx(s.threshold ?? -18, -60, 0, -18));
      const ratio = Number(clampFx(s.ratio ?? 4, 1, 20, 4).toFixed(1));
      return `${thresh} dB · ${ratio}:1`;
    },
    applyDrag: (ctrl, ratio) => {
      const threshold = Math.round(-clampFx(ratio, 0, 1, 0) * 60);
      if (ctrl && typeof ctrl.setThreshold === 'function') ctrl.setThreshold(threshold);
      else if (ctrl && typeof ctrl.setParams === 'function') ctrl.setParams({ threshold });
    }
  },
  'center-vocal': {
    global: 'EclipseCenterVocal',
    toggleId: 'toggle-center-vocal',
    valId: 'fx-val-center-vocal',
    sumId: 'fx-sum-center-vocal',
    title: 'Center Vocal Reduction',
    badge: 'Experimental DSP',
    desc: 'Band-targeted stereo mid-channel subtraction — not AI vocal isolation.',
    getFill: (s) => clampFx(s.strength ?? 0.7, 0, 1, 0.7),
    getReadout: (s) => `${Math.round(clampFx(s.strength ?? 0.7, 0, 1, 0.7) * 100)}%`,
    getSummary: () => 'Exp · Mid-band',
    applyDrag: (ctrl, ratio) => {
      const strength = Math.round(clampFx(ratio, 0, 1, 0) * 100) / 100;
      if (ctrl && typeof ctrl.setStrength === 'function') ctrl.setStrength(strength);
      else if (ctrl && typeof ctrl.setParams === 'function') ctrl.setParams({ strength });
    }
  },
  'play-pause-fade': {
    global: 'EclipsePlayPauseFade',
    toggleId: 'toggle-play-pause-fade',
    valId: 'fx-val-play-pause-fade',
    sumId: 'fx-sum-play-pause-fade',
    title: 'Play/Pause Fade',
    badge: null,
    desc: 'Smooth amplitude ramp when starting or pausing playback.',
    getFill: (s) => clampFx(clampFx(s.durationMs ?? 120, 0, 2000, 120) / 2000, 0, 1, 0.06),
    getReadout: (s) => `${Math.round(clampFx(s.durationMs ?? 120, 0, 2000, 120))} ms`,
    getSummary: (s) => `${Math.round(clampFx(s.durationMs ?? 120, 0, 2000, 120))} ms fade`,
    applyDrag: (ctrl, ratio) => {
      const durationMs = Math.round((clampFx(ratio, 0, 1, 0) * 2000) / 10) * 10;
      if (ctrl && typeof ctrl.setDurationMs === 'function') ctrl.setDurationMs(durationMs);
      else if (ctrl && typeof ctrl.setDuration === 'function') ctrl.setDuration(durationMs);
    }
  }
};

let activeFxTuneId = null;
let compMeterRaf = 0;

function isAudioSettingsOpen() {
  if (typeof document === 'undefined') return false;
  const modal = document.getElementById('audio-settings-modal');
  const card = document.querySelector('.audio-menu-card');
  if (card && card.classList.contains('connected-editor')) return true;
  return Boolean(modal && !modal.classList.contains('hidden'));
}

function stopCompMeterLoop() {
  if (compMeterRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(compMeterRaf);
  }
  compMeterRaf = 0;
  if (typeof document !== 'undefined') {
    const bar = document.getElementById('comp-gr-bar');
    const val = document.getElementById('comp-gr-val');
    if (bar && bar.style) bar.style.width = '0%';
    if (val) val.textContent = '0.0 dB';
  }
}

function updateCompMeterFrame() {
  compMeterRaf = 0;
  if (typeof requestAnimationFrame !== 'function' || typeof document === 'undefined') return;
  const comp = getAudioFxGlobal('EclipseCompressor');
  const compEnabled = Boolean(comp && (typeof comp.isEnabled === 'function' ? comp.isEnabled() : comp.getState?.().enabled));
  if (activeFxTuneId !== 'compressor' || !compEnabled || !isAudioSettingsOpen()) {
    stopCompMeterLoop();
    return;
  }
  let grDb = 0;
  if (comp && typeof comp.getReductionDb === 'function') grDb = Number(comp.getReductionDb()) || 0;
  else if (typeof audioEngine !== 'undefined' && audioEngine && typeof audioEngine.getCompressorReductionDb === 'function') {
    grDb = Number(audioEngine.getCompressorReductionDb()) || 0;
  }
  const absGr = Math.max(0, Math.min(24, Math.abs(grDb)));
  const pct = (absGr / 24) * 100;
  const bar = document.getElementById('comp-gr-bar');
  const val = document.getElementById('comp-gr-val');
  if (bar && bar.style) bar.style.width = `${pct.toFixed(1)}%`;
  if (val) val.textContent = `${grDb <= -0.05 ? grDb.toFixed(1) : '0.0'} dB`;
  compMeterRaf = requestAnimationFrame(updateCompMeterFrame);
}

function ensureCompMeterLoop() {
  if (typeof requestAnimationFrame !== 'function') return;
  const comp = getAudioFxGlobal('EclipseCompressor');
  const compEnabled = Boolean(comp && (typeof comp.isEnabled === 'function' ? comp.isEnabled() : comp.getState?.().enabled));
  if (activeFxTuneId === 'compressor' && compEnabled && isAudioSettingsOpen()) {
    if (!compMeterRaf) compMeterRaf = requestAnimationFrame(updateCompMeterFrame);
  } else {
    stopCompMeterLoop();
  }
}

function setSectionExpanded(toggleId, bodyId, expanded) {
  if (typeof document === 'undefined') return;
  const toggle = document.getElementById(toggleId);
  const body = document.getElementById(bodyId);
  if (toggle) toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  if (body) body.classList.toggle('hidden', !expanded);
}

function getFxDetailEditorPanel() {
  if (typeof document === 'undefined') return null;
  return document.getElementById('fx-detail-editor') || document.getElementById('fx-advanced-panel');
}

function syncAdvancedPanelHeader() {
  if (typeof document === 'undefined') return;
  const panel = getFxDetailEditorPanel();
  if (!panel) return;
  if (!activeFxTuneId || !FX_META[activeFxTuneId]) {
    panel.classList.add('hidden');
    stopCompMeterLoop();
    document.querySelectorAll('.fx-tune-btn').forEach((b) => b.setAttribute('aria-expanded', 'false'));
    document.querySelectorAll('.fx-card').forEach((c) => c.classList.remove('is-tuning'));
    return;
  }
  const meta = FX_META[activeFxTuneId];
  const ctrl = getAudioFxGlobal(meta.global);
  const st = ctrl && typeof ctrl.getState === 'function'
    ? ctrl.getState()
    : { enabled: Boolean(ctrl && typeof ctrl.isEnabled === 'function' && ctrl.isEnabled()) };
  panel.classList.remove('hidden');
  const iconSlot = document.getElementById('fx-adv-icon');
  if (iconSlot && typeof iconSlot.cloneNode === 'function' && iconSlot.dataset?.fxIconId !== activeFxTuneId) {
    const srcCard = document.querySelector(`.fx-card[data-fx-id="${activeFxTuneId}"] .fx-card-icon svg`);
    iconSlot.innerHTML = '';
    if (srcCard && typeof srcCard.cloneNode === 'function') {
      iconSlot.appendChild(srcCard.cloneNode(true));
    }
    if (iconSlot.dataset) iconSlot.dataset.fxIconId = activeFxTuneId;
  }
  const titleEl = document.getElementById('fx-adv-title');
  const badgeEl = document.getElementById('fx-adv-badge');
  const descEl = document.getElementById('fx-adv-desc');
  const bypassBtn = document.getElementById('fx-adv-bypass');
  if (titleEl) titleEl.textContent = `${meta.title} Settings`;
  if (badgeEl) {
    badgeEl.textContent = meta.badge || '';
    badgeEl.classList.toggle('hidden', !meta.badge);
  }
  if (descEl) descEl.textContent = meta.desc;
  if (bypassBtn) {
    const bypassed = !st.enabled;
    bypassBtn.setAttribute('aria-pressed', bypassed ? 'true' : 'false');
    bypassBtn.textContent = bypassed ? 'Bypassed' : 'Active';
    bypassBtn.classList.toggle('active', !bypassed);
  }
  document.querySelectorAll('.fx-adv-pane').forEach((pane) => {
    pane.classList.toggle('hidden', pane.dataset.fxPane !== activeFxTuneId);
  });
  document.querySelectorAll('.fx-tune-btn').forEach((b) => {
    b.setAttribute('aria-expanded', b.dataset.fxTune === activeFxTuneId ? 'true' : 'false');
  });
  document.querySelectorAll('.fx-card').forEach((c) => {
    c.classList.toggle('is-tuning', c.dataset.fxId === activeFxTuneId);
  });
  ensureCompMeterLoop();
}

function openFxTunePanel(fxId) {
  if (!fxId || activeFxTuneId === fxId) {
    activeFxTuneId = null;
  } else {
    activeFxTuneId = FX_META[fxId] ? fxId : null;
  }
  syncAdvancedPanelHeader();
  if (activeFxTuneId) {
    const panel = getFxDetailEditorPanel();
    if (panel && typeof panel.scrollIntoView === 'function') {
      try { panel.scrollIntoView({ block: 'nearest', behavior: 'auto' }); } catch (_) {}
    }
  }
}

function updateFxCardVisual(fxId, fxState) {
  if (typeof document === 'undefined' || !FX_META[fxId]) return;
  const meta = FX_META[fxId];
  const st = fxState || { enabled: false };
  const enabled = !!st.enabled;
  const fillRatio = enabled ? clampFx(meta.getFill(st), 0, 1, 0) : 0;
  setSwitchState(document.getElementById(meta.toggleId), enabled);
  const valEl = document.getElementById(meta.valId);
  if (valEl) valEl.textContent = enabled ? meta.getReadout(st) : 'Off';
  const sumEl = meta.sumId ? document.getElementById(meta.sumId) : null;
  if (sumEl && typeof meta.getSummary === 'function') {
    sumEl.textContent = meta.getSummary(st);
  }
  const card = document.querySelector(`.fx-card[data-fx-id="${fxId}"]`);
  if (card) {
    card.classList.toggle('is-enabled', enabled);
    if (card.style && typeof card.style.setProperty === 'function') {
      card.style.setProperty('--fx-fill', `${Math.round(fillRatio * 100)}%`);
    }
  }
}

function getClassicFxActiveCount() {
  if (typeof state === 'undefined' || !state || !state.audioSettings) return 0;
  const s = state.audioSettings;
  let count = 0;
  if (Number(s.reverb) > 0) count++;
  if (Number(s.distortion) > 0) count++;
  if (Number(s.echo) > 0) count++;
  return count;
}

function syncClassicFxSummary() {
  if (typeof document === 'undefined') return;
  const classicCount = getClassicFxActiveCount();
  const classicSummary = document.getElementById('fx-classic-summary');
  if (classicSummary) {
    classicSummary.textContent = classicCount > 0 ? `${classicCount} Active` : 'Off';
    classicSummary.classList.toggle('is-active', classicCount > 0);
  }
}

function syncReplayGainUi() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const rg = getAudioFxGlobal('EclipseReplayGain');
  const rgMode = (rg && typeof rg.getMode === 'function' ? rg.getMode() : 'track') || 'track';
  const rgNames = { off: 'Off', track: 'Track', album: 'Album', 'track-fallback': 'Fallback' };
  const rgLabel = document.getElementById('val-replaygain-mode');
  if (rgLabel) rgLabel.textContent = rgNames[rgMode] || rgMode;
  document.querySelectorAll('#replaygain-mode-group [data-rg-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.rgMode === rgMode);
  });
  const rgGainEl = document.getElementById('val-replaygain-gain');
  if (rgGainEl) {
    const last = rg && typeof rg.getLastResult === 'function' ? rg.getLastResult() : null;
    if (rgMode === 'off') {
      rgGainEl.textContent = 'Bypassed';
    } else if (last && Number.isFinite(last.gainDb)) {
      const sign = last.gainDb > 0 ? '+' : '';
      const src = last.source ? ` (${last.source.replace(/^replaygain_/, '')})` : '';
      rgGainEl.textContent = `${sign}${last.gainDb.toFixed(1)} dB${src}`;
    } else {
      rgGainEl.textContent = 'No loudness tag';
    }
  }
}

function syncSkipSilenceUiState() {
  if (typeof document === 'undefined') return;
  let on = false;
  try {
    const raw = localStorage.getItem('eclipse_skip_silence_enabled');
    on = raw === '1' || raw === 'true';
  } catch (_) {}
  setSwitchState(document.getElementById('toggle-skip-silence'), on);
  setSwitchState(document.getElementById('btn-skip-silence'), on);
}

function syncAudioFxOnly() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;

  syncReplayGainUi();
  syncSkipSilenceUiState();

  let activeCount = 0;

  // Crossfeed
  const cf = getAudioFxGlobal('EclipseCrossfeed');
  const cfState = cf && typeof cf.getState === 'function' ? cf.getState() : { enabled: false, level: 0.45, preset: 'medium', cutoffHz: 700 };
  if (cfState.enabled) activeCount++;
  updateFxCardVisual('crossfeed', cfState);
  const derivedCfPreset = deriveCrossfeedPreset(cfState.level ?? 0.45);
  document.querySelectorAll('#crossfeed-preset-group [data-cf-preset]').forEach((btn) => {
    btn.classList.toggle('active', Boolean(derivedCfPreset && btn.dataset.cfPreset === derivedCfPreset));
  });
  const cfPct = Math.round(clampFx(cfState.level ?? 0.45, 0, 1, 0.45) * 100);
  setFxSliderValue('slider-crossfeed-level', cfPct, 'val-crossfeed-level', `${cfPct}%`);

  // Tube Warmth
  const tw = getAudioFxGlobal('EclipseTubeWarmth');
  const twState = tw && typeof tw.getState === 'function' ? tw.getState() : { enabled: false, drive: 0.35, mix: 0.35 };
  if (twState.enabled) activeCount++;
  updateFxCardVisual('tube-warmth', twState);
  const twDrivePct = Math.round(unitToPct(twState.drive, 35));
  const twMixPct = Math.round(unitToPct(twState.mix, 35));
  setFxSliderValue('slider-tube-drive', twDrivePct, 'val-tube-drive', `${twDrivePct}%`);
  setFxSliderValue('slider-tube-mix', twMixPct, 'val-tube-mix', `${twMixPct}%`);

  // Bass Enhancer
  const be = getAudioFxGlobal('EclipseBassEnhancer');
  const beState = be && typeof be.getState === 'function' ? be.getState() : { enabled: false, amount: 0.35, freq: 90 };
  if (beState.enabled) activeCount++;
  updateFxCardVisual('bass-enhancer', beState);
  const beAmountPct = Math.round(unitToPct(beState.amount, 35));
  const beFreq = Math.round(clampFx(beState.freq ?? 90, 40, 200, 90));
  setFxSliderValue('slider-bass-amount', beAmountPct, 'val-bass-amount', `${beAmountPct}%`);
  setFxSliderValue('slider-bass-freq', beFreq, 'val-bass-freq', `${beFreq} Hz`);

  // Compressor
  const comp = getAudioFxGlobal('EclipseCompressor');
  const compState = comp && typeof comp.getState === 'function'
    ? comp.getState()
    : { enabled: Boolean(comp && typeof comp.isEnabled === 'function' && comp.isEnabled()), threshold: -18, ratio: 4, attack: 0.01, release: 0.15, knee: 6, makeupGainDb: 0 };
  if (compState.enabled) activeCount++;
  updateFxCardVisual('compressor', compState);
  const compThresh = Math.round(clampFx(compState.threshold ?? -18, -60, 0, -18));
  const compRatio = clampFx(compState.ratio ?? 4, 1, 20, 4);
  const compAttackMs = Math.round(compSecondsToMs(compState.attack, 10));
  const compReleaseMs = Math.round(compSecondsToMs(compState.release, 150));
  const compKnee = Math.round(clampFx(compState.knee ?? 6, 0, 40, 6));
  const compMakeup = clampFx(compState.makeupGainDb ?? 0, -24, 24, 0);
  setFxSliderValue('slider-comp-threshold', compThresh, 'val-comp-threshold', `${compThresh} dB`);
  setFxSliderValue('slider-comp-ratio', compRatio, 'val-comp-ratio', `${Number(compRatio.toFixed(1))}:1`);
  setFxSliderValue('slider-comp-attack', compAttackMs, 'val-comp-attack', `${compAttackMs} ms`);
  setFxSliderValue('slider-comp-release', compReleaseMs, 'val-comp-release', `${compReleaseMs} ms`);
  setFxSliderValue('slider-comp-knee', compKnee, 'val-comp-knee', `${compKnee} dB`);
  setFxSliderValue('slider-comp-makeup', compMakeup, 'val-comp-makeup', `${compMakeup > 0 ? '+' : ''}${compMakeup.toFixed(1)} dB`);

  // Center Vocal Reduction
  const cv = getAudioFxGlobal('EclipseCenterVocal');
  const cvState = cv && typeof cv.getState === 'function' ? cv.getState() : { enabled: false, strength: 0.7, lowHz: 160, highHz: 6500 };
  if (cvState.enabled) activeCount++;
  updateFxCardVisual('center-vocal', cvState);
  const cvStrPct = Math.round(unitToPct(cvState.strength, 70));
  const cvLow = Math.round(clampFx(cvState.lowHz ?? 160, 80, 300, 160));
  const cvHigh = Math.round(clampFx(cvState.highHz ?? 6500, 3000, 10000, 6500));
  setFxSliderValue('slider-vocal-strength', cvStrPct, 'val-vocal-strength', `${cvStrPct}%`);
  setFxSliderValue('slider-vocal-low', cvLow, 'val-vocal-low', `${cvLow} Hz`);
  setFxSliderValue('slider-vocal-high', cvHigh, 'val-vocal-high', `${cvHigh} Hz`);

  // Play/Pause Fade
  const fade = getAudioFxGlobal('EclipsePlayPauseFade');
  const fadeState = fade && typeof fade.getState === 'function' ? fade.getState() : { enabled: false, durationMs: 120 };
  if (fadeState.enabled) activeCount++;
  updateFxCardVisual('play-pause-fade', fadeState);
  const fadeMs = Math.round(clampFx(fadeState.durationMs ?? 120, 0, 2000, 120));
  setFxSliderValue('slider-fade-duration', fadeMs, 'val-fade-duration', `${fadeMs} ms`);

  // Level 1 active pill (strictly State A enabled count; never overrides user collapse)
  const summaryEl = document.getElementById('fx-active-summary');
  if (summaryEl) {
    summaryEl.textContent = `${activeCount} Active`;
    summaryEl.classList.toggle('is-active', activeCount > 0);
  }

  // Classic Send FX summary (never overrides user collapse)
  syncClassicFxSummary();
  syncAdvancedPanelHeader();
}

function syncAudioFxUiState() {
  syncAudioFxOnly();
  syncPeqUi();
}

// --- Parametric EQ & AutoEQ Controller ---
const PEQ_SVG_NS = 'http://www.w3.org/2000/svg';
const PEQ_VIEW_W = 400;
const PEQ_VIEW_H = 140;
const PEQ_PAD = { left: 26, right: 8, top: 10, bottom: 18 };
const PEQ_PLOT_W = PEQ_VIEW_W - PEQ_PAD.left - PEQ_PAD.right;
const PEQ_PLOT_H = PEQ_VIEW_H - PEQ_PAD.top - PEQ_PAD.bottom;
const PEQ_MIN_FREQ = 20;
const PEQ_MAX_FREQ = 20000;
const PEQ_LOG_MIN = Math.log10(PEQ_MIN_FREQ);
const PEQ_LOG_MAX = Math.log10(PEQ_MAX_FREQ);
const PEQ_GRID_FREQS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const PEQ_TYPE_LABELS = { PK: 'PK', LSC: 'LS', HSC: 'HS', LP: 'LP', HP: 'HP' };

let peqFallbackState = { enabled: false, preamp: 0, bands: [], presets: {} };
let peqSelectedBandId = null;
let peqViewMode = 'curve';
let peqAxisMaxDb = 12;
let peqIsDraggingNode = false;
let autoEqManagerInstance = null;

function getPeqCore() {
  return getAudioFxGlobal('EclipsePeqCore');
}

function normalizePeqBandType(t) {
  const k = String(t || 'PK').toUpperCase();
  if (k === 'PEAKING' || k === 'PEQ' || k === 'PK') return 'PK';
  if (k === 'LOWSHELF' || k === 'LS' || k === 'LSC') return 'LSC';
  if (k === 'HIGHSHELF' || k === 'HS' || k === 'HSC') return 'HSC';
  if (k === 'LOWPASS' || k === 'LP' || k === 'LPQ') return 'LP';
  if (k === 'HIGHPASS' || k === 'HP' || k === 'HPQ') return 'HP';
  return 'PK';
}

function readPeqState() {
  const peq = getPeqCore();
  if (peq && typeof peq.getState === 'function') {
    const s = peq.getState();
    return {
      enabled: Boolean(s && s.enabled),
      preamp: clampFx(s && s.preamp, -18, 12, 0),
      bands: Array.isArray(s && s.bands) ? s.bands.map((b, i) => ({
        id: b.id || `band_${i + 1}`,
        type: normalizePeqBandType(b.type),
        frequency: clampFx(b.frequency ?? b.fc, PEQ_MIN_FREQ, PEQ_MAX_FREQ, 1000),
        gain: clampFx(b.gain, -18, 18, 0),
        q: clampFx(b.q ?? b.Q, 0.1, 12, 1.41),
        channel: b.channel || 'LR',
        enabled: b.enabled !== false
      })) : []
    };
  }
  return {
    enabled: Boolean(peqFallbackState.enabled),
    preamp: clampFx(peqFallbackState.preamp, -18, 12, 0),
    bands: peqFallbackState.bands.slice()
  };
}

function pushPeqToAudioEngine(st) {
  const cur = st || readPeqState();
  if (typeof audioEngine === 'undefined' || !audioEngine || typeof audioEngine.setParametricEq !== 'function') return;
  const payload = {
    enabled: Boolean(cur.enabled),
    preamp: cur.preamp,
    bands: cur.bands.filter((b) => b && b.enabled !== false)
  };
  try {
    audioEngine.setParametricEq('A', payload);
    audioEngine.setParametricEq('B', payload);
  } catch (_) {}
}

function setPeqEnabledState(enabled) {
  const peq = getPeqCore();
  if (peq && typeof peq.setEnabled === 'function') peq.setEnabled(!!enabled);
  else peqFallbackState.enabled = !!enabled;
  pushPeqToAudioEngine();
}

function setPeqPreampState(db) {
  const clamped = clampFx(db, -18, 12, 0);
  const peq = getPeqCore();
  if (peq && typeof peq.setPreamp === 'function') peq.setPreamp(clamped);
  else peqFallbackState.preamp = clamped;
  pushPeqToAudioEngine();
}

function addPeqBandState(band) {
  const peq = getPeqCore();
  if (peq && typeof peq.addBand === 'function') {
    const res = peq.addBand(band);
    pushPeqToAudioEngine();
    if (res && res.id) return res.id;
    const after = readPeqState();
    return after.bands.length ? after.bands[after.bands.length - 1].id : null;
  }
  const id = `band_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  peqFallbackState.bands.push({
    id,
    type: normalizePeqBandType(band && band.type),
    frequency: clampFx(band && band.frequency, PEQ_MIN_FREQ, PEQ_MAX_FREQ, 1000),
    gain: clampFx(band && band.gain, -18, 18, 0),
    q: clampFx(band && band.q, 0.1, 12, 1.41),
    enabled: true
  });
  pushPeqToAudioEngine();
  return id;
}

function updatePeqBandState(id, patch) {
  const peq = getPeqCore();
  if (peq && typeof peq.updateBand === 'function') {
    peq.updateBand(id, patch);
  } else {
    const idx = peqFallbackState.bands.findIndex((b) => b.id === id);
    if (idx !== -1) peqFallbackState.bands[idx] = { ...peqFallbackState.bands[idx], ...patch };
  }
  pushPeqToAudioEngine();
}

function deletePeqBandState(id) {
  const peq = getPeqCore();
  if (peq && typeof peq.deleteBand === 'function') {
    peq.deleteBand(id);
  } else {
    peqFallbackState.bands = peqFallbackState.bands.filter((b) => b.id !== id);
  }
  pushPeqToAudioEngine();
}

function replacePeqConfig(preamp, bands, autoEnable = true) {
  const peq = getPeqCore();
  const safePreamp = clampFx(preamp, -18, 12, 0);
  const safeBands = (Array.isArray(bands) ? bands : []).map((b, i) => ({
    id: b.id || `band_${i + 1}`,
    type: normalizePeqBandType(b.type),
    frequency: clampFx(b.frequency ?? b.fc, PEQ_MIN_FREQ, PEQ_MAX_FREQ, 1000),
    gain: clampFx(b.gain, -18, 18, 0),
    q: clampFx(b.q ?? b.Q, 0.1, 12, 1.41),
    channel: b.channel || 'LR',
    enabled: b.enabled !== false
  }));
  if (peq && typeof peq.reset === 'function' && typeof peq.addBand === 'function') {
    peq.reset();
    if (typeof peq.setPreamp === 'function') peq.setPreamp(safePreamp);
    safeBands.forEach((b) => peq.addBand(b));
    if (autoEnable && typeof peq.setEnabled === 'function') peq.setEnabled(true);
  } else {
    peqFallbackState = { ...peqFallbackState, enabled: autoEnable ? true : peqFallbackState.enabled, preamp: safePreamp, bands: safeBands };
  }
  peqSelectedBandId = safeBands.length ? safeBands[0].id : null;
  pushPeqToAudioEngine();
}

function fallbackBandGainDb(band, freq, sampleRate = 48000) {
  if (!band || band.enabled === false) return 0;
  const f0 = clampFx(band.frequency, PEQ_MIN_FREQ, PEQ_MAX_FREQ, 1000);
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const q = Math.max(0.05, band.q || 1.41);
  const alpha = sinW0 / (2 * q);
  const A = Math.pow(10, (band.gain || 0) / 40);
  const t = normalizePeqBandType(band.type);
  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
  if (t === 'PK') {
    b0 = 1 + alpha * A; b1 = -2 * cosW0; b2 = 1 - alpha * A;
    a0 = 1 + alpha / A; a1 = -2 * cosW0; a2 = 1 - alpha / A;
  } else if (t === 'LSC') {
    const s = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) - (A - 1) * cosW0 + s);
    b1 = 2 * A * ((A - 1) - (A + 1) * cosW0);
    b2 = A * ((A + 1) - (A - 1) * cosW0 - s);
    a0 = (A + 1) + (A - 1) * cosW0 + s;
    a1 = -2 * ((A - 1) + (A + 1) * cosW0);
    a2 = (A + 1) + (A - 1) * cosW0 - s;
  } else if (t === 'HSC') {
    const s = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cosW0 + s);
    b1 = -2 * A * ((A - 1) + (A + 1) * cosW0);
    b2 = A * ((A + 1) + (A - 1) * cosW0 - s);
    a0 = (A + 1) - (A - 1) * cosW0 + s;
    a1 = 2 * ((A - 1) - (A + 1) * cosW0);
    a2 = (A + 1) - (A - 1) * cosW0 - s;
  } else if (t === 'LP') {
    b0 = (1 - cosW0) / 2; b1 = 1 - cosW0; b2 = (1 - cosW0) / 2;
    a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha;
  } else if (t === 'HP') {
    b0 = (1 + cosW0) / 2; b1 = -(1 + cosW0); b2 = (1 + cosW0) / 2;
    a0 = 1 + alpha; a1 = -2 * cosW0; a2 = 1 - alpha;
  }
  const w = (2 * Math.PI * freq) / sampleRate;
  const cw = Math.cos(w), sw = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = b0 + b1 * cw + b2 * c2;
  const ni = -(b1 * sw + b2 * s2);
  const dr = a0 + a1 * cw + a2 * c2;
  const di = -(a1 * sw + a2 * s2);
  const nm = nr * nr + ni * ni;
  const dm = dr * dr + di * di;
  if (dm <= 1e-18 || nm <= 1e-18) return -36;
  return Math.max(-36, Math.min(36, 10 * Math.log10(nm / dm)));
}

function evalPeqResponse(freqs, bands, preampDb) {
  const peq = getPeqCore();
  if (peq && typeof peq.computeFrequencyResponse === 'function') {
    try {
      const res = peq.computeFrequencyResponse(freqs, bands, preampDb, 48000);
      if (Array.isArray(res) && res.length === freqs.length) return res;
      if (res && Array.isArray(res.totalDb) && res.totalDb.length === freqs.length) return res.totalDb;
    } catch (_) {}
  }
  return freqs.map((f) => {
    let db = Number(preampDb) || 0;
    for (let i = 0; i < bands.length; i++) db += fallbackBandGainDb(bands[i], f, 48000);
    return db;
  });
}

function computeGapFreq(bands) {
  const peq = getPeqCore();
  if (peq && typeof peq.widestGapFrequency === 'function') {
    const f = Number(peq.widestGapFrequency(bands));
    if (Number.isFinite(f) && f >= PEQ_MIN_FREQ && f <= PEQ_MAX_FREQ) return Math.round(f);
  }
  if (!bands || !bands.length) return 1000;
  const logs = [PEQ_LOG_MIN, ...bands.map((b) => Math.log10(clampFx(b.frequency, PEQ_MIN_FREQ, PEQ_MAX_FREQ, 1000))).sort((a, b) => a - b), PEQ_LOG_MAX];
  let bestGap = -1, bestLog = Math.log10(1000);
  for (let i = 0; i < logs.length - 1; i++) {
    const gap = logs[i + 1] - logs[i];
    if (gap > bestGap) { bestGap = gap; bestLog = (logs[i] + logs[i + 1]) / 2; }
  }
  return Math.round(Math.pow(10, bestLog));
}

function freqToX(freq) {
  const lf = Math.log10(clampFx(freq, PEQ_MIN_FREQ, PEQ_MAX_FREQ, 1000));
  return PEQ_PAD.left + ((lf - PEQ_LOG_MIN) / (PEQ_LOG_MAX - PEQ_LOG_MIN)) * PEQ_PLOT_W;
}

function xToFreq(x) {
  const ratio = clampFx((x - PEQ_PAD.left) / PEQ_PLOT_W, 0, 1, 0.5);
  return Math.round(Math.pow(10, PEQ_LOG_MIN + ratio * (PEQ_LOG_MAX - PEQ_LOG_MIN)));
}

function dbToY(db, axisMax) {
  const r = clampFx(db / axisMax, -1, 1, 0);
  return PEQ_PAD.top + ((1 - r) * 0.5) * PEQ_PLOT_H;
}

function yToDb(y, axisMax) {
  const r = 1 - ((y - PEQ_PAD.top) / PEQ_PLOT_H) * 2;
  return Math.round(clampFx(r * axisMax, -18, 18, 0) * 2) / 2;
}

function freqToSlider(freq) {
  const lf = Math.log10(clampFx(freq, PEQ_MIN_FREQ, PEQ_MAX_FREQ, 1000));
  return Math.round(((lf - PEQ_LOG_MIN) / (PEQ_LOG_MAX - PEQ_LOG_MIN)) * 1000);
}

function sliderToFreq(sliderVal) {
  const r = clampFx(Number(sliderVal) / 1000, 0, 1, 0.5);
  return Math.round(Math.pow(10, PEQ_LOG_MIN + r * (PEQ_LOG_MAX - PEQ_LOG_MIN)));
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(PEQ_SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function clientToSvgPoint(svg, clientX, clientY) {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: PEQ_PAD.left, y: PEQ_PAD.top + PEQ_PLOT_H / 2 };
  return {
    x: ((clientX - rect.left) / rect.width) * PEQ_VIEW_W,
    y: ((clientY - rect.top) / rect.height) * PEQ_VIEW_H
  };
}

function renderPeqCurve(st) {
  if (typeof document === 'undefined') return;
  const svg = document.getElementById('peq-curve-svg');
  const gridG = document.getElementById('peq-grid');
  const curvePath = document.getElementById('peq-curve-path');
  const areaPath = document.getElementById('peq-area-path');
  const bandPath = document.getElementById('peq-band-path');
  const nodesG = document.getElementById('peq-nodes');
  if (!svg || !gridG || !curvePath || !areaPath || !bandPath || !nodesG) return;
  if (typeof document.createElementNS !== 'function') return;

  const samples = 140;
  const freqs = [];
  for (let i = 0; i <= samples; i++) {
    freqs.push(Math.pow(10, PEQ_LOG_MIN + (i / samples) * (PEQ_LOG_MAX - PEQ_LOG_MIN)));
  }
  const respDb = evalPeqResponse(freqs, st.bands, st.preamp);

  if (!peqIsDraggingNode) {
    let peak = Math.abs(st.preamp || 0);
    for (let i = 0; i < respDb.length; i++) peak = Math.max(peak, Math.abs(respDb[i] || 0));
    for (let i = 0; i < st.bands.length; i++) peak = Math.max(peak, Math.abs(st.bands[i].gain || 0));
    peqAxisMaxDb = peak > 16 ? 24 : (peak > 10 ? 18 : 12);
  }
  const axisMax = peqAxisMaxDb;

  // Grid
  gridG.innerHTML = '';
  const dbSteps = [axisMax, axisMax / 2, 0, -axisMax / 2, -axisMax];
  dbSteps.forEach((db) => {
    const y = dbToY(db, axisMax);
    gridG.appendChild(svgEl('line', {
      x1: PEQ_PAD.left, y1: y.toFixed(1), x2: PEQ_VIEW_W - PEQ_PAD.right, y2: y.toFixed(1),
      class: db === 0 ? 'peq-grid-zero' : 'peq-grid-line'
    }));
    const lbl = svgEl('text', {
      x: PEQ_PAD.left - 3, y: (y + 2.5).toFixed(1), 'text-anchor': 'end', class: 'peq-grid-label'
    });
    lbl.textContent = db > 0 ? `+${Math.round(db)}` : `${Math.round(db)}`;
    gridG.appendChild(lbl);
  });
  PEQ_GRID_FREQS.forEach((f) => {
    const x = freqToX(f);
    gridG.appendChild(svgEl('line', {
      x1: x.toFixed(1), y1: PEQ_PAD.top, x2: x.toFixed(1), y2: PEQ_PAD.top + PEQ_PLOT_H,
      class: 'peq-grid-line'
    }));
    if (f === 20 || f === 50 || f === 100 || f === 200 || f === 500 || f === 1000 || f === 2000 || f === 5000 || f === 10000 || f === 20000) {
      const lbl = svgEl('text', {
        x: x.toFixed(1), y: PEQ_VIEW_H - 5, 'text-anchor': f === 20 ? 'start' : (f === 20000 ? 'end' : 'middle'), class: 'peq-grid-label'
      });
      lbl.textContent = formatFreqLabel(f);
      gridG.appendChild(lbl);
    }
  });

  // Combined response path & area
  const zeroY = dbToY(0, axisMax);
  let dLine = '';
  let dArea = '';
  for (let i = 0; i < freqs.length; i++) {
    const x = freqToX(freqs[i]);
    const y = dbToY(respDb[i] || 0, axisMax);
    dLine += (i === 0 ? 'M' : 'L') + `${x.toFixed(1)},${y.toFixed(1)}`;
    dArea += (i === 0 ? `M${x.toFixed(1)},${zeroY.toFixed(1)}L` : 'L') + `${x.toFixed(1)},${y.toFixed(1)}`;
  }
  dArea += `L${freqToX(freqs[freqs.length - 1]).toFixed(1)},${zeroY.toFixed(1)}Z`;
  curvePath.setAttribute('d', dLine);
  areaPath.setAttribute('d', dArea);

  // Selected band preview
  const selBand = st.bands.find((b) => b.id === peqSelectedBandId);
  if (selBand) {
    const bResp = evalPeqResponse(freqs, [selBand], 0);
    let bd = '';
    for (let i = 0; i < freqs.length; i++) {
      bd += (i === 0 ? 'M' : 'L') + `${freqToX(freqs[i]).toFixed(1)},${dbToY(bResp[i] || 0, axisMax).toFixed(1)}`;
    }
    bandPath.setAttribute('d', bd);
  } else {
    bandPath.setAttribute('d', '');
  }

  // Nodes: update in-place during pointer drag so capture/listeners never detach
  if (peqIsDraggingNode && nodesG.children && nodesG.children.length === st.bands.length) {
    st.bands.forEach((b, idx) => {
      const isPass = b.type === 'HP' || b.type === 'LP';
      const cx = freqToX(b.frequency);
      const cy = dbToY(isPass ? 0 : b.gain, axisMax);
      const g = nodesG.children[idx];
      if (!g) return;
      g.setAttribute('class', `peq-node${b.id === peqSelectedBandId ? ' is-selected' : ''}${b.enabled === false ? ' is-disabled' : ''}`);
      g.setAttribute('data-band-id', b.id);
      const circle = g.querySelector ? g.querySelector('circle') : g.children[0];
      const text = g.querySelector ? g.querySelector('text') : g.children[1];
      if (circle) {
        circle.setAttribute('cx', cx.toFixed(1));
        circle.setAttribute('cy', cy.toFixed(1));
        circle.setAttribute('r', b.id === peqSelectedBandId ? '8' : '6.5');
      }
      if (text) {
        text.setAttribute('x', cx.toFixed(1));
        text.setAttribute('y', cy.toFixed(1));
        text.textContent = String(idx + 1);
      }
    });
    return;
  }

  nodesG.innerHTML = '';
  st.bands.forEach((b, idx) => {
    const isPass = b.type === 'HP' || b.type === 'LP';
    const cx = freqToX(b.frequency);
    const cy = dbToY(isPass ? 0 : b.gain, axisMax);
    const g = svgEl('g', {
      class: `peq-node${b.id === peqSelectedBandId ? ' is-selected' : ''}${b.enabled === false ? ' is-disabled' : ''}`,
      'data-band-id': b.id
    });
    const circle = svgEl('circle', {
      cx: cx.toFixed(1), cy: cy.toFixed(1), r: b.id === peqSelectedBandId ? '8' : '6.5', class: 'peq-node-circle'
    });
    const text = svgEl('text', {
      x: cx.toFixed(1), y: cy.toFixed(1), class: 'peq-node-text'
    });
    text.textContent = String(idx + 1);
    g.appendChild(circle);
    g.appendChild(text);

    g.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      ensureFxAudioReady();
      peqSelectedBandId = b.id;
      peqIsDraggingNode = true;
      if (typeof g.setPointerCapture === 'function') {
        try { g.setPointerCapture(e.pointerId); } catch (_) {}
      }
      syncPeqEditorFields(readPeqState());
      renderPeqCurve(readPeqState());

      const onMove = (ev) => {
        if (!peqIsDraggingNode) return;
        const pt = clientToSvgPoint(svg, ev.clientX, ev.clientY);
        const nextFreq = xToFreq(pt.x);
        const nextGain = isPass ? 0 : yToDb(pt.y, peqAxisMaxDb);
        updatePeqBandState(b.id, { frequency: nextFreq, gain: nextGain });
        const curState = readPeqState();
        syncPeqEditorFields(curState);
        renderPeqCurve(curState);
      };
      const onUp = (ev) => {
        peqIsDraggingNode = false;
        if (typeof g.releasePointerCapture === 'function') {
          try { g.releasePointerCapture(ev.pointerId); } catch (_) {}
        }
        g.removeEventListener('pointermove', onMove);
        g.removeEventListener('pointerup', onUp);
        g.removeEventListener('pointercancel', onUp);
        syncPeqUi();
      };
      g.addEventListener('pointermove', onMove);
      g.addEventListener('pointerup', onUp);
      g.addEventListener('pointercancel', onUp);
    });

    g.addEventListener('wheel', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ensureFxAudioReady();
      peqSelectedBandId = b.id;
      const cur = readPeqState().bands.find((x) => x.id === b.id);
      if (!cur) return;
      const delta = e.deltaY < 0 ? 0.15 : -0.15;
      const nextQ = Math.round(clampFx(cur.q + delta * Math.max(0.5, cur.q * 0.4), 0.1, 12, 1.41) * 100) / 100;
      updatePeqBandState(b.id, { q: nextQ });
      syncPeqUi();
    }, { passive: false });

    nodesG.appendChild(g);
  });
}

function renderPeqSlidersView(st) {
  if (typeof document === 'undefined') return;
  const wrap = document.getElementById('peq-sliders-view');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!st.bands.length) {
    const empty = document.createElement('span');
    empty.className = 'peq-status-text';
    empty.textContent = 'No parametric bands yet. Click "+ Add Band" or load AutoEQ.';
    wrap.appendChild(empty);
    return;
  }
  st.bands.forEach((b, idx) => {
    const isPass = b.type === 'HP' || b.type === 'LP';
    const row = document.createElement('div');
    row.className = `peq-slider-item${b.id === peqSelectedBandId ? ' is-selected' : ''}`;
    row.addEventListener('click', () => {
      peqSelectedBandId = b.id;
      syncPeqUi();
    });
    const lbl = document.createElement('span');
    lbl.className = 'peq-slider-item-label';
    lbl.textContent = `#${idx + 1} ${formatFreqLabel(b.frequency)}`;
    const input = document.createElement('input');
    input.type = 'range';
    input.className = 'pill-range';
    input.min = '-18';
    input.max = '18';
    input.step = '0.5';
    input.value = String(isPass ? 0 : b.gain);
    input.disabled = isPass;
    input.setAttribute('aria-label', `PEQ band ${idx + 1} gain`);
    const val = document.createElement('span');
    val.className = 'peq-slider-item-val';
    val.textContent = isPass ? PEQ_TYPE_LABELS[b.type] : `${b.gain > 0 ? '+' : ''}${b.gain.toFixed(1)} dB`;
    input.addEventListener('input', () => {
      ensureFxAudioReady();
      const g = Number(input.value);
      updatePeqBandState(b.id, { gain: g });
      val.textContent = `${g > 0 ? '+' : ''}${g.toFixed(1)} dB`;
      renderPeqCurve(readPeqState());
    });
    row.appendChild(lbl);
    row.appendChild(input);
    row.appendChild(val);
    wrap.appendChild(row);
  });
}

function renderPeqPresets() {
  if (typeof document === 'undefined') return;
  const sel = document.getElementById('peq-preset-select');
  if (!sel) return;
  const peq = getPeqCore();
  const presets = peq && typeof peq.getPresets === 'function' ? peq.getPresets() : peqFallbackState.presets;
  const prevVal = sel.value;
  sel.innerHTML = '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Presets…';
  sel.appendChild(placeholder);
  const names = Array.isArray(presets) ? presets.map((p) => p.name || p) : Object.keys(presets || {});
  names.forEach((name) => {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    sel.appendChild(opt);
  });
  if (names.includes(prevVal)) sel.value = prevVal;
}

function getAutoEqManager() {
  if (autoEqManagerInstance) return autoEqManagerInstance;
  const mgrRef = getAudioFxGlobal('AutoEqManager');
  if (typeof mgrRef === 'function') {
    try { autoEqManagerInstance = new mgrRef(); } catch (_) {}
  } else if (mgrRef && typeof mgrRef.listProfiles === 'function') {
    autoEqManagerInstance = mgrRef;
  }
  return autoEqManagerInstance;
}

function renderAutoEqProfiles(query = '') {
  if (typeof document === 'undefined') return;
  const sel = document.getElementById('autoeq-profile-select');
  if (!sel) return;
  const mgr = getAutoEqManager();
  const profiles = mgr
    ? (typeof mgr.searchProfiles === 'function' ? mgr.searchProfiles(query) : (typeof mgr.listProfiles === 'function' ? mgr.listProfiles() : []))
    : [];
  const prevVal = sel.value;
  sel.innerHTML = '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = profiles.length ? `Select profile (${profiles.length})…` : 'No matching profiles';
  sel.appendChild(placeholder);
  profiles.forEach((p) => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    sel.appendChild(opt);
  });
  if (profiles.some((p) => p.id === prevVal)) sel.value = prevVal;
}

function setAutoEqStatus(message, kind = '') {
  if (typeof document === 'undefined') return;
  const elStatus = document.getElementById('val-autoeq-status');
  if (!elStatus) return;
  elStatus.textContent = message;
  elStatus.classList.remove('is-error', 'is-ok');
  if (kind === 'error') elStatus.classList.add('is-error');
  else if (kind === 'ok') elStatus.classList.add('is-ok');
}

function syncPeqEditorFields(st) {
  if (typeof document === 'undefined') return;
  const editor = document.getElementById('peq-band-editor');
  const selIdx = st.bands.findIndex((b) => b.id === peqSelectedBandId);
  const selBand = selIdx !== -1 ? st.bands[selIdx] : null;
  if (editor) {
    editor.classList.toggle('hidden', !selBand);
    if (selBand) {
      const isPass = selBand.type === 'HP' || selBand.type === 'LP';
      const lbl = document.getElementById('peq-editor-label');
      if (lbl) lbl.textContent = `Band ${selIdx + 1}`;
      const typeSel = document.getElementById('peq-band-type');
      if (typeSel) typeSel.value = normalizePeqBandType(selBand.type);
      const toggleBtn = document.getElementById('btn-peq-band-toggle');
      if (toggleBtn) {
        const isOn = selBand.enabled !== false;
        toggleBtn.textContent = isOn ? 'On' : 'Off';
        toggleBtn.setAttribute('aria-pressed', isOn ? 'true' : 'false');
        toggleBtn.classList.toggle('active', isOn);
      }
      setFxSliderValue('slider-peq-band-freq', freqToSlider(selBand.frequency), 'val-peq-band-freq', formatFreqFull(selBand.frequency));
      setFxSliderValue('slider-peq-band-gain', isPass ? 0 : selBand.gain, 'val-peq-band-gain', isPass ? 'N/A' : `${selBand.gain > 0 ? '+' : ''}${selBand.gain.toFixed(1)} dB`);
      const gainSlider = document.getElementById('slider-peq-band-gain');
      if (gainSlider) gainSlider.disabled = isPass;
      setFxSliderValue('slider-peq-band-q', selBand.q, 'val-peq-band-q', Number(selBand.q).toFixed(2));
    }
  }
  const chipsRow = document.getElementById('peq-band-chips');
  if (chipsRow && chipsRow.children) {
    st.bands.forEach((b, idx) => {
      const chip = chipsRow.children[idx];
      if (!chip) return;
      chip.className = `peq-chip${b.id === peqSelectedBandId ? ' is-selected' : ''}${b.enabled === false ? ' is-disabled' : ''}`;
      const gText = (b.type === 'HP' || b.type === 'LP') ? (PEQ_TYPE_LABELS[b.type] || b.type) : `${b.gain > 0 ? '+' : ''}${b.gain.toFixed(1)}`;
      chip.textContent = `${idx + 1}: ${formatFreqLabel(b.frequency)} · ${gText}`;
    });
  }
}

function syncPeqUi() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const st = readPeqState();
  setSwitchState(document.getElementById('toggle-peq-enabled'), !!st.enabled);
  setFxSliderValue('slider-peq-preamp', st.preamp, 'val-peq-preamp', `${st.preamp > 0 ? '+' : ''}${st.preamp.toFixed(1)} dB`);

  const curveBtn = document.getElementById('btn-peq-view-curve');
  const slidersBtn = document.getElementById('btn-peq-view-sliders');
  const curveWrap = document.getElementById('peq-curve-wrap');
  const slidersWrap = document.getElementById('peq-sliders-view');
  if (curveBtn) { curveBtn.classList.toggle('active', peqViewMode === 'curve'); curveBtn.setAttribute('aria-pressed', peqViewMode === 'curve' ? 'true' : 'false'); }
  if (slidersBtn) { slidersBtn.classList.toggle('active', peqViewMode === 'sliders'); slidersBtn.setAttribute('aria-pressed', peqViewMode === 'sliders' ? 'true' : 'false'); }
  if (curveWrap) curveWrap.classList.toggle('hidden', peqViewMode !== 'curve');
  if (slidersWrap) slidersWrap.classList.toggle('hidden', peqViewMode !== 'sliders');

  if (peqSelectedBandId && !st.bands.some((b) => b.id === peqSelectedBandId)) {
    peqSelectedBandId = st.bands.length ? st.bands[0].id : null;
  }

  // Band chips
  const chipsRow = document.getElementById('peq-band-chips');
  if (chipsRow) {
    chipsRow.innerHTML = '';
    st.bands.forEach((b, idx) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `peq-chip${b.id === peqSelectedBandId ? ' is-selected' : ''}${b.enabled === false ? ' is-disabled' : ''}`;
      const gText = (b.type === 'HP' || b.type === 'LP') ? (PEQ_TYPE_LABELS[b.type] || b.type) : `${b.gain > 0 ? '+' : ''}${b.gain.toFixed(1)}`;
      chip.textContent = `${idx + 1}: ${formatFreqLabel(b.frequency)} · ${gText}`;
      chip.addEventListener('click', () => {
        peqSelectedBandId = b.id;
        syncPeqUi();
      });
      chipsRow.appendChild(chip);
    });
  }

  // Inline Band Editor
  syncPeqEditorFields(st);

  renderPeqCurve(st);
  if (peqViewMode === 'sliders') renderPeqSlidersView(st);
  renderPeqPresets();
}

function resetAudioFxControls() {
  const rg = getAudioFxGlobal('EclipseReplayGain');
  if (rg && typeof rg.setMode === 'function') rg.setMode('track');
  try { localStorage.setItem('eclipse_skip_silence_enabled', '0'); } catch (_) {}
  if (typeof window !== 'undefined' && window._eclipseSkipSilenceDetector && typeof window._eclipseSkipSilenceDetector.setEnabled === 'function') {
    window._eclipseSkipSilenceDetector.setEnabled(false);
  }
  const cf = getAudioFxGlobal('EclipseCrossfeed');
  if (cf && typeof cf.reset === 'function') cf.reset();
  else if (cf && typeof cf.setEnabled === 'function') cf.setEnabled(false);
  const tw = getAudioFxGlobal('EclipseTubeWarmth');
  if (tw && typeof tw.reset === 'function') tw.reset();
  else if (tw && typeof tw.setEnabled === 'function') tw.setEnabled(false);
  const be = getAudioFxGlobal('EclipseBassEnhancer');
  if (be && typeof be.reset === 'function') be.reset();
  else if (be && typeof be.setEnabled === 'function') be.setEnabled(false);
  const comp = getAudioFxGlobal('EclipseCompressor');
  if (comp && typeof comp.reset === 'function') comp.reset();
  else if (comp && typeof comp.setEnabled === 'function') comp.setEnabled(false);
  const cv = getAudioFxGlobal('EclipseCenterVocal');
  if (cv && typeof cv.reset === 'function') cv.reset();
  else if (cv && typeof cv.setEnabled === 'function') cv.setEnabled(false);
  const fade = getAudioFxGlobal('EclipsePlayPauseFade');
  if (fade && typeof fade.reset === 'function') fade.reset();
  else if (fade && typeof fade.setEnabled === 'function') fade.setEnabled(false);
  const peq = getAudioFxGlobal('EclipsePeqCore');
  if (peq && typeof peq.reset === 'function') peq.reset();
  else peqFallbackState = { ...peqFallbackState, enabled: false, preamp: 0, bands: [] };
  peqSelectedBandId = null;
  activeFxTuneId = null;
  stopCompMeterLoop();
  pushPeqToAudioEngine();
  setAutoEqStatus('No profile loaded');
  syncAudioFxUiState();
}

function wireFxCardDrag(card) {
  const fxId = card.dataset.fxId;
  const meta = FX_META[fxId];
  if (!meta) return;
  let dragging = false;
  let moved = false;
  let startX = 0;

  card.addEventListener('pointerdown', (e) => {
    if (e.target && typeof e.target.closest === 'function' && (e.target.closest('.fx-switch') || e.target.closest('.fx-tune-btn') || e.target.closest('.fx-adjust-btn'))) return;
    if (!card.classList.contains('is-enabled')) return;
    dragging = true;
    moved = false;
    startX = e.clientX;
    if (typeof card.setPointerCapture === 'function') {
      try { card.setPointerCapture(e.pointerId); } catch (_) {}
    }

    const applyAtClientX = (clientX) => {
      const rect = card.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = clampFx((clientX - rect.left) / rect.width, 0, 1, 0);
      const ctrl = getAudioFxGlobal(meta.global);
      ensureFxAudioReady();
      meta.applyDrag(ctrl, ratio);
      syncAudioFxOnly();
    };

    const onMove = (ev) => {
      if (!dragging) return;
      if (!moved && Math.abs(ev.clientX - startX) < 4) return;
      if (!moved) {
        moved = true;
        card.classList.add('is-dragging');
      }
      applyAtClientX(ev.clientX);
    };

    const onEnd = (ev) => {
      dragging = false;
      moved = false;
      card.classList.remove('is-dragging');
      if (typeof card.releasePointerCapture === 'function') {
        try { card.releasePointerCapture(ev.pointerId); } catch (_) {}
      }
      card.removeEventListener('pointermove', onMove);
      card.removeEventListener('pointerup', onEnd);
      card.removeEventListener('pointercancel', onEnd);
    };

    card.addEventListener('pointermove', onMove);
    card.addEventListener('pointerup', onEnd);
    card.addEventListener('pointercancel', onEnd);
  });
}

function initAudioFxControls() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const modal = document.getElementById('audio-settings-modal');
  if (!modal || modal.dataset.fxWired === 'true') return;
  modal.dataset.fxWired = 'true';

  // Collapsible section headers
  const fxSecToggle = document.getElementById('fx-section-toggle');
  if (fxSecToggle) {
    fxSecToggle.addEventListener('click', () => {
      const next = fxSecToggle.getAttribute('aria-expanded') !== 'true';
      setSectionExpanded('fx-section-toggle', 'fx-section-body', next);
    });
  }
  const classicToggle = document.getElementById('fx-classic-toggle');
  if (classicToggle) {
    classicToggle.addEventListener('click', () => {
      const next = classicToggle.getAttribute('aria-expanded') !== 'true';
      setSectionExpanded('fx-classic-toggle', 'fx-classic-body', next);
    });
  }

  // FX Card switches, tune buttons, and horizontal intensity drag
  Object.entries(FX_META).forEach(([fxId, meta]) => {
    const toggleBtn = document.getElementById(meta.toggleId);
    if (toggleBtn) {
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        ensureFxAudioReady();
        const ctrl = getAudioFxGlobal(meta.global);
        const next = !toggleBtn.classList.contains('active');
        if (ctrl && typeof ctrl.setEnabled === 'function') ctrl.setEnabled(next);
        syncAudioFxOnly();
      });
    }
  });
  document.querySelectorAll('.fx-tune-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openFxTunePanel(btn.dataset.fxTune);
    });
  });
  document.querySelectorAll('.fx-card').forEach(wireFxCardDrag);

  // Skip Silence toggle inside Audio FX Playback & Dynamics block
  const skipSilenceFxToggle = document.getElementById('toggle-skip-silence');
  if (skipSilenceFxToggle) {
    skipSilenceFxToggle.addEventListener('click', () => {
      const next = !skipSilenceFxToggle.classList.contains('active');
      try { localStorage.setItem('eclipse_skip_silence_enabled', next ? '1' : '0'); } catch (_) {}
      if (typeof window !== 'undefined' && window._eclipseSkipSilenceDetector && typeof window._eclipseSkipSilenceDetector.setEnabled === 'function') {
        window._eclipseSkipSilenceDetector.setEnabled(next);
      }
      syncSkipSilenceUiState();
      if (typeof showToast === 'function') {
        showToast(next ? 'Skip silences enabled' : 'Skip silences disabled', 'info');
      }
    });
  }

  // Shared Detail Editor buttons
  const advBypass = document.getElementById('fx-adv-bypass');
  if (advBypass) {
    advBypass.addEventListener('click', () => {
      if (!activeFxTuneId || !FX_META[activeFxTuneId]) return;
      ensureFxAudioReady();
      const ctrl = getAudioFxGlobal(FX_META[activeFxTuneId].global);
      const curEnabled = Boolean(ctrl && (typeof ctrl.getState === 'function' ? ctrl.getState().enabled : (typeof ctrl.isEnabled === 'function' && ctrl.isEnabled())));
      if (ctrl && typeof ctrl.setEnabled === 'function') ctrl.setEnabled(!curEnabled);
      syncAudioFxOnly();
    });
  }
  const advReset = document.getElementById('fx-adv-reset');
  if (advReset) {
    advReset.addEventListener('click', () => {
      if (!activeFxTuneId || !FX_META[activeFxTuneId]) return;
      const ctrl = getAudioFxGlobal(FX_META[activeFxTuneId].global);
      if (ctrl && typeof ctrl.reset === 'function') ctrl.reset();
      syncAudioFxOnly();
    });
  }
  const advClose = document.getElementById('fx-adv-close');
  if (advClose) {
    advClose.addEventListener('click', () => {
      activeFxTuneId = null;
      syncAdvancedPanelHeader();
    });
  }

  // ReplayGain
  document.querySelectorAll('#replaygain-mode-group [data-rg-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ensureFxAudioReady();
      const rg = getAudioFxGlobal('EclipseReplayGain');
      const track = (typeof window !== 'undefined' && window._eclipseCurrentTrack) || null;
      if (rg && typeof rg.setMode === 'function') rg.setMode(btn.dataset.rgMode, track);
      syncReplayGainUi();
    });
  });

  // Live ReplayGain readout refresh on track change
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !window._eclipseFxTrackListenerBound) {
    window._eclipseFxTrackListenerBound = true;
    window.addEventListener('eclipse:track', () => {
      setTimeout(() => syncReplayGainUi(), 0);
    });
  }

  // Crossfeed
  document.querySelectorAll('#crossfeed-preset-group [data-cf-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ensureFxAudioReady();
      const cf = getAudioFxGlobal('EclipseCrossfeed');
      if (cf && typeof cf.setPreset === 'function') cf.setPreset(btn.dataset.cfPreset);
      else if (cf && typeof cf.setLevel === 'function') cf.setLevel(btn.dataset.cfPreset);
      syncAudioFxOnly();
    });
  });
  const cfSlider = document.getElementById('slider-crossfeed-level');
  if (cfSlider) {
    cfSlider.addEventListener('input', () => {
      ensureFxAudioReady();
      const level = clampFx(Number(cfSlider.value) / 100, 0, 1, 0.45);
      const cf = getAudioFxGlobal('EclipseCrossfeed');
      if (cf && typeof cf.setLevel === 'function') cf.setLevel(level);
      syncAudioFxOnly();
    });
  }

  // Tube Warmth
  const twSlider = document.getElementById('slider-tube-drive');
  if (twSlider) {
    twSlider.addEventListener('input', () => {
      ensureFxAudioReady();
      const drive = clampFx(Number(twSlider.value) / 100, 0, 1, 0.35);
      const tw = getAudioFxGlobal('EclipseTubeWarmth');
      if (tw && typeof tw.setDrive === 'function') tw.setDrive(drive);
      else if (tw && typeof tw.setParams === 'function') tw.setParams({ drive });
      syncAudioFxOnly();
    });
  }
  const twMix = document.getElementById('slider-tube-mix');
  if (twMix) {
    twMix.addEventListener('input', () => {
      ensureFxAudioReady();
      const mix = clampFx(Number(twMix.value) / 100, 0, 1, 0.35);
      const tw = getAudioFxGlobal('EclipseTubeWarmth');
      if (tw && typeof tw.setMix === 'function') tw.setMix(mix);
      else if (tw && typeof tw.setParams === 'function') tw.setParams({ mix });
      syncAudioFxOnly();
    });
  }

  // Bass Enhancer
  const beSlider = document.getElementById('slider-bass-amount');
  if (beSlider) {
    beSlider.addEventListener('input', () => {
      ensureFxAudioReady();
      const amount = clampFx(Number(beSlider.value) / 100, 0, 1, 0.35);
      const be = getAudioFxGlobal('EclipseBassEnhancer');
      if (be && typeof be.setAmount === 'function') be.setAmount(amount);
      else if (be && typeof be.setParams === 'function') be.setParams({ amount });
      syncAudioFxOnly();
    });
  }
  const beFreq = document.getElementById('slider-bass-freq');
  if (beFreq) {
    beFreq.addEventListener('input', () => {
      ensureFxAudioReady();
      const freq = clampFx(Number(beFreq.value), 40, 200, 90);
      const be = getAudioFxGlobal('EclipseBassEnhancer');
      if (be && typeof be.setFreq === 'function') be.setFreq(freq);
      else if (be && typeof be.setParams === 'function') be.setParams({ freq });
      syncAudioFxOnly();
    });
  }

  // Compressor
  const wireCompSlider = (id, setter, transform) => {
    const inp = document.getElementById(id);
    if (!inp) return;
    inp.addEventListener('input', () => {
      ensureFxAudioReady();
      const val = transform(Number(inp.value));
      const comp = getAudioFxGlobal('EclipseCompressor');
      if (comp && typeof comp[setter] === 'function') comp[setter](val);
      else if (comp && typeof comp.setParams === 'function') {
        const keyMap = { setThreshold: 'threshold', setRatio: 'ratio', setAttack: 'attack', setRelease: 'release', setKnee: 'knee', setMakeupGain: 'makeupGainDb' };
        comp.setParams({ [keyMap[setter]]: val });
      }
      syncAudioFxOnly();
    });
  };
  wireCompSlider('slider-comp-threshold', 'setThreshold', (v) => clampFx(v, -60, 0, -18));
  wireCompSlider('slider-comp-ratio', 'setRatio', (v) => clampFx(v, 1, 20, 4));
  wireCompSlider('slider-comp-attack', 'setAttack', (v) => clampFx(v, 1, 1000, 10) / 1000);
  wireCompSlider('slider-comp-release', 'setRelease', (v) => clampFx(v, 10, 1000, 150) / 1000);
  wireCompSlider('slider-comp-knee', 'setKnee', (v) => clampFx(v, 0, 40, 6));
  wireCompSlider('slider-comp-makeup', 'setMakeupGain', (v) => clampFx(v, -24, 24, 0));

  // Center Vocal Reduction
  const cvStrength = document.getElementById('slider-vocal-strength');
  if (cvStrength) {
    cvStrength.addEventListener('input', () => {
      ensureFxAudioReady();
      const strength = clampFx(Number(cvStrength.value) / 100, 0, 1, 0.7);
      const cv = getAudioFxGlobal('EclipseCenterVocal');
      if (cv && typeof cv.setStrength === 'function') cv.setStrength(strength);
      else if (cv && typeof cv.setParams === 'function') cv.setParams({ strength });
      syncAudioFxOnly();
    });
  }
  const cvLow = document.getElementById('slider-vocal-low');
  if (cvLow) {
    cvLow.addEventListener('input', () => {
      ensureFxAudioReady();
      const lowHz = clampFx(Number(cvLow.value), 80, 300, 160);
      const cv = getAudioFxGlobal('EclipseCenterVocal');
      if (cv && typeof cv.setParams === 'function') cv.setParams({ lowHz });
      syncAudioFxOnly();
    });
  }
  const cvHigh = document.getElementById('slider-vocal-high');
  if (cvHigh) {
    cvHigh.addEventListener('input', () => {
      ensureFxAudioReady();
      const highHz = clampFx(Number(cvHigh.value), 3000, 10000, 6500);
      const cv = getAudioFxGlobal('EclipseCenterVocal');
      if (cv && typeof cv.setParams === 'function') cv.setParams({ highHz });
      syncAudioFxOnly();
    });
  }

  // Play/Pause Fade
  const fadeSlider = document.getElementById('slider-fade-duration');
  if (fadeSlider) {
    fadeSlider.addEventListener('input', () => {
      const durationMs = clampFx(Number(fadeSlider.value), 0, 2000, 120);
      const fade = getAudioFxGlobal('EclipsePlayPauseFade');
      if (fade && typeof fade.setDurationMs === 'function') fade.setDurationMs(durationMs);
      else if (fade && typeof fade.setDuration === 'function') fade.setDuration(durationMs);
      syncAudioFxOnly();
    });
  }

  // Parametric EQ Controls
  const peqToggle = document.getElementById('toggle-peq-enabled');
  if (peqToggle) {
    peqToggle.addEventListener('click', () => {
      ensureFxAudioReady();
      const next = !peqToggle.classList.contains('active');
      setPeqEnabledState(next);
      syncPeqUi();
    });
  }

  const peqCurveBtn = document.getElementById('btn-peq-view-curve');
  const peqSlidersBtn = document.getElementById('btn-peq-view-sliders');
  if (peqCurveBtn) peqCurveBtn.addEventListener('click', () => { peqViewMode = 'curve'; syncPeqUi(); });
  if (peqSlidersBtn) peqSlidersBtn.addEventListener('click', () => { peqViewMode = 'sliders'; syncPeqUi(); });

  const peqPreamp = document.getElementById('slider-peq-preamp');
  if (peqPreamp) {
    peqPreamp.addEventListener('input', () => {
      ensureFxAudioReady();
      setPeqPreampState(Number(peqPreamp.value));
      syncPeqUi();
    });
  }

  const peqAddBtn = document.getElementById('btn-peq-add-band');
  if (peqAddBtn) {
    peqAddBtn.addEventListener('click', () => {
      ensureFxAudioReady();
      const cur = readPeqState();
      const freq = computeGapFreq(cur.bands);
      const newId = addPeqBandState({ type: 'PK', frequency: freq, gain: 0, q: 1.41, enabled: true });
      peqSelectedBandId = newId;
      syncPeqUi();
    });
  }

  const peqSvg = document.getElementById('peq-curve-svg');
  if (peqSvg) {
    peqSvg.addEventListener('dblclick', (e) => {
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('.peq-node')) return;
      ensureFxAudioReady();
      const pt = clientToSvgPoint(peqSvg, e.clientX, e.clientY);
      const freq = xToFreq(pt.x);
      const gain = yToDb(pt.y, peqAxisMaxDb);
      const newId = addPeqBandState({ type: 'PK', frequency: freq, gain, q: 1.41, enabled: true });
      peqSelectedBandId = newId;
      syncPeqUi();
    });
  }

  const peqReset = document.getElementById('btn-peq-reset');
  if (peqReset) {
    peqReset.addEventListener('click', () => {
      const peq = getPeqCore();
      if (peq && typeof peq.reset === 'function') peq.reset();
      else peqFallbackState = { ...peqFallbackState, enabled: false, preamp: 0, bands: [] };
      peqSelectedBandId = null;
      pushPeqToAudioEngine();
      setAutoEqStatus('No profile loaded');
      syncPeqUi();
    });
  }

  const peqTypeSel = document.getElementById('peq-band-type');
  if (peqTypeSel) {
    peqTypeSel.addEventListener('change', () => {
      if (!peqSelectedBandId) return;
      ensureFxAudioReady();
      const type = normalizePeqBandType(peqTypeSel.value);
      const patch = (type === 'HP' || type === 'LP') ? { type, gain: 0 } : { type };
      updatePeqBandState(peqSelectedBandId, patch);
      syncPeqUi();
    });
  }
  const peqBandToggle = document.getElementById('btn-peq-band-toggle');
  if (peqBandToggle) {
    peqBandToggle.addEventListener('click', () => {
      if (!peqSelectedBandId) return;
      const cur = readPeqState().bands.find((b) => b.id === peqSelectedBandId);
      if (!cur) return;
      ensureFxAudioReady();
      updatePeqBandState(peqSelectedBandId, { enabled: cur.enabled === false });
      syncPeqUi();
    });
  }
  const peqBandDelete = document.getElementById('btn-peq-band-delete');
  if (peqBandDelete) {
    peqBandDelete.addEventListener('click', () => {
      if (!peqSelectedBandId) return;
      deletePeqBandState(peqSelectedBandId);
      peqSelectedBandId = null;
      syncPeqUi();
    });
  }
  const peqBandFreq = document.getElementById('slider-peq-band-freq');
  if (peqBandFreq) {
    peqBandFreq.addEventListener('input', () => {
      if (!peqSelectedBandId) return;
      ensureFxAudioReady();
      updatePeqBandState(peqSelectedBandId, { frequency: sliderToFreq(peqBandFreq.value) });
      syncPeqUi();
    });
  }
  const peqBandGain = document.getElementById('slider-peq-band-gain');
  if (peqBandGain) {
    peqBandGain.addEventListener('input', () => {
      if (!peqSelectedBandId) return;
      ensureFxAudioReady();
      updatePeqBandState(peqSelectedBandId, { gain: Number(peqBandGain.value) });
      syncPeqUi();
    });
  }
  const peqBandQ = document.getElementById('slider-peq-band-q');
  if (peqBandQ) {
    peqBandQ.addEventListener('input', () => {
      if (!peqSelectedBandId) return;
      ensureFxAudioReady();
      updatePeqBandState(peqSelectedBandId, { q: clampFx(Number(peqBandQ.value), 0.1, 12, 1.41) });
      syncPeqUi();
    });
  }

  // PEQ Presets
  const presetSelect = document.getElementById('peq-preset-select');
  if (presetSelect) {
    presetSelect.addEventListener('change', () => {
      const name = presetSelect.value;
      if (!name) return;
      ensureFxAudioReady();
      const peq = getPeqCore();
      const all = peq && typeof peq.getPresets === 'function' ? peq.getPresets() : peqFallbackState.presets;
      const preset = Array.isArray(all) ? all.find((p) => p && p.name === name) : (all && all[name]);
      if (preset) {
        const cfg = preset.state || preset.config || preset;
        replacePeqConfig(cfg.preamp || 0, cfg.bands || [], true);
        syncPeqUi();
      }
    });
  }
  const presetSaveBtn = document.getElementById('btn-peq-preset-save');
  const presetNameInp = document.getElementById('peq-preset-name');
  if (presetSaveBtn && presetNameInp) {
    presetSaveBtn.addEventListener('click', () => {
      const name = presetNameInp.value.trim();
      if (!name) { setAutoEqStatus('Enter a preset name to save', 'error'); return; }
      const peq = getPeqCore();
      if (peq && typeof peq.savePreset === 'function') {
        peq.savePreset(name);
      } else {
        const cur = readPeqState();
        peqFallbackState.presets[name] = { preamp: cur.preamp, bands: cur.bands.map((b) => ({ ...b })) };
      }
      presetNameInp.value = '';
      renderPeqPresets();
      if (presetSelect) presetSelect.value = name;
      setAutoEqStatus(`Saved preset: ${name}`, 'ok');
    });
  }
  const presetDelBtn = document.getElementById('btn-peq-preset-delete');
  if (presetDelBtn && presetSelect) {
    presetDelBtn.addEventListener('click', () => {
      const name = presetSelect.value;
      if (!name) return;
      const peq = getPeqCore();
      if (peq && typeof peq.deletePreset === 'function') peq.deletePreset(name);
      else delete peqFallbackState.presets[name];
      presetSelect.value = '';
      renderPeqPresets();
      setAutoEqStatus(`Deleted preset: ${name}`);
    });
  }

  // AutoEQ Search + Apply + BYO Import
  const autoEqSearch = document.getElementById('autoeq-search-input');
  if (autoEqSearch) {
    autoEqSearch.addEventListener('input', () => renderAutoEqProfiles(autoEqSearch.value));
  }
  const autoEqApply = document.getElementById('btn-autoeq-apply');
  const autoEqSelect = document.getElementById('autoeq-profile-select');
  if (autoEqApply && autoEqSelect) {
    autoEqApply.addEventListener('click', () => {
      const profileId = autoEqSelect.value;
      if (!profileId) { setAutoEqStatus('Select a headphone profile first', 'error'); return; }
      const mgr = getAutoEqManager();
      if (!mgr || typeof mgr.getProfile !== 'function') { setAutoEqStatus('AutoEQ database unavailable', 'error'); return; }
      const profile = mgr.getProfile(profileId);
      if (!profile) { setAutoEqStatus('Profile not found', 'error'); return; }
      ensureFxAudioReady();
      const peq = getPeqCore();
      const cfg = typeof mgr.toPeqConfig === 'function'
        ? mgr.toPeqConfig(profile)
        : (peq && typeof peq.fromAutoEqProfile === 'function' ? peq.fromAutoEqProfile(profile) : null);
      if (!cfg || !Array.isArray(cfg.bands) || !cfg.bands.length) {
        setAutoEqStatus('Profile contained no valid EQ bands', 'error');
        return;
      }
      replacePeqConfig(cfg.preamp || 0, cfg.bands, true);
      syncPeqUi();
      setAutoEqStatus(`Applied: ${profile.name} (${cfg.bands.length} bands, ${cfg.preamp || 0} dB preamp)`, 'ok');
    });
  }

  const autoEqBtn = document.getElementById('btn-autoeq-import');
  const autoEqInput = document.getElementById('autoeq-file-input');
  if (autoEqBtn && autoEqInput) {
    autoEqBtn.addEventListener('click', () => autoEqInput.click());
    autoEqInput.addEventListener('change', async () => {
      const file = autoEqInput.files && autoEqInput.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const peq = getPeqCore();
        let parsed = null;
        if (/\.json$/i.test(file.name) || text.trim().startsWith('{') || text.trim().startsWith('[')) {
          const rawJson = JSON.parse(text);
          if (Array.isArray(rawJson)) {
            parsed = { preamp: 0, bands: rawJson, errors: [] };
          } else if (peq && typeof peq.fromAutoEqProfile === 'function') {
            parsed = { ...peq.fromAutoEqProfile(rawJson), errors: [] };
          } else if (rawJson && Array.isArray(rawJson.bands)) {
            parsed = { preamp: rawJson.preamp || 0, bands: rawJson.bands, errors: [] };
          } else {
            setAutoEqStatus(`Invalid JSON format in ${file.name}`, 'error');
            return;
          }
        } else if (peq && typeof peq.parseApoText === 'function') {
          parsed = peq.parseApoText(text);
        } else {
          setAutoEqStatus('PEQ parser unavailable', 'error');
          return;
        }
        if (!parsed || !Array.isArray(parsed.bands) || parsed.bands.length === 0) {
          const errMsg = parsed && parsed.errors && parsed.errors.length ? parsed.errors[0].message : 'No valid bands found';
          setAutoEqStatus(`Import failed: ${errMsg}`, 'error');
          return;
        }
        ensureFxAudioReady();
        replacePeqConfig(parsed.preamp || 0, parsed.bands, true);
        syncPeqUi();
        const warnCount = parsed.errors && parsed.errors.length ? ` · ${parsed.errors.length} skipped` : '';
        setAutoEqStatus(`Loaded: ${file.name} (${parsed.bands.length} bands${warnCount})`, 'ok');
      } catch (err) {
        setAutoEqStatus(`Failed to import ${file.name}: ${err && err.message ? err.message : 'parse error'}`, 'error');
      } finally {
        autoEqInput.value = '';
      }
    });
  }

  // Expose Audio FX hooks for app.js master reset, drawer lifecycle, and live summaries
  if (typeof window !== 'undefined') {
    window.resetAudioFxControls = resetAudioFxControls;
    window.syncAudioFxUiState = syncAudioFxUiState;
    window.syncSkipSilenceUiState = syncSkipSilenceUiState;
    window.syncClassicFxSummary = syncClassicFxSummary;
    window.stopCompMeterLoop = stopCompMeterLoop;
    window.ensureCompMeterLoop = ensureCompMeterLoop;
  }

  renderAutoEqProfiles('');
  syncAudioFxUiState();
}

if (typeof window !== 'undefined') {
  window.resetAudioFxControls = resetAudioFxControls;
  window.syncAudioFxUiState = syncAudioFxUiState;
  window.syncSkipSilenceUiState = syncSkipSilenceUiState;
  window.syncClassicFxSummary = syncClassicFxSummary;
  window.stopCompMeterLoop = stopCompMeterLoop;
  window.ensureCompMeterLoop = ensureCompMeterLoop;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAudioFxControls);
  } else {
    initAudioFxControls();
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    normalizeEnabled,
    resetLevelWatcher,
    initAudioContext,
    updateHqRouting,
    persistSoundSettings,
    applyHqSettings,
    applyAudioSettings,
    getAllPresets,
    renderPresets,
    updateFade,
    updatePresetsFade,
    tweenSettings,
    applyPreset,
    saveCustomPreset,
    openRenamePresetModal,
    renameCustomPreset,
    deleteCustomPreset,
    openDeletePresetConfirm,
    init10BandEqUI,
    getHueSegmentColor,
    updateHueSegments,
    buildRulerTicks,
    getSpeedPitchLinked,
    toggleSpeedPitchLink,
    setEditorSpeed,
    setEditorPitch,
    setOfflineRenderState,
    getOfflineRenderState,
    resetAudioPreset,
    toggleConnectedAudioEditor,
    reopenAudioEditor,
    importApoPresetText,
    exportApoPresetText,
    loadPerTrackConfigStore,
    savePerTrackConfigStore,
    syncAudioFxUiState,
    initAudioFxControls,
    resetAudioFxControls
  };
}
