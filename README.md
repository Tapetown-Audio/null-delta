# null-delta (Null & Delta Lab)

A null test lines up two audio files, flips the polarity of one and adds them together, so everything identical cancels and only the difference is left. Use it at [null.tapetownstudio.com](https://null.tapetownstudio.com/).

Browser-local sample-accurate audio null-test, mix-revision delta listener, and lossy-codec artifact auditor (`@tapetown-audio/null-delta`), built by [Tapetown Studio](https://www.tapetownstudio.com/).

Live workbench: **https://null.tapetownstudio.com/**

- **100% browser-local:** Zero file uploads, zero accounts, zero tracking cookies. Unreleased mixes, stems, and masters stay on your machine.
- **Zero runtime dependencies:** Pure JavaScript ESM core (`packages/core`) with TypeScript declarations (`src/index.d.ts`), running identically in Node.js 18+ and modern browsers.
- **Native WAV + Browser Audio Decoding:** Parses 16/24/32-bit PCM and 32/64-bit IEEE float WAV (`WAVE_FORMAT_EXTENSIBLE`, BWF, RF64) directly, and decodes MP3, AAC, M4A, FLAC, OGG, and AIFF via Web Audio `decodeAudioData()`.

## Features

1. **Coarse-to-Fine FFT Cross-Correlation Alignment (`align.js`)**
   - Searches up to +/-2.5 seconds across an active musical window to catch DAW head-silence shifts and MP3/AAC/Opus encoder priming delay (typically 528 to 2,112 samples).
   - Refines to exact integer sample offset plus parabolic sub-sample interpolation report (`subSampleOffsetSamples`, `offsetMs`).
   - Detects inverted polarity (`polarityInverted: true/false`) automatically.
2. **Polarity-Flip Null Computation & Least-Squares Gain Match (`null.js`)**
   - Computes `delta[i] = A[i] - gain * B[i + offset]` (180 deg) or `A[i] + gain * B[i + offset]` (0 deg).
   - Solves exact optimal scalar gain `g = dot(A, B) / dot(B, B)` to `0.01 dB` precision so simple fader trims do not obscure EQ, compression, or codec artifacts.
   - Reports RMS & Peak null depth (clamped to `-144.0 dBFS` for bit-identical files), per-channel L/R null depth, rejection ratio (`RMS(A) - RMS(Delta)`), and plain-English verdict classification (`bit-identical`, `dither-floor`, `subtle-delta`, `moderate-delta`, `major-difference`).
3. **7-Band Frequency Delta Profile & Timeline Envelope**
   - Welch-averaged per-channel Hann FFT power across 7 studio bands: Sub (20-60 Hz), Bass (60-160 Hz), Low-Mid (160-500 Hz), Mid (500 Hz-2 kHz), Presence (2-6 kHz), Air (6-12 kHz), and Ultra-High (12-20 kHz).
   - 200-bucket binned RMS envelope plotting Track A vs. Delta spikes across the song timeline.
4. **Zero-Click 3-Way Auditioning & 24-Bit WAV Export**
   - Switch instantly between `[A]`, `[B]`, and `[DELTA ONLY]` (`1`, `2`, `3`, `Space`, `L`).
   - Delta Audition Makeup Gain (`0 dB`, `+12 dB`, `+24 dB`, `+36 dB`) routed through a Web Audio limiter and a soft clipper on the Delta path only. Below the limiter threshold (`-3 dBFS`) the boost is exactly the number on the button, and the output stays under full scale.
   - Export the sample-aligned residual as 24-bit PCM `delta-residual.wav` or copy a formatted plain-text engineering report.
5. **Two Built-In Deterministic Synthetic Demos (`demo.js`)**
   - **Mix Rev 1 vs. Rev 2 Demo:** 4-second stereo groove with `+1.8 dB` presence boost at 3.5 kHz, `+24.0 ms` head-silence shift, `-0.90 dB` master trim, and a Bar 2 chorus snare/vocal lift.
   - **Master WAV vs. Simulated Lossy Artifacts Demo:** Same 4-second master vs. simulated low-bitrate MP3 with `+1,152 samples` priming delay, zero-phase `15.5 kHz` low-pass cutoff, and high-frequency pre-echo smear.

## Library Usage (`@tapetown-audio/null-delta`)

```js
import { readFileSync, writeFileSync } from "node:fs";
import { parseWav, encodeWav, alignTracks, computeNull, formatNullReport } from "@tapetown-audio/null-delta";

const a = parseWav(readFileSync("mix-rev1.wav"));
const b = parseWav(readFileSync("mix-rev2.wav"));

const alignment = alignTracks(a.channels, b.channels, a.sampleRate);
const result = computeNull(a.channels, b.channels, a.sampleRate, {
  offsetSamples: alignment.offsetSamples,
  matchGain: true,
  polarityFlip: !alignment.polarityInverted,
});

console.log(formatNullReport(result, {
  nameA: "mix-rev1.wav",
  nameB: "mix-rev2.wav",
  alignment,
}));

const deltaWav = encodeWav(result.deltaChannels, a.sampleRate, { bitDepth: 24 });
writeFileSync("delta-residual.wav", Buffer.from(deltaWav));
```

## Development & Verification

```bash
# Sync packages/core/src/ -> site/public/core/
node site/build.mjs

# Run zero-dependency DSP test suite
node --test packages/core/test/null-delta.test.js

# Serve locally for testing
npm run dev
```

## About Tapetown Studio

Built by [Tapetown Studio](https://www.tapetownstudio.com/) in Denmark: mix studio in central Aarhus (open and operating), recording studio on Djursland, and [The Reserve](https://thereserve.dk/) at Friland on Djursland inside Mols Bjerge National Park (about 30 minutes from Aarhus, under 10 minutes from Aarhus Airport), opening in 2027.

- **Rasmus Bredvig** (producer and mixing engineer): https://www.tapetownstudio.com/rasmus-bredvig
- **Gustav Scheel** (mixing and mastering engineer): https://www.tapetownstudio.com/gustav-scheel
- Mastering is handled in-house (Gustav Scheel), and with Emil Thomsen at ET Mastering.

## License

MIT License. Self-hosted fonts (`Hanken Grotesk` and `IBM Plex Mono`) are licensed under the SIL Open Font License (see `site/public/fonts/OFL-*.txt`).
