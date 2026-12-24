// test/enhancer-tab-layout.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const STYLES_CSS_PATH = path.join(REPO_ROOT, 'src/renderer/styles.css');
const INDEX_HTML_PATH = path.join(REPO_ROOT, 'src/renderer/index.html');
const APP_JS_PATH = path.join(REPO_ROOT, 'src/renderer/app.js');
const EQ_EDITOR_PATH = path.join(REPO_ROOT, 'src/renderer/modules/eq-editor.js');

const stylesCss = fs.readFileSync(STYLES_CSS_PATH, 'utf8');
const indexHtml = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
const appJs = fs.readFileSync(APP_JS_PATH, 'utf8');
const eqEditorJs = fs.readFileSync(EQ_EDITOR_PATH, 'utf8');

const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source']);

// --- Minimal CSS parser (comment stripping, nested @media support) ---
function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseDeclarations(body) {
  const map = new Map();
  for (const chunk of body.split(';')) {
    const colonIdx = chunk.indexOf(':');
    if (colonIdx === -1) continue;
    const prop = chunk.slice(0, colonIdx).trim().toLowerCase();
    const val = chunk.slice(colonIdx + 1).trim().replace(/\s+/g, ' ');
    if (prop) map.set(prop, val);
  }
  return map;
}

function splitSelectors(selectorText) {
  const out = [];
  let cur = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  for (let i = 0; i < selectorText.length; i += 1) {
    const ch = selectorText[i];
    if (quote) {
      cur += ch;
      if (ch === quote && selectorText[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '(') {
      parenDepth += 1;
      cur += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      cur += ch;
    } else if (ch === '[') {
      bracketDepth += 1;
      cur += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      cur += ch;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const s = cur.trim().replace(/\s+/g, ' ');
      if (s) out.push(s);
      cur = '';
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim().replace(/\s+/g, ' ');
  if (tail) out.push(tail);
  return out;
}

function parseCssRules(rawCss) {
  const css = stripCssComments(rawCss);
  const rules = [];
  let pos = 0;
  let braceDelta = 0;

  function parseBlock(endAtCloseBrace, mediaStack) {
    while (pos < css.length) {
      while (pos < css.length && /\s/.test(css[pos])) pos += 1;
      if (pos >= css.length) break;
      if (css[pos] === '}') {
        pos += 1;
        braceDelta -= 1;
        if (endAtCloseBrace) return;
        continue;
      }
      const openIdx = css.indexOf('{', pos);
      if (openIdx === -1) break;
      const header = css.slice(pos, openIdx).trim().replace(/\s+/g, ' ');
      pos = openIdx + 1;
      braceDelta += 1;

      if (
        header.startsWith('@media') ||
        header.startsWith('@container') ||
        header.startsWith('@supports') ||
        header.startsWith('@layer') ||
        header.startsWith('@scope') ||
        header.startsWith('@starting-style')
      ) {
        parseBlock(true, [...mediaStack, header]);
      } else if (header.startsWith('@keyframes') || header.startsWith('@font-face')) {
        let depth = 1;
        while (pos < css.length && depth > 0) {
          if (css[pos] === '{') {
            depth += 1;
            braceDelta += 1;
          } else if (css[pos] === '}') {
            depth -= 1;
            braceDelta -= 1;
          }
          pos += 1;
        }
      } else {
        const closeIdx = css.indexOf('}', pos);
        if (closeIdx === -1) break;
        const body = css.slice(pos, closeIdx);
        pos = closeIdx + 1;
        braceDelta -= 1;
        rules.push({
          header,
          selectors: splitSelectors(header),
          decls: parseDeclarations(body),
          body: body.trim(),
          media: mediaStack.length ? mediaStack.join(' & ') : null,
        });
      }
    }
  }

  parseBlock(false, []);
  return { rules, braceDelta };
}

function findRules(rules, { selector, media = null }) {
  return rules.filter((r) => {
    if (media === null && r.media !== null) return false;
    if (media !== null && !(r.media && r.media.includes(media))) return false;
    return r.selectors.includes(selector);
  });
}

// --- Minimal HTML slice parser ---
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
  return (parseAttrs(attrText).class || '').split(/\s+/).filter(Boolean);
}

function extractElementByOpenRegex(html, openRegex, label) {
  const m = openRegex.exec(html);
  assert.ok(m, `Missing element: ${label}`);
  const tag = m[1].toLowerCase();
  const start = m.index;
  if (VOID_TAGS.has(tag) || m[0].endsWith('/>')) {
    return { tag, attrs: m[2], html: m[0], innerHtml: '' };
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
          html: html.slice(start, tok.index + raw.length),
          innerHtml: html.slice(innerStart, tok.index),
        };
      }
    } else if (!raw.endsWith('/>')) {
      depth += 1;
    }
  }
  throw new Error(`Unclosed <${tag}> for ${label}`);
}

