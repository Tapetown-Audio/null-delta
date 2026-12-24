import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  fft,
  ifft,
  magnitudeSpectrum,
  parseWav,
  encodeWav,
  alignTracks,
  computeNull,
  dbToLinear,
  formatNullReport,
  generateMixRevisionDemo,
  generateLossyCodecDemo,
  createDeltaPath,
  DELTA_CLIP_CEILING,
} from "../src/index.js";

function makeBroadbandStereo(sampleRate = 44100, durationSec = 2.0, seed = 42) {
  const n = Math.round(sampleRate * durationSec);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  let state = seed >>> 0;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state / 4294967296) * 2 - 1;
  };
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const burst = Math.exp(-((t % 0.5) * 14));
    const toneL = Math.sin(2 * Math.PI * 110 * t) * 0.25 + Math.sin(2 * Math.PI * 660 * t) * 0.15;
    const toneR = Math.sin(2 * Math.PI * 110 * t) * 0.25 + Math.sin(2 * Math.PI * 880 * t) * 0.15;
    left[i] = toneL + rand() * 0.22 * burst;
    right[i] = toneR + rand() * 0.22 * burst;
  }
  return [left, right];
}

function shiftChannels(channels, padLeadingSamples) {
  return channels.map((ch) => {
    if (padLeadingSamples >= 0) {
      const out = new Float32Array(ch.length + padLeadingSamples);
      out.set(ch, padLeadingSamples);
      return out;
    }
    const trim = -padLeadingSamples;
    return ch.slice(trim);
  });
}

test("FFT and IFFT roundtrip reconstructs signal within float64 precision", () => {
  const n = 1024;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const orig = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const v = Math.sin((2 * Math.PI * 17 * i) / n) + 0.5 * Math.cos((2 * Math.PI * 93 * i) / n);
    re[i] = v;
    orig[i] = v;
  }
  fft(re, im);
  ifft(re, im);
  let maxErr = 0;
  for (let i = 0; i < n; i++) {
    maxErr = Math.max(maxErr, Math.abs(re[i] - orig[i]), Math.abs(im[i]));
  }
  assert.ok(maxErr < 1e-12, `Expected max FFT roundtrip error < 1e-12, got ${maxErr}`);

  const spec = magnitudeSpectrum(orig, n);
  assert.equal(spec.length, n / 2 + 1);
  assert.ok(Math.abs(spec[17] - 1.0) < 0.02, `Expected bin 17 magnitude ~1.0, got ${spec[17]}`);
  assert.ok(Math.abs(spec[93] - 0.5) < 0.02, `Expected bin 93 magnitude ~0.5, got ${spec[93]}`);
});

test("Bit-identical tracks null cleanly to -144.0 dBFS and classify as bit-identical", () => {
  const sr = 44100;
  const a = makeBroadbandStereo(sr, 2.0, 101);
  const b = [new Float32Array(a[0]), new Float32Array(a[1])];

  const align = alignTracks(a, b, sr);
  assert.equal(align.offsetSamples, 0);
  assert.equal(align.polarityInverted, false);
  assert.ok(align.correlation > 0.9999);

  const res = computeNull(a, b, sr, { offsetSamples: align.offsetSamples, matchGain: false });
  assert.equal(res.nullDepthRmsDbfs, -144.0);
  assert.equal(res.nullDepthPeakDbfs, -144.0);
  assert.equal(res.leftRmsDbfs, -144.0);
  assert.equal(res.rightRmsDbfs, -144.0);
  assert.equal(res.rejectionRatioDb, 144.0);
  assert.equal(res.verdict, "bit-identical");
  assert.equal(res.bands.length, 7);
  assert.equal(res.timeline.length, 200);
});

test("Exact integer sample offset recovery: +1,152 MP3-padding samples and -480 samples", () => {
  const sr = 44100;
  const a = makeBroadbandStereo(sr, 2.5, 202);

  // Positive offset: B delayed by +1,152 samples (classic MP3 priming delay)
  const bPlus = shiftChannels(a, 1152);
  const alignPlus = alignTracks(a, bPlus, sr);
  assert.equal(alignPlus.offsetSamples, 1152);
  assert.ok(Math.abs(alignPlus.subSampleOffsetSamples - 1152) < 0.05);
  assert.equal(alignPlus.polarityInverted, false);

  const nullPlus = computeNull(a, bPlus, sr, { offsetSamples: alignPlus.offsetSamples });
  assert.equal(nullPlus.nullDepthRmsDbfs, -144.0);
  assert.equal(nullPlus.verdict, "bit-identical");

  // Negative offset: B starts 480 samples earlier than A
  const bMinus = shiftChannels(a, -480);
  const alignMinus = alignTracks(a, bMinus, sr);
  assert.equal(alignMinus.offsetSamples, -480);
  assert.ok(Math.abs(alignMinus.subSampleOffsetSamples - -480) < 0.05);
  assert.equal(alignMinus.polarityInverted, false);

  const nullMinus = computeNull(a, bMinus, sr, { offsetSamples: alignMinus.offsetSamples });
  assert.equal(nullMinus.nullDepthRmsDbfs, -144.0);
  assert.equal(nullMinus.verdict, "bit-identical");
});

