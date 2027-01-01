// test/settings-shell-redesign.test.js
// Language: JavaScript (node:test) | Runtime: Node.js | Target: Eclipse PC Settings Shell Redesign | Build: npm test
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..');
const INDEX_HTML_PATH = path.join(REPO_ROOT, 'src/renderer/index.html');
const STYLES_CSS_PATH = path.join(REPO_ROOT, 'src/renderer/styles.css');
const SETTINGS_SHELL_PATH = path.join(REPO_ROOT, 'src/renderer/modules/settings-shell.js');
const SETTINGS_UI_PATH = path.join(REPO_ROOT, 'src/renderer/modules/settings-ui.js');
const HOLIDAY_JS_PATH = path.join(REPO_ROOT, 'src/renderer/features/holiday.js');

const indexHtml = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
const stylesCss = fs.readFileSync(STYLES_CSS_PATH, 'utf8');
const settingsShellJs = fs.readFileSync(SETTINGS_SHELL_PATH, 'utf8');
const settingsUiJs = fs.readFileSync(SETTINGS_UI_PATH, 'utf8');
const holidayJs = fs.readFileSync(HOLIDAY_JS_PATH, 'utf8');

const REAL_CATEGORIES = [
  'interface',
  'theme',
  'banners',
  'tracks',
  'integrations',
  'storage',
  'advanced',
  'about',
  'custom-themes',
  'plugins'
];
const ALL_CATEGORIES = ['home', ...REAL_CATEGORIES];

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function stripNonMarkup(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => {
      const openEnd = m.indexOf('>') + 1;
      const closeStart = m.lastIndexOf('<');
      return m.slice(0, openEnd) + m.slice(openEnd, closeStart).replace(/[^\n]/g, ' ') + m.slice(closeStart);
    })
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (m) => {
      const openEnd = m.indexOf('>') + 1;
      const closeStart = m.lastIndexOf('<');
      return m.slice(0, openEnd) + m.slice(openEnd, closeStart).replace(/[^\n]/g, ' ') + m.slice(closeStart);
    });
}

