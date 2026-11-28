const test = require('node:test');
const assert = require('node:assert/strict');

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      }
      if (force) set.add(c); else set.delete(c);
      return !!force;
    },
    contains: (c) => set.has(c),
    toArray: () => [...set]
  };
}

function createMockElement(tagName = 'div', id = '') {
  const listeners = new Map();
  const el = {
    tagName: String(tagName).toUpperCase(),
    id,
    className: '',
    classList: createClassList(),
    type: '',
    value: '',
    min: '',
    max: '',
    step: '',
    disabled: false,
    textContent: '',
    innerHTML: '',
    dataset: {},
    attributes: {},
    children: [],
    parentNode: null,
    get parentElement() { return this.parentNode; },
    style: {
      _props: {},
      setProperty(k, v) { this._props[k] = String(v); },
      getPropertyValue(k) { return this._props[k] || ''; }
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    appendChild(child) {
      if (child.parentNode && child.parentNode !== this) {
        child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
      }
      child.parentNode = this;
      if (!this.children.includes(child)) this.children.push(child);
      return child;
    },
    insertBefore(newNode, refNode) {
      if (newNode.parentNode) {
        newNode.parentNode.children = newNode.parentNode.children.filter((c) => c !== newNode);
      }
      newNode.parentNode = this;
      const idx = this.children.indexOf(refNode);
      if (idx === -1) this.children.push(newNode);
      else this.children.splice(idx, 0, newNode);
      return newNode;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      const list = listeners.get(evt.type) || [];
      for (const fn of list) fn(evt);
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const cls = selector.replace(/^\./, '');
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.className.split(/\s+/).includes(cls) || c.classList.contains(cls)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  };
  return el;
}

function setupEnv() {
  const storageMap = new Map();
  global.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };

  const root = createMockElement('div', 'app-root');
  const playbar = createMockElement('div', 'playbar');
  const modal = createMockElement('div', 'audio-settings-modal');
  modal.classList.add('hidden');
  const card = createMockElement('div');
  card.className = 'settings-card audio-menu-card';
  card.classList.add('settings-card', 'audio-menu-card');
  modal.appendChild(card);
  root.appendChild(modal);
  root.appendChild(playbar);

  const btnOpenSettings = createMockElement('button', 'btn-open-settings');
  const btnLinkSpeedPitch = createMockElement('button', 'btn-link-speed-pitch');
  const btnOfflineRender = createMockElement('button', 'btn-offline-render');
  const offlineRenderStatus = createMockElement('span', 'offline-render-status');
  const sliderSpeed = createMockElement('input', 'slider-speed');
  const valSpeed = createMockElement('span', 'val-speed');
  const sliderSpeedPitch = createMockElement('input', 'slider-speed-pitch');
  const valSpeedPitch = createMockElement('span', 'val-speed-pitch');
  const sliderPitch = createMockElement('input', 'slider-pitch');
  const valPitch = createMockElement('span', 'val-pitch');
  const eqBands = createMockElement('div', 'eq-bands');
  const btnResetEqBands = createMockElement('button', 'btn-reset-eq-bands');
  const presetsContainer = createMockElement('div', 'presets-container');

  const byId = {
    'playbar': playbar,
    'audio-settings-modal': modal,
    'btn-open-settings': btnOpenSettings,
    'btn-link-speed-pitch': btnLinkSpeedPitch,
    'btn-offline-render': btnOfflineRender,
    'offline-render-status': offlineRenderStatus,
    'slider-speed': sliderSpeed,
    'val-speed': valSpeed,
    'slider-speed-pitch': sliderSpeedPitch,
    'val-speed-pitch': valSpeedPitch,
    'slider-pitch': sliderPitch,
    'val-pitch': valPitch,
    'eq-bands': eqBands,
    'btn-reset-eq-bands': btnResetEqBands,
    'presets-container': presetsContainer
  };

  global.document = {
    getElementById: (id) => byId[id] || null,
    querySelector: (sel) => (sel === '.audio-menu-card' ? card : null),
    createElement: (tag) => createMockElement(tag)
  };
  global.window = {};
  global.escapeHtml = (s) => String(s);
  global.EQ_BAND_LABELS = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
  global.defaultPresets = [
    { id: 'p_default', name: 'Default', settings: { speed: 1.0, speedPitch: 1.0, pitch: 0, reverb: 0, distortion: 0, volume: 1.0, echo: 0, eq: { low: 0, mid: 0, high: 0 }, eqBands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] } }
  ];
  global.soundPersistenceEnabled = false;
  global.startVisualizers = () => {};
  global.syncSettingsSlidersToState = () => {};
  global.normalizePreset = (p) => p;

  global.el = {
    nativeAudio: { paused: true },
    audioSettingsModal: modal,
    btnOpenSettings,
    btnLinkSpeedPitch,
    sliderSpeed,
    valSpeed,
    sliderSpeedPitch,
    valSpeedPitch,
    sliderPitch,
    valPitch,
    eqBands,
    btnResetEqBands,
    presetsContainer
  };

  global.state = {
    isPlaying: false,
    hqEnabled: false,
    hqSettings: { engine: 'hqmusic-3', preset: 'studio', vocal: 0, air: 0, bass: 0 },
    volume: 1.0,
    isMuted: false,
    activePresetId: 'p_default',
    customPresets: [],
    audioSettings: {
      speed: 1.0,
      speedPitch: 1.0,
      pitch: 0,
      reverb: 0,
      distortion: 0,
      volume: 1.0,
      echo: 0,
      eq: { low: 0, mid: 0, high: 0 },
      eqBands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    }
  };

  global.audioEngine = {
    init: () => {},
    setHqEnabled: () => {},
    setHqSettings: () => {},
    setAudioSettings: () => {},
    setVolume: () => {},
    applySettings: () => {},
    isModified: () => false,
    getLevelDb: () => -120,
    setNormalizeGainDb: () => {}
  };

  return { byId, modal, card, playbar, root };
}

