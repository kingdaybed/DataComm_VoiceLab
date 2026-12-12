/*
 * Straw Hat Voice Lab — user interface
 * Uses window.DSP (dsp.js) for all signal processing.
 */
"use strict";

const CHARACTERS = ["Luffy", "Zoro", "Sanji", "Nami", "Chopper", "Usopp", "Brook", "Franky", "Robin", "Jinbe"];
const STORAGE_KEY = "strawhat-voice-profiles-v1";
const SETTINGS_KEY = "strawhat-voice-lab-settings-v1";
const ANALYSIS_RATE = 16000;
const MAX_PROCESS_RATE = 48000;
const MAX_FILE_BYTES = 35 * 1024 * 1024;
const MAX_DURATION_SEC = 15 * 60;
const LIVE_HISTORY = 240;

const $ = Object.fromEntries(Array.from(document.querySelectorAll("[id]"), (node) => [node.id, node]));

const PRESETS = {
  voiceover: { denoise: 60, highpass: true, hum: "auto", gate: true, trim: false, loudness: "-14" },
  podcast: { denoise: 55, highpass: true, hum: "auto", gate: true, trim: true, loudness: "-16" },
  music: { denoise: 20, highpass: false, hum: "auto", gate: false, trim: false, loudness: "off" },
  noisy: { denoise: 85, highpass: true, hum: "auto", gate: true, trim: false, loudness: "-14" },
  gentle: { denoise: 30, highpass: true, hum: "off", gate: false, trim: false, loudness: "off" }
};
const DEFAULT_SETTINGS = { preset: "voiceover", ...PRESETS.voiceover, a4: 440, micNoiseSuppression: false };

/* ---------------------------------------------------------------- */
/* State                                                             */
/* ---------------------------------------------------------------- */

let audioContext = null;
let sourceFileUrl = "";
let processRate = 44100;
let originalSamples = null;
let originalStats = null;
let cleanedSamples = null;
let cleaned16 = null;
let cleanedUrl = "";
let currentName = "";
let sourceInfo = null;
let abMode = "cleaned";
let viewMode = "wave";
let processing = false;
let reprocessQueued = false;
let lastProcessNotes = [];
let lastMusic = null;
let recording = null;
let microphoneStream = null;
let recordTimer = 0;

const live = {
  running: false, stream: null, source: null, filter: null, analyser: null, raf: 0,
  timeBuf: null, freqBuf: null, mags: null, chroma: new Float64Array(12),
  history: [], recent: [], lastPitch: null, holdFrames: 0
};

/* ---------------------------------------------------------------- */
/* Small helpers                                                     */
/* ---------------------------------------------------------------- */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setStatus(message, kind = "") {
  $.status.textContent = message;
  $.status.dataset.kind = kind;
  $.clipDot.classList.toggle("is-working", kind === "working");
}

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function step(message) {
  setStatus(message, "working");
  await wait();
}

function safeFilePart(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "voice";
}
const baseName = () => safeFilePart(currentName.replace(/\.[^.]+$/, "") || "clip");

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const fmt = (value, unit, digits = 1) => (Number.isFinite(value) ? `${value.toFixed(digits)} ${unit}` : "—");
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function ensureAudioContext() {
  if (!audioContext) audioContext = new (window.AudioContext || window.webkitAudioContext)();
  if (audioContext.state === "suspended") return audioContext.resume().then(() => audioContext);
  return Promise.resolve(audioContext);
}

async function decodeFile(file) {
  const context = await ensureAudioContext();
  return context.decodeAudioData(await file.arrayBuffer());
}

/** High-quality resample + mono downmix using the browser's OfflineAudioContext. */
async function renderMono(buffer, rate) {
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const length = Math.max(1, Math.ceil(buffer.duration * rate));
  const context = new Offline(1, length, rate);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.start(0);
  const rendered = await context.startRendering();
  return new Float32Array(rendered.getChannelData(0));
}

async function resample(samples, fromRate, toRate) {
  if (fromRate === toRate) return samples;
  const buffer = new AudioBuffer({ length: Math.max(1, samples.length), numberOfChannels: 1, sampleRate: fromRate });
  buffer.copyToChannel(samples, 0);
  return renderMono(buffer, toRate);
}

function makeWav(samples, rate) {
  const bytes = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(bytes);
  const write = (offset, text) => [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  write(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, v < 0 ? v * 32768 : v * 32767, true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

/** Sizes a canvas to its CSS box × devicePixelRatio. Returns null when hidden. */
function prepareCanvas(canvas) {
  const bounds = canvas.getBoundingClientRect();
  if (bounds.width < 2 || bounds.height < 2) return null;
  const ratio = window.devicePixelRatio || 1;
  const w = Math.floor(bounds.width * ratio);
  const h = Math.floor(bounds.height * ratio);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, bounds.width, bounds.height);
  return { ctx, width: bounds.width, height: bounds.height };
}

/* ---------------------------------------------------------------- */
/* Crew library (localStorage) and saved crew audio (IndexedDB)      */
/* ---------------------------------------------------------------- */

const emptyProfiles = () => Object.fromEntries(CHARACTERS.map((name) => [name, []]));

function readCrewLibrary() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    if (saved.crews && typeof saved.crews === "object") {
      const crews = {};
      for (const [name, savedProfiles] of Object.entries(saved.crews)) {
        crews[name] = Object.fromEntries(CHARACTERS.map((character) => [
          character,
          savedProfiles && Array.isArray(savedProfiles[character]) ? savedProfiles[character] : []
        ]));
      }
      if (Object.keys(crews).length) {
        return { crews, activeCrew: crews[saved.activeCrew] ? saved.activeCrew : Object.keys(crews)[0] };
      }
    }
    const legacy = Object.fromEntries(CHARACTERS.map((name) => [name, Array.isArray(saved[name]) ? saved[name] : []]));
    return { crews: { "Straw Hats": legacy }, activeCrew: "Straw Hats" };
  } catch {
    return { crews: { "Straw Hats": emptyProfiles() }, activeCrew: "Straw Hats" };
  }
}

let crewLibrary = readCrewLibrary();
let activeCrewName = crewLibrary.activeCrew;
let profiles = crewLibrary.crews[activeCrewName];
let crewAudioDb = null;

function saveProfiles() {
  crewLibrary.crews[activeCrewName] = profiles;
  crewLibrary.activeCrew = activeCrewName;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(crewLibrary));
  } catch {
    setStatus("Browser storage is full or blocked; samples could not be saved.", "error");
  }
}

function openCrewAudioDb() {
  if (crewAudioDb) return Promise.resolve(crewAudioDb);
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("strawhat-crew-audio-v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("audio");
    request.onsuccess = () => { crewAudioDb = request.result; resolve(crewAudioDb); };
    request.onerror = () => reject(request.error);
  });
}

