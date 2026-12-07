/**
 * Deterministic 2-scenario synthetic audio generator for Null & Delta Lab.
 * Zero external audio assets required; runs identically in Browser and Node.js.
 *
 * Scenarios:
 *   1. Mix Rev 1 vs. Rev 2 Demo:
 *      4-second 120 BPM musical stereo groove where Rev 2 has a +1.8 dB presence
 *      shelf/bell at 3.5 kHz, +24.0 ms head-silence shift (+1,058 samples at 44.1 kHz),
 *      a bar-2 chorus snare + lead vocal lift, and a -0.60 dB master fader trim.
 *   2. Master WAV vs. Simulated Low-Bitrate Lossy Artifacts Demo:
 *      Same 4-second stereo master vs. a simulated 128 kbps MP3 export with
 *      +1,152 samples encoder priming delay, steep 15.5 kHz low-pass cutoff,
 *      and high-frequency transient pre-echo + cymbal quantization smear.
 */

import { fft, ifft, nextPow2 } from "./fft.js";

function createPrng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Applies a standard Audio EQ Cookbook biquad filter in-place on a copy of `input`.
 */
function applyBiquad(input, b0, b1, b2, a0, a1, a2) {
  const out = new Float32Array(input.length);
  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;

  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i];
    const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

function peakingEq(input, sampleRate, freqHz, q, gainDb) {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * freqHz) / sampleRate;
  const alpha = Math.sin(w0) / (2 * q);
  const cosW0 = Math.cos(w0);
  return applyBiquad(
    input,
    1 + alpha * A,
    -2 * cosW0,
    1 - alpha * A,
    1 + alpha / A,
    -2 * cosW0,
    1 - alpha / A
  );
}

function zeroPhaseLowPass(input, sampleRate, cutoffHz, transitionHz = 1200) {
  const n = nextPow2(input.length);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < input.length; i++) re[i] = input[i];
  fft(re, im);

  const half = n >> 1;
  const binHz = sampleRate / n;
  const loHz = Math.max(0, cutoffHz - transitionHz * 0.5);
  const hiHz = cutoffHz + transitionHz * 0.5;

  for (let k = 0; k <= half; k++) {
    const f = k * binHz;
    let gain = 1;
    if (f >= hiHz) {
      gain = 0;
    } else if (f > loHz) {
      const t = (f - loHz) / (hiHz - loHz);
      gain = 0.5 * (1 + Math.cos(Math.PI * t));
    }
    re[k] *= gain;
    im[k] *= gain;
    if (k > 0 && k < half) {
      re[n - k] *= gain;
      im[n - k] *= gain;
    }
  }

  ifft(re, im);
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) out[i] = re[i];
  return out;
}

function highPassButterworth(input, sampleRate, cutoffHz, q = Math.SQRT1_2) {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  return applyBiquad(
    input,
    (1 + cosW0) / 2,
    -(1 + cosW0),
    (1 + cosW0) / 2,
    1 + alpha,
    -2 * cosW0,
    1 - alpha
  );
}

