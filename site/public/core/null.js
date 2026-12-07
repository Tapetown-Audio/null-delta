/**
 * Core polarity-flip null computation, optimal least-squares gain matching,
 * 7-band frequency delta profile, time-series delta envelope, and report formatter.
 * Zero runtime dependencies; works in Browser and Node.js.
 */

import { hannWindow, powerSpectrum } from "./fft.js";

export const FLOOR_DB = -144.0;
const FLOOR_LINEAR = Math.pow(10, FLOOR_DB / 20);

export const FREQUENCY_BANDS = [
  { id: "sub", label: "Sub", rangeLabel: "20-60 Hz", lowHz: 20, highHz: 60 },
  { id: "bass", label: "Bass", rangeLabel: "60-160 Hz", lowHz: 60, highHz: 160 },
  { id: "low-mid", label: "Low-Mid", rangeLabel: "160-500 Hz", lowHz: 160, highHz: 500 },
  { id: "mid", label: "Mid", rangeLabel: "500 Hz-2 kHz", lowHz: 500, highHz: 2000 },
  { id: "presence", label: "Presence", rangeLabel: "2-6 kHz", lowHz: 2000, highHz: 6000 },
  { id: "air", label: "Air", rangeLabel: "6-12 kHz", lowHz: 6000, highHz: 12000 },
  { id: "ultra-high", label: "Ultra-High", rangeLabel: "12-20 kHz", lowHz: 12000, highHz: 20000 },
];

/**
 * Converts a linear amplitude (>= 0) to dBFS clamped at -144.0 dBFS.
 * @param {number} linear
 * @returns {number}
 */
export function linearToDbfs(linear) {
  if (!Number.isFinite(linear) || linear <= FLOOR_LINEAR) return FLOOR_DB;
  return Math.max(FLOOR_DB, 20 * Math.log10(linear));
}

/**
 * Converts a dB gain value to a linear multiplier.
 * @param {number} db
 * @returns {number}
 */
export function dbToLinear(db) {
  return Math.pow(10, db / 20);
}

/**
 * Normalizes a pair of channel arrays to matching channel counts.
 * If one file is mono and the other is stereo, duplicates mono to L and R.
 *
 * @param {Float32Array[]} channelsA
 * @param {Float32Array[]} channelsB
 * @returns {{ a: Float32Array[], b: Float32Array[], numChannels: number }}
 */
function normalizeChannels(channelsA, channelsB) {
  if (!channelsA?.length || !channelsB?.length) {
    throw new Error("Both Track A and Track B must contain at least one audio channel");
  }
  const chA = channelsA.length;
  const chB = channelsB.length;
  if (chA === chB) {
    return { a: channelsA, b: channelsB, numChannels: chA };
  }
  if (chA === 1 && chB >= 2) {
    return { a: [channelsA[0], channelsA[0]], b: channelsB.slice(0, 2), numChannels: 2 };
  }
  if (chB === 1 && chA >= 2) {
    return { a: channelsA.slice(0, 2), b: [channelsB[0], channelsB[0]], numChannels: 2 };
  }
  const minCh = Math.min(chA, chB);
  return { a: channelsA.slice(0, minCh), b: channelsB.slice(0, minCh), numChannels: minCh };
}

/**
 * Classifies null depth and rejection ratio into a structured verdict.
 *
 * @param {number} rejectionRatioDb
 * @param {number} nullDepthPeakDbfs
 * @returns {{
 *   verdict: "bit-identical" | "dither-floor" | "subtle-delta" | "moderate-delta" | "major-difference",
 *   label: string,
 *   explanation: string
 * }}
 */
