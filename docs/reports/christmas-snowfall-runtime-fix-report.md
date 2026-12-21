# Christmas Snowfall Runtime & Layering Fix Report

**Branch:** `fix/christmas-snowfall-runtime-visible`  
**Base:** `origin/main` (`e7d40d5`)  

## 1. Root Cause
1. **Performance Mode blocked all snowfall:** `snowing()` returned `false` whenever `perf` was true (`body.perf` or `eclipse_perf_mode`), completely disabling snow particles instead of switching to a lightweight profile.
2. **Incorrect overlay stacking:** Snow canvas was mounted as `#holiday-snow-overlay` on `document.body` at `z-index: 50`, above `.app-layout` (`z-index: 1`) and `.main-content` (`z-index: 10`), instead of living inside `#holiday-bg` (`z-index: 0`) behind glass panels.
3. **Dual scheduler & resize/DPR handling:** `setTimeout` + `requestAnimationFrame` could drift or fail to restart cleanly; canvas sizing did not account for `devicePixelRatio` or guard against redundant resets.

## 2. Files Changed
- `src/renderer/features/holiday.js`
- `src/renderer/styles.css`
- `test/holiday-theme.test.js`
- `docs/reports/christmas-snowfall-runtime-fix-report.md`

## 3. Layer Order (Before -> After)
- **Before:** `#holiday-bg` (`z-index: 0`) -> `.app-layout` (`z-index: 1`) -> `#holiday-snow-overlay` (`z-index: 50` on `body`).
- **After:** `#holiday-bg` (`z-index: 0`, containing `.holiday-snow-canvas` with `position: absolute; inset: 0; pointer-events: none;`) -> `.app-layout` (`z-index: 1`).

## 4. Particle Profiles & FPS
- **Normal Mode:** 70–120 flakes, target ~30 FPS (`FRAME_MS = 33`), varied size/alpha.
- **Performance Mode:** >= 45 flakes, target ~20 FPS (`PERF_FRAME_MS = 50`), simple circle flakes, no shadow/blur/gradient per flake, no per-flake DOM elements, live-switching without restart.

## 5. Diagnostics
Added `window.EclipseHoliday.debugState()` returning `active`, `savedPreference`, `season`, `holidayClass`, `perfMode`, `reducedMotion`, `documentHidden`, `canvasMounted`, `canvasWidth`, `canvasHeight`, `flakeCount`, `animationRunning`, `lastFrameRendered`, and `lastError`.

## 6. Test & Build Results
- `node --test test/holiday-theme.test.js`: **15/15 passed, 0 failed**.
- `npm test`: **746/746 passed, 0 failed, 0 skipped**.
- `npm run dist -- --win --dir`: built `dist/win-unpacked/Eclipse.exe`.