const env = setupEnv();
const eqEditor = require('../src/renderer/modules/eq-editor.js');

test('toggle speed-pitch link updates state and ARIA attributes', () => {
  eqEditor.resetAudioPreset();
  assert.equal(eqEditor.getSpeedPitchLinked(), false);

  const linked = eqEditor.toggleSpeedPitchLink();
  assert.equal(linked, true);
  assert.equal(eqEditor.getSpeedPitchLinked(), true);
  assert.equal(global.state.audioSettings.isSpeedLinkedToPitch, true);
  assert.equal(env.byId['btn-link-speed-pitch'].getAttribute('aria-pressed'), 'true');
  assert.equal(env.byId['btn-link-speed-pitch'].classList.contains('active'), true);

  const unlinked = eqEditor.toggleSpeedPitchLink(false);
  assert.equal(unlinked, false);
  assert.equal(env.byId['btn-link-speed-pitch'].getAttribute('aria-pressed'), 'false');
});

test('change speed updates independent speed when unlinked and coupled speedPitch+pitch when linked', () => {
  eqEditor.resetAudioPreset();

  eqEditor.setEditorSpeed(1.25);
  assert.equal(global.state.audioSettings.speed, 1.25);
  assert.equal(global.state.audioSettings.speedPitch, 1.0);
  assert.equal(env.byId['val-speed'].textContent, '1.25x');

  eqEditor.toggleSpeedPitchLink(true);
  eqEditor.setEditorSpeed(1.5);
  assert.equal(global.state.audioSettings.speed, 1.0);
  assert.equal(global.state.audioSettings.speedPitch, 1.5);
  assert.equal(global.state.audioSettings.pitch, 7);
  assert.equal(env.byId['val-speed-pitch'].textContent, '1.50x');
  assert.equal(env.byId['val-pitch'].textContent, '+7 st');
});

test('change pitch clamps semitones and syncs speedPitch when linked', () => {
  eqEditor.resetAudioPreset();

  eqEditor.setEditorPitch(18);
  assert.equal(global.state.audioSettings.pitch, 12);
  assert.equal(env.byId['val-pitch'].textContent, '+12 st');
  assert.equal(env.byId['slider-pitch'].getAttribute('aria-valuenow'), '12');

  eqEditor.toggleSpeedPitchLink(true);
  eqEditor.setEditorPitch(-12);
  assert.equal(global.state.audioSettings.pitch, -12);
  assert.equal(global.state.audioSettings.speedPitch, 0.5);
  assert.equal(env.byId['val-speed-pitch'].textContent, '0.50x');
});