async function getCrewAudio(name) {
  const db = await openCrewAudioDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction("audio", "readonly").objectStore("audio").get(name);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

async function setCrewAudio(name, blob, fileName) {
  const db = await openCrewAudioDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("audio", "readwrite");
    transaction.objectStore("audio").put({ blob, fileName, savedAt: new Date().toISOString() }, name);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

async function deleteCrewAudio(name) {
  const db = await openCrewAudioDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("audio", "readwrite");
    transaction.objectStore("audio").delete(name);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

async function refreshCrewAudioStatus() {
  try {
    const saved = await getCrewAudio(activeCrewName);
    $.crewAudioStatus.textContent = saved
      ? `Saved: ${saved.fileName} · ${new Date(saved.savedAt).toLocaleDateString()}`
      : "No saved audio";
  } catch {
    $.crewAudioStatus.textContent = "Audio storage unavailable";
  }
}

/* Minimal ZIP writer (stored, no compression) for the crew download. */
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let value = n;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function createZip(entries) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const data = entry.data instanceof Uint8Array ? entry.data : encoder.encode(entry.data);
    const crc = crc32(data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    chunks.push(local, data);
    const directory = new Uint8Array(46 + name.length);
    const dv = new DataView(directory.buffer);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 20, true);
    dv.setUint16(12, dosTime, true);
    dv.setUint16(14, dosDate, true);
    dv.setUint32(16, crc, true);
    dv.setUint32(20, data.length, true);
    dv.setUint32(24, data.length, true);
    dv.setUint16(28, name.length, true);
    dv.setUint32(42, offset, true);
    directory.set(name, 46);
    central.push(directory);
    offset += local.length + data.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, end], { type: "application/zip" });
}

/* ---------------------------------------------------------------- */
/* Settings                                                          */
/* ---------------------------------------------------------------- */

function readSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
    return saved ? { ...DEFAULT_SETTINGS, ...saved } : { ...DEFAULT_SETTINGS };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function applySettings(s) {
  $.presetSelect.value = s.preset;
  $.denoiseSlider.value = s.denoise;
  $.denoiseValue.textContent = `${s.denoise}%`;
  $.highpassToggle.checked = s.highpass;
  $.humSelect.value = s.hum;
  $.gateToggle.checked = s.gate;
  $.trimToggle.checked = s.trim;
  $.loudnessSelect.value = s.loudness;
  $.a4Input.value = s.a4;
  $.micNoiseSuppression.checked = s.micNoiseSuppression;
}

function currentSettings() {
  return {
    preset: $.presetSelect.value,
    denoise: Number($.denoiseSlider.value),
    highpass: $.highpassToggle.checked,
    hum: $.humSelect.value,
    gate: $.gateToggle.checked,
    trim: $.trimToggle.checked,
    loudness: $.loudnessSelect.value,
    a4: currentA4(),
    micNoiseSuppression: $.micNoiseSuppression.checked
  };
}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(currentSettings())); } catch { /* ignore */ }
}

function currentA4() {
  const v = Number($.a4Input.value);
  return Number.isFinite(v) && v >= 400 && v <= 480 ? v : 440;
}

/* ---------------------------------------------------------------- */
/* Tabs                                                              */
/* ---------------------------------------------------------------- */

const tabs = [$.tabStudio, $.tabMusic, $.tabVoice];

function selectTab(tab, focus = false) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    $[t.dataset.panel].hidden = !on;
  }
  if (focus) tab.focus();
  requestAnimationFrame(redrawVisible);
}

tabs.forEach((tab, index) => {
  tab.addEventListener("click", () => selectTab(tab));
  tab.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const next = tabs[(index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
    selectTab(next, true);
  });
});

function redrawVisible() {
  if (!$.panelStudio.hidden) drawCurrentView();
  if (!$.panelMusic.hidden) {
    drawPitchContour();
    drawLiveHistory();
  }
}

/* ---------------------------------------------------------------- */
/* 01 Clean studio                                                   */
/* ---------------------------------------------------------------- */

async function loadAudio(file) {
  if (!file) return;
  if (file.size > MAX_FILE_BYTES) {
    setStatus("Choose an audio file smaller than 35 MB.", "error");
    return;
  }
  if (processing) {
    setStatus("Still working on the previous clip — try again in a moment.", "error");
    return;
  }
  setStatus("Decoding audio…", "working");
  try {
    const buffer = await decodeFile(file);
    if (buffer.duration > MAX_DURATION_SEC) throw new Error("Please use a clip shorter than 15 minutes.");
    if (buffer.duration < 0.3) throw new Error("This clip is too short to analyze.");
    currentName = file.name;
    if (sourceFileUrl) URL.revokeObjectURL(sourceFileUrl);
    sourceFileUrl = URL.createObjectURL(file);
    processRate = Math.min(MAX_PROCESS_RATE, Math.max(ANALYSIS_RATE, Math.round(buffer.sampleRate)));
    await step("Converting to mono…");
    originalSamples = await renderMono(buffer, processRate);
    originalStats = DSP.measure(originalSamples, processRate);
    sourceInfo = { duration: buffer.duration, channels: buffer.numberOfChannels, rate: buffer.sampleRate };
    $.fileName.textContent = file.name;
    $.fileMeta.textContent = `${DSP.formatTime(buffer.duration)} · ${buffer.numberOfChannels} channel${buffer.numberOfChannels === 1 ? "" : "s"} · ${(buffer.sampleRate / 1000).toFixed(1)} kHz`;
    $.clipLabel.textContent = file.name;
    $.emptyState.hidden = true;
    $.audioTools.hidden = false;
    $.processButton.disabled = false;
    $.result.hidden = true;
    await processCurrentAudio();
  } catch (error) {
    setStatus(error.message || "This audio file could not be opened.", "error");
  }
}

async function processCurrentAudio() {
  if (!originalSamples) return;
  if (processing) {
    reprocessQueued = true;
    return;
  }
  processing = true;
  $.processButton.disabled = true;
  const started = performance.now();
  try {
    const s = currentSettings();
    const fs = processRate;
    const notes = [];
    let x = originalSamples;

    if (s.hum !== "off") {
      await step("Checking for electrical hum…");
      const base = s.hum === "auto" ? DSP.detectHum(x, fs) : Number(s.hum);
      if (base) {
        x = DSP.removeHum(x, fs, base);
        notes.push(`${base} Hz hum removed`);
      } else {
        notes.push("no hum found");
      }
    }
    if (s.highpass) {
      await step("Removing low rumble…");
      x = DSP.highPass(x, fs, 80);
      notes.push("rumble filtered");
    }
    if (s.denoise > 0) {
      await step("Reducing background noise…");
      x = DSP.spectralDenoise(x, fs, s.denoise / 100);
      notes.push(`noise reduction ${s.denoise}%`);
    }
    if (s.gate) {
      await step("Gating noise between phrases…");
      x = DSP.noiseGate(x, fs);
      notes.push("gate on");
    }
    if (s.trim) {
      await step("Trimming long pauses…");
      const result = DSP.trimSilence(x, fs);
      x = result.samples;
      notes.push(result.cuts ? `${result.cuts} pause${result.cuts === 1 ? "" : "s"} trimmed (−${result.removedSec.toFixed(1)} s)` : "no long pauses");
    }
    if (s.loudness !== "off") {
      await step("Matching loudness target…");
      const result = DSP.normalizeLoudness(x, fs, Number(s.loudness));
      x = result.samples;
      if (Number.isFinite(result.before)) {
        notes.push(`${result.before.toFixed(1)} → ${result.after.toFixed(1)} LUFS${result.limited ? " (peaks limited)" : ""}`);
      }
    } else if (DSP.peak(x) > 0.999) {
      x = DSP.limiter(x, fs, 0.98);
      notes.push("clipping prevented");
    }

    cleanedSamples = x;
    lastProcessNotes = notes;
    await step("Preparing playback…");
    cleaned16 = await resample(cleanedSamples, fs, ANALYSIS_RATE);
    if (cleanedUrl) URL.revokeObjectURL(cleanedUrl);
    cleanedUrl = URL.createObjectURL(makeWav(cleanedSamples, fs));
    $.downloadButton.href = cleanedUrl;
    $.downloadButton.download = `${baseName()}-cleaned.wav`;
    setAbMode(abMode);
    renderMeters();
    $.processSummary.textContent = notes.join(" · ");

    await step("Detecting notes, chords, key and tempo…");
    analyzeClipMusic();
    updateVoiceButtons();
    $.clipDot.classList.add("is-ready");
    const secs = ((performance.now() - started) / 1000).toFixed(1);
    setStatus(`Clip cleaned and analyzed in ${secs} s. Compare with the Original button, or open Pitch & chords / Voice ID.`, "success");
  } catch (error) {
    console.error(error);
    setStatus(error.message || "Processing failed.", "error");
  } finally {
    processing = false;
    $.processButton.disabled = !originalSamples;
    if (reprocessQueued) {
      reprocessQueued = false;
      processCurrentAudio();
    }
  }
}

