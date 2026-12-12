# Straw Hat Voice Lab

A browser-based audio tool that **removes noise and distortion** from recordings, **detects the pitch, note, chord, key and tempo** of what is being heard or recorded, and **matches a voice** against enrolled samples of the Straw Hat crew (Luffy, Zoro, Sanji, Nami, Chopper, Usopp, Brook, Franky, Robin and Jinbe).

Everything runs locally in the browser in plain JavaScript. There is no server, no AI model and no upload; audio never leaves the device.

---

## 1. Project requirements and how they are met

| Requirement | Where it is implemented |
|---|---|
| Cancel environmental noise and distortion | **Clean studio** tab: rumble filter, mains-hum remover, spectral noise reduction, noise gate, clipping-safe peak limiter (`dsp.js` §2–§5) |
| Detect the tone / note / pitch being heard | **Pitch & chords** tab: live tuner from the microphone (note, octave, frequency, cents sharp/flat) and a note-by-note list for recorded clips (YIN algorithm, `dsp.js` §6) |
| Detect chords | Live chord finder plus a chord timeline for recorded clips: 12 roots × 9 chord types = 108 chords (`detectChord`) |
| Extra features for everyday users and content creators | Loudness normalisation for YouTube/Spotify/podcasts, automatic pause trimming, presets, A/B comparison, spectrogram, before/after meters, key and tempo detection, vocal range, MIDI / CSV / chord-sheet / report export, Straw Hat voice matching |

---

## 2. How to run it

1. Keep these files together in one folder:
   `index.html`, `styles.css`, `dsp.js`, `app.js`, `den_den_mushi.jpg`
2. Open `index.html` in a current desktop browser (Chrome, Edge, Firefox or Safari).

**Microphone features** (recording and the live tuner) need a *secure context*. Browsers allow the microphone on `https://` pages and on `http://localhost`, but often not from a `file://` page. To run on localhost:

```bash
# from inside the project folder
python -m http.server 8000
# then open http://localhost:8000
```

Opening and cleaning audio files works from either method.

---

## 3. Using the app

### 01 · Clean studio
1. Drop in an audio file (WAV, MP3, M4A, OGG, WEBM, or the audio track of an MP4) or press **Record from microphone**.
2. Choose a **preset**:

   | Preset | Noise reduction | Rumble | Hum | Gate | Trim pauses | Loudness |
   |---|---|---|---|---|---|---|
   | Voice-over / YouTube | 60% | on | auto | on | off | −14 LUFS |
   | Podcast / interview | 55% | on | auto | on | on | −16 LUFS |
   | Music & singing | 20% | off | auto | off | off | off |
   | Noisy room / street | 85% | on | auto | on | off | −14 LUFS |
   | Gentle touch-up | 30% | on | off | off | off | off |

   Changing any control switches the preset to **Custom** and re-processes the clip automatically. Settings are remembered between visits.
3. Compare with the **Original / Cleaned** buttons (or press **B**), switch between **Waveform** and **Spectrogram**, and check the **before/after meters** (peak, loudness, noise floor, speech-to-noise ratio, length).
4. **Download cleaned WAV** saves a 16-bit mono WAV at the original sample rate (up to 48 kHz).

### 02 · Pitch & chords
* **Live tuner & chord finder:** press **Start listening** and sing, hum or play. You get the note name and octave, the exact frequency, and a needle showing how many cents sharp or flat you are (green within ±5 cents). The chord appears when three or more notes ring together. Twelve bars show the energy of each pitch class, and a graph shows your recent pitch over time. **A4** can be recalibrated (e.g. 432 or 442 Hz), and **Sensitivity** sets how quiet a sound can be and still be analysed.
* **Clip analysis** (automatic after cleaning): key, tempo (BPM), typical pitch, vocal/instrument range, a clickable chord timeline, a pitch contour and a table of every detected note. Clicking a chord, note or point on the contour plays the clip from that moment.
* **Exports:** MIDI file of the detected melody (open in GarageBand, FL Studio, MuseScore, etc.), notes CSV, a plain-text chord sheet with timestamps (copied to the clipboard, ready for a video description) and a full JSON report.

### 03 · Voice ID
1. Enroll one or more clear reference clips per character (**Add sample**, or **Use current clip as a sample**). Two or three samples per character give steadier results.
2. Load a clip in the Clean studio and press **Identify voice**. The closest match and the top three candidates are shown with similarity bars.
3. Crews let you keep separate sets of references (e.g. Japanese and English voice casts). Profiles can be exported and imported as JSON, and a crew (fingerprints plus one saved cleaned clip) can be downloaded as a ZIP.

