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
  return null;
}

function setSwitchState(btn, enabled) {
  if (!btn) return;
  btn.classList.toggle('active', !!enabled);
  btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
}

function syncAudioFxUiState() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const rg = getAudioFxGlobal('EclipseReplayGain');
  const rgMode = (rg && typeof rg.getMode === 'function' ? rg.getMode() : 'off') || 'off';
  const rgLabel = document.getElementById('val-replaygain-mode');
  if (rgLabel) rgLabel.textContent = rgMode.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  document.querySelectorAll('#replaygain-mode-group [data-rg-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.rgMode === rgMode);
  });

  const cf = getAudioFxGlobal('EclipseCrossfeed');
  const cfState = cf && typeof cf.getState === 'function' ? cf.getState() : { enabled: false, preset: 'light' };
  setSwitchState(document.getElementById('toggle-crossfeed'), !!cfState.enabled);
  document.querySelectorAll('#crossfeed-preset-group [data-cf-preset]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cfPreset === (cfState.preset || 'light'));
  });

  const tw = getAudioFxGlobal('EclipseTubeWarmth');
  const twState = tw && typeof tw.getState === 'function' ? tw.getState() : { enabled: false, drive: 25 };
  setSwitchState(document.getElementById('toggle-tube-warmth'), !!twState.enabled);
  const twSlider = document.getElementById('slider-tube-drive');
  const twVal = document.getElementById('val-tube-drive');
  if (twSlider) twSlider.value = String(twState.drive ?? 25);
  if (twVal) twVal.textContent = `${Math.round(twState.drive ?? 25)}%`;

  const be = getAudioFxGlobal('EclipseBassEnhancer');
  const beState = be && typeof be.getState === 'function' ? be.getState() : { enabled: false, amount: 30 };
  setSwitchState(document.getElementById('toggle-bass-enhancer'), !!beState.enabled);
  const beSlider = document.getElementById('slider-bass-amount');
  const beVal = document.getElementById('val-bass-amount');
  if (beSlider) beSlider.value = String(beState.amount ?? 30);
  if (beVal) beVal.textContent = `${Math.round(beState.amount ?? 30)}%`;

  const comp = getAudioFxGlobal('EclipseCompressor');
  const compState = comp && typeof comp.getState === 'function' ? comp.getState() : { enabled: false, threshold: -18, ratio: 4 };
  setSwitchState(document.getElementById('toggle-compressor'), !!compState.enabled);
  const compThresh = document.getElementById('slider-comp-threshold');
  const compThreshVal = document.getElementById('val-comp-threshold');
  if (compThresh) compThresh.value = String(compState.threshold ?? -18);
  if (compThreshVal) compThreshVal.textContent = `${Math.round(compState.threshold ?? -18)} dB`;
  const compRatio = document.getElementById('slider-comp-ratio');
  const compRatioVal = document.getElementById('val-comp-ratio');
  if (compRatio) compRatio.value = String(compState.ratio ?? 4);
  if (compRatioVal) compRatioVal.textContent = `${compState.ratio ?? 4}:1`;

  const fade = getAudioFxGlobal('EclipsePlayPauseFade');
  const fadeState = fade && typeof fade.getState === 'function' ? fade.getState() : { enabled: false, durationMs: 150 };
  setSwitchState(document.getElementById('toggle-play-pause-fade'), !!fadeState.enabled);
  const fadeSlider = document.getElementById('slider-fade-duration');
  const fadeVal = document.getElementById('val-fade-duration');
  if (fadeSlider) fadeSlider.value = String(fadeState.durationMs ?? 150);
  if (fadeVal) fadeVal.textContent = `${Math.round(fadeState.durationMs ?? 150)} ms`;

  const peq = getAudioFxGlobal('EclipsePeqCore');
  const peqEnabled = peq && typeof peq.isEnabled === 'function' ? peq.isEnabled() : false;
  setSwitchState(document.getElementById('toggle-peq-enabled'), !!peqEnabled);
}