function setAbMode(mode) {
  abMode = mode;
  $.abOriginal.setAttribute("aria-pressed", String(mode === "original"));
  $.abCleaned.setAttribute("aria-pressed", String(mode === "cleaned"));
  const url = mode === "original" ? sourceFileUrl : cleanedUrl;
  const player = $.audioPlayer;
  if (url && player.src !== url) {
    const time = player.currentTime || 0;
    const wasPlaying = !player.paused;
    player.src = url;
    player.addEventListener("loadedmetadata", () => {
      player.currentTime = Math.min(time, player.duration || time);
      if (wasPlaying) player.play().catch(() => {});
    }, { once: true });
  }
  drawCurrentView();
}

function setViewMode(mode) {
  viewMode = mode;
  $.viewWave.setAttribute("aria-pressed", String(mode === "wave"));
  $.viewSpec.setAttribute("aria-pressed", String(mode === "spec"));
  drawCurrentView();
}

function drawCurrentView() {
  $.waveform.hidden = viewMode !== "wave";
  $.spectrogram.hidden = viewMode !== "spec";
  const samples = abMode === "original" ? originalSamples : cleanedSamples;
  if (!samples) return;
  if (viewMode === "wave") drawWave(samples);
  else drawSpectrogram(samples, processRate);
}

function drawWave(samples) {
  const c = prepareCanvas($.waveform);
  if (!c) return;
  const { ctx, width, height } = c;
  ctx.strokeStyle = cssVar("--line");
  ctx.beginPath();
  ctx.moveTo(0, height / 2);
  ctx.lineTo(width, height / 2);
  ctx.stroke();
  ctx.strokeStyle = abMode === "original" ? cssVar("--muted") : cssVar("--orange");
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  const step = Math.max(1, Math.floor(samples.length / width));
  for (let x = 0; x < width; x++) {
    let min = 1;
    let max = -1;
    const end = Math.min(samples.length, (x + 1) * step);
    for (let i = x * step; i < end; i++) {
      if (samples[i] < min) min = samples[i];
      if (samples[i] > max) max = samples[i];
    }
    if (min > max) continue;
    ctx.moveTo(x + 0.5, ((1 - max) * height) / 2);
    ctx.lineTo(x + 0.5, ((1 - min) * height) / 2 + 0.5);
  }
  ctx.stroke();
}

function spectrogramStops() {
  return document.documentElement.dataset.theme === "dark"
    ? [[37, 45, 40], [70, 96, 74], [147, 166, 138], [240, 138, 105], [255, 236, 214]]
    : [[244, 241, 235], [205, 214, 196], [102, 124, 98], [237, 118, 82], [30, 40, 36]];
}