export function classifyNullVerdict(rejectionRatioDb, nullDepthPeakDbfs) {
  if (rejectionRatioDb >= 120 || nullDepthPeakDbfs <= -143.9) {
    return {
      verdict: "bit-identical",
      label: "Bit-Identical Null",
      explanation:
        "Track A and Track B cancel to digital silence (below -120 dB rejection), confirming bit-identical audio at the active offset and gain.",
    };
  }
  if (rejectionRatioDb >= 60) {
    return {
      verdict: "dither-floor",
      label: "Dither / Rounding Floor",
      explanation:
        "Cancellation reaches 60 to 120 dB of rejection. Only low-level bit-depth quantization, TPDF dither, or floating-point rounding separates the two files.",
    };
  }
  if (rejectionRatioDb >= 25) {
    return {
      verdict: "subtle-delta",
      label: "Subtle Revision / Limiter / Codec Delta",
      explanation:
        "Cancellation sits between 25 and 60 dB of rejection. Both files share the same core mix, with localized differences from EQ moves, bus compression, mastering limiting, or lossy codec artifacts.",
    };
  }
  if (rejectionRatioDb >= 12) {
    return {
      verdict: "moderate-delta",
      label: "Moderate Mix Revision Difference",
      explanation:
        "Cancellation sits between 12 and 25 dB of rejection. Noticeable level moves, tonal EQ shifts, automation lifts, or stereo-field changes exist between Track A and Track B.",
    };
  }
  return {
    verdict: "major-difference",
    label: "Major Mix / Arrangement Difference",
    explanation:
      "Rejection is below 12 dB. Significant arrangement, mix balance, non-linear phase, timing drift, or inverted polarity differences prevent deep cancellation.",
  };
}

/**
 * Computes the 7-band Welch-averaged frequency delta profile between aligned A and Delta.
 * Computes power per channel separately and sums L+R power so stereo/side differences
 * are never hidden by mono cancellation.
 *
 * @param {Float32Array[]} alignedA
 * @param {Float32Array[]} delta
 * @param {number} sampleRate
 * @param {number} fftSize
 */
function computeFrequencyBands(alignedA, delta, sampleRate, fftSize) {
  const numChannels = alignedA.length;
  const numFrames = alignedA[0].length;
  const size = Math.min(fftSize, numFrames >= 256 ? fftSize : 256);
  const win = hannWindow(size);
  const bins = (size >> 1) + 1;

  const avgPowerA = new Float64Array(bins);
  const avgPowerDelta = new Float64Array(bins);

  // Sample up to 96 overlapping frames evenly across the overlap window
  const maxFrames = 96;
  let frameStarts;
  if (numFrames <= size) {
    frameStarts = [0];
  } else {
    const hop = Math.max(size >> 1, Math.floor((numFrames - size) / (maxFrames - 1)));
    frameStarts = [];
    for (let pos = 0; pos + size <= numFrames && frameStarts.length < maxFrames; pos += hop) {
      frameStarts.push(pos);
    }
    if (frameStarts.length === 0) frameStarts.push(0);
  }

  for (const start of frameStarts) {
    for (let ch = 0; ch < numChannels; ch++) {
      const pA = powerSpectrum(alignedA[ch], start, size, win);
      const pD = powerSpectrum(delta[ch], start, size, win);
      for (let k = 0; k < bins; k++) {
        avgPowerA[k] += pA[k];
        avgPowerDelta[k] += pD[k];
      }
    }
  }

  const denom = frameStarts.length * numChannels;
  for (let k = 0; k < bins; k++) {
    avgPowerA[k] /= denom;
    avgPowerDelta[k] /= denom;
  }

  const binHz = sampleRate / size;
  const nyquist = sampleRate / 2;

  const rawBands = FREQUENCY_BANDS.map((band) => {
    const loBin = Math.max(1, Math.floor(band.lowHz / binHz));
    const hiBin = Math.min(bins - 1, Math.ceil(Math.min(band.highHz, nyquist) / binHz));
    let energyA = 0;
    let energyDelta = 0;
    if (loBin <= hiBin) {
      for (let k = loBin; k <= hiBin; k++) {
        energyA += avgPowerA[k];
        energyDelta += avgPowerDelta[k];
      }
    }
    return {
      ...band,
      energyA,
      energyDelta,
    };
  });

  let totalDeltaEnergy = 0;
  for (const b of rawBands) totalDeltaEnergy += b.energyDelta;

  return rawBands.map((b) => {
    const aRms = Math.sqrt(Math.max(0, b.energyA));
    const deltaRms = Math.sqrt(Math.max(0, b.energyDelta));
    const aDb = linearToDbfs(aRms);
    const deltaDb = linearToDbfs(deltaRms);
    let deltaVsADb = FLOOR_DB;
    if (b.energyDelta <= FLOOR_LINEAR * FLOOR_LINEAR) {
      deltaVsADb = FLOOR_DB;
    } else if (b.energyA > FLOOR_LINEAR * FLOOR_LINEAR) {
      deltaVsADb = Math.max(FLOOR_DB, Math.min(24, 10 * Math.log10(b.energyDelta / b.energyA)));
    } else {
      deltaVsADb = 0;
    }
    const shareOfDeltaPct =
      totalDeltaEnergy > 1e-18 ? (b.energyDelta / totalDeltaEnergy) * 100 : 0;

    return {
      id: b.id,
      label: b.label,
      rangeLabel: b.rangeLabel,
      lowHz: b.lowHz,
      highHz: b.highHz,
      aDb,
      deltaDb,
      deltaVsADb,
      shareOfDeltaPct,
    };
  });
}

