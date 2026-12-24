/**
 * Delta Only playback path: makeup gain -> limiter -> makeup trim -> soft clipper.
 * Below the limiter threshold the played level is the residual plus the makeup gain, nothing more.
 */

export const DELTA_LIMITER = Object.freeze({
  threshold: -3,
  knee: 0,
  ratio: 20,
  attack: 0.001,
  release: 0.08,
});

// The clipper is a straight line up to the knee, then bends towards the ceiling.
export const DELTA_CLIP_KNEE = 0.75;
export const DELTA_CLIP_CEILING = 0.92;

/**
 * Fixed gain a DynamicsCompressorNode adds to its output, in dB, for a hard knee.
 * Web Audio API, "computing the makeup gain": (1 / curve(1.0)) ^ 0.6.
 * https://www.w3.org/TR/webaudio/#DynamicsCompressorNode-processing
 * @param {number} thresholdDb
 * @param {number} ratio
 * @returns {number}
 */
export function compressorMakeupDb(thresholdDb, ratio) {
  const outputAtFullScaleDb = thresholdDb - thresholdDb / ratio;
  return -0.6 * outputAtFullScaleDb;
}

/**
 * Soft clipper transfer function.
 * @param {number} x
 * @returns {number}
 */
export function softClip(x) {
  const mag = Math.abs(x);
  if (mag <= DELTA_CLIP_KNEE) return x;
  const span = DELTA_CLIP_CEILING - DELTA_CLIP_KNEE;
  return Math.sign(x) * (DELTA_CLIP_KNEE + span * Math.tanh((mag - DELTA_CLIP_KNEE) / span));
}

/**
 * WaveShaperNode curve for softClip. WaveShaperNode holds the end values for input beyond +/-1,
 * so the output never passes DELTA_CLIP_CEILING.
 * @param {number} [points]
 * @returns {Float32Array}
 */
export function createSoftClipCurve(points = 8193) {
  const curve = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    curve[i] = softClip((i * 2) / (points - 1) - 1);
  }
  return curve;
}

/**
 * Builds the Delta Only path in a Web Audio context.
 * @param {BaseAudioContext} ctx
 * @returns {{input: GainNode, output: WaveShaperNode, limiter: DynamicsCompressorNode}}
 */
export function createDeltaPath(ctx) {
  const input = ctx.createGain();
  const limiter = ctx.createDynamicsCompressor();
  const trim = ctx.createGain();
  const output = ctx.createWaveShaper();

  for (const [name, value] of Object.entries(DELTA_LIMITER)) {
    limiter[name].value = value;
  }
  trim.gain.value = 10 ** (-compressorMakeupDb(DELTA_LIMITER.threshold, DELTA_LIMITER.ratio) / 20);
  output.curve = createSoftClipCurve();
  // Oversampling filters can ring past the ceiling.
  output.oversample = "none";

  input.connect(limiter);
  limiter.connect(trim);
  trim.connect(output);
  return { input, output, limiter };
}