test("Inverted polarity detection identifies B = -A and nulls cleanly when polarityFlip is false (0 deg)", () => {
  const sr = 44100;
  const a = makeBroadbandStereo(sr, 2.0, 303);
  const bInv = shiftChannels(
    a.map((ch) => {
      const inv = new Float32Array(ch.length);
      for (let i = 0; i < ch.length; i++) inv[i] = -ch[i];
      return inv;
    }),
    256
  );

  const align = alignTracks(a, bInv, sr);
  assert.equal(align.offsetSamples, 256);
  assert.equal(align.polarityInverted, true);
  assert.ok(align.correlation < -0.9999);

  // With default 180 deg subtraction, A - (-A) = 2A -> does NOT null
  const badNull = computeNull(a, bInv, sr, {
    offsetSamples: align.offsetSamples,
    polarityFlip: true,
  });
  assert.equal(badNull.detectedPolarityInverted, true);
  assert.equal(badNull.verdict, "major-difference");

  // Switching to 0 deg sum (A + (-A) = 0) nulls bit-identically
  const goodNull = computeNull(a, bInv, sr, {
    offsetSamples: align.offsetSamples,
    polarityFlip: false,
  });
  assert.equal(goodNull.nullDepthRmsDbfs, -144.0);
  assert.equal(goodNull.verdict, "bit-identical");
});

test("Optimal least-squares gain matching recovers -3.50 dB gain diff to < 0.01 dB and nulls to < -120 dB", () => {
  const sr = 44100;
  const a = makeBroadbandStereo(sr, 2.0, 404);
  const g = dbToLinear(-3.5);
  const bQuiet = a.map((ch) => {
    const out = new Float32Array(ch.length);
    for (let i = 0; i < ch.length; i++) out[i] = ch[i] * g;
    return out;
  });

  // Without gain matching, -3.50 dB diff creates a substantial residual
  const unmatched = computeNull(a, bQuiet, sr, { matchGain: false });
  assert.ok(unmatched.rejectionRatioDb < 20, `Expected unmatched rejection < 20 dB, got ${unmatched.rejectionRatioDb}`);
  assert.ok(
    Math.abs(unmatched.levelDiffDb - -3.5) < 0.01,
    `Expected levelDiffDb ~ -3.50 dB, got ${unmatched.levelDiffDb}`
  );
  assert.ok(
    Math.abs(unmatched.optimalTrimDb - 3.5) < 0.01,
    `Expected optimalTrimDb ~ +3.50 dB, got ${unmatched.optimalTrimDb}`
  );

  // With matchGain: true, gain diff is cancelled and residual drops below -120 dBFS
  const matched = computeNull(a, bQuiet, sr, { matchGain: true });
  assert.ok(
    matched.nullDepthRmsDbfs < -120,
    `Expected matched nullDepthRmsDbfs < -120 dBFS, got ${matched.nullDepthRmsDbfs}`
  );
  assert.ok(
    matched.rejectionRatioDb > 120,
    `Expected matched rejectionRatioDb > 120 dB, got ${matched.rejectionRatioDb}`
  );
  assert.equal(matched.verdict, "bit-identical");
});

test("7-band frequency delta isolates a 4 kHz tone difference cleanly to the Presence (2-6 kHz) band", () => {
  const sr = 44100;
  const a = makeBroadbandStereo(sr, 1.5, 505);
  const b = [new Float32Array(a[0]), new Float32Array(a[1])];

  // Inject a 4 kHz tone strictly into Track B
  const n = b[0].length;
  for (let i = 0; i < n; i++) {
    const tone = 0.05 * Math.sin((2 * Math.PI * 4000 * i) / sr);
    b[0][i] += tone;
    b[1][i] += tone;
  }

  const res = computeNull(a, b, sr, { offsetSamples: 0, matchGain: false });
  const presence = res.bands.find((band) => band.id === "presence");
  assert.ok(presence, "Presence band must exist");
  assert.ok(
    presence.shareOfDeltaPct > 95,
    `Expected > 95% of delta energy in Presence (2-6 kHz), got ${presence.shareOfDeltaPct.toFixed(2)}%`
  );
  for (const band of res.bands) {
    if (band.id !== "presence") {
      assert.ok(
        band.shareOfDeltaPct < 2,
        `Expected < 2% delta energy in ${band.id}, got ${band.shareOfDeltaPct.toFixed(2)}%`
      );
    }
  }
});

