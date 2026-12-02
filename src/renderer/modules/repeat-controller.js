// JavaScript / repeat-controller.js / Browser & Node / Advanced Queue & Repeat State Machine
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseRepeatController = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const MODES = ['off', 'all', 'one', 'repeat-n', 'stop-after'];

  function normalizeRepeatN(n) {
    const num = Math.floor(Number(n));
    if (!Number.isFinite(num) || num < 1) return 3;
    return Math.min(99, num);
  }

  function cycleMode(currentMode) {
    const idx = MODES.indexOf(currentMode);
    return MODES[(idx + 1) % MODES.length];
  }

  function onTrackEnded({ repeatMode = 'off', repeatNTarget = 3, repeatNRemaining = 0 } = {}) {
    const target = normalizeRepeatN(repeatNTarget);
    const rem = Math.max(0, Math.floor(Number(repeatNRemaining) || 0));

    if (repeatMode === 'one') {
      return { action: 'replay', nextMode: 'one', nextRemaining: 0 };
    }
    if (repeatMode === 'repeat-n') {
      if (rem > 0) {
        return { action: 'replay', nextMode: 'repeat-n', nextRemaining: rem - 1 };
      }
      return { action: 'next', nextMode: 'repeat-n', nextRemaining: target - 1 };
    }
    if (repeatMode === 'stop-after') {
      return { action: 'stop', nextMode: 'off', nextRemaining: 0 };
    }
    return {
      action: 'next',
      nextMode: repeatMode === 'all' ? 'all' : 'off',
      nextRemaining: 0
    };
  }

  function shouldBypassAutoMix({ repeatMode = 'off', repeatNRemaining = 0 } = {}) {
    if (repeatMode === 'one' || repeatMode === 'stop-after') return true;
    if (repeatMode === 'repeat-n' && Math.max(0, Math.floor(Number(repeatNRemaining) || 0)) > 0) {
      return true;
    }
    return false;
  }

  return {
    MODES,
    normalizeRepeatN,
    cycleMode,
    onTrackEnded,
    shouldBypassAutoMix
  };
}));
