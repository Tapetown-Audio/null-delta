/**
 * @tapetown-audio/null-delta
 * Zero-dependency browser/Node DSP library for sample-accurate null testing,
 * mix-revision delta listening, and lossy-codec artifact auditing.
 */

export { nextPow2, hannWindow, fft, ifft, magnitudeSpectrum, powerSpectrum, crossCorrelateFFT } from "./fft.js";
export { parseWav, encodeWav } from "./wav.js";
export { sumToMono, alignTracks } from "./align.js";
export {
  FLOOR_DB,
  FREQUENCY_BANDS,
  linearToDbfs,
  dbToLinear,
  classifyNullVerdict,
  computeNull,
  formatNullReport,
} from "./null.js";
export {
  DELTA_LIMITER,
  DELTA_CLIP_KNEE,
  DELTA_CLIP_CEILING,
  compressorMakeupDb,
  softClip,
  createSoftClipCurve,
  createDeltaPath,
} from "./playback.js";
export { generateMixRevisionDemo, generateLossyCodecDemo } from "./demo.js";