**Keyboard shortcuts:** `Space` play/pause, `B` switch original/cleaned, `←` `→` move between tabs when a tab is focused.

---

## 4. Project structure

```
index.html          Page layout: cover page and the three lab tabs
styles.css          Visual design, light/dark themes, responsive layout
dsp.js              Signal-processing library (no dependencies, also runs in Node.js)
app.js              User interface, audio I/O, storage, exports
den_den_mushi.jpg   Cover image
```

`dsp.js` contains only pure functions on `Float32Array` sample buffers, so the algorithms can be unit-tested outside the browser. `app.js` handles decoding, the microphone, drawing and storage. The browser's `OfflineAudioContext` is used for high-quality resampling and stereo-to-mono down-mixing.

### Processing pipeline

```
file / microphone
   │  decode (Web Audio)  →  mono, original rate (≤ 48 kHz)
   ▼
 1. Hum remover      notch filters at 50/60 Hz + harmonics (auto-detected)
 2. Rumble filter    4th-order Butterworth high-pass, 80 Hz
 3. Noise reduction  spectral subtraction with automatic noise profile
 4. Noise gate       turns down the gaps between phrases
 5. Pause trimming   shortens silences longer than 0.6 s
 6. Loudness         gain to LUFS target, look-ahead limiter at −1 dBFS
   │
   ├──► cleaned WAV (playback / download)
   └──► 16 kHz copy ──► pitch, notes, chords, key, tempo, voice fingerprint
```

---

## 5. Algorithms and formulas

This is deterministic digital signal processing. Nothing is trained, and no statistical model or neural network is used.

### 5.1 Signal model
A recording is modelled as `y[n] = s[n] + d[n] + h[n]`, where `s` is the wanted voice or instrument, `d` is broadband background noise, and `h` is narrow-band interference such as mains hum. Low-frequency rumble is treated as noise below about 80 Hz.

### 5.2 Biquad filters (rumble and hum)
All IIR filters use the direct-form-I biquad

```text
y[n] = b0·x[n] + b1·x[n−1] + b2·x[n−2] − a1·y[n−1] − a2·y[n−2]
```

with coefficients from the RBJ *Audio EQ Cookbook* (`ω0 = 2πf0/Fs`, `α = sin ω0 / 2Q`).

* **Rumble filter:** two cascaded high-pass sections at 80 Hz with Q = 0.5412 and Q = 1.3066 form a 4th-order Butterworth filter, which falls off at 24 dB/octave.
* **Hum detection:** the Goertzel algorithm measures power at 50, 100, 150, 200 Hz and at 60, 120, 180, 240 Hz, comparing each with the power 6 Hz either side:

  ```text
  score(base) = ¼ Σ_h log10( P(h·base) / ½[P(h·base − 6) + P(h·base + 6)] )
  ```
  Hum is reported when the best score exceeds 0.5 (about 3× more energy than its neighbours).
* **Hum removal:** notch filters at every harmonic of the detected frequency up to 1 kHz, each about 2 Hz wide (`Q = f/2`), so speech and music are left untouched.

### 5.3 Spectral noise reduction
The signal is split into frames of `N` samples (1,024 at 16 kHz, 2,048 at 32–48 kHz) with hop `H = N/4` and a Hann window:

```text
w[n] = 0.5 − 0.5·cos(2πn / (N − 1))
X_m[k] = DFT{ x[mH + n] · w[n] }
```

**Automatic noise profile.** The quietest 10% of frames (at least 6) are assumed to hold only background noise:

```text
N̂[k] = mean over quietest frames of |X_m[k]|
```

This removes the old requirement for a silent lead-in at the start of the clip.

**Gain with over-subtraction** (strength `a` from 0 to 1):

```text
α = 0.8 + 2.2a            floor = 0.25 − 0.17a
G_m[k] = max(floor, 1 − α·N̂[k] / |X_m[k]|)
```

**Smoothing against "musical noise".** Gains are averaged across neighbouring bins, `(G[k−1] + 2G[k] + G[k+1]) / 4`. Over time they rise instantly but fall halfway per frame, `S_m = G if G ≥ S_{m−1}, else ½S_{m−1} + ½G`. The cleaned frames `S_m[k]·X_m[k]` are inverse-transformed, windowed again and overlap-added, then divided by `Σ w²` so the volume stays constant.

