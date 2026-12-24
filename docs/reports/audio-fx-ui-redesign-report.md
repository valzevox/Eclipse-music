# Eclipse Audio FX — Complete UI/UX Redesign & Overlap Elimination Report

- **Project:** `valzevox/Eclipse-music` (`D:\Eclipse\eclipse-pc`)
- **Branch:** `fix/audio-phase1-runtime-integration`
- **Base HEAD:** `b96673de26396ffd07f2b428b445ee35333d35a1` (uncommitted Wave 2/3 redesign changes; NO commit, NO push, NO PR, NO merge, `main` untouched)
- **Prior Phase 2.3 Commits Preserved:** `6cebf03`, `b84af59`, `b96673d`
- **Packaged Artifact Verified:** `dist\win-unpacked\Eclipse.exe` (`2026-12-24T20:15:09`, `223,054,336` B / `212.72 MB`; `resources\app.asar` `78,204,063` B / `74.58 MB`, `7,184` entries, `ASAR_FORBIDDEN=[]`; `onnxruntime-node\bin\napi-v6\win32\x64\` = 4 files)
- **Status:** `UI_REDESIGN_AND_COLLISION_QA_PASS` · `MODEL_LICENSE_BLOCKED` (`uvr-mdx-net-voc-ft`) · `MANUAL_AUDIO_QA_PENDING`

---

## A. Executive Summary

Before this redesign, Eclipse's Audio FX interface suffered from severe visual slicing, containment failures, translucent modal bleed, cramped locked drawer sizing (`540×460 px`), and several P0/P1 UI-controller bugs — even where raw DOM bounding-box overlap counts were low. Specifically:
- `#fx-replaygain-card` spilled **+37.2 px** below its own border (4/4 segmented buttons outside the card in 17/17 baseline scenarios).
- Full-height `.fx-card-fill` overlays painted sharp vertical dividing lines directly through effect titles and badges.
- Centered `#audio-settings-modal` used a translucent backdrop without scrim/blur, letting Home page artwork and text bleed behind Audio controls.
- `#fx-advanced-panel` overflowed `#fx-section-body` bottom by **6.0 px** and lived below a single-column stack in the tiny `308 px` scroll viewport.
- `#btn-reset-audio` was hijacked by script load order (`eq-editor.js` before `app.js`), leaving Speed, Pitch, EQ, Reverb, Distortion, Echo, HQ, Normalize, and 8D un-reset.
- Dragging a PEQ SVG node detached itself on the first `pointermove`.

This redesign replaces the cramped layout with a cohesive **3-level Dark Neon Glassmorphism Sound Control architecture**, strictly separates **State A (enabled effects)** from **State B (single in-flow detail editor)**, eliminates global `.setting-item !important` interference, fixes all audited P0/P1/P2 bugs **without touching DSP math in `audio.js`**, passes **819/819** automated tests, and verifies **0 sibling collisions, 0 intra-card collisions, 0 overflow, and 0 ReplayGain/editor spills** across all 6 viewports in the rebuilt packaged executable.

---

## B. Root Cause Analysis

From `fx-dom-auditor` (`#756`) and `fx-before-qa` (`#757`) against baseline `b96673d`:

1. **Global `.setting-item !important` height/padding collision (`styles.css:3370-3380`):** Forced `min-height: 48px !important; padding: 10px 16px !important` across nested Audio FX rows, crushing `#fx-replaygain-card` to `48 px` tall while its segmented buttons rendered **+37.2 px** below the card border in 17/17 scenarios.
2. **Full-height `.fx-card-fill` slicing & crowded 142 px cards:** Hard-locked `540×460 px` connected drawer (`styles.css:7359`) forced 1-column cards in drawer / `191 px` cards in modal while `--font-scale: 1.1875` enlarged titles to `14.84 px` and `transform: scale(0.84)` kept a `52×32 px` switch layout box. `.fx-card-fill`'s sharp vertical edge visually cut straight through titles (`Tube Warmt|h`, `Crossfee|d`) and the `DSP · EXP` badge.
3. **Modal bleed & protruding drawer fillets:** `#audio-settings-modal` lacked a frosted scrim/opaque card surface, letting Home artwork/text show through behind controls; `.connected-editor::before/::after` `-24 px` concave fillets inflated card `scrollWidth` to `564 / 540 (+24 px)`.
4. **Shared `#fx-advanced-panel` overflow:** Extended `bottomOut: 6.0 px` past `#fx-section-body` across open-editor runs and had no visual tie or scroll-into-view behavior from upper cards.
5. **P0 `#btn-reset-audio` hijack (`index.html:5011,5018`, `eq-editor.js:2260`, `app.js:11265`):** `eq-editor.js` loaded first and set `dataset.fxResetBound = 'true'`, blocking `app.js`'s master reset handler (and `app.js` also failed to reset 8D Spatial Audio DSP/`localStorage`).
6. **P0 PEQ SVG drag self-detach (`eq-editor.js:1447`):** `onMove` wiped `nodesG.innerHTML = ''`, destroying the `<g>` holding `setPointerCapture` mid-drag.
7. **P0 Animation pause trap (`frame-governor.js:126-131` + `body.unfocused.app-paused.hidden-window`):** Removing `html.eclipse-governor-paused` while `body` paused classes remained left `audioPanelIn` stuck at `opacity: 0`.
8. **P1 `:has(.effect-switch-btn):has(.sl)` row-wrap bleed (`styles.css:7525-7545`):** Flipped `.peq-card`, `#card-spatial-8d`, and collapsed `.hq-enhancer-card` to `row wrap`.
9. **P1 Auto-expand fought user collapse (`eq-editor.js:1066,1075`) & P1 dual drawer toggle handlers (`app.js:8813` vs `eq-editor.js:575`):** Collapsed sections re-opened automatically; close path skipped `stopCompMeterLoop()` and `aria-*` updates.
10. **P2 state/default drift:** Crossfeed default (`light/0.25` vs `medium/0.45`), Play/Pause Fade (`150 ms / 50–1000` vs `120 ms / 0–2000`), Compressor (`-48..-6` drag vs `-60..0` slider; Makeup/Attack/Release clamps), ReplayGain HTML `Off` vs `'track'`, Skip Silence HTML hardcoded `.active` (`index.html:1787`), stale Classic Send summary badge (`app.js:9028`), stale ReplayGain readout on `eclipse:track`, and full PEQ SVG rebuilds on every FX card drag frame.

---

## C. Source Comparison (Clean-Room Architectural Reference Only)

Verified read-only at pinned commits (`fx-ref-research`, `#755`) — **zero GPL/EULA source code or assets copied**:
- **Namida:** `namidaco/namida` @ `6dfed7142a9fc303ac70938cf4ef34dbc092fa20` (Custom EULA / Source-Available, `NOASSERTION`).
- **EchoMusic:** `EchoMusicApp/Echo-Music` @ `281e81d2086fc3f0350c0836526457ec48403693` (GPL-3.0).
- **SimpMusic:** `maxrave-dev/SimpMusic` @ `f94e80a4f607c1513c760d37bf555d70cc59f5df` (GPL-3.0 + Section 7 + AI-training notice; note `core/domain/.../player` paths returned `HTTP 404`).

| Area | Namida | EchoMusic | SimpMusic | Eclipse decision |
|---|---|---|---|---|
| **Effect cards** | Compact single-row tile inside `NamidaExpansionTile` (`sound_effects.dart` L18–48, L91–129); hard-stop fill gradient acts as intensity bar. | Grouped rows (`Material3SettingsGroup.kt` L131–192) & `AudioLabScreen.kt` DSP cards (L164–180, L243–269). | Independent full-width `EffectCard` per effect (`AudioEffectsSection.kt` L633–644); single-row scrolling chips. | Compact, equal-height, grid-safe glassmorphic cards in normal flow (icon, title, concise summary, readout, native switch, explicit `Adjust` button) with sleek 3 px bottom progress bar instead of full-height vertical fill line. |
| **Enabled state** | Decoupled `soundEffects` Set vs `soundEffectIntensities` Map (`settings.equalizer.dart` L11–14). | Independent `enabled` + mode prefs (`AxionEqViewModel.kt` L30–95); `Bypassed` vs active stage labels (`AudioLabScreen.kt` L576–601). | Separate booleans & parameter flows (`SettingsViewModel.kt` L2377–2489); params survive toggle-off. | Strictly decouple State A (persisted enabled + params via existing controllers) from State B (ephemeral `activeFxTuneId`). Derive Crossfeed preset chip from level (±0.03 tolerance). |
| **Expanded editor** | Inline PEQ band editor with `AnimatedSize` (`parametric.dart` L148–165); compact Sound Effects have no per-card panel. | Dedicated sub-screens (`AudioLabScreen`, `AxionEqScreen`) keeping groups clean. | Conditional controls in self-contained card containers below switch row. | Single dedicated in-flow `#fx-detail-editor` immediately beneath `#fx-card-grid` (at most 1 open at a time), swapping cleanly when another card's `Adjust` button is clicked. |
| **Sliders** | Continuous drag-to-tune tile fill (disabled when off) + wheel sliders in PEQ editor. | Standard Material sliders + custom `CircularEqControl`. | Full-flex track + fixed-width right-aligned readout (`60dp`/`52dp`, `EqualizerSection.kt` L386). | Unified slider anatomy across all editors: label + fixed `58 px` `tabular-nums` right-aligned readout above a continuous `min-width: 0` range track matching exact DSP/controller bounds. |
| **Responsive layout** | `LayoutBuilder`: 2 cols `<480`, 3 cols `>=480` (`sound_effects.dart` L26–34). | Single vertical scroll list + horizontal scroll on 10-band bank. | Single vertical list with full-width `EffectCard`s & non-wrapping chip rows. | Container-driven `@container` rules on `.audio-panel` (`<400 px` 1-col, `400–619 px` 2-col, `>=620 px` 3-col); widened drawer (`min(700px, calc(100vw - 48px)) × min(560px, calc(100vh - 172px))`) & modal (`min(760px, 94vw) × min(620px, 88vh)`). |
| **Visual hierarchy** | Top-down signal stack + global/item tabs. | Top-level settings → specialized sub-screens + live `SignalPathCard`. | Flat Playback group listing with uniform padding & restrained contrast. | Preserve Eclipse Dark Neon Glassmorphism: Level 1 Header (`N Active`) → Level 2 Card Grid → Level 3 Single In-Flow Editor → Playback & Dynamics (`ReplayGain`, `Skip Silence`) → Collapsible Classic Send FX → Separate AI Stem (`BLOCKED`). |

---

## D. New UI Architecture

- **State A — Effect Enabled State:** Stored and hydrated exclusively through existing Eclipse controllers (`EclipseCrossfeed`, `EclipseTubeWarmth`, `EclipseBassEnhancer`, `EclipseCompressor`, `EclipseCenterVocal`, `EclipsePlayPauseFade`, `EclipseReplayGain`) plus `localStorage.eclipse_skip_silence_enabled`. Default enabled states remain `false` (ReplayGain fresh default `'track'`). Multiple effects operate simultaneously; disabling an effect preserves all stored parameters.
- **State B — Active Detail Editor (`activeFxTuneId`):** Ephemeral UI-only state (`null` or one effect ID), never persisted as an audio preference and never toggles DSP activation. Only one `#fx-detail-editor` region renders directly beneath `#fx-card-grid` in normal document flow (`position: static`). Switching `Adjust` swaps editor contents in place while leaving all enabled states and saved params intact; closing only hides `#fx-detail-editor`.
- **Card Hierarchy & Disambiguated Controls:** FX cards do NOT carry `.setting-item`. Each card has 3 balanced rows: (1) Icon + 1-line Title + native `38×22 px` `.fx-switch` (only toggles State A), (2) concise live summary (`Medium · 700 Hz`, `Drive 35% · Mix 35%`, `-18 dB · 4:1`, `Exp · Mid-band`, `120 ms fade`), (3) tabular readout + explicit `button.fx-adjust-btn` (`aria-expanded`, `aria-controls="fx-detail-editor"`, only toggles State B), plus a 3 px bottom progress bar.
- **Dedicated Secondary Sections:** `#fx-playback-utils` groups **ReplayGain** (no `.setting-item`, `cardH: 101.8 px`, `0` spill) and **Skip Silence** (`#toggle-skip-silence`, synced with main Settings `#btn-skip-silence`). `#fx-classic-section` holds `Reverb`/`Distortion`/`Echo` with live `#fx-classic-summary` and respects user collapse. `#stem-separation-panel` stays strictly separate and fail-closed (`uvr-mdx-net-voc-ft [BLOCKED]`).
- **Scroll & Animation Resilience:** Single scroll owner (`.settings-body`); zero nested scroll traps; open drawer/modal/panel/`#fx-detail-editor` exempted from paused animations under `html.eclipse-governor-paused`, `body.unfocused`, `body.app-paused`, and `body.hidden-window`; drawer close skips exit delay when paused/reduced-motion.
- **Persistence:** Identical `localStorage` keys and schemas; disabling preserves saved parameters; reopening starts with `#fx-detail-editor` closed (`hidden`).

---

## E. Files Changed

| File | Change Summary |
|---|---|
| `src/renderer/index.html` | Rebuilt `data-audio-panel="effects"` into 3-level layout + `#fx-playback-utils` + `.fx-classic-row` + clean `#stem-separation-panel` wrapper; fixed `#btn-skip-silence` hardcoded `.active`; reconciled slider bounds/defaults. (32/32 required IDs verified unique.) |
| `src/renderer/styles.css` | Added dark frosted `#audio-settings-modal` scrim & high-opacity glass card surfaces; widened drawer/modal; removed protruding `-24 px` fillets; added `@container` 1/2/3-col grid, native `38×22 px` `.fx-switch`, 3 px bottom progress bar, `:focus-visible`, `58 px` tabular readouts, scoped `:has()` away from `.peq-card`/`#card-spatial-8d`/`.hq-enhancer-card`, and animation-pause exemptions for `html.eclipse-governor-paused` + `body.unfocused/.app-paused/.hidden-window`. |
| `src/renderer/modules/eq-editor.js` | Enforced State A vs State B separation; removed `#btn-reset-audio` hijack and exposed `window.resetAudioFxControls`; fixed P0 PEQ SVG drag in-place attribute update; stopped auto-expand from overriding user collapse; decoupled card drag from PEQ re-renders; added `eclipse:track` ReplayGain refresh; reconciled bounds/defaults; preserved Compressor `rAF` guard. |
| `src/renderer/app.js` | Unified master `#btn-reset-audio` (resets Speed/Pitch/EQ/Reverb/Distortion/Echo/8D Spatial + invokes `window.resetAudioFxControls()`); unified drawer open/close lifecycle (`stopCompMeterLoop`, `aria-expanded`/`aria-hidden`, paused-animation close fallback, preserved `e.composedPath()` `.peq-chip` guard); live `#fx-classic-summary` updates; Skip Silence UI sync. |
| `test/audio-fx-redesign.test.js` | New 17-test regression suite covering DOM/layout invariants, State A vs State B sequences, persistence, reset non-hijack, in-place PEQ drag, `.peq-chip` guard, and pairwise collision helper math. (`BRAND_HITS=0`.) |

Untouched: `src/renderer/audio/audio.js`, `src/renderer/modules/port-features.js`, `src/renderer/audio/skip-silence.js`, `src/renderer/modules/stem-ui.js`, `src/shared/*`, `src/main/*`, `src/server/*`, all existing tests, and all 16 pre-existing untracked docs/reports.

---

## F. Before / After Screenshots

**BEFORE (`b96673d` — `fx-before-qa`, `#757`):**
- `C:\Users\Admin\.gemini\antigravity\brain\fab06632-d291-412c-865b-f008105d920b\before_fx_overview_off.png`
- `C:\Users\Admin\.gemini\antigravity\brain\fab06632-d291-412c-865b-f008105d920b\before_fx_multi_enabled.png`
- `C:\Users\Admin\.gemini\antigravity\brain\fab06632-d291-412c-865b-f008105d920b\before_fx_editor_open.png`
- `C:\Users\Admin\.gemini\antigravity\brain\fab06632-d291-412c-865b-f008105d920b\before_fx_modal_mode.png`
- `C:\Users\Admin\.gemini\antigravity\brain\fab06632-d291-412c-865b-f008105d920b\before_fx_1024.png`

**AFTER (rebuilt `2026-12-24T20:15:09` — `fx-packaged-qa`, `#764`):**
1. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_overview_off.png`
2. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_multi_enabled.png`
3. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_editor_bass.png`
4. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_editor_tube.png`
5. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_editor_crossfeed.png`
6. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_editor_compressor.png`
7. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_editor_center_vocal.png`
8. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_stem_blocked.png`
9. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_1024x768.png`
10. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_modal_mode.png`
11. `C:\Users\Admin\.gemini\antigravity\brain\37dce471-a4cf-40ce-b94e-46106cb2fffa\after_fx_wide_1920x1080.png`

---

## G. Collision Test Results (`> 1.0 px` Tolerance)

Isolated `--user-data-dir` + `LOCALAPPDATA`/`APPDATA`, `devicePixelRatio: 0.900`:

| Viewport / State | Target | Actual CSS px | Drawer / Grid px | Cols | Cards / Ed | Sibling | Intra | `edCovers` | `edOut` | RG `bottomOut` | Overflow | Trunc |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1. Connected `off` | `1440×900` | `1600×1000` | `700×560 / 436.3` | 2 | 6 / 0 | **0/45** | **0/97** | 0 | n/a | **0** (`h=101.8`) | **0** | 0 |
| 1b. Connected `5 on` | `1440×900` | `1600×1000` | `700×560 / 436.3` | 2 | 6 / 0 | **0/45** | **0/97** | 0 | n/a | **0** (`h=101.8`) | **0** | 0 |
| 1c. Classic expanded | `1440×900` | `1600×1000` | `700×560 / 436.3` | 2 | 6 / 0 | **0/45** | **0/118** | 0 | n/a | **0** (`h=101.8`) | **0** | 0 |
| 2. Connected | `1280×800` | `1422×888` | `700×560 / 436.3` | 2 | 6 / 0 | **0/45** | **0/97** | 0 | n/a | **0** (`h=101.8`) | **0** | 0 |
| 3. Connected | `1024×768` | `1137×853` | `700×560 / 436.3` | 2 | 6 / 0 | **0/45** | **0/97** | 0 | n/a | **0** (`h=101.8`) | **0** | 0 |
| 4. Compact connected | `900×700` | `1000×777` | `700×560 / 436.3` | 2 | 6 / 0 | **0/45** | **0/97** | 0 | n/a | **0** (`h=101.8`) | **0** | 0 |
| 5. Modal (`visible`) | `1440×900` | `1600×1000` | `760×620 / 488.3` | 2 | 6 / 0 | **0/45** | **0/97** | 0 | n/a | **0** (`h=101.8`) | **0** | 0 |
| 6. Wide connected | `1920×1080` | `2133×1200` | `700×560 / 436.3` | 2 | 6 / 0 | **0/45** | **0/97** | 0 | n/a | **0** (`h=101.8`) | **0** | 0 |

- **ReplayGain containment:** `cardH = 101.8 px`, `maxTopOut/BottomOut/LeftOut/RightOut/groupBottomOut = 0` (was `48 px` with `+37.2 px` spill).
- **Detail editor containment:** `position: static`, `leftOut/rightOut/topOut/bottomOut = 0` across all 6 editor-switch steps and Test 3 (was `bottomOut: 6.0 px`).
- **Overflow:** `0` across `.audio-menu-card`, `.settings-body`, `.audio-panel.active`, `#fx-card-grid`, `#fx-detail-editor`, `#fx-playback-utils` (was `+24 px` on connected drawer).
- **Modal scrim:** `rgba(5, 7, 13, 0.72)` + `blur(8px)`; card surface `rgba(14, 16, 24, 0.94)`.

---

## H. Functional Verification (Tests 1–5 + Relaunch Persistence)

- **Test 1 (Multiple effects enabled):** Bass Enhancer, Tube Warmth, Crossfeed, Compressor, Center Vocal all `card: true` and `ctrl: true`; Play/Pause Fade stays off; `#fx-active-summary` = `5 Active`; `0` collisions.
- **Test 2 (Switching detail editors):** Bass → Tube → Crossfeed → Compressor → Center Vocal → Bass; strictly `1` `#fx-detail-editor` visible, single `aria-expanded` match, all 5 remain enabled, `0` collisions/outs. Center Vocal displays `EXPERIMENTAL DSP` badge + honest warning box.
- **Test 3 (Disable while another editor is open):** Disabling Tube Warmth while Bass Enhancer editor is open leaves Bass enabled & open (`Bass Enhancer Settings`), Tube disabled (`ctrl: false`), summary `4 Active`, `0` collisions.
- **Test 4 (Close/reopen, collapse, PEQ, Reverb, Reset):**
  - Close/reopen OK. Collapsed FX + Classic sections **stay collapsed** after `window.syncAudioFxUiState()`.
  - Equalizer tab: added band, clicked `.peq-chip` → drawer **stays open**. Dragged PEQ SVG node (`circle.peq-node-circle`, unobstructed): `cx: 209.0 → 246.9`, `cy: 66.0 → 42.7` (`632 Hz → 1.29 kHz`, `0.0 dB → +5.0 dB`), `sameGRef: true`, `gConnected: true`, `cConnected: true`.
  - Classic `#slider-reverb = 40` → `#fx-classic-summary` updated `Off → 1 Active`.
  - `#btn-reset-audio`: `speed 1.25→1`, `pitch 3→0`, `reverb 40→0`, `distortion 0`, `echo 0`, Classic `Off`, 8D `active:false / ls:null / engine:false`, FX `4 Active → 0 Active`, ReplayGain `album → track`, Skip Silence `1 → 0`.
- **Test 5 (Performance governor & paused states):** Rapid 5× open/switch/close under `html.eclipse-governor-paused` + `body.unfocused.app-paused.hidden-window` (and after removing `html.eclipse-governor-paused` alone) kept `clipPath: "none"`, `opacity: "1"`, `animName: "none"`, `animState: "running"`.
- **Real Relaunch Persistence:** With same isolated `--user-data-dir` + `LOCALAPPDATA`, relaunch restored Bass ON (`0.65 / 110 Hz`), Tube **OFF** (`0.55 / 0.4` preserved!), Crossfeed ON (`strong / 0.65`), Compressor ON (`-22 dB / 6:1`), `3 Active`, and `#fx-detail-editor` closed (`hidden`).
- **AI Stem Separation:** `uvr-mdx-net-voc-ft [BLOCKED]`, `License: NOT_VERIFIED`, all 5 buttons (`Vocals`, `Instrumental`, `Custom`, `Separate Track`, `Clear Cache`) `disabled: true`.
- **Brand & Console Checks:** `0` brand hits inside `#audio-settings-modal` + `.audio-menu-card`; `0` `console.error`; `0` uncaught exceptions.

---

## I. Regression Results

- Focused audio/FX suite (`7` files incl. `test/audio-fx-redesign.test.js`): **`58/58 pass, 0 fail, 0 skip`** (`5,380.92 ms`).
- `test/audio-fx-redesign.test.js`: **`17/17 pass`**, `BRAND_HITS=0`.
- `node test-integration-verification.js`: **EXIT 0**.
- Full `npm test`: **`819/819 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo`** (`16` suites, `163,768.03 ms`).
- Windows rebuild (`npm run dist -- --win --dir`): **EXIT 0**, `Eclipse.exe` `2026-12-24T20:15:09` (`212.72 MB`), `app.asar` `74.58 MB` (`7,184` entries, `ASAR_FORBIDDEN=[]`), `onnxruntime-node\bin\napi-v6\win32\x64\` = 4 files.
- Cleanup: Zero stray `Eclipse.exe` processes; all `D:\Temp\eclipse-fx-*` temp dirs deleted (`Test-Path: False`).

---

## J. Known Limitations & Minor Pre-Existing Issues

1. **Manual audio listening QA (`MANUAL_AUDIO_QA_PENDING`):** Visual/DOM/persistence QA is complete; subjective listening QA remains pending with the user.
2. **AI Stem Separation (`MODEL_LICENSE_BLOCKED`):** `uvr-mdx-net-voc-ft` remains fail-closed pending verified redistribution license for model weights.
3. **Minor non-redesign edge cases logged by `fx-packaged-qa`:**
   - `src/renderer/app.js:8870-8883`: toggling `connected_audio` from `false → true` while `#audio-settings-modal` is open does not call `closeModal(el.audioSettingsModal)`.
   - Pre-existing outer chrome crowding at `1024×768` (search bar overlaps source pill; play button crowds `A`/`B` loop labels — outside Audio FX drawer).
   - Pre-existing `net::ERR_FILE_NOT_FOUND` log entries for `assets/riff.svg`, `assets/liked.png`, and `src/renderer/app.js` (from `getDefaultsJsonSync` on blank `LOCALAPPDATA`); top header source bar outside Audio modal shows pre-existing source label.
4. **Wide desktop grid columns:** Connected drawer intentionally caps at `700 px` (`audio-panel` `436 px`), keeping a spacious 2-column grid even at `1920×1080` so cards remain compact and balanced without awkward empty horizontal space.

---

## K. Git Integrity

- **Branch:** `fix/audio-phase1-runtime-integration` (did NOT touch `main`).
- **HEAD:** `b96673de26396ffd07f2b428b445ee35333d35a1` (left uncommitted per Section 13; NO push, NO PR, NO merge, NO reset/force-push).
- **Modified tracked files (4):** `src/renderer/app.js`, `src/renderer/index.html`, `src/renderer/modules/eq-editor.js`, `src/renderer/styles.css`.
- **New untracked files added by this task (2):** `test/audio-fx-redesign.test.js`, `docs/reports/audio-fx-ui-redesign-report.md`.
- **Pre-existing untracked files:** All 16 preserved intact (`PORT-FROM-MOBILE.md`, `PORT-PLAN-DETAILED.md`, `docs/architecture/`, 11 prior reports in `docs/reports/`, `docs/research/namida-audio-source-audit.md`, `prompt.txt`).
