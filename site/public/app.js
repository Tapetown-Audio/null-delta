import {
  parseWav,
  encodeWav,
  alignTracks,
  computeNull,
  formatNullReport,
  generateMixRevisionDemo,
  generateLossyCodecDemo,
} from "./core/index.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const state = {
  trackA: null,
  trackB: null,
  alignedSampleRate: 44100,
  resampledBChannels: null,
  alignment: null,
  analysis: null,

  // Controls
  autoAlign: true,
  manualOffsetSamples: 0,
  autoGain: true,
  manualTrimDb: 0,
  polarityFlip: true, // true = 180 deg (A - B), false = 0 deg (A + B)

  // Audition & transport
  activeMode: "delta", // "a" | "b" | "delta"
  deltaMakeupDb: 0,
  isPlaying: false,
  loopEnabled: true,
  loopStartFrac: 0,
  loopEndFrac: 1,
  playheadSec: 0,
  playStartCtxTime: 0,
  playStartOffsetSec: 0,
  rafId: null,
  isScrubbing: false,

  // Web Audio
  audioCtx: null,
  buffers: { a: null, b: null, delta: null },
  nodes: null,
  tanhCurve: null,
};

const els = {};

function $(id) {
  return document.getElementById(id);
}

function fmtTime(sec) {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${mins}:${rem.toFixed(1).padStart(4, "0")}`;
}

function fmtSigned(val, digits = 2) {
  const clean = Math.abs(val) < 5e-10 ? 0 : val;
  return `${clean >= 0 ? "+" : ""}${clean.toFixed(digits)}`;
}

function fmtSignedInt(val) {
  const rounded = Math.round(val);
  return `${rounded >= 0 ? "+" : ""}${rounded}`;
}

function showError(msg) {
  els.appErrorText.textContent = msg;
  els.appError.hidden = false;
}

function clearError() {
  els.appError.hidden = true;
  els.appErrorText.textContent = "";
}

function showNotice(title, msg) {
  els.appNoticeTitle.textContent = title;
  els.appNoticeText.textContent = msg;
  els.appNotice.hidden = false;
}

function clearNotice() {
  els.appNotice.hidden = true;
}

function isWavBuffer(arrayBuffer) {
  if (arrayBuffer.byteLength < 12) return false;
  const view = new DataView(arrayBuffer);
  const id0 = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3)
  );
  const id8 = String.fromCharCode(
    view.getUint8(8),
    view.getUint8(9),
    view.getUint8(10),
    view.getUint8(11)
  );
  return (id0 === "RIFF" || id0 === "RF64") && id8 === "WAVE";
}

function ensureAudioContext() {
  if (!state.audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("Web Audio API is not available in this browser.");
    }
    state.audioCtx = new AudioCtx();
  }
  if (!state.tanhCurve) {
    const n = 4096;
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / (n - 1) - 1;
      // Soft limiter transfer function scaled to ceiling ~0.92
      curve[i] = Math.tanh(x * 1.45) / Math.tanh(1.45) * 0.92;
    }
    state.tanhCurve = curve;
  }
  return state.audioCtx;
}

async function decodeLocalAudioFile(file) {
  const arrayBuffer = await file.arrayBuffer();

  // Native zero-resampling WAV path
  if (isWavBuffer(arrayBuffer)) {
    const parsed = parseWav(arrayBuffer);
    return {
      name: file.name,
      sampleRate: parsed.sampleRate,
      numChannels: parsed.numChannels,
      bitDepth: parsed.bitDepth,
      formatName: parsed.formatName,
      numFrames: parsed.numFrames,
      durationSec: parsed.durationSec,
      channels: parsed.channels,
    };
  }

  // Fallback: Web Audio decodeAudioData for MP3 / AAC / M4A / FLAC / OGG / AIFF
  const ctx = ensureAudioContext();
  const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
  const channels = [];
  for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
    channels.push(new Float32Array(decoded.getChannelData(ch)));
  }
  const extMatch = file.name.match(/\.([a-z0-9]+)$/i);
  const extLabel = extMatch ? extMatch[1].toUpperCase() : "Audio";

  return {
    name: file.name,
    sampleRate: decoded.sampleRate,
    numChannels: decoded.numberOfChannels,
    bitDepth: 32,
    formatName: `${extLabel} (Browser Decoded)`,
    numFrames: decoded.length,
    durationSec: decoded.duration,
    channels,
  };
}

async function resampleChannels(channels, fromRate, toRate) {
  if (fromRate === toRate) return channels;
  const numChannels = channels.length;
  const srcFrames = channels[0].length;
  const targetFrames = Math.max(1, Math.round((srcFrames * toRate) / fromRate));
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OfflineCtx) {
    throw new Error(
      `Sample rate mismatch (${fromRate} Hz vs ${toRate} Hz) and OfflineAudioContext is unavailable.`
    );
  }
  const offline = new OfflineCtx(numChannels, targetFrames, toRate);
  const srcBuf = offline.createBuffer(numChannels, srcFrames, fromRate);
  for (let ch = 0; ch < numChannels; ch++) {
    srcBuf.copyToChannel(channels[ch], ch);
  }
  const src = offline.createBufferSource();
  src.buffer = srcBuf;
  src.connect(offline.destination);
  src.start(0);
  const rendered = await offline.startRendering();
  const out = [];
  for (let ch = 0; ch < numChannels; ch++) {
    out.push(new Float32Array(rendered.getChannelData(ch)));
  }
  return out;
}

function updateSlotCard(slot) {
  const track = slot === "a" ? state.trackA : state.trackB;
  const box = slot === "a" ? els.dropA : els.dropB;
  const stateEl = slot === "a" ? els.stateA : els.stateB;
  const nameEl = slot === "a" ? els.nameA : els.nameB;
  const metaEl = slot === "a" ? els.metaA : els.metaB;
  const clearBtn = slot === "a" ? els.clearABtn : els.clearBBtn;

  if (track) {
    box.classList.add("is-loaded");
    stateEl.textContent = "loaded";
    nameEl.textContent = track.name;
    const chLabel = track.numChannels === 1 ? "Mono" : `${track.numChannels} ch`;
    metaEl.textContent = `${(track.sampleRate / 1000).toFixed(1)} kHz | ${chLabel} | ${track.formatName} | ${fmtTime(track.durationSec)}`;
    clearBtn.hidden = false;
  } else {
    box.classList.remove("is-loaded");
    stateEl.textContent = "empty";
    nameEl.textContent =
      slot === "a"
        ? "Drop Reference audio or click to select"
        : "Drop Compare audio or click to select";
    metaEl.textContent =
      slot === "a"
        ? "Full Mix, Mix Rev 1, or Master WAV"
        : "Stem Sum, Mix Rev 2, or MP3 / AAC Export";
    clearBtn.hidden = true;
  }

  els.clearAllBtn.disabled = !state.trackA && !state.trackB;
}

async function handleFilesForSlot(slot, fileList) {
  clearError();
  clearNotice();
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  try {
    els.loadStatus.textContent = "Decoding local audio...";
    if (files.length >= 2) {
      const [decodedA, decodedB] = await Promise.all([
        decodeLocalAudioFile(files[0]),
        decodeLocalAudioFile(files[1]),
      ]);
      state.trackA = decodedA;
      state.trackB = decodedB;
      updateSlotCard("a");
      updateSlotCard("b");
    } else {
      const decoded = await decodeLocalAudioFile(files[0]);
      if (slot === "a") {
        state.trackA = decoded;
        updateSlotCard("a");
      } else {
        state.trackB = decoded;
        updateSlotCard("b");
      }
    }

    if (state.trackA && state.trackB) {
      await runFullAlignmentAndAnalysis();
    } else {
      els.loadStatus.textContent = "Load the second file to run automatic alignment and null analysis.";
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
    els.loadStatus.textContent = "Decoding failed. Check that the file is a valid audio file.";
  }
}

async function runFullAlignmentAndAnalysis() {
  stopPlayback(false);
  clearError();
  clearNotice();

  if (!state.trackA || !state.trackB) {
    els.workbench.hidden = true;
    return;
  }

  try {
    els.loadStatus.textContent = "Aligning files via FFT cross-correlation...";
    state.alignedSampleRate = state.trackA.sampleRate;

    if (state.trackB.sampleRate !== state.trackA.sampleRate) {
      state.resampledBChannels = await resampleChannels(
        state.trackB.channels,
        state.trackB.sampleRate,
        state.trackA.sampleRate
      );
      showNotice(
        "Sample Rate Resampled Locally",
        `File B (${state.trackB.sampleRate} Hz) was resampled in-browser to match File A (${state.trackA.sampleRate} Hz). Resampling filters can introduce subtle high-frequency residual differences.`
      );
    } else {
      state.resampledBChannels = state.trackB.channels;
    }

    // Run coarse-to-fine FFT cross-correlation alignment
    state.alignment = alignTracks(
      state.trackA.channels,
      state.resampledBChannels,
      state.alignedSampleRate
    );

    // Reset per-pair defaults cleanly
    state.autoAlign = true;
    state.manualOffsetSamples = state.alignment.offsetSamples;
    state.autoGain = true;
    state.manualTrimDb = 0;
    state.polarityFlip = true;
    state.playheadSec = 0;
    state.loopStartFrac = 0;
    state.loopEndFrac = 1;
    state.activeMode = "delta";

    recomputeNullAndRender();
    els.workbench.hidden = false;
    els.loadStatus.textContent = `Ready: ${state.trackA.name} vs. ${state.trackB.name}`;
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
    els.workbench.hidden = true;
  }
}

function getEffectiveOffsetSamples() {
  if (state.autoAlign && state.alignment) {
    return state.alignment.offsetSamples;
  }
  return Math.round(state.manualOffsetSamples);
}

function recomputeNullAndRender() {
  if (!state.trackA || !state.resampledBChannels) return;

  const wasPlaying = state.isPlaying;
  const prevPlayhead = getCurrentPlayheadSec();
  if (wasPlaying) stopPlayback(false);

  try {
    clearError();
    const offsetSamples = getEffectiveOffsetSamples();
    const result = computeNull(
      state.trackA.channels,
      state.resampledBChannels,
      state.alignedSampleRate,
      {
        offsetSamples,
        matchGain: state.autoGain,
        manualTrimDb: state.manualTrimDb,
        polarityFlip: state.polarityFlip,
        timelineBuckets: 200,
        fftSize: 4096,
      }
    );
    state.analysis = result;
    rebuildAudioBuffers();
    renderAll();

    // Clamp playhead and resume cleanly if user nudged offset/trim while playing
    state.playheadSec = Math.min(prevPlayhead, Math.max(0, result.durationSec - 0.01));
    updateTimeReadout();
    updatePlayheadLine();
    if (wasPlaying) {
      startPlayback(state.playheadSec);
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

function rebuildAudioBuffers() {
  const res = state.analysis;
  if (!res) return;
  const ctx = ensureAudioContext();
  const makeBuf = (channels) => {
    const buf = ctx.createBuffer(channels.length, channels[0].length, res.sampleRate);
    for (let ch = 0; ch < channels.length; ch++) {
      buf.copyToChannel(channels[ch], ch);
    }
    return buf;
  };
  state.buffers = {
    a: makeBuf(res.alignedAChannels),
    b: makeBuf(res.alignedBChannels),
    delta: makeBuf(res.deltaChannels),
  };
}

function getLoopBoundsSec() {
  const dur = state.analysis ? state.analysis.durationSec : 0;
  const startSec = Math.max(0, Math.min(dur, state.loopStartFrac * dur));
  const endSec = Math.max(startSec + 0.05, Math.min(dur, state.loopEndFrac * dur));
  return { startSec, endSec, dur };
}

function getCurrentPlayheadSec() {
  if (!state.analysis) return 0;
  if (!state.isPlaying || !state.audioCtx) return state.playheadSec;
  const elapsed = state.audioCtx.currentTime - state.playStartCtxTime;
  const { startSec, endSec, dur } = getLoopBoundsSec();
  if (state.loopEnabled && endSec > startSec) {
    const loopLen = endSec - startSec;
    const raw = state.playStartOffsetSec + elapsed;
    if (raw < startSec) return raw;
    return startSec + (((raw - startSec) % loopLen) + loopLen) % loopLen;
  }
  return Math.min(dur, state.playStartOffsetSec + elapsed);
}

function applyAuditionGains(immediate = false) {
  if (!state.nodes || !state.audioCtx) return;
  const now = state.audioCtx.currentTime;
  const ramp = immediate ? 0.001 : 0.015;
  const setG = (gainNode, target) => {
    gainNode.gain.cancelScheduledValues(now);
    gainNode.gain.setValueAtTime(gainNode.gain.value, now);
    gainNode.gain.linearRampToValueAtTime(target, now + ramp);
  };
  setG(state.nodes.gainA, state.activeMode === "a" ? 1 : 0);
  setG(state.nodes.gainB, state.activeMode === "b" ? 1 : 0);
  setG(state.nodes.gainDelta, state.activeMode === "delta" ? 1 : 0);

  // Delta makeup gain lives strictly on the Delta path before the soft-clipper & brickwall limiter
  const makeupLin = Math.pow(10, state.deltaMakeupDb / 20);
  setG(state.nodes.deltaMakeupGain, makeupLin);
}

function startPlayback(fromSec) {
  if (!state.analysis || !state.buffers.a) return;
  const ctx = ensureAudioContext();
  if (ctx.state === "suspended") {
    ctx.resume();
  }
  stopPlayback(false);

  const { startSec, endSec, dur } = getLoopBoundsSec();
  let offset = Number.isFinite(fromSec) ? fromSec : state.playheadSec;
  if (state.loopEnabled) {
    if (offset < startSec || offset >= endSec - 0.02) offset = startSec;
  } else if (offset >= dur - 0.02) {
    offset = 0;
  }

  const srcA = ctx.createBufferSource();
  const srcB = ctx.createBufferSource();
  const srcDelta = ctx.createBufferSource();
  srcA.buffer = state.buffers.a;
  srcB.buffer = state.buffers.b;
  srcDelta.buffer = state.buffers.delta;

  for (const s of [srcA, srcB, srcDelta]) {
    s.loop = state.loopEnabled;
    if (state.loopEnabled) {
      s.loopStart = startSec;
      s.loopEnd = endSec;
    }
  }

  const gainA = ctx.createGain();
  const gainB = ctx.createGain();
  const gainDelta = ctx.createGain();
  const deltaMakeupGain = ctx.createGain();

  // Safety soft-clipper (tanh) + brickwall DynamicsCompressorNode on Delta path ONLY
  const shaper = ctx.createWaveShaper();
  shaper.curve = state.tanhCurve;
  shaper.oversample = "2x";

  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -3.0;
  limiter.knee.value = 3.0;
  limiter.ratio.value = 20.0;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.08;

  srcA.connect(gainA);
  gainA.connect(ctx.destination);

  srcB.connect(gainB);
  gainB.connect(ctx.destination);

  srcDelta.connect(deltaMakeupGain);
  deltaMakeupGain.connect(shaper);
  shaper.connect(limiter);
  limiter.connect(gainDelta);
  gainDelta.connect(ctx.destination);

  state.nodes = {
    srcA,
    srcB,
    srcDelta,
    gainA,
    gainB,
    gainDelta,
    deltaMakeupGain,
    shaper,
    limiter,
  };

  applyAuditionGains(true);

  const when = ctx.currentTime + 0.015;
  srcA.start(when, offset);
  srcB.start(when, offset);
  srcDelta.start(when, offset);

  state.playStartCtxTime = when;
  state.playStartOffsetSec = offset;
  state.playheadSec = offset;
  state.isPlaying = true;
  els.playPauseBtn.textContent = "Pause";

  srcA.onended = () => {
    if (!state.loopEnabled && state.nodes && state.nodes.srcA === srcA) {
      stopPlayback(true);
    }
  };

  startPlayheadLoop();
}

function stopPlayback(resetToLoopStart = false) {
  if (state.rafId !== null) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  if (state.isPlaying) {
    state.playheadSec = getCurrentPlayheadSec();
  }
  if (state.nodes) {
    const { srcA, srcB, srcDelta } = state.nodes;
    for (const s of [srcA, srcB, srcDelta]) {
      try {
        s.onended = null;
        s.stop();
      } catch (_) {
        // already stopped
      }
      try {
        s.disconnect();
      } catch (_) {
        // ignore
      }
    }
    state.nodes = null;
  }
  state.isPlaying = false;
  if (resetToLoopStart) {
    const { startSec } = getLoopBoundsSec();
    state.playheadSec = state.loopEnabled ? startSec : 0;
  }
  if (els.playPauseBtn) els.playPauseBtn.textContent = "Play";
  updateTimeReadout();
  updatePlayheadLine();
}

function startPlayheadLoop() {
  if (state.rafId !== null) cancelAnimationFrame(state.rafId);
  const tick = () => {
    if (!state.isPlaying) return;
    state.playheadSec = getCurrentPlayheadSec();
    updateTimeReadout();
    updatePlayheadLine();
    state.rafId = requestAnimationFrame(tick);
  };
  state.rafId = requestAnimationFrame(tick);
}

function updateTimeReadout() {
  if (!state.analysis || !els.timeReadout) return;
  els.timeReadout.textContent = `${fmtTime(state.playheadSec)} / ${fmtTime(state.analysis.durationSec)}`;
  const pct =
    state.analysis.durationSec > 0
      ? Math.round((state.playheadSec / state.analysis.durationSec) * 100)
      : 0;
  els.timelineSvg.setAttribute("aria-valuenow", String(pct));
}

function renderAll() {
  const res = state.analysis;
  const align = state.alignment;
  if (!res) return;

  // Verdict box
  els.verdictLabel.textContent = res.verdictLabel;
  els.verdictCode.textContent = res.verdict.toUpperCase();
  els.verdictExplanation.textContent = res.verdictExplanation;

  // 6 Core metrics
  els.mRejection.textContent = `${res.rejectionRatioDb.toFixed(2)} dB`;
  els.mNullRms.textContent = `${res.nullDepthRmsDbfs.toFixed(2)} dBFS`;
  els.mLrRms.textContent = `L: ${res.leftRmsDbfs.toFixed(2)} / R: ${res.rightRmsDbfs.toFixed(2)} dBFS`;
  els.mNullPeak.textContent = `${res.nullDepthPeakDbfs.toFixed(2)} dBFS`;
  els.mRefRms.textContent = `Ref A RMS: ${res.aRmsDbfs.toFixed(2)} dBFS`;
  els.mOffset.textContent = `${fmtSignedInt(res.offsetSamples)} smp`;
  const subStr = align ? fmtSigned(align.subSampleOffsetSamples, 2) : "0.00";
  els.mOffsetMs.textContent = `${fmtSigned(res.offsetMs, 3)} ms (sub: ${subStr})`;
  els.mOptGain.textContent = `${fmtSigned(res.optimalTrimDb, 2)} dB`;
  els.mAppliedGain.textContent = `Applied B gain: ${fmtSigned(res.appliedTrimDb, 2)} dB`;

  if (align) {
    els.mCorr.textContent = `r = ${align.correlation.toFixed(4)}`;
    els.mPolDetect.textContent = align.polarityInverted
      ? "Polarity: INVERTED (180 deg)"
      : "Polarity: normal (0 deg)";
  }

  // Inverted polarity notice
  if (align && align.polarityInverted && state.polarityFlip) {
    els.polarityWarning.hidden = false;
  } else {
    els.polarityWarning.hidden = true;
  }

  // Audition buttons & subtitles
  els.modeASub.textContent = state.trackA ? state.trackA.name : "File A";
  els.modeBSub.textContent = state.trackB
    ? `${state.trackB.name} (${fmtSigned(res.appliedTrimDb, 2)} dB)`
    : "File B";
  els.modeDeltaSub.textContent = `${res.polarityFlip ? "A - B" : "A + B"} residual | ${res.nullDepthRmsDbfs.toFixed(1)} dBFS RMS`;

  for (const btn of [els.modeABtn, els.modeBBtn, els.modeDeltaBtn]) {
    btn.setAttribute("aria-pressed", String(btn.dataset.mode === state.activeMode));
  }

  // Delta makeup buttons
  for (const btn of els.makeupGroup.querySelectorAll("[data-makeup]")) {
    const val = Number(btn.dataset.makeup);
    btn.setAttribute("aria-pressed", String(val === state.deltaMakeupDb));
  }
  if (state.deltaMakeupDb > 0) {
    els.safetyTag.textContent = `SAFE LIMITER ACTIVE (+${state.deltaMakeupDb} dB Delta only)`;
    els.safetyTag.classList.add("is-active");
  } else {
    els.safetyTag.textContent = "Safe soft-limiter ready (Delta path only)";
    els.safetyTag.classList.remove("is-active");
  }

  // Alignment & gain calibration controls
  els.overlapInfo.textContent = `Overlap: ${res.overlapFrames.toLocaleString()} frames (${res.durationSec.toFixed(2)} s at ${res.sampleRate} Hz)`;
  els.autoAlignBtn.setAttribute("aria-pressed", String(state.autoAlign));
  els.autoAlignBtn.textContent = `Auto-Align: ${state.autoAlign ? "ON" : "OFF"}`;
  if (align) {
    els.autoAlignDetail.textContent = `Detected: ${fmtSignedInt(align.offsetSamples)} samples (${fmtSigned(align.offsetMs, 3)} ms, sub-sample ${fmtSigned(align.subSampleOffsetSamples, 2)})`;
  }
  els.offsetInput.value = String(res.offsetSamples);

  els.autoGainBtn.setAttribute("aria-pressed", String(state.autoGain));
  els.autoGainBtn.textContent = `Auto-Match: ${state.autoGain ? "ON" : "OFF"}`;
  els.autoGainDetail.textContent = `Optimal scalar trim: ${fmtSigned(res.optimalTrimDb, 2)} dB (File B is ${fmtSigned(res.levelDiffDb, 2)} dB vs. A)`;
  els.trimInput.value = state.manualTrimDb.toFixed(2);
  els.trimSlider.value = String(Math.max(-6, Math.min(6, state.manualTrimDb)));
  els.trimSliderReadout.textContent = `${fmtSigned(state.manualTrimDb, 2)} dB`;

  els.pol180Btn.setAttribute("aria-pressed", String(state.polarityFlip));
  els.pol0Btn.setAttribute("aria-pressed", String(!state.polarityFlip));

  // Loop controls
  els.loopToggleBtn.setAttribute("aria-pressed", String(state.loopEnabled));
  els.loopToggleBtn.textContent = `Loop: ${state.loopEnabled ? "ON" : "OFF"}`;
  const { startSec, endSec } = getLoopBoundsSec();
  els.loopStartSlider.value = String(Math.round(state.loopStartFrac * 1000));
  els.loopEndSlider.value = String(Math.round(state.loopEndFrac * 1000));
  els.loopStartLabel.textContent = fmtTime(startSec);
  els.loopEndLabel.textContent = fmtTime(endSec);

  renderTimelineSvg();
  renderBandsSvgAndTable();
  updateTimeReadout();
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function renderTimelineSvg() {
  const res = state.analysis;
  const svg = els.timelineSvg;
  svg.innerHTML = "";
  if (!res || !res.timeline.length) return;

  const W = 820;
  const H = 128;
  const padL = 8;
  const padR = 8;
  const padT = 14;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const midY = padT + plotH / 2;

  // Loop shaded region
  const loopX1 = padL + state.loopStartFrac * plotW;
  const loopX2 = padL + state.loopEndFrac * plotW;
  if (state.loopEnabled) {
    svg.appendChild(
      svgEl("rect", {
        x: loopX1,
        y: padT,
        width: Math.max(0, loopX2 - loopX1),
        height: plotH,
        fill: "#f2f2f2",
      })
    );
  }

  // Center baseline & frame ticks
  svg.appendChild(
    svgEl("line", {
      x1: padL,
      y1: midY,
      x2: W - padR,
      y2: midY,
      stroke: "#d4d4d4",
      "stroke-width": "1",
    })
  );

  // Normalize A peaks to plot half-height; scale Delta relative to A (or boost visually when quiet)
  let maxA = 0.001;
  let maxDelta = 0;
  for (const b of res.timeline) {
    if (b.aPeakLinear > maxA) maxA = b.aPeakLinear;
    if (b.deltaRmsLinear > maxDelta) maxDelta = b.deltaRmsLinear;
  }

  // Visual boost for subtle deltas so engineers can still see where quiet residual spikes occur
  let deltaVisualGain = 1;
  if (maxDelta > 1e-6 && maxDelta < maxA * 0.25) {
    deltaVisualGain = Math.min(16, (maxA * 0.65) / maxDelta);
  }
  if (deltaVisualGain > 1.05) {
    const boostDb = 20 * Math.log10(deltaVisualGain);
    els.timelineHint.textContent = `Click/drag to scrub. Delta plot visually magnified +${boostDb.toFixed(0)} dB for readability.`;
  } else {
    els.timelineHint.textContent = "Click or drag timeline to scrub.";
  }

  const buckets = res.timeline;
  const barStep = plotW / buckets.length;
  const barW = Math.max(1.2, barStep - 0.8);

  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i];
    const x = padL + i * barStep;

    // Track A envelope (muted monochrome gray)
    const hA = Math.min(plotH / 2 - 2, (b.aPeakLinear / maxA) * (plotH / 2 - 2));
    if (hA > 0.5) {
      svg.appendChild(
        svgEl("rect", {
          x: x.toFixed(2),
          y: (midY - hA).toFixed(2),
          width: barW.toFixed(2),
          height: (hA * 2).toFixed(2),
          fill: "#cccccc",
        })
      );
    }

    // Delta residual energy spikes (stark #000000 ink)
    const scaledDelta = (b.deltaRmsLinear * deltaVisualGain) / maxA;
    const hD = Math.min(plotH / 2 - 2, scaledDelta * (plotH / 2 - 2));
    if (hD > 0.5 && b.deltaRmsDbfs > -143.5) {
      svg.appendChild(
        svgEl("rect", {
          x: x.toFixed(2),
          y: (midY - hD).toFixed(2),
          width: barW.toFixed(2),
          height: (hD * 2).toFixed(2),
          fill: "#000000",
        })
      );
    }
  }

  // Loop In / Out dashed boundary markers
  if (state.loopEnabled) {
    for (const lx of [loopX1, loopX2]) {
      svg.appendChild(
        svgEl("line", {
          x1: lx.toFixed(2),
          y1: padT,
          x2: lx.toFixed(2),
          y2: padT + plotH,
          stroke: "#000000",
          "stroke-width": "1",
          "stroke-dasharray": "3 3",
        })
      );
    }
  }

  // Time axis labels (5 ticks)
  const ticks = 5;
  for (let t = 0; t <= ticks; t++) {
    const frac = t / ticks;
    const tx = padL + frac * plotW;
    const anchor = t === 0 ? "start" : t === ticks ? "end" : "middle";
    const lbl = svgEl("text", {
      x: tx.toFixed(1),
      y: H - 5,
      fill: "#525252",
      "font-family": "IBM Plex Mono, monospace",
      "font-size": "10",
      "text-anchor": anchor,
    });
    lbl.textContent = fmtTime(frac * res.durationSec);
    svg.appendChild(lbl);
  }

  // Playhead line
  const playhead = svgEl("line", {
    id: "playhead-line",
    x1: padL,
    y1: 2,
    x2: padL,
    y2: padT + plotH,
    stroke: "#000000",
    "stroke-width": "2",
  });
  svg.appendChild(playhead);
  updatePlayheadLine();
}

function updatePlayheadLine() {
  const line = document.getElementById("playhead-line");
  if (!line || !state.analysis) return;
  const dur = state.analysis.durationSec || 1;
  const frac = Math.max(0, Math.min(1, state.playheadSec / dur));
  const x = 8 + frac * (820 - 16);
  line.setAttribute("x1", x.toFixed(2));
  line.setAttribute("x2", x.toFixed(2));
}

function renderBandsSvgAndTable() {
  const res = state.analysis;
  if (!res) return;

  const svg = els.bandsSvg;
  svg.innerHTML = "";
  els.bandsTbody.innerHTML = "";

  const bands = res.bands;
  const W = 820;
  const H = 216;
  const padL = 44;
  const padR = 16;
  const padT = 22;
  const padB = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  // Horizontal dashed gridlines at 0, 25, 50, 75, 100%
  for (const pct of [0, 25, 50, 75, 100]) {
    const y = padT + plotH * (1 - pct / 100);
    svg.appendChild(
      svgEl("line", {
        x1: padL,
        y1: y.toFixed(1),
        x2: W - padR,
        y2: y.toFixed(1),
        stroke: pct === 0 ? "#000000" : "#d4d4d4",
        "stroke-width": "1",
        ...(pct > 0 ? { "stroke-dasharray": "3 3" } : {}),
      })
    );
    const lbl = svgEl("text", {
      x: padL - 6,
      y: (y + 3).toFixed(1),
      fill: "#525252",
      "font-family": "IBM Plex Mono, monospace",
      "font-size": "10",
      "text-anchor": "end",
    });
    lbl.textContent = `${pct}%`;
    svg.appendChild(lbl);
  }

  let dominantBand = null;
  for (const b of bands) {
    if (!dominantBand || b.shareOfDeltaPct > dominantBand.shareOfDeltaPct) {
      dominantBand = b;
    }
  }

  if (res.verdict === "bit-identical") {
    els.dominantBandNote.textContent = "Bit-identical null: zero spectral residual across all 7 bands.";
  } else if (dominantBand && dominantBand.shareOfDeltaPct > 0) {
    els.dominantBandNote.textContent = `Largest delta concentration: ${dominantBand.label} (${dominantBand.rangeLabel}) with ${dominantBand.shareOfDeltaPct.toFixed(1)}% of total residual energy.`;
  }

  const colW = plotW / bands.length;
  const barW = Math.min(58, colW * 0.56);

  for (let i = 0; i < bands.length; i++) {
    const b = bands[i];
    const cx = padL + i * colW + colW / 2;
    const pct = Math.max(0, Math.min(100, b.shareOfDeltaPct));
    const h = (pct / 100) * plotH;
    const y = padT + plotH - h;
    const isDom = dominantBand && dominantBand.id === b.id && pct > 0;

    // Bar
    if (h > 0.5) {
      svg.appendChild(
        svgEl("rect", {
          x: (cx - barW / 2).toFixed(1),
          y: y.toFixed(1),
          width: barW.toFixed(1),
          height: h.toFixed(1),
          fill: isDom ? "#000000" : "#525252",
          stroke: "#000000",
          "stroke-width": "1",
        })
      );
    } else {
      svg.appendChild(
        svgEl("line", {
          x1: (cx - barW / 2).toFixed(1),
          y1: (padT + plotH - 0.5).toFixed(1),
          x2: (cx + barW / 2).toFixed(1),
          y2: (padT + plotH - 0.5).toFixed(1),
          stroke: "#000000",
          "stroke-width": "1",
        })
      );
    }

    // Percentage above bar
    const pctTxt = svgEl("text", {
      x: cx.toFixed(1),
      y: Math.max(12, y - 5).toFixed(1),
      fill: "#000000",
      "font-family": "IBM Plex Mono, monospace",
      "font-size": "11",
      "font-weight": isDom ? "600" : "400",
      "text-anchor": "middle",
    });
    pctTxt.textContent = `${pct.toFixed(1)}%`;
    svg.appendChild(pctTxt);

    // Band label
    const nameTxt = svgEl("text", {
      x: cx.toFixed(1),
      y: padT + plotH + 16,
      fill: "#000000",
      "font-family": "Hanken Grotesk, sans-serif",
      "font-size": "12",
      "font-weight": "600",
      "text-anchor": "middle",
    });
    nameTxt.textContent = b.label;
    svg.appendChild(nameTxt);

    // Range label
    const rangeTxt = svgEl("text", {
      x: cx.toFixed(1),
      y: padT + plotH + 30,
      fill: "#525252",
      "font-family": "IBM Plex Mono, monospace",
      "font-size": "10",
      "text-anchor": "middle",
    });
    rangeTxt.textContent = b.rangeLabel;
    svg.appendChild(rangeTxt);

    // Delta vs A dB readout
    const relTxt = svgEl("text", {
      x: cx.toFixed(1),
      y: padT + plotH + 44,
      fill: "#525252",
      "font-family": "IBM Plex Mono, monospace",
      "font-size": "10",
      "text-anchor": "middle",
    });
    relTxt.textContent = `${b.deltaVsADb.toFixed(1)} dB`;
    svg.appendChild(relTxt);

    // Table row
    const tr = document.createElement("tr");
    if (isDom) tr.className = "row-dominant";
    tr.innerHTML = `
      <td>${b.label}</td>
      <td class="num">${b.rangeLabel}</td>
      <td class="num">${b.aDb.toFixed(1)} dBFS</td>
      <td class="num">${b.deltaDb.toFixed(1)} dBFS</td>
      <td class="num">${b.deltaVsADb.toFixed(1)} dB</td>
      <td class="num">${b.shareOfDeltaPct.toFixed(1)}%</td>
    `;
    els.bandsTbody.appendChild(tr);
  }
}

async function loadDemo(scenario) {
  clearError();
  clearNotice();
  els.loadStatus.textContent = `Synthesizing ${scenario.title}...`;
  state.trackA = scenario.trackA;
  state.trackB = scenario.trackB;
  updateSlotCard("a");
  updateSlotCard("b");
  await runFullAlignmentAndAnalysis();
  els.loadStatus.textContent = `Loaded ${scenario.title}. Press Space to play or 1 / 2 / 3 to switch A / B / Delta Only.`;
}

function scrubToClientX(clientX) {
  if (!state.analysis) return;
  const rect = els.timelineSvg.getBoundingClientRect();
  if (rect.width <= 0) return;
  const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const targetSec = frac * state.analysis.durationSec;
  state.playheadSec = targetSec;
  updateTimeReadout();
  updatePlayheadLine();
  if (state.isPlaying) {
    startPlayback(targetSec);
  }
}

function exportDeltaWav() {
  const res = state.analysis;
  if (!res) return;
  const wavBuffer = encodeWav(res.deltaChannels, res.sampleRate, { bitDepth: 24 });
  const blob = new Blob([wavBuffer], { type: "audio/wav" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "delta-residual.wav";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function copyReport() {
  const res = state.analysis;
  if (!res) return;
  const text = formatNullReport(res, {
    nameA: state.trackA?.name,
    nameB: state.trackB?.name,
    alignment: state.alignment,
  });
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  const orig = els.copyReportBtn.textContent;
  els.copyReportBtn.textContent = "Copied report";
  setTimeout(() => {
    els.copyReportBtn.textContent = orig;
  }, 1800);
}

function wireDropZone(box, input, slot) {
  box.addEventListener("click", (e) => {
    if (e.target.closest(".slot-clear-btn")) return;
    input.click();
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener("change", () => {
    if (input.files && input.files.length > 0) {
      handleFilesForSlot(slot, input.files);
      input.value = "";
    }
  });
  box.addEventListener("dragover", (e) => {
    e.preventDefault();
    box.classList.add("is-dragover");
  });
  box.addEventListener("dragleave", () => {
    box.classList.remove("is-dragover");
  });
  box.addEventListener("drop", (e) => {
    e.preventDefault();
    box.classList.remove("is-dragover");
    if (e.dataTransfer?.files?.length) {
      handleFilesForSlot(slot, e.dataTransfer.files);
    }
  });
}

function init() {
  const ids = [
    "drop-a", "drop-b", "input-a", "input-b",
    "state-a", "state-b", "name-a", "name-b", "meta-a", "meta-b",
    "clear-a-btn", "clear-b-btn", "clear-all-btn",
    "demo-rev-btn", "demo-lossy-btn", "load-status",
    "app-error", "app-error-text", "app-notice", "app-notice-title", "app-notice-text",
    "workbench", "verdict-label", "verdict-code", "verdict-explanation",
    "m-rejection", "m-null-rms", "m-lr-rms", "m-null-peak", "m-ref-rms",
    "m-offset", "m-offset-ms", "m-opt-gain", "m-applied-gain", "m-corr", "m-pol-detect",
    "polarity-warning", "fix-polarity-btn",
    "mode-a-btn", "mode-b-btn", "mode-delta-btn",
    "mode-a-sub", "mode-b-sub", "mode-delta-sub",
    "makeup-group", "safety-tag",
    "timeline-svg", "timeline-hint",
    "loop-toggle-btn", "loop-start-slider", "loop-end-slider",
    "loop-start-label", "loop-end-label", "loop-reset-btn",
    "play-pause-btn", "restart-btn", "time-readout",
    "overlap-info", "auto-align-btn", "auto-align-detail", "offset-input", "offset-snap-btn",
    "auto-gain-btn", "auto-gain-detail", "trim-input", "trim-zero-btn", "trim-slider", "trim-slider-readout",
    "pol-180-btn", "pol-0-btn",
    "dominant-band-note", "bands-svg", "bands-tbody",
    "export-wav-btn", "copy-report-btn",
  ];
  for (const id of ids) {
    const camel = id.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
    els[camel] = $(id);
  }

  wireDropZone(els.dropA, els.inputA, "a");
  wireDropZone(els.dropB, els.inputB, "b");

  els.clearABtn.addEventListener("click", (e) => {
    e.stopPropagation();
    stopPlayback(true);
    state.trackA = null;
    state.analysis = null;
    updateSlotCard("a");
    els.workbench.hidden = true;
    clearNotice();
  });

  els.clearBBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    stopPlayback(true);
    state.trackB = null;
    state.resampledBChannels = null;
    state.analysis = null;
    updateSlotCard("b");
    els.workbench.hidden = true;
    clearNotice();
  });

  els.clearAllBtn.addEventListener("click", () => {
    stopPlayback(true);
    state.trackA = null;
    state.trackB = null;
    state.resampledBChannels = null;
    state.alignment = null;
    state.analysis = null;
    updateSlotCard("a");
    updateSlotCard("b");
    els.workbench.hidden = true;
    clearError();
    clearNotice();
    els.loadStatus.textContent = "Drop 2 local files (or drop a pair at once onto either box).";
  });

  els.demoRevBtn.addEventListener("click", () => {
    loadDemo(generateMixRevisionDemo(44100));
  });

  els.demoLossyBtn.addEventListener("click", () => {
    loadDemo(generateLossyCodecDemo(44100));
  });

  // 3-Way Audition buttons
  for (const btn of [els.modeABtn, els.modeBBtn, els.modeDeltaBtn]) {
    btn.addEventListener("click", () => {
      state.activeMode = btn.dataset.mode;
      applyAuditionGains(false);
      renderAll();
    });
  }

  // Delta makeup selector
  els.makeupGroup.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-makeup]");
    if (!btn) return;
    state.deltaMakeupDb = Number(btn.dataset.makeup);
    applyAuditionGains(false);
    renderAll();
  });

  // Transport
  els.playPauseBtn.addEventListener("click", () => {
    if (state.isPlaying) {
      stopPlayback(false);
    } else {
      startPlayback(state.playheadSec);
    }
  });

  els.restartBtn.addEventListener("click", () => {
    const { startSec } = getLoopBoundsSec();
    const target = state.loopEnabled ? startSec : 0;
    state.playheadSec = target;
    updateTimeReadout();
    updatePlayheadLine();
    if (state.isPlaying) startPlayback(target);
  });

  // Loop controls
  els.loopToggleBtn.addEventListener("click", () => {
    state.loopEnabled = !state.loopEnabled;
    renderAll();
    if (state.isPlaying) startPlayback(state.playheadSec);
  });

  els.loopStartSlider.addEventListener("input", () => {
    const v = Number(els.loopStartSlider.value) / 1000;
    state.loopStartFrac = Math.min(v, state.loopEndFrac - 0.02);
    renderAll();
    if (state.isPlaying) startPlayback(Math.max(state.playheadSec, getLoopBoundsSec().startSec));
  });

  els.loopEndSlider.addEventListener("input", () => {
    const v = Number(els.loopEndSlider.value) / 1000;
    state.loopEndFrac = Math.max(v, state.loopStartFrac + 0.02);
    renderAll();
    if (state.isPlaying) startPlayback(Math.min(state.playheadSec, getLoopBoundsSec().endSec - 0.05));
  });

  els.loopResetBtn.addEventListener("click", () => {
    state.loopStartFrac = 0;
    state.loopEndFrac = 1;
    renderAll();
    if (state.isPlaying) startPlayback(state.playheadSec);
  });

  // Timeline scrubbing
  els.timelineSvg.addEventListener("pointerdown", (e) => {
    state.isScrubbing = true;
    els.timelineSvg.setPointerCapture(e.pointerId);
    scrubToClientX(e.clientX);
  });
  els.timelineSvg.addEventListener("pointermove", (e) => {
    if (state.isScrubbing) scrubToClientX(e.clientX);
  });
  els.timelineSvg.addEventListener("pointerup", () => {
    state.isScrubbing = false;
  });

  // Offset calibration
  els.autoAlignBtn.addEventListener("click", () => {
    state.autoAlign = !state.autoAlign;
    if (state.autoAlign && state.alignment) {
      state.manualOffsetSamples = state.alignment.offsetSamples;
    }
    recomputeNullAndRender();
  });

  els.offsetSnapBtn.addEventListener("click", () => {
    state.autoAlign = true;
    if (state.alignment) state.manualOffsetSamples = state.alignment.offsetSamples;
    recomputeNullAndRender();
  });

  els.offsetInput.addEventListener("change", () => {
    const val = Math.round(Number(els.offsetInput.value) || 0);
    state.autoAlign = false;
    state.manualOffsetSamples = val;
    recomputeNullAndRender();
  });

  for (const btn of document.querySelectorAll("[data-nudge]")) {
    btn.addEventListener("click", () => {
      const delta = Number(btn.dataset.nudge);
      const cur = getEffectiveOffsetSamples();
      state.autoAlign = false;
      state.manualOffsetSamples = cur + delta;
      recomputeNullAndRender();
    });
  }

  // Gain calibration
  els.autoGainBtn.addEventListener("click", () => {
    state.autoGain = !state.autoGain;
    recomputeNullAndRender();
  });

  els.trimZeroBtn.addEventListener("click", () => {
    state.manualTrimDb = 0;
    recomputeNullAndRender();
  });

  els.trimInput.addEventListener("change", () => {
    const val = Math.max(-24, Math.min(24, Number(els.trimInput.value) || 0));
    state.manualTrimDb = Math.round(val * 100) / 100;
    recomputeNullAndRender();
  });

  els.trimSlider.addEventListener("input", () => {
    state.manualTrimDb = Math.round(Number(els.trimSlider.value) * 100) / 100;
    recomputeNullAndRender();
  });

  for (const btn of document.querySelectorAll("[data-trim]")) {
    btn.addEventListener("click", () => {
      const delta = Number(btn.dataset.trim);
      state.manualTrimDb = Math.round((state.manualTrimDb + delta) * 100) / 100;
      recomputeNullAndRender();
    });
  }

  // Polarity mode
  els.pol180Btn.addEventListener("click", () => {
    state.polarityFlip = true;
    recomputeNullAndRender();
  });
  els.pol0Btn.addEventListener("click", () => {
    state.polarityFlip = false;
    recomputeNullAndRender();
  });
  els.fixPolarityBtn.addEventListener("click", () => {
    state.polarityFlip = false;
    recomputeNullAndRender();
  });

  // Exports
  els.exportWavBtn.addEventListener("click", exportDeltaWav);
  els.copyReportBtn.addEventListener("click", copyReport);

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (!state.analysis) return;
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

    if (e.key === "1") {
      state.activeMode = "a";
      applyAuditionGains(false);
      renderAll();
    } else if (e.key === "2") {
      state.activeMode = "b";
      applyAuditionGains(false);
      renderAll();
    } else if (e.key === "3") {
      state.activeMode = "delta";
      applyAuditionGains(false);
      renderAll();
    } else if (e.code === "Space") {
      e.preventDefault();
      if (state.isPlaying) stopPlayback(false);
      else startPlayback(state.playheadSec);
    } else if (e.key === "l" || e.key === "L") {
      state.loopEnabled = !state.loopEnabled;
      renderAll();
      if (state.isPlaying) startPlayback(state.playheadSec);
    }
  });
}

document.addEventListener("DOMContentLoaded", init);