test("24-bit WAV delta export roundtrip preserves sample rate, channels, and 24-bit precision", () => {
  const sr = 48000;
  const a = makeBroadbandStereo(sr, 0.5, 606);
  const b = [new Float32Array(a[0]), new Float32Array(a[1])];
  for (let i = 0; i < b[0].length; i++) {
    b[0][i] += 0.08 * Math.sin((2 * Math.PI * 1000 * i) / sr);
    b[1][i] -= 0.05 * Math.sin((2 * Math.PI * 1500 * i) / sr);
  }

  const res = computeNull(a, b, sr, { offsetSamples: 0, matchGain: false });
  const wavBuf = encodeWav(res.deltaChannels, sr, { bitDepth: 24 });
  const decoded = parseWav(wavBuf);

  assert.equal(decoded.sampleRate, sr);
  assert.equal(decoded.numChannels, 2);
  assert.equal(decoded.bitDepth, 24);
  assert.equal(decoded.numFrames, res.deltaChannels[0].length);

  // Compare encoded/decoded delta with original delta -> should null to dither/24-bit rounding floor (< -125 dBFS)
  const roundtripNull = computeNull(res.deltaChannels, decoded.channels, sr);
  assert.ok(
    roundtripNull.nullDepthRmsDbfs < -125,
    `Expected 24-bit WAV roundtrip error < -125 dBFS, got ${roundtripNull.nullDepthRmsDbfs}`
  );
});

