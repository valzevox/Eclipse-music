(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseManualUpdateController = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function isNewerVersion(latest, current) {
    const p1 = String(latest || '').split('.').map((n) => parseInt(n, 10) || 0);
    const p2 = String(current || '').split('.').map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
      const a = p1[i] || 0;
      const b = p2[i] || 0;
      if (a > b) return true;
      if (a < b) return false;
    }
    return false;
  }

  function createManualUpdateController(deps = {}) {
    const {
      api = null,
      fetchImpl = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
      isOnline = () => (typeof navigator !== 'undefined' ? navigator.onLine : true),
      currentAppVersion = '0.0.0',
      onStartChecking = () => {},
      onRestoreButton = () => {},
      showToast = () => {},
      populateOtaUpdateSheet = () => false,
      getIsWaitingToRestart = () => false,
      setIsWaitingToRestart = () => {},
      setLatestUpdateInfo = () => {},
      setCanNativeInstall = () => {},
      setFallbackReleaseUrl = () => {},
      setTimeoutFn = setTimeout,
      clearTimeoutFn = clearTimeout,
      timeoutMs = 15000,
    } = deps;

    let manualUpdateCheck = false;
    let manualCheckSeq = 0;
    let activeRequestId = null;
    let checkTimeoutId = null;
    let fallbackInvalidated = false;
    let fallbackAbortController = null;
    let requestState = 'idle';

    function abortFallback() {
      if (fallbackAbortController) {
        try { fallbackAbortController.abort(); } catch (_) {}
        fallbackAbortController = null;
      }
    }

    function invalidateFallback(nextState) {
      fallbackInvalidated = true;
      abortFallback();
      if (nextState) requestState = nextState;
      restoreButton();
    }

    function restoreButton() {
      manualUpdateCheck = false;
      if (checkTimeoutId) {
        clearTimeoutFn(checkTimeoutId);
        checkTimeoutId = null;
      }
      onRestoreButton();
    }

    async function checkDirectFromRenderer(seq, requestId) {
      if (seq !== manualCheckSeq || fallbackInvalidated) return false;
      requestState = 'checking-fallback';
      const wasManual = !!manualUpdateCheck;
      const signal = fallbackAbortController ? fallbackAbortController.signal : undefined;
      try {
        if (!isOnline()) {
          if (seq !== manualCheckSeq || fallbackInvalidated) return false;
          requestState = 'errored';
          restoreButton();
          showToast('Could not check for updates', 'error');
          return false;
        }
        if (!fetchImpl) throw new Error('fetch unavailable');
        const res = await fetchImpl('https://api.github.com/repos/valzevox/Eclipse-music/releases/latest', {
          headers: { 'User-Agent': 'Eclipse-Player' },
          signal,
        });
        if (seq !== manualCheckSeq || fallbackInvalidated || signal?.aborted) return false;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const json = await res.json();
        if (seq !== manualCheckSeq || fallbackInvalidated || signal?.aborted) return false;
        const latestVersion = (json.tag_name || '').replace(/^v/i, '');
        const fallbackUrl = json.html_url || 'https://github.com/valzevox/Eclipse-music/releases/latest';
        setFallbackReleaseUrl(fallbackUrl);
        requestState = 'resolved-fallback';
        if (isNewerVersion(latestVersion, currentAppVersion)) {
          const info = {
            version: latestVersion,
            releaseNotes: json.body || '',
            publishedAt: json.published_at || '',
            htmlUrl: fallbackUrl,
            canInstall: false,
            requestId,
          };
          setLatestUpdateInfo(info);
          restoreButton();
          populateOtaUpdateSheet(info, { isManual: wasManual });
        } else {
          restoreButton();
          showToast('You are using the latest version of Eclipse!', 'success');
        }
        return true;
      } catch (err) {
        if (seq !== manualCheckSeq || fallbackInvalidated || signal?.aborted || err?.name === 'AbortError') return false;
        requestState = 'errored';
        restoreButton();
        showToast('Could not check for updates', 'error');
        return false;
      }
    }

    async function startManualCheck() {
      if (manualUpdateCheck) return null;
      abortFallback();
      manualUpdateCheck = true;
      fallbackInvalidated = false;
      const seq = ++manualCheckSeq;
      const requestId = `upd-${seq}-${Date.now()}`;
      activeRequestId = requestId;
      fallbackAbortController = typeof AbortController === 'function' ? new AbortController() : null;
      requestState = 'checking-native';
      onStartChecking();

      if (!api || !api.checkForUpdates) {
        await checkDirectFromRenderer(seq, requestId);
        return requestId;
      }

      checkTimeoutId = setTimeoutFn(() => {
        if (manualUpdateCheck && seq === manualCheckSeq && !fallbackInvalidated) {
          checkDirectFromRenderer(seq, requestId);
        }
      }, timeoutMs);

      try {
        const r = await api.checkForUpdates(requestId);
        if (r && r.ok === false && seq === manualCheckSeq && !fallbackInvalidated) {
          if (checkTimeoutId) {
            clearTimeoutFn(checkTimeoutId);
            checkTimeoutId = null;
          }
          await checkDirectFromRenderer(seq, requestId);
        }
      } catch (_) {
        if (seq === manualCheckSeq && !fallbackInvalidated) {
          if (checkTimeoutId) {
            clearTimeoutFn(checkTimeoutId);
            checkTimeoutId = null;
          }
          await checkDirectFromRenderer(seq, requestId);
        }
      }
      return requestId;
    }

    async function handleUpdateAvailable(info) {
      const hasReqId = Boolean(info && info.requestId);
      if (hasReqId && info.requestId !== activeRequestId) {
        return false;
      }
      const wasManual = hasReqId ? true : false;
      if (wasManual) {
        invalidateFallback('resolved-native');
      }
      const mergedInfo = { ...(info || {}) };
      setLatestUpdateInfo(mergedInfo);
      setCanNativeInstall(!!info?.canInstall);

      const hasImg = mergedInfo.releaseNotes && /<img/i.test(mergedInfo.releaseNotes);
      const hasPublishedAt = !!mergedInfo.publishedAt;

      if ((!hasImg || !hasPublishedAt) && fetchImpl) {
        try {
          const res = await fetchImpl('https://api.github.com/repos/valzevox/Eclipse-music/releases/latest', {
            headers: { 'User-Agent': 'Eclipse-Player' },
          });
          if (res.ok) {
            const gh = await res.json();
            if (gh.body) mergedInfo.releaseNotes = gh.body;
            if (gh.published_at) mergedInfo.publishedAt = gh.published_at;
            if (gh.html_url) mergedInfo.htmlUrl = gh.html_url;
            if (gh.tag_name && !mergedInfo.version) mergedInfo.version = gh.tag_name;
          }
        } catch (_) {}
      }

      if (hasReqId && info.requestId !== activeRequestId) {
        return false;
      }
      setLatestUpdateInfo(mergedInfo);
      return populateOtaUpdateSheet(mergedInfo, { isManual: wasManual });
    }

    function handleUpdateNotAvailable(info) {
      const hasReqId = Boolean(info && info.requestId);
      if (hasReqId && info.requestId !== activeRequestId) {
        return false;
      }
      const wasManual = hasReqId ? true : !!manualUpdateCheck;
      if (wasManual) {
        invalidateFallback('resolved-native');
        showToast('You are using the latest version of Eclipse!', 'success');
      }
      return wasManual;
    }

    function handleUpdateError(err) {
      const hasReqId = Boolean(err && err.requestId);
      if (hasReqId && err.requestId !== activeRequestId) {
        return false;
      }
      const wasManual = hasReqId ? true : !!manualUpdateCheck;
      if (wasManual) {
        invalidateFallback('errored');
      } else {
        restoreButton();
      }
      if (getIsWaitingToRestart()) {
        setIsWaitingToRestart(false);
        showToast(err?.message || 'Update installation failed', 'error');
        return true;
      }
      if (wasManual) {
        showToast(err?.message || 'Could not check for updates', 'error');
        return true;
      }
      return false;
    }

    function handleTerminalNotice(payload) {
      const hasReqId = Boolean(payload && payload.requestId);
      if (hasReqId && payload.requestId !== activeRequestId) {
        return false;
      }
      const wasManual = hasReqId ? true : !!manualUpdateCheck;
      if (wasManual) {
        invalidateFallback('resolved-native');
      }
      return true;
    }

    return {
      startManualCheck,
      restoreButton,
      checkDirectFromRenderer,
      handleUpdateAvailable,
      handleUpdateNotAvailable,
      handleUpdateError,
      handleUpdateNoSafeTarget: handleTerminalNotice,
      handleUpdateCurrentBlocked: handleTerminalNotice,
      handleUpdateMandatory: handleTerminalNotice,
      getState: () => ({
        manualUpdateCheck,
        manualCheckSeq,
        activeRequestId,
        fallbackInvalidated,
        requestState,
      }),
    };
  }

  return {
    createManualUpdateController,
    isNewerVersion,
  };
});