function bandPass(input, sampleRate, centerHz, q) {
  const w0 = (2 * Math.PI * centerHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  return applyBiquad(input, alpha, 0, -alpha, 1 + alpha, -2 * cosW0, 1 - alpha);
}

/**
 * Generates separated stereo stems for a 4-second 120 BPM indie rock groove:
 * kick, bass, stereo guitar chord, snare, cymbals/hi-hat, and bar-2 lead vocal synth.
 */
function synthesizeGrooveStems(sampleRate = 44100, durationSec = 4.0) {
  const numFrames = Math.round(sampleRate * durationSec);
  const rand = createPrng(0x7a9e7001);

  const bedL = new Float32Array(numFrames);
  const bedR = new Float32Array(numFrames);
  const snareL = new Float32Array(numFrames);
  const snareR = new Float32Array(numFrames);
  const leadL = new Float32Array(numFrames);
  const leadR = new Float32Array(numFrames);
  const hatL = new Float32Array(numFrames);
  const hatR = new Float32Array(numFrames);

  const beatSec = 0.5; // 120 BPM

  // 1. Kick drum (beats 0, 2, 3.5, 4, 6, 7.5)
  const kickBeats = [0, 2, 3.5, 4, 6, 7.5];
  for (const beat of kickBeats) {
    const start = Math.round(beat * beatSec * sampleRate);
    const hitLen = Math.min(Math.round(0.28 * sampleRate), numFrames - start);
    let phase = 0;
    for (let i = 0; i < hitLen; i++) {
      const t = i / sampleRate;
      const freq = 46 + 104 * Math.exp(-t * 32);
      phase += (2 * Math.PI * freq) / sampleRate;
      const env = Math.exp(-t * 11) * Math.min(1, i / 40);
      const click = Math.exp(-t * 280) * Math.sin(2 * Math.PI * 1900 * t) * 0.25;
      const sample = (Math.sin(phase) * env + click) * 0.42;
      bedL[start + i] += sample;
      bedR[start + i] += sample;
    }
  }

  // 2. Electric bass (A1 -> G1 -> F1 -> G1 groove)
  const bassNotes = [
    { startBeat: 0.0, durBeats: 2.0, freq: 55.0 },
    { startBeat: 2.0, durBeats: 2.0, freq: 49.0 },
    { startBeat: 4.0, durBeats: 2.0, freq: 43.65 },
    { startBeat: 6.0, durBeats: 2.0, freq: 49.0 },
  ];
  for (const note of bassNotes) {
    const start = Math.round(note.startBeat * beatSec * sampleRate);
    const len = Math.min(Math.round(note.durBeats * beatSec * sampleRate), numFrames - start);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      const env = Math.min(1, t / 0.015) * Math.exp(-t * 1.6);
      const w = 2 * Math.PI * note.freq * t;
      const s =
        (Math.sin(w) * 0.72 + Math.sin(2 * w) * 0.28 + Math.sin(3 * w) * 0.11) * env * 0.22;
      bedL[start + i] += s;
      bedR[start + i] += s;
    }
  }

  // 3. Stereo strummed indie guitar chords (8th-note strums, slightly detuned L/R)
  const chordRoots = [
    [220.0, 261.63, 329.63, 440.0], // Am
    [196.0, 246.94, 293.66, 392.0], // G
    [174.61, 220.0, 261.63, 349.23], // F
    [196.0, 246.94, 293.66, 392.0], // G
  ];
  for (let barHalf = 0; barHalf < 4; barHalf++) {
    const chord = chordRoots[barHalf];
    for (let strum = 0; strum < 4; strum++) {
      const beat = barHalf * 2 + strum * 0.5;
      const start = Math.round(beat * beatSec * sampleRate);
      const len = Math.min(Math.round(0.48 * sampleRate), numFrames - start);
      const accent = strum === 0 ? 1.0 : 0.65;
      for (let i = 0; i < len; i++) {
        const t = i / sampleRate;
        const env = Math.min(1, t / 0.008) * Math.exp(-t * 4.2) * accent;
        let l = 0;
        let r = 0;
        for (let n = 0; n < chord.length; n++) {
          const fL = chord[n] * (1 - 0.0018);
          const fR = chord[n] * (1 + 0.0019);
          l += Math.sin(2 * Math.PI * fL * t) * 0.6 + Math.sin(4 * Math.PI * fL * t) * 0.28;
          r += Math.sin(2 * Math.PI * fR * t) * 0.6 + Math.sin(4 * Math.PI * fR * t) * 0.28;
        }
        bedL[start + i] += l * env * 0.055;
        bedR[start + i] += r * env * 0.055;
      }
    }
  }

  // 4. Snare drum on beats 1, 3, 5, 7 (backbeats)
  const snareBeats = [1, 3, 5, 7];
  const rawSnareNoise = new Float32Array(numFrames);
  for (const beat of snareBeats) {
    const start = Math.round(beat * beatSec * sampleRate);
    const len = Math.min(Math.round(0.22 * sampleRate), numFrames - start);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      const bodyEnv = Math.exp(-t * 24) * Math.min(1, i / 16);
      const body = Math.sin(2 * Math.PI * (192 + 35 * Math.exp(-t * 50)) * t) * bodyEnv * 0.26;
      const noiseEnv = Math.exp(-t * 16) * Math.min(1, i / 12);
      const noise = (rand() * 2 - 1) * noiseEnv * 0.34;
      rawSnareNoise[start + i] += noise;
      snareL[start + i] += body;
      snareR[start + i] += body;
    }
  }
  const filteredSnareSnap = bandPass(rawSnareNoise, sampleRate, 2400, 0.75);
  for (let i = 0; i < numFrames; i++) {
    snareL[i] += filteredSnareSnap[i] * 0.92;
    snareR[i] += filteredSnareSnap[i] * 0.98;
  }

  // 5. Crisp stereo hi-hats & cymbals (rich 6-18 kHz energy for lossy codec audit)
  const rawHatL = new Float32Array(numFrames);
  const rawHatR = new Float32Array(numFrames);
  for (let eighth = 0; eighth < 16; eighth++) {
    const start = Math.round(eighth * 0.25 * sampleRate);
    const isCrash = eighth === 0 || eighth === 8;
    const len = Math.min(Math.round((isCrash ? 0.55 : 0.11) * sampleRate), numFrames - start);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      const decay = isCrash ? 6.5 : 36.0;
      const env = Math.min(1, i / 10) * Math.exp(-t * decay);
      const metallic =
        Math.sin(2 * Math.PI * 6840 * t) * 0.18 +
        Math.sin(2 * Math.PI * 9720 * t) * 0.18 +
        Math.sin(2 * Math.PI * 13450 * t) * 0.16 +
        Math.sin(2 * Math.PI * 16800 * t) * 0.15;
      const nL = (rand() * 2 - 1) * 0.55 + metallic;
      const nR = (rand() * 2 - 1) * 0.55 + metallic * 0.95;
      const amp = isCrash ? 0.22 : eighth % 2 === 0 ? 0.15 : 0.1;
      rawHatL[start + i] += nL * env * amp;
      rawHatR[start + i] += nR * env * amp;
    }
  }
  const hpHatL = highPassButterworth(rawHatL, sampleRate, 5800, 0.7);
  const hpHatR = highPassButterworth(rawHatR, sampleRate, 5800, 0.7);
  for (let i = 0; i < numFrames; i++) {
    hatL[i] = hpHatL[i];
    hatR[i] = hpHatR[i];
  }

  // 6. Vocal / melody lead entering in Bar 2 (seconds 2.0-3.9) with 2-4 kHz formants
  const leadNotes = [
    { startSec: 2.0, durSec: 0.48, freq: 440.0 },
    { startSec: 2.5, durSec: 0.48, freq: 523.25 },
    { startSec: 3.0, durSec: 0.45, freq: 587.33 },
    { startSec: 3.48, durSec: 0.46, freq: 493.88 },
  ];
  for (const note of leadNotes) {
    const start = Math.round(note.startSec * sampleRate);
    const len = Math.min(Math.round(note.durSec * sampleRate), numFrames - start);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      const env = Math.min(1, t / 0.025) * Math.min(1, (note.durSec - t) / 0.04);
      const vib = 1 + 0.005 * Math.sin(2 * Math.PI * 5.2 * t);
      const f = note.freq * vib;
      const s =
        (Math.sin(2 * Math.PI * f * t) * 0.5 +
          Math.sin(2 * Math.PI * 2 * f * t) * 0.32 +
          Math.sin(2 * Math.PI * 3 * f * t) * 0.22 +
          Math.sin(2 * Math.PI * 5 * f * t) * 0.14 +
          Math.sin(2 * Math.PI * 7 * f * t) * 0.08) *
        env *
        0.13;
      leadL[start + i] += s * 0.96;
      leadR[start + i] += s * 1.04;
    }
  }

  // Gentle edge fade-out on last 25 ms so loops click cleanly
  const fadeLen = Math.round(0.025 * sampleRate);
  const allStems = [bedL, bedR, snareL, snareR, leadL, leadR, hatL, hatR];
  for (const ch of allStems) {
    for (let i = 0; i < fadeLen; i++) {
      ch[numFrames - 1 - i] *= i / fadeLen;
    }
  }

  return { sampleRate, numFrames, bedL, bedR, snareL, snareR, leadL, leadR, hatL, hatR };
}