function drawSpectrogram(samples, fs) {
  const canvas = $.spectrogram;
  const bounds = canvas.getBoundingClientRect();
  if (bounds.width < 2) return;
  const cols = Math.min(900, Math.floor(bounds.width));
  const rows = Math.floor(bounds.height);
  canvas.width = cols;
  canvas.height = rows;
  const N = fs >= 32000 ? 2048 : 1024;
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const values = new Float32Array(cols * rows);
  const binForRow = Array.from({ length: rows }, (_, y) => {
    const frac = 1 - y / Math.max(1, rows - 1);
    return Math.min(N / 2, (60 * Math.pow(8000 / 60, frac) * N) / fs);
  });
  let maxDb = -Infinity;
  for (let col = 0; col < cols; col++) {
    const start = Math.floor((col * Math.max(0, samples.length - N)) / Math.max(1, cols - 1));
    const mags = DSP.frameMagnitudes(samples, start, N, re, im);
    for (let y = 0; y < rows; y++) {
      const b = binForRow[y];
      const k = Math.floor(b);
      const frac = b - k;
      const m = mags[k] * (1 - frac) + (mags[Math.min(k + 1, N / 2)] || 0) * frac;
      const db = 20 * Math.log10(m + 1e-9);
      values[y * cols + col] = db;
      if (db > maxDb) maxDb = db;
    }
  }
  const stops = spectrogramStops();
  const ctx = canvas.getContext("2d");
  const image = ctx.createImageData(cols, rows);
  for (let i = 0; i < values.length; i++) {
    const v = Math.min(1, Math.max(0, (values[i] - (maxDb - 75)) / 75)) * (stops.length - 1);
    const s = Math.min(stops.length - 2, Math.floor(v));
    const t = v - s;
    const a = stops[s];
    const b = stops[s + 1];
    image.data[i * 4] = a[0] + (b[0] - a[0]) * t;
    image.data[i * 4 + 1] = a[1] + (b[1] - a[1]) * t;
    image.data[i * 4 + 2] = a[2] + (b[2] - a[2]) * t;
    image.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
}

function renderMeters() {
  if (!originalStats || !cleanedSamples) return;
  const a = originalStats;
  const b = DSP.measure(cleanedSamples, processRate);
  const rows = [
    ["Peak", fmt(a.peakDb, "dBFS"), fmt(b.peakDb, "dBFS"), b.peakDb <= -0.9 && a.peakDb > -0.9],
    ["Loudness", fmt(a.lufs, "LUFS"), fmt(b.lufs, "LUFS"), false],
    ["Noise floor", fmt(a.floorDb, "dB"), fmt(b.floorDb, "dB"), b.floorDb < a.floorDb - 1],
    ["Speech-to-noise", fmt(a.snrDb, "dB"), fmt(b.snrDb, "dB"), b.snrDb > a.snrDb + 1],
    ["Length", DSP.formatTime(a.duration), DSP.formatTime(b.duration), false]
  ];
  $.metersBody.replaceChildren(...rows.map(([label, before, after, better]) => {
    const tr = el("tr");
    tr.append(el("td", "", label), el("td", "", before), el("td", better ? "is-better" : "", after));
    return tr;
  }));
}

async function toggleRecording() {
  if (recording && recording.state === "recording") {
    recording.stop();
    return;
  }
  if (live.running) stopLive();
  try {
    const ns = $.micNoiseSuppression.checked;
    microphoneStream = await navigator.mediaDevices.getUserMedia({
      audio: { noiseSuppression: ns, echoCancellation: ns, autoGainControl: false }
    });
    const chunks = [];
    recording = new MediaRecorder(microphoneStream);
    recording.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
    recording.onstop = async () => {
      clearInterval(recordTimer);
      microphoneStream.getTracks().forEach((track) => track.stop());
      microphoneStream = null;
      $.recordButton.textContent = "Record from microphone";
      $.recordingLabel.hidden = true;
      const type = chunks[0]?.type || recording.mimeType || "audio/webm";
      const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
      const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
      await loadAudio(new File(chunks, `recording-${stamp}.${ext}`, { type }));
    };
    recording.start();
    const started = Date.now();
    $.recordingTime.textContent = "0:00";
    recordTimer = setInterval(() => {
      $.recordingTime.textContent = DSP.formatTime((Date.now() - started) / 1000, 0);
    }, 250);
    $.recordButton.textContent = "Stop recording";
    $.recordingLabel.hidden = false;
    setStatus("Recording… press Stop when the clip is complete.", "working");
  } catch {
    setStatus("Microphone access is unavailable. Use HTTPS or localhost, allow the mic, or choose a file instead.", "error");
  }
}

/* ---------------------------------------------------------------- */
/* 02 Pitch & chords — live                                          */
/* ---------------------------------------------------------------- */

function buildChromaBars() {
  $.chromaBars.replaceChildren(...DSP.NOTE_NAMES.map((name) => {
    const col = el("div", "chroma-col");
    col.append(el("i"), el("span", "", name));
    return col;
  }));
}

async function startLive() {
  if (recording && recording.state === "recording") {
    setStatus("Stop the recording before starting the live tuner.", "error");
    return;
  }
  try {
    const context = await ensureAudioContext();
    live.stream = await navigator.mediaDevices.getUserMedia({
      audio: { noiseSuppression: false, echoCancellation: false, autoGainControl: false }
    });
    live.source = context.createMediaStreamSource(live.stream);
    live.filter = context.createBiquadFilter();
    live.filter.type = "highpass";
    live.filter.frequency.value = 45;
    live.analyser = context.createAnalyser();
    live.analyser.fftSize = 8192;
    live.analyser.smoothingTimeConstant = 0.5;
    live.source.connect(live.filter).connect(live.analyser);
    live.timeBuf = new Float32Array(live.analyser.fftSize);
    live.freqBuf = new Float32Array(live.analyser.frequencyBinCount);
    live.mags = new Float64Array(live.analyser.frequencyBinCount);
    live.chroma.fill(0);
    live.history = [];
    live.recent = [];
    live.holdFrames = 0;
    live.running = true;
    $.liveButton.textContent = "Stop listening";
    $.tuner.classList.remove("is-idle");
    setStatus("Listening… sing a note or play a chord.", "working");
    live.raf = requestAnimationFrame(liveTick);
  } catch {
    setStatus("Microphone access is unavailable. Use HTTPS or localhost and allow the microphone.", "error");
    stopLive();
  }
}

function stopLive() {
  cancelAnimationFrame(live.raf);
  if (live.stream) live.stream.getTracks().forEach((track) => track.stop());
  if (live.source) live.source.disconnect();
  Object.assign(live, { running: false, stream: null, source: null, filter: null, analyser: null });
  $.liveButton.textContent = "Start listening";
  $.tuner.classList.add("is-idle");
  $.tuner.classList.remove("is-in-tune");
  $.liveLevel.style.width = "0%";
  if ($.status.dataset.kind === "working" && !processing) setStatus("Live tuner stopped.");
}

function liveTick() {
  if (!live.running) return;
  const analyser = live.analyser;
  const fs = analyser.context.sampleRate;
  const a4 = currentA4();
  analyser.getFloatTimeDomainData(live.timeBuf);
  const frame = live.timeBuf.subarray(live.timeBuf.length - 4096);
  let energy = 0;
  for (let i = 0; i < frame.length; i++) energy += frame[i] * frame[i];
  const levelDb = DSP.toDb(Math.sqrt(energy / frame.length));
  $.liveLevel.style.width = `${Math.max(0, Math.min(100, ((levelDb + 70) / 70) * 100))}%`;
  $.liveLevel.classList.toggle("is-hot", levelDb > -6);
  const thresholdDb = -30 - 0.4 * Number($.liveSensitivity.value);
  const loud = levelDb > thresholdDb;

  let pitch = null;
  if (loud) {
    const p = DSP.yinPitch(frame, fs, 40, 2000, 0.15);
    if (p && p.clarity > 0.75) {
      live.recent.push(p.frequency);
      if (live.recent.length > 5) live.recent.shift();
      pitch = DSP.describePitch(DSP.median(live.recent), a4);
    }
  }
  if (!pitch && live.recent.length) live.recent.shift();
  live.history.push(pitch ? DSP.freqToMidi(pitch.frequency, a4) : null);
  if (live.history.length > LIVE_HISTORY) live.history.shift();
  if (pitch) {
    live.lastPitch = pitch;
    live.holdFrames = 30;
    renderLivePitch(pitch, loud);
  } else if (live.holdFrames > 0) {
    live.holdFrames--;
  } else {
    live.lastPitch = null;
    renderLivePitch(null, loud);
  }

  analyser.getFloatFrequencyData(live.freqBuf);
  for (let k = 0; k < live.freqBuf.length; k++) live.mags[k] = Math.pow(10, live.freqBuf[k] / 20);
  const chroma = loud ? DSP.chromaFromMagnitudes(live.mags, fs, analyser.fftSize, a4) : new Float64Array(12);
  const max = Math.max(...chroma);
  for (let i = 0; i < 12; i++) live.chroma[i] = live.chroma[i] * 0.75 + (max > 0 ? chroma[i] / max : 0) * 0.25;
  const chord = loud ? DSP.detectChord(live.chroma) : null;
  const showChord = chord && chord.active >= 3 && chord.score >= 0.8;
  $.liveChord.textContent = showChord ? chord.name : "—";
  $.liveChordNotes.textContent = showChord ? `${chord.quality} · ${chord.notes.join(" ")}` : (pitch ? "single note" : "play 3+ notes");
  const cmax = Math.max(...live.chroma) || 1;
  Array.from($.chromaBars.children).forEach((col, i) => {
    const bar = col.firstChild;
    bar.style.transform = `scaleY(${Math.max(0.04, live.chroma[i] / cmax)})`;
    bar.classList.toggle("is-chord", Boolean(showChord && chord.pitchClasses.includes(i)));
  });
  drawLiveHistory();
  live.raf = requestAnimationFrame(liveTick);
}

function renderLivePitch(pitch, loud) {
  if (!pitch) {
    $.liveNote.textContent = "—";
    $.liveOctave.textContent = "";
    $.liveFreq.textContent = "— Hz";
    $.liveCents.textContent = loud ? "no clear pitch" : "waiting for sound";
    $.centsNeedle.style.left = "50%";
    $.centsNeedle.classList.remove("in-tune");
    $.tuner.classList.remove("is-in-tune");
    return;
  }
  const inTune = Math.abs(pitch.cents) <= 5;
  $.liveNote.textContent = pitch.pitchClass;
  $.liveOctave.textContent = pitch.octave;
  $.liveFreq.textContent = `${pitch.frequency.toFixed(1)} Hz`;
  $.liveCents.textContent = inTune ? "in tune ✓" : `${pitch.cents > 0 ? "+" : ""}${pitch.cents} cents ${pitch.cents > 0 ? "sharp" : "flat"}`;
  $.centsNeedle.style.left = `${50 + Math.max(-50, Math.min(50, pitch.cents))}%`;
  $.centsNeedle.classList.toggle("in-tune", inTune);
  $.tuner.classList.toggle("is-in-tune", inTune);
}

function drawNoteGrid(ctx, width, height, lo, hi) {
  const naturals = new Set([0, 2, 4, 5, 7, 9, 11]);
  ctx.font = "9px 'DM Mono', monospace";
  ctx.lineWidth = 1;
  for (let m = Math.ceil(lo); m <= Math.floor(hi); m++) {
    const y = height - ((m - lo) / (hi - lo)) * height;
    const pc = ((m % 12) + 12) % 12;
    if (hi - lo > 24 && pc !== 0 && pc !== 7) continue;
    ctx.strokeStyle = cssVar("--line");
    ctx.globalAlpha = pc === 0 ? 1 : naturals.has(pc) ? 0.55 : 0.25;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(y) + 0.5);
    ctx.lineTo(width, Math.round(y) + 0.5);
    ctx.stroke();
    if (pc === 0 || (hi - lo <= 18 && naturals.has(pc))) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = cssVar("--muted");
      ctx.fillText(DSP.noteName(m), 4, y - 2);
    }
  }
  ctx.globalAlpha = 1;
}

