/**
 * Zero-dependency WAV reader and encoder for Browser and Node.js.
 * Supports 16/24/32-bit signed PCM and 32/64-bit IEEE float,
 * including WAVE_FORMAT_EXTENSIBLE (0xFFFE), BWF, and RF64 headers.
 * Exports 24-bit PCM (default), 16-bit PCM, 32-bit PCM, or 32-bit IEEE float WAV.
 */

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

function readFourCC(view, offset) {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
}

function writeFourCC(view, offset, str) {
  for (let i = 0; i < 4; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function toDataView(input) {
  if (input instanceof DataView) return input;
  if (input instanceof ArrayBuffer) return new DataView(input);
  if (ArrayBuffer.isView(input)) {
    return new DataView(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError("WAV input must be an ArrayBuffer, TypedArray, Buffer, or DataView");
}

function readUint64LE(view, offset) {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 4294967296 + lo;
}

/**
 * Decodes a WAV binary buffer into normalized Float32Array channels [-1, 1].
 *
 * @param {ArrayBuffer | ArrayBufferView} input
 * @returns {{
 *   sampleRate: number,
 *   numChannels: number,
 *   bitDepth: number,
 *   formatTag: number,
 *   formatName: string,
 *   numFrames: number,
 *   durationSec: number,
 *   channels: Float32Array[]
 * }}
 */
export function parseWav(input) {
  const view = toDataView(input);
  const byteLength = view.byteLength;
  if (byteLength < 44) {
    throw new Error("WAV file is too short to contain a valid RIFF/WAVE header");
  }

  const riffId = readFourCC(view, 0);
  if (riffId !== "RIFF" && riffId !== "RF64") {
    throw new Error(`Unsupported container "${riffId}" (expected RIFF or RF64 WAV)`);
  }
  const waveId = readFourCC(view, 8);
  if (waveId !== "WAVE") {
    throw new Error(`Unsupported RIFF type "${waveId}" (expected WAVE)`);
  }

  let formatTag = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let blockAlign = 0;
  let bitDepth = 0;
  let dataOffset = -1;
  let dataSize = 0;
  let rf64DataSize = 0;

  let offset = 12;
  while (offset + 8 <= byteLength) {
    const chunkId = readFourCC(view, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyOffset = offset + 8;

    if (chunkId === "ds64" && riffId === "RF64" && bodyOffset + 24 <= byteLength) {
      rf64DataSize = readUint64LE(view, bodyOffset + 8);
    } else if (chunkId === "fmt ") {
      if (bodyOffset + 16 > byteLength) {
        throw new Error("Truncated WAV fmt chunk");
      }
      formatTag = view.getUint16(bodyOffset, true);
      numChannels = view.getUint16(bodyOffset + 2, true);
      sampleRate = view.getUint32(bodyOffset + 4, true);
      blockAlign = view.getUint16(bodyOffset + 12, true);
      bitDepth = view.getUint16(bodyOffset + 14, true);

      if (formatTag === WAVE_FORMAT_EXTENSIBLE) {
        if (chunkSize < 40 || bodyOffset + 40 > byteLength) {
          throw new Error("Truncated WAVE_FORMAT_EXTENSIBLE fmt chunk");
        }
        formatTag = view.getUint16(bodyOffset + 24, true);
      }
    } else if (chunkId === "data") {
      dataOffset = bodyOffset;
      dataSize = chunkSize === 0xffffffff && rf64DataSize > 0 ? rf64DataSize : chunkSize;
      break;
    }

    const paddedSize = chunkSize + (chunkSize & 1);
    const nextOffset = bodyOffset + paddedSize;
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  if (numChannels <= 0 || sampleRate <= 0 || bitDepth <= 0) {
    throw new Error("WAV file is missing a valid fmt chunk");
  }
  if (dataOffset < 0) {
    throw new Error("WAV file is missing a data chunk");
  }
  if (formatTag !== WAVE_FORMAT_PCM && formatTag !== WAVE_FORMAT_IEEE_FLOAT) {
    throw new Error(
      `Unsupported WAV format tag 0x${formatTag.toString(16)} (only PCM and IEEE Float are supported)`
    );
  }

  const bytesPerSample = bitDepth / 8;
  if (formatTag === WAVE_FORMAT_PCM && bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) {
    throw new Error(`Unsupported PCM bit depth ${bitDepth} (supported: 16, 24, 32-bit PCM)`);
  }
  if (formatTag === WAVE_FORMAT_IEEE_FLOAT && bitDepth !== 32 && bitDepth !== 64) {
    throw new Error(`Unsupported IEEE Float bit depth ${bitDepth} (supported: 32, 64-bit float)`);
  }

  const frameBytes = blockAlign > 0 ? blockAlign : numChannels * bytesPerSample;
  const availableBytes = Math.min(dataSize, byteLength - dataOffset);
  const numFrames = Math.floor(availableBytes / frameBytes);

  const channels = Array.from({ length: numChannels }, () => new Float32Array(numFrames));

  if (formatTag === WAVE_FORMAT_PCM && bitDepth === 16) {
    const scale = 1 / 32768;
    let pos = dataOffset;
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        channels[ch][i] = view.getInt16(pos, true) * scale;
        pos += 2;
      }
    }
  } else if (formatTag === WAVE_FORMAT_PCM && bitDepth === 24) {
    const scale = 1 / 8388608;
    let pos = dataOffset;
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const b0 = view.getUint8(pos);
        const b1 = view.getUint8(pos + 1);
        const b2 = view.getUint8(pos + 2);
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val |= 0xff000000;
        channels[ch][i] = val * scale;
        pos += 3;
      }
    }
  } else if (formatTag === WAVE_FORMAT_PCM && bitDepth === 32) {
    const scale = 1 / 2147483648;
    let pos = dataOffset;
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        channels[ch][i] = view.getInt32(pos, true) * scale;
        pos += 4;
      }
    }
  } else if (formatTag === WAVE_FORMAT_IEEE_FLOAT && bitDepth === 32) {
    let pos = dataOffset;
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        channels[ch][i] = view.getFloat32(pos, true);
        pos += 4;
      }
    }
  } else if (formatTag === WAVE_FORMAT_IEEE_FLOAT && bitDepth === 64) {
    let pos = dataOffset;
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        channels[ch][i] = view.getFloat64(pos, true);
        pos += 8;
      }
    }
  }

  const formatName =
    formatTag === WAVE_FORMAT_IEEE_FLOAT ? `${bitDepth}-bit IEEE Float` : `${bitDepth}-bit PCM`;

  return {
    sampleRate,
    numChannels,
    bitDepth,
    formatTag,
    formatName,
    numFrames,
    durationSec: numFrames / sampleRate,
    channels,
  };
}