function extractById(html, id) {
  const re = new RegExp(`<([a-zA-Z0-9-]+)\\b([^>]*\\bid=["']${escapeRegExp(id)}["'][^>]*)>`, 'i');
  return extractElementByOpenRegex(html, re, `#${id}`);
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

// --- Pure vertical flex-flow layout helper for Enhance cards ---
function computeEnhanceFlowLayout({
  cardSpecs,
  containerWidth,
  paddingTop = 2,
  paddingRight = 4,
  paddingBottom = 14,
  paddingLeft = 4,
  gap = 10,
  cardPaddingY = 14,
  cardPaddingX = 16,
  borderPx = 1,
}) {
  const innerWidth = Math.max(0, containerWidth - paddingLeft - paddingRight);
  const cards = [];
  let cursorY = paddingTop;

  for (let i = 0; i < cardSpecs.length; i += 1) {
    const spec = cardSpecs[i];
    const naturalHeight =
      spec.forcedHeight !== undefined
        ? spec.forcedHeight
        : spec.contentHeight + cardPaddingY * 2 + borderPx * 2;
    const rect = {
      id: spec.id,
      left: paddingLeft,
      top: cursorY,
      width: innerWidth,
      height: naturalHeight,
      right: paddingLeft + innerWidth,
      bottom: cursorY + naturalHeight,
      contentHeight: spec.contentHeight,
      contentBottom: cursorY + borderPx + cardPaddingY + spec.contentHeight,
      paddingX: cardPaddingX,
    };
    cards.push(rect);
    cursorY = rect.bottom + (i < cardSpecs.length - 1 ? gap : 0);
  }

  const totalHeight = cursorY + paddingBottom;
  return { cards, totalHeight, innerWidth };
}

function detectRectCollisions(rects, tolerancePx = 0) {
  const collisions = [];
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i];
      const b = rects[j];
      const overlapW = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapH = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (overlapW > tolerancePx && overlapH > tolerancePx) {
        collisions.push({ a: a.id, b: b.id, overlapW, overlapH });
      }
    }
  }
  return collisions;
}

const { rules: cssRules, braceDelta } = parseCssRules(stylesCss);

// =========================================================================
// 1. CSS Layout & Specificity Invariants
// =========================================================================

test('CSS: styles.css maintains balanced braces', () => {
  assert.equal(braceDelta, 0, `Expected balanced CSS braces, got delta=${braceDelta}`);
});