function midiRange(values) {
  if (!values.length) return [57, 69];
  let lo = Math.floor(DSP.percentile(values, 0.02)) - 2;
  let hi = Math.ceil(DSP.percentile(values, 0.98)) + 2;
  if (hi - lo < 12) {
    const mid = (hi + lo) / 2;
    lo = Math.floor(mid - 6);
    hi = lo + 12;
  }
  return [lo, hi];
}

function drawLiveHistory() {
  const c = prepareCanvas($.pitchHistory);
  if (!c) return;
  const { ctx, width, height } = c;
  const vals = live.history.filter((v) => v != null);
  const [lo, hi] = midiRange(vals);
  drawNoteGrid(ctx, width, height, lo, hi);
  ctx.strokeStyle = cssVar("--orange-dark");
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.beginPath();
  let drawing = false;
  live.history.forEach((v, i) => {
    if (v == null) { drawing = false; return; }
    const x = (i / (LIVE_HISTORY - 1)) * width;
    const y = height - ((v - lo) / (hi - lo)) * height;
    if (drawing) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    drawing = true;
  });
  ctx.stroke();
  if (!vals.length) {
    ctx.fillStyle = cssVar("--muted");
    ctx.font = "11px Manrope, sans-serif";
    ctx.fillText(live.running ? "Listening for a pitch…" : "Pitch history appears here while listening.", 40, height / 2);
  }
}

/* ---------------------------------------------------------------- */
/* 02 Pitch & chords — clip analysis                                 */
/* ---------------------------------------------------------------- */

function analyzeClipMusic() {
  if (!cleaned16) return;
  lastMusic = DSP.analyzeMusic(cleaned16, ANALYSIS_RATE, currentA4());
  renderMusic();
}

function playAt(time) {
  const go = () => {
    $.audioPlayer.currentTime = Math.max(0, time);
    $.audioPlayer.play().catch(() => {});
  };
  if (abMode !== "cleaned") {
    setAbMode("cleaned");
    $.audioPlayer.addEventListener("loadedmetadata", go, { once: true });
  } else {
    go();
  }
}

function renderMusic() {
  const m = lastMusic;
  $.musicEmpty.hidden = Boolean(m);
  $.musicResults.hidden = !m;
  if (!m) return;

  $.statKey.textContent = m.key ? m.key.name : "—";
  $.statKeyNote.textContent = m.key ? `match ${Math.round(Math.max(0, m.key.confidence) * 100)}% · or ${m.key.runnerUp}` : "not enough tonal sound";
  $.statTempo.textContent = m.tempo ? `${Math.round(m.tempo.bpm)} BPM` : "—";
  $.statTempoNote.textContent = m.tempo ? `beat strength ${Math.round(m.tempo.confidence * 100)}%${m.tempo.confidence < 0.3 ? " (weak)" : ""}` : m.duration < 6 ? "needs 6+ seconds" : "no steady beat";
  if (m.range) {
    $.statPitch.textContent = m.range.median.name;
    $.statPitchNote.textContent = `${m.range.median.frequency.toFixed(0)} Hz median${m.mainNote ? ` · most used ${m.mainNote}` : ""}`;
    $.statRange.textContent = `${m.range.low.name}–${m.range.high.name}`;
    const span = m.range.high.midi - m.range.low.midi;
    $.statRangeNote.textContent = `${span} semitones (${(span / 12).toFixed(1)} octaves)`;
  } else {
    $.statPitch.textContent = "—";
    $.statPitchNote.textContent = "no clear pitch found";
    $.statRange.textContent = "—";
    $.statRangeNote.textContent = "";
  }

  const realChords = m.chords.filter((c) => c.name !== "N");
  $.chordCount.textContent = realChords.length ? `${new Set(realChords.map((c) => c.name)).size} UNIQUE` : "NONE FOUND";
  $.chordTimeline.replaceChildren(...m.chords.map((c) => {
    const block = el("button", c.name === "N" ? "chord-block is-rest" : "chord-block", c.name === "N" ? "·" : c.name);
    block.type = "button";
    block.style.flexGrow = String(Math.max(0.2, c.duration));
    block.title = c.name === "N"
      ? `${DSP.formatTime(c.start)} – no clear chord`
      : `${DSP.formatTime(c.start)} ${c.name} (${c.quality}: ${c.notes.join(" ")})`;
    block.addEventListener("click", () => playAt(c.start));
    return block;
  }));

  $.noteCount.textContent = `${m.notes.length} DETECTED${m.notes.length > 200 ? " · FIRST 200 SHOWN" : ""}`;
  $.notesBody.replaceChildren(...m.notes.slice(0, 200).map((n) => {
    const tr = el("tr");
    const tuning = Math.abs(n.cents) <= 10 ? "in tune" : `${n.cents > 0 ? "+" : ""}${n.cents}¢`;
    tr.append(
      el("td", "", DSP.formatTime(n.start)),
      el("td", "", n.name),
      el("td", "", n.frequency.toFixed(1)),
      el("td", Math.abs(n.cents) <= 10 ? "is-good" : "", tuning),
      el("td", "", `${n.duration.toFixed(2)} s`)
    );
    tr.addEventListener("click", () => playAt(n.start));
    return tr;
  }));
  if (!m.notes.length) {
    const tr = el("tr");
    const td = el("td", "notes-empty", "No steady pitched notes found. Speech and noisy clips may show few notes.");
    td.colSpan = 5;
    tr.append(td);
    $.notesBody.append(tr);
  }
  $.exportMidiButton.disabled = !m.notes.length;
  $.exportCsvButton.disabled = !m.notes.length;
  $.copyChordsButton.disabled = !realChords.length;
  drawPitchContour();
}

