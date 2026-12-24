// test/audio-fx-redesign.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..');
const INDEX_HTML_PATH = path.join(REPO_ROOT, 'src/renderer/index.html');
const STYLES_CSS_PATH = path.join(REPO_ROOT, 'src/renderer/styles.css');
const EQ_EDITOR_PATH = path.join(REPO_ROOT, 'src/renderer/modules/eq-editor.js');
const PORT_FEATURES_PATH = path.join(REPO_ROOT, 'src/renderer/modules/port-features.js');
const APP_JS_PATH = path.join(REPO_ROOT, 'src/renderer/app.js');
const STEM_UI_PATH = path.join(REPO_ROOT, 'src/renderer/modules/stem-ui.js');

const indexHtml = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
const stylesCss = fs.readFileSync(STYLES_CSS_PATH, 'utf8');
const eqEditorSrc = fs.readFileSync(EQ_EDITOR_PATH, 'utf8');
const portFeaturesSrc = fs.readFileSync(PORT_FEATURES_PATH, 'utf8');
const appJsSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
const stemUiSrc = fs.readFileSync(STEM_UI_PATH, 'utf8');

const FX_IDS = [
  'crossfeed',
  'tube-warmth',
  'bass-enhancer',
  'compressor',
  'center-vocal',
  'play-pause-fade',
];

const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source']);

// --- Minimal HTML slice parser for deterministic structural assertions ---
function extractElementById(html, id) {
  const openRe = new RegExp(`<([a-zA-Z0-9-]+)\\b([^>]*\\bid=["']${escapeRegExp(id)}["'][^>]*)>`, 'i');
  const m = openRe.exec(html);
  if (!m) return null;
  const tag = m[1].toLowerCase();
  const start = m.index;
  if (VOID_TAGS.has(tag) || m[0].endsWith('/>')) {
    return { tag, attrs: m[2], start, end: start + m[0].length, html: m[0], innerHtml: '' };
  }
  const innerStart = start + m[0].length;
  const scanRe = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
  scanRe.lastIndex = innerStart;
  let depth = 1;
  let tok;
  while ((tok = scanRe.exec(html)) !== null) {
    const raw = tok[0];
    if (raw.startsWith('</')) {
      depth -= 1;
      if (depth === 0) {
        return {
          tag,
          attrs: m[2],
          start,
          end: tok.index + raw.length,
          html: html.slice(start, tok.index + raw.length),
          innerHtml: html.slice(innerStart, tok.index),
        };
      }
    } else if (!raw.endsWith('/>')) {
      depth += 1;
    }
  }
  throw new Error(`Unclosed <${tag} id="${id}">`);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseAttrs(attrText) {
  const out = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}

function getClasses(attrText) {
  const cls = parseAttrs(attrText).class || '';
  return cls.split(/\s+/).filter(Boolean);
}

function findDirectChildren(innerHtml) {
  const children = [];
  const tagRe = /<(\/?)([a-zA-Z0-9-]+)\b([^>]*?)(\/?)>/g;
  let depth = 0;
  let current = null;
  let tok;
  while ((tok = tagRe.exec(innerHtml)) !== null) {
    const isClose = tok[1] === '/';
    const tag = tok[2].toLowerCase();
    const rawAttrs = tok[3] || '';
    const selfClose = tok[4] === '/' || VOID_TAGS.has(tag);
    if (!isClose) {
      if (depth === 0) {
        current = { tag, attrs: rawAttrs, start: tok.index, innerStart: tok.index + tok[0].length };
        if (selfClose) {
          children.push({ ...current, end: tok.index + tok[0].length, html: tok[0], innerHtml: '' });
          current = null;
        }
      }
      if (!selfClose) depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0 && current) {
        children.push({
          ...current,
          end: tok.index + tok[0].length,
          html: innerHtml.slice(current.start, tok.index + tok[0].length),
          innerHtml: innerHtml.slice(current.innerStart, tok.index),
        });
        current = null;
      }
    }
  }
  return children;
}

function findAllTags(html, tagName) {
  const out = [];
  const re = new RegExp(`<${tagName}\\b([^>]*)>`, 'gi');
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push({ raw: m[0], attrs: parseAttrs(m[1]), rawAttrs: m[1], index: m.index });
  }
  return out;
}

// --- Pairwise bounding-box collision helper ---
function findBoxCollisions(boxes, tolerancePx = 1) {
  const collisions = [];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      const aRight = a.right ?? (a.left + a.width);
      const aBottom = a.bottom ?? (a.top + a.height);
      const bRight = b.right ?? (b.left + b.width);
      const bBottom = b.bottom ?? (b.top + b.height);
      const overlapW = Math.min(aRight, bRight) - Math.max(a.left, b.left);
      const overlapH = Math.min(aBottom, bBottom) - Math.max(a.top, b.top);
      if (overlapW > tolerancePx && overlapH > tolerancePx) {
        collisions.push({
          a: a.id,
          b: b.id,
          overlapW: Number(overlapW.toFixed(3)),
          overlapH: Number(overlapH.toFixed(3)),
          overlapArea: Number((overlapW * overlapH).toFixed(3)),
        });
      }
    }
  }
  return collisions;
}

// --- Lightweight DOM & VM harness for real port-features.js + eq-editor.js execution ---
function createClassList(initial = []) {
  const set = new Set(initial.filter(Boolean));
  return {
    add: (...cls) => cls.forEach((c) => { if (c) set.add(c); }),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    contains: (c) => set.has(c),
    toArray: () => [...set],
  };
}

function camelToKebab(str) {
  return String(str).replace(/([A-Z])/g, '-$1').toLowerCase();
}

function kebabToCamel(str) {
  return String(str).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function matchesSimplePart(el, part) {
  if (!el || el.tagName === undefined) return false;
  let rest = part.trim();
  if (!rest) return false;

  const tagMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(rest);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest.startsWith('#')) {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith('.')) {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith('[')) {
      const m = /^\[([a-zA-Z0-9_:-]+)(?:=["']?([^\]"']*)["']?)?\]/.exec(rest);
      if (!m) return false;
      const val = el.getAttribute(m[1]);
      if (val === null) return false;
      if (m[2] !== undefined && val !== m[2]) return false;
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  const parts = String(selector).trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (!matchesSimplePart(el, parts[parts.length - 1])) return false;
  let cur = el.parentNode;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    let found = false;
    while (cur) {
      if (matchesSimplePart(cur, parts[i])) {
        found = true;
        cur = cur.parentNode;
        break;
      }
      cur = cur.parentNode;
    }
    if (!found) return false;
  }
  return true;
}

