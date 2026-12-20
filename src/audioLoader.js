import fs from 'node:fs/promises';
import path from 'node:path';

const TARGET_SAMPLE_RATE = 8000;
const PCMU_FRAME_BYTES = 160; // 20 ms @ 8 kHz mono
const PCMU_SILENCE_BYTE = 0xff;
const ULAW_BIAS = 0x84;
const ULAW_CLIP = 32635;

/**
 * Encodes a single signed 16-bit linear PCM sample (-32768..32767) into 8-bit ITU-T G.711 u-law.
 */
function linear16ToUlaw(sample) {
  let pcm = sample;
  let sign = 0;

  if (pcm < 0) {
    pcm = -pcm;
    sign = 0x80;
  }

  if (pcm > ULAW_CLIP) pcm = ULAW_CLIP;
  pcm += ULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (pcm & expMask) === 0 && exponent > 0; exponent -= 1) {
    expMask >>= 1;
  }

  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/**
 * Walks RIFF/WAVE chunks to locate "fmt " and "data" regardless of extra metadata chunks.
 */
function parseWav(buffer) {
  if (
    buffer.length < 12 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('Invalid WAV file: missing RIFF/WAVE header');
  }

  let fmt = null;
  let dataBuffer = null;
  let offset = 12;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const chunkDataStart = offset + 8;
    const chunkDataEnd = Math.min(chunkDataStart + chunkSize, buffer.length);

    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || chunkDataStart + 16 > buffer.length) {
        throw new Error('Invalid WAV file: truncated fmt chunk');
      }
      fmt = {
        audioFormat: buffer.readUInt16LE(chunkDataStart),
        numChannels: buffer.readUInt16LE(chunkDataStart + 2),
        sampleRate: buffer.readUInt32LE(chunkDataStart + 4),
        bitsPerSample: buffer.readUInt16LE(chunkDataStart + 14),
      };
    } else if (chunkId === 'data') {
      dataBuffer = buffer.subarray(chunkDataStart, chunkDataEnd);
    }

    // RIFF chunks are word-aligned (padded to an even byte count)
    offset = chunkDataStart + chunkSize + (chunkSize % 2);
  }

  if (!fmt || !dataBuffer) {
    throw new Error('Invalid WAV file: missing fmt or data chunk');
  }

  return { fmt, dataBuffer };
}

function pcmBytesToMonoFloat(dataBuffer, numChannels, bitsPerSample) {
  const bytesPerSample = bitsPerSample / 8;
  const frameStride = bytesPerSample * numChannels;
  const totalFrames = Math.floor(dataBuffer.length / frameStride);
  const mono = new Float32Array(totalFrames);

  for (let i = 0; i < totalFrames; i += 1) {
    let sum = 0;
    const frameOffset = i * frameStride;

    for (let ch = 0; ch < numChannels; ch += 1) {
      const sampleOffset = frameOffset + ch * bytesPerSample;
      if (bitsPerSample === 16) {
        sum += dataBuffer.readInt16LE(sampleOffset);
      } else if (bitsPerSample === 8) {
        sum += (dataBuffer.readUInt8(sampleOffset) - 128) * 256;
      } else {
        throw new Error(`Unsupported WAV PCM bit depth: ${bitsPerSample} (expected 8 or 16)`);
      }
    }

    mono[i] = sum / numChannels;
  }

  return mono;
}

/**
 * Resamples mono samples to 8000 Hz using box averaging when downsampling
 * (natural anti-aliasing for integer ratios like 48k -> 8k) or linear interpolation.
 */
function resampleTo8k(monoSamples, sourceSampleRate) {
  if (sourceSampleRate === TARGET_SAMPLE_RATE) {
    return monoSamples;
  }

  const ratio = sourceSampleRate / TARGET_SAMPLE_RATE;
  const outLength = Math.floor(monoSamples.length / ratio);
  const out = new Float32Array(outLength);

  if (ratio > 1) {
    for (let i = 0; i < outLength; i += 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(Math.floor((i + 1) * ratio), monoSamples.length);
      let acc = 0;
      const count = Math.max(1, end - start);
      for (let j = start; j < end; j += 1) {
        acc += monoSamples[j];
      }
      out[i] = acc / count;
    }
  } else {
    for (let i = 0; i < outLength; i += 1) {
      const srcPos = i * ratio;
      const idx = Math.floor(srcPos);
      const frac = srcPos - idx;
      const s0 = monoSamples[idx] ?? 0;
      const s1 = monoSamples[Math.min(idx + 1, monoSamples.length - 1)] ?? s0;
      out[i] = s0 + (s1 - s0) * frac;
    }
  }

  return out;
}