/**
 * Computes a binned RMS timeline envelope for A vs. Delta across the overlap region.
 *
 * @param {Float32Array[]} alignedA
 * @param {Float32Array[]} delta
 * @param {number} sampleRate
 * @param {number} bucketCount
 */
function computeTimelineEnvelope(alignedA, delta, sampleRate, bucketCount) {
  const numChannels = alignedA.length;
  const numFrames = alignedA[0].length;
  const count = Math.max(1, Math.min(bucketCount, numFrames));
  const buckets = new Array(count);

  for (let b = 0; b < count; b++) {
    const start = Math.floor((b * numFrames) / count);
    const end = Math.max(start + 1, Math.floor(((b + 1) * numFrames) / count));
    const len = end - start;
    let sumSqA = 0;
    let sumSqD = 0;
    let peakA = 0;
    let peakD = 0;

    for (let ch = 0; ch < numChannels; ch++) {
      const chA = alignedA[ch];
      const chD = delta[ch];
      for (let i = start; i < end; i++) {
        const va = chA[i];
        const vd = chD[i];
        sumSqA += va * va;
        sumSqD += vd * vd;
        const absA = Math.abs(va);
        const absD = Math.abs(vd);
        if (absA > peakA) peakA = absA;
        if (absD > peakD) peakD = absD;
      }
    }

    const totalSamples = len * numChannels;
    const aRmsLinear = Math.sqrt(sumSqA / totalSamples);
    const deltaRmsLinear = Math.sqrt(sumSqD / totalSamples);
    const aRmsDbfs = linearToDbfs(aRmsLinear);
    const deltaRmsDbfs = linearToDbfs(deltaRmsLinear);
    const rejectionDb =
      deltaRmsLinear <= FLOOR_LINEAR
        ? 144.0
        : aRmsLinear <= FLOOR_LINEAR
          ? 0
          : Math.min(144.0, 20 * Math.log10(aRmsLinear / deltaRmsLinear));

    buckets[b] = {
      index: b,
      startSec: start / sampleRate,
      endSec: end / sampleRate,
      aRmsLinear,
      aPeakLinear: peakA,
      deltaRmsLinear,
      deltaPeakLinear: peakD,
      aRmsDbfs,
      deltaRmsDbfs,
      rejectionDb,
    };
  }

  return buckets;
}