/**
 * Encodes Float32Array channels into a standard RIFF WAV ArrayBuffer.
 * Defaults to 24-bit PCM so exported delta residuals preserve studio precision.
 *
 * @param {Float32Array[]} channels
 * @param {number} sampleRate
 * @param {{ bitDepth?: 16 | 24 | 32, float?: boolean }} [options]
 * @returns {ArrayBuffer}
 */
export function encodeWav(channels, sampleRate, options = {}) {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new Error("encodeWav requires at least one audio channel");
  }
  const bitDepth = options.bitDepth ?? 24;
  const isFloat = Boolean(options.float);
  if (isFloat && bitDepth !== 32) {
    throw new Error("IEEE Float WAV encoding requires bitDepth = 32");
  }
  if (!isFloat && bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) {
    throw new Error(`Unsupported PCM bitDepth ${bitDepth}`);
  }

  const numChannels = channels.length;
  const numFrames = channels[0].length;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const totalSize = 44 + dataSize;

  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);

  writeFourCC(view, 0, "RIFF");
  view.setUint32(4, totalSize - 8, true);
  writeFourCC(view, 8, "WAVE");
  writeFourCC(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, isFloat ? WAVE_FORMAT_IEEE_FLOAT : WAVE_FORMAT_PCM, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeFourCC(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let pos = 44;
  if (isFloat) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        view.setFloat32(pos, channels[ch][i], true);
        pos += 4;
      }
    }
  } else if (bitDepth === 16) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const clamped = Math.max(-1, Math.min(1, channels[ch][i]));
        const intVal = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
        view.setInt16(pos, Math.max(-32768, Math.min(32767, intVal)), true);
        pos += 2;
      }
    }
  } else if (bitDepth === 24) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const clamped = Math.max(-1, Math.min(1, channels[ch][i]));
        const intVal = clamped < 0 ? Math.round(clamped * 8388608) : Math.round(clamped * 8388607);
        const s = Math.max(-8388608, Math.min(8388607, intVal));
        view.setUint8(pos, s & 0xff);
        view.setUint8(pos + 1, (s >> 8) & 0xff);
        view.setUint8(pos + 2, (s >> 16) & 0xff);
        pos += 3;
      }
    }
  } else if (bitDepth === 32) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const clamped = Math.max(-1, Math.min(1, channels[ch][i]));
        const intVal =
          clamped < 0 ? Math.round(clamped * 2147483648) : Math.round(clamped * 2147483647);
        view.setInt32(pos, Math.max(-2147483648, Math.min(2147483647, intVal)), true);
        pos += 4;
      }
    }
  }

  return buffer;
}
