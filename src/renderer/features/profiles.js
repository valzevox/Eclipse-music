// src/renderer/features/profiles.js
// JavaScript (Browser Renderer) / src/renderer/features/profiles.js / Chromium / Eclipse PC
(function initEclipseProfilesUI() {
  'use strict';

  let switching = false;
  let editingId = null;
  let deletingId = null;
  const PROFILE_SVG_PATHS = {
    headphones: '<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/>',
    music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    spark: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    flame: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
    'night-sky': '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/><path d="M19 3v4"/><path d="M21 5h-4"/>',
    piano: '<rect width="18" height="14" x="3" y="5" rx="2"/><path d="M7 5v9"/><path d="M11 5v9"/><path d="M15 5v9"/><path d="M19 14H5"/>',
    guitar: '<path d="m11.9 12.1 4.514-4.514"/><path d="M20.1 2.3a1 1 0 0 0-1.4 0l-1.114 1.114A2 2 0 0 0 17 4.828v1.344a2 2 0 0 1-.586 1.414A2 2 0 0 1 15 8.172H13.657a2 2 0 0 0-1.414.586l-2.829 2.828a2 2 0 0 0-.586 1.414v1.344a2 2 0 0 1-.586 1.414L7.1 16.9a2 2 0 0 0 0 2.828l1.172 1.172a2 2 0 0 0 2.828 0l1.172-1.172a2 2 0 0 1 1.414-.586h1.344a2 2 0 0 0 1.414-.586l2.829-2.828a2 2 0 0 0 .586-1.414V12.657a2 2 0 0 1 .586-1.414l1.114-1.114a1 1 0 0 0 0-1.4Z"/>',
    microphone: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/>',
    coffee: '<path d="M10 2v2"/><path d="M14 2v2"/><path d="M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1"/><path d="M6 2v2"/>',
    heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
    waves: '<path d="M2 6c.6.5 1.2 1 2.5 1C7 7 7 5 9.5 5c2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/><path d="M2 12c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/><path d="M2 18c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/>'
  };

  function renderProfileIconSvg(iconName, color) {
    const core = getCore();
    const id = core && typeof core.normalizeProfileIcon === 'function'
      ? core.normalizeProfileIcon(iconName)
      : (PROFILE_SVG_PATHS[iconName] ? iconName : 'headphones');
    const paths = PROFILE_SVG_PATHS[id] || PROFILE_SVG_PATHS.headphones;
    const safeColor = /^#[0-9a-fA-F]{6}$/.test(String(color || '').trim()) ? String(color).trim() : 'currentColor';
    return `<svg class="profile-svg-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:${safeColor}" aria-hidden="true">${paths}</svg>`;
  }

  let editingIcon = 'headphones';

  let menuOpen = false;

  function getCore() {
    return typeof window !== 'undefined' ? window.EclipseProfilesCore || null : null;
  }

  function getApi() {
    return typeof window !== 'undefined' ? window.EclipseProfiles || null : null;
  }

  function notify(msg, type) {
    if (typeof window.showToast === 'function') {
      try { window.showToast(msg, type || 'info'); return; } catch (_) {}
    }
    if (type === 'error') console.error('[Profiles]', msg);
    else console.info('[Profiles]', msg);
  }

  function setModalVisible(el, visible) {
    if (!el) return;
    if (visible) {
      el.classList.remove('hidden');
      el.classList.add('visible');
    } else {
      el.classList.remove('visible');
      el.classList.add('hidden');
    }
  }

  function clearEl(el) {
    if (!el) return;
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function pauseAllMedia() {
    try {
      const els = document.querySelectorAll('audio, video');
      for (let i = 0; i < els.length; i++) {
        try { els[i].pause(); } catch (_) {}
      }
    } catch (_) {}
    try {
      if (window.EclipseAudio && typeof window.EclipseAudio.pause === 'function') {
        window.EclipseAudio.pause();
      }
    } catch (_) {}
    try {
      if (window.EclipseMvPlayer && typeof window.EclipseMvPlayer.pause === 'function') {
        window.EclipseMvPlayer.pause();
      }
    } catch (_) {}
  }

  function stopBackgroundSync() {
    try { if (window.EclipseSync && typeof window.EclipseSync.stop === 'function') window.EclipseSync.stop(); } catch (_) {}
    try { if (typeof window.stopAutoSync === 'function') window.stopAutoSync(); } catch (_) {}
    try {
      if (window.electronAPI && typeof window.electronAPI.discordRpcClear === 'function') {
        window.electronAPI.discordRpcClear();
      }
    } catch (_) {}
  }

  function showSwitchCurtain(targetProfile) {
    let curtain = document.getElementById('profile-switch-curtain');
    if (!curtain) {
      curtain = document.createElement('div');
      curtain.id = 'profile-switch-curtain';
      curtain.className = 'profile-switch-curtain';
      const inner = document.createElement('div');
      inner.className = 'profile-switch-curtain-inner';
      const badge = document.createElement('div');
      badge.className = 'profile-switch-curtain-emoji';
      const label = document.createElement('div');
      label.className = 'profile-switch-curtain-label';
      inner.appendChild(badge);
      inner.appendChild(label);
      curtain.appendChild(inner);
      document.body.appendChild(curtain);
    }
    const badge = curtain.querySelector('.profile-switch-curtain-emoji');
    const label = curtain.querySelector('.profile-switch-curtain-label');
    if (badge) {
      badge.innerHTML = renderProfileIconSvg(targetProfile && targetProfile.emoji, targetProfile && targetProfile.color);
      badge.style.borderColor = (targetProfile && targetProfile.color) || '#8b5cf6';
    }
    if (label) {
      label.textContent = `Switching to ${(targetProfile && targetProfile.name) || 'profile'}...`;
    }
    curtain.classList.add('visible');
    return curtain;
  }

  function hideSwitchCurtain() {
    const curtain = document.getElementById('profile-switch-curtain');
    if (curtain) curtain.classList.remove('visible');
  }

  async function switchTo(nextId) {
    const api = getApi();
    const core = getCore();
    if (!api || !core) return false;
    if (switching) return false;
    if (!core.validId(nextId)) {
      notify('Invalid profile identifier', 'error');
      return false;
    }
    const activeId = api.getActiveId();
    if (nextId === activeId) {
      closeSwitcherMenu();
      return true;
    }
    const profiles = api.list();
    const target = profiles.find((p) => p.id === nextId);
    if (!target) {
      notify('Profile not found', 'error');
      return false;
    }

    switching = true;
    closeSwitcherMenu();
    const curtain = showSwitchCurtain(target);

    try {
      // Teardown fence: stop media/sync/RPC and flush outgoing profile storage under frozen outgoing ID.
      pauseAllMedia();
      stopBackgroundSync();
      if (typeof window.__eclipseFlushLibraryDbWrites === 'function') {
        await window.__eclipseFlushLibraryDbWrites();
      }
      if (window.electronAPI && typeof window.electronAPI.storageSaveSync === 'function' && window.__ECLIPSE_STORAGE_MAP__) {
        try { window.electronAPI.storageSaveSync(window.__ECLIPSE_STORAGE_MAP__); } catch (_) {}
      }

      const reduced = document.body.classList.contains('perf') ||
        (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      if (!reduced) {
        await new Promise((r) => setTimeout(r, 180));
      }

      if (window.electronAPI && typeof window.electronAPI.profilesSetActive === 'function') {
        const res = await window.electronAPI.profilesSetActive(nextId, {
          reload: true,
          snapshot: window.__ECLIPSE_STORAGE_MAP__ || undefined
        });
        if (!res || !res.success) {
          throw new Error((res && res.error) || 'Failed to switch profile');
        }
        return true;
      }

      core.setActive(window.__ECLIPSE_STORAGE_MAP__ || {}, nextId);
      window.location.reload();
      return true;
    } catch (err) {
      switching = false;
      if (curtain) hideSwitchCurtain();
      notify(err && err.message ? err.message : 'Profile switch failed', 'error');
      return false;
    }
  }

  function closeSwitcherMenu() {
    menuOpen = false;
    const menu = document.getElementById('profile-switch-menu');
    const btn = document.getElementById('profile-switch');
    if (menu) menu.classList.add('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function positionSwitcherMenu() {
    const btn = document.getElementById('profile-switch');
    const menu = document.getElementById('profile-switch-menu');
    if (!btn || !menu) return;
    const rect = btn.getBoundingClientRect();
    menu.style.top = `${Math.round(rect.bottom + 6)}px`;
    menu.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
  }

  function toggleSwitcherMenu(e) {
    if (e) e.stopPropagation();
    const menu = document.getElementById('profile-switch-menu');
    const btn = document.getElementById('profile-switch');
    if (!menu || !btn) return;
    if (menuOpen) {
      closeSwitcherMenu();
      return;
    }
    renderSwitcherMenu();
    positionSwitcherMenu();
    menu.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    menuOpen = true;
  }

  function renderSwitcherButton() {
    const api = getApi();
    const btn = document.getElementById('profile-switch');
    const avatar = document.getElementById('profile-switch-emoji');
    const nameEl = document.getElementById('profile-switch-name');
    if (!api || !btn) return;
    const active = api.getActive();
    if (!active) return;
    btn.title = `Profile: ${active.name} (click to switch)`;
    btn.style.setProperty('--profile-accent', active.color || '#8b5cf6');
    if (avatar) avatar.innerHTML = renderProfileIconSvg(active.emoji, active.color);
    if (nameEl) nameEl.textContent = active.name || 'Default';
  }

  function renderSwitcherMenu() {
    const api = getApi();
    const listEl = document.getElementById('profile-switch-menu-list');
    if (!api || !listEl) return;
    clearEl(listEl);

    const profiles = api.list();
    const activeId = api.getActiveId();
    for (let i = 0; i < profiles.length; i++) {
      const p = profiles[i];
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'profile-menu-item' + (p.id === activeId ? ' active' : '');
      item.setAttribute('role', 'menuitem');

      const dot = document.createElement('span');
      dot.className = 'profile-avatar-dot';
      dot.style.borderColor = p.color || '#8b5cf6';
      dot.innerHTML = renderProfileIconSvg(p.emoji, p.color);

      const name = document.createElement('span');
      name.className = 'profile-menu-name';
      name.textContent = p.name;

      item.appendChild(dot);
      item.appendChild(name);

      if (p.id === activeId) {
        const badge = document.createElement('span');
        badge.className = 'profile-active-dot';
        badge.textContent = 'Active';
        item.appendChild(badge);
      }

      item.addEventListener('click', () => switchTo(p.id));
      listEl.appendChild(item);
    }
  }

  function renderSettingsList() {
    const api = getApi();
    const listEl = document.getElementById('profiles-settings-list');
    if (!api || !listEl) return;
    clearEl(listEl);

    const profiles = api.list();
    const activeId = api.getActiveId();
    const total = profiles.length;

    for (let i = 0; i < profiles.length; i++) {
      const p = profiles[i];
      const isActive = p.id === activeId;
      const isDefault = p.id === 'default';

      const row = document.createElement('div');
      row.className = 'profile-row' + (isActive ? ' active' : '');
      row.dataset.profileId = p.id;

      const left = document.createElement('div');
      left.className = 'profile-row-info';

      const avatar = document.createElement('span');
      avatar.className = 'profile-avatar-badge';
      avatar.style.borderColor = p.color || '#8b5cf6';
      avatar.innerHTML = renderProfileIconSvg(p.emoji, p.color);

      const textWrap = document.createElement('div');
      textWrap.className = 'profile-row-text';

      const titleLine = document.createElement('div');
      titleLine.className = 'profile-row-title-line';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'profile-row-name';
      nameSpan.textContent = p.name;
      titleLine.appendChild(nameSpan);

      if (isActive) {
        const activeChip = document.createElement('span');
        activeChip.className = 'profile-chip-active';
        activeChip.textContent = 'Active';
        titleLine.appendChild(activeChip);
      }
      if (isDefault) {
        const defChip = document.createElement('span');
        defChip.className = 'profile-chip-default';
        defChip.textContent = 'Default';
        titleLine.appendChild(defChip);
      }

      const metaSpan = document.createElement('span');
      metaSpan.className = 'profile-row-meta';
      metaSpan.textContent = `ID: ${p.id}`;

      textWrap.appendChild(titleLine);
      textWrap.appendChild(metaSpan);
      left.appendChild(avatar);
      left.appendChild(textWrap);

      const actions = document.createElement('div');
      actions.className = 'profile-row-actions';

      if (!isActive) {
        const switchBtn = document.createElement('button');
        switchBtn.type = 'button';
        switchBtn.className = 'btn-pill-primary profile-action-btn';
        switchBtn.textContent = 'Switch';
        switchBtn.addEventListener('click', () => switchTo(p.id));
        actions.appendChild(switchBtn);
      }

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn-outline-pill profile-action-btn';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => openEditorModal(p.id));
      actions.appendChild(editBtn);

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'btn-outline-pill profile-action-btn profile-delete-btn';
      deleteBtn.textContent = 'Delete';
      const canDelete = !isActive && !isDefault && total > 1;
      deleteBtn.disabled = !canDelete;
      if (!canDelete) {
        deleteBtn.title = isDefault
          ? 'The default profile cannot be deleted'
          : (isActive ? 'Switch to another profile before deleting this one' : 'Cannot delete the last profile');
      }
      deleteBtn.addEventListener('click', () => {
        if (!canDelete) return;
        openDeleteModal(p.id);
      });
      actions.appendChild(deleteBtn);

      row.appendChild(left);
      row.appendChild(actions);
      listEl.appendChild(row);
    }
  }

  function renderPaletteSwatches(selectedColor) {
    const core = getCore();
    const wrap = document.getElementById('profile-color-swatches');
    const colorInput = document.getElementById('profile-editor-color');
    if (!wrap || !core) return;
    clearEl(wrap);
    const current = String(selectedColor || '#8b5cf6').toLowerCase();
    for (let i = 0; i < core.PROFILE_COLORS.length; i++) {
      const hex = core.PROFILE_COLORS[i];
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'profile-swatch' + (hex.toLowerCase() === current ? ' selected' : '');
      sw.style.background = hex;
      sw.title = hex;
      sw.setAttribute('aria-label', `Color ${hex}`);
      sw.addEventListener('click', () => {
        if (colorInput) colorInput.value = hex;
        wrap.querySelectorAll('.profile-swatch').forEach((n) => n.classList.remove('selected'));
        sw.classList.add('selected');
      });
      wrap.appendChild(sw);
    }
  }

  function renderEmojiChoices(selectedEmoji, accentColor) {
    const core = getCore();
    const wrap = document.getElementById('profile-editor-icon-grid') || document.getElementById('profile-emoji-choices');
    if (!wrap || !core) return;
    clearEl(wrap);
    const icons = core.PROFILE_ICONS || Object.keys(PROFILE_SVG_PATHS);
    const current = core.normalizeProfileIcon ? core.normalizeProfileIcon(selectedEmoji) : 'headphones';
    editingIcon = current;
    wrap.dataset.selectedIcon = current;
    for (let i = 0; i < icons.length; i++) {
      const iconId = icons[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'profile-icon-option' + (iconId === current ? ' selected' : '');
      btn.dataset.icon = iconId;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', String(iconId === current));
      btn.setAttribute('aria-label', iconId);
      btn.innerHTML = renderProfileIconSvg(iconId, accentColor);
      btn.addEventListener('click', () => {
        editingIcon = iconId;
        wrap.dataset.selectedIcon = iconId;
        wrap.querySelectorAll('.profile-icon-option').forEach((n) => {
          n.classList.remove('selected');
          n.setAttribute('aria-checked', 'false');
        });
        btn.classList.add('selected');
        btn.setAttribute('aria-checked', 'true');
      });
      wrap.appendChild(btn);
    }
  }

  function openEditorModal(profileId) {
    closeSwitcherMenu();
    const api = getApi();
    const modal = document.getElementById('profile-editor-modal');
    const titleEl = document.getElementById('profile-editor-title');
    const nameInput = document.getElementById('profile-editor-name');
    const emojiInput = document.getElementById('profile-editor-emoji');
    const colorInput = document.getElementById('profile-editor-color');
    const saveBtn = document.getElementById('btn-profile-editor-save');
    if (!api || !modal) return;

    editingId = profileId || null;
    const existing = editingId ? api.list().find((p) => p.id === editingId) : null;

    if (titleEl) titleEl.textContent = existing ? 'Edit profile' : 'Create profile';
    if (saveBtn) saveBtn.textContent = existing ? 'Save' : 'Create';
    const initialColor = existing ? existing.color : '#06b6d4';
    const initialEmoji = existing ? existing.emoji : 'headphones';
    if (nameInput) nameInput.value = existing ? existing.name : '';
    if (colorInput) colorInput.value = initialColor;

    renderPaletteSwatches(initialColor);
    renderEmojiChoices(initialEmoji, initialColor);
    setModalVisible(modal, true);
    if (nameInput) setTimeout(() => nameInput.focus(), 40);
  }

  function closeEditorModal() {
    editingId = null;
    setModalVisible(document.getElementById('profile-editor-modal'), false);
  }

  function handleEditorSave() {
    const api = getApi();
    const nameInput = document.getElementById('profile-editor-name');
    const emojiInput = document.getElementById('profile-editor-emoji');
    const colorInput = document.getElementById('profile-editor-color');
    if (!api) return;

    const name = nameInput ? nameInput.value.trim() : '';
    if (!name) {
      notify('Please enter a profile name', 'error');
      if (nameInput) nameInput.focus();
      return;
    }
    const patch = {
      name: name.slice(0, 24),
      emoji: editingIcon || 'headphones',
      color: colorInput ? colorInput.value.trim() : '#8b5cf6'
    };

    try {
      if (editingId) {
        api.update(editingId, patch);
        notify('Profile updated', 'success');
      } else {
        const res = api.create(patch);
        notify(`Created profile "${res.profile.name}"`, 'success');
      }
      closeEditorModal();
      renderAll();
    } catch (err) {
      notify(err && err.message ? err.message : 'Could not save profile', 'error');
    }
  }

  function openDeleteModal(profileId) {
    const api = getApi();
    const modal = document.getElementById('profile-delete-modal');
    const nameEl = document.getElementById('profile-delete-target-name');
    if (!api || !modal) return;
    const target = api.list().find((p) => p.id === profileId);
    if (!target) return;
    deletingId = profileId;
    if (nameEl) nameEl.textContent = target.name;
    setModalVisible(modal, true);
  }

  function closeDeleteModal() {
    deletingId = null;
    setModalVisible(document.getElementById('profile-delete-modal'), false);
  }

  async function handleConfirmDelete() {
    const api = getApi();
    const targetId = deletingId;
    if (!api || !targetId) return;

    try {
      if (window.electronAPI && typeof window.electronAPI.profilesDeleteData === 'function') {
        const mainRes = await window.electronAPI.profilesDeleteData(targetId);
        if (!mainRes || !mainRes.success) {
          throw new Error((mainRes && mainRes.error) || 'Failed to delete profile vault data');
        }
      }
      api.remove(targetId);
      closeDeleteModal();
      renderAll();
      notify('Profile deleted', 'success');
    } catch (err) {
      notify(err && err.message ? err.message : 'Failed to delete profile', 'error');
    }
  }

  async function handleExportBackup() {
    const api = getApi();
    if (!api) return;
    try {
      const active = api.getActive();
      let librarySnapshot = null;
      if (window.electronAPI && window.electronAPI.libraryDb && typeof window.electronAPI.libraryDb.loadAll === 'function') {
        try {
          const libRes = await window.electronAPI.libraryDb.loadAll('default', active.id);
          if (libRes && libRes.success && libRes.data) {
            librarySnapshot = {
              albums: Array.isArray(libRes.data.albums) ? libRes.data.albums : [],
              playlists: Array.isArray(libRes.data.playlists) ? libRes.data.playlists : [],
              favorites: Array.isArray(libRes.data.favorites) ? libRes.data.favorites : [],
              history: Array.isArray(libRes.data.history) ? libRes.data.history : []
            };
          }
        } catch (_) {}
      }
      const backup = api.exportBackup(active.id, librarySnapshot ? { librarySnapshot } : undefined);
      const safeName = String(active.name || 'profile').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'profile';
      const fileName = `eclipse-profile-${safeName}.json`;

      if (window.electronAPI && typeof window.electronAPI.profilesExportBackup === 'function') {
        const res = await window.electronAPI.profilesExportBackup({ fileName, backup });
        if (res && res.success) {
          notify('Profile backup exported (secrets & sync keys excluded)', 'success');
        } else if (res && !res.canceled) {
          notify(res.error || 'Backup export failed', 'error');
        }
        return;
      }

      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify('Profile backup exported', 'success');
    } catch (err) {
      notify(err && err.message ? err.message : 'Backup export failed', 'error');
    }
  }

  async function handleImportBackup() {
    const api = getApi();
    if (!api) return;
    try {
      if (!window.electronAPI || typeof window.electronAPI.profilesImportBackup !== 'function') {
        notify('Backup import requires the desktop app', 'error');
        return;
      }
      const res = await window.electronAPI.profilesImportBackup();
      if (res && res.canceled) return;
      if (!res || !res.success || !res.backup) {
        notify((res && res.error) || 'Invalid backup file', 'error');
        return;
      }

      const activeId = api.getActiveId();
      const imported = api.importBackup(res.backup, activeId);
      if (!imported || !imported.ok) {
        notify((imported && imported.error) || 'Backup import failed', 'error');
        return;
      }

      if (imported.librarySnapshot && window.electronAPI.libraryDb) {
        const snap = imported.librarySnapshot;
        if (Array.isArray(snap.albums) && typeof window.electronAPI.libraryDb.replaceAllAlbums === 'function') {
          await window.electronAPI.libraryDb.replaceAllAlbums(snap.albums, activeId);
        }
        if (Array.isArray(snap.playlists) && typeof window.electronAPI.libraryDb.replaceAllPlaylists === 'function') {
          await window.electronAPI.libraryDb.replaceAllPlaylists(snap.playlists, activeId);
        }
        if (Array.isArray(snap.favorites) && typeof window.electronAPI.libraryDb.saveFavorites === 'function') {
          await window.electronAPI.libraryDb.saveFavorites(snap.favorites, 'default', activeId);
        }
      }

      if (window.electronAPI && typeof window.electronAPI.storageSaveSync === 'function' && window.__ECLIPSE_STORAGE_MAP__) {
        try { window.electronAPI.storageSaveSync(window.__ECLIPSE_STORAGE_MAP__); } catch (_) {}
      }

      const skipped = (res.strippedKeys && res.strippedKeys.length) || (imported.strippedKeys && imported.strippedKeys.length) || 0;
      notify(
        skipped > 0
          ? `Backup imported (${imported.importedKeys} keys, ${skipped} secret/disallowed keys skipped). Reloading...`
          : `Backup imported (${imported.importedKeys} keys). Reloading...`,
        'success'
      );
      setTimeout(() => window.location.reload(), 300);
    } catch (err) {
      notify(err && err.message ? err.message : 'Backup import failed', 'error');
    }
  }

  function openManageProfilesInSettings() {
    closeSwitcherMenu();
    const navBtn = document.getElementById('nav-settings');
    if (navBtn) navBtn.click();
    setTimeout(() => {
      const tab = document.getElementById('settings-tab-integrations');
      if (tab) tab.click();
      setTimeout(() => {
        const card = document.getElementById('card-profiles');
        if (card && typeof card.scrollIntoView === 'function') {
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          card.classList.add('settings-target-highlight');
          setTimeout(() => card.classList.remove('settings-target-highlight'), 1400);
        }
      }, 60);
    }, 40);
  }

  function renderAll() {
    renderSwitcherButton();
    renderSwitcherMenu();
    renderSettingsList();
  }

  function bindEvents() {
    const switchBtn = document.getElementById('profile-switch');
    if (switchBtn) switchBtn.addEventListener('click', toggleSwitcherMenu);

    const menuCreate = document.getElementById('btn-profile-menu-create');
    if (menuCreate) menuCreate.addEventListener('click', () => openEditorModal(null));

    const menuManage = document.getElementById('btn-profile-menu-manage');
    if (menuManage) menuManage.addEventListener('click', openManageProfilesInSettings);

    const settingsCreate = document.getElementById('btn-profiles-create');
    if (settingsCreate) settingsCreate.addEventListener('click', () => openEditorModal(null));

    const exportBtn = document.getElementById('btn-profiles-export-backup');
    if (exportBtn) exportBtn.addEventListener('click', handleExportBackup);

    const importBtn = document.getElementById('btn-profiles-import-backup');
    if (importBtn) importBtn.addEventListener('click', handleImportBackup);

    const editorSave = document.getElementById('btn-profile-editor-save');
    if (editorSave) editorSave.addEventListener('click', handleEditorSave);

    const editorCancel = document.getElementById('btn-profile-editor-cancel');
    if (editorCancel) editorCancel.addEventListener('click', closeEditorModal);

    const editorModal = document.getElementById('profile-editor-modal');
    if (editorModal) {
      editorModal.addEventListener('click', (e) => {
        if (e.target === editorModal) closeEditorModal();
      });
    }

    const editorName = document.getElementById('profile-editor-name');
    if (editorName) {
      editorName.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') handleEditorSave();
        if (e.key === 'Escape') closeEditorModal();
      });
    }

    const deleteConfirm = document.getElementById('btn-profile-delete-confirm');
    if (deleteConfirm) deleteConfirm.addEventListener('click', handleConfirmDelete);

    const deleteCancel = document.getElementById('btn-profile-delete-cancel');
    if (deleteCancel) deleteCancel.addEventListener('click', closeDeleteModal);

    const deleteModal = document.getElementById('profile-delete-modal');
    if (deleteModal) {
      deleteModal.addEventListener('click', (e) => {
        if (e.target === deleteModal) closeDeleteModal();
      });
    }

    document.addEventListener('click', (e) => {
      if (!menuOpen) return;
      const menu = document.getElementById('profile-switch-menu');
      const btn = document.getElementById('profile-switch');
      if (menu && menu.contains(e.target)) return;
      if (btn && btn.contains(e.target)) return;
      closeSwitcherMenu();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (menuOpen) closeSwitcherMenu();
      }
    });

    window.addEventListener('resize', () => {
      if (menuOpen) positionSwitcherMenu();
    });
  }

  function start() {
    renderAll();
    bindEvents();
  }

  window.EclipseProfilesUI = {
    renderAll,
    switchTo,
    openCreateModal: () => openEditorModal(null),
    openEditModal: (id) => openEditorModal(id)
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
