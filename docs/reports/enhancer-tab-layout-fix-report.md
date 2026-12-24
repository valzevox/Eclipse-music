# Eclipse — P0 Enhancer Tab Layout Collision Fix Report

- **Repository:** `valzevox/Eclipse-music` (`D:\Eclipse\eclipse-pc`)
- **Branch:** `fix/audio-phase1-runtime-integration`
- **Base HEAD:** `b96673de26396ffd07f2b428b445ee35333d35a1` (uncommitted working tree preserving ALL prior Audio FX redesign edits; NO commit, NO push, NO PR, NO merge, `main` untouched)
- **Packaged Artifact Verified:** `dist\win-unpacked\Eclipse.exe` (`2026-12-24T14:07:48.904Z` / `21:07:48` local, `223,054,336` B / `212.72 MB`; `resources\app.asar` `78,209,134` B / `74.59 MB`, `6,863` files, `ASAR_FORBIDDEN=[]`, `ASAR_HAS_ENH_CSS=true`, `ASAR_HAS_NORM_HINT=true`; `onnxruntime-node\bin\napi-v6\win32\x64\` = 4 files)
- **Status:** `ENHANCER_COLLISION_FIXED_AND_PACKAGED_VERIFIED`

---

## 1. Exact Root Cause

Reproduced live in `enh-before-qa` (`#769`) and traced statically in `enh-root-auditor` (`#768`):

1. **`.audio-panel[data-audio-panel="enhance"]` collapsed to the viewport height (`scrollTop=0` locked):**
   - `.settings-body.audio-settings-body` is a bounded column flex container (`flex: 1 1 auto; min-height: 0; overflow-y: auto;`).
   - `.audio-panel` had no `flex-shrink: 0` and set `overflow-x: hidden; overflow-y: visible;`. Per CSS Overflow Level 3, `overflow-x: hidden` coerces computed `overflow-y` to `auto`, dropping Flexbox's automatic minimum size (`min-height: auto`) to `0`.
   - When High Quality expanded (~681 px natural total height inside ~407–458 px `.settings-body`), `.audio-panel` compressed instead of growing for `.settings-body` to scroll.
2. **Global `.setting-item !important` rules (`styles.css:3370-3380`) overrode Enhancer card minimums & padding:**
   - Line `3370` (specificity `(0,6,0)`) forced `min-height: 48px !important; padding: 10px 16px !important;` on both `.hq-enhancer-card` and the Normalize volume `div.setting-item` (subtitle lacked `.setting-hint`).
   - Line `3374` (specificity `(0,2,0)`) forced `min-height: 60px !important; padding: 14px 18px !important;` on `#card-spatial-8d`.
   - None of the 3 cards had `flex-shrink: 0`, so Flexbox squashed HQ (`366 → 201.16 px` drawer / `246.48 px` modal), Normalize (`66 → 48.70 px` drawer / `47.99 px` modal), and `#card-spatial-8d` (`182 → 111.15 px` drawer / `131.41 px` modal). Because cards used `overflow: visible`, **High-End Air** and **Bass Depth** spilled straight across **Normalize volume** and **8D Spatial Audio**, while `#card-spatial-8d`'s bottom hints (`4s (Fast) / 14s / 24s (Slow)`) and `CW`/`CCW` pills were clipped.
3. **Secondary factors:**
   - `.sl` (`styles.css:7347`) used `flex: 1 1 auto` inside column-flex `.hq-slider-group` and `#spatial-8d-controls`.
   - `#card-spatial-8d.glass-control-card` creates a later `backdrop-filter: blur(20px)` stacking context, requiring `.setting-item:has(.m3-dropdown.open, .m3-dropdown-menu.open)` at `z-index: 20` when `#hq-engine-menu` opens.
   - Note: `:has(.effect-switch-btn):has(.sl)` from the Audio FX redesign was **not** the cause — it already excluded `.peq-card`, `#card-spatial-8d`, and `.hq-enhancer-card`.

---

## 2. Relevant Selectors & DOM Hierarchy

- Scroll owner: `.settings-body.audio-settings-body`
- Tab panel: `.audio-panel[data-audio-panel="enhance"]` (also matched under `.audio-menu-card.connected-editor`)
  1. **Card 1:** `.hq-enhancer-card.setting-item` (`#toggle-hq-audio`, `.hq-panel-wrapper` → `.hq-panel-content`, `#hq-engine-dropdown` / `#hq-engine-trigger` / `#hq-engine-menu`, `#slider-hq-vocal`, `#slider-hq-air`, `#slider-hq-bass`)
  2. **Card 2:** Normalize volume `div.setting-item` (`#toggle-normalize`, subtitle now `<span class="setting-hint">`; no slider exists on this card)
  3. **Card 3:** `#card-spatial-8d.setting-item.glass-control-card` (`#toggle-spatial-8d`, `#slider-spatial-8d-speed`, `#spatial-8d-dir-group [data-spatial-dir]`)

---

## 3. Files Changed

| File | Change |
|---|---|
| `src/renderer/styles.css` | Excluded `.audio-panel[data-audio-panel="enhance"] > .setting-item` from global `.setting-item !important` `min-height`/`padding` (`3370–3380`); set `.audio-panel[data-audio-panel="enhance"]` (and `.connected-editor` override) to `flex: 0 0 auto; height: auto; min-height: 0; gap: 10px; overflow: visible; padding: 2px 4px 14px;`; unified all 3 cards to `flex: 0 0 auto; height: auto; min-height: 0; padding: 14px 16px; border-radius: 16px; border: 1px solid rgba(255,255,255,0.1); overflow: visible;`; fixed `.sl` to `flex: 0 0 28px; height: 28px; width: 100%; min-width: 0;`; raised open dropdown card to `position: relative; z-index: 20;`; added collapsed `.hq-panel-wrapper`/`.hq-panel-content` `visibility: hidden; pointer-events: none; opacity: 0;` + expanded-open-dropdown `overflow: visible;`; added snap rules for `html.eclipse-governor-paused`, `body.unfocused`, `body.app-paused`, `body.hidden-window`, and `@media (prefers-reduced-motion: reduce)`. (`CSS_BRACE_DELTA=0`, `BRAND_HITS=0`.) |
| `src/renderer/index.html` | Line `2975` (`+1/-1`): switched Normalize volume subtitle inline-styled `<span>` to `<span class="setting-hint">` matching `#card-spatial-8d`. Zero ID, JS, default, or persistence changes. |
| `test/enhancer-tab-layout.test.js` | New 13-test regression suite locking all CSS/HTML/JS/key/bounds invariants plus vertical-flow layout math helper. (`BRAND_HITS=0`.) |

**Preserved untouched:** `src/renderer/app.js`, `src/renderer/modules/eq-editor.js`, `src/renderer/modules/port-features.js`, `src/renderer/audio/audio.js`, `src/renderer/modules/stem-ui.js`, `test/audio-fx-redesign.test.js`, `docs/reports/audio-fx-ui-redesign-report.md`, and all 16 pre-existing untracked files.

---

## 4. Before / After Screenshots

**BEFORE (`20:15:09` build — `enh-before-qa`, `#769`):**
- `C:\Users\Admin\.gemini\antigravity\brain\5f575d57-0298-4c2d-bb10-76cde296b4ee\before_enhancer_all_on.png`
- `C:\Users\Admin\.gemini\antigravity\brain\5f575d57-0298-4c2d-bb10-76cde296b4ee\before_enhancer_modal_all_on.png`

**AFTER (`21:07:48` rebuilt build — `enh-after-qa`, `#775`, all 8 visually inspected):**
1. `C:\Users\Admin\.gemini\antigravity\brain\cd0dfdce-4b70-480a-8b19-86b7805126da\after_enhancer_all_off.png`
2. `C:\Users\Admin\.gemini\antigravity\brain\cd0dfdce-4b70-480a-8b19-86b7805126da\after_enhancer_hq_on.png`
3. `C:\Users\Admin\.gemini\antigravity\brain\cd0dfdce-4b70-480a-8b19-86b7805126da\after_enhancer_normalize_on.png`
4. `C:\Users\Admin\.gemini\antigravity\brain\cd0dfdce-4b70-480a-8b19-86b7805126da\after_enhancer_8d_on.png`
5. `C:\Users\Admin\.gemini\antigravity\brain\cd0dfdce-4b70-480a-8b19-86b7805126da\after_enhancer_all_on.png`
6. `C:\Users\Admin\.gemini\antigravity\brain\cd0dfdce-4b70-480a-8b19-86b7805126da\after_enhancer_engine_open.png`
7. `C:\Users\Admin\.gemini\antigravity\brain\cd0dfdce-4b70-480a-8b19-86b7805126da\after_enhancer_1024x768.png`
8. `C:\Users\Admin\.gemini\antigravity\brain\cd0dfdce-4b70-480a-8b19-86b7805126da\after_enhancer_modal_all_on.png`

---

## 5. Computed Card Dimensions (BEFORE vs AFTER, `1440×900` DIP → CSS `1600×1000`, `dpr=0.9`)

| Element | BEFORE (All ON, Drawer) | AFTER (All ON, Drawer) | BEFORE (All ON, Modal) | AFTER (All ON, Modal) |
|---|---:|---:|---:|---:|
| `.settings-body` `sh/ch` | `407 / 407` (`st=0` locked) | **`707 / 407`** (`st` scrolls `0→301.11`) | `458 / 458` (`st=0` locked) | **`686 / 458`** (`st=228.89`) |
| `.audio-panel` height | `388.98` (squashed) | **`689.43`** (`flex-shrink: 0`) | `441.84` (squashed) | intrinsic (`overflow: visible`) |
| HQ card height | `201.16` (vs `sh=366`) | **`380.47`** (`p=14px 16px`) | `246.48` (vs `sh=366`) | **`380.47`** (`p=14px 16px`) |
| Normalize card height | `48.70` (vs `sh=66`) | **`89.57`** (`p=14px 16px`) | `47.99` (vs `sh=54`) | **`70.33`** (1-line, `p=14px 16px`) |
| `#card-spatial-8d` height | `111.15` (vs `sh=182`) | **`183.40`** (`p=14px 16px`) | `131.41` (vs `sh=182`) | **`183.40`** (`p=14px 16px`) |
| Vertical gaps | squashed/overlapping | **`10 px` / `10 px`** | squashed/overlapping | **`10 px` / `10 px`** |
| Visible `crossCardOverlaps` | **`6`** (Air/Bass over Norm/8D) | **`0`** | **`6`** (Air/Bass over Norm/8D) | **`0`** |
| Clipped controls | **`2`** (`4s/14s/24s`, CW/CCW) | **`0`** | **`2`** | **`0`** |

All 4 `.sl` tracks compute `flex: 0 0 28px`, `height: 27.99px`, `minWidth: 0px`.

---

## 6. Pairwise Intersection & 10 Viewport×Mode Results (`> 1.0 px` Tolerance)

| Mode | Viewports (Target → CSS px @ `dpr=0.9`) | `sib` | `intra` | `oob` | `clip` | `hOv` | Gaps |
|---|---|---:|---:|---:|---:|---:|---|
| Connected drawer | `1440×900` (`1600×1000`), `1280×800` (`1422×888`), `1024×768` (`1137×853`), `900×700` (`1000×777`), `1920×1080` (`2133×1200`) | **0** | **0** | **0** | **0** | **0** | `10 / 10` |
| Centered modal | `1440×900`, `1280×800`, `1024×768`, `900×700`, `1920×1080` (`drawerOpen=false, modalVisible=true`) | **0** | **0** | **0** | **0** | **0** | `10 / 10` |

---

## 7. Interaction Matrix (Tests A–F) & Governor Regression

- **Test A (All 3 OFF):** `sib=0, intra=0, oob=0, clip=0, hOv=0`; collapsed `.hq-panel-content` has `visibility: hidden; height: 0; pointer-events: none;`.
- **Test B (HQ ON → open `#hq-engine-dropdown` → select `glyphs-7B` → `#slider-hq-vocal=+25`):** `elementFromPoint` hits all 3 options cleanly (`menuClips=0`, `z-index: 100` inside `z-index: 20` card); after select `menuClosed=true`, card rect deltas = `[0,0,0,0]`, `#val-hq-vocal="+25%"`.
- **Test C (Normalize ON → OFF → ON):** constant card heights `[62.2, 89.57, 183.4]`, `sib=0, oob=0, clip=0`.
- **Test D (8D ON → speed `4/14/24` → CCW/CW → OFF → ON):** readouts `"4s"`, `"14s"`, `"24s"`; hints & pills strictly inside `#card-spatial-8d`.
- **Test E (All 16 combos `HQ × Norm × 8D × Selector`):** **16/16 passed** (`maxSib=0, maxIntra=0, maxOob=0, maxClip=0, maxHOv=0, menuHitsAllFailures=0`).
- **Test F (Rapid toggles + Enhance→FX→EQ→Enhance round-trip):** height deltas `[0,0,0]`, zero duplicate controls, zero open menus. **Audio FX quick regression:** `visibleBlocks=9, siblingCollisions=0, replayGainButtonSpillCount=0, hOverflow=0`.
- **Governor / Paused / Reduced Motion (6 cases):** `eclipse-governor-paused`, `body.unfocused`, `body.app-paused`, `body.hidden-window`, `prefers-reduced-motion: reduce`, and all combined → `onMatch=true (318.26 px)`, `offMatch=true (0 px)`, `opacity=1`, `transitionDuration=0s`, `clipPath=none`.

---

## 8. Regression Tests & Build Verification

- Focused 5 files (`enhancer-tab-layout`, `audio-fx-redesign`, `eq-editor`, `audio-phase23-dsp-ui`, `audio-spatial-8d`): **`54/54 pass, 0 fail, 0 skip`** (`357.45 ms`).
- `node test-integration-verification.js`: **EXIT 0**.
- Full `npm test`: **`832/832 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo`** (`16` suites, `128,167.56 ms`).
- Previous `test/audio-fx-redesign.test.js` (`17/17`) preserved intact.
- Windows rebuild (`npm run dist -- --win --dir`): **EXIT 0**, `Eclipse.exe` `2026-12-24T14:07:48.904Z` (`212.72 MB`), `app.asar` `74.59 MB` (`ASAR_FORBIDDEN=[]`), `onnxruntime-node` `win32\x64` = 4 files.
- Console/exceptions: `consoleErrors=0`, `consoleWarnings=0`, `exceptions=0`.
- Cleanup: PID tree `23332` killed, temp dir deleted (`Test-Path=False`), `STRAY_ECLIPSE_COUNT=0`.

---

## 9. Git Integrity & Remaining Pre-Existing Issues

- **Branch:** `fix/audio-phase1-runtime-integration` (`main` untouched).
- **HEAD:** `b96673de26396ffd07f2b428b445ee35333d35a1` (uncommitted; NO commit/push/PR/merge).
- **Audio FX redesign preserved:** `app.js`, `eq-editor.js`, `test/audio-fx-redesign.test.js`, `docs/reports/audio-fx-ui-redesign-report.md`, and all 16 pre-existing untracked docs untouched.
- **Pre-existing non-layout notes (left untouched per scope):**
  - `app.js:9006-9035` does not sync `#hq-engine-label`/`.selected` on reload; `cycleSec` UI default is `10` vs `audio.js` fallback `14`.
  - Programmatic `.click()` on collapsed `#hq-engine-trigger` toggles `.open` on hidden menu while `.hq-panel-content` remains `visibility: hidden; height: 0`.
  - Outer shell chrome overlaps search bar / playbar center at `1024×768` DIP (outside Audio modal).
  - Pre-existing `ERR_FILE_NOT_FOUND` log entries (`assets/riff.svg`, `assets/liked.png`, `src/renderer/app.js` ×3 on blank `LOCALAPPDATA`).
