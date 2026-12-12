/*
 * Straw Hat Voice Lab — signal-processing core
 * ---------------------------------------------
 * Pure JavaScript, no dependencies, no network. Every function works on
 * Float32Array sample buffers, so the same code runs in the browser
 * (exposed as window.DSP) and in Node.js (module.exports) for testing.
 *
 * Sections
 *   1. FFT, windows and small statistics helpers
 *   2. Filters: biquad, high-pass (rumble), mains-hum detection and notches
 *   3. Spectral noise reduction
 *   4. Noise gate and silence (pause) trimming
 *   5. Loudness (ITU-R BS.1770 / EBU R128) and a look-ahead peak limiter
 *   6. Pitch (YIN), note names, chroma, chords, key and tempo
 *   7. Whole-clip music analysis and exports (MIDI, CSV, chord sheet)
 *   8. Voice fingerprint used by the Straw Hat voice matcher
 */
(function (root) {
  "use strict";

  const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const mod12 = (n) => ((n % 12) + 12) % 12;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /* ------------------------------------------------------------------ */
  /* 1. FFT, windows, statistics                                         */
  /* ------------------------------------------------------------------ */

  const fftTables = new Map();
  function tablesFor(n) {
    let table = fftTables.get(n);
    if (table) return table;
    if (n < 2 || (n & (n - 1))) throw new Error("FFT size must be a power of two.");
    const bits = Math.round(Math.log2(n));
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      rev[i] = r;
    }
    const cos = new Float64Array(n / 2);
    const sin = new Float64Array(n / 2);
    for (let k = 0; k < n / 2; k++) {
      cos[k] = Math.cos((2 * Math.PI * k) / n);
      sin[k] = Math.sin((2 * Math.PI * k) / n);
    }
    table = { rev, cos, sin };
    fftTables.set(n, table);
    return table;
  }

  /** In-place radix-2 FFT. `re` and `im` are Float64Arrays of equal power-of-two length. */
  function fft(re, im, inverse = false) {
    const n = re.length;
    const { rev, cos, sin } = tablesFor(n);
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let start = 0; start < n; start += len) {
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step];
          const wi = inverse ? sin[k * step] : -sin[k * step];
          const a = start + k;
          const b = a + half;
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < n; i++) {
        re[i] /= n;
        im[i] /= n;
      }
    }
  }

  const hannCache = new Map();
  /** Hann window w[n] = 0.5 - 0.5 cos(2πn / (N - 1)). */
  function hann(n) {
    let w = hannCache.get(n);
    if (!w) {
      w = new Float64Array(n);
      for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
      hannCache.set(n, w);
    }
    return w;
  }

  function nextPow2(n) {
    let p = 1;
    while (p < n) p <<= 1;
    return p;
  }

  function median(values) {
    if (!values.length) return NaN;
    const s = Float64Array.from(values).sort();
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function percentile(values, p) {
    if (!values.length) return NaN;
    const s = Float64Array.from(values).sort();
    return s[clamp(Math.round(p * (s.length - 1)), 0, s.length - 1)];
  }

  const toDb = (v) => 20 * Math.log10(Math.max(v, 1e-6));

  function peak(x) {
    let p = 0;
    for (let i = 0; i < x.length; i++) {
      const a = Math.abs(x[i]);
      if (a > p) p = a;
    }
    return p;
  }

  /** Magnitude spectrum of one Hann-windowed frame starting at `start`. */
  function frameMagnitudes(x, start, n, re, im) {
    const w = hann(n);
    for (let i = 0; i < n; i++) {
      re[i] = (x[start + i] || 0) * w[i];
      im[i] = 0;
    }
    fft(re, im);
    const mags = new Float64Array(n / 2 + 1);
    for (let k = 0; k <= n / 2; k++) mags[k] = Math.hypot(re[k], im[k]);
    return mags;
  }

  /* ------------------------------------------------------------------ */
  /* 2. Filters                                                          */
  /* ------------------------------------------------------------------ */

  /** RBJ "Audio EQ Cookbook" biquad coefficients, normalised by a0. */
  function rbj(type, freq, fs, q) {
    const w0 = (2 * Math.PI * freq) / fs;
    const cw = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    let b0;
    let b1;
    let b2;
    if (type === "highpass") {
      b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2;
    } else if (type === "lowpass") {
      b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2;
    } else if (type === "notch") {
      b0 = 1; b1 = -2 * cw; b2 = 1;
    } else {
      throw new Error(`Unknown filter type ${type}`);
    }
    const a0 = 1 + alpha;
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: (-2 * cw) / a0, a2: (1 - alpha) / a0 };
  }

  /** Direct-form-I biquad: y[n] = b0x[n] + b1x[n-1] + b2x[n-2] - a1y[n-1] - a2y[n-2]. */
  function biquad(x, c) {
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const { b0, b1, b2, a1, a2 } = c;
    for (let i = 0; i < x.length; i++) {
      const x0 = x[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x0; y2 = y1; y1 = y0;
      y[i] = y0;
    }
    return y;
  }

  /** 4th-order Butterworth high-pass (two cascaded biquads) — removes rumble, wind and handling noise. */
  function highPass(x, fs, cutoff = 80) {
    return biquad(biquad(x, rbj("highpass", cutoff, fs, 0.5412)), rbj("highpass", cutoff, fs, 1.3066));
  }

  function goertzelPower(x, start, length, freq, fs) {
    const coeff = 2 * Math.cos((2 * Math.PI * freq) / fs);
    let s1 = 0, s2 = 0;
    for (let i = 0; i < length; i++) {
      const s0 = x[start + i] + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return s1 * s1 + s2 * s2 - coeff * s1 * s2;
  }

  /**
   * Detects electrical mains hum. Compares the energy at 50/60 Hz and their first
   * harmonics with the energy 6 Hz to either side. Returns 50, 60 or 0 (no hum).
   */
  function detectHum(x, fs) {
    const blockLength = Math.min(x.length, Math.round(fs));
    if (x.length < fs * 0.5) return 0;
    const blocks = Math.max(1, Math.min(8, Math.floor(x.length / blockLength)));
    const starts = Array.from({ length: blocks }, (_, b) =>
      blocks === 1 ? 0 : Math.floor((b * (x.length - blockLength)) / (blocks - 1)));
    const score = (base) => {
      let total = 0;
      for (let h = 1; h <= 4; h++) {
        const f = base * h;
        let tone = 0, side = 0;
        for (const s of starts) {
          tone += goertzelPower(x, s, blockLength, f, fs);
          side += (goertzelPower(x, s, blockLength, f - 6, fs) + goertzelPower(x, s, blockLength, f + 6, fs)) / 2;
        }
        total += Math.log10((tone + 1e-12) / (side + 1e-12));
      }
      return total / 4;
    };
    const s50 = score(50);
    const s60 = score(60);
    const best = s60 > s50 ? 60 : 50;
    return Math.max(s50, s60) > 0.5 ? best : 0;
  }

  /** Narrow notch filters (≈2 Hz wide) at the hum frequency and its harmonics up to 1 kHz. */
  function removeHum(x, fs, base) {
    let y = x;
    for (let h = 1; h <= 10; h++) {
      const f = base * h;
      if (f > 1000 || f > fs / 2 - 100) break;
      y = biquad(y, rbj("notch", f, fs, Math.max(10, f / 2)));
    }
    return y === x ? Float32Array.from(x) : y;
  }

  /* ------------------------------------------------------------------ */
  /* 3. Spectral noise reduction                                         */
  /* ------------------------------------------------------------------ */

  /**
   * Spectral subtraction with an automatic noise profile.
   *  - Noise profile N[k] = mean magnitude spectrum of the quietest 10% of frames
   *    (so the clip no longer needs a silent lead-in).
   *  - Gain G[k] = max(floor, 1 - α N[k] / |X[k]|), α = 0.8 + 2.2·strength.
   *  - Gains are smoothed across neighbouring bins and over time (fast attack,
   *    slow release) to avoid the "musical noise" warble of plain subtraction.
   *  - Weighted overlap-add (Hann, 75% overlap) rebuilds the signal.
   */
  function spectralDenoise(input, fs, strength) {
    strength = clamp(strength, 0, 1);
    if (strength <= 0) return Float32Array.from(input);
    const N = fs >= 32000 ? 2048 : 1024;
    const H = N / 4;
    if (input.length < N * 2) return Float32Array.from(input);
    const win = hann(N);
    const bins = N / 2 + 1;
    const frameCount = Math.ceil((input.length - N) / H) + 1;

    const energy = new Float64Array(frameCount);
    for (let f = 0; f < frameCount; f++) {
      const s = f * H;
      const end = Math.min(input.length, s + N);
      let e = 0;
      for (let i = s; i < end; i++) e += input[i] * input[i];
      energy[f] = e;
    }
    const order = Array.from({ length: frameCount }, (_, i) => i).sort((a, b) => energy[a] - energy[b]);
    const pick = Math.min(frameCount, Math.max(6, Math.round(frameCount * 0.1)));

    const re = new Float64Array(N);
    const im = new Float64Array(N);
    const noise = new Float64Array(bins);
    for (let p = 0; p < pick; p++) {
      const s = order[p] * H;
      for (let i = 0; i < N; i++) {
        re[i] = (input[s + i] || 0) * win[i];
        im[i] = 0;
      }
      fft(re, im);
      for (let k = 0; k < bins; k++) noise[k] += Math.hypot(re[k], im[k]) / pick;
    }

    const alpha = 0.8 + 2.2 * strength;
    const floor = 0.25 - 0.17 * strength;
    const output = new Float64Array(input.length + N);
    const weights = new Float64Array(input.length + N);
    const gain = new Float64Array(bins);
    const smooth = new Float64Array(bins).fill(1);

    for (let f = 0; f < frameCount; f++) {
      const s = f * H;
      for (let i = 0; i < N; i++) {
        re[i] = (input[s + i] || 0) * win[i];
        im[i] = 0;
      }
      fft(re, im);
      for (let k = 0; k < bins; k++) {
        const mag = Math.hypot(re[k], im[k]);
        gain[k] = mag > 1e-12 ? Math.max(floor, 1 - (alpha * noise[k]) / mag) : floor;
      }
      for (let k = 0; k < bins; k++) {
        const g = (gain[Math.max(0, k - 1)] + 2 * gain[k] + gain[Math.min(bins - 1, k + 1)]) / 4;
        smooth[k] = g >= smooth[k] ? g : smooth[k] * 0.5 + g * 0.5;
        re[k] *= smooth[k];
        im[k] *= smooth[k];
        if (k > 0 && k < N / 2) {
          re[N - k] *= smooth[k];
          im[N - k] *= smooth[k];
        }
      }
      fft(re, im, true);
      for (let i = 0; i < N; i++) {
        output[s + i] += re[i] * win[i];
        weights[s + i] += win[i] * win[i];
      }
    }
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) out[i] = output[i] / Math.max(weights[i], 1e-3);
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* 4. Noise gate and pause trimming                                    */
  /* ------------------------------------------------------------------ */

  /** RMS level in dBFS for consecutive blocks of `blockSec` seconds. */
  function blockRmsDb(x, fs, blockSec = 0.01) {
    const B = Math.max(1, Math.round(fs * blockSec));
    const n = Math.ceil(x.length / B);
    const out = new Float32Array(n);
    for (let b = 0; b < n; b++) {
      const start = b * B;
      const end = Math.min(x.length, start + B);
      let e = 0;
      for (let i = start; i < end; i++) e += x[i] * x[i];
      out[b] = toDb(Math.sqrt(e / Math.max(1, end - start)));
    }
    return out;
  }

  /**
   * Downward noise gate: blocks quieter than (noise floor + up to 9 dB) are turned
   * down by `reductionDb`. 20 ms pre-open, 150 ms hold, 3 ms attack, 80 ms release.
   */
  function noiseGate(x, fs, { reductionDb = -18 } = {}) {
    const B = Math.max(1, Math.round(fs * 0.01));
    const env = blockRmsDb(x, fs, 0.01);
    const floorDb = percentile(env, 0.1);
    const loudDb = percentile(env, 0.98);
    if (!(loudDb - floorDb >= 12)) return Float32Array.from(x);
    const threshold = floorDb + Math.min(9, (loudDb - floorDb) / 2);
    const open = new Uint8Array(env.length);
    for (let b = 0; b < env.length; b++) {
      if (env[b] > threshold) {
        for (let j = Math.max(0, b - 2); j <= Math.min(env.length - 1, b + 15); j++) open[j] = 1;
      }
    }
    const closed = Math.pow(10, reductionDb / 20);
    const attack = Math.exp(-1 / (0.003 * fs));
    const release = Math.exp(-1 / (0.08 * fs));
    const y = new Float32Array(x.length);
    let g = 1;
    for (let i = 0; i < x.length; i++) {
      const target = open[Math.floor(i / B)] ? 1 : closed;
      const coeff = target > g ? attack : release;
      g = target + (g - target) * coeff;
      y[i] = x[i] * g;
    }
    return y;
  }

  /**
   * Shortens pauses longer than `maxPause` seconds down to `keep` seconds —
   * an automatic "jump cut" for talking-head videos and podcasts.
   */
  function trimSilence(x, fs, { maxPause = 0.6, keep = 0.25 } = {}) {
    const B = Math.max(1, Math.round(fs * 0.01));
    const env = blockRmsDb(x, fs, 0.01);
    const floorDb = percentile(env, 0.1);
    const loudDb = percentile(env, 0.98);
    if (!(loudDb - floorDb >= 12)) return { samples: Float32Array.from(x), removedSec: 0, cuts: 0 };
    const threshold = floorDb + Math.min(10, (loudDb - floorDb) / 2);
    const cuts = [];
    let runStart = -1;
    for (let b = 0; b <= env.length; b++) {
      const quiet = b < env.length && env[b] < threshold;
      if (quiet && runStart < 0) runStart = b;
      if (!quiet && runStart >= 0) {
        const lengthSec = ((b - runStart) * B) / fs;
        if (lengthSec > maxPause && runStart > 0 && b < env.length) {
          const from = runStart * B + Math.round((keep / 2) * fs);
          const to = b * B - Math.round((keep / 2) * fs);
          if (to > from) cuts.push([from, to]);
        }
        runStart = -1;
      }
    }
    if (!cuts.length) return { samples: Float32Array.from(x), removedSec: 0, cuts: 0 };
    const removed = cuts.reduce((sum, [a, b]) => sum + (b - a), 0);
    const y = new Float32Array(x.length - removed);
    const fade = Math.max(1, Math.round(fs * 0.005));
    let write = 0;
    let read = 0;
    const segments = [];
    for (const [a, b] of cuts) {
      segments.push([read, a]);
      read = b;
    }
    segments.push([read, x.length]);
    segments.forEach(([a, b], index) => {
      for (let i = a; i < b; i++) {
        let g = 1;
        if (index > 0 && i - a < fade) g = (i - a) / fade;
        if (index < segments.length - 1 && b - i <= fade) g = Math.min(g, (b - i - 1) / fade);
        y[write++] = x[i] * g;
      }
    });
    return { samples: y, removedSec: removed / fs, cuts: cuts.length };
  }

  /* ------------------------------------------------------------------ */
  /* 5. Loudness and limiter                                             */
  /* ------------------------------------------------------------------ */

  /** K-weighting filters from ITU-R BS.1770 (coefficients valid for any sample rate). */
  function kWeightingFilters(fs) {
    let f0 = 1681.974450955533;
    const G = 3.999843853973347;
    let Q = 0.7071752369554196;
    let K = Math.tan((Math.PI * f0) / fs);
    const Vh = Math.pow(10, G / 20);
    const Vb = Math.pow(Vh, 0.4996667741545416);
    let a0 = 1 + K / Q + K * K;
    const shelf = {
      b0: (Vh + (Vb * K) / Q + K * K) / a0,
      b1: (2 * (K * K - Vh)) / a0,
      b2: (Vh - (Vb * K) / Q + K * K) / a0,
      a1: (2 * (K * K - 1)) / a0,
      a2: (1 - K / Q + K * K) / a0
    };
    f0 = 38.13547087602444;
    Q = 0.5003270373238773;
    K = Math.tan((Math.PI * f0) / fs);
    a0 = 1 + K / Q + K * K;
    const highpass = { b0: 1, b1: -2, b2: 1, a1: (2 * (K * K - 1)) / a0, a2: (1 - K / Q + K * K) / a0 };
    return [shelf, highpass];
  }

  /** Integrated loudness in LUFS (400 ms blocks, 75% overlap, -70 LUFS absolute and -10 LU relative gates). */
  function integratedLoudness(x, fs) {
    if (!x.length) return -Infinity;
    const [shelf, highpass] = kWeightingFilters(fs);
    const y = biquad(biquad(x, shelf), highpass);
    const block = Math.round(0.4 * fs);
    const hop = Math.round(0.1 * fs);
    const prefix = new Float64Array(y.length + 1);
    for (let i = 0; i < y.length; i++) prefix[i + 1] = prefix[i] + y[i] * y[i];
    const powers = [];
    if (y.length < block) powers.push(prefix[y.length] / y.length);
    for (let s = 0; s + block <= y.length; s += hop) powers.push((prefix[s + block] - prefix[s]) / block);
    const loud = (z) => -0.691 + 10 * Math.log10(z);
    const gated = powers.filter((z) => z > 0 && loud(z) > -70);
    if (!gated.length) return -Infinity;
    const relative = loud(gated.reduce((a, b) => a + b, 0) / gated.length) - 10;
    const final = gated.filter((z) => loud(z) > relative);
    if (!final.length) return -Infinity;
    return loud(final.reduce((a, b) => a + b, 0) / final.length);
  }

  /**
   * Look-ahead peak limiter. Required gain g[n] = min(1, ceiling/|x[n]|) is
   * min-held over the look-ahead window, box-smoothed (so the gain is already
   * down when the peak arrives), then released exponentially.
   */
  function limiter(x, fs, ceiling = 0.891, lookaheadMs = 5, releaseMs = 80) {
    const n = x.length;
    const la = Math.max(1, Math.round((fs * lookaheadMs) / 1000));
    const need = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.abs(x[i]);
      need[i] = a > ceiling ? ceiling / a : 1;
    }
    const held = new Float32Array(n);
    const dq = new Int32Array(n);
    let head = 0;
    let tail = 0;
    for (let i = n - 1; i >= 0; i--) {
      while (tail > head && need[dq[tail - 1]] >= need[i]) tail--;
      dq[tail++] = i;
      while (dq[head] > i + la) head++;
      held[i] = need[dq[head]];
    }
    const y = new Float32Array(n);
    const rel = 1 - Math.exp(-1 / ((fs * releaseMs) / 1000));
    let sum = 0;
    let g = 1;
    for (let i = 0; i < n; i++) {
      sum += held[i];
      if (i > la) sum -= held[i - la - 1];
      const target = sum / Math.min(i + 1, la + 1);
      g = target < g ? target : g + (target - g) * rel;
      y[i] = clamp(x[i] * g, -ceiling, ceiling);
    }
    return y;
  }

  /** Gain the clip to a loudness target (e.g. -14 LUFS), then limit peaks to -1 dBFS. */
  function normalizeLoudness(x, fs, targetLufs) {
    const before = integratedLoudness(x, fs);
    if (!Number.isFinite(before)) return { samples: Float32Array.from(x), before, after: before, gainDb: 0, limited: false };
    const gainDb = clamp(targetLufs - before, -30, 30);
    const g = Math.pow(10, gainDb / 20);
    let y = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = x[i] * g;
    let limited = false;
    if (peak(y) > 0.891) {
      y = limiter(y, fs, 0.891);
      limited = true;
    }
    return { samples: y, before, after: integratedLoudness(y, fs), gainDb, limited };
  }

  /** Before/after meter values for the studio panel. */
  function measure(x, fs) {
    const env = blockRmsDb(x, fs, 0.05);
    const floorDb = percentile(env, 0.1);
    const speechDb = percentile(env, 0.95);
    return {
      peakDb: toDb(peak(x)),
      lufs: integratedLoudness(x, fs),
      floorDb,
      snrDb: speechDb - floorDb,
      duration: x.length / fs
    };
  }

  /* ------------------------------------------------------------------ */
  /* 6. Pitch, notes, chroma, chords, key, tempo                         */
  /* ------------------------------------------------------------------ */

  /**
   * YIN fundamental-frequency estimator (de Cheveigné & Kawahara, 2002).
   * The difference function d(τ) = e0 + eτ - 2r(τ) is computed with an
   * FFT cross-correlation, so one frame costs three FFTs instead of O(N²).
   * `frame.length` must be a power of two; the integration window is half of it.
   */
  function yinPitch(frame, fs, minF = 50, maxF = 1500, threshold = 0.15) {
    const n = frame.length;
    const W = n >> 1;
    const tauMin = Math.max(2, Math.floor(fs / maxF));
    const tauMax = Math.min(W - 2, Math.ceil(fs / minF));
    if (tauMax <= tauMin + 2) return null;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += frame[i];
    mean /= n;
    const aRe = new Float64Array(n), aIm = new Float64Array(n);
    const bRe = new Float64Array(n), bIm = new Float64Array(n);
    const prefix = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      const v = frame[i] - mean;
      bRe[i] = v;
      if (i < W) aRe[i] = v;
      prefix[i + 1] = prefix[i] + v * v;
    }
    const e0 = prefix[W];
    if (e0 < 1e-9) return null;
    fft(aRe, aIm);
    fft(bRe, bIm);
    for (let k = 0; k < n; k++) {
      const r = aRe[k] * bRe[k] + aIm[k] * bIm[k];
      const i = aRe[k] * bIm[k] - aIm[k] * bRe[k];
      aRe[k] = r;
      aIm[k] = i;
    }
    fft(aRe, aIm, true);
    const cm = new Float64Array(tauMax + 2);
    cm[0] = 1;
    let running = 0;
    for (let tau = 1; tau <= tauMax + 1; tau++) {
      const d = Math.max(0, e0 + (prefix[tau + W] - prefix[tau]) - 2 * aRe[tau]);
      running += d;
      cm[tau] = running > 0 ? (d * tau) / running : 1;
    }
    let tau = -1;
    for (let t = tauMin; t <= tauMax; t++) {
      if (cm[t] < threshold) {
        while (t + 1 <= tauMax && cm[t + 1] < cm[t]) t++;
        tau = t;
        break;
      }
    }
    if (tau < 0) {
      let best = tauMin;
      for (let t = tauMin; t <= tauMax; t++) if (cm[t] < cm[best]) best = t;
      if (cm[best] > 0.35) return null;
      tau = best;
    }
    const x0 = cm[tau - 1], x1 = cm[tau], x2 = cm[tau + 1];
    const den = x0 - 2 * x1 + x2;
    const shift = Math.abs(den) > 1e-12 ? clamp((0.5 * (x0 - x2)) / den, -1, 1) : 0;
    return { frequency: fs / (tau + shift), clarity: clamp(1 - x1, 0, 1) };
  }

  const freqToMidi = (f, a4 = 440) => 69 + 12 * Math.log2(f / a4);
  const midiToFreq = (m, a4 = 440) => a4 * Math.pow(2, (m - 69) / 12);
  const noteName = (midi) => NOTE_NAMES[mod12(Math.round(midi))] + (Math.floor(Math.round(midi) / 12) - 1);

  /** Nearest equal-tempered note and how many cents sharp (+) or flat (-) the pitch is. */
  function describePitch(freq, a4 = 440) {
    const exact = freqToMidi(freq, a4);
    const midi = Math.round(exact);
    return {
      frequency: freq,
      midi,
      cents: Math.round((exact - midi) * 100),
      name: noteName(midi),
      pitchClass: NOTE_NAMES[mod12(midi)],
      octave: Math.floor(midi / 12) - 1
    };
  }

  /**
   * 12-bin chroma (pitch-class profile). Each spectral peak between minF and maxF
   * is refined by parabolic interpolation, mapped to its nearest pitch class and
   * added with a weight that favours lower partials (fundamentals).
   */
  function chromaFromMagnitudes(mags, fs, fftSize, a4 = 440, minF = 60, maxF = 2000) {
    const chroma = new Float64Array(12);
    const kMin = Math.max(2, Math.ceil((minF * fftSize) / fs));
    const kMax = Math.min(mags.length - 2, Math.floor((maxF * fftSize) / fs));
    for (let k = kMin; k <= kMax; k++) {
      const b = mags[k];
      if (b <= mags[k - 1] || b < mags[k + 1]) continue;
      const a = mags[k - 1];
      const c = mags[k + 1];
      const den = a - 2 * b + c;
      const offset = Math.abs(den) > 1e-12 ? (0.5 * (a - c)) / den : 0;
      const f = ((k + offset) * fs) / fftSize;
      chroma[mod12(Math.round(freqToMidi(f, a4)))] += b / (1 + f / 800);
    }
    return chroma;
  }

  const CHORD_QUALITIES = [
    { suffix: "", label: "major", intervals: [0, 4, 7], bias: 1 },
    { suffix: "m", label: "minor", intervals: [0, 3, 7], bias: 1 },
    { suffix: "7", label: "dominant 7th", intervals: [0, 4, 7, 10], bias: 0.97 },
    { suffix: "maj7", label: "major 7th", intervals: [0, 4, 7, 11], bias: 0.97 },
    { suffix: "m7", label: "minor 7th", intervals: [0, 3, 7, 10], bias: 0.97 },
    { suffix: "dim", label: "diminished", intervals: [0, 3, 6], bias: 0.94 },
    { suffix: "aug", label: "augmented", intervals: [0, 4, 8], bias: 0.92 },
    { suffix: "sus2", label: "suspended 2nd", intervals: [0, 2, 7], bias: 0.93 },
    { suffix: "sus4", label: "suspended 4th", intervals: [0, 5, 7], bias: 0.93 }
  ];

  /**
   * Template matching: cosine similarity between the chroma vector and a binary
   * template for each of the 12 roots × 9 chord qualities (108 chords).
   */
  function detectChord(chroma) {
    let max = 0;
    let norm = 0;
    for (let i = 0; i < 12; i++) {
      max = Math.max(max, chroma[i]);
      norm += chroma[i] * chroma[i];
    }
    if (max <= 0) return null;
    norm = Math.sqrt(norm);
    const active = Array.from(chroma).filter((v) => v >= max * 0.3).length;
    let best = null;
    for (let root = 0; root < 12; root++) {
      for (const quality of CHORD_QUALITIES) {
        let dot = 0;
        for (const interval of quality.intervals) dot += chroma[(root + interval) % 12];
        const score = (dot / (Math.sqrt(quality.intervals.length) * norm)) * quality.bias;
        if (!best || score > best.score) best = { root, quality, score };
      }
    }
    return {
      name: NOTE_NAMES[best.root] + best.quality.suffix,
      root: NOTE_NAMES[best.root],
      quality: best.quality.label,
      notes: best.quality.intervals.map((i) => NOTE_NAMES[(best.root + i) % 12]),
      pitchClasses: best.quality.intervals.map((i) => (best.root + i) % 12),
      score: best.score,
      active
    };
  }

  // Krumhansl–Kessler key profiles.
  const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  function pearson(a, b) {
    const n = a.length;
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < n; i++) {
      num += (a[i] - ma) * (b[i] - mb);
      da += (a[i] - ma) ** 2;
      db += (b[i] - mb) ** 2;
    }
    return da && db ? num / Math.sqrt(da * db) : 0;
  }

  /** Musical key by correlating the clip's total chroma with all 24 rotated key profiles. */
  function detectKey(chroma) {
    if (!chroma || chroma.reduce((a, b) => a + b, 0) <= 0) return null;
    const results = [];
    for (const [mode, profile] of [["major", MAJOR_PROFILE], ["minor", MINOR_PROFILE]]) {
      for (let tonic = 0; tonic < 12; tonic++) {
        const rotated = Array.from({ length: 12 }, (_, i) => profile[mod12(i - tonic)]);
        results.push({ tonic: NOTE_NAMES[tonic], mode, name: `${NOTE_NAMES[tonic]} ${mode}`, confidence: pearson(chroma, rotated) });
      }
    }
    results.sort((a, b) => b.confidence - a.confidence);
    return { ...results[0], runnerUp: results[1].name };
  }

  /**
   * Tempo from the autocorrelation of a spectral-flux onset envelope,
   * searched between 60 and 200 BPM with a soft preference around 120 BPM.
   */
  function estimateTempo(x, fs) {
    if (x.length / fs < 6) return null;
    const N = nextPow2(Math.round(fs * 0.064));
    const H = N / 4;
    const frameRate = fs / H;
    const frames = Math.floor((x.length - N) / H) + 1;
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    const kMax = Math.min(N / 2, Math.floor((5000 * N) / fs));
    let prev = null;
    const flux = new Float64Array(frames);
    for (let f = 0; f < frames; f++) {
      const mags = frameMagnitudes(x, f * H, N, re, im);
      const logs = new Float64Array(kMax + 1);
      let sum = 0;
      for (let k = 1; k <= kMax; k++) {
        logs[k] = Math.log1p(100 * mags[k]);
        if (prev) sum += Math.max(0, logs[k] - prev[k]);
      }
      flux[f] = sum;
      prev = logs;
    }
    const env = new Float64Array(frames);
    for (let i = 0; i < frames; i++) {
      let s = 0, c = 0;
      for (let j = Math.max(0, i - 8); j <= Math.min(frames - 1, i + 8); j++) { s += flux[j]; c++; }
      env[i] = Math.max(0, flux[i] - s / c);
    }
    const minLag = Math.floor((frameRate * 60) / 200);
    const maxLag = Math.ceil((frameRate * 60) / 60);
    if (maxLag + 2 >= frames) return null;
    const acf = new Float64Array(maxLag + 2);
    for (let lag = 0; lag <= maxLag + 1; lag++) {
      let s = 0;
      for (let i = 0; i + lag < frames; i++) s += env[i] * env[i + lag];
      acf[lag] = s / (frames - lag);
    }
    if (acf[0] <= 0) return null;
    let best = -1;
    let bestScore = -Infinity;
    for (let lag = minLag; lag <= maxLag; lag++) {
      if (acf[lag] < acf[lag - 1] || acf[lag] < acf[lag + 1]) continue;
      const bpm = (60 * frameRate) / lag;
      const score = acf[lag] * Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
      if (score > bestScore) { bestScore = score; best = lag; }
    }
    if (best < 0) return null;
    const a = acf[best - 1], b = acf[best], c = acf[best + 1];
    const den = a - 2 * b + c;
    const lag = best + (Math.abs(den) > 1e-12 ? clamp((0.5 * (a - c)) / den, -1, 1) : 0);
    const confidence = b / acf[0];
    if (confidence < 0.08) return null;
    return { bpm: (60 * frameRate) / lag, confidence };
  }

  /* ------------------------------------------------------------------ */
  /* 7. Whole-clip music analysis and exports                            */
  /* ------------------------------------------------------------------ */

  /**
   * Full musical analysis of a (cleaned) mono clip:
   * pitch track, note events, chord timeline, key, tempo and vocal range.
   */
  function analyzeMusic(x, fs, a4 = 440) {
    const duration = x.length / fs;
    const frame = nextPow2(Math.round(fs * 0.064));
    const hop = Math.round(fs * 0.016);
    const rmsList = [];
    for (let s = 0; s + frame <= x.length; s += hop) {
      let e = 0;
      for (let i = 0; i < frame; i++) e += x[s + i] * x[s + i];
      rmsList.push(Math.sqrt(e / frame));
    }
    const level = percentile(rmsList, 0.9) || 0;
    const gate = Math.max(0.0015, level * 0.08);

    const track = rmsList.map((rms, idx) => {
      const s = idx * hop;
      let f = null;
      let clarity = 0;
      if (rms > gate) {
        const p = yinPitch(x.subarray(s, s + frame), fs, 50, 1500, 0.15);
        if (p && p.clarity >= 0.6) { f = p.frequency; clarity = p.clarity; }
      }
      return { t: (s + frame / 2) / fs, f, clarity, rms };
    });
    const smoothed = track.map((p, i) => {
      if (p.f == null) return null;
      const vals = [];
      for (let j = i - 2; j <= i + 2; j++) if (track[j] && track[j].f != null) vals.push(track[j].f);
      return median(vals);
    });
    track.forEach((p, i) => { p.f = smoothed[i]; });

    const cN = nextPow2(Math.round(fs * 0.256));
    const cHop = cN / 2;
    const re = new Float64Array(cN);
    const im = new Float64Array(cN);
    const chromaFrames = [];
    const total = new Float64Array(12);
    for (let s = 0; s + cN <= x.length; s += cHop) {
      let e = 0;
      for (let i = 0; i < cN; i++) e += x[s + i] * x[s + i];
      let chroma = null;
      if (Math.sqrt(e / cN) > gate) {
        chroma = chromaFromMagnitudes(frameMagnitudes(x, s, cN, re, im), fs, cN, a4);
        const max = Math.max(...chroma);
        if (max > 0) for (let i = 0; i < 12; i++) { chroma[i] /= max; total[i] += chroma[i]; }
      }
      chromaFrames.push({ t: s / fs, chroma });
    }
    const group = Math.max(1, Math.round(0.5 / (cHop / fs)));
    const rawSegments = [];
    for (let i = 0; i < chromaFrames.length; i += group) {
      const acc = new Float64Array(12);
      let have = 0;
      const groupEnd = Math.min(chromaFrames.length, i + group);
      for (let j = i; j < groupEnd; j++) {
        if (!chromaFrames[j].chroma) continue;
        for (let k = 0; k < 12; k++) acc[k] += chromaFrames[j].chroma[k];
        have++;
      }
      let name = "N";
      let chord = null;
      if (have >= Math.ceil((groupEnd - i) / 2)) {
        chord = detectChord(acc);
        if (chord && chord.active >= 3 && chord.score >= 0.75) name = chord.name;
        else chord = null;
      }
      rawSegments.push({ start: chromaFrames[i].t, name, chord });
    }
    const chords = [];
    for (const seg of rawSegments) {
      const last = chords[chords.length - 1];
      if (last && last.name === seg.name) continue;
      if (last) last.end = seg.start;
      chords.push({ start: chords.length ? seg.start : 0, end: duration, name: seg.name, quality: seg.chord ? seg.chord.quality : "no chord", notes: seg.chord ? seg.chord.notes : [] });
    }
    chords.forEach((c) => { c.duration = c.end - c.start; });

    // Frames inside a detected chord are polyphonic: YIN would report the chord's
    // "virtual" low pitch there, so they are excluded from notes, range and contour.
    let ci = 0;
    for (const p of track) {
      while (ci < chords.length - 1 && p.t >= chords[ci].end) ci++;
      p.poly = Boolean(chords[ci] && chords[ci].name !== "N" && p.t >= chords[ci].start && p.t < chords[ci].end);
    }

    const halfHop = hop / fs / 2;
    const notes = [];
    let cur = null;
    let gapFrames = 0;
    const closeNote = () => {
      if (!cur) return;
      const dur = cur.end - cur.start;
      if (dur >= 0.08) {
        const m = median(cur.midis);
        const midi = clamp(Math.round(m), 0, 127);
        notes.push({
          start: cur.start,
          end: cur.end,
          duration: dur,
          midi,
          name: noteName(midi),
          frequency: midiToFreq(m, a4),
          cents: Math.round((m - midi) * 100),
          velocity: clamp(Math.round(40 + 70 * Math.min(1, cur.rmsSum / cur.count / (level || 1))), 30, 120)
        });
      }
      cur = null;
    };
    for (const p of track) {
      if (p.f == null || p.poly) {
        gapFrames++;
        if (gapFrames > 2) closeNote();
        continue;
      }
      gapFrames = 0;
      const m = freqToMidi(p.f, a4);
      if (cur && Math.abs(m - cur.ref) < 0.6) {
        cur.midis.push(m);
        cur.end = p.t + halfHop;
        cur.rmsSum += p.rms;
        cur.count++;
        cur.ref = cur.ref * 0.8 + m * 0.2;
      } else {
        closeNote();
        cur = { start: Math.max(0, p.t - halfHop), end: p.t + halfHop, midis: [m], ref: m, rmsSum: p.rms, count: 1 };
      }
    }
    closeNote();


    const voiced = track.filter((p) => p.f != null && !p.poly).map((p) => p.f);
    const range = voiced.length >= 5 ? {
      low: describePitch(percentile(voiced, 0.05), a4),
      high: describePitch(percentile(voiced, 0.95), a4),
      median: describePitch(median(voiced), a4)
    } : null;

    const classTime = new Float64Array(12);
    for (const n of notes) classTime[mod12(n.midi)] += n.duration;
    const mainIndex = classTime.indexOf(Math.max(...classTime));
    const mainNote = notes.length ? NOTE_NAMES[mainIndex] : null;

    return {
      duration,
      sampleRate: fs,
      a4,
      track,
      notes,
      chords,
      key: detectKey(total),
      tempo: estimateTempo(x, fs),
      range,
      mainNote,
      voicedRatio: track.length ? voiced.length / track.length : 0,
      chroma: Array.from(total)
    };
  }

  function formatTime(sec, decimals = 1) {
    const m = Math.floor(sec / 60);
    const s = sec - m * 60;
    const text = s.toFixed(decimals);
    return `${m}:${text.padStart(decimals ? 3 + decimals : 2, "0")}`;
  }

  /** Standard MIDI file (format 0) with one note-on/off pair per detected note. */
  function notesToMidi(notes, bpm = 120) {
    const tpq = 480;
    const ticksPerSecond = (tpq * bpm) / 60;
    const events = [];
    for (const n of notes) {
      const on = Math.round(n.start * ticksPerSecond);
      const off = Math.max(on + 1, Math.round(n.end * ticksPerSecond));
      const midi = clamp(n.midi, 0, 127);
      events.push({ tick: on, data: [0x90, midi, clamp(n.velocity || 90, 1, 127)], order: 1 });
      events.push({ tick: off, data: [0x80, midi, 0x40], order: 0 });
    }
    events.sort((a, b) => a.tick - b.tick || a.order - b.order);
    const vlq = (value) => {
      const out = [value & 0x7f];
      value >>= 7;
      while (value > 0) { out.unshift((value & 0x7f) | 0x80); value >>= 7; }
      return out;
    };
    const mpq = Math.round(60000000 / bpm);
    const name = Array.from("Straw Hat Voice Lab", (c) => c.charCodeAt(0));
    const track = [0, 0xff, 0x03, name.length, ...name, 0, 0xff, 0x51, 0x03, (mpq >> 16) & 255, (mpq >> 8) & 255, mpq & 255];
    let last = 0;
    for (const e of events) {
      track.push(...vlq(e.tick - last), ...e.data);
      last = e.tick;
    }
    track.push(0, 0xff, 0x2f, 0x00);
    const len = track.length;
    return new Uint8Array([
      0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, (tpq >> 8) & 255, tpq & 255,
      0x4d, 0x54, 0x72, 0x6b, (len >>> 24) & 255, (len >> 16) & 255, (len >> 8) & 255, len & 255,
      ...track
    ]);
  }

  function notesToCsv(notes) {
    const rows = [["start_s", "end_s", "duration_s", "note", "midi", "frequency_hz", "cents_off"]];
    for (const n of notes) {
      rows.push([n.start.toFixed(3), n.end.toFixed(3), n.duration.toFixed(3), n.name, n.midi, n.frequency.toFixed(2), n.cents]);
    }
    return rows.map((r) => r.join(",")).join("\n");
  }

  /** Plain-text chord sheet with timestamps, ready to paste in a video description. */
  function chordSheet(analysis, title = "") {
    const lines = [];
    if (title) lines.push(title);
    const meta = [];
    if (analysis.key) meta.push(`Key: ${analysis.key.name}`);
    if (analysis.tempo) meta.push(`Tempo: ~${Math.round(analysis.tempo.bpm)} BPM`);
    if (meta.length) lines.push(meta.join(" · "));
    lines.push("");
    for (const c of analysis.chords) if (c.name !== "N") lines.push(`${formatTime(c.start, 0)}  ${c.name}`);
    if (lines[lines.length - 1] === "") lines.push("(No clear chords detected.)");
    return lines.join("\n");
  }

  /* ------------------------------------------------------------------ */
  /* 8. Voice fingerprint (27 values) for the Straw Hat matcher          */
  /* ------------------------------------------------------------------ */

  /**
   * 24 normalised log-spaced band energies (70–7,800 Hz), spectral centroid,
   * median YIN pitch and zero-crossing rate. Expects 16 kHz mono audio.
   */
  function extractVoiceFeatures(samples, fs = 16000) {
    const N = 1024;
    const bandCount = 24;
    const bandTotals = new Float64Array(bandCount);
    const pitches = [];
    let centroidTotal = 0;
    let crossingTotal = 0;
    let frames = 0;
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    for (let start = 0; start + N <= samples.length; start += 512) {
      let energy = 0;
      let crossings = 0;
      for (let i = 0; i < N; i++) {
        const sample = samples[start + i];
        energy += sample * sample;
        if (i && (sample < 0) !== (samples[start + i - 1] < 0)) crossings++;
      }
      if (energy < 0.000015) continue;
      const mags = frameMagnitudes(samples, start, N, re, im);
      let weighted = 0;
      let magnitudeTotal = 0;
      for (let bin = 1; bin <= N / 2; bin++) {
        const frequency = (bin * fs) / N;
        const band = clamp(Math.floor((Math.log(frequency / 70) / Math.log(7800 / 70)) * bandCount), 0, bandCount - 1);
        bandTotals[band] += mags[bin];
        magnitudeTotal += mags[bin];
        weighted += frequency * mags[bin];
      }
      const p = yinPitch(samples.subarray(start, start + N), fs, 60, 1000, 0.15);
      if (p && p.clarity > 0.6) pitches.push(p.frequency);
      centroidTotal += weighted / Math.max(magnitudeTotal, 1e-8);
      crossingTotal += crossings / N;
      frames++;
    }
    if (!frames) throw new Error("There is not enough clear speech in this clip to analyze.");
    const bandSum = bandTotals.reduce((sum, v) => sum + v, 0) || 1;
    const pitch = pitches.length ? median(pitches) : 0;
    return [
      ...Array.from(bandTotals, (v) => v / bandSum),
      Math.min(1, centroidTotal / frames / 6000),
      Math.min(1, pitch / 750),
      crossingTotal / frames
    ];
  }

  /** Weighted L1 distance between two fingerprints (0 = identical, 1 = very different). */
  function compareFeatures(a, b) {
    let bandDistance = 0;
    for (let i = 0; i < 24; i++) bandDistance += Math.abs(a[i] - b[i]);
    const voiceDistance = Math.abs(a[25] - b[25]) * 0.65 + Math.abs(a[24] - b[24]) * 0.25 + Math.abs(a[26] - b[26]) * 0.1;
    return Math.min(1, bandDistance * 0.4 + voiceDistance * 0.7);
  }

  const DSP = {
    NOTE_NAMES, CHORD_QUALITIES,
    fft, hann, nextPow2, median, percentile, toDb, peak, frameMagnitudes,
    rbj, biquad, highPass, detectHum, removeHum,
    spectralDenoise, blockRmsDb, noiseGate, trimSilence,
    kWeightingFilters, integratedLoudness, limiter, normalizeLoudness, measure,
    yinPitch, freqToMidi, midiToFreq, noteName, describePitch,
    chromaFromMagnitudes, detectChord, detectKey, estimateTempo,
    analyzeMusic, formatTime, notesToMidi, notesToCsv, chordSheet,
    extractVoiceFeatures, compareFeatures
  };

  root.DSP = DSP;
  if (typeof module === "object" && module.exports) module.exports = DSP;
})(typeof window !== "undefined" ? window : globalThis);