function resetAudioFxControls() {
  const rg = getAudioFxGlobal('EclipseReplayGain');
  if (rg && typeof rg.setMode === 'function') rg.setMode('off');
  const cf = getAudioFxGlobal('EclipseCrossfeed');
  if (cf && typeof cf.setEnabled === 'function') cf.setEnabled(false);
  const tw = getAudioFxGlobal('EclipseTubeWarmth');
  if (tw && typeof tw.setEnabled === 'function') tw.setEnabled(false);
  const be = getAudioFxGlobal('EclipseBassEnhancer');
  if (be && typeof be.setEnabled === 'function') be.setEnabled(false);
  const comp = getAudioFxGlobal('EclipseCompressor');
  if (comp && typeof comp.setEnabled === 'function') comp.setEnabled(false);
  const fade = getAudioFxGlobal('EclipsePlayPauseFade');
  if (fade && typeof fade.setEnabled === 'function') fade.setEnabled(false);
  const peq = getAudioFxGlobal('EclipsePeqCore');
  if (peq && typeof peq.reset === 'function') peq.reset();
  syncAudioFxUiState();
}

function initAudioFxControls() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const modal = document.getElementById('audio-settings-modal');
  if (!modal || modal.dataset.fxWired === 'true') return;
  modal.dataset.fxWired = 'true';

  document.querySelectorAll('#replaygain-mode-group [data-rg-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rg = getAudioFxGlobal('EclipseReplayGain');
      if (rg && typeof rg.setMode === 'function') rg.setMode(btn.dataset.rgMode);
      syncAudioFxUiState();
    });
  });

  const cfToggle = document.getElementById('toggle-crossfeed');
  if (cfToggle) {
    cfToggle.addEventListener('click', () => {
      const cf = getAudioFxGlobal('EclipseCrossfeed');
      const next = !cfToggle.classList.contains('active');
      if (cf && typeof cf.setEnabled === 'function') cf.setEnabled(next);
      setSwitchState(cfToggle, next);
    });
  }
  document.querySelectorAll('#crossfeed-preset-group [data-cf-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cf = getAudioFxGlobal('EclipseCrossfeed');
      if (cf && typeof cf.setPreset === 'function') cf.setPreset(btn.dataset.cfPreset);
      syncAudioFxUiState();
    });
  });

  const twToggle = document.getElementById('toggle-tube-warmth');
  if (twToggle) {
    twToggle.addEventListener('click', () => {
      const tw = getAudioFxGlobal('EclipseTubeWarmth');
      const next = !twToggle.classList.contains('active');
      if (tw && typeof tw.setEnabled === 'function') tw.setEnabled(next);
      setSwitchState(twToggle, next);
    });
  }
  const twSlider = document.getElementById('slider-tube-drive');
  if (twSlider) {
    twSlider.addEventListener('input', () => {
      const drive = Number(twSlider.value);
      const tw = getAudioFxGlobal('EclipseTubeWarmth');
      if (tw && typeof tw.setDrive === 'function') tw.setDrive(drive);
      const val = document.getElementById('val-tube-drive');
      if (val) val.textContent = `${Math.round(drive)}%`;
    });
  }

  const beToggle = document.getElementById('toggle-bass-enhancer');
  if (beToggle) {
    beToggle.addEventListener('click', () => {
      const be = getAudioFxGlobal('EclipseBassEnhancer');
      const next = !beToggle.classList.contains('active');
      if (be && typeof be.setEnabled === 'function') be.setEnabled(next);
      setSwitchState(beToggle, next);
    });
  }
  const beSlider = document.getElementById('slider-bass-amount');
  if (beSlider) {
    beSlider.addEventListener('input', () => {
      const amount = Number(beSlider.value);
      const be = getAudioFxGlobal('EclipseBassEnhancer');
      if (be && typeof be.setAmount === 'function') be.setAmount(amount);
      const val = document.getElementById('val-bass-amount');
      if (val) val.textContent = `${Math.round(amount)}%`;
    });
  }

  const compToggle = document.getElementById('toggle-compressor');
  if (compToggle) {
    compToggle.addEventListener('click', () => {
      const comp = getAudioFxGlobal('EclipseCompressor');
      const next = !compToggle.classList.contains('active');
      if (comp && typeof comp.setEnabled === 'function') comp.setEnabled(next);
      setSwitchState(compToggle, next);
    });
  }
  const compThresh = document.getElementById('slider-comp-threshold');
  if (compThresh) {
    compThresh.addEventListener('input', () => {
      const threshold = Number(compThresh.value);
      const comp = getAudioFxGlobal('EclipseCompressor');
      if (comp && typeof comp.setThreshold === 'function') comp.setThreshold(threshold);
      const val = document.getElementById('val-comp-threshold');
      if (val) val.textContent = `${Math.round(threshold)} dB`;
    });
  }
  const compRatio = document.getElementById('slider-comp-ratio');
  if (compRatio) {
    compRatio.addEventListener('input', () => {
      const ratio = Number(compRatio.value);
      const comp = getAudioFxGlobal('EclipseCompressor');
      if (comp && typeof comp.setRatio === 'function') comp.setRatio(ratio);
      const val = document.getElementById('val-comp-ratio');
      if (val) val.textContent = `${ratio}:1`;
    });
  }

  const fadeToggle = document.getElementById('toggle-play-pause-fade');
  if (fadeToggle) {
    fadeToggle.addEventListener('click', () => {
      const fade = getAudioFxGlobal('EclipsePlayPauseFade');
      const next = !fadeToggle.classList.contains('active');
      if (fade && typeof fade.setEnabled === 'function') fade.setEnabled(next);
      setSwitchState(fadeToggle, next);
    });
  }
  const fadeSlider = document.getElementById('slider-fade-duration');
  if (fadeSlider) {
    fadeSlider.addEventListener('input', () => {
      const durationMs = Number(fadeSlider.value);
      const fade = getAudioFxGlobal('EclipsePlayPauseFade');
      if (fade && typeof fade.setDuration === 'function') fade.setDuration(durationMs);
      const val = document.getElementById('val-fade-duration');
      if (val) val.textContent = `${Math.round(durationMs)} ms`;
    });
  }

  const peqToggle = document.getElementById('toggle-peq-enabled');
  if (peqToggle) {
    peqToggle.addEventListener('click', () => {
      const peq = getAudioFxGlobal('EclipsePeqCore');
      const next = !peqToggle.classList.contains('active');
      if (peq && typeof peq.setEnabled === 'function') peq.setEnabled(next);
      setSwitchState(peqToggle, next);
    });
  }

  const peqReset = document.getElementById('btn-peq-reset');
  if (peqReset) {
    peqReset.addEventListener('click', () => {
      const peq = getAudioFxGlobal('EclipsePeqCore');
      if (peq && typeof peq.reset === 'function') peq.reset();
      const status = document.getElementById('val-autoeq-status');
      if (status) status.textContent = 'No profile loaded';
      syncAudioFxUiState();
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
        const autoEq = getAudioFxGlobal('EclipseAutoEq');
        const peq = getAudioFxGlobal('EclipsePeqCore');
        if (autoEq && typeof autoEq.importProfile === 'function') {
          autoEq.importProfile(text, file.name);
        } else if (peq && typeof peq.parseApoText === 'function') {
          peq.parseApoText(text);
        }
        const status = document.getElementById('val-autoeq-status');
        if (status) status.textContent = `Loaded: ${file.name}`;
      } catch (err) {
        const status = document.getElementById('val-autoeq-status');
        if (status) status.textContent = 'Failed to import profile';
      } finally {
        autoEqInput.value = '';
      }
    });
  }

  const resetAllBtn = document.getElementById('btn-reset-audio');
  if (resetAllBtn) {
    resetAllBtn.addEventListener('click', resetAudioFxControls);
  }

  syncAudioFxUiState();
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