test('CSS: enhance panel and connected-editor override use auto-height flex flow with overflow: visible', () => {
  const requiredSelectors = [
    '.audio-panel[data-audio-panel="enhance"]',
    '.audio-menu-card.connected-editor .audio-panel[data-audio-panel="enhance"]',
  ];

  for (const sel of requiredSelectors) {
    const matches = findRules(cssRules, { selector: sel });
    assert.ok(matches.length >= 1, `Missing CSS rule for ${sel}`);
    const last = matches[matches.length - 1];
    assert.equal(last.decls.get('flex'), '0 0 auto', `${sel} must set flex: 0 0 auto`);
    assert.equal(last.decls.get('height'), 'auto', `${sel} must set height: auto`);
    assert.equal(last.decls.get('overflow'), 'visible', `${sel} must set overflow: visible`);
    assert.equal(last.decls.get('overflow-x'), undefined, `${sel} must not set overflow-x: hidden`);
    assert.equal(last.decls.get('overflow-y'), undefined, `${sel} must not override overflow-y`);
    assert.equal(last.decls.get('gap'), '10px', `${sel} must set gap: 10px`);
  }

  const activeMatches = findRules(cssRules, {
    selector: '.audio-menu-card.connected-editor .audio-panel[data-audio-panel="enhance"].active',
  });
  assert.ok(activeMatches.length >= 1, 'Missing active connected-editor enhance panel rule');
  assert.equal(activeMatches[activeMatches.length - 1].decls.get('display'), 'flex !important');
});

test('CSS: global .setting-item !important min-height/padding rules exclude direct Enhance cards', () => {
  const importantRules = cssRules.filter(
    (r) =>
      r.media === null &&
      r.selectors.some((s) => s.startsWith('.setting-item')) &&
      [...r.decls.entries()].some(([k, v]) => (k === 'min-height' || k === 'padding') && v.includes('!important'))
  );

  assert.ok(importantRules.length >= 2, 'Expected both compact (48px) and hinted (60px) global .setting-item rules');

  let saw48 = false;
  let saw60 = false;
  for (const rule of importantRules) {
    const minH = rule.decls.get('min-height') || '';
    if (minH.includes('48px')) saw48 = true;
    if (minH.includes('60px')) saw60 = true;
    for (const sel of rule.selectors) {
      assert.ok(
        sel.includes(':not(.audio-panel[data-audio-panel="enhance"] > .setting-item)'),
        `Global !important rule must exclude direct Enhance children: ${sel}`
      );
    }
  }
  assert.ok(saw48, 'Expected global .setting-item min-height: 48px !important rule');
  assert.ok(saw60, 'Expected global .setting-item min-height: 60px !important rule');
});

test('CSS: all 3 Enhancer cards share uniform non-shrinking card geometry', () => {
  const cardSelectors = [
    '.audio-panel[data-audio-panel="enhance"] > .setting-item',
    '.audio-panel[data-audio-panel="enhance"] .hq-enhancer-card',
    '.audio-panel[data-audio-panel="enhance"] .hq-enhancer-card:has(.hq-panel-wrapper.expanded)',
    '.audio-panel[data-audio-panel="enhance"] .hq-enhancer-card.is-expanded',
    '.audio-panel[data-audio-panel="enhance"] > #card-spatial-8d',
  ];

  const expectedProps = {
    flex: '0 0 auto',
    height: 'auto',
    'min-height': '0',
    padding: '14px 16px',
    'border-radius': '16px',
    overflow: 'visible',
  };

  for (const sel of cardSelectors) {
    const matches = findRules(cssRules, { selector: sel });
    assert.ok(matches.length >= 1, `Missing uniform card rule for ${sel}`);
    const decls = matches[matches.length - 1].decls;
    for (const [prop, val] of Object.entries(expectedProps)) {
      assert.equal(decls.get(prop), val, `${sel} expected ${prop}: ${val}`);
    }
  }
});

test('CSS: Enhance sliders reserve fixed 28px flex height', () => {
  const matches = findRules(cssRules, { selector: '.audio-panel[data-audio-panel="enhance"] .sl' });
  assert.ok(matches.length >= 1, 'Missing .audio-panel[data-audio-panel="enhance"] .sl rule');
  const decls = matches[matches.length - 1].decls;
  assert.equal(decls.get('flex'), '0 0 28px');
  assert.equal(decls.get('height'), '28px');
});