function drawPitchContour() {
  if (!lastMusic) return;
  const c = prepareCanvas($.pitchContour);
  if (!c) return;
  const { ctx, width, height } = c;
  const m = lastMusic;
  const voiced = m.track.filter((p) => p.f != null && !p.poly);
  const a4 = m.a4;
  if (!voiced.length) {
    ctx.fillStyle = cssVar("--muted");
    ctx.font = "11px Manrope, sans-serif";
    ctx.fillText("No clear pitched sound in this clip.", 16, height / 2);
    return;
  }
  const midis = voiced.map((p) => DSP.freqToMidi(p.f, a4));
  const [lo, hi] = midiRange(midis);
  const yOf = (midi) => height - ((midi - lo) / (hi - lo)) * height;
  const xOf = (t) => (t / m.duration) * width;
  drawNoteGrid(ctx, width, height, lo, hi);
  const rowH = height / (hi - lo);
  ctx.fillStyle = cssVar("--orange");
  ctx.globalAlpha = 0.35;
  for (const n of m.notes) {
    ctx.fillRect(xOf(n.start), yOf(n.midi) - rowH * 0.4, Math.max(2, xOf(n.end) - xOf(n.start)), rowH * 0.8);
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = cssVar("--green");
  for (const p of voiced) ctx.fillRect(xOf(p.t) - 1, yOf(DSP.freqToMidi(p.f, a4)) - 1, 2, 2);
  ctx.fillStyle = cssVar("--muted");
  ctx.font = "9px 'DM Mono', monospace";
  ctx.textAlign = "right";
  ctx.fillText(DSP.formatTime(m.duration), width - 4, height - 4);
  ctx.textAlign = "left";
}

function exportMidi() {
  if (!lastMusic || !lastMusic.notes.length) return;
  const bpm = lastMusic.tempo ? Math.round(lastMusic.tempo.bpm) : 120;
  downloadBlob(new Blob([DSP.notesToMidi(lastMusic.notes, bpm)], { type: "audio/midi" }), `${baseName()}-notes.mid`);
  setStatus(`${lastMusic.notes.length} notes exported as MIDI — open it in GarageBand, FL Studio, MuseScore or any DAW.`, "success");
}

function exportCsv() {
  if (!lastMusic) return;
  downloadBlob(new Blob([DSP.notesToCsv(lastMusic.notes)], { type: "text/csv" }), `${baseName()}-notes.csv`);
  setStatus("Notes exported as CSV.", "success");
}

async function copyChords() {
  if (!lastMusic) return;
  const text = DSP.chordSheet(lastMusic, currentName.replace(/\.[^.]+$/, ""));
  try {
    await navigator.clipboard.writeText(text);
    setStatus("Chord sheet copied — paste it into your video description or notes.", "success");
  } catch {
    downloadBlob(new Blob([text], { type: "text/plain" }), `${baseName()}-chords.txt`);
    setStatus("Clipboard unavailable, so the chord sheet was downloaded as a text file.", "success");
  }
}

function exportReport() {
  if (!lastMusic) return;
  const after = cleanedSamples ? DSP.measure(cleanedSamples, processRate) : null;
  const report = {
    app: "Straw Hat Voice Lab",
    version: 3,
    createdAt: new Date().toISOString(),
    file: { name: currentName, ...sourceInfo, processingRate: processRate },
    cleaning: { settings: currentSettings(), steps: lastProcessNotes, before: originalStats, after },
    music: {
      tuningA4: lastMusic.a4,
      key: lastMusic.key,
      tempo: lastMusic.tempo,
      range: lastMusic.range && {
        low: lastMusic.range.low.name, high: lastMusic.range.high.name,
        median: lastMusic.range.median.name, medianHz: Number(lastMusic.range.median.frequency.toFixed(2))
      },
      chords: lastMusic.chords.map((c) => ({ start: +c.start.toFixed(3), end: +c.end.toFixed(3), chord: c.name, quality: c.quality, notes: c.notes })),
      notes: lastMusic.notes.map((n) => ({ start: +n.start.toFixed(3), end: +n.end.toFixed(3), note: n.name, midi: n.midi, hz: +n.frequency.toFixed(2), cents: n.cents }))
    }
  };
  downloadBlob(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }), `${baseName()}-report.json`);
  setStatus("Full analysis report downloaded.", "success");
}

/* ---------------------------------------------------------------- */
/* 03 Voice ID                                                       */
/* ---------------------------------------------------------------- */

function hasProfiles() {
  return CHARACTERS.some((name) => profiles[name].length);
}

function updateVoiceButtons() {
  $.identifyButton.disabled = !cleaned16 || !hasProfiles();
  $.enrollCurrentButton.disabled = !cleaned16;
}

function renderCrewSelect() {
  $.crewSelect.replaceChildren(...Object.keys(crewLibrary.crews).map((name) => {
    const option = el("option", "", name);
    option.value = name;
    option.selected = name === activeCrewName;
    return option;
  }));
  $.deleteCrewButton.disabled = Object.keys(crewLibrary.crews).length === 1;
}

function renderProfiles() {
  renderCrewSelect();
  $.profileList.replaceChildren(...CHARACTERS.map((name) => {
    const card = el("article", "profile-row");
    const identity = el("div", "profile-identity");
    const count = profiles[name].length;
    identity.append(el("strong", "", name), el("span", "", `${count} ${count === 1 ? "sample" : "samples"}`));
    const actions = el("div", "profile-buttons");
    const addButton = el("button", "profile-add", "Add sample");
    addButton.type = "button";
    addButton.setAttribute("aria-label", `Add a reference recording for ${name}`);
    addButton.addEventListener("click", () => {
      $.characterSelect.value = name;
      $.referenceInput.click();
    });
    actions.append(addButton);
    if (count) {
      const undo = el("button", "profile-remove", "Remove last");
      undo.type = "button";
      undo.setAttribute("aria-label", `Remove the newest sample for ${name}`);
      undo.addEventListener("click", () => {
        profiles[name].pop();
        saveProfiles();
        renderProfiles();
        updateVoiceButtons();
        setStatus(`Removed the newest sample for ${name}.`);
      });
      actions.append(undo);
    }
    card.append(identity, actions);
    return card;
  }));
  const total = CHARACTERS.reduce((sum, name) => sum + profiles[name].length, 0);
  $.profileCount.textContent = `${total} enrolled`;
  refreshCrewAudioStatus();
}