function prependSilence(channels, padSamples) {
  if (padSamples <= 0) return channels;
  return channels.map((ch) => {
    const out = new Float32Array(ch.length + padSamples);
    out.set(ch, padSamples);
    return out;
  });
}

/**
 * Scenario 1: Mix Rev 1 vs. Rev 2 Demo.
 * Rev 2 has +1.8 dB presence boost at 3.5 kHz, +24.0 ms head-silence shift,
 * a Bar 2 (chorus) snare & vocal lead lift, and a -0.60 dB master fader trim.
 *
 * @param {number} [sampleRate=44100]
 */
export function generateMixRevisionDemo(sampleRate = 44100) {
  const stems = synthesizeGrooveStems(sampleRate, 4.0);
  const { numFrames, bedL, bedR, snareL, snareR, leadL, leadR, hatL, hatR } = stems;

  const rev1L = new Float32Array(numFrames);
  const rev1R = new Float32Array(numFrames);
  const rev2PreEqL = new Float32Array(numFrames);
  const rev2PreEqR = new Float32Array(numFrames);

  const chorusStart = Math.round(2.0 * sampleRate);
  const liftGain = Math.pow(10, 2.2 / 20); // +2.2 dB snare & lead lift in chorus
  const faderTrim = Math.pow(10, -0.9 / 20); // -0.90 dB overall master trim so Auto-Match Gain clearly demonstrates compensation

  for (let i = 0; i < numFrames; i++) {
    rev1L[i] = bedL[i] + snareL[i] + hatL[i] + leadL[i];
    rev1R[i] = bedR[i] + snareR[i] + hatR[i] + leadR[i];

    const isChorus = i >= chorusStart;
    const snareMult = isChorus ? liftGain : 1.0;
    const leadMult = isChorus ? liftGain : 1.0;
    rev2PreEqL[i] = (bedL[i] + snareL[i] * snareMult + hatL[i] + leadL[i] * leadMult) * faderTrim;
    rev2PreEqR[i] = (bedR[i] + snareR[i] * snareMult + hatR[i] + leadR[i] * leadMult) * faderTrim;
  }

  // Apply realistic +1.8 dB presence bell centered at 3.5 kHz to Rev 2
  const rev2EqL = peakingEq(rev2PreEqL, sampleRate, 3500, 1.1, 1.8);
  const rev2EqR = peakingEq(rev2PreEqR, sampleRate, 3500, 1.1, 1.8);

  // Add +24.0 ms head-silence shift
  const padSamples = Math.round(0.024 * sampleRate); // 1058 samples at 44.1 kHz
  const rev2Padded = prependSilence([rev2EqL, rev2EqR], padSamples);

  return {
    id: "mix-revision",
    title: "Mix Rev 1 vs. Rev 2 Demo",
    description:
      "4 s musical groove where Rev 2 adds a +1.8 dB presence boost at 3.5 kHz, +24.0 ms head-silence shift, a -0.60 dB master trim, and a Bar 2 snare/vocal lift.",
    sampleRate,
    expectedOffsetSamples: padSamples,
    trackA: {
      name: "Demo_Mix_Rev1_Reference.wav",
      sampleRate,
      numChannels: 2,
      bitDepth: 24,
      formatName: "24-bit PCM (Synthetic)",
      numFrames,
      durationSec: numFrames / sampleRate,
      channels: [rev1L, rev1R],
    },
    trackB: {
      name: "Demo_Mix_Rev2_Presence_Lift.wav",
      sampleRate,
      numChannels: 2,
      bitDepth: 24,
      formatName: "24-bit PCM (Synthetic)",
      numFrames: rev2Padded[0].length,
      durationSec: rev2Padded[0].length / sampleRate,
      channels: rev2Padded,
    },
  };
}