test('CSS: open dropdown elevates card z-index to 20 and unlocks expanded wrapper content overflow', () => {
  const elevateMatches = findRules(cssRules, {
    selector: '.audio-panel[data-audio-panel="enhance"] > .setting-item:has(.m3-dropdown.open, .m3-dropdown-menu.open)',
  });
  assert.ok(elevateMatches.length >= 1, 'Missing open-dropdown z-index stacking rule');
  const elevateDecls = elevateMatches[elevateMatches.length - 1].decls;
  assert.equal(elevateDecls.get('position'), 'relative');
  assert.equal(elevateDecls.get('z-index'), '20');

  const overflowMatches = cssRules.filter(
    (r) =>
      r.media === null &&
      r.selectors.some(
        (s) =>
          s.includes('.audio-panel[data-audio-panel="enhance"]') &&
          s.includes('.hq-panel-wrapper.expanded') &&
          s.includes(':has(.m3-dropdown.open, .m3-dropdown-menu.open)')
      )
  );
  assert.ok(overflowMatches.length >= 1, 'Missing expanded wrapper open-dropdown overflow rule');
  assert.equal(overflowMatches[overflowMatches.length - 1].decls.get('overflow'), 'visible');
});

test('CSS: collapsed .hq-panel-wrapper hides height, clipping, visibility, and pointer events', () => {
  const wrapMatches = findRules(cssRules, {
    selector: '.audio-panel[data-audio-panel="enhance"] .hq-panel-wrapper',
  });
  assert.ok(wrapMatches.length >= 1, 'Missing Enhance .hq-panel-wrapper rule');
  assert.equal(wrapMatches[wrapMatches.length - 1].decls.get('grid-template-rows'), '0fr');

  const contentMatches = findRules(cssRules, {
    selector: '.audio-panel[data-audio-panel="enhance"] .hq-panel-wrapper .hq-panel-content',
  });
  assert.ok(contentMatches.length >= 1, 'Missing Enhance .hq-panel-content rule');
  const contentDecls = contentMatches[contentMatches.length - 1].decls;
  assert.equal(contentDecls.get('overflow'), 'hidden');
  assert.equal(contentDecls.get('visibility'), 'hidden');
  assert.equal(contentDecls.get('pointer-events'), 'none');

  const expandedWrap = findRules(cssRules, {
    selector: '.audio-panel[data-audio-panel="enhance"] .hq-panel-wrapper.expanded',
  });
  assert.ok(expandedWrap.length >= 1, 'Missing Enhance .hq-panel-wrapper.expanded rule');
  assert.equal(expandedWrap[expandedWrap.length - 1].decls.get('grid-template-rows'), '1fr');
});

test('CSS: governor, paused, unfocused, hidden-window, and reduced-motion rules snap transitions and opacity', () => {
  const statePrefixes = [
    'html.eclipse-governor-paused',
    'body.unfocused',
    'body.app-paused',
    'body.hidden-window',
  ];

  for (const prefix of statePrefixes) {
    const snapRule = cssRules.find(
      (r) =>
        r.media === null &&
        r.selectors.includes(`${prefix} .audio-panel[data-audio-panel="enhance"]`) &&
        r.selectors.includes(`${prefix} .audio-panel[data-audio-panel="enhance"] .hq-panel-wrapper`) &&
        r.selectors.includes(`${prefix} #card-spatial-8d`) &&
        r.decls.get('transition') === 'none !important' &&
        r.decls.get('animation') === 'none !important'
    );
    assert.ok(snapRule, `Missing transition/animation snap rule for ${prefix}`);

    const opacityRule = cssRules.find(
      (r) =>
        r.media === null &&
        r.selectors.includes(`${prefix} .audio-panel[data-audio-panel="enhance"].active`) &&
        r.selectors.includes(`${prefix} .audio-panel[data-audio-panel="enhance"] .hq-panel-wrapper`) &&
        r.selectors.includes(`${prefix} .audio-panel[data-audio-panel="enhance"] .hq-panel-wrapper.expanded .hq-panel-content`) &&
        r.selectors.includes(`${prefix} #card-spatial-8d`) &&
        r.decls.get('opacity') === '1 !important'
    );
    assert.ok(opacityRule, `Missing opacity: 1 !important snap rule for ${prefix}`);
  }

  const reducedSnap = cssRules.find(
    (r) =>
      r.media &&
      r.media.includes('prefers-reduced-motion: reduce') &&
      r.selectors.includes('.audio-panel[data-audio-panel="enhance"]') &&
      r.selectors.includes('.audio-panel[data-audio-panel="enhance"] .hq-panel-wrapper') &&
      r.selectors.includes('#card-spatial-8d') &&
      r.decls.get('transition') === 'none !important' &&
      r.decls.get('animation') === 'none !important'
  );
  assert.ok(reducedSnap, 'Missing prefers-reduced-motion transition/animation snap rule');

  const reducedOpacity = cssRules.find(
    (r) =>
      r.media &&
      r.media.includes('prefers-reduced-motion: reduce') &&
      r.selectors.includes('.audio-panel[data-audio-panel="enhance"].active') &&
      r.selectors.includes('.audio-panel[data-audio-panel="enhance"] .hq-panel-wrapper') &&
      r.selectors.includes('.audio-panel[data-audio-panel="enhance"] .hq-panel-wrapper.expanded .hq-panel-content') &&
      r.selectors.includes('#card-spatial-8d') &&
      r.decls.get('opacity') === '1 !important'
  );
  assert.ok(reducedOpacity, 'Missing prefers-reduced-motion opacity: 1 !important rule');
});