test("WAV parser handles 16-bit PCM, 32-bit float, and WAVE_FORMAT_EXTENSIBLE headers", () => {
  const sr = 44100;
  const mono = [new Float32Array(1024)];
  for (let i = 0; i < 1024; i++) mono[0][i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);

  const wav16 = parseWav(encodeWav(mono, sr, { bitDepth: 16 }));
  assert.equal(wav16.bitDepth, 16);
  assert.equal(wav16.numFrames, 1024);

  const wav32f = parseWav(encodeWav(mono, sr, { bitDepth: 32, float: true }));
  assert.equal(wav32f.bitDepth, 32);
  assert.equal(wav32f.formatName, "32-bit IEEE Float");
  assert.ok(Math.abs(wav32f.channels[0][100] - mono[0][100]) < 1e-6);

  // Build minimal WAVE_FORMAT_EXTENSIBLE 24-bit PCM buffer
  const frames = 64;
  const dataBytes = frames * 3;
  const extBuf = new ArrayBuffer(12 + 8 + 40 + 8 + dataBytes);
  const v = new DataView(extBuf);
  const writeStr = (off, s) => {
    for (let i = 0; i < 4; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  v.setUint32(4, extBuf.byteLength - 8, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  v.setUint32(16, 40, true);
  v.setUint16(20, 0xfffe, true); // WAVE_FORMAT_EXTENSIBLE
  v.setUint16(22, 1, true);
  v.setUint32(24, sr, true);
  v.setUint32(28, sr * 3, true);
  v.setUint16(32, 3, true);
  v.setUint16(34, 24, true);
  v.setUint16(36, 22, true);
  v.setUint16(38, 24, true);
  v.setUint32(40, 4, true);
  v.setUint16(44, 1, true); // SubFormat = PCM
  writeStr(60, "data");
  v.setUint32(64, dataBytes, true);

  const parsedExt = parseWav(extBuf);
  assert.equal(parsedExt.bitDepth, 24);
  assert.equal(parsedExt.numChannels, 1);
  assert.equal(parsedExt.numFrames, frames);
});

test("Built-in Demo 1 (Mix Rev 1 vs. Rev 2) aligns to +24 ms and surfaces Presence + Bar 2 chorus lift", () => {
  const demo = generateMixRevisionDemo(44100);
  const align = alignTracks(demo.trackA.channels, demo.trackB.channels, demo.sampleRate);

  assert.ok(
    Math.abs(align.offsetSamples - demo.expectedOffsetSamples) <= 1,
    `Expected offset near ${demo.expectedOffsetSamples}, got ${align.offsetSamples}`
  );
  assert.equal(align.polarityInverted, false);

  const res = computeNull(demo.trackA.channels, demo.trackB.channels, demo.sampleRate, {
    offsetSamples: align.offsetSamples,
    matchGain: true,
  });

  assert.ok(res.rejectionRatioDb > 12 && res.rejectionRatioDb < 45, `Unexpected rejection ${res.rejectionRatioDb}`);
  const presence = res.bands.find((b) => b.id === "presence");
  assert.ok(presence.shareOfDeltaPct > 15, `Expected notable Presence delta share, got ${presence.shareOfDeltaPct}`);

  // Bar 2 (second half of timeline) should have higher delta energy than Bar 1 due to chorus snare/vocal lift
  const half = Math.floor(res.timeline.length / 2);
  let bar1Delta = 0;
  let bar2Delta = 0;
  for (let i = 0; i < half; i++) bar1Delta += res.timeline[i].deltaRmsLinear;
  for (let i = half; i < res.timeline.length; i++) bar2Delta += res.timeline[i].deltaRmsLinear;
  assert.ok(bar2Delta > bar1Delta * 1.15, `Expected Bar 2 delta (${bar2Delta}) > Bar 1 delta (${bar1Delta})`);

  const report = formatNullReport(res, {
    nameA: demo.trackA.name,
    nameB: demo.trackB.name,
    alignment: align,
  });
  assert.ok(report.includes("NULL & DELTA LAB REPORT"));
  assert.ok(report.includes("7-BAND FREQUENCY DELTA PROFILE"));
});

test("Built-in Demo 2 (Master WAV vs. Simulated Lossy Artifacts) aligns +1,152 samples and highlights HF delta", () => {
  const demo = generateLossyCodecDemo(44100);
  const align = alignTracks(demo.trackA.channels, demo.trackB.channels, demo.sampleRate);

  assert.ok(
    Math.abs(align.offsetSamples - 1152) <= 2,
    `Expected MP3 priming delay ~1152 samples, got ${align.offsetSamples}`
  );
  assert.equal(align.polarityInverted, false);

  const res = computeNull(demo.trackA.channels, demo.trackB.channels, demo.sampleRate, {
    offsetSamples: align.offsetSamples,
    matchGain: true,
  });

  assert.ok(res.rejectionRatioDb > 12, `Expected positive rejection after aligning lossy demo, got ${res.rejectionRatioDb}`);
  const hfShare = res.bands
    .filter((b) => b.id === "air" || b.id === "ultra-high")
    .reduce((acc, b) => acc + b.shareOfDeltaPct, 0);
  assert.ok(hfShare > 25, `Expected > 25% of lossy delta energy in Air + Ultra-High, got ${hfShare.toFixed(1)}%`);
});

// Stand-in audio context. Each node reports the gain it gives a signal too quiet to reach the limiter.
function makeFakeAudioContext() {
  const node = (props, quietGain) => ({
    ...props,
    next: null,
    connect(target) {
      this.next = target;
      return target;
    },
    quietGain,
  });
  return {
    createGain: () => node({ gain: { value: 1 } }, function () { return this.gain.value; }),
    createDynamicsCompressor: () => {
      const param = () => ({ value: 0 });
      return node(
        { threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() },
        function () {
          // Web Audio API makeup gain, written out here on purpose instead of reusing the module
          const t = this.threshold.value;
          return 10 ** ((-0.6 * (t + (0 - t) / this.ratio.value)) / 20);
        }
      );
    },
    createWaveShaper: () => node({ curve: null, oversample: "none" }, function () {
      const mid = (this.curve.length - 1) / 2;
      const i = Math.floor(mid);
      const rise = this.curve[i + 1] - this.curve[i];
      return rise / (2 / (this.curve.length - 1));
    }),
  };
}

test("Delta Only plays a quiet residual at the level on the button", () => {
  for (const makeupDb of [0, 12, 24, 36]) {
    const path = createDeltaPath(makeFakeAudioContext());
    path.input.gain.value = dbToLinear(makeupDb);
    let gain = 1;
    for (let n = path.input; n; n = n.next) gain *= n.quietGain();
    const playedDb = 20 * Math.log10(gain);
    assert.ok(Math.abs(playedDb - makeupDb) < 0.01, `+${makeupDb} dB plays at ${playedDb.toFixed(2)} dB`);
  }
});

test("Delta Only cannot reach full scale", () => {
  const { output, limiter } = createDeltaPath(makeFakeAudioContext());
  // The clipper is last and is not oversampled, so its curve is the highest level that can come out
  assert.equal(output.next, null);
  assert.equal(output.oversample, "none");
  assert.equal(limiter.knee.value, 0, "the makeup trim is only exact for a hard knee");
  let previous = -Infinity;
  for (const y of output.curve) {
    assert.ok(Math.abs(y) <= DELTA_CLIP_CEILING + 1e-6);
    assert.ok(y >= previous, "clipper curve must rise all the way");
    previous = y;
  }
  assert.ok(DELTA_CLIP_CEILING < 1);
});

test("The player page uses the tested Delta path", () => {
  const app = readFileSync(new URL("../../../site/public/app.js", import.meta.url), "utf8");
  assert.match(app, /createDeltaPath\(ctx\)/);
  assert.doesNotMatch(app, /createWaveShaper|createDynamicsCompressor/);
});