function createMockElement(tagName = 'div', attrs = {}, registry = null) {
  const listeners = new Map();
  let _innerHtml = '';
  let _innerHtmlWrites = 0;
  let _className = '';
  const _attrs = {};
  const _dataset = {};
  const _classList = createClassList();
  const _props = {};

  const el = {
    tagName: String(tagName).toUpperCase(),
    id: '',
    type: '',
    value: '',
    min: '',
    max: '',
    step: '',
    disabled: false,
    textContent: '',
    children: [],
    parentNode: null,
    scrollIntoViewCalls: 0,
    capturedPointers: [],
    releasedPointers: [],
    get parentElement() { return this.parentNode; },
    get className() { return _className; },
    set className(v) {
      _className = String(v || '');
      const next = _className.split(/\s+/).filter(Boolean);
      const prev = _classList.toArray();
      prev.forEach((c) => _classList.remove(c));
      next.forEach((c) => _classList.add(c));
      _attrs.class = _className;
    },
    classList: {
      add: (...cls) => { _classList.add(...cls); _className = _classList.toArray().join(' '); _attrs.class = _className; },
      remove: (...cls) => { _classList.remove(...cls); _className = _classList.toArray().join(' '); _attrs.class = _className; },
      toggle: (c, force) => {
        const res = _classList.toggle(c, force);
        _className = _classList.toArray().join(' ');
        _attrs.class = _className;
        return res;
      },
      contains: (c) => _classList.contains(c),
      toArray: () => _classList.toArray(),
    },
    dataset: _dataset,
    style: {
      setProperty(k, v) { _props[k] = String(v); },
      getPropertyValue(k) { return _props[k] || ''; },
    },
    get innerHTML() { return _innerHtml; },
    set innerHTML(v) {
      _innerHtmlWrites += 1;
      _innerHtml = String(v || '');
      if (_innerHtml === '') {
        this.children.forEach((c) => { c.parentNode = null; });
        this.children = [];
      }
    },
    get _innerHtmlWriteCount() { return _innerHtmlWrites; },
    _resetInnerHtmlWriteCount() { _innerHtmlWrites = 0; },
    setAttribute(k, v) {
      const str = String(v);
      const lower = k.toLowerCase();
      _attrs[lower] = str;
      if (lower === 'id') {
        this.id = str;
        if (registry) registry.set(str, this);
      } else if (lower === 'class') {
        this.className = str;
      } else if (lower.startsWith('data-')) {
        _dataset[kebabToCamel(lower.slice(5))] = str;
      } else if (lower === 'value') {
        this.value = str;
      } else if (lower === 'min') {
        this.min = str;
      } else if (lower === 'max') {
        this.max = str;
      } else if (lower === 'step') {
        this.step = str;
      } else if (lower === 'type') {
        this.type = str;
      }
    },
    getAttribute(k) {
      const lower = k.toLowerCase();
      if (lower === 'class') return _className || null;
      if (lower === 'id') return this.id || null;
      if (lower.startsWith('data-')) {
        const key = kebabToCamel(lower.slice(5));
        if (Object.prototype.hasOwnProperty.call(_dataset, key)) return String(_dataset[key]);
      }
      return Object.prototype.hasOwnProperty.call(_attrs, lower) ? _attrs[lower] : null;
    },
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
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter((f) => f !== fn));
    },
    dispatchEvent(evt) {
      const event = evt || {};
      if (!event.target) event.target = this;
      if (typeof event.stopPropagation !== 'function') event.stopPropagation = () => {};
      if (typeof event.preventDefault !== 'function') event.preventDefault = () => {};
      const list = [...(listeners.get(event.type) || [])];
      for (const fn of list) fn(event);
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    cloneNode() {
      const clone = createMockElement(this.tagName, _attrs, null);
      clone.textContent = this.textContent;
      for (const c of this.children) clone.appendChild(c.cloneNode(true));
      return clone;
    },
    scrollIntoView() {
      this.scrollIntoViewCalls += 1;
    },
    setPointerCapture(pointerId) {
      this.capturedPointers.push(pointerId);
    },
    releasePointerCapture(pointerId) {
      this.releasedPointers.push(pointerId);
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 600, height: 180, right: 600, bottom: 180 };
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (matchesSelector(c, selector)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
  };

  Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
  return el;
}