function parseAttributes(rawAttrs) {
  const attrs = {};
  const attrRe = /([:@\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = attrRe.exec(rawAttrs)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = val;
  }
  return attrs;
}

function parseHtmlElements(rawHtml) {
  const html = stripNonMarkup(rawHtml);
  const tagRe = /<\/?([a-zA-Z][\w-]*)\b((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>/g;
  const elements = [];
  const stack = [];
  let line = 1;
  let lastIndex = 0;
  let m;

  while ((m = tagRe.exec(html)) !== null) {
    for (let i = lastIndex; i < m.index; i += 1) {
      if (html.charCodeAt(i) === 10) line += 1;
    }
    lastIndex = m.index;

    const full = m[0];
    const tag = m[1].toLowerCase();
    const rawAttrs = m[2] || '';
    const selfClosing = m[3] === '/' || VOID_TAGS.has(tag);

    if (full.startsWith('</')) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tag === tag) {
          stack[i].endIndex = m.index + full.length;
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const attrs = parseAttributes(rawAttrs);
    const node = {
      tag,
      attrs,
      classes: new Set((attrs.class || '').split(/\s+/).filter(Boolean)),
      startIndex: m.index,
      endIndex: m.index + full.length,
      line,
      parent: stack.length ? stack[stack.length - 1] : null,
      children: []
    };
    if (node.parent) node.parent.children.push(node);
    elements.push(node);
    if (!selfClosing) stack.push(node);
  }

  return elements;
}

function hasAncestor(node, predicate) {
  let cur = node ? node.parent : null;
  while (cur) {
    if (predicate(cur)) return true;
    cur = cur.parent;
  }
  return false;
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function checkCssBraceBalance(rawCss) {
  const css = stripCssComments(rawCss);
  let depth = 0;
  let minDepth = 0;
  let quote = null;
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth < minDepth) minDepth = depth;
    }
  }
  return { depth, minDepth, unclosedQuote: quote };
}

function parseCssRules(rawCss) {
  const css = stripCssComments(rawCss);
  const rules = [];
  let pos = 0;

  function parseBlock(endAtClose, mediaStack) {
    while (pos < css.length) {
      while (pos < css.length && /\s/.test(css[pos])) pos += 1;
      if (pos >= css.length) break;
      if (css[pos] === '}') {
        pos += 1;
        if (endAtClose) return;
        continue;
      }
      const openIdx = css.indexOf('{', pos);
      if (openIdx === -1) break;
      const header = css.slice(pos, openIdx).trim().replace(/\s+/g, ' ');
      pos = openIdx + 1;

      if (/^@(?:media|container|supports|layer|scope|starting-style)\b/i.test(header)) {
        parseBlock(true, [...mediaStack, header]);
      } else if (/^@(?:keyframes|font-face)\b/i.test(header)) {
        let depth = 1;
        while (pos < css.length && depth > 0) {
          if (css[pos] === '{') depth += 1;
          else if (css[pos] === '}') depth -= 1;
          pos += 1;
        }
      } else {
        let depth = 1;
        const bodyStart = pos;
        while (pos < css.length && depth > 0) {
          if (css[pos] === '{') depth += 1;
          else if (css[pos] === '}') depth -= 1;
          pos += 1;
        }
        const body = css.slice(bodyStart, pos - 1);
        const declarations = new Map();
        for (const chunk of body.split(';')) {
          const colonIdx = chunk.indexOf(':');
          if (colonIdx === -1) continue;
          const prop = chunk.slice(0, colonIdx).trim().toLowerCase();
          const val = chunk.slice(colonIdx + 1).trim().replace(/\s+/g, ' ');
          if (prop) declarations.set(prop, val);
        }
        rules.push({ selector: header, media: mediaStack, declarations, body });
      }
    }
  }

  parseBlock(false, []);
  return rules;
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

// --- Minimal DOM implementation for VM tests ---
function createFakeClassList(initial) {
  const set = new Set((initial || '').split(/\s+/).filter(Boolean));
  return {
    add: (...names) => names.forEach((n) => n && set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (name, force) => {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains: (name) => set.has(name),
    toString: () => [...set].join(' ')
  };
}

function createFakeElement(tag, attrs = {}, text = '') {
  const el = {
    nodeType: 1,
    tagName: String(tag || 'div').toUpperCase(),
    id: attrs.id || '',
    attrs: { ...attrs },
    dataset: {},
    style: {},
    classList: createFakeClassList(attrs.class || ''),
    parentElement: null,
    children: [],
    childNodes: [],
    listeners: new Map(),
    value: attrs.value !== undefined ? String(attrs.value) : '',
    open: Boolean(attrs.open),
    scrollTop: 0,
    innerHTMLWrites: [],
    _text: text,
    get className() {
      return this.classList.toString();
    },
    set className(val) {
      this.classList = createFakeClassList(val);
    },
    get textContent() {
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map((n) => (n.nodeType === 3 ? n.data : n.textContent)).join('');
    },
    set textContent(val) {
      this.childNodes = [];
      this.children = [];
      this._text = String(val ?? '');
    },
    get innerHTML() {
      return this.innerHTMLWrites[this.innerHTMLWrites.length - 1] || '';
    },
    set innerHTML(val) {
      this.innerHTMLWrites.push(String(val));
      this._innerHtml = String(val);
    },
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    },
    appendChild(child) {
      child.parentElement = this;
      this.childNodes.push(child);
      if (child.nodeType === 1) this.children.push(child);
      return child;
    },
    remove() {
      if (!this.parentElement) return;
      const p = this.parentElement;
      p.childNodes = p.childNodes.filter((n) => n !== this);
      p.children = p.children.filter((n) => n !== this);
      this.parentElement = null;
    },
    cloneNode(deep) {
      const copy = createFakeElement(this.tagName, { ...this.attrs, id: this.id, class: this.className }, this._text);
      copy.dataset = { ...this.dataset };
      copy.value = this.value;
      if (deep) {
        for (const ch of this.childNodes) {
          if (ch.nodeType === 3) copy.appendChild({ nodeType: 3, data: ch.data, parentElement: null });
          else copy.appendChild(ch.cloneNode(true));
        }
      }
      return copy;
    },
    setAttribute(name, value) {
      const k = String(name);
      const v = String(value);
      this.attrs[k] = v;
      if (k === 'id') this.id = v;
      else if (k === 'class') this.classList = createFakeClassList(v);
      else if (k.startsWith('data-')) {
        const prop = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[prop] = v;
      }
    },
    getAttribute(name) {
      const k = String(name);
      if (k === 'class') return this.className;
      if (k === 'id') return this.id;
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    },
    removeAttribute(name) {
      delete this.attrs[String(name)];
    },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    click() {
      const list = this.listeners.get('click') || [];
      for (const fn of list) fn({ target: this, preventDefault() {}, stopPropagation() {} });
    },
    focus() {},
    scrollIntoView() {},
    matches(selectorList) {
      return splitSelectors(selectorList).some((sel) => matchesSimpleSelectorChain(this, sel));
    },
    closest(selectorList) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(selectorList)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selectorList) {
      const results = [];
      const visit = (node) => {
        for (const ch of node.children) {
          if (ch.matches(selectorList)) results.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return results;
    },
    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    }
  };

  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) {
      const prop = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      el.dataset[prop] = String(v);
    }
  }
  return el;
}

function matchesSingleCompound(el, compound) {
  let s = compound.trim();
  if (!s) return false;
  const tagMatch = s.match(/^[a-zA-Z][\w-]*/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    s = s.slice(tagMatch[0].length);
  }
  const tokenRe = /#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
  let m;
  let consumed = '';
  while ((m = tokenRe.exec(s)) !== null) {
    consumed += m[0];
    if (m[1] && el.id !== m[1]) return false;
    if (m[2] && !el.classList.contains(m[2])) return false;
    if (m[3]) {
      const attrVal = el.getAttribute(m[3]);
      if (attrVal === null) return false;
      if (m[4] !== undefined && attrVal !== m[4]) return false;
    }
  }
  return consumed.length === s.length;
}

function matchesSimpleSelectorChain(el, selector) {
  const parts = selector.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  if (!matchesSingleCompound(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    let found = false;
    while (cur && cur.nodeType === 1) {
      if (matchesSingleCompound(cur, parts[i])) {
        found = true;
        cur = cur.parentElement;
        break;
      }
      cur = cur.parentElement;
    }
    if (!found) return false;
  }
  return true;
}

function createFakeDocument() {
  const body = createFakeElement('body', {});
  const document = {
    readyState: 'complete',
    body,
    activeElement: body,
    createElement: (tag) => createFakeElement(tag),
    createElementNS: (_ns, tag) => createFakeElement(tag),
    createTextNode: (data) => ({ nodeType: 3, data: String(data), parentElement: null }),
    getElementById(id) {
      const visit = (node) => {
        if (node.id === id) return node;
        for (const ch of node.children) {
          const hit = visit(ch);
          if (hit) return hit;
        }
        return null;
      };
      return visit(body);
    },
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
    addEventListener() {}
  };
  return document;
}

function extractShowSettingsCategoryFn(source) {
  const start = source.indexOf('function showSettingsCategory(');
  assert.notEqual(start, -1, 'showSettingsCategory must exist in settings-ui.js');
  const endToken = 'window.showSettingsCategory = showSettingsCategory;';
  const end = source.indexOf(endToken, start);
  assert.notEqual(end, -1, 'window.showSettingsCategory assignment must exist');
  return source.slice(start, end + endToken.length);
}

// =========================================================================
// 1. Inventory Completeness & Zero Duplication
// =========================================================================
const htmlElements = parseHtmlElements(indexHtml);
const byId = new Map();
for (const el of htmlElements) {
  if (!el.attrs.id) continue;
  if (!byId.has(el.attrs.id)) byId.set(el.attrs.id, []);
  byId.get(el.attrs.id).push(el);
}

test('HTML: index.html has zero duplicate IDs across the entire file', () => {
  const duplicates = [];
  for (const [id, nodes] of byId.entries()) {
    if (nodes.length > 1) {
      duplicates.push(`${id} (lines ${nodes.map((n) => n.line).join(', ')})`);
    }
  }
  assert.deepEqual(duplicates, [], `Duplicate HTML IDs found: ${duplicates.join('; ')}`);
});

test('HTML: #view-settings has home plus all 10 real category sections matching #settings-nav buttons', () => {
  const view = byId.get('view-settings')?.[0];
  assert.ok(view, '#view-settings must exist');

  const nav = byId.get('settings-nav')?.[0];
  assert.ok(nav, '#settings-nav must exist');

  const sections = htmlElements.filter(
    (el) =>
      el.classes.has('settings-section') &&
      el.attrs['data-cat'] !== undefined &&
      hasAncestor(el, (anc) => anc === view)
  );
  const sectionCats = sections.map((el) => el.attrs['data-cat']);
  assert.equal(new Set(sectionCats).size, sectionCats.length, 'Duplicate section data-cat values found');
  assert.deepEqual(new Set(sectionCats), new Set(ALL_CATEGORIES), 'Section categories must match home + 10 real categories');

  const navBtns = htmlElements.filter(
    (el) =>
      el.classes.has('settings-nav-btn') &&
      el.attrs['data-cat'] !== undefined &&
      hasAncestor(el, (anc) => anc === nav)
  );
  const navCats = navBtns.map((el) => el.attrs['data-cat']);
  assert.equal(new Set(navCats).size, navCats.length, 'Duplicate nav button data-cat values found');
  assert.deepEqual(new Set(navCats), new Set(sectionCats), 'Nav buttons and sections must match 1:1 with zero orphans');
});

test('HTML: song quality controls remain inside data-cat="advanced"', () => {
  const advSection = byId.get('settings-section-advanced')?.[0];
  assert.ok(advSection, '#settings-section-advanced must exist');
  assert.equal(advSection.attrs['data-cat'], 'advanced');

  const qualityIds = [
    'setting-song-quality',
    'dropdown-song-quality',
    'btn-song-quality-trigger',
    'label-song-quality',
    'menu-song-quality'
  ];
  for (const id of qualityIds) {
    const node = byId.get(id)?.[0];
    assert.ok(node, `#${id} must exist`);
    assert.ok(
      hasAncestor(node, (anc) => anc === advSection),
      `#${id} must remain inside #settings-section-advanced (data-cat="advanced")`
    );
  }
});

test('HTML: key canonical settings and audio modal IDs remain intact', () => {
  const requiredIds = [
    'btn-skip-silence',
    'btn-settings-connect-ytm',
    'btn-holiday-theme',
    'plugins-list',
    'btn-check-updates',
    'about-version',
    'btn-open-settings',
    'audio-settings-modal',
    'toggle-hq-audio',
    'card-spatial-8d',
    'toggle-skip-silence',
    'fx-card-grid',
    'fx-detail-editor',
    'stem-separation-panel'
  ];
  for (const id of requiredIds) {
    assert.ok(byId.get(id)?.length === 1, `#${id} must exist exactly once in index.html`);
  }
});

test('HTML & CSS: zero special-case/inline display:none on integrations, storage, or about .settings-section-title (all 10 categories use .settings-cat-title)', () => {
  const cssRules = parseCssRules(stylesCss);
  for (const cat of REAL_CATEGORIES) {
    const section = byId.get(`settings-section-${cat}`)?.[0];
    assert.ok(section, `#settings-section-${cat} must exist`);
    const catHeaderTitle = htmlElements.find(
      (el) =>
        el.classes.has('settings-cat-title') &&
        hasAncestor(el, (anc) => anc.classes.has('settings-cat-header') && hasAncestor(anc, (a2) => a2 === section))
    );
    assert.ok(catHeaderTitle, `${cat} must contain a .settings-cat-header .settings-cat-title heading`);
  }

  for (const cat of ['integrations', 'storage', 'about']) {
    const section = byId.get(`settings-section-${cat}`)?.[0];
    const titles = htmlElements.filter(
      (el) =>
        el.classes.has('settings-section-title') &&
        hasAncestor(el, (anc) => anc === section)
    );
    assert.ok(titles.length >= 1, `${cat} must contain at least one .settings-section-title`);
    for (const title of titles) {
      assert.ok(
        !/display\s*:\s*none/i.test(title.attrs.style || ''),
        `.settings-section-title in ${cat} (line ${title.line}) must not set inline display: none`
      );
    }
  }

  for (const rule of cssRules) {
    const disp = rule.declarations.get('display') || '';
    if (!/\bnone\b/i.test(disp)) continue;
    for (const sel of splitSelectors(rule.selector)) {
      const targetsTitle = sel.includes('.settings-section-title');
      const targetsCat = /integrations|storage|about/.test(sel);
      assert.ok(
        !(targetsTitle && targetsCat),
        `CSS rule must not special-case hide .settings-section-title on integrations/storage/about: ${sel}`
      );
      if (targetsTitle) {
        const isAllowedUniformRule =
          sel === '#view-settings .settings-section > .settings-section-title' ||
          sel === '#view-settings .ct-head .settings-section-title' ||
          /^#view-settings\.is-searching\b|^\.settings-section\.cat-hidden\b/.test(sel);
        assert.ok(
          isAllowedUniformRule,
          `Unexpected CSS rule hiding .settings-section-title: ${sel}`
        );
      }
    }
  }
});

test('JS: holiday.js queries .settings-nav-btn[data-cat="theme"] instead of broken .settings-nav-item', () => {
  const fnMatch = holidayJs.match(/function openThemeSettings\([^)]*\)\s*\{[\s\S]*?\r?\n  \}/);
  assert.ok(fnMatch, 'holiday.js must define openThemeSettings()');
  assert.match(fnMatch[0], /\.settings-nav-btn\[data-cat="theme"\]/, 'openThemeSettings() must query .settings-nav-btn[data-cat="theme"]');
  assert.doesNotMatch(holidayJs, /\.settings-nav-item\b/, 'holiday.js must not reference .settings-nav-item');
});

test('HTML: settings-shell.js script loads immediately after settings-ui.js', () => {
  const scripts = htmlElements.filter((el) => el.tag === 'script' && el.attrs.src);
  const uiIdx = scripts.findIndex((el) => el.attrs.src === 'modules/settings-ui.js');
  const shellIdx = scripts.findIndex((el) => el.attrs.src === 'modules/settings-shell.js');
  assert.notEqual(uiIdx, -1, 'modules/settings-ui.js script tag must exist');
  assert.notEqual(shellIdx, -1, 'modules/settings-shell.js script tag must exist');
  assert.equal(shellIdx, uiIdx + 1, 'modules/settings-shell.js must load immediately after modules/settings-ui.js');
});

// =========================================================================
// 2. Search, Secret-Safety & Deep-Link (VM / source tests)
// =========================================================================
test('Security: settings-shell.js defines SECRET_SELECTOR and never indexes secret input values', () => {
  const match = settingsShellJs.match(/const\s+SECRET_SELECTOR\s*=\s*(['"])([\s\S]*?)\1\s*;/);
  assert.ok(match, 'SECRET_SELECTOR constant must be defined');
  const secretSelector = match[2];
  for (const requiredToken of [
    'input[type="password"]',
    '#proxy-list-container',
    '#proxy-input-url',
    '#input-listenbrainz-token'
  ]) {
    assert.ok(secretSelector.includes(requiredToken), `SECRET_SELECTOR must include ${requiredToken}`);
  }
  assert.match(settingsShellJs, /if\s*\(\s*item\.closest\(SECRET_SELECTOR\)\s*\)\s*return\s*''\s*;/);
  assert.match(settingsShellJs, /if\s*\(\s*hint\s*&&\s*!hint\.closest\(SECRET_SELECTOR\)\s*\)/);

  // Only allow .value access on the search input and numeric FX sliders.
  const valueAccessLines = settingsShellJs
    .split(/\r?\n/)
    .map((line, idx) => ({ line: line.trim(), num: idx + 1 }))
    .filter(({ line }) => !line.startsWith('//') && /\.value\b/.test(line));
  assert.ok(valueAccessLines.length > 0, 'Expected controlled .value reads for search/FX count');
  for (const { line, num } of valueAccessLines) {
    const allowed =
      /\b(?:input|settingsSearchInput)\.value\b/.test(line) ||
      /\bslider\.value\b/.test(line);
    assert.ok(allowed, `Unexpected .value access at settings-shell.js:${num}: ${line}`);
  }
  assert.doesNotMatch(settingsShellJs, /\.innerHTML\s*=[\s\S]{0,60}(?:rawQuery|entry\.|title|description)/, 'Search rendering must not interpolate untrusted text into innerHTML');
});

test('VM: settings-shell.js folds diacritics, safely escapes HTML in <mark>, skips secret values, and deep-links all 5 Audio modal tabs', () => {
  const document = createFakeDocument();
  const view = createFakeElement('section', { id: 'view-settings', class: 'content-view active' });
  const nav = createFakeElement('nav', { id: 'settings-nav', role: 'tablist' });
  const btnHome = createFakeElement('button', { id: 'settings-tab-home', class: 'settings-nav-btn active', 'data-cat': 'home' });
  const btnInt = createFakeElement('button', { id: 'settings-tab-interface', class: 'settings-nav-btn', 'data-cat': 'interface' });
  const btnAdv = createFakeElement('button', { id: 'settings-tab-advanced', class: 'settings-nav-btn', 'data-cat': 'advanced' });
  nav.appendChild(btnHome);
  nav.appendChild(btnInt);
  nav.appendChild(btnAdv);

  const searchInput = createFakeElement('input', { id: 'settings-search-input', type: 'text' });
  const clearBtn = createFakeElement('button', { id: 'btn-settings-search-clear', class: 'hidden' });
  const resultsEl = createFakeElement('div', { id: 'settings-search-results', class: 'hidden' });
  const pane = createFakeElement('div', { class: 'settings-pane' });

  const secHome = createFakeElement('section', { id: 'settings-section-home', class: 'settings-section', 'data-cat': 'home' });
  const overviewGrid = createFakeElement('div', { id: 'settings-overview-grid' });
  secHome.appendChild(overviewGrid);

  const secInt = createFakeElement('div', { id: 'settings-section-interface', class: 'settings-section cat-hidden', 'data-cat': 'interface' });
  const itemVi = createFakeElement('div', { id: 'setting-vi-demo', class: 'setting-item' });
  const nameVi = createFakeElement('span', { class: 'setting-name' }, 'Ngôn ngữ Tiếng Việt');
  const hintVi = createFakeElement('span', { class: 'setting-hint' }, 'Tùy chỉnh âm thanh và giao diện <img src=x onerror=alert(1)>');
  itemVi.appendChild(nameVi);
  itemVi.appendChild(hintVi);
  secInt.appendChild(itemVi);

  const secAdv = createFakeElement('div', { id: 'settings-section-advanced', class: 'settings-section cat-hidden', 'data-cat': 'advanced' });
  const itemSecret = createFakeElement('div', { id: 'setting-secret-demo', class: 'setting-item' });
  itemSecret.appendChild(createFakeElement('span', { class: 'setting-name' }, 'Proxy Configuration'));
  const pwInput = createFakeElement('input', { type: 'password', value: 's3cr3t-password-token' });
  const proxyBox = createFakeElement('div', { id: 'proxy-list-container' });
  const proxyUrlInput = createFakeElement('input', { id: 'proxy-input-url', type: 'text', value: 'socks5://admin:hunter2@10.0.0.1:1080' });
  const lbToken = createFakeElement('input', { id: 'input-listenbrainz-token', type: 'text', value: 'lb-secret-999' });
  proxyBox.appendChild(proxyUrlInput);
  proxyBox.appendChild(createFakeElement('span', { class: 'setting-hint' }, 'secret-hint-leak'));
  itemSecret.appendChild(pwInput);
  itemSecret.appendChild(proxyBox);
  itemSecret.appendChild(lbToken);
  secAdv.appendChild(itemSecret);

  pane.appendChild(resultsEl);
  pane.appendChild(secHome);
  pane.appendChild(secInt);
  pane.appendChild(secAdv);
  view.appendChild(nav);
  view.appendChild(searchInput);
  view.appendChild(clearBtn);
  view.appendChild(pane);
  document.body.appendChild(view);

  let audioModalClicks = 0;
  const tabClicks = [];
  const audioOpenBtn = createFakeElement('button', { id: 'btn-open-settings' });
  audioOpenBtn.addEventListener('click', () => { audioModalClicks += 1; });
  const audioModal = createFakeElement('div', { id: 'audio-settings-modal' });
  for (const tabName of ['enhance', 'tempo', 'effects', 'eq', 'sleep']) {
    const tabBtn = createFakeElement('button', { class: 'audio-tab', 'data-audio-tab': tabName });
    tabBtn.addEventListener('click', () => tabClicks.push(tabName));
    audioModal.appendChild(tabBtn);
  }
  const spatialCard = createFakeElement('div', { id: 'card-spatial-8d', class: 'setting-item' });
  audioModal.appendChild(spatialCard);
  document.body.appendChild(audioOpenBtn);
  document.body.appendChild(audioModal);

  const timers = [];
  const windowObj = {
    electronAPI: { isWindows: true },
    showSettingsCategory() {}
  };
  const context = {
    window: windowObj,
    document,
    navigator: { userAgent: 'Windows', platform: 'Win32' },
    localStorage: { getItem: () => null, setItem() {} },
    requestAnimationFrame: (cb) => { cb(); return 1; },
    setTimeout: (cb, ms) => {
      const id = timers.length + 1;
      timers.push({ id, cb, ms: Number(ms) || 0, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    console
  };
  vm.runInNewContext(settingsShellJs, context, { filename: 'settings-shell.js' });

  const shell = windowObj.EclipseSettingsShell;
  assert.ok(shell, 'window.EclipseSettingsShell must be exposed');

  // Verify Audio modal deep-links cover all 5 tabs and target IDs exist in real index.html
  const audioLinks = shell.getRegistry().filter((e) => e.source === 'audio-modal');
  const linkedTabs = new Set(audioLinks.map((e) => e.tab));
  assert.deepEqual(linkedTabs, new Set(['enhance', 'tempo', 'effects', 'eq', 'sleep']));
  for (const link of audioLinks) {
    assert.ok(byId.get(link.targetId)?.length === 1, `Audio modal deep-link target #${link.targetId} must exist in index.html`);
  }

  // Diacritic folding search (multi-token highlights each token preserving original accented chars)
  shell.handleSearchInput('tieng viet');
  let hits = resultsEl.querySelectorAll('.settings-search-hit');
  assert.ok(hits.length >= 1, 'Search for "tieng viet" must match "Tiếng Việt"');
  const marksVi = resultsEl.querySelectorAll('mark.settings-search-mark').map((m) => m.textContent);
  assert.ok(marksVi.includes('Tiếng') && marksVi.includes('Việt'), `Highlight <mark> must preserve original accented tokens, got: ${JSON.stringify(marksVi)}`);

  shell.handleSearchInput('am thanh');
  hits = resultsEl.querySelectorAll('.settings-search-hit');
  assert.ok(hits.length >= 1, 'Search for "am thanh" must match "âm thanh"');
  const marksAm = resultsEl.querySelectorAll('mark.settings-search-mark').map((m) => m.textContent);
  assert.ok(marksAm.includes('âm') && marksAm.includes('thanh'), `Highlight <mark> must preserve accented "âm"/"thanh", got: ${JSON.stringify(marksAm)}`);

  // HTML escaping inside <mark> / text nodes (no raw <img> injection)
  shell.handleSearchInput('<img src=x');
  assert.equal(resultsEl.querySelectorAll('img').length, 0, 'Search result rendering must never inject raw HTML elements');
  assert.equal(resultsEl.innerHTMLWrites.length, 0, 'Search result rendering must not assign innerHTML');
  const injectedMark = resultsEl.querySelectorAll('mark.settings-search-mark').find((m) => m.textContent.includes('<img'));
  assert.ok(injectedMark, 'Matched HTML literal must render safely as text inside <mark>');

  // Secret values must never appear in search results
  for (const secret of ['s3cr3t-password-token', 'hunter2', 'lb-secret-999', 'secret-hint-leak']) {
    shell.handleSearchInput(secret);
    assert.equal(resultsEl.querySelectorAll('.settings-search-hit').length, 0, `Secret value "${secret}" must never be searchable`);
  }

  // Deep-link execution opens modal, switches tab, highlights target card, then clears highlight after 1.85s
  shell.navigateToKey('audio:spatial-8d');
  for (let i = 0; i < timers.length; i += 1) {
    if (!timers[i].cleared && timers[i].ms <= 100) {
      const fn = timers[i].cb;
      timers[i].cleared = true;
      fn();
    }
  }
  assert.equal(audioModalClicks, 1, 'Audio modal deep-link must click #btn-open-settings');
  assert.deepEqual(tabClicks, ['enhance'], 'audio:spatial-8d deep-link must activate enhance tab');
  assert.ok(spatialCard.classList.contains('settings-target-highlight'), 'Deep-link must highlight target card');
  for (const t of timers) {
    if (!t.cleared && t.ms >= 1000) {
      t.cleared = true;
      t.cb();
    }
  }
  assert.equal(spatialCard.classList.contains('settings-target-highlight'), false, 'Highlight class must clear after timer');
});

test('VM: settings-ui.js showSettingsCategory("home") keeps home valid, removes cat-hidden, and clears style.display', () => {
  const document = createFakeDocument();
  const view = createFakeElement('section', { id: 'view-settings' });
  const nav = createFakeElement('nav', { id: 'settings-nav' });
  const secHome = createFakeElement('section', { id: 'settings-section-home', class: 'settings-section cat-hidden', 'data-cat': 'home' });
  secHome.style.display = 'none';
  const secInterface = createFakeElement('div', { id: 'settings-section-interface', class: 'settings-section active', 'data-cat': 'interface' });
  secInterface.style.display = 'block';
  const btnHome = createFakeElement('button', { class: 'settings-nav-btn', 'data-cat': 'home' });
  const btnInterface = createFakeElement('button', { class: 'settings-nav-btn active', 'data-cat': 'interface' });
  const pane = createFakeElement('div', { class: 'settings-pane' });
  pane.scrollTop = 240;

  nav.appendChild(btnHome);
  nav.appendChild(btnInterface);
  pane.appendChild(secHome);
  pane.appendChild(secInterface);
  view.appendChild(nav);
  view.appendChild(pane);
  document.body.appendChild(view);

  const saved = new Map();
  const shellCalls = { cleared: 0, changed: [] };
  const windowObj = {
    EclipseSettingsShell: {
      clearSearch(skip) { shellCalls.cleared += skip ? 1 : 0; },
      onCategoryChanged(cat) { shellCalls.changed.push(cat); }
    },
    __eclipseQualitySettingInitialized: false
  };

  const fnCode = extractShowSettingsCategoryFn(settingsUiJs);
  vm.runInNewContext(fnCode, {
    window: windowObj,
    document,
    localStorage: { setItem: (k, v) => saved.set(k, v), getItem: (k) => saved.get(k) ?? null },
    refreshStacks() {},
    logSongQualityDiagnostic() {}
  }, { filename: 'settings-ui-showSettingsCategory.js' });

  windowObj.showSettingsCategory('home');
  assert.equal(saved.get('eclipse_settings_cat'), 'home', 'home must remain valid without fallback');
  assert.equal(secHome.classList.contains('cat-hidden'), false, 'home must remove .cat-hidden');
  assert.equal(secHome.classList.contains('active'), true, 'home must become .active');
  assert.equal(secHome.style.display, '', 'home must clear lingering inline style.display');
  assert.equal(secInterface.classList.contains('cat-hidden'), true, 'non-active section must get .cat-hidden');
  assert.equal(secInterface.classList.contains('active'), false, 'non-active section must lose .active');
  assert.equal(secInterface.style.display, '', 'non-active section must clear lingering inline style.display');
  assert.equal(btnHome.classList.contains('active'), true, 'home nav button must become active');
  assert.equal(btnInterface.classList.contains('active'), false, 'interface nav button must lose active');
  assert.equal(pane.scrollTop, 0, 'scrollTop must reset on category switch');
  assert.deepEqual(shellCalls.changed, ['home']);
  assert.equal(shellCalls.cleared, 1);

  // Alias and unknown fallback resolve to home when home section exists
  for (const input of ['appearance', 'overview', '', 'nonexistent-cat']) {
    windowObj.showSettingsCategory(input);
    assert.equal(saved.get('eclipse_settings_cat'), 'home', `"${input}" must normalize/fallback to home`);
  }
});

// =========================================================================
// 3. Accessibility, Responsive & Governor Safety (CSS/HTML checks)
// =========================================================================
test('A11y: #settings-nav tablist, tab roles, aria-controls, search clear aria-label, and aria-live="polite"', () => {
  const nav = byId.get('settings-nav')?.[0];
  assert.ok(nav, '#settings-nav must exist');
  assert.equal(nav.attrs.role, 'tablist', '#settings-nav must have role="tablist"');

  const navBtns = htmlElements.filter(
    (el) => el.classes.has('settings-nav-btn') && hasAncestor(el, (anc) => anc === nav)
  );
  assert.equal(navBtns.length, ALL_CATEGORIES.length);
  for (const btn of navBtns) {
    assert.equal(btn.attrs.role, 'tab', `nav button ${btn.attrs.id} must have role="tab"`);
    const controlsId = btn.attrs['aria-controls'];
    assert.ok(controlsId, `nav button ${btn.attrs.id} must define aria-controls`);
    const targetSec = byId.get(controlsId)?.[0];
    assert.ok(targetSec, `aria-controls="${controlsId}" must point to an existing section`);
    assert.equal(targetSec.attrs['data-cat'], btn.attrs['data-cat'], `aria-controls target for ${btn.attrs.id} must match data-cat`);
    assert.equal(targetSec.attrs.role, 'tabpanel', `#${controlsId} must have role="tabpanel"`);
  }

  const clearBtn = byId.get('btn-settings-search-clear')?.[0];
  assert.ok(clearBtn, '#btn-settings-search-clear must exist');
  assert.ok((clearBtn.attrs['aria-label'] || '').trim().length > 0, '#btn-settings-search-clear must have aria-label');

  const results = byId.get('settings-search-results')?.[0];
  assert.ok(results, '#settings-search-results must exist');
  assert.equal(results.attrs['aria-live'], 'polite', '#settings-search-results must have aria-live="polite"');
});

test('CSS: styles.css maintains balanced braces, cat-hidden rule, <=900px responsive layout, focus-visible, target highlight, and governor/reduced-motion snaps', () => {
  const balance = checkCssBraceBalance(stylesCss);
  assert.equal(balance.depth, 0, `Unbalanced CSS braces: depth=${balance.depth}`);
  assert.equal(balance.minDepth, 0, `Premature closing brace in CSS: minDepth=${balance.minDepth}`);
  assert.equal(balance.unclosedQuote, null, `Unclosed CSS string quote: ${balance.unclosedQuote}`);

  const rules = parseCssRules(stylesCss);

  // .settings-section.cat-hidden { display: none !important; }
  const catHiddenRule = rules.find(
    (r) => splitSelectors(r.selector).includes('.settings-section.cat-hidden') &&
      r.declarations.get('display') === 'none !important'
  );
  assert.ok(catHiddenRule, 'styles.css must define .settings-section.cat-hidden { display: none !important; }');

  // Responsive <= 900px compact layout for #view-settings
  const compactViewRules = rules.filter(
    (r) => r.media.some((m) => /max-width\s*:\s*900px/i.test(m)) &&
      r.selector.includes('#view-settings')
  );
  assert.ok(compactViewRules.length >= 5, 'Expected compact <= 900px responsive rules for #view-settings');
  assert.ok(
    compactViewRules.some((r) => r.selector.includes('.settings-layout') && r.declarations.get('flex-direction') === 'column'),
    'Compact <= 900px layout must stack #view-settings .settings-layout vertically'
  );

  // :focus-visible styling for #view-settings
  assert.ok(
    rules.some((r) => r.selector.includes('#view-settings') && r.selector.includes(':focus-visible') && r.declarations.has('outline')),
    'styles.css must define :focus-visible outline rules for #view-settings'
  );

  // .settings-target-highlight rule
  assert.ok(
    rules.some((r) => splitSelectors(r.selector).includes('.settings-target-highlight')),
    'styles.css must define .settings-target-highlight'
  );

  // Governor / paused / unfocused / hidden-window snap rules for #view-settings and .settings-target-highlight
  for (const stateSel of ['html.eclipse-governor-paused', 'body.unfocused', 'body.app-paused', 'body.hidden-window']) {
    assert.ok(
      rules.some(
        (r) =>
          splitSelectors(r.selector).some((s) => s.includes(stateSel) && s.includes('#view-settings')) &&
          /none\s*!important/i.test(r.declarations.get('animation') || '') &&
          /1\s*!important/i.test(r.declarations.get('opacity') || '') &&
          /none\s*!important/i.test(r.declarations.get('transform') || '')
      ),
      `Missing governor snap rule for ${stateSel} #view-settings`
    );
    assert.ok(
      rules.some(
        (r) =>
          splitSelectors(r.selector).some((s) => s.includes(stateSel) && s.includes('.settings-target-highlight')) &&
          /none\s*!important/i.test(r.declarations.get('animation') || '')
      ),
      `Missing animation snap rule for ${stateSel} .settings-target-highlight`
    );
  }

  // prefers-reduced-motion: reduce
  assert.ok(
    rules.some(
      (r) =>
        r.media.some((m) => /prefers-reduced-motion\s*:\s*reduce/i.test(m)) &&
        r.selector.includes('#view-settings') &&
        r.selector.includes('.settings-target-highlight') &&
        /none\s*!important/i.test(r.declarations.get('animation') || '') &&
        /none\s*!important/i.test(r.declarations.get('transition') || '')
    ),
    'Missing prefers-reduced-motion: reduce snap rule for #view-settings and .settings-target-highlight'
  );
});

test('Regression: Audio FX & Enhancer redesign CSS exclusions remain untouched', () => {
  const rules = parseCssRules(stylesCss);

  // Global .setting-item !important min-height/padding rules exclude enhance panel direct items
  const globalSettingItemRules = rules.filter((r) => {
    const mh = r.declarations.get('min-height') || '';
    const pad = r.declarations.get('padding') || '';
    return /!important/i.test(mh) && /!important/i.test(pad) &&
      splitSelectors(r.selector).some((s) => s.startsWith('.setting-item'));
  });
  assert.ok(globalSettingItemRules.length >= 2, 'Expected global .setting-item !important sizing rules');
  for (const rule of globalSettingItemRules) {
    for (const sel of splitSelectors(rule.selector)) {
      if (!sel.startsWith('.setting-item')) continue;
      assert.ok(
        sel.includes(':not(.audio-panel[data-audio-panel="enhance"] > .setting-item)'),
        `Global .setting-item !important rule must exclude enhance panel: ${sel}`
      );
    }
  }

  // :has(.effect-switch-btn):has(.sl) rules exclude .peq-card, #card-spatial-8d, and .hq-enhancer-card
  const fxFlexRules = rules.filter((r) => r.selector.includes(':has(.effect-switch-btn):has(.sl)'));
  assert.ok(fxFlexRules.length >= 1, 'Expected :has(.effect-switch-btn):has(.sl) rule in styles.css');
  for (const rule of fxFlexRules) {
    for (const sel of splitSelectors(rule.selector)) {
      if (!sel.includes(':has(.effect-switch-btn):has(.sl)')) continue;
      assert.ok(sel.includes(':not(.peq-card)'), `Missing :not(.peq-card) exclusion on ${sel}`);
      assert.ok(sel.includes(':not(#card-spatial-8d)'), `Missing :not(#card-spatial-8d) exclusion on ${sel}`);
      assert.ok(sel.includes(':not(.hq-enhancer-card)'), `Missing :not(.hq-enhancer-card) exclusion on ${sel}`);
    }
  }
});