### 5.4 Noise gate
RMS level is measured in 10 ms blocks. With noise floor `L10` (10th percentile) and loud level `L98` (98th percentile), the gate opens above `L10 + min(9 dB, (L98 − L10)/2)`. It holds open for 150 ms and pre-opens 20 ms early. When closed it lowers the signal by 18 dB rather than muting it, which sounds more natural. Gain changes use a 3 ms attack and 80 ms release.

### 5.5 Pause trimming (automatic jump cut)
Quiet runs (below the noise floor + up to 10 dB) longer than 0.6 s are cut down to 0.25 s, leaving 0.125 s on each side. Each join gets a 5 ms fade to avoid clicks. The amount of time removed is reported.

### 5.6 Loudness (ITU-R BS.1770-4 / EBU R128)
The signal is K-weighted (a high-shelf pre-filter plus an RLB high-pass) and cut into 400 ms blocks with 75% overlap:

```text
L_block = −0.691 + 10·log10( mean(y_K²) )
```

Blocks below −70 LUFS (absolute gate) are discarded. Blocks more than 10 LU below the mean of the rest (relative gate) are discarded too. The integrated loudness is the level of the remaining blocks' mean power. The clip is then scaled by `gain_dB = target − measured`.

Common targets: **−14 LUFS** (YouTube, Spotify, TikTok), **−16 LUFS** (Apple Podcasts and most podcast hosts), **−23 LUFS** (EBU R128 broadcast).

### 5.7 Look-ahead peak limiter
This keeps peaks at or below −1 dBFS (0.891) without clipping distortion:

```text
need[n] = min(1, c / |x[n]|)
held[n] = min( need[n … n+L] )          L = 5 ms look-ahead
g[n]    = mean( held[n−L … n] )         gain is already down when the peak arrives
release: g rises back towards 1 with an 80 ms time constant
```

### 5.8 Pitch detection (YIN)
For each frame, YIN (de Cheveigné & Kawahara, 2002) computes the difference function and its cumulative-mean-normalised form:

```text
d(τ)  = Σ_j (x[j] − x[j+τ])²  =  e0 + eτ − 2·r(τ)
d′(τ) = d(τ) · τ / Σ_{i=1..τ} d(i)
```

The period is the first `τ` where `d′(τ) < 0.15` (or the global minimum if that is below 0.35), refined by parabolic interpolation. The cross-correlation `r(τ)` is computed with FFTs, so a frame costs three FFTs instead of O(N²) work. Frequency is `f0 = Fs / τ` and clarity is `1 − d′(τ)`.

**Note name and tuning** (A4 = 440 Hz by default):

```text
m      = 69 + 12·log2(f0 / A4)          MIDI note number
note   = round(m)                        e.g. 69 → A4, 60 → C4
cents  = 100·(m − note)                  + sharp, − flat
```

**Live mode:** 4,096-sample frames at the microphone's sample rate, a 5-frame median to steady the display, and the last note held for about half a second.

**Clip mode:** 64 ms frames every 16 ms, a 5-frame median filter, then segmentation into note events. A new note starts when the pitch moves more than 0.6 semitones; notes shorter than 80 ms are dropped.

### 5.9 Chroma and chord detection
Each spectral peak between 60 Hz and 2 kHz is refined by parabolic interpolation, mapped to its nearest pitch class `round(m) mod 12`, and added to a 12-bin **chroma** vector. The weight is `|X| / (1 + f/800)`, which favours fundamentals over overtones.

Chords are found by **template matching**: cosine similarity between the chroma vector `c` and a binary template `t` for every root and chord type,

```text
score = bias · (c · t) / (‖c‖ · ‖t‖)
```

Chord types: major, minor, 7, maj7, m7, dim, aug, sus2, sus4. The `bias` (1.00 for triads down to 0.92 for augmented) breaks ties in favour of simpler chords. A chord is reported only when at least three pitch classes are active (≥ 30% of the strongest) and the score is at least 0.75 (clip) or 0.8 (live).

For clips, chroma is averaged over 0.5 s windows, and identical neighbours are merged into the chord timeline. Pitch frames inside a detected chord are excluded from the note list and range, because YIN reports a chord's combined low "virtual pitch" there (C–E–G looks like C2).

### 5.10 Key detection
The clip's total chroma is correlated (Pearson) with the Krumhansl–Kessler major and minor key profiles rotated to all 12 tonics. The best of the 24 keys is shown with its correlation and the runner-up (often the relative major or minor).