test('CSS: :has(.effect-switch-btn):has(.sl) rules still exclude .peq-card, #card-spatial-8d, and .hq-enhancer-card', () => {
  const hasRules = cssRules.filter((r) =>
    r.selectors.some((s) => s.includes(':has(.effect-switch-btn):has(.sl)'))
  );
  assert.ok(hasRules.length >= 1, 'Expected :has(.effect-switch-btn):has(.sl) rule in styles.css');

  for (const rule of hasRules) {
    for (const sel of rule.selectors) {
      if (!sel.includes(':has(.effect-switch-btn):has(.sl)')) continue;
      assert.ok(sel.includes(':not(.peq-card)'), `Missing :not(.peq-card) on: ${sel}`);
      assert.ok(sel.includes(':not(#card-spatial-8d)'), `Missing :not(#card-spatial-8d) on: ${sel}`);
      assert.ok(sel.includes(':not(.hq-enhancer-card)'), `Missing :not(.hq-enhancer-card) on: ${sel}`);
    }
  }
});

// =========================================================================
// 2. HTML Markup & JS Contract Invariants
// =========================================================================

test('HTML: Enhance tab has 3 direct cards and Normalize subtitle uses <span class="setting-hint">', () => {
  const panel = extractElementByOpenRegex(
    indexHtml,
    /<(div)\b([^>]*\bdata-audio-panel=["']enhance["'][^>]*)>/i,
    'Enhance panel'
  );
  const cards = findDirectChildren(panel.innerHtml);
  assert.equal(cards.length, 3, 'Expected exactly 3 direct cards in Enhance panel');

  assert.ok(getClasses(cards[0].attrs).includes('hq-enhancer-card'), 'Card 1 must be .hq-enhancer-card');
  assert.ok(getClasses(cards[1].attrs).includes('setting-item'), 'Card 2 (Normalize) must be .setting-item');
  assert.equal(parseAttrs(cards[2].attrs).id, 'card-spatial-8d', 'Card 3 must be #card-spatial-8d');

  assert.match(
    cards[1].innerHtml,
    /<span\s+class="setting-hint">[^<]*Keeps loudness similar between tracks[^<]*<\/span>/,
    'Normalize subtitle must use <span class="setting-hint"> without inline styles'
  );
  assert.match(
    cards[2].innerHtml,
    /<span\s+class="setting-hint">[^<]*360-degree binaural orbit panning[^<]*<\/span>/,
    '8D Spatial subtitle must keep <span class="setting-hint">'
  );
});

test('HTML: existing Enhancer control IDs, slider bounds, and default values remain intact', () => {
  const hqToggle = extractById(indexHtml, 'toggle-hq-audio');
  assert.ok(getClasses(hqToggle.attrs).includes('effect-switch-btn'));

  const hqDropdown = extractById(indexHtml, 'hq-engine-dropdown');
  assert.ok(getClasses(hqDropdown.attrs).includes('m3-dropdown'));
  assert.match(hqDropdown.innerHtml, /id="hq-engine-trigger"/);
  assert.match(hqDropdown.innerHtml, /id="hq-engine-label"/);
  assert.match(hqDropdown.innerHtml, /id="hq-engine-menu"/);

  for (const sliderId of ['slider-hq-vocal', 'slider-hq-air', 'slider-hq-bass']) {
    const attrs = parseAttrs(extractById(indexHtml, sliderId).attrs);
    assert.equal(attrs.type, 'range', `${sliderId} must be type=range`);
    assert.equal(attrs.min, '-50', `${sliderId} min must be -50`);
    assert.equal(attrs.max, '50', `${sliderId} max must be 50`);
    assert.equal(attrs.step, '1', `${sliderId} step must be 1`);
    assert.equal(attrs.value, '0', `${sliderId} default value must be 0`);
  }

  const normToggle = extractById(indexHtml, 'toggle-normalize');
  assert.ok(getClasses(normToggle.attrs).includes('effect-switch-btn'));

  const spatialCard = extractById(indexHtml, 'card-spatial-8d');
  assert.ok(getClasses(spatialCard.attrs).includes('setting-item'));

  const spatialToggle = extractById(indexHtml, 'toggle-spatial-8d');
  assert.ok(getClasses(spatialToggle.attrs).includes('effect-switch-btn'));

  const speedAttrs = parseAttrs(extractById(indexHtml, 'slider-spatial-8d-speed').attrs);
  assert.equal(speedAttrs.type, 'range');
  assert.equal(speedAttrs.min, '4');
  assert.equal(speedAttrs.max, '24');
  assert.equal(speedAttrs.step, '1');
  assert.equal(speedAttrs.value, '10');
});

test('JS: app.js and eq-editor.js preserve Enhancer defaults, bounds, and localStorage keys', () => {
  assert.match(
    appJs,
    /const\s+DEFAULT_HQ_SETTINGS\s*=\s*\{\s*engine:\s*'hqmusic-3',\s*preset:\s*'studio',\s*vocal:\s*0,\s*air:\s*0,\s*bass:\s*0\s*\}/,
    'DEFAULT_HQ_SETTINGS must remain intact'
  );
  assert.ok(appJs.includes("localStorage.getItem('eclipse_hq_enabled')"), 'eclipse_hq_enabled read missing');
  assert.ok(appJs.includes("safeJson('eclipse_hq_settings', null)"), 'eclipse_hq_settings read missing');
  assert.ok(appJs.includes("localStorage.getItem('eclipse_audio_normalize')"), 'eclipse_audio_normalize read missing');
  assert.ok(appJs.includes("localStorage.setItem('eclipse_audio_normalize'"), 'eclipse_audio_normalize write missing');
  assert.ok(appJs.includes("localStorage.getItem('eclipse_spatial_8d')"), 'eclipse_spatial_8d read missing');
  assert.ok(appJs.includes("localStorage.setItem('eclipse_spatial_8d'"), 'eclipse_spatial_8d write missing');
  assert.match(
    appJs,
    /Math\.min\(24,\s*Math\.max\(4,\s*Number\(parsed\.cycleSec\)\s*\|\|\s*10\)\)/,
    '8D spatial cycleSec clamp must stay 4..24 with fallback 10'
  );
  assert.ok(appJs.includes("hqDropdown.classList.toggle('open')"), 'HQ dropdown open toggle missing');

  assert.ok(eqEditorJs.includes("localStorage.getItem('eclipse_audio_normalize') === '1'"), 'normalizeEnabled key missing');
  assert.ok(eqEditorJs.includes("Math.max(-9, Math.min(9, -17 - levelAvgDb))"), 'normalize gain clamp missing');
  assert.ok(eqEditorJs.includes("localStorage.setItem('eclipse_hq_enabled'"), 'eclipse_hq_enabled persist missing');
  assert.ok(eqEditorJs.includes("localStorage.setItem('eclipse_hq_settings'"), 'eclipse_hq_settings persist missing');
  assert.ok(eqEditorJs.includes("el.hqPanelWrapper.classList.toggle('expanded', !!state.hqEnabled)"), 'hqPanelWrapper expanded toggle missing');
  assert.ok(eqEditorJs.includes("el.hqEnhancerCard.classList.toggle('is-expanded', !!state.hqEnabled)"), 'hqEnhancerCard is-expanded toggle missing');
});

// =========================================================================
// 3. Pure Vertical Flow Layout Math Unit Test
// =========================================================================

test('Layout math: stacked Enhance cards with gap: 10px never collide even when total height exceeds scroll viewport', () => {
  const scenarios = [
    {
      name: 'collapsed HQ, short viewport',
      viewportHeight: 240,
      cardSpecs: [
        { id: 'hq-enhancer-card', contentHeight: 32 },
        { id: 'normalize-card', contentHeight: 44 },
        { id: 'card-spatial-8d', contentHeight: 132 },
      ],
    },
    {
      name: 'expanded HQ, standard modal viewport',
      viewportHeight: 360,
      cardSpecs: [
        { id: 'hq-enhancer-card', contentHeight: 268 },
        { id: 'normalize-card', contentHeight: 44 },
        { id: 'card-spatial-8d', contentHeight: 132 },
      ],
    },
    {
      name: 'expanded HQ, narrow tall viewport',
      viewportHeight: 420,
      cardSpecs: [
        { id: 'hq-enhancer-card', contentHeight: 310 },
        { id: 'normalize-card', contentHeight: 62 },
        { id: 'card-spatial-8d', contentHeight: 148 },
      ],
    },
  ];

  for (const s of scenarios) {
    const layout = computeEnhanceFlowLayout({
      cardSpecs: s.cardSpecs,
      containerWidth: 380,
      gap: 10,
      paddingTop: 2,
      paddingBottom: 14,
      cardPaddingY: 14,
      cardPaddingX: 16,
      borderPx: 1,
    });

    assert.ok(
      layout.totalHeight > s.viewportHeight,
      `${s.name}: expected totalHeight (${layout.totalHeight}) > viewportHeight (${s.viewportHeight}) to exercise scroll overflow`
    );

    const collisions = detectRectCollisions(layout.cards, 0);
    assert.deepEqual(collisions, [], `${s.name}: cards must never intersect`);

    for (let i = 0; i < layout.cards.length; i += 1) {
      const card = layout.cards[i];
      assert.ok(card.contentBottom <= card.bottom, `${s.name}: ${card.id} content must not overflow bottom border`);
      assert.equal(card.left, 4, `${s.name}: ${card.id} left edge aligned`);
      assert.equal(card.width, 372, `${s.name}: ${card.id} width fills inner flow`);
      if (i > 0) {
        assert.equal(
          card.top - layout.cards[i - 1].bottom,
          10,
          `${s.name}: gap between ${layout.cards[i - 1].id} and ${card.id} must be exactly 10px`
        );
      }
    }
  }

  // Negative control: forcing a card height below content height with overlapping next top triggers collision detection.
  const squashed = computeEnhanceFlowLayout({
    cardSpecs: [
      { id: 'hq-enhancer-card', contentHeight: 268, forcedHeight: 48 },
      { id: 'normalize-card', contentHeight: 44 },
    ],
    containerWidth: 380,
    gap: 10,
  });
  assert.ok(
    squashed.cards[0].contentBottom > squashed.cards[0].bottom,
    'Negative control must detect content overflowing squashed card height'
  );
  const forcedOverlap = [
    { ...squashed.cards[0], bottom: squashed.cards[0].contentBottom },
    squashed.cards[1],
  ];
  assert.ok(
    detectRectCollisions(forcedOverlap, 0).length === 1,
    'Negative control must flag collision when uncontained card spills into next card'
  );
});