test('offline render state transitions update button busy/disabled and status text', () => {
  const rendering = eqEditor.setOfflineRenderState('rendering', 45);
  assert.equal(rendering.status, 'rendering');
  assert.equal(rendering.progress, 45);
  assert.equal(env.byId['btn-offline-render'].disabled, true);
  assert.equal(env.byId['btn-offline-render'].getAttribute('aria-busy'), 'true');
  assert.equal(env.byId['offline-render-status'].textContent, 'Rendering 45%');

  const done = eqEditor.setOfflineRenderState('done', 100);
  assert.equal(done.status, 'done');
  assert.equal(env.byId['btn-offline-render'].disabled, false);
  assert.equal(env.byId['btn-offline-render'].getAttribute('aria-busy'), 'false');
  assert.equal(env.byId['offline-render-status'].textContent, 'Render complete');
  assert.deepEqual(eqEditor.getOfflineRenderState(), { status: 'done', progress: 100, error: null });
});

test('reset preset restores default audio settings, unlinks speed-pitch, and resets 10-band EQ', () => {
  eqEditor.init10BandEqUI();
  eqEditor.toggleSpeedPitchLink(true);
  eqEditor.setEditorSpeed(1.4);
  global.state.audioSettings.eqBands[2] = 6;
  global.state.activePresetId = null;

  const reset = eqEditor.resetAudioPreset();
  assert.equal(global.state.activePresetId, 'p_default');
  assert.equal(eqEditor.getSpeedPitchLinked(), false);
  assert.equal(reset.speed, 1.0);
  assert.equal(reset.speedPitch, 1.0);
  assert.equal(reset.pitch, 0);
  assert.deepEqual(reset.eqBands, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

  const inputs = env.byId['eq-bands'].querySelectorAll('.eq-band-range');
  assert.equal(inputs.length, 10);
  assert.equal(inputs[2].value, '0');
  assert.equal(inputs[2].getAttribute('aria-valuenow'), '0');
});

test('reopen editor closes and re-attaches connected audio editor with ARIA state', () => {
  const opened = eqEditor.toggleConnectedAudioEditor(true);
  assert.equal(opened, true);
  assert.equal(env.card.classList.contains('connected-editor'), true);
  assert.equal(env.card.getAttribute('aria-hidden'), 'false');
  assert.equal(env.byId['btn-open-settings'].getAttribute('aria-expanded'), 'true');

  const reopened = eqEditor.reopenAudioEditor();
  assert.equal(reopened, true);
  assert.equal(env.card.classList.contains('connected-editor'), true);
  assert.equal(env.card.parentNode, env.root);

  const closed = eqEditor.toggleConnectedAudioEditor(false);
  assert.equal(closed, false);
  assert.equal(env.card.classList.contains('connected-editor'), false);
  assert.equal(env.card.parentNode, env.modal);
  assert.equal(env.byId['btn-open-settings'].getAttribute('aria-expanded'), 'false');
});

test('ruler ticks and 10-band EQ keyboard reset work with ARIA metadata', () => {
  const ruler = createMockElement('div', 'speed-ruler');
  const ticks = eqEditor.buildRulerTicks(ruler, { count: 7, majorEvery: 3, min: 0.5, max: 2.0 });
  assert.equal(ticks.length, 7);
  assert.equal(ruler.getAttribute('aria-hidden'), 'true');
  assert.equal(ticks[0].className, 'eq-ruler-tick is-major');

  eqEditor.init10BandEqUI();
  const inputs = env.byId['eq-bands'].querySelectorAll('.eq-band-range');
  assert.equal(inputs[0].getAttribute('aria-label'), '32 equalizer band');
  inputs[0].dispatchEvent({ type: 'input', target: { value: '5' } });
  assert.equal(global.state.audioSettings.eqBands[0], 5);
  inputs[0].dispatchEvent({ type: 'keydown', key: '0', preventDefault() {} });
  assert.equal(global.state.audioSettings.eqBands[0], 0);
});