### 5.11 Tempo detection
An onset envelope is built from half-wave-rectified spectral flux of log magnitudes, `Σ_k max(0, log(1+100|X_t[k]|) − log(1+100|X_{t−1}[k]|))`, with the local mean subtracted. Its autocorrelation is searched over 60–200 BPM with a soft preference around 120 BPM, `w = exp(−½ (log2(BPM/120) / 0.9)²)`, then refined by parabolic interpolation. Beat strength is `ACF(lag) / ACF(0)`. Clips shorter than 6 seconds are not tempo-analysed.

### 5.12 Voice fingerprint and matching
From 16 kHz cleaned audio (1,024-sample frames, frames below an energy threshold skipped):

```text
b_j = bandMagnitude_j / Σ_q bandMagnitude_q      24 log-spaced bands, 70–7,800 Hz
C   = Σ_k f_k|X[k]| / Σ_k |X[k]|                 spectral centroid (brightness)
F   = median YIN pitch of the clip
Z   = mean zero-crossing ratio
v   = [b_1 … b_24,  min(1, C/6000),  min(1, F/750),  Z]       27 values
```

Distance between clip `v` and reference `r`:

```text
B = Σ_j |v_j − r_j|                                  (j = 1…24)
T = 0.65|v_26 − r_26| + 0.25|v_25 − r_25| + 0.10|v_27 − r_27|
D = min(1, 0.40·B + 0.70·T)
d(character)  = min D over that character's references
similarity %  = round(100·(1 − d))
```

The displayed percentage is a similarity score, not a probability.

> **Version note:** v1 estimated `F` from the largest *real* FFT coefficient, which was a bug. v2 uses the median YIN pitch. Fingerprints from v1 still import, but re-enrolling your reference clips gives more accurate matches.

---

## 6. Testing

`dsp.js` can be loaded in Node.js (`const DSP = require("./dsp.js")`). The algorithms were checked against synthetic signals with known answers:

| Test | Result |
|---|---|
| YIN on 82.41 Hz (E2), 261.63 Hz (C4), 440 Hz (A4) | within 0.1% of the true frequency, correct note names |
| Chords from pure tones: C, Am, G7, Dm7, Bdim | all identified correctly |
| C-major scale melody | 11/11 notes correct, key = C major |
| Progression C–G–Am–F (2 s each) | timeline C, G, Am, F |
| Clicks at 120 BPM | 120.4 BPM |
| 60 Hz and 50 Hz hum detection, clean tone | 60, 50 and "no hum" |
| Hum notch | > 95% of the 60 Hz component removed |
| 1 kHz sine at 0 dBFS | −3.01 LUFS (reference value −3.01) |
| Normalise to −14 LUFS | −14.00 LUFS, peaks ≤ −1 dBFS |
| Noisy tone, spectral reduction 70% | noise in silent parts reduced to 14% |
| Speech-like clip with 1.5 s pauses | both pauses trimmed, 2.5 s removed |

In-browser test (10 s stereo clip with chords, a melody, 60 Hz hum and noise): hum detected and removed, noise floor −31.7 → −62.1 dB, speech-to-noise 16.6 → 50.4 dB, loudness −17.4 → −14.1 LUFS, key C major, chords C–G–Am–F, melody C4–A4. Processing took about 0.6 s. A 3-minute 48 kHz clip takes roughly 5–8 s on a laptop (the page shows each step while it works).

---

## 7. Limitations

* Noise reduction works best on **steady** noise (fans, AC, hiss, traffic rumble). Sudden noises (doors, dogs, keyboard clicks), heavy room echo and severe clipping are only partly reduced.
* Pitch detection is **monophonic**: one voice or one melodic instrument at a time. Chords are detected from the overall pitch-class content, so a singer over a guitar shows the guitar's chords, and individual notes inside a chord are not transcribed.
* Chord detection is best for clear instrumental recordings. Distorted guitars, drums and dense mixes reduce accuracy. Inversions are reported as their root-position chord (C/E shows as C).
* Tempo is estimated only when the clip has a steady pulse. Half- or double-tempo answers are possible.
* Voice matching compares broad timbre and pitch only. Results depend on reference quality, language, recording conditions and how a voice actor performs a scene. It is an estimate, **not** proof of who is speaking.
* Browser noise suppression (the checkbox next to Record) is designed for speech and can remove sustained musical notes. Leave it off for instruments.

---

## 8. Privacy

All processing happens in the browser. Reference fingerprints are stored in `localStorage`, and a crew's saved cleaned clip in `IndexedDB`, on the user's device only. Profile backups contain numbers, not recordings. The only network request is for the Google Fonts stylesheet; without it the page falls back to system fonts and works offline.
