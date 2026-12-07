/**
 * Pure JavaScript radix-2 Cooley-Tukey FFT / IFFT, Hann windowing,
 * magnitude/power spectra, and FFT linear cross-correlation.
 * Zero runtime dependencies; works in Browser and Node.js.
 */

/**
 * Returns the smallest power of two >= n.
 * @param {number} n
 * @returns {number}
 */
export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Generates a periodic Hann window of length `size`.
 * @param {number} size
 * @returns {Float64Array}
 */
export function hannWindow(size) {
  const win = new Float64Array(size);
  if (size <= 1) {
    if (size === 1) win[0] = 1;
    return win;
  }
  const factor = (2 * Math.PI) / size;
  for (let i = 0; i < size; i++) {
    win[i] = 0.5 * (1 - Math.cos(factor * i));
  }
  return win;
}

/**
 * In-place radix-2 Cooley-Tukey FFT.
 * `re` and `im` must have the same power-of-two length.
 *
 * @param {Float64Array | Float32Array} re
 * @param {Float64Array | Float32Array} im
 */
export function fft(re, im) {
  const n = re.length;
  if (n <= 1) return;
  if ((n & (n - 1)) !== 0) {
    throw new Error(`FFT length must be a power of 2, got ${n}`);
  }

  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  // Iterative butterfly stages
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);

    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uIdx = i + j;
        const vIdx = uIdx + half;
        const vr = re[vIdx] * wRe - im[vIdx] * wIm;
        const vi = re[vIdx] * wIm + im[vIdx] * wRe;

        re[vIdx] = re[uIdx] - vr;
        im[vIdx] = im[uIdx] - vi;
        re[uIdx] += vr;
        im[uIdx] += vi;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * In-place radix-2 Inverse FFT (scaled by 1/N).
 *
 * @param {Float64Array | Float32Array} re
 * @param {Float64Array | Float32Array} im
 */
export function ifft(re, im) {
  const n = re.length;
  if (n <= 1) return;
  for (let i = 0; i < n; i++) im[i] = -im[i];
  fft(re, im);
  const invN = 1 / n;
  for (let i = 0; i < n; i++) {
    re[i] *= invN;
    im[i] = -im[i] * invN;
  }
}

/**
 * Computes single-sided Hann-windowed magnitude spectrum of a real frame.
 * Returns `fftSize / 2 + 1` bins normalized by coherent Hann gain.
 *
 * @param {Float32Array | Float64Array} samples
 * @param {number} [fftSize]
 * @returns {Float64Array}
 */
export function magnitudeSpectrum(samples, fftSize = nextPow2(samples.length)) {
  const n = nextPow2(fftSize);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const win = hannWindow(n);
  const copyLen = Math.min(samples.length, n);
  for (let i = 0; i < copyLen; i++) {
    re[i] = samples[i] * win[i];
  }
  fft(re, im);

  const bins = (n >> 1) + 1;
  const mag = new Float64Array(bins);
  // Coherent gain of Hann window is 0.5 -> scale single-sided bins by 2 / (0.5 * n) = 4 / n
  const scaleInterior = 4 / n;
  const scaleEdge = 2 / n;
  for (let k = 0; k < bins; k++) {
    const m = Math.hypot(re[k], im[k]);
    mag[k] = k === 0 || k === bins - 1 ? m * scaleEdge : m * scaleInterior;
  }
  return mag;
}

/**
 * Computes single-sided Hann-windowed power spectrum (mean-square amplitude per bin)
 * for a slice of `samples` starting at `offset`.
 *
 * @param {Float32Array | Float64Array} samples
 * @param {number} offset
 * @param {number} fftSize
 * @param {Float64Array} [window]
 * @returns {Float64Array}
 */
export function powerSpectrum(samples, offset, fftSize, window) {
  const n = nextPow2(fftSize);
  const win = window && window.length === n ? window : hannWindow(n);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const avail = Math.min(n, Math.max(0, samples.length - offset));
  for (let i = 0; i < avail; i++) {
    re[i] = samples[offset + i] * win[i];
  }
  fft(re, im);

  const bins = (n >> 1) + 1;
  const power = new Float64Array(bins);
  // Window energy sum(w^2) = 0.375 * n for Hann; Parseval: sum |X[k]|^2 / (n * sum(w^2))
  const norm = n * 0.375 * n;
  for (let k = 0; k < bins; k++) {
    const p = re[k] * re[k] + im[k] * im[k];
    const mult = k === 0 || k === bins - 1 ? 1 : 2;
    power[k] = (p * mult) / norm;
  }
  return power;
}

/**
 * Computes linear cross-correlation via zero-padded FFT:
 *   corr[lag] = sum_n a[n] * b[n + lag]
 * Positive lags `0 <= lag < b.length` live at index `lag`.
 * Negative lags `-a.length < lag < 0` live at index `fftSize + lag`.
 *
 * @param {Float32Array | Float64Array} a
 * @param {Float32Array | Float64Array} b
 * @returns {{ corr: Float64Array, fftSize: number }}
 */
export function crossCorrelateFFT(a, b) {
  const fftSize = nextPow2(a.length + b.length);
  const aRe = new Float64Array(fftSize);
  const aIm = new Float64Array(fftSize);
  const bRe = new Float64Array(fftSize);
  const bIm = new Float64Array(fftSize);

  for (let i = 0; i < a.length; i++) aRe[i] = a[i];
  for (let i = 0; i < b.length; i++) bRe[i] = b[i];

  fft(aRe, aIm);
  fft(bRe, bIm);

  // conj(A) * B -> IFFT peak at +lag where b[n + lag] aligns with a[n]
  for (let k = 0; k < fftSize; k++) {
    const ar = aRe[k];
    const ai = aIm[k];
    const br = bRe[k];
    const bi = bIm[k];
    aRe[k] = ar * br + ai * bi;
    aIm[k] = ar * bi - ai * br;
  }

  ifft(aRe, aIm);
  return { corr: aRe, fftSize };
}