function buildAudioFxDom() {
  const byId = new Map();
  const make = (tag, attrs = {}) => createMockElement(tag, attrs, byId);
  const root = make('div', { id: 'app-root' });
  const modal = make('div', { id: 'audio-settings-modal' });
  const panel = make('div', { class: 'audio-panel active', 'data-audio-panel': 'effects' });
  modal.appendChild(panel);
  root.appendChild(modal);

  // Collapsible Audio FX header + body
  const fxSection = make('section', { class: 'fx-section', id: 'fx-sound-effects-section' });
  const fxToggle = make('button', { id: 'fx-section-toggle', class: 'fx-section-header', 'aria-expanded': 'true', 'aria-controls': 'fx-section-body' });
  const fxSummary = make('span', { id: 'fx-active-summary', class: 'fx-section-summary fx-active-pill' });
  fxSummary.textContent = '0 Active';
  fxToggle.appendChild(fxSummary);
  const fxBody = make('div', { id: 'fx-section-body', class: 'fx-section-body' });
  const fxGrid = make('div', { id: 'fx-card-grid', class: 'fx-card-grid' });

  for (const fxId of FX_IDS) {
    const card = make('div', { class: 'fx-card', 'data-fx-id': fxId, role: 'group' });
    const iconWrap = make('span', { class: 'fx-card-icon' });
    iconWrap.appendChild(make('svg', { width: '15', height: '15' }));
    const sw = make('button', {
      type: 'button',
      class: 'fx-switch',
      id: `toggle-${fxId}`,
      role: 'switch',
      'aria-checked': 'false',
      'aria-pressed': 'false',
    });
    const sum = make('div', { class: 'fx-card-summary', id: `fx-sum-${fxId}` });
    const val = make('span', { class: 'fx-card-val', id: `fx-val-${fxId}` });
    val.textContent = 'Off';
    const adj = make('button', {
      type: 'button',
      class: 'fx-adjust-btn fx-tune-btn',
      'data-fx-tune': fxId,
      'aria-expanded': 'false',
      'aria-controls': 'fx-detail-editor',
    });
    card.appendChild(iconWrap);
    card.appendChild(sw);
    card.appendChild(sum);
    card.appendChild(val);
    card.appendChild(adj);
    fxGrid.appendChild(card);
  }
  fxBody.appendChild(fxGrid);

  // Single in-flow detail editor
  const detail = make('div', { id: 'fx-detail-editor', class: 'fx-detail-editor fx-advanced-panel hidden', role: 'region' });
  detail.appendChild(make('span', { id: 'fx-adv-icon', class: 'fx-adv-icon' }));
  detail.appendChild(make('span', { id: 'fx-adv-title', class: 'fx-adv-title' }));
  detail.appendChild(make('span', { id: 'fx-adv-badge', class: 'fx-badge hidden' }));
  detail.appendChild(make('p', { id: 'fx-adv-desc', class: 'fx-adv-desc' }));
  detail.appendChild(make('button', { id: 'fx-adv-bypass', class: 'fx-mini-btn', 'aria-pressed': 'true' }));
  detail.appendChild(make('button', { id: 'fx-adv-reset', class: 'fx-mini-btn' }));
  detail.appendChild(make('button', { id: 'fx-adv-close', class: 'fx-icon-close' }));

  for (const fxId of FX_IDS) {
    const pane = make('div', { class: 'fx-adv-pane hidden', 'data-fx-pane': fxId });
    detail.appendChild(pane);
  }
  // Crossfeed preset buttons + slider
  const cfGroup = make('div', { id: 'crossfeed-preset-group', class: 'fx-seg-group' });
  for (const p of ['light', 'medium', 'strong']) {
    cfGroup.appendChild(make('button', { class: `fx-seg-btn${p === 'medium' ? ' active' : ''}`, 'data-cf-preset': p }));
  }
  detail.querySelector('[data-fx-pane="crossfeed"]').appendChild(cfGroup);
  detail.appendChild(make('input', { type: 'range', id: 'slider-crossfeed-level', min: '0', max: '100', step: '1', value: '45' }));
  detail.appendChild(make('span', { id: 'val-crossfeed-level' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-tube-drive', min: '0', max: '100', step: '1', value: '35' }));
  detail.appendChild(make('span', { id: 'val-tube-drive' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-tube-mix', min: '0', max: '100', step: '1', value: '35' }));
  detail.appendChild(make('span', { id: 'val-tube-mix' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-bass-amount', min: '0', max: '100', step: '1', value: '35' }));
  detail.appendChild(make('span', { id: 'val-bass-amount' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-bass-freq', min: '40', max: '200', step: '1', value: '90' }));
  detail.appendChild(make('span', { id: 'val-bass-freq' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-comp-threshold', min: '-60', max: '0', step: '1', value: '-18' }));
  detail.appendChild(make('span', { id: 'val-comp-threshold' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-comp-ratio', min: '1', max: '20', step: '0.5', value: '4' }));
  detail.appendChild(make('span', { id: 'val-comp-ratio' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-comp-attack', min: '1', max: '1000', step: '1', value: '10' }));
  detail.appendChild(make('span', { id: 'val-comp-attack' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-comp-release', min: '10', max: '1000', step: '10', value: '150' }));
  detail.appendChild(make('span', { id: 'val-comp-release' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-comp-knee', min: '0', max: '40', step: '1', value: '6' }));
  detail.appendChild(make('span', { id: 'val-comp-knee' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-comp-makeup', min: '-24', max: '24', step: '0.5', value: '0' }));
  detail.appendChild(make('span', { id: 'val-comp-makeup' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-vocal-strength', min: '0', max: '100', step: '1', value: '70' }));
  detail.appendChild(make('span', { id: 'val-vocal-strength' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-vocal-low', min: '80', max: '300', step: '5', value: '160' }));
  detail.appendChild(make('span', { id: 'val-vocal-low' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-vocal-high', min: '3000', max: '10000', step: '100', value: '6500' }));
  detail.appendChild(make('span', { id: 'val-vocal-high' }));
  detail.appendChild(make('input', { type: 'range', id: 'slider-fade-duration', min: '0', max: '2000', step: '10', value: '120' }));
  detail.appendChild(make('span', { id: 'val-fade-duration' }));

  fxBody.appendChild(detail);
  fxSection.appendChild(fxToggle);
  fxSection.appendChild(fxBody);
  panel.appendChild(fxSection);

  // Playback & Dynamics
  const rgGroup = make('div', { id: 'replaygain-mode-group', class: 'fx-seg-group' });
  for (const m of ['off', 'track', 'album', 'track-fallback']) {
    rgGroup.appendChild(make('button', { class: `fx-seg-btn${m === 'track' ? ' active' : ''}`, 'data-rg-mode': m }));
  }
  panel.appendChild(rgGroup);
  panel.appendChild(make('span', { id: 'val-replaygain-mode' }));
  panel.appendChild(make('span', { id: 'val-replaygain-gain' }));
  panel.appendChild(make('button', { id: 'toggle-skip-silence', class: 'fx-switch', role: 'switch', 'aria-checked': 'false', 'aria-pressed': 'false' }));
  panel.appendChild(make('button', { id: 'btn-skip-silence', class: 'effect-switch-btn', 'aria-pressed': 'false' }));

  // Classic Send FX
  const classicSec = make('section', { id: 'fx-classic-section', class: 'fx-section fx-classic-section' });
  const classicToggle = make('button', { id: 'fx-classic-toggle', class: 'fx-section-header', 'aria-expanded': 'false', 'aria-controls': 'fx-classic-body' });
  classicToggle.appendChild(make('span', { id: 'fx-classic-summary', class: 'fx-section-summary' }));
  const classicBody = make('div', { id: 'fx-classic-body', class: 'fx-classic-body hidden' });
  classicSec.appendChild(classicToggle);
  classicSec.appendChild(classicBody);
  panel.appendChild(classicSec);

  // Reset button
  panel.appendChild(make('button', { id: 'btn-reset-audio', type: 'button' }));

  // PEQ SVG elements for in-place drag verification
  const peqSvg = make('svg', { id: 'peq-curve-svg' });
  const peqGrid = make('g', { id: 'peq-grid' });
  const peqCurve = make('path', { id: 'peq-curve-path' });
  const peqArea = make('path', { id: 'peq-area-path' });
  const peqBandPath = make('path', { id: 'peq-band-path' });
  const peqNodes = make('g', { id: 'peq-nodes' });
  peqSvg.appendChild(peqGrid);
  peqSvg.appendChild(peqArea);
  peqSvg.appendChild(peqBandPath);
  peqSvg.appendChild(peqCurve);
  peqSvg.appendChild(peqNodes);
  panel.appendChild(peqSvg);
  panel.appendChild(make('div', { id: 'peq-band-chips', class: 'peq-band-chips' }));
  const peqEditor = make('div', { id: 'peq-band-editor', class: 'peq-band-editor hidden' });
  peqEditor.appendChild(make('span', { id: 'peq-editor-label' }));
  peqEditor.appendChild(make('select', { id: 'peq-band-type' }));
  peqEditor.appendChild(make('button', { id: 'btn-peq-band-toggle' }));
  peqEditor.appendChild(make('input', { type: 'range', id: 'slider-peq-band-freq', min: '0', max: '1000', value: '500' }));
  peqEditor.appendChild(make('span', { id: 'val-peq-band-freq' }));
  peqEditor.appendChild(make('input', { type: 'range', id: 'slider-peq-band-gain', min: '-18', max: '18', value: '0' }));
  peqEditor.appendChild(make('span', { id: 'val-peq-band-gain' }));
  peqEditor.appendChild(make('input', { type: 'range', id: 'slider-peq-band-q', min: '0.1', max: '12', value: '1.41' }));
  peqEditor.appendChild(make('span', { id: 'val-peq-band-q' }));
  panel.appendChild(peqEditor);
  panel.appendChild(make('button', { id: 'btn-peq-add-band' }));

  return { root, modal, panel, byId, make };
}

function loadFxRuntime(storageSeed = {}) {
  const store = new Map(Object.entries(storageSeed));
  const localStorage = {
    _store: store,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); },
  };

  const dom = buildAudioFxDom();
  const winListeners = new Map();
  const engineCalls = {
    crossfeed: [],
    tubeWarmth: [],
    bassEnhancer: [],
    compressor: [],
    centerVocal: [],
    replayGainDb: [],
    peq: [],
    spatial8d: [],
  };
  const audioEngine = {
    init() {},
    setCrossfeed(s) { engineCalls.crossfeed.push({ ...s }); },
    setTubeWarmth(s) { engineCalls.tubeWarmth.push({ ...s }); },
    setBassEnhancer(s) { engineCalls.bassEnhancer.push({ ...s }); },
    setCompressor(s) { engineCalls.compressor.push({ ...s }); },
    setCenterVocalReduction(s) { engineCalls.centerVocal.push({ ...s }); },
    setReplayGainDb(db, deck) { engineCalls.replayGainDb.push({ db, deck }); },
    setParametricEq(s) { engineCalls.peq.push(JSON.parse(JSON.stringify(s))); },
    setSpatial8d(s) { engineCalls.spatial8d.push({ ...s }); },
    getCompressorReductionDb: () => 0,
    setAudioSettings() {},
    setHqEnabled() {},
    setHqSettings() {},
    setVolume() {},
    applySettings() {},
    isModified: () => false,
    getLevelDb: () => -120,
    setNormalizeGainDb() {},
  };

  const skipSilenceCalls = [];
  const windowObj = {
    localStorage,
    audioEngine,
    _eclipseSkipSilenceDetector: { setEnabled: (v) => skipSilenceCalls.push(Boolean(v)) },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!winListeners.has(type)) return;
      winListeners.set(type, winListeners.get(type).filter((f) => f !== fn));
    },
    dispatchEvent(evt) {
      const list = winListeners.get(evt && evt.type) || [];
      for (const fn of list) fn(evt);
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };

  const documentObj = {
    readyState: 'complete',
    documentElement: createMockElement('html'),
    body: createMockElement('body'),
    addEventListener() {},
    getElementById: (id) => dom.byId.get(id) || null,
    querySelector: (sel) => dom.root.querySelector(sel),
    querySelectorAll: (sel) => dom.root.querySelectorAll(sel),
    createElement: (tag) => dom.make(tag),
    createElementNS: (_ns, tag) => dom.make(tag),
  };

  const stateObj = {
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
      eqBands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    },
  };

  const peqCoreCode = fs.readFileSync(path.join(REPO_ROOT, 'src/shared/peq-core.js'), 'utf8');
  const rgCoreCode = fs.readFileSync(path.join(REPO_ROOT, 'src/shared/replaygain-core.js'), 'utf8');

  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: null,
    document: documentObj,
    localStorage,
    state: stateObj,
    audioEngine,
    el: { nativeAudio: { paused: true }, audioSettingsModal: dom.modal },
    escapeHtml: (s) => String(s),
    EQ_BAND_LABELS: ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'],
    defaultPresets: [{ id: 'p_default', name: 'Default', settings: { ...stateObj.audioSettings } }],
    soundPersistenceEnabled: false,
    startVisualizers() {},
    syncSettingsSlidersToState() {},
    normalizePreset: (p) => p,
    showToast() {},
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Map,
    Set,
    Float32Array,
    RegExp,
    Error,
    TypeError,
    Promise,
    parseFloat,
    parseInt,
    isNaN,
    isFinite,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  sandbox.globalThis = sandbox;
  windowObj.globalThis = sandbox;
  vm.createContext(sandbox);

  vm.runInContext(rgCoreCode, sandbox, { filename: 'replaygain-core.js' });
  vm.runInContext(peqCoreCode, sandbox, { filename: 'peq-core.js' });
  vm.runInContext(portFeaturesSrc, sandbox, { filename: 'port-features.js' });
  sandbox.module = { exports: {} };
  sandbox.exports = sandbox.module.exports;
  vm.runInContext(eqEditorSrc, sandbox, { filename: 'eq-editor.js' });

  return {
    window: windowObj,
    document: documentObj,
    localStorage,
    dom,
    state: stateObj,
    engineCalls,
    skipSilenceCalls,
    eqExports: sandbox.module.exports,
  };
}

// =========================================================================
// 1. DOM & Layout Invariants
// =========================================================================

test('DOM: zero .setting-item class on FX cards, ReplayGain, Skip Silence, or Classic FX rows', () => {
  const cardGrid = extractElementById(indexHtml, 'fx-card-grid');
  assert.ok(cardGrid, '#fx-card-grid must exist');
  const gridChildren = findDirectChildren(cardGrid.innerHtml);
  assert.equal(gridChildren.length, 6, 'Expected 6 FX cards in #fx-card-grid');
  for (const child of gridChildren) {
    assert.ok(!getClasses(child.attrs).includes('setting-item'), `FX card must not carry .setting-item: ${child.attrs}`);
  }

  const rgCard = extractElementById(indexHtml, 'fx-replaygain-card');
  assert.ok(rgCard, '#fx-replaygain-card must exist');
  assert.ok(!getClasses(rgCard.attrs).includes('setting-item'), '#fx-replaygain-card must not carry .setting-item');

  const skipCard = extractElementById(indexHtml, 'fx-skip-silence-card');
  assert.ok(skipCard, '#fx-skip-silence-card must exist');
  assert.ok(!getClasses(skipCard.attrs).includes('setting-item'), '#fx-skip-silence-card must not carry .setting-item');

  const classicBody = extractElementById(indexHtml, 'fx-classic-body');
  assert.ok(classicBody, '#fx-classic-body must exist');
  const classicRows = findDirectChildren(classicBody.innerHtml);
  assert.equal(classicRows.length, 3, 'Expected 3 classic FX rows');
  for (const row of classicRows) {
    assert.ok(getClasses(row.attrs).includes('fx-classic-row'));
    assert.ok(!getClasses(row.attrs).includes('setting-item'), 'Classic FX row must not carry .setting-item');
  }
});

test('DOM: zero vertical .fx-card-fill overlay; every .fx-card uses .fx-card-progress bottom bar', () => {
  const section = extractElementById(indexHtml, 'fx-sound-effects-section');
  assert.ok(section);
  assert.equal(/fx-card-fill\b/.test(section.html), false, 'Old vertical .fx-card-fill must be removed');
  assert.equal(/\.fx-card-fill\b/.test(stylesCss), false, 'Old .fx-card-fill CSS rules must be removed');

  const cardGrid = extractElementById(indexHtml, 'fx-card-grid');
  for (const card of findDirectChildren(cardGrid.innerHtml)) {
    assert.match(card.innerHtml, /class="[^"]*\bfx-card-progress\b[^"]*"/);
    assert.match(card.innerHtml, /class="[^"]*\bfx-card-progress-fill\b[^"]*"/);
  }
});

test('DOM & CSS: exactly 1 in-flow #fx-detail-editor directly below #fx-card-grid', () => {
  const matches = indexHtml.match(/id=["']fx-detail-editor["']/g) || [];
  assert.equal(matches.length, 1, 'Expected exactly 1 #fx-detail-editor in index.html');
  assert.equal(/id=["']fx-advanced-panel["']/.test(indexHtml), false, 'Legacy #fx-advanced-panel ID must not duplicate detail editor');

  const sectionBody = extractElementById(indexHtml, 'fx-section-body');
  const bodyChildren = findDirectChildren(sectionBody.innerHtml);
  assert.equal(bodyChildren.length, 2, '#fx-section-body must hold #fx-card-grid followed directly by #fx-detail-editor');
  assert.equal(parseAttrs(bodyChildren[0].attrs).id, 'fx-card-grid');
  assert.equal(parseAttrs(bodyChildren[1].attrs).id, 'fx-detail-editor');
  assert.ok(getClasses(bodyChildren[1].attrs).includes('hidden'), '#fx-detail-editor must start hidden');

  const detailRuleMatch = stylesCss.match(/\.fx-detail-editor,\s*\.fx-advanced-panel\s*\{([^}]*)\}/);
  assert.ok(detailRuleMatch, 'Expected .fx-detail-editor, .fx-advanced-panel CSS rule');
  assert.doesNotMatch(detailRuleMatch[1], /position\s*:\s*(absolute|fixed)/i, '#fx-detail-editor must remain in-flow');
});

test('DOM: all 6 FX cards have distinct switch and separate button.fx-adjust-btn with ARIA wiring', () => {
  const cardGrid = extractElementById(indexHtml, 'fx-card-grid');
  const cards = findDirectChildren(cardGrid.innerHtml);
  assert.equal(cards.length, 6);

  const seenIds = new Set();
  const seenSwitches = new Set();
  const seenAdjust = new Set();

  for (const card of cards) {
    const fxId = parseAttrs(card.attrs)['data-fx-id'];
    assert.ok(FX_IDS.includes(fxId), `Unexpected data-fx-id: ${fxId}`);
    assert.ok(!seenIds.has(fxId), `Duplicate card data-fx-id: ${fxId}`);
    seenIds.add(fxId);

    const buttons = findAllTags(card.innerHtml, 'button');
    assert.equal(buttons.length, 2, `Card ${fxId} must have exactly 2 distinct buttons (switch + Adjust)`);

    const switchBtn = buttons.find((b) => (b.attrs.class || '').split(/\s+/).includes('fx-switch'));
    const adjustBtn = buttons.find((b) => (b.attrs.class || '').split(/\s+/).includes('fx-adjust-btn'));
    assert.ok(switchBtn, `Card ${fxId} missing .fx-switch button`);
    assert.ok(adjustBtn, `Card ${fxId} missing button.fx-adjust-btn`);
    assert.notEqual(switchBtn.index, adjustBtn.index, `Card ${fxId} switch and adjust must be separate elements`);

    assert.equal(switchBtn.attrs.id, `toggle-${fxId}`);
    assert.equal(switchBtn.attrs.role, 'switch');
    assert.equal(switchBtn.attrs['aria-checked'], 'false');
    assert.equal(switchBtn.attrs['aria-pressed'], 'false');
    assert.ok(!seenSwitches.has(switchBtn.attrs.id));
    seenSwitches.add(switchBtn.attrs.id);

    assert.equal(adjustBtn.attrs['data-fx-tune'], fxId);
    assert.equal(adjustBtn.attrs['aria-expanded'], 'false');
    assert.equal(adjustBtn.attrs['aria-controls'], 'fx-detail-editor');
    assert.ok(!seenAdjust.has(adjustBtn.attrs['data-fx-tune']));
    seenAdjust.add(adjustBtn.attrs['data-fx-tune']);
  }
});

test('DOM: Skip Silence #btn-skip-silence is not hardcoded .active and #toggle-skip-silence exists in #fx-playback-utils', () => {
  const settingsBtn = findAllTags(indexHtml, 'button').find((b) => b.attrs.id === 'btn-skip-silence');
  assert.ok(settingsBtn, '#btn-skip-silence must exist');
  assert.ok(!(settingsBtn.attrs.class || '').split(/\s+/).includes('active'), '#btn-skip-silence must not hardcode .active');
  assert.equal(settingsBtn.attrs['aria-pressed'], 'false');

  const utils = extractElementById(indexHtml, 'fx-playback-utils');
  assert.ok(utils, '#fx-playback-utils must exist');
  const fxToggle = findAllTags(utils.innerHtml, 'button').find((b) => b.attrs.id === 'toggle-skip-silence');
  assert.ok(fxToggle, '#toggle-skip-silence must live inside #fx-playback-utils');
  assert.equal(fxToggle.attrs.role, 'switch');
  assert.equal(fxToggle.attrs['aria-checked'], 'false');
  assert.equal(fxToggle.attrs['aria-pressed'], 'false');
  assert.ok(!(fxToggle.attrs.class || '').split(/\s+/).includes('active'));
});

test('DOM & controller parity: ReplayGain default is track and all FX slider bounds match controllers', () => {
  const rgCard = extractElementById(indexHtml, 'fx-replaygain-card');
  assert.ok(rgCard);
  const rgModeEl = extractElementById(rgCard.innerHtml, 'val-replaygain-mode');
  assert.equal(rgModeEl.innerHtml.trim(), 'Track');
  const rgGainEl = extractElementById(rgCard.innerHtml, 'val-replaygain-gain');
  assert.equal(rgGainEl.innerHtml.trim(), 'No loudness tag');
  const rgButtons = findAllTags(extractElementById(rgCard.innerHtml, 'replaygain-mode-group').innerHtml, 'button');
  const activeRg = rgButtons.filter((b) => (b.attrs.class || '').split(/\s+/).includes('active'));
  assert.equal(activeRg.length, 1);
  assert.equal(activeRg[0].attrs['data-rg-mode'], 'track');

  assert.match(portFeaturesSrc, /return localStorage\.getItem\(RG_LEGACY_KEY\) === '0' \? 'off' : 'track'/);
  assert.match(eqEditorSrc, /if \(rg && typeof rg\.setMode === 'function'\) rg\.setMode\('track'\)/);

  const inputs = new Map(findAllTags(indexHtml, 'input').filter((i) => i.attrs.id).map((i) => [i.attrs.id, i.attrs]));
  const cfButtons = findAllTags(extractElementById(indexHtml, 'crossfeed-preset-group').innerHtml, 'button');
  const activeCf = cfButtons.filter((b) => (b.attrs.class || '').split(/\s+/).includes('active'));
  assert.equal(activeCf.length, 1);
  assert.equal(activeCf[0].attrs['data-cf-preset'], 'medium');

  // Slider bounds & defaults vs controller/DSP
  const checks = [
    ['slider-crossfeed-level', '0', '100', '1', '45'],
    ['slider-tube-drive', '0', '100', '1', '35'],
    ['slider-tube-mix', '0', '100', '1', '35'],
    ['slider-bass-amount', '0', '100', '1', '35'],
    ['slider-bass-freq', '40', '200', '1', '90'],
    ['slider-comp-threshold', '-60', '0', '1', '-18'],
    ['slider-comp-ratio', '1', '20', '0.5', '4'],
    ['slider-comp-attack', '1', '1000', '1', '10'],
    ['slider-comp-release', '10', '1000', '10', '150'],
    ['slider-comp-knee', '0', '40', '1', '6'],
    ['slider-comp-makeup', '-24', '24', '0.5', '0'],
    ['slider-vocal-strength', '0', '100', '1', '70'],
    ['slider-vocal-low', '80', '300', '5', '160'],
    ['slider-vocal-high', '3000', '10000', '100', '6500'],
    ['slider-fade-duration', '0', '2000', '10', '120'],
  ];
  for (const [id, min, max, step, val] of checks) {
    const attrs = inputs.get(id);
    assert.ok(attrs, `Missing input #${id}`);
    assert.equal(attrs.min, min, `${id} min mismatch`);
    assert.equal(attrs.max, max, `${id} max mismatch`);
    assert.equal(attrs.step, step, `${id} step mismatch`);
    assert.equal(attrs.value, val, `${id} default value mismatch`);
  }

  assert.equal(extractElementById(indexHtml, 'val-crossfeed-level').innerHtml.trim(), '45%');
  assert.equal(extractElementById(indexHtml, 'val-fade-duration').innerHtml.trim(), '120 ms');

  // eq-editor.js compressor drag & slider clamps match -60..0, 1..1000, 10..1000, -24..24
  assert.match(eqEditorSrc, /clampFx\(-clampFx\(s\.threshold \?\? -18, -60, 0, -18\) \/ 60/);
  assert.match(eqEditorSrc, /wireCompSlider\('slider-comp-attack', 'setAttack', \(v\) => clampFx\(v, 1, 1000, 10\) \/ 1000\)/);
  assert.match(eqEditorSrc, /wireCompSlider\('slider-comp-release', 'setRelease', \(v\) => clampFx\(v, 10, 1000, 150\) \/ 1000\)/);
  assert.match(eqEditorSrc, /wireCompSlider\('slider-comp-makeup', 'setMakeupGain', \(v\) => clampFx\(v, -24, 24, 0\)\)/);
  assert.match(eqEditorSrc, /clampFx\(Number\(fadeSlider\.value\), 0, 2000, 120\)/);
});

test('CSS: modal scrim, opaque card bg, fillets removed, @container breakpoints, exemptions & :has() scoping', () => {
  // Frosted dark modal scrim
  const modalBlock = stylesCss.match(/#audio-settings-modal\s*\{([^}]*)\}/);
  assert.ok(modalBlock, 'Expected #audio-settings-modal rule');
  const scrimAlpha = modalBlock[1].match(/background:\s*rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/);
  assert.ok(scrimAlpha && Number(scrimAlpha[1]) >= 0.6, 'Expected dark modal scrim alpha >= 0.6');
  assert.match(modalBlock[1], /backdrop-filter:\s*blur\(/);

  // Higher-opacity card backgrounds
  const cardBlock = stylesCss.match(/\.audio-menu-card\s*\{([^}]*)\}/);
  assert.ok(cardBlock);
  const cardAlpha = cardBlock[1].match(/background:\s*rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/);
  assert.ok(cardAlpha && Number(cardAlpha[1]) >= 0.9, 'Expected .audio-menu-card alpha >= 0.9');

  const connBlock = stylesCss.match(/\.audio-menu-card\.connected-editor\s*\{([^}]*)\}/);
  assert.ok(connBlock);
  const connAlpha = connBlock[1].match(/background:\s*rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/);
  assert.ok(connAlpha && Number(connAlpha[1]) >= 0.9, 'Expected connected-editor alpha >= 0.9');
  assert.match(connBlock[1], /overflow:\s*hidden\s*!important/);

  // Protruding -24px fillets removed
  assert.doesNotMatch(stylesCss, /\.audio-menu-card\.connected-editor::(?:before|after)\s*\{[^}]*left:\s*-24px/);
  assert.doesNotMatch(stylesCss, /\.audio-menu-card\.connected-editor::(?:before|after)\s*\{[^}]*right:\s*-24px/);
  assert.match(stylesCss, /\.audio-menu-card\.connected-editor::before,\s*\.audio-menu-card\.connected-editor::after\s*\{\s*content:\s*none\s*!important;\s*display:\s*none\s*!important;\s*\}/);

  // Container breakpoints on .audio-panel
  assert.match(stylesCss, /\.audio-panel\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*audio-panel;/);
  assert.match(stylesCss, /@container\s+audio-panel\s*\(min-width:\s*400px\)\s*\{\s*\.fx-card-grid\s*\{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/);
  assert.match(stylesCss, /@container\s+audio-panel\s*\(min-width:\s*620px\)\s*\{\s*\.fx-card-grid\s*\{\s*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/);

  // Animation exemptions for all 4 paused/unfocused states
  for (const prefix of ['html.eclipse-governor-paused', 'body.unfocused', 'body.app-paused', 'body.hidden-window']) {
    assert.ok(stylesCss.includes(`${prefix} .audio-menu-card.connected-editor:not(.connected-closing)`), `Missing exemption for ${prefix} connected-editor`);
    assert.ok(stylesCss.includes(`${prefix} #audio-settings-modal.visible`), `Missing exemption for ${prefix} modal`);
    assert.ok(stylesCss.includes(`${prefix} .audio-panel.active`), `Missing exemption for ${prefix} audio-panel`);
    assert.ok(stylesCss.includes(`${prefix} #fx-detail-editor`), `Missing exemption for ${prefix} #fx-detail-editor`);
  }

  // :has(.effect-switch-btn):has(.sl) must exclude .peq-card, #card-spatial-8d, .hq-enhancer-card
  const hasSelectors = stylesCss.match(/[^,{]*:has\(\.effect-switch-btn\):has\(\.(?:sl|pill-range)\)[^,{]*/g) || [];
  assert.ok(hasSelectors.length >= 2, 'Expected scoped :has(.effect-switch-btn) rules');
  for (const sel of hasSelectors) {
    assert.ok(sel.includes(':not(.peq-card)'), `Selector missing :not(.peq-card): ${sel.trim()}`);
    assert.ok(sel.includes(':not(#card-spatial-8d)'), `Selector missing :not(#card-spatial-8d): ${sel.trim()}`);
    assert.ok(sel.includes(':not(.hq-enhancer-card)'), `Selector missing :not(.hq-enhancer-card): ${sel.trim()}`);
  }
});

test('AI Stem Separation #stem-separation-panel remains separate and fail-closed', () => {
  const fxPanelMatch = indexHtml.match(/<div class="audio-panel" data-audio-panel="effects">([\s\S]*?)<div class="audio-panel" data-audio-panel="eq">/);
  assert.ok(fxPanelMatch);
  const topBlocks = findDirectChildren(fxPanelMatch[1]);
  const blockIdsOrClasses = topBlocks.map((b) => parseAttrs(b.attrs).id || parseAttrs(b.attrs).class);
  assert.deepEqual(blockIdsOrClasses, [
    'fx-sound-effects-section',
    'fx-playback-utils',
    'fx-classic-section',
    'fx-stem-section',
  ]);
  const stemSection = topBlocks[3];
  assert.match(stemSection.innerHtml, /id="stem-separation-panel"/);
  assert.match(stemUiSrc, /modelStatus:\s*MODEL_STATUS\.BLOCKED/);
  assert.match(stemUiSrc, /BLOCKED:\s*'BLOCKED'/);
});

// =========================================================================
// 2. State A vs State B & Runtime Logic (real VM execution)
// =========================================================================

test('Runtime Test 1: enabling 5 FX simultaneously keeps all 5 enabled with active count = 5', () => {
  const rt = loadFxRuntime();
  const five = ['bass-enhancer', 'tube-warmth', 'crossfeed', 'compressor', 'center-vocal'];
  for (const id of five) {
    rt.dom.byId.get(`toggle-${id}`).dispatchEvent({ type: 'click' });
  }

  for (const id of five) {
    const sw = rt.dom.byId.get(`toggle-${id}`);
    const card = rt.dom.panel.querySelector(`.fx-card[data-fx-id="${id}"]`);
    assert.equal(sw.classList.contains('active'), true, `${id} switch should be active`);
    assert.equal(sw.getAttribute('aria-checked'), 'true');
    assert.equal(sw.getAttribute('aria-pressed'), 'true');
    assert.equal(card.classList.contains('is-enabled'), true, `${id} card should be .is-enabled`);
  }
  assert.equal(rt.dom.byId.get('toggle-play-pause-fade').classList.contains('active'), false);
  assert.equal(rt.dom.byId.get('fx-active-summary').textContent, '5 Active');
  assert.equal(rt.dom.byId.get('fx-active-summary').classList.contains('is-active'), true);

  // Opening an editor does not alter enabled count or states
  rt.dom.panel.querySelector('[data-fx-tune="crossfeed"]').dispatchEvent({ type: 'click' });
  assert.equal(rt.dom.byId.get('fx-active-summary').textContent, '5 Active');
  assert.equal(rt.window.EclipseBassEnhancer.getState().enabled, true);
  assert.equal(rt.window.EclipseTubeWarmth.getState().enabled, true);
  assert.equal(rt.window.EclipseCrossfeed.getState().enabled, true);
  assert.equal(rt.window.EclipseCompressor.getState().enabled, true);
  assert.equal(rt.window.EclipseCenterVocal.getState().enabled, true);
});

test('Runtime Test 2: switching Adjust across cards keeps only 1 editor open and preserves enabled states & params', () => {
  const rt = loadFxRuntime();
  // Enable all 5 and customize parameters
  rt.window.EclipseBassEnhancer.setParams({ amount: 0.72, freq: 120 });
  rt.window.EclipseBassEnhancer.setEnabled(true);
  rt.window.EclipseTubeWarmth.setParams({ drive: 0.68, mix: 0.52 });
  rt.window.EclipseTubeWarmth.setEnabled(true);
  rt.window.EclipseCrossfeed.setLevel(0.65);
  rt.window.EclipseCrossfeed.setEnabled(true);
  rt.window.EclipseCompressor.setParams({ threshold: -28, ratio: 8, makeupGainDb: 5 });
  rt.window.EclipseCompressor.setEnabled(true);
  rt.window.EclipseCenterVocal.setParams({ strength: 0.55 });
  rt.window.EclipseCenterVocal.setEnabled(true);
  rt.eqExports.syncAudioFxUiState();

  const sequence = ['bass-enhancer', 'tube-warmth', 'crossfeed', 'compressor', 'bass-enhancer'];
  const expectedTitles = {
    'bass-enhancer': 'Bass Enhancer Settings',
    'tube-warmth': 'Tube Warmth Settings',
    crossfeed: 'Crossfeed Settings',
    compressor: 'Compressor Settings',
  };

  for (const fxId of sequence) {
    rt.dom.panel.querySelector(`[data-fx-tune="${fxId}"]`).dispatchEvent({ type: 'click' });
    const detail = rt.dom.byId.get('fx-detail-editor');
    assert.equal(detail.classList.contains('hidden'), false, `Detail editor should stay open for ${fxId}`);
    assert.equal(rt.dom.byId.get('fx-adv-title').textContent, expectedTitles[fxId]);

    const visiblePanes = rt.dom.panel.querySelectorAll('.fx-adv-pane').filter((p) => !p.classList.contains('hidden'));
    assert.equal(visiblePanes.length, 1);
    assert.equal(visiblePanes[0].dataset.fxPane, fxId);

    const expandedBtns = rt.dom.panel.querySelectorAll('.fx-adjust-btn').filter((b) => b.getAttribute('aria-expanded') === 'true');
    assert.equal(expandedBtns.length, 1);
    assert.equal(expandedBtns[0].dataset.fxTune, fxId);

    const tuningCards = rt.dom.panel.querySelectorAll('.fx-card').filter((c) => c.classList.contains('is-tuning'));
    assert.equal(tuningCards.length, 1);
    assert.equal(tuningCards[0].dataset.fxId, fxId);
  }

  // Verify all 5 remain enabled and params preserved
  assert.equal(rt.dom.byId.get('fx-active-summary').textContent, '5 Active');
  assert.equal(rt.window.EclipseBassEnhancer.getState().amount, 0.72);
  assert.equal(rt.window.EclipseBassEnhancer.getState().freq, 120);
  assert.equal(rt.window.EclipseTubeWarmth.getState().drive, 0.68);
  assert.equal(rt.window.EclipseTubeWarmth.getState().mix, 0.52);
  assert.equal(rt.window.EclipseCrossfeed.getState().level, 0.65);
  assert.equal(rt.window.EclipseCompressor.getState().threshold, -28);
  assert.equal(rt.window.EclipseCompressor.getState().ratio, 8);
  assert.equal(rt.window.EclipseCompressor.getState().makeupGainDb, 5);
  assert.equal(rt.window.EclipseCenterVocal.getState().strength, 0.55);
});

test('Runtime Test 3: disabling Tube Warmth while Bass Enhancer editor is open preserves Bass Enhancer & editor', () => {
  const rt = loadFxRuntime();
  rt.dom.byId.get('toggle-bass-enhancer').dispatchEvent({ type: 'click' });
  rt.dom.byId.get('toggle-tube-warmth').dispatchEvent({ type: 'click' });
  rt.dom.panel.querySelector('[data-fx-tune="bass-enhancer"]').dispatchEvent({ type: 'click' });

  assert.equal(rt.dom.byId.get('fx-active-summary').textContent, '2 Active');
  assert.equal(rt.dom.byId.get('fx-detail-editor').classList.contains('hidden'), false);
  assert.equal(rt.dom.byId.get('fx-adv-title').textContent, 'Bass Enhancer Settings');

  rt.dom.byId.get('toggle-tube-warmth').dispatchEvent({ type: 'click' });
  assert.equal(rt.window.EclipseTubeWarmth.getState().enabled, false);
  assert.equal(rt.window.EclipseBassEnhancer.getState().enabled, true);
  assert.equal(rt.dom.byId.get('fx-active-summary').textContent, '1 Active');
  assert.equal(rt.dom.byId.get('fx-detail-editor').classList.contains('hidden'), false);
  assert.equal(rt.dom.byId.get('fx-adv-title').textContent, 'Bass Enhancer Settings');
  assert.equal(rt.dom.byId.get('fx-adv-bypass').getAttribute('aria-pressed'), 'false');
  assert.equal(rt.dom.byId.get('fx-adv-bypass').textContent, 'Active');
});

test('Runtime Test 4: close/reopen leaves DSP untouched, init is idempotent, collapse is never overwritten', () => {
  const rt = loadFxRuntime();
  rt.window.EclipseBassEnhancer.setParams({ amount: 0.6, freq: 115 });
  rt.dom.byId.get('toggle-bass-enhancer').dispatchEvent({ type: 'click' });
  rt.dom.panel.querySelector('[data-fx-tune="bass-enhancer"]').dispatchEvent({ type: 'click' });

  // Close & reopen editor
  rt.dom.byId.get('fx-adv-close').dispatchEvent({ type: 'click' });
  assert.equal(rt.dom.byId.get('fx-detail-editor').classList.contains('hidden'), true);
  assert.equal(rt.window.EclipseBassEnhancer.getState().enabled, true);
  assert.equal(rt.window.EclipseBassEnhancer.getState().amount, 0.6);
  assert.equal(rt.window.EclipseBassEnhancer.getState().freq, 115);

  rt.dom.panel.querySelector('[data-fx-tune="bass-enhancer"]').dispatchEvent({ type: 'click' });
  assert.equal(rt.dom.byId.get('fx-detail-editor').classList.contains('hidden'), false);
  assert.equal(rt.dom.byId.get('slider-bass-amount').value, '60');
  assert.equal(rt.dom.byId.get('slider-bass-freq').value, '115');

  // Calling initAudioFxControls repeatedly must not double-bind listeners
  const beforeListeners = rt.dom.byId.get('toggle-crossfeed').listenerCount('click');
  rt.eqExports.initAudioFxControls();
  rt.eqExports.initAudioFxControls();
  assert.equal(rt.dom.byId.get('toggle-crossfeed').listenerCount('click'), beforeListeners);
  rt.dom.byId.get('toggle-crossfeed').dispatchEvent({ type: 'click' });
  assert.equal(rt.window.EclipseCrossfeed.getState().enabled, true, 'Single click after re-init must toggle once');

  // Collapsing FX & Classic sections must NOT be overridden by syncAudioFxUiState()
  rt.state.audioSettings.reverb = 40;
  rt.dom.byId.get('fx-section-toggle').dispatchEvent({ type: 'click' });
  assert.equal(rt.dom.byId.get('fx-section-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(rt.dom.byId.get('fx-section-body').classList.contains('hidden'), true);
  // Classic starts collapsed; expand then collapse it back
  rt.dom.byId.get('fx-classic-toggle').dispatchEvent({ type: 'click' });
  assert.equal(rt.dom.byId.get('fx-classic-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(rt.dom.byId.get('fx-classic-body').classList.contains('hidden'), false);
  rt.dom.byId.get('fx-classic-toggle').dispatchEvent({ type: 'click' });
  assert.equal(rt.dom.byId.get('fx-classic-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(rt.dom.byId.get('fx-classic-body').classList.contains('hidden'), true);

  rt.eqExports.syncAudioFxUiState();
  assert.equal(rt.dom.byId.get('fx-section-body').classList.contains('hidden'), true, 'FX collapse must persist across sync');
  assert.equal(rt.dom.byId.get('fx-classic-body').classList.contains('hidden'), true, 'Classic collapse must persist across sync');
  assert.equal(rt.dom.byId.get('fx-classic-summary').textContent, '1 Active');
});

test('Persistence regression: disabling effects preserves all stored parameters across reload', () => {
  const rt1 = loadFxRuntime();
  rt1.window.EclipseCrossfeed.setLevel(0.78);
  rt1.window.EclipseCrossfeed.setEnabled(true);
  rt1.window.EclipseTubeWarmth.setParams({ drive: 0.82, mix: 0.64 });
  rt1.window.EclipseTubeWarmth.setEnabled(true);
  rt1.window.EclipseBassEnhancer.setParams({ amount: 0.75, freq: 130 });
  rt1.window.EclipseBassEnhancer.setEnabled(true);
  rt1.window.EclipseCompressor.setParams({ threshold: -30, ratio: 8, attack: 0.025, release: 0.3, knee: 14, makeupGainDb: 6 });
  rt1.window.EclipseCompressor.setEnabled(true);
  rt1.window.EclipseCenterVocal.setParams({ strength: 0.45, lowHz: 210, highHz: 5200 });
  rt1.window.EclipseCenterVocal.setEnabled(true);
  rt1.window.EclipsePlayPauseFade.setDurationMs(450);
  rt1.window.EclipsePlayPauseFade.setEnabled(true);
  rt1.eqExports.syncAudioFxUiState();

  // Disable all 6 via switches
  for (const id of FX_IDS) {
    rt1.dom.byId.get(`toggle-${id}`).dispatchEvent({ type: 'click' });
  }

  // Reload fresh runtime seeded from localStorage
  const seed = Object.fromEntries(rt1.localStorage._store.entries());
  const rt2 = loadFxRuntime(seed);
  assert.deepEqual({ ...rt2.window.EclipseCrossfeed.getState() }, { enabled: false, level: 0.78, preset: 'strong', cutoffHz: 700 });
  assert.deepEqual({ ...rt2.window.EclipseTubeWarmth.getState() }, { enabled: false, drive: 0.82, mix: 0.64 });
  assert.deepEqual({ ...rt2.window.EclipseBassEnhancer.getState() }, { enabled: false, amount: 0.75, freq: 130 });
  assert.deepEqual({ ...rt2.window.EclipseCompressor.getState() }, { enabled: false, threshold: -30, ratio: 8, attack: 0.025, release: 0.3, knee: 14, makeupGainDb: 6 });
  assert.deepEqual({ ...rt2.window.EclipseCenterVocal.getState() }, { enabled: false, strength: 0.45, lowHz: 210, highHz: 5200 });
  assert.deepEqual({ ...rt2.window.EclipsePlayPauseFade.getState() }, { enabled: false, durationMs: 450 });
});

test('#btn-reset-audio integration: eq-editor does not hijack dataset.fxResetBound; app.js coordinates full reset', () => {
  const rt = loadFxRuntime({ eclipse_skip_silence_enabled: '1', eclipse_spatial_8d: '{"enabled":true}' });
  assert.equal(rt.dom.byId.get('btn-reset-audio').dataset.fxResetBound, undefined, 'eq-editor.js must not set fxResetBound');
  assert.equal(rt.dom.byId.get('btn-reset-audio').listenerCount('click'), 0, 'eq-editor.js must not hijack #btn-reset-audio');
  assert.equal(typeof rt.window.resetAudioFxControls, 'function');

  // eq-editor.js reset helper restores track ReplayGain, Skip Silence off, FX off, detail closed
  rt.window.EclipseReplayGain.setMode('album');
  rt.dom.byId.get('toggle-bass-enhancer').dispatchEvent({ type: 'click' });
  rt.dom.panel.querySelector('[data-fx-tune="bass-enhancer"]').dispatchEvent({ type: 'click' });
  rt.window.resetAudioFxControls();
  assert.equal(rt.window.EclipseReplayGain.getMode(), 'track');
  assert.equal(rt.localStorage.getItem('eclipse_skip_silence_enabled'), '0');
  assert.equal(rt.skipSilenceCalls[rt.skipSilenceCalls.length - 1], false);
  assert.equal(rt.window.EclipseBassEnhancer.getState().enabled, false);
  assert.equal(rt.dom.byId.get('fx-detail-editor').classList.contains('hidden'), true);
  assert.equal(rt.dom.byId.get('fx-active-summary').textContent, '0 Active');

  // app.js uses masterResetBound and invokes both resetAudioFxControls and 8D reset + localStorage removal
  assert.doesNotMatch(appJsSrc, /btnResetAudio\.dataset\.fxResetBound/);
  assert.match(appJsSrc, /btnResetAudio\.dataset\.masterResetBound !== 'true'/);
  assert.match(appJsSrc, /localStorage\.removeItem\('eclipse_spatial_8d'\)/);
  assert.match(appJsSrc, /engine\.setSpatial8d\(\{\s*enabled:\s*false,\s*cycleSec:\s*10,\s*direction:\s*'cw'\s*\}\)/);
  assert.match(appJsSrc, /typeof window\.resetSpatial8dUi === 'function'\) window\.resetSpatial8dUi\(\)/);
  assert.match(appJsSrc, /typeof window\.resetAudioFxControls === 'function'\)\s*\{\s*window\.resetAudioFxControls\(\)/);
});

test('PEQ drag: pointermove updates dragged node attributes in-place without wiping nodesG.innerHTML', () => {
  const rt = loadFxRuntime();
  rt.window.EclipsePeqCore.addBand({ id: 'b1', type: 'PK', frequency: 500, gain: 3, q: 1.5, enabled: true });
  rt.window.EclipsePeqCore.addBand({ id: 'b2', type: 'PK', frequency: 2500, gain: -2, q: 2.0, enabled: true });
  rt.eqExports.syncAudioFxUiState();

  const nodesG = rt.dom.byId.get('peq-nodes');
  assert.equal(nodesG.children.length, 2);
  const draggedNode = nodesG.children[0];
  const circle = draggedNode.children[0];
  const label = draggedNode.children[1];
  const origCx = circle.getAttribute('cx');
  const origCy = circle.getAttribute('cy');

  nodesG._resetInnerHtmlWriteCount();
  draggedNode.dispatchEvent({ type: 'pointerdown', pointerId: 7, clientX: 220, clientY: 70 });
  assert.equal(nodesG._innerHtmlWriteCount, 0, 'pointerdown must not wipe nodesG.innerHTML');
  assert.equal(draggedNode.capturedPointers[0], 7);

  draggedNode.dispatchEvent({ type: 'pointermove', pointerId: 7, clientX: 400, clientY: 40 });
  draggedNode.dispatchEvent({ type: 'pointermove', pointerId: 7, clientX: 430, clientY: 55 });
  assert.equal(nodesG._innerHtmlWriteCount, 0, 'pointermove must update nodes in-place without wiping nodesG.innerHTML');
  assert.equal(nodesG.children[0], draggedNode, 'Dragged node identity must remain intact across pointermove');
  assert.notEqual(circle.getAttribute('cx'), origCx, 'Dragged circle cx must update in-place');
  assert.notEqual(circle.getAttribute('cy'), origCy, 'Dragged circle cy must update in-place');
  assert.equal(label.getAttribute('x'), circle.getAttribute('cx'));
  assert.equal(label.getAttribute('y'), circle.getAttribute('cy'));

  draggedNode.dispatchEvent({ type: 'pointerup', pointerId: 7 });
  assert.equal(draggedNode.releasedPointers[0], 7);
});

test('Outside-click guard in app.js preserves composedPath() protection for detached .peq-chip', () => {
  const match = appJsSrc.match(/document\.addEventListener\('click',\s*\(e\)\s*=>\s*\{\s*if \(!audioCard\?\.classList\.contains\('connected-editor'\)\) return;([\s\S]*?)\}\);/);
  assert.ok(match, 'Expected connected-editor outside-click listener in app.js');
  const body = match[1];
  assert.match(body, /e\.composedPath\(\)/);
  assert.match(body, /path\.includes\(audioCard\)/);
  assert.match(body, /path\.includes\(el\.btnOpenSettings\)/);
  assert.match(body, /e\.target\.isConnected === false/);

  // Execute the exact guard expression with detached chip vs outside click
  const audioCard = { id: 'audio-card', contains: () => false };
  const btnOpen = { id: 'btn-open-settings', contains: () => false };
  let closedCount = 0;
  const runGuard = new Function('e', 'audioCard', 'el', 'toggleConnectedAudio', body);

  const detachedChip = { className: 'peq-chip', isConnected: false };
  runGuard({ target: detachedChip, composedPath: () => [detachedChip, audioCard] }, audioCard, { btnOpenSettings: btnOpen }, () => { closedCount += 1; });
  assert.equal(closedCount, 0, 'Detached .peq-chip inside composedPath must not close drawer');

  runGuard({ target: detachedChip }, audioCard, { btnOpenSettings: btnOpen }, () => { closedCount += 1; });
  assert.equal(closedCount, 0, 'Detached target fallback must not close drawer');

  const outsideEl = { id: 'main', isConnected: true };
  runGuard({ target: outsideEl, composedPath: () => [outsideEl] }, audioCard, { btnOpenSettings: btnOpen }, () => { closedCount += 1; });
  assert.equal(closedCount, 1, 'Genuine outside click must close drawer');
});

// =========================================================================
// 3. Pairwise Bounding-Box Collision Math Helper
// =========================================================================

test('Bounding-box collision helper: adjacent = 0 area, <=1px tolerated, >1px overlap detected', () => {
  const rowAndEditor = [
    { id: 'c1', left: 0, top: 0, width: 200, height: 100 },
    { id: 'c2', left: 200, top: 0, width: 200, height: 100 }, // edge-touching right===left
    { id: 'c3', left: 400, top: 0, width: 200, height: 100 },
    { id: 'c4', left: 0, top: 100, width: 200, height: 100 }, // edge-touching bottom===top
    { id: 'c5', left: 200, top: 100, width: 200, height: 100 },
    { id: 'c6', left: 400, top: 100, width: 200, height: 100 },
    { id: 'editor', left: 0, top: 210, width: 600, height: 180 },
  ];
  assert.deepEqual(findBoxCollisions(rowAndEditor, 1), []);

  // 1.0px overlap is tolerated (strict > tolerancePx)
  const tolerated = [
    { id: 'a', left: 0, top: 0, width: 100, height: 50 },
    { id: 'b', left: 99, top: 49, width: 100, height: 50 },
  ];
  assert.deepEqual(findBoxCollisions(tolerated, 1), []);

  // >1px overlap (2.5 x 4.0) is flagged accurately
  const overlapping = [
    { id: 'a', left: 0, top: 0, width: 100, height: 50 },
    { id: 'b', left: 97.5, top: 46, width: 100, height: 50 },
  ];
  assert.deepEqual(findBoxCollisions(overlapping, 1), [
    { a: 'a', b: 'b', overlapW: 2.5, overlapH: 4, overlapArea: 10 },
  ]);

  // Editor shifted up by 12px collides only with bottom row (c4, c5, c6)
  const shifted = rowAndEditor.map((b) => (b.id === 'editor' ? { ...b, top: 188 } : b));
  const hits = findBoxCollisions(shifted, 1);
  assert.equal(hits.length, 3);
  assert.deepEqual(hits.map((h) => [h.a, h.b, h.overlapH]), [
    ['c4', 'editor', 12],
    ['c5', 'editor', 12],
    ['c6', 'editor', 12],
  ]);
});
