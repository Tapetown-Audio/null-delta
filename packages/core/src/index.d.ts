export declare const FLOOR_DB: number;

export interface FrequencyBandDefinition {
  id: string;
  label: string;
  rangeLabel: string;
  lowHz: number;
  highHz: number;
}

export declare const FREQUENCY_BANDS: FrequencyBandDefinition[];

export interface DecodedWav {
  sampleRate: number;
  numChannels: number;
  bitDepth: number;
  formatTag: number;
  formatName: string;
  numFrames: number;
  durationSec: number;
  channels: Float32Array[];
}

export interface EncodeWavOptions {
  bitDepth?: 16 | 24 | 32;
  float?: boolean;
}

export interface AlignOptions {
  maxOffsetSec?: number;
  windowSec?: number;
}

export interface AlignmentResult {
  offsetSamples: number;
  subSampleOffsetSamples: number;
  offsetMs: number;
  subSampleOffsetMs: number;
  polarityInverted: boolean;
  correlation: number;
  confidence: number;
  sampleRate: number;
}

export type NullVerdict =
  | "bit-identical"
  | "dither-floor"
  | "subtle-delta"
  | "moderate-delta"
  | "major-difference";

export interface BandDeltaMetric extends FrequencyBandDefinition {
  aDb: number;
  deltaDb: number;
  deltaVsADb: number;
  shareOfDeltaPct: number;
}

export interface TimelineBucket {
  index: number;
  startSec: number;
  endSec: number;
  aRmsLinear: number;
  aPeakLinear: number;
  deltaRmsLinear: number;
  deltaPeakLinear: number;
  aRmsDbfs: number;
  deltaRmsDbfs: number;
  rejectionDb: number;
}

export interface ComputeNullOptions {
  offsetSamples?: number;
  matchGain?: boolean;
  manualTrimDb?: number;
  polarityFlip?: boolean;
  timelineBuckets?: number;
  fftSize?: number;
}

export interface NullAnalysisResult {
  sampleRate: number;
  numChannels: number;
  overlapStartA: number;
  overlapFrames: number;
  durationSec: number;
  offsetSamples: number;
  offsetMs: number;
  polarityFlip: boolean;
  detectedPolarityInverted: boolean;
  matchGain: boolean;
  manualTrimDb: number;
  optimalGainLinear: number;
  optimalTrimDb: number;
  levelDiffDb: number;
  appliedGainLinear: number;
  appliedTrimDb: number;
  aRmsDbfs: number;
  bRmsDbfs: number;
  aPeakDbfs: number;
  bPeakDbfs: number;
  nullDepthRmsDbfs: number;
  nullDepthPeakDbfs: number;
  rejectionRatioDb: number;
  leftRmsDbfs: number;
  rightRmsDbfs: number;
  leftPeakDbfs: number;
  rightPeakDbfs: number;
  verdict: NullVerdict;
  verdictLabel: string;
  verdictExplanation: string;
  bands: BandDeltaMetric[];
  timeline: TimelineBucket[];
  alignedAChannels: Float32Array[];
  alignedBChannels: Float32Array[];
  deltaChannels: Float32Array[];
}

export interface DemoTrack {
  name: string;
  sampleRate: number;
  numChannels: number;
  bitDepth: number;
  formatName: string;
  numFrames: number;
  durationSec: number;
  channels: Float32Array[];
}

export interface DemoScenario {
  id: string;
  title: string;
  description: string;
  sampleRate: number;
  expectedOffsetSamples: number;
  trackA: DemoTrack;
  trackB: DemoTrack;
}

export declare function nextPow2(n: number): number;
export declare function hannWindow(size: number): Float64Array;
export declare function fft(re: Float64Array | Float32Array, im: Float64Array | Float32Array): void;
export declare function ifft(re: Float64Array | Float32Array, im: Float64Array | Float32Array): void;
export declare function magnitudeSpectrum(
  samples: Float32Array | Float64Array,
  fftSize?: number
): Float64Array;
export declare function powerSpectrum(
  samples: Float32Array | Float64Array,
  offset: number,
  fftSize: number,
  window?: Float64Array
): Float64Array;
export declare function crossCorrelateFFT(
  a: Float32Array | Float64Array,
  b: Float32Array | Float64Array
): { corr: Float64Array; fftSize: number };

export declare function parseWav(input: ArrayBuffer | ArrayBufferView): DecodedWav;
export declare function encodeWav(
  channels: Float32Array[],
  sampleRate: number,
  options?: EncodeWavOptions
): ArrayBuffer;

export declare function sumToMono(channels: Float32Array[]): Float32Array;
export declare function alignTracks(
  channelsA: Float32Array[],
  channelsB: Float32Array[],
  sampleRate: number,
  options?: AlignOptions
): AlignmentResult;

export declare function linearToDbfs(linear: number): number;
export declare function dbToLinear(db: number): number;
export declare function classifyNullVerdict(
  rejectionRatioDb: number,
  nullDepthPeakDbfs: number
): { verdict: NullVerdict; label: string; explanation: string };
export declare function computeNull(
  channelsA: Float32Array[],
  channelsB: Float32Array[],
  sampleRate: number,
  options?: ComputeNullOptions
): NullAnalysisResult;
export declare function formatNullReport(
  result: NullAnalysisResult,
  meta?: {
    nameA?: string;
    nameB?: string;
    alignment?: AlignmentResult;
  }
): string;

export declare function generateMixRevisionDemo(sampleRate?: number): DemoScenario;
export declare function generateLossyCodecDemo(sampleRate?: number): DemoScenario;

export declare const DELTA_LIMITER: Readonly<{
  threshold: number;
  knee: number;
  ratio: number;
  attack: number;
  release: number;
}>;
export declare const DELTA_CLIP_KNEE: number;
export declare const DELTA_CLIP_CEILING: number;
export declare function compressorMakeupDb(thresholdDb: number, ratio: number): number;
export declare function softClip(x: number): number;
export declare function createSoftClipCurve(points?: number): Float32Array;
export declare function createDeltaPath(ctx: BaseAudioContext): {
  input: GainNode;
  output: WaveShaperNode;
  limiter: DynamicsCompressorNode;
};