/**
 * Computes the sample-accurate null test between Reference A and Compare B:
 *   - polarityFlip = true  (180 deg, default): delta[i] = A[i] - gain * B[i + offset]
 *   - polarityFlip = false (0 deg):            delta[i] = A[i] + gain * B[i + offset]
 *
 * @param {Float32Array[]} channelsA
 * @param {Float32Array[]} channelsB
 * @param {number} sampleRate
 * @param {{
 *   offsetSamples?: number,
 *   matchGain?: boolean,
 *   manualTrimDb?: number,
 *   polarityFlip?: boolean,
 *   timelineBuckets?: number,
 *   fftSize?: number
 * }} [options]
 */
export function computeNull(channelsA, channelsB, sampleRate, options = {}) {
  const offsetSamples = Math.round(options.offsetSamples ?? 0);
  const matchGain = Boolean(options.matchGain);
  const manualTrimDb = Number.isFinite(options.manualTrimDb) ? options.manualTrimDb : 0;
  const polarityFlip = options.polarityFlip !== false; // true = 180 deg subtract
  const timelineBuckets = options.timelineBuckets ?? 200;
  const fftSize = options.fftSize ?? 4096;

  const { a, b, numChannels } = normalizeChannels(channelsA, channelsB);
  const numFramesA = a[0].length;
  const numFramesB = b[0].length;

  // Overlap range in A's sample coordinates
  const overlapStartA = Math.max(0, -offsetSamples);
  const overlapEndA = Math.min(numFramesA, numFramesB - offsetSamples);
  const overlapFrames = Math.max(0, overlapEndA - overlapStartA);

  if (overlapFrames === 0) {
    throw new Error(
      `Offset of ${offsetSamples} samples leaves zero overlapping frames between Track A and Track B`
    );
  }

  // Compute least-squares optimal scalar gain g = dot(A, B) / dot(B, B) in Float64
  let dotAB = 0;
  let dotAA = 0;
  let dotBB = 0;
  for (let ch = 0; ch < numChannels; ch++) {
    const srcA = a[ch];
    const srcB = b[ch];
    for (let i = 0; i < overlapFrames; i++) {
      const va = srcA[overlapStartA + i];
      const vb = srcB[overlapStartA + i + offsetSamples];
      dotAB += va * vb;
      dotAA += va * va;
      dotBB += vb * vb;
    }
  }

  const detectedPolarityInverted = dotAB < 0;
  const optimalGainLinear = dotBB > 1e-18 && Math.abs(dotAB) > 1e-18 ? Math.abs(dotAB) / dotBB : 1;
  const optimalTrimDb = 20 * Math.log10(optimalGainLinear);
  const levelDiffDb = -optimalTrimDb; // B's level relative to A (e.g. -3.50 dB if B is quieter)

  const baseGainLinear = matchGain ? optimalGainLinear : 1;
  const appliedGainLinear = baseGainLinear * dbToLinear(manualTrimDb);
  const appliedTrimDb = 20 * Math.log10(appliedGainLinear);

  // Subtract when polarityFlip is true (180 deg), add when false (0 deg)
  const opSign = polarityFlip ? -1 : 1;

  const alignedAChannels = Array.from({ length: numChannels }, () => new Float32Array(overlapFrames));
  const alignedBChannels = Array.from({ length: numChannels }, () => new Float32Array(overlapFrames));
  const deltaChannels = Array.from({ length: numChannels }, () => new Float32Array(overlapFrames));

  const perChannelRmsDbfs = new Array(numChannels);
  const perChannelPeakDbfs = new Array(numChannels);

  let totalDeltaSumSq = 0;
  let totalDeltaPeak = 0;
  let totalASumSq = 0;
  let totalBSumSq = 0;
  let totalAPeak = 0;
  let totalBPeak = 0;

  for (let ch = 0; ch < numChannels; ch++) {
    const srcA = a[ch];
    const srcB = b[ch];
    const outA = alignedAChannels[ch];
    const outB = alignedBChannels[ch];
    const outD = deltaChannels[ch];

    let chDeltaSumSq = 0;
    let chDeltaPeak = 0;

    for (let i = 0; i < overlapFrames; i++) {
      const va = srcA[overlapStartA + i];
      const vbRaw = srcB[overlapStartA + i + offsetSamples];
      const vbMatched = vbRaw * appliedGainLinear;
      const vd = va + opSign * vbMatched;

      outA[i] = va;
      outB[i] = vbMatched;
      outD[i] = vd;

      totalASumSq += va * va;
      totalBSumSq += vbRaw * vbRaw;
      const absA = Math.abs(va);
      const absB = Math.abs(vbRaw);
      if (absA > totalAPeak) totalAPeak = absA;
      if (absB > totalBPeak) totalBPeak = absB;

      chDeltaSumSq += vd * vd;
      const absD = Math.abs(vd);
      if (absD > chDeltaPeak) chDeltaPeak = absD;
    }

    totalDeltaSumSq += chDeltaSumSq;
    if (chDeltaPeak > totalDeltaPeak) totalDeltaPeak = chDeltaPeak;

    const chRms = Math.sqrt(chDeltaSumSq / overlapFrames);
    perChannelRmsDbfs[ch] = linearToDbfs(chRms);
    perChannelPeakDbfs[ch] = linearToDbfs(chDeltaPeak);
  }

  const totalSamples = overlapFrames * numChannels;
  const aRmsLinear = Math.sqrt(totalASumSq / totalSamples);
  const bRmsLinear = Math.sqrt(totalBSumSq / totalSamples);
  const deltaRmsLinear = Math.sqrt(totalDeltaSumSq / totalSamples);

  const aRmsDbfs = linearToDbfs(aRmsLinear);
  const bRmsDbfs = linearToDbfs(bRmsLinear);
  const aPeakDbfs = linearToDbfs(totalAPeak);
  const bPeakDbfs = linearToDbfs(totalBPeak);
  const nullDepthRmsDbfs = linearToDbfs(deltaRmsLinear);
  const nullDepthPeakDbfs = linearToDbfs(totalDeltaPeak);

  let rejectionRatioDb;
  if (deltaRmsLinear <= FLOOR_LINEAR || totalDeltaPeak <= FLOOR_LINEAR) {
    rejectionRatioDb = 144.0;
  } else if (aRmsLinear <= FLOOR_LINEAR) {
    rejectionRatioDb = 0.0;
  } else {
    rejectionRatioDb = Math.min(144.0, 20 * Math.log10(aRmsLinear / deltaRmsLinear));
  }

  const leftRmsDbfs = perChannelRmsDbfs[0];
  const rightRmsDbfs = numChannels > 1 ? perChannelRmsDbfs[1] : perChannelRmsDbfs[0];
  const leftPeakDbfs = perChannelPeakDbfs[0];
  const rightPeakDbfs = numChannels > 1 ? perChannelPeakDbfs[1] : perChannelPeakDbfs[0];

  const { verdict, label: verdictLabel, explanation: verdictExplanation } = classifyNullVerdict(
    rejectionRatioDb,
    nullDepthPeakDbfs
  );

  const bands = computeFrequencyBands(alignedAChannels, deltaChannels, sampleRate, fftSize);
  const timeline = computeTimelineEnvelope(
    alignedAChannels,
    deltaChannels,
    sampleRate,
    timelineBuckets
  );

  return {
    sampleRate,
    numChannels,
    overlapStartA,
    overlapFrames,
    durationSec: overlapFrames / sampleRate,
    offsetSamples,
    offsetMs: (offsetSamples / sampleRate) * 1000,
    polarityFlip,
    detectedPolarityInverted,
    matchGain,
    manualTrimDb,
    optimalGainLinear,
    optimalTrimDb,
    levelDiffDb,
    appliedGainLinear,
    appliedTrimDb,
    aRmsDbfs,
    bRmsDbfs,
    aPeakDbfs,
    bPeakDbfs,
    nullDepthRmsDbfs,
    nullDepthPeakDbfs,
    rejectionRatioDb,
    leftRmsDbfs,
    rightRmsDbfs,
    leftPeakDbfs,
    rightPeakDbfs,
    verdict,
    verdictLabel,
    verdictExplanation,
    bands,
    timeline,
    alignedAChannels,
    alignedBChannels,
    deltaChannels,
  };
}

