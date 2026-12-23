# Audio FX QA Fixtures (`tools/audio-fx-qa`)

Deterministic 44.1 kHz, 16-bit PCM stereo WAV fixtures for verifying Eclipse PC audio FX, routing, dynamics, and playback transitions.

## Generating the Fixtures

```powershell
cd d:\Eclipse\eclipse-pc
node tools/audio-fx-qa/generate-qa-fixtures.js
```

To write to a custom directory:

```powershell
node tools/audio-fx-qa/generate-qa-fixtures.js --out C:\temp\audio-fx-qa
```

## Opening Fixtures in Eclipse

1. Launch Eclipse PC.
2. Open **Local Files** (or drag and drop the generated `.wav` files from `tools/audio-fx-qa/output/` into the Eclipse window/queue).
3. Enable or toggle the target Audio FX in the Equalizer / Audio FX panel and verify against the criteria below.

## Fixture Reference

### 1. `01-flat-1khz-pink.wav`
- **Format:** 5s, 44100 Hz, 2ch, 16-bit PCM
- **Signal Composition:** -12 dBFS 1 kHz sine + -20 dBFS deterministic pink noise
- **FX to Test:** Bypass / Flat EQ / Master Gain / Preamp
- **Expected Output:** Clean 1 kHz tone over even broadband pink noise without distortion or unexpected spectral tilt.
- **PASS Criteria:** Zero audible clicks, zero clipping, bypass matches flat EQ level/tone.
- **FAIL Symptoms:** Audible hum, harshness, level jump when toggling flat EQ, or stereo imbalance.

### 2. `02-lowfreq-60hz-2khz.wav`
- **Format:** 5s, 44100 Hz, 2ch, 16-bit PCM
- **Signal Composition:** -9 dBFS 60 Hz sine + -12 dBFS 2 kHz sine
- **FX to Test:** Bass Boost, Low-shelf / High-shelf EQ, Sub-bass filters
- **Expected Output:** Clear separation between 60 Hz fundamental and 2 kHz upper tone; boosting bass increases 60 Hz weight without muddying or distorting 2 kHz.
- **PASS Criteria:** Smooth gain change on 60 Hz band, no intermodulation buzz on 2 kHz.
- **FAIL Symptoms:** Crackling/clipping on bass boost, 2 kHz ducking unexpectedly, or filter zipper noise.

### 3. `03-stereo-lr-isolation.wav`
- **Format:** 5s, 44100 Hz, 2ch, 16-bit PCM
- **Signal Composition:** Left-only 1.2 kHz damped impulse every 0.5s (-3 dBFS); Right-only steady 440 Hz sine (-12 dBFS)
- **FX to Test:** Balance / Pan, Stereo Width, Mono Downmix, 8D Spatial Audio
- **Expected Output:** Impulses strictly in Left ear, steady 440 Hz strictly in Right ear at neutral settings.
- **PASS Criteria:** Complete L/R isolation at neutral; Mono sums both cleanly; Balance shifts L/R without phase cancellation.
- **FAIL Symptoms:** Bleed between channels at neutral, swapped L/R, or dropped channel on Mono toggle.

### 4. `04-compressor-dynamic.wav`
- **Format:** 6s, 44100 Hz, 2ch, 16-bit PCM
- **Signal Composition:** 330 Hz sine alternating between -24 dBFS baseline and -2 dBFS 350 ms transient bursts (at 1s, 3s, 5s)
- **FX to Test:** Compressor / Limiter / Normalization
- **Expected Output:** -2 dBFS bursts are tamed without pumping or hard digital clipping; -24 dBFS bed remains steady.
- **PASS Criteria:** Bursts stay controlled below 0 dBFS; smooth recovery back to -24 dBFS.
- **FAIL Symptoms:** Hard clipping/crackling on bursts, severe volume pumping, or silence after transient.

### 5. `05-silence-and-quiet.wav`
- **Format:** 6s, 44100 Hz, 2ch, 16-bit PCM
- **Signal Composition:** 0–3s at -60 dBFS dithered silence floor; 3–6s at -36 dBFS 880 Hz sine
- **FX to Test:** Noise Gate / Auto-Gain / Silence Skip / Fade-in
- **Expected Output:** First 3s remain near-silent without amplifying noise floor; 3–6s plays clean quiet 880 Hz tone.
- **PASS Criteria:** No hiss/hum amplification during 0–3s; clean onset at 3s.
- **FAIL Symptoms:** Loud hiss during 0–3s (runaway AGC), or 3–6s tone completely muted by aggressive gate.

### 6. `06-fade-transition.wav`
- **Format:** 6s, 44100 Hz, 2ch, 16-bit PCM
- **Signal Composition:** Steady -10 dBFS 523.25 Hz (C5) sine
- **FX to Test:** Rapid Play / Pause, Seek, Crossfade, Output Device Switch
- **Expected Output:** Smooth micro-fades on Play/Pause and Seek with zero clicks or pops.
- **PASS Criteria:** Repeated rapid Play/Pause produces clean, pop-free transitions.
- **FAIL Symptoms:** Audible click/pop on pause/resume, stuck buffer, or pitch/speed glitch.

### 7. `07-fullband-music-like.wav`
- **Format:** 8s, 44100 Hz, 2ch, 16-bit PCM
- **Signal Composition:** 4-chord progression (C-Am-F-G, 2s each) with fundamental + 2nd harmonic and gentle stereo spread
- **FX to Test:** Multi-band EQ Presets, Reverb / Spatializer, Pitch / Tempo, Full FX Chain
- **Expected Output:** Musical, balanced chord transitions with preserved stereo image and zero digital artifacts.
- **PASS Criteria:** All FX presets apply smoothly in real time without dropouts or buffer underruns.
- **FAIL Symptoms:** Audio stutter, metallic ringing, or stereo collapse during preset switching.