async function addReference(file) {
  if (!file) return;
  const name = $.characterSelect.value;
  setStatus(`Analyzing ${name}'s reference clip…`, "working");
  $.referenceButton.disabled = true;
  try {
    const buffer = await decodeFile(file);
    let samples = await renderMono(buffer, ANALYSIS_RATE);
    samples = DSP.spectralDenoise(DSP.highPass(samples, ANALYSIS_RATE, 70), ANALYSIS_RATE, 0.5);
    profiles[name].push(DSP.extractVoiceFeatures(samples, ANALYSIS_RATE));
    saveProfiles();
    renderProfiles();
    updateVoiceButtons();
    setStatus(`Reference added for ${name}. Add 2–3 samples per character for a steadier match.`, "success");
  } catch (error) {
    setStatus(error.message || "Could not learn from that reference clip.", "error");
  } finally {
    $.referenceButton.disabled = false;
    $.referenceInput.value = "";
  }
}

function enrollCurrentClip() {
  if (!cleaned16) return;
  const name = $.characterSelect.value;
  try {
    profiles[name].push(DSP.extractVoiceFeatures(cleaned16, ANALYSIS_RATE));
    saveProfiles();
    renderProfiles();
    updateVoiceButtons();
    setStatus(`The current clip was added as a ${name} sample.`, "success");
  } catch (error) {
    setStatus(error.message, "error");
  }
}

function identify() {
  if (!cleaned16) return;
  try {
    const features = DSP.extractVoiceFeatures(cleaned16, ANALYSIS_RATE);
    const ranked = CHARACTERS
      .filter((name) => profiles[name].length)
      .map((name) => {
        const distance = Math.min(...profiles[name].map((sample) => DSP.compareFeatures(features, sample)));
        return { name, distance, score: Math.round((1 - distance) * 100) };
      })
      .sort((a, b) => a.distance - b.distance);
    if (!ranked.length) {
      setStatus("Add at least one reference sample before identifying a voice.", "error");
      return;
    }
    const best = ranked[0];
    const margin = ranked[1] ? best.score - ranked[1].score : null;
    $.resultName.textContent = best.name;
    $.resultScore.textContent = `${best.score}% similar`;
    let note = "Closest enrolled voice by timbre and pitch. This is an estimate, not a verified ID.";
    if (best.score < 48) note = "Low similarity. Try a clearer clip or add more reference samples.";
    else if (margin !== null && margin < 4) note = `Very close call with ${ranked[1].name}. Add more samples for both characters.`;
    $.resultNote.textContent = note;
    $.rankingList.replaceChildren(...ranked.slice(0, 3).map((r) => {
      const li = el("li");
      const bar = el("span", "bar");
      const fill = el("i");
      fill.style.width = `${Math.max(0, r.score)}%`;
      bar.append(fill);
      li.append(el("span", "", r.name), bar, el("span", "", `${r.score}%`));
      return li;
    }));
    $.result.hidden = false;
    setStatus(`Closest voice: ${best.name}.`, "success");
  } catch (error) {
    setStatus(error.message, "error");
  }
}

/* ---------------------------------------------------------------- */
/* Event wiring                                                      */
/* ---------------------------------------------------------------- */

const dropZone = document.querySelector(".drop-zone");
dropZone.addEventListener("dragover", (event) => {
  event.preventDefault();
  dropZone.classList.add("is-dragging");
});
dropZone.addEventListener("dragleave", () => dropZone.classList.remove("is-dragging"));
dropZone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropZone.classList.remove("is-dragging");
  loadAudio(event.dataTransfer.files[0]);
});
$.audioInput.addEventListener("change", (event) => {
  loadAudio(event.target.files[0]);
  event.target.value = "";
});
$.recordButton.addEventListener("click", toggleRecording);
$.processButton.addEventListener("click", processCurrentAudio);
$.abOriginal.addEventListener("click", () => setAbMode("original"));
$.abCleaned.addEventListener("click", () => setAbMode("cleaned"));
$.viewWave.addEventListener("click", () => setViewMode("wave"));
$.viewSpec.addEventListener("click", () => setViewMode("spec"));

$.presetSelect.addEventListener("change", () => {
  const preset = PRESETS[$.presetSelect.value];
  if (preset) applySettings({ ...currentSettings(), ...preset, preset: $.presetSelect.value });
  saveSettings();
  processCurrentAudio();
});
$.denoiseSlider.addEventListener("input", () => {
  $.denoiseValue.textContent = `${$.denoiseSlider.value}%`;
});
for (const control of [$.denoiseSlider, $.highpassToggle, $.humSelect, $.gateToggle, $.trimToggle, $.loudnessSelect]) {
  control.addEventListener("change", () => {
    $.presetSelect.value = "custom";
    saveSettings();
    processCurrentAudio();
  });
}
$.micNoiseSuppression.addEventListener("change", saveSettings);
$.a4Input.addEventListener("change", () => {
  $.a4Input.value = currentA4();
  saveSettings();
  if (cleaned16) {
    analyzeClipMusic();
    setStatus(`Tuning reference set to A4 = ${currentA4()} Hz.`, "success");
  }
});

$.liveButton.addEventListener("click", () => (live.running ? stopLive() : startLive()));
$.musicPlayButton.addEventListener("click", () => {
  if ($.audioPlayer.paused) {
    if (abMode !== "cleaned") setAbMode("cleaned");
    $.audioPlayer.play().catch(() => {});
  } else {
    $.audioPlayer.pause();
  }
});
$.audioPlayer.addEventListener("play", () => { $.musicPlayButton.textContent = "❚❚ Pause"; });
$.audioPlayer.addEventListener("pause", () => { $.musicPlayButton.textContent = "▶ Play cleaned clip"; });
$.pitchContour.addEventListener("click", (event) => {
  if (!lastMusic) return;
  const bounds = $.pitchContour.getBoundingClientRect();
  playAt(((event.clientX - bounds.left) / bounds.width) * lastMusic.duration);
});
$.exportMidiButton.addEventListener("click", exportMidi);
$.exportCsvButton.addEventListener("click", exportCsv);
$.copyChordsButton.addEventListener("click", copyChords);
$.exportReportButton.addEventListener("click", exportReport);

$.identifyButton.addEventListener("click", identify);
$.enrollCurrentButton.addEventListener("click", enrollCurrentClip);
$.referenceInput.addEventListener("change", (event) => addReference(event.target.files[0]));
$.referenceButton.addEventListener("click", () => $.referenceInput.click());
$.clearButton.addEventListener("click", () => {
  if (!hasProfiles()) return;
  if (!confirm(`Remove every enrolled sample from ${activeCrewName}?`)) return;
  profiles = emptyProfiles();
  saveProfiles();
  renderProfiles();
  updateVoiceButtons();
  $.result.hidden = true;
  setStatus(`All enrolled samples have been removed from ${activeCrewName}.`);
});

$.crewSelect.addEventListener("change", () => {
  saveProfiles();
  activeCrewName = $.crewSelect.value;
  profiles = crewLibrary.crews[activeCrewName];
  saveProfiles();
  renderProfiles();
  $.result.hidden = true;
  updateVoiceButtons();
  setStatus(`Active crew changed to ${activeCrewName}.`);
});