/**
 * Formats a concise, engineer-ready plain-text null test report.
 *
 * @param {ReturnType<typeof computeNull>} result
 * @param {{
 *   nameA?: string,
 *   nameB?: string,
 *   alignment?: {
 *     offsetSamples: number,
 *     subSampleOffsetSamples: number,
 *     offsetMs: number,
 *     polarityInverted: boolean,
 *     correlation: number
 *   }
 * }} [meta]
 * @returns {string}
 */
export function formatNullReport(result, meta = {}) {
  const nameA = meta.nameA || "Track A (Reference)";
  const nameB = meta.nameB || "Track B (Compare)";
  const fmtSigned = (n, digits = 2) => {
    const clean = Math.abs(n) < 5e-10 ? 0 : n;
    return `${clean >= 0 ? "+" : ""}${clean.toFixed(digits)}`;
  };

  const lines = [
    "NULL & DELTA LAB REPORT (null.tapetownstudio.com)",
    "=================================================",
    `File A (Reference): ${nameA}`,
    `File B (Compare):   ${nameB}`,
    `Format:             ${result.sampleRate} Hz, ${result.numChannels === 1 ? "Mono" : `${result.numChannels} ch`}, ${result.durationSec.toFixed(2)} s overlap`,
    "",
    "VERDICT",
    `  Classification:   ${result.verdictLabel} (${result.verdict})`,
    `  Rejection Ratio:  ${result.rejectionRatioDb.toFixed(2)} dB (RMS A - RMS Delta)`,
    `  Null Depth (RMS): ${result.nullDepthRmsDbfs.toFixed(2)} dBFS (L: ${result.leftRmsDbfs.toFixed(2)} / R: ${result.rightRmsDbfs.toFixed(2)} dBFS)`,
    `  Null Depth (Peak):${result.nullDepthPeakDbfs.toFixed(2)} dBFS`,
    `  Summary:          ${result.verdictExplanation}`,
    "",
    "ALIGNMENT & GAIN",
    `  Applied Offset:   ${result.offsetSamples >= 0 ? "+" : ""}${result.offsetSamples} samples (${fmtSigned(result.offsetMs, 3)} ms)`,
    meta.alignment
      ? `  Auto-Align Est.:  ${meta.alignment.subSampleOffsetSamples >= 0 ? "+" : ""}${meta.alignment.subSampleOffsetSamples.toFixed(2)} samples (r = ${meta.alignment.correlation.toFixed(4)}, polarity inverted: ${meta.alignment.polarityInverted ? "YES" : "NO"})`
      : null,
    `  Polarity Mode:    ${result.polarityFlip ? "180 deg (A - B subtract)" : "0 deg (A + B sum)"}`,
    `  Auto-Match Gain:  ${result.matchGain ? `ON (optimal trim ${fmtSigned(result.optimalTrimDb, 2)} dB, B vs A ${fmtSigned(result.levelDiffDb, 2)} dB)` : `OFF (optimal trim would be ${fmtSigned(result.optimalTrimDb, 2)} dB)`}`,
    `  Applied Gain B:   ${fmtSigned(result.appliedTrimDb, 2)} dB`,
    "",
    "7-BAND FREQUENCY DELTA PROFILE",
  ].filter((line) => line !== null);

  for (const band of result.bands) {
    const labelCol = `${band.label} (${band.rangeLabel})`.padEnd(26, " ");
    const deltaCol = `${band.deltaDb.toFixed(1)} dBFS`.padStart(11, " ");
    const relCol = `${band.deltaVsADb.toFixed(1)} dB vs A`.padStart(14, " ");
    const pctCol = `${band.shareOfDeltaPct.toFixed(1)}% share`.padStart(11, " ");
    lines.push(`  ${labelCol} ${deltaCol} | ${relCol} | ${pctCol}`);
  }

  return lines.join("\n");
}