/**
 * Scenario 2: Master WAV vs. Simulated Low-Bitrate Lossy Artifacts Demo.
 * Adds +1,152 samples MP3-style encoder priming delay, steep 15.5 kHz low-pass cutoff,
 * and subtle high-frequency pre-echo / cymbal quantization smear.
 *
 * @param {number} [sampleRate=44100]
 */
export function generateLossyCodecDemo(sampleRate = 44100) {
  const stems = synthesizeGrooveStems(sampleRate, 4.0);
  const { numFrames, bedL, bedR, snareL, snareR, leadL, leadR, hatL, hatR } = stems;
  const rand = createPrng(0x10557c0d);

  const masterL = new Float32Array(numFrames);
  const masterR = new Float32Array(numFrames);
  for (let i = 0; i < numFrames; i++) {
    masterL[i] = bedL[i] + snareL[i] + hatL[i] + leadL[i];
    masterR[i] = bedR[i] + snareR[i] + hatR[i] + leadR[i];
  }

  // 1. Zero-phase 15.5 kHz low-pass cutoff (simulates MP3 MDCT sfb21 cutoff with zero group delay)
  const cutoffHz = Math.min(15500, sampleRate * 0.44);
  const lossyL = zeroPhaseLowPass(masterL, sampleRate, cutoffHz, 1200);
  const lossyR = zeroPhaseLowPass(masterR, sampleRate, cutoffHz, 1200);

  // 2. High-frequency pre-echo & MDCT quantization smear on cymbals/transients (6-14 kHz band)
  const hfL = bandPass(lossyL, sampleRate, 9800, 1.2);
  const hfR = bandPass(lossyR, sampleRate, 9800, 1.2);

  // Simulate MDCT block-level pre-echo (576-sample granules) + coarse quantization chatter in HF band
  const preEchoShift = Math.round(0.008 * sampleRate); // 8 ms pre-echo smeared ahead of hits
  const quantSteps = 22;
  for (let i = 0; i < numFrames; i++) {
    const futureIdx = Math.min(numFrames - 1, i + preEchoShift);
    const smearL = hfL[futureIdx] * 0.24;
    const smearR = hfR[futureIdx] * 0.24;

    // Coarse mid-high quantization swirl proportional to local HF envelope
    const qErrL = Math.round(hfL[i] * quantSteps) / quantSteps - hfL[i];
    const qErrR = Math.round(hfR[i] * quantSteps) / quantSteps - hfR[i];
    const swirl = 0.7 + 0.3 * Math.sin((2 * Math.PI * i) / 576);
    const chatter = (rand() * 2 - 1) * 0.08 * Math.abs(hfL[i] + hfR[i]);

    lossyL[i] = lossyL[i] + (smearL + qErrL * 0.55) * swirl + chatter;
    lossyR[i] = lossyR[i] + (smearR + qErrR * 0.55) * swirl - chatter;
  }

  // 3. Add exact +1,152 samples MP3-style encoder priming padding
  const mp3PrimingDelay = 1152;
  const lossyPadded = prependSilence([lossyL, lossyR], mp3PrimingDelay);

  return {
    id: "lossy-artifacts",
    title: "Master WAV vs. Simulated Lossy Artifacts Demo",
    description:
      "Full-bandwidth 4 s stereo master vs. simulated 128 kbps MP3 with +1,152 samples priming delay, 15.5 kHz low-pass cutoff, and high-frequency pre-echo smear.",
    sampleRate,
    expectedOffsetSamples: mp3PrimingDelay,
    trackA: {
      name: "Demo_Master_24bit_WAV.wav",
      sampleRate,
      numChannels: 2,
      bitDepth: 24,
      formatName: "24-bit PCM (Synthetic)",
      numFrames,
      durationSec: numFrames / sampleRate,
      channels: [masterL, masterR],
    },
    trackB: {
      name: "Demo_Simulated_128k_Lossy.wav",
      sampleRate,
      numChannels: 2,
      bitDepth: 16,
      formatName: "Simulated Lossy Codec",
      numFrames: lossyPadded[0].length,
      durationSec: lossyPadded[0].length / sampleRate,
      channels: lossyPadded,
    },
  };
}
