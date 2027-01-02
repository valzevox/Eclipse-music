// d:\Eclipse\eclipse-pc\src\renderer\update-notifier.js
// Eclipse Enterprise Auto-Update Notifier & Changelog Viewer
(async () => {
  const REPO = 'valzevox/Eclipse-music';
  const SNOOZE = 24 * 3600 * 1000;

  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  };

  let CURRENT_VER = '1.4.16';
  if (window.electronAPI && typeof window.electronAPI.getAppVersion === 'function') {
    try {
      const v = await window.electronAPI.getAppVersion();
      if (v) CURRENT_VER = String(v).replace(/^v/i, '').trim();
    } catch (_) {}
  }

  function parseVer(v) {
    return String(v || '').replace(/^v/i, '').trim().split('.').map((n) => parseInt(n, 10) || 0);
  }

  function isNewerVer(remote, local) {
    const r = parseVer(remote);
    const l = parseVer(local);
    const len = Math.max(r.length, l.length);
    for (let i = 0; i < len; i++) {
      if ((r[i] || 0) > (l[i] || 0)) return true;
      if ((r[i] || 0) < (l[i] || 0)) return false;
    }
    return false;
  }

  function renderMarkdown(md) {
    if (!md) return '<p>No changelog details provided.</p>';
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const inline = (s) => esc(s)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code style="background:rgba(255,255,255,0.1);padding:2px 6px;border-radius:5px;font-size:0.92em;font-family:monospace;">$1</code>');

    const lines = String(md).split(/\r?\n/);
    let out = '';
    let inCodeBlock = false;
    let codeContent = '';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const t = line.trim();

      if (t.startsWith('```')) {
        if (!inCodeBlock) {
          inCodeBlock = true;
          codeContent = '';
        } else {
          inCodeBlock = false;
          out += `<pre style="background:rgba(0,0,0,0.45);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:10px 12px;font-family:monospace;font-size:11px;overflow-x:auto;color:#a1a1aa;margin:6px 0;"><code>${esc(codeContent.trim())}</code></pre>`;
        }
        continue;
      }

      if (inCodeBlock) {
        codeContent += (codeContent ? '\n' : '') + line;
        continue;
      }

      if (!t || t.startsWith('<!--')) continue;
      if (t.startsWith('#### ')) {
        out += '<h5 style="margin:10px 0 4px;color:#e4e4e7;font-size:13px;font-weight:600;">' + inline(t.slice(5)) + '</h5>';
      } else if (t.startsWith('### ')) {
        out += '<h4 style="margin:12px 0 6px;color:#fff;font-size:14px;font-weight:700;">' + inline(t.slice(4)) + '</h4>';
      } else if (t.startsWith('## ')) {
        out += '<h3 style="margin:14px 0 8px;color:#fff;font-size:15px;font-weight:700;">' + inline(t.slice(3)) + '</h3>';
      } else if (t.startsWith('# ')) {
        out += '<h3 style="margin:14px 0 8px;color:#fff;font-size:16px;font-weight:700;">' + inline(t.slice(2)) + '</h3>';
      } else if (t.startsWith('- ') || t.startsWith('* ')) {
        out += '<div style="display:flex;gap:8px;margin:5px 0;line-height:1.45;"><span style="color:var(--md-sys-color-primary,#B69DF8);flex-shrink:0;">•</span><span>' + inline(t.slice(2)) + '</span></div>';
      } else {
        out += '<p style="margin:4px 0;line-height:1.45;">' + inline(t) + '</p>';
      }
    }

    if (inCodeBlock && codeContent) {
      out += `<pre style="background:rgba(0,0,0,0.45);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:10px 12px;font-family:monospace;font-size:11px;overflow-x:auto;color:#a1a1aa;margin:6px 0;"><code>${esc(codeContent.trim())}</code></pre>`;
    }

    return out;
  }

  function openExternal(url) {
    if (!url) return;
    try {
      if (window.electronAPI && typeof window.electronAPI.openExternal === 'function') {
        window.electronAPI.openExternal(url);
        return;
      }
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (_) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  // Periodic playback state snapshot sync to Main Process (every 10s)
  setInterval(() => {
    try {
      const audio = document.querySelector('audio');
      if (audio && window.electronAPI && window.electronAPI.syncPlaybackState) {
        window.electronAPI.syncPlaybackState({
          currentTime: audio.currentTime || 0,
          paused: audio.paused,
          volume: audio.volume || 1,
          savedAt: Date.now()
        });
      }
    } catch (_) {}
  }, 10000).unref?.();

  // Hook playback state persistence request from main process
  if (window.electronAPI && window.electronAPI.onPlaybackPersistReq) {
    window.electronAPI.onPlaybackPersistReq(() => {
      try {
        const audio = document.querySelector('audio');
        const state = {
          currentTime: audio ? audio.currentTime : 0,
          paused: audio ? audio.paused : true,
          volume: audio ? audio.volume : 1,
          savedAt: Date.now()
        };
        localStorage.setItem('eclipse_playback_resume', JSON.stringify(state));
      } catch (_) {}
    });
  }

  let modalEl = null;
  function showUpdateModal(update, mode = 'update') {
    if (modalEl) modalEl.remove();
    modalEl = document.createElement('div');
    modalEl.style.cssText = 'position:fixed;inset:0;z-index:999998;background:rgba(0,0,0,0.72);backdrop-filter:blur(14px);display:flex;align-items:center;justify-content:center;padding:20px;';

    const isChangelog = mode === 'changelog';
    const isBlocked = mode === 'blocked';
    const isMandatory = mode === 'mandatory';
    const isNoSafeTarget = mode === 'no-safe-target';

    let title = "Bản Cập Nhật Mới";
    let subtitle = `Eclipse v${update.version} • Bản phát hành chính thức`;
    let actionBtnText = "Tải & Cài Đặt";

    if (isChangelog) {
      title = "Có Gì Mới Trong Eclipse";
      subtitle = `Eclipse v${update.version} • Vừa cập nhật`;
      actionBtnText = "Đã Hiểu";
    } else if (isNoSafeTarget) {
      title = "Cảnh Báo Thu Hồi Bản Phát Hành";
      subtitle = `Phiên bản hiện tại (v${CURRENT_VER}) đã bị thu hồi`;
      actionBtnText = "Đã Hiểu";
    } else if (isBlocked) {
      title = "Cảnh Báo Phiên Bản Lỗi";
      subtitle = `Phiên bản hiện tại (v${CURRENT_VER}) đã bị thu hồi do lỗi`;
      actionBtnText = "Cập Nhật Ngay";
    } else if (isMandatory) {
      title = "Yêu Cầu Cập Nhật Bắt Buộc";
      subtitle = `Yêu cầu tối thiểu v${update.minSupported || update.version}`;
      actionBtnText = "Cập Nhật Ngay";
    }

    let html = '<div style="width:100%;max-width:470px;max-height:85vh;background:var(--md-sys-color-surface-container-high,#1A1922);border:1px solid rgba(255,255,255,0.14);border-radius:28px;padding:24px;display:flex;flex-direction:column;gap:16px;box-shadow:0 24px 60px rgba(0,0,0,0.7);color:var(--md-sys-color-on-surface,#fff);animation:popupFadeIn 0.25s cubic-bezier(0.2, 0, 0, 1);">';
    html += '<div style="display:flex;align-items:center;gap:14px;">';
    html += `<div style="width:48px;height:48px;border-radius:24px;background:${isBlocked ? 'rgba(255,80,80,0.2)' : 'rgba(182,157,248,0.2)'};display:flex;align-items:center;justify-content:center;color:${isBlocked ? '#ff5050' : 'var(--md-sys-color-primary,#B69DF8)'};flex-shrink:0;">`;
    html += '<svg viewBox="0 0 512 512" width="28" height="28" fill="currentColor"><path d="M256 36C134.497 36 36 134.497 36 256C36 377.503 134.497 476 256 476C330.185 476 395.816 439.298 435.691 383.105C411.519 401.181 381.471 411.9 348.9 411.9C268.819 411.9 203.9 346.981 203.9 266.9C203.9 186.819 268.819 121.9 348.9 121.9C381.471 121.9 411.519 132.619 435.691 150.695C395.816 94.502 330.185 36 256 36ZM372 204C364.268 204 358 210.268 358 218V316C358 323.732 364.268 330 372 330C379.732 330 386 323.732 386 316V218C386 210.268 379.732 204 372 204ZM424 176C416.268 176 410 182.268 410 190V344C410 351.732 416.268 358 424 358C431.732 358 438 351.732 438 344V190C438 182.268 431.732 176 424 176ZM320 236C312.268 236 306 242.268 306 250V284C306 291.732 312.268 298 320 298C327.732 298 334 291.732 334 284V250C334 242.268 327.732 236 320 236Z"/></svg>';
    html += '</div>';
    html += '<div style="flex:1;min-width:0;">';
    html += `<div style="font-weight:700;font-size:18px;letter-spacing:-0.3px;color:${isBlocked ? '#ff7b7b' : '#fff'};">${title}</div>`;
    html += '<div style="font-size:13px;opacity:0.75;">' + subtitle + '</div>';
    html += '</div></div>';

    html += '<div style="overflow-y:auto;max-height:44vh;padding:16px;background:rgba(0,0,0,0.28);border:1px solid rgba(255,255,255,0.06);border-radius:20px;font-size:13px;color:#D4D4D8;line-height:1.5;">' + renderMarkdown(update.releaseNotes || update.notes) + '</div>';

    // Progress bar wrap
    html += '<div id="eclipse-upd-progress-wrap" style="display:none;flex-direction:column;gap:6px;">';
    html += '<div style="display:flex;justify-content:space-between;font-size:12px;opacity:0.8;"><span id="eclipse-upd-status-text">Đang tải bản cập nhật…</span><span id="eclipse-upd-pct-text">0%</span></div>';
    html += '<div style="height:6px;width:100%;background:rgba(255,255,255,0.12);border-radius:3px;overflow:hidden;"><div id="eclipse-upd-bar" style="height:100%;width:0%;background:var(--md-sys-color-primary,#B69DF8);transition:width 0.2s ease;"></div></div>';
    html += '</div>';

    const themeRollout = isChangelog && update.themeRollout && update.themeRollout.active ? update.themeRollout : null;
    if (themeRollout) {
      const notif = (themeRollout.entry && themeRollout.entry.notification) || {};
      const rTitle = notif.title || 'Giao diện mới đã được áp dụng';
      const rDesc = notif.description || 'Bạn có thể giữ giao diện mới, hoàn tác về giao diện trước đó, hoặc mở Cài đặt Giao diện.';
      const keepLabel = notif.keepLabel || 'Giữ giao diện mới';
      const revertLabel = notif.revertLabel || 'Hoàn tác';
      const settingsLabel = notif.settingsLabel || 'Cài đặt Giao diện';
      html += '<div id="eclipse-upd-theme-rollout" style="background:rgba(182,157,248,0.1);border:1px solid rgba(182,157,248,0.28);border-radius:16px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;">';
      html += `<div style="font-size:13px;font-weight:700;color:#fff;">${rTitle}</div>`;
      html += `<div style="font-size:12px;line-height:1.45;color:rgba(255,255,255,0.8);">${rDesc}</div>`;
      html += '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:2px;">';
      html += `<button type="button" id="eclipse-upd-theme-keep" style="padding:7px 12px;border-radius:999px;background:var(--md-sys-color-primary,#B69DF8);color:#121214;font-weight:700;font-size:12px;cursor:pointer;border:none;">${keepLabel}</button>`;
      html += `<button type="button" id="eclipse-upd-theme-revert" style="padding:7px 12px;border-radius:999px;background:rgba(255,255,255,0.12);color:#fff;font-weight:600;font-size:12px;cursor:pointer;border:none;">${revertLabel}</button>`;
      html += `<button type="button" id="eclipse-upd-theme-settings" style="padding:7px 12px;border-radius:999px;background:transparent;color:var(--md-sys-color-primary,#B69DF8);font-weight:600;font-size:12px;cursor:pointer;border:1px solid rgba(182,157,248,0.4);">${settingsLabel}</button>`;
      html += '</div></div>';
    }

    // Buttons
    html += '<div style="display:flex;justify-content:flex-end;gap:10px;margin-top:6px;">';
    if (!isChangelog && !isBlocked && !isMandatory) {
      html += '<button type="button" id="eclipse-upd-later" style="padding:11px 18px;border-radius:999px;background:rgba(255,255,255,0.08);color:#D4D4D8;font-weight:600;font-size:13px;cursor:pointer;border:none;">Để Sau</button>';
      html += '<button type="button" id="eclipse-upd-on-quit" style="display:none;padding:11px 18px;border-radius:999px;background:rgba(255,255,255,0.14);color:#fff;font-weight:600;font-size:13px;cursor:pointer;border:none;">Cài Khi Thoát App</button>';
    }
    html += `<button type="button" id="eclipse-upd-go" style="padding:11px 22px;border-radius:999px;background:var(--md-sys-color-primary,#B69DF8);color:#121214;font-weight:700;font-size:13px;cursor:pointer;border:none;">${actionBtnText}</button>`;
    html += '</div></div>';

    modalEl.innerHTML = html;
    document.body.appendChild(modalEl);

    if (themeRollout && window.EclipseReleaseThemeRollout) {
      const keepBtn = modalEl.querySelector('#eclipse-upd-theme-keep');
      const revertBtn = modalEl.querySelector('#eclipse-upd-theme-revert');
      const settingsBtn = modalEl.querySelector('#eclipse-upd-theme-settings');
      const box = modalEl.querySelector('#eclipse-upd-theme-rollout');
      if (keepBtn) {
        keepBtn.addEventListener('click', () => {
          window.EclipseReleaseThemeRollout.keepRolloutTheme({ storage: localStorage });
          if (box) box.style.display = 'none';
        });
      }
      if (revertBtn) {
        revertBtn.addEventListener('click', () => {
          window.EclipseReleaseThemeRollout.revertRolloutTheme({ storage: localStorage, root: window });
          if (box) box.style.display = 'none';
        });
      }
      if (settingsBtn) {
        settingsBtn.addEventListener('click', () => {
          const navSettings = document.getElementById('nav-settings') || document.querySelector('[data-nav="settings"]');
          if (navSettings) navSettings.click();
          modalEl.remove();
          modalEl = null;
        });
      }
    }

    const laterBtn = modalEl.querySelector('#eclipse-upd-later');
    if (laterBtn) {
      laterBtn.addEventListener('click', () => {
        store.set('eclipse_update_snooze', { ver: update.version, until: Date.now() + SNOOZE });
        modalEl.remove();
        modalEl = null;
      });
    }

    const onQuitBtn = modalEl.querySelector('#eclipse-upd-on-quit');
    if (onQuitBtn) {
      onQuitBtn.addEventListener('click', () => {
        if (window.electronAPI && window.electronAPI.installUpdateOnQuit) {
          window.electronAPI.installUpdateOnQuit();
        }
        modalEl.remove();
        modalEl = null;
      });
    }

    const goBtn = modalEl.querySelector('#eclipse-upd-go');
    goBtn.addEventListener('click', () => {
      if (isChangelog || isNoSafeTarget) {
        modalEl.remove();
        modalEl = null;
        return;
      }

      const progWrap = modalEl.querySelector('#eclipse-upd-progress-wrap');
      const bar = modalEl.querySelector('#eclipse-upd-bar');
      const statusTxt = modalEl.querySelector('#eclipse-upd-status-text');
      const pctTxt = modalEl.querySelector('#eclipse-upd-pct-text');

      if (window.electronAPI && typeof window.electronAPI.installUpdateNow === 'function') {
        goBtn.disabled = true;
        goBtn.style.opacity = '0.6';
        if (laterBtn) laterBtn.style.display = 'none';
        if (progWrap) progWrap.style.display = 'flex';

        Promise.resolve(window.electronAPI.installUpdateNow()).catch((err) => {
          goBtn.disabled = false;
          goBtn.style.opacity = '1';
          if (laterBtn) laterBtn.style.display = '';
          if (statusTxt) statusTxt.textContent = (err && err.message) ? err.message : 'Failed to launch installer';
        });
        return;
      }

      openExternal(update.downloadUrl || update.url);
      modalEl.remove();
      modalEl = null;
    });
  }

  // Register Electron IPC listeners
  if (window.electronAPI) {
    if (window.electronAPI.onUpdateAvailable) {
      window.electronAPI.onUpdateAvailable((data) => {
        // Cache release notes for post-update "What's New" changelog modal
        if (data && data.version && (data.releaseNotes || data.notes)) {
          store.set(`eclipse_release_notes_${data.version}`, data.releaseNotes || data.notes);
        }
        const snooze = store.get('eclipse_update_snooze');
        if (snooze && snooze.ver === data.version && snooze.until > Date.now()) return;
        showUpdateModal(data, 'update');
      });
    }

    if (window.electronAPI.onUpdateNotAvailable) {
      window.electronAPI.onUpdateNotAvailable((d) => {
        if (!d || !d.manual) return;
        const ver = (d && d.version) ? String(d.version).replace(/^v/i, '') : CURRENT_VER;
        const msg = `Eclipse is up to date (v${ver}).`;
        const statusEl = document.getElementById('update-status');
        if (statusEl) statusEl.textContent = msg;
        if (typeof window.showToast === 'function') {
          window.showToast(msg, 'success');
        }
      });
    }

    if (window.electronAPI.onUpdateProgress) {
      window.electronAPI.onUpdateProgress((d) => {
        const modal = document.querySelector('#eclipse-upd-progress-wrap');
        const bar = document.querySelector('#eclipse-upd-bar');
        const pctTxt = document.querySelector('#eclipse-upd-pct-text');
        const statusTxt = document.querySelector('#eclipse-upd-status-text');
        if (modal) modal.style.display = 'flex';
        const pct = d.percent || 0;
        if (bar) bar.style.width = pct + '%';
        if (pctTxt) pctTxt.textContent = pct + '%';
        if (statusTxt) statusTxt.textContent = pct >= 100 ? 'Đang chuẩn bị cài đặt...' : `Đang tải bản cập nhật (${pct}%)...`;
      });
    }

    if (window.electronAPI.onUpdateReady) {
      window.electronAPI.onUpdateReady((d) => {
        const onQuitBtn = document.querySelector('#eclipse-upd-on-quit');
        const goBtn = document.querySelector('#eclipse-upd-go');
        const statusTxt = document.querySelector('#eclipse-upd-status-text');
        if (onQuitBtn) onQuitBtn.style.display = 'inline-block';
        if (goBtn) {
          goBtn.disabled = false;
          goBtn.style.opacity = '1';
          goBtn.textContent = 'Khởi Động Lại Ngay';
        }
        if (statusTxt) statusTxt.textContent = 'Đã tải xong và xác thực SHA-512 an toàn.';
      });
    }

    if (window.electronAPI.onUpdateError) {
      window.electronAPI.onUpdateError((err) => {
        const statusTxt = document.querySelector('#eclipse-upd-status-text');
        const goBtn = document.querySelector('#eclipse-upd-go');
        const laterBtn = document.querySelector('#eclipse-upd-later');
        if (statusTxt) {
          statusTxt.textContent = (err && err.message) ? err.message : 'Cập nhật thất bại';
          statusTxt.style.color = '#ff7b7b';
        }
        if (goBtn) {
          goBtn.disabled = false;
          goBtn.style.opacity = '1';
          goBtn.textContent = 'Thử Lại';
        }
        if (laterBtn) laterBtn.style.display = 'inline-block';
      });
    }

    if (window.electronAPI.onUpdateCurrentBlocked) {
      window.electronAPI.onUpdateCurrentBlocked((d) => {
        showUpdateModal({
          version: d.target,
          releaseNotes: `### CẢNH BÁO BẢO MẬT & TÍNH ỔN ĐỊNH\n\nPhiên bản hiện tại (**v${d.current}**) đã bị thu hồi do lỗi nghiêm trọng.\n\nVui lòng nâng cấp ngay lên **v${d.target}** để đảm bảo ứng dụng không bị crash.`
        }, 'blocked');
      });
    }

    if (window.electronAPI.onUpdateMandatory) {
      window.electronAPI.onUpdateMandatory((d) => {
        showUpdateModal({
          version: d.minSupported,
          minSupported: d.minSupported,
          releaseNotes: `### YÊU CẦU CẬP NHẬT TỐI THIỂU\n\nEclipse yêu cầu tối thiểu phiên bản **v${d.minSupported}** để duy trì kết nối hệ thống.`
        }, 'mandatory');
      });
    }

    if (window.electronAPI.onUpdateNoSafeTarget) {
      window.electronAPI.onUpdateNoSafeTarget((d) => {
        showUpdateModal({
          version: d.current,
          releaseNotes: `### CẢNH BÁO BẢN PHÁT HÀNH LỖI\n\n${d.reason || 'Bản hiện tại bị thu hồi và bản mục tiêu cũng đang bị lỗi. Vui lòng quay lại sau.'}`
        }, 'no-safe-target');
      });
    }
  }

  // Validate runtime release-theme-actions.json registry schema before rollout evaluation
  function isPlainObject(val) {
    return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
  }

  function isValidSemverKey(key) {
    return typeof key === 'string' && /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(key.trim());
  }

  function normalizeVersionKey(ver) {
    return String(ver || '').trim().replace(/^v/i, '');
  }

  function findRegistryReleaseEntry(registry, currentVersion) {
    if (!isPlainObject(registry) || !isPlainObject(registry.releases)) return null;
    if (Object.prototype.hasOwnProperty.call(registry.releases, currentVersion)) {
      return registry.releases[currentVersion];
    }
    const target = normalizeVersionKey(currentVersion);
    const keys = Object.keys(registry.releases);
    for (let i = 0; i < keys.length; i++) {
      if (normalizeVersionKey(keys[i]) === target) {
        return registry.releases[keys[i]];
      }
    }
    return null;
  }

  function readAndVerifyPersistedRolloutState(store, rolloutApi, state, contextLabel) {
    if (!rolloutApi || typeof rolloutApi.STATE_KEY !== 'string' || !rolloutApi.STATE_KEY) {
      return `${contextLabel} requires rolloutApi.STATE_KEY`;
    }
    if (!store || typeof store.get !== 'function') {
      return `${contextLabel} requires a valid store`;
    }
    const rawPersisted = store.get(rolloutApi.STATE_KEY);
    if (rawPersisted === null || rawPersisted === undefined || rawPersisted === '') {
      return `${contextLabel} missing persisted rollout state`;
    }
    let persisted = rawPersisted;
    if (typeof rawPersisted === 'string') {
      try {
        persisted = JSON.parse(rawPersisted);
      } catch (_err) {
        return `${contextLabel} persisted rollout state is malformed JSON`;
      }
    }
    if (!isPlainObject(persisted)) {
      return `${contextLabel} persisted rollout state must be an object`;
    }
    if (persisted.version !== state.version) {
      return `${contextLabel} persisted version (${persisted.version}) does not match ${state.version}`;
    }
    if (persisted.status !== state.status) {
      return `${contextLabel} persisted status (${persisted.status}) does not match ${state.status}`;
    }
    if (persisted.themeId !== state.themeId) {
      return `${contextLabel} persisted themeId (${persisted.themeId}) does not match ${state.themeId}`;
    }
    return null;
  }

  function validateRolloutResult(result, currentVersion, rolloutApi, registry, store) {
    if (!isPlainObject(result)) {
      return 'rollout result must be a non-null object';
    }
    if (typeof result.active !== 'boolean') {
      return 'rollout result.active must be a boolean';
    }
    if (result.active === true) {
      const state = result.state;
      if (!isPlainObject(state)) {
        return 'active rollout requires a valid state object';
      }
      if (state.version !== currentVersion) {
        return `active rollout state.version (${state.version}) does not match ${currentVersion}`;
      }
      if (state.status !== 'applied') {
        return `active rollout state.status must be "applied", got "${state.status}"`;
      }
      if (typeof state.themeId !== 'string' || !state.themeId.trim()) {
        return 'active rollout state.themeId must be a non-empty string';
      }
      if (!rolloutApi || typeof rolloutApi.getAdapter !== 'function' || !rolloutApi.getAdapter(state.themeId)) {
        return `active rollout themeId "${state.themeId}" is not allowlisted`;
      }
      return readAndVerifyPersistedRolloutState(store, rolloutApi, state, 'active rollout');
    }

    if (result.reason === 'no-rollout-configured') {
      const entry = findRegistryReleaseEntry(registry, currentVersion);
      if (entry && entry.autoApplyOnUpgrade === true) {
        return `no-rollout-configured contradicts registry autoApplyOnUpgrade=true for ${currentVersion}`;
      }
      return null;
    }
    if (result.reason === 'already-resolved' || result.reason === 'already-reverted') {
      const expectedStatus = result.reason === 'already-resolved' ? 'resolved' : 'reverted';
      const state = result.state;
      if (!isPlainObject(state)) {
        return `${result.reason} requires a valid state object`;
      }
      if (state.version !== currentVersion) {
        return `${result.reason} state.version (${state.version}) does not match ${currentVersion}`;
      }
      if (state.status !== expectedStatus) {
        return `${result.reason} state.status must be "${expectedStatus}", got "${state.status}"`;
      }
      if (typeof state.themeId !== 'string' || !state.themeId.trim()) {
        return `${result.reason} state.themeId must be a non-empty string`;
      }
      if (!rolloutApi || typeof rolloutApi.getAdapter !== 'function' || !rolloutApi.getAdapter(state.themeId)) {
        return `${result.reason} themeId "${state.themeId}" is not allowlisted`;
      }
      return readAndVerifyPersistedRolloutState(store, rolloutApi, state, result.reason);
    }
    return `unexpected inactive rollout reason "${result.reason}"`;
  }

  function validateReleaseRegistry(registry, rolloutApi) {
    if (!isPlainObject(registry)) return 'registry is not a plain object';
    if (registry.schemaVersion !== 1) return 'unsupported schemaVersion';
    if (!isPlainObject(registry.releases)) return 'releases must be a plain object';

    const releaseKeys = Object.keys(registry.releases);
    for (let i = 0; i < releaseKeys.length; i++) {
      const verKey = releaseKeys[i];
      if (!isValidSemverKey(verKey)) return `invalid semver release key: ${verKey}`;
      const entry = registry.releases[verKey];
      if (!isPlainObject(entry)) return `invalid release entry for ${verKey}`;

      if (!Array.isArray(entry.introducedThemeIds) || entry.introducedThemeIds.length === 0) {
        return `introducedThemeIds must be a non-empty array for ${verKey}`;
      }
      const seenThemes = new Set();
      for (let j = 0; j < entry.introducedThemeIds.length; j++) {
        const tid = entry.introducedThemeIds[j];
        if (typeof tid !== 'string' || !tid.trim()) {
          return `invalid theme ID in introducedThemeIds for ${verKey}`;
        }
        if (seenThemes.has(tid)) {
          return `duplicate theme ID ${tid} in introducedThemeIds for ${verKey}`;
        }
        seenThemes.add(tid);
        if (!rolloutApi || typeof rolloutApi.getAdapter !== 'function' || !rolloutApi.getAdapter(tid)) {
          return `unallowlisted theme ID ${tid} for ${verKey}`;
        }
      }

      if (typeof entry.featuredThemeId !== 'string' || !entry.featuredThemeId.trim() || !seenThemes.has(entry.featuredThemeId)) {
        return `featuredThemeId must be a non-empty string in introducedThemeIds for ${verKey}`;
      }

      if (entry.autoApplyOnUpgrade !== undefined && typeof entry.autoApplyOnUpgrade !== 'boolean') {
        return `autoApplyOnUpgrade must be a boolean for ${verKey}`;
      }

      if (!isPlainObject(entry.notification)) {
        return `notification must be a plain object for ${verKey}`;
      }
      const notifFields = ['title', 'description', 'keepLabel', 'revertLabel', 'settingsLabel'];
      for (let k = 0; k < notifFields.length; k++) {
        const f = notifFields[k];
        if (typeof entry.notification[f] !== 'string' || !entry.notification[f].trim()) {
          return `notification.${f} must be a non-empty string for ${verKey}`;
        }
      }
    }

    return null;
  }

  // Handle post-update changelog (Got it) & rollout crash/decision recovery
  const lastSeenVer = store.get('eclipse_last_seen_version');
  if (lastSeenVer && isNewerVer(CURRENT_VER, lastSeenVer)) {
    (async () => {
      let themeRollout = null;
      let rolloutEvaluated = false;
      try {
        const rolloutApi = window.EclipseReleaseThemeRollout;
        if (rolloutApi && typeof rolloutApi.evaluateUpgradeRollout === 'function') {
          const regRes = await fetch('../shared/release-theme-actions.json');
          if (regRes.ok) {
            const registry = await regRes.json();
            const schemaError = validateReleaseRegistry(registry, rolloutApi);
            if (!schemaError) {
              const candidateRollout = rolloutApi.evaluateUpgradeRollout({
                currentVersion: CURRENT_VER,
                lastSeenVersion: lastSeenVer,
                registry,
                storage: localStorage,
                root: window
              });
              const resultError = validateRolloutResult(candidateRollout, CURRENT_VER, rolloutApi, registry, store);
              if (!resultError) {
                themeRollout = candidateRollout;
                rolloutEvaluated = true;
              } else {
                console.warn('[UpdateNotifier] Invalid release theme rollout result:', resultError);
              }
            } else {
              console.warn('[UpdateNotifier] Invalid release theme registry:', schemaError);
            }
          } else {
            console.warn('[UpdateNotifier] Failed to fetch release theme registry, status:', regRes.status);
          }
        } else {
          console.warn('[UpdateNotifier] EclipseReleaseThemeRollout unavailable; failing closed.');
        }
      } catch (err) {
        console.warn('[UpdateNotifier] Release theme rollout evaluation failed:', err && err.message ? err.message : err);
      }

      // Persist last-seen version only after rollout evaluation/persistence completes
      // (or a valid registry explicitly confirms no rollout is configured for CURRENT_VER)
      if (rolloutEvaluated) {
        store.set('eclipse_last_seen_version', CURRENT_VER);
      }

      const cachedNotes = store.get(`eclipse_release_notes_${CURRENT_VER}`);
      if (cachedNotes) {
        showUpdateModal({
          version: CURRENT_VER,
          releaseNotes: cachedNotes,
          themeRollout
        }, 'changelog');
      } else {
        // Fetch changelog from static GitHub CDN latest.json first, then API fallback
        let fetchedNotes = '';
        try {
          const cdnRes = await fetch(`https://github.com/${REPO}/releases/download/v${CURRENT_VER}/latest.json`, {
            headers: { 'User-Agent': 'Eclipse-Player' }
          });
          if (cdnRes.ok) {
            const cdnData = await cdnRes.json();
            if (cdnData) fetchedNotes = cdnData.notes || cdnData.releaseNotes || cdnData.body || '';
          }
        } catch (_) {}
        if (!fetchedNotes) {
          try {
            const res = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/v${CURRENT_VER}`, {
              headers: { 'User-Agent': 'Eclipse-Player' }
            });
            if (res.ok) {
              const data = await res.json();
              if (data && data.body) fetchedNotes = data.body;
            }
          } catch (_) {}
        }

        showUpdateModal({
          version: CURRENT_VER,
          releaseNotes: fetchedNotes || `### Nâng Cấp Thành Công Lên v${CURRENT_VER}!\n\n- Tối ưu hóa hiệu năng và vá lỗi hệ thống.\n- Chúc bạn có trải nghiệm nghe nhạc tuyệt vời với Eclipse.`,
          themeRollout
        }, 'changelog');
      }
    })();
  } else if (!lastSeenVer) {
    store.set('eclipse_last_seen_version', CURRENT_VER);
  } else if (window.EclipseReleaseThemeRollout) {
    (async () => {
      try {
        const rawState = localStorage.getItem(window.EclipseReleaseThemeRollout.STATE_KEY);
        if (!rawState) return;
        const parsed = JSON.parse(rawState);
        if (!parsed || parsed.version !== CURRENT_VER) return;
        if (parsed.status !== 'pending_apply' && parsed.status !== 'applied') return;

        let registry = { schemaVersion: 1, releases: {} };
        try {
          const regRes = await fetch('../shared/release-theme-actions.json');
          if (regRes.ok) registry = await regRes.json();
        } catch (_) {}

        const themeRollout = window.EclipseReleaseThemeRollout.evaluateUpgradeRollout({
          currentVersion: CURRENT_VER,
          lastSeenVersion: lastSeenVer,
          registry,
          storage: localStorage,
          root: window
        });

        if (themeRollout && themeRollout.active) {
          const cachedNotes = store.get(`eclipse_release_notes_${CURRENT_VER}`);
          showUpdateModal({
            version: CURRENT_VER,
            releaseNotes: cachedNotes || `### Nâng Cấp Thành Công Lên v${CURRENT_VER}!\n\n- Vui lòng xác nhận giữ hoặc hoàn tác giao diện mới.`,
            themeRollout
          }, 'changelog');
        }
      } catch (_) {}
    })();
  }
})();
