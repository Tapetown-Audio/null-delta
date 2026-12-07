/**
 * Sample-accurate FFT cross-correlation alignment between Reference A and Compare B.
 *
 * Sign convention:
 *   delta[i] = A[i] - gain * B[i + offsetSamples]
 * Therefore:
 *   - offsetSamples > 0 means B starts later (has extra head silence / MP3 priming delay).
 *   - offsetSamples < 0 means B starts earlier than A (A has extra head silence).
 *
 * Two-stage search:
 *   1. Coarse decimated FFT cross-correlation over an active musical window (up to +/- 2.5 s)
 *      to find top candidate peaks cleanly and quickly.
 *   2. Fine full-rate sample search around the top coarse peaks + parabolic sub-sample
 *      interpolation and inverted-polarity detection.
 */

import { crossCorrelateFFT } from "./fft.js";

/**
 * Sums multi-channel audio to mono (mean across channels).
 * @param {Float32Array[]} channels
 * @returns {Float32Array}
 */
export function sumToMono(channels) {
  if (!channels || channels.length === 0) return new Float32Array(0);
  if (channels.length === 1) return channels[0];
  const len = channels[0].length;
  const mono = new Float32Array(len);
  const invCh = 1 / channels.length;
  for (let i = 0; i < len; i++) {
    let s = 0;
    for (let ch = 0; ch < channels.length; ch++) {
      s += channels[ch][i];
    }
    mono[i] = s * invCh;
  }
  return mono;
}

/**
 * Finds the start index of the first active (non-silent) musical region in `mono`.
 * Skips pure leading silence so FFT correlation locks onto real transients.
 *
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {number} windowFrames
 * @returns {number}
 */
function findActiveStart(mono, sampleRate, windowFrames) {
  const len = mono.length;
  if (len <= windowFrames) return 0;

  const block = Math.max(256, Math.round(sampleRate * 0.05));
  const threshSq = 1e-6; // ~ -60 dBFS RMS
  for (let i = 0; i + block <= len; i += block) {
    let sumSq = 0;
    for (let j = 0; j < block; j++) {
      const v = mono[i + j];
      sumSq += v * v;
    }
    if (sumSq / block > threshSq) {
      // Back up slightly to include the initial attack transient
      const start = Math.max(0, i - Math.round(sampleRate * 0.1));
      return Math.min(start, Math.max(0, len - windowFrames));
    }
  }
  return 0;
}

/**
 * Simple boxcar decimation by integer factor `factor`.
 * @param {Float32Array} src
 * @param {number} start
 * @param {number} length
 * @param {number} factor
 * @returns {Float64Array}
 */
function decimateSegment(src, start, length, factor) {
  const outLen = Math.floor(length / factor);
  const out = new Float64Array(outLen);
  const inv = 1 / factor;
  for (let i = 0; i < outLen; i++) {
    let acc = 0;
    const base = start + i * factor;
    for (let k = 0; k < factor; k++) {
      acc += src[base + k];
    }
    out[i] = acc * inv;
  }
  return out;
}

/**
 * Evaluates normalized Pearson correlation between monoA and monoB at exact integer lag:
 *   r(lag) = sum_i A[i] * B[i + lag] / sqrt(sum A^2 * sum B^2)
 * over the segment `[segStart, segEnd)` of A.
 */
function normalizedCorrelationAtLag(monoA, monoB, segStart, segEnd, lag) {
  const iStart = Math.max(segStart, -lag);
  const iEnd = Math.min(segEnd, monoB.length - lag);
  if (iEnd - iStart < 16) return 0;

  let dot = 0;
  let eA = 0;
  let eB = 0;
  for (let i = iStart; i < iEnd; i++) {
    const a = monoA[i];
    const b = monoB[i + lag];
    dot += a * b;
    eA += a * a;
    eB += b * b;
  }
  if (eA <= 1e-18 || eB <= 1e-18) return 0;
  return dot / Math.sqrt(eA * eB);
}