function encodeMonoToUlaw(monoSamples) {
  const ulaw = Buffer.allocUnsafe(monoSamples.length);
  for (let i = 0; i < monoSamples.length; i += 1) {
    ulaw[i] = linear16ToUlaw(Math.round(monoSamples[i]));
  }
  return ulaw;
}

function padToPcmuFrameBoundary(ulawBuffer) {
  const remainder = ulawBuffer.length % PCMU_FRAME_BYTES;
  if (remainder === 0) return ulawBuffer;

  const padBytes = PCMU_FRAME_BYTES - remainder;
  const padding = Buffer.alloc(padBytes, PCMU_SILENCE_BYTE);
  return Buffer.concat([ulawBuffer, padding]);
}

function sliceIntoChunks(buffer, chunkSizeBytes) {
  const frames = [];
  for (let offset = 0; offset < buffer.length; offset += chunkSizeBytes) {
    const slice = buffer.subarray(offset, Math.min(offset + chunkSizeBytes, buffer.length));
    frames.push({
      byteLength: slice.length,
      base64: slice.toString('base64'),
    });
  }
  return frames;
}

/**
 * Loads a static audio file (.wav, .ulaw, .pcmu), normalizes it to 8 kHz mono G.711 u-law,
 * pads it to a 160-byte frame boundary with 0xFF silence, and pre-encodes Base64 chunks.
 */
export async function loadStaticAudio(filePath, chunkSizeBytes = PCMU_FRAME_BYTES) {
  const rawFile = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();

  let pcmuBuffer;
  let sourceDescription;

  if (ext === '.ulaw' || ext === '.pcmu' || ext === '.raw') {
    pcmuBuffer = rawFile;
    sourceDescription = `raw PCMU (${rawFile.length} bytes)`;
  } else if (ext === '.wav') {
    const { fmt, dataBuffer } = parseWav(rawFile);
    sourceDescription = `WAV format=${fmt.audioFormat} ${fmt.sampleRate}Hz ${fmt.numChannels}ch ${fmt.bitsPerSample}bit`;

    if (fmt.audioFormat === 7) {
      if (fmt.sampleRate !== TARGET_SAMPLE_RATE || fmt.numChannels !== 1) {
        throw new Error(
          `u-law WAV must be 8000 Hz mono, got ${fmt.sampleRate} Hz ${fmt.numChannels}ch`,
        );
      }
      pcmuBuffer = Buffer.from(dataBuffer);
    } else if (fmt.audioFormat === 1) {
      const mono = pcmBytesToMonoFloat(dataBuffer, fmt.numChannels, fmt.bitsPerSample);
      const resampled = resampleTo8k(mono, fmt.sampleRate);
      pcmuBuffer = encodeMonoToUlaw(resampled);
    } else {
      throw new Error(
        `Unsupported WAV audioFormat=${fmt.audioFormat}. Expected PCM (1) or G.711 u-law (7).`,
      );
    }
  } else {
    throw new Error(
      `Unsupported audio extension "${ext}". Use .wav, .ulaw, or .pcmu`,
    );
  }

  if (pcmuBuffer.length === 0) {
    throw new Error(`Loaded audio file "${filePath}" has 0 audio bytes`);
  }

  const alignedBuffer = padToPcmuFrameBoundary(pcmuBuffer);
  const frames = sliceIntoChunks(alignedBuffer, chunkSizeBytes);
  const durationMs = Math.round((alignedBuffer.length / TARGET_SAMPLE_RATE) * 1000);

  return {
    filePath,
    sourceDescription,
    pcmuBytes: alignedBuffer.length,
    durationMs,
    chunkCount: frames.length,
    frames,
  };
}
