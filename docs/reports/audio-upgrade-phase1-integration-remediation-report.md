# Eclipse Audio Upgrade — Phase 1 Integration Remediation Report

## A. Git Information
- **Base commit SHA:** `1676441060bf11fa42265fa71a46c82c42209826`
- **Remediation branch:** `fix/audio-phase1-runtime-integration`
- **Main branch:** untouched at `1676441`

## B. Workstream Results
| Workstream | Status | Focused Tests | Notes |
|---|---|---|---|
| WS1: Core Audio Graph & DSP | `PASS` | `6/6` (`test/audio-graph-dual-deck.test.js`) | `setParametricEq(deckId, config)`, `setCompressorEnabled()`, real L/R Crossfeed (`ChannelSplitter`/`ChannelMerger` pre-HRTF), `[0, 1]` bounded `_applyMasterVolume()`. |
| WS2: PEQ, AutoEQ & Per-Track Config | `PASS` | `7/7` (`test/peq-pertrack.test.js`) | Loaded in `index.html` before `eq-editor.js`; `EclipsePerTrackAudioConfig` wired in `app.js` `playTrack`. |
| WS3: ReplayGain & Gain Composition | `PASS` | `6/6` (`test/replaygain-core.test.js`) | `applyReplayGain(track, deckId)` routes to `setReplayGainDb(db, deckId)` instead of `normGain`. |
| WS4: Skip Silence, Gapless & Fade | `PASS` | `7/7` (`test/skip-silence.test.js`) | `skip-silence.js` loaded in `index.html`, wired to `getPreDspAnalyser()` & `planGaplessHandoff()` in `app.js`. |
| WS5: Stem Runtime, IPC & Cache | `PARTIAL` (`UVR-MDX-NET-Voc_FT` `BLOCKED`) | `7/7` (`test/stem-ipc-cache.test.js`) | `eclipse-stem` scheme & `registerStemIpc()` wired in `main.js` + `preload.js`; `model-manager.js` fail-closed when `BLOCKED`; real RIFF/WAVE parser/validator + Range 200/206/416 tests. |
| WS6: Stem Mixer & UI | `PASS` (scaffolding) | `4/4` (`test/stem-mixer.test.js`) | `stem-mixer.js` & `stem-ui.js` loaded in `index.html`; Original fallback active while model is `BLOCKED`. |

## C. Regression & Integration Verification
- `node test-integration-verification.js`: **PASS (exit 0)**
- `npm test`: **739/739 pass**, **0 fail**, **0 skipped**, **0 cancelled**
- Windows packaged smoke test: **NOT RUN** on `fix/audio-phase1-runtime-integration`
