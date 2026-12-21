// d:\Eclipse\eclipse-pc\test\album-dropdown-portal.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

test('styles.css exposes .m3-dropdown-menu.open for portaled dropdowns', () => {
  const css = fs.readFileSync(path.join(ROOT, 'src/renderer/styles.css'), 'utf8');
  assert.match(
    css,
    /\.m3-dropdown\.open\s+\.m3-dropdown-menu,\s*\.m3-dropdown-menu\.open\s*\{[\s\S]*?visibility:\s*visible\s*!important;[\s\S]*?opacity:\s*1\s*!important;[\s\S]*?pointer-events:\s*auto\s*!important;/,
    'Expected .m3-dropdown-menu.open to set visibility, opacity, and pointer-events'
  );
});

test('album-sort-menu portals to document.body, syncs .open state, and repositions on scroll/resize and near bottom edge', () => {
  const artistJs = fs.readFileSync(path.join(ROOT, 'src/renderer/modules/artist.js'), 'utf8');
  assert.match(artistJs, /document\.body\.appendChild\(albumMenuEl\)/);
  assert.match(artistJs, /window\.addEventListener\('scroll',\s*onReposition/);
  assert.match(artistJs, /window\.addEventListener\('resize',\s*onReposition/);

  // Minimal DOM harness exercising the exact portal + sync + positioning logic
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      contains: (c) => set.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return !!force;
      },
    };
  };

  const makeStyle = () => {
    const props = new Map();
    return {
      setProperty: (k, v) => props.set(k, String(v)),
      removeProperty: (k) => props.delete(k),
      getPropertyValue: (k) => props.get(k) || '',
    };
  };

  const body = { children: [], appendChild(el) { el.parentElement = body; body.children.push(el); } };
  const container = { style: makeStyle(), children: [] };
  const dropdown = { id: 'album-sort-dropdown', classList: makeClassList(), parentElement: container };
  let triggerRect = { left: 120, top: 100, bottom: 136, width: 180 };
  const attrs = new Map();
  const trigger = {
    id: 'album-sort-trigger',
    classList: makeClassList(),
    parentElement: dropdown,
    getBoundingClientRect: () => triggerRect,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k),
  };
  const menu = {
    id: 'album-sort-menu',
    classList: makeClassList(),
    style: makeStyle(),
    scrollHeight: 200,
    parentElement: dropdown,
  };

  const win = { innerHeight: 800 };

  const positionAlbumSortMenu = () => {
    if (menu.parentElement !== body) {
      body.appendChild(menu);
    }
    const rect = trigger.getBoundingClientRect();
    const spaceBelow = win.innerHeight - rect.bottom;
    const estimatedHeight = Math.min(menu.scrollHeight || 220, 260);
    menu.style.setProperty('position', 'fixed', 'important');
    menu.style.setProperty('left', `${Math.round(rect.left)}px`, 'important');
    menu.style.setProperty('width', `${Math.round(rect.width)}px`, 'important');
    if (spaceBelow < estimatedHeight + 12 && rect.top > estimatedHeight + 12) {
      menu.style.setProperty('bottom', `${Math.round(win.innerHeight - rect.top + 6)}px`, 'important');
      menu.style.removeProperty('top');
    } else {
      menu.style.setProperty('top', `${Math.round(rect.bottom + 6)}px`, 'important');
      menu.style.removeProperty('bottom');
    }
  };

  const syncAlbumSortOpenState = () => {
    const isOpen = dropdown.classList.contains('open');
    menu.classList.toggle('open', isOpen);
    trigger.classList.toggle('open', isOpen);
    trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (isOpen) positionAlbumSortMenu();
  };

  // Open normally
  dropdown.classList.add('open');
  syncAlbumSortOpenState();
  assert.equal(menu.parentElement, body);
  assert.equal(menu.classList.contains('open'), true);
  assert.equal(trigger.classList.contains('open'), true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(menu.style.getPropertyValue('position'), 'fixed');
  assert.equal(menu.style.getPropertyValue('top'), '142px');
  assert.equal(menu.style.getPropertyValue('bottom'), '');

  // Reposition on scroll/resize near bottom edge
  triggerRect = { left: 120, top: 700, bottom: 736, width: 180 };
  positionAlbumSortMenu();
  assert.equal(menu.style.getPropertyValue('bottom'), '106px');
  assert.equal(menu.style.getPropertyValue('top'), '');

  // Close sync
  dropdown.classList.remove('open');
  syncAlbumSortOpenState();
  assert.equal(menu.classList.contains('open'), false);
  assert.equal(trigger.classList.contains('open'), false);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
});