$.createCrewButton.addEventListener("click", () => {
  const name = $.crewNameInput.value.trim();
  if (!name) {
    setStatus("Enter a name for the new crew.", "error");
    return;
  }
  if (Object.keys(crewLibrary.crews).some((crewName) => crewName.toLowerCase() === name.toLowerCase())) {
    setStatus("A crew with that name already exists.", "error");
    return;
  }
  saveProfiles();
  crewLibrary.crews[name] = emptyProfiles();
  activeCrewName = name;
  profiles = crewLibrary.crews[name];
  saveProfiles();
  $.crewNameInput.value = "";
  $.result.hidden = true;
  renderProfiles();
  updateVoiceButtons();
  setStatus(`${name} crew created.`, "success");
});
$.crewNameInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") $.createCrewButton.click();
});

$.deleteCrewButton.addEventListener("click", () => {
  if (Object.keys(crewLibrary.crews).length === 1) return;
  if (!confirm(`Delete the ${activeCrewName} crew and its saved samples?`)) return;
  deleteCrewAudio(activeCrewName).catch(() => {});
  delete crewLibrary.crews[activeCrewName];
  activeCrewName = Object.keys(crewLibrary.crews)[0];
  profiles = crewLibrary.crews[activeCrewName];
  saveProfiles();
  $.result.hidden = true;
  renderProfiles();
  updateVoiceButtons();
  setStatus(`Crew deleted. ${activeCrewName} is now active.`, "success");
});

$.saveCrewAudioButton.addEventListener("click", async () => {
  if (!cleanedSamples) {
    setStatus("Clean an audio clip before saving it to the crew.", "error");
    return;
  }
  try {
    await setCrewAudio(activeCrewName, makeWav(cleanedSamples, processRate), `${baseName()}-cleaned.wav`);
    await refreshCrewAudioStatus();
    setStatus(`Cleaned audio saved to ${activeCrewName}.`, "success");
  } catch {
    setStatus("This browser could not save audio to the crew.", "error");
  }
});

$.downloadCrewButton.addEventListener("click", async () => {
  try {
    let saved = null;
    try { saved = await getCrewAudio(activeCrewName); } catch { saved = null; }
    const manifest = {
      app: "Straw Hat Voice Lab",
      version: 3,
      crewName: activeCrewName,
      exportedAt: new Date().toISOString(),
      profiles,
      hasCleanedAudio: Boolean(saved)
    };
    const entries = [{ name: "profiles.json", data: JSON.stringify(manifest, null, 2) }];
    if (saved && saved.blob) {
      entries.push({ name: saved.fileName || "cleaned-audio.wav", data: new Uint8Array(await saved.blob.arrayBuffer()) });
    }
    downloadBlob(createZip(entries), `${safeFilePart(activeCrewName)}-crew.zip`);
    setStatus(`${activeCrewName} crew downloaded${saved ? " with cleaned audio" : ""}.`, "success");
  } catch {
    setStatus("Could not package the crew download.", "error");
  }
});

$.exportProfilesButton.addEventListener("click", () => {
  const total = CHARACTERS.reduce((sum, name) => sum + profiles[name].length, 0);
  if (!total) {
    setStatus("Enroll at least one voice before exporting profiles.", "error");
    return;
  }
  const backup = { app: "Straw Hat Voice Lab", version: 3, exportedAt: new Date().toISOString(), crewName: activeCrewName, profiles };
  downloadBlob(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }), `${safeFilePart(activeCrewName)}-profiles.json`);
  setStatus(`${total} voice fingerprint${total === 1 ? "" : "s"} exported.`, "success");
});

$.importProfilesButton.addEventListener("click", () => $.importProfilesInput.click());
$.importProfilesInput.addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const backup = JSON.parse(await file.text());
    if (backup.app !== "Straw Hat Voice Lab" || ![1, 2, 3].includes(backup.version) || !backup.profiles) {
      throw new Error("This is not a compatible Straw Hat Voice Lab profile backup.");
    }
    let imported = 0;
    for (const name of CHARACTERS) {
      const samples = backup.profiles[name];
      if (!Array.isArray(samples)) continue;
      for (const sample of samples) {
        if (!Array.isArray(sample) || sample.length !== 27 || sample.some((v) => typeof v !== "number" || !Number.isFinite(v))) continue;
        profiles[name].push(sample);
        imported++;
      }
    }
    if (!imported) throw new Error("The backup contains no valid voice fingerprints.");
    saveProfiles();
    renderProfiles();
    updateVoiceButtons();
    setStatus(`${imported} voice fingerprint${imported === 1 ? "" : "s"} imported.`, "success");
  } catch (error) {
    setStatus(error.message || "Could not import that profile backup.", "error");
  } finally {
    $.importProfilesInput.value = "";
  }
});

/* Cover, theme, shortcuts */

$.enterLabButton.addEventListener("click", () => {
  $.coverPage.hidden = true;
  $.workbench.hidden = false;
  $.appFootnote.hidden = false;
  document.body.classList.add("lab-open");
  $.workbench.scrollIntoView({ behavior: "smooth", block: "start" });
  requestAnimationFrame(redrawVisible);
});

document.querySelector(".wordmark").addEventListener("click", (event) => {
  event.preventDefault();
  if (live.running) stopLive();
  $.workbench.hidden = true;
  $.appFootnote.hidden = true;
  $.coverPage.hidden = false;
  document.body.classList.remove("lab-open");
  window.scrollTo({ top: 0, behavior: "smooth" });
});

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const isDark = theme === "dark";
  $.themeToggle.setAttribute("aria-label", isDark ? "Switch to light mode" : "Switch to dark mode");
  $.themeToggle.title = isDark ? "Switch to light mode" : "Switch to dark mode";
  $.themeToggle.querySelector(".theme-icon").textContent = isDark ? "☀" : "☾";
  document.querySelector('meta[name="theme-color"]').content = isDark ? "#171d1a" : "#f3f0e8";
}

let savedTheme = null;
try { savedTheme = localStorage.getItem("voice-lab-theme"); } catch { savedTheme = null; }
applyTheme(savedTheme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));

$.themeToggle.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
  try { localStorage.setItem("voice-lab-theme", next); } catch { /* ignore */ }
  redrawVisible();
});

document.addEventListener("keydown", (event) => {
  if ($.workbench.hidden || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target.closest("input, select, textarea, button, [contenteditable]")) return;
  if (event.code === "Space" && $.audioPlayer.src) {
    event.preventDefault();
    if ($.audioPlayer.paused) $.audioPlayer.play().catch(() => {}); else $.audioPlayer.pause();
  } else if (event.key.toLowerCase() === "b" && cleanedSamples) {
    setAbMode(abMode === "cleaned" ? "original" : "cleaned");
  }
});

let resizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(redrawVisible, 150);
});

/* Init */
$.characterSelect.replaceChildren(...CHARACTERS.map((name) => el("option", "", name)));
applySettings(readSettings());
buildChromaBars();
renderProfiles();
renderMusic();
updateVoiceButtons();