/**
 * Automatically aligns Compare B to Reference A via coarse-to-fine FFT cross-correlation.
 *
 * @param {Float32Array[]} channelsA
 * @param {Float32Array[]} channelsB
 * @param {number} sampleRate
 * @param {{
 *   maxOffsetSec?: number,
 *   windowSec?: number
 * }} [options]
 * @returns {{
 *   offsetSamples: number,
 *   subSampleOffsetSamples: number,
 *   offsetMs: number,
 *   subSampleOffsetMs: number,
 *   polarityInverted: boolean,
 *   correlation: number,
 *   confidence: number,
 *   sampleRate: number
 * }}
 */
export function alignTracks(channelsA, channelsB, sampleRate, options = {}) {
  const maxOffsetSec = options.maxOffsetSec ?? 2.5;
  const windowSec = options.windowSec ?? 8.0;

  const monoA = sumToMono(channelsA);
  const monoB = sumToMono(channelsB);

  const emptyResult = {
    offsetSamples: 0,
    subSampleOffsetSamples: 0,
    offsetMs: 0,
    subSampleOffsetMs: 0,
    polarityInverted: false,
    correlation: 0,
    confidence: 0,
    sampleRate,
  };

  if (monoA.length < 32 || monoB.length < 32 || !sampleRate) {
    return emptyResult;
  }

  // Clamp max search lag so at least 20% of the shorter track can still overlap
  const minLen = Math.min(monoA.length, monoB.length);
  const maxLag = Math.min(
    Math.round(maxOffsetSec * sampleRate),
    Math.max(16, Math.floor(minLen * 0.8))
  );

  // Choose an active musical window in A
  const coarseWinFrames = Math.min(monoA.length, Math.round(windowSec * sampleRate));
  const aStart = findActiveStart(monoA, sampleRate, coarseWinFrames);
  const aLen = Math.min(coarseWinFrames, monoA.length - aStart);

  // Check if A has any signal energy
  let aEnergy = 0;
  for (let i = aStart; i < aStart + aLen; i++) aEnergy += monoA[i] * monoA[i];
  if (aEnergy <= 1e-16) return emptyResult;

  // Stage 1: Coarse decimated FFT cross-correlation
  const decim = sampleRate >= 80000 ? 16 : 8;
  const bStart = Math.max(0, aStart - maxLag);
  const bEnd = Math.min(monoB.length, aStart + aLen + maxLag);
  const bLen = bEnd - bStart;

  const candidateOffsets = [0];

  if (aLen >= decim * 32 && bLen >= decim * 32) {
    const decA = decimateSegment(monoA, aStart, aLen, decim);
    const decB = decimateSegment(monoB, bStart, bLen, decim);

    // Subtract mean to avoid DC bias in coarse correlation
    let meanA = 0;
    for (let i = 0; i < decA.length; i++) meanA += decA[i];
    meanA /= decA.length;
    for (let i = 0; i < decA.length; i++) decA[i] -= meanA;

    let meanB = 0;
    for (let i = 0; i < decB.length; i++) meanB += decB[i];
    meanB /= decB.length;
    for (let i = 0; i < decB.length; i++) decB[i] -= meanB;

    const { corr, fftSize } = crossCorrelateFFT(decA, decB);

    // Collect top 4 distinct coarse peaks by |corr| within [-maxLag, +maxLag]
    const baseOffset = bStart - aStart;
    const minSepBins = Math.max(4, Math.round(0.02 * (sampleRate / decim)));
    const minLagBins = Math.ceil((-maxLag - baseOffset) / decim);
    const maxLagBins = Math.floor((maxLag - baseOffset) / decim);

    const peaks = [];
    for (let m = minLagBins; m <= maxLagBins; m++) {
      // Require meaningful overlap in decimated bins
      const overlapBins = Math.min(decA.length, decB.length - m) - Math.max(0, -m);
      if (overlapBins < Math.max(16, Math.floor(decA.length * 0.25))) continue;

      const idx = m >= 0 ? m : fftSize + m;
      if (idx < 0 || idx >= fftSize) continue;
      // Normalize roughly by overlap length so edge lags aren't penalized unfairly
      const score = Math.abs(corr[idx]) / Math.sqrt(overlapBins);

      if (peaks.length < 4 || score > peaks[peaks.length - 1].score) {
        // Check if near an existing peak
        let replaced = false;
        for (let p = 0; p < peaks.length; p++) {
          if (Math.abs(peaks[p].m - m) <= minSepBins) {
            if (score > peaks[p].score) {
              peaks[p] = { m, score };
            }
            replaced = true;
            break;
          }
        }
        if (!replaced) {
          peaks.push({ m, score });
        }
        peaks.sort((x, y) => y.score - x.score);
        if (peaks.length > 4) peaks.length = 4;
      }
    }

    for (const p of peaks) {
      const approxOffset = baseOffset + p.m * decim;
      if (approxOffset >= -maxLag && approxOffset <= maxLag) {
        candidateOffsets.push(approxOffset);
      }
    }
  } else {
    // Very short clip: run full-rate FFT cross-correlation directly
    const { corr, fftSize } = crossCorrelateFFT(monoA, monoB);
    let bestLag = 0;
    let bestMag = -1;
    for (let lag = -maxLag; lag <= maxLag; lag++) {
      const idx = lag >= 0 ? lag : fftSize + lag;
      const mag = Math.abs(corr[idx]);
      if (mag > bestMag) {
        bestMag = mag;
        bestLag = lag;
      }
    }
    candidateOffsets.push(bestLag);
  }

  // Stage 2: Fine full-rate sample search around each coarse candidate
  const fineWinFrames = Math.min(aLen, Math.round(2.5 * sampleRate));
  const fineStart = aStart;
  const fineEnd = fineStart + fineWinFrames;
  const fineRadius = Math.max(32, decim * 4);

  let bestLag = 0;
  let bestSignedCorr = 0;
  let bestAbsCorr = -1;
  const tested = new Set();

  for (const center of candidateOffsets) {
    const lo = Math.max(-maxLag, center - fineRadius);
    const hi = Math.min(maxLag, center + fineRadius);
    for (let lag = lo; lag <= hi; lag++) {
      if (tested.has(lag)) continue;
      tested.add(lag);
      const r = normalizedCorrelationAtLag(monoA, monoB, fineStart, fineEnd, lag);
      const absR = Math.abs(r);
      if (absR > bestAbsCorr) {
        bestAbsCorr = absR;
        bestSignedCorr = r;
        bestLag = lag;
      }
    }
  }

  // Parabolic sub-sample interpolation around bestLag
  let frac = 0;
  if (bestAbsCorr > 0.05 && bestLag > -maxLag && bestLag < maxLag) {
    const sign = bestSignedCorr >= 0 ? 1 : -1;
    const y0 = sign * normalizedCorrelationAtLag(monoA, monoB, fineStart, fineEnd, bestLag - 1);
    const y1 = sign * bestSignedCorr;
    const y2 = sign * normalizedCorrelationAtLag(monoA, monoB, fineStart, fineEnd, bestLag + 1);
    const denom = y0 - 2 * y1 + y2;
    if (Math.abs(denom) > 1e-12 && y1 >= y0 && y1 >= y2) {
      frac = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
    }
  }

  const subSampleOffsetSamples = bestLag + frac;

  return {
    offsetSamples: bestLag,
    subSampleOffsetSamples,
    offsetMs: (bestLag / sampleRate) * 1000,
    subSampleOffsetMs: (subSampleOffsetSamples / sampleRate) * 1000,
    polarityInverted: bestSignedCorr < 0,
    correlation: bestSignedCorr,
    confidence: Math.max(0, bestAbsCorr),
    sampleRate,
  };
}
