// Reads the length of an uploaded recording from its container.
// Supports MP4/M4A (mvhd, falling back to the audio track's mdhd) and raw
// ADTS AAC (frame count). Never throws: unreadable input gives null.

// Seconds of audio, or null if the container can't be read.
export function measureDurationSeconds(bytes) {
  try {
    if (!(bytes instanceof Uint8Array)) {
      if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
      else return null;
    }
    if (bytes.length < 8) return null;
    if (isAdtsSync(bytes, 0)) return adtsDuration(bytes);
    return mp4Duration(bytes);
  } catch {
    return null;
  }
}

// --- MP4 / M4A ---

function mp4Duration(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const moov = findBox(bytes, view, 0, bytes.length, 'moov');
  if (!moov) return null;

  const mvhd = findBox(bytes, view, moov.start, moov.end, 'mvhd');
  const fromMvhd = mvhd ? readHeaderDuration(view, mvhd) : null;
  if (fromMvhd !== null) return fromMvhd;

  // mvhd missing or zero (some writers leave it empty): use the audio track.
  for (const trak of childBoxes(bytes, view, moov.start, moov.end, 'trak')) {
    const mdia = findBox(bytes, view, trak.start, trak.end, 'mdia');
    if (!mdia) continue;
    const hdlr = findBox(bytes, view, mdia.start, mdia.end, 'hdlr');
    // hdlr: version/flags (4), pre_defined (4), handler_type (4).
    if (hdlr && hdlr.end - hdlr.start >= 12 && fourcc(bytes, hdlr.start + 8) !== 'soun') continue;
    const mdhd = findBox(bytes, view, mdia.start, mdia.end, 'mdhd');
    const seconds = mdhd ? readHeaderDuration(view, mdhd) : null;
    if (seconds !== null) return seconds;
  }
  return null;
}

// mvhd and mdhd share the layout we need:
// v0: version/flags(4) created(4) modified(4) timescale(4) duration(4)
// v1: version/flags(4) created(8) modified(8) timescale(4) duration(8)
function readHeaderDuration(view, box) {
  const size = box.end - box.start;
  const version = view.getUint8(box.start);
  let timescale;
  let duration;
  if (version === 1) {
    if (size < 32) return null;
    timescale = view.getUint32(box.start + 20);
    const raw = view.getBigUint64(box.start + 24);
    if (raw === 0xffffffffffffffffn) return null; // "unknown"
    duration = Number(raw);
  } else if (version === 0) {
    if (size < 20) return null;
    timescale = view.getUint32(box.start + 12);
    duration = view.getUint32(box.start + 16);
    if (duration === 0xffffffff) return null; // "unknown"
  } else {
    return null;
  }
  if (!timescale || !duration) return null;
  const seconds = duration / timescale;
  return Number.isFinite(seconds) ? seconds : null;
}

// The first box of `type` directly inside [start, end), or null.
function findBox(bytes, view, start, end, type) {
  for (const box of childBoxes(bytes, view, start, end, type)) return box;
  return null;
}

// Child boxes of `type` in [start, end). Each yields { start, end } of the
// box's payload. Stops at the first malformed header, so garbage or truncated
// input ends the walk instead of looping.
function* childBoxes(bytes, view, start, end, type) {
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    const boxType = fourcc(bytes, offset + 4);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) return;
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = end - offset; // box runs to the end of its parent
    }
    if (size < header) return;
    const boxEnd = Math.min(offset + size, end);
    if (boxType === type) yield { start: offset + header, end: boxEnd };
    offset += size; // size >= 8, so the walk always moves forward
  }
}

function fourcc(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

// --- ADTS AAC ---

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function isAdtsSync(bytes, offset) {
  // 12-bit syncword 0xFFF and layer bits 00.
  return offset + 1 < bytes.length && bytes[offset] === 0xff && (bytes[offset + 1] & 0xf6) === 0xf0;
}

function adtsDuration(bytes) {
  let offset = 0;
  let frames = 0;
  let sampleRate = null;
  while (offset + 7 <= bytes.length && isAdtsSync(bytes, offset)) {
    const rateIndex = (bytes[offset + 2] >> 2) & 0x0f;
    const rate = ADTS_SAMPLE_RATES[rateIndex];
    if (!rate) break;
    sampleRate ??= rate;
    const frameLength =
      ((bytes[offset + 3] & 0x03) << 11) | (bytes[offset + 4] << 3) | (bytes[offset + 5] >> 5);
    if (frameLength < 7) break;
    // Raw data blocks per frame minus one; each block is 1024 samples.
    const blocks = (bytes[offset + 6] & 0x03) + 1;
    frames += blocks;
    offset += frameLength;
  }
  if (!frames || !sampleRate) return null;
  return (frames * 1024) / sampleRate;
}

// --- Splitting long recordings ---

// No accepted note is longer than this (notes.js MAX_SECONDS). A file whose
// frames add up to more is crafted or broken: it is not split, so one upload
// can never fan out into many calls or fill the Worker's memory.
const SPLIT_MAX_SECONDS = 61 * 60;

/**
 * Splits a recording into pieces of about `maxSeconds` (the last up to 1.25x), at AAC frame
 * boundaries, each a standalone ADTS AAC stream that Whisper can decode on
 * its own. Returns [{ bytes: Uint8Array, startSeconds }] in order, or null if
 * the audio can't be read or its frames add up to more than 61 minutes (the
 * caller then sends it whole). Never throws.
 */
export function splitAudio(bytes, maxSeconds) {
  try {
    if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
    if (!(bytes instanceof Uint8Array) || bytes.length < 8) return null;
    const maxFrames = (rate) => Math.ceil((SPLIT_MAX_SECONDS * rate) / 1024);
    const stream = isAdtsSync(bytes, 0) ? adtsFrames(bytes, maxFrames) : mp4AacFrames(bytes, maxFrames);
    if (!stream || stream.frames.length === 0) return null;
    const perPiece = Math.max(1, Math.floor((maxSeconds * stream.sampleRate) / 1024));
    // Piece boundaries; a last piece under a quarter of the length joins the
    // one before it, so no piece is a stray second or two.
    const starts = [];
    for (let first = 0; first < stream.frames.length; first += perPiece) starts.push(first);
    if (starts.length > 1 && stream.frames.length - starts[starts.length - 1] < perPiece / 4) starts.pop();
    return starts.map((first, i) => ({
      bytes: stream.toAdts(stream.frames.slice(first, starts[i + 1] ?? stream.frames.length)),
      startSeconds: (first * 1024) / stream.sampleRate,
    }));
  } catch {
    return null;
  }
}

// ADTS input: the frames as they are (one raw data block per frame assumed,
// which is what iOS writes).
function adtsFrames(bytes, maxFrames) {
  const frames = [];
  let offset = 0;
  let sampleRate = null;
  while (offset + 7 <= bytes.length && isAdtsSync(bytes, offset)) {
    sampleRate ??= ADTS_SAMPLE_RATES[(bytes[offset + 2] >> 2) & 0x0f];
    if (!sampleRate || frames.length >= maxFrames(sampleRate)) return null;
    const frameLength = ((bytes[offset + 3] & 0x03) << 11) | (bytes[offset + 4] << 3) | (bytes[offset + 5] >> 5);
    if (frameLength < 7 || offset + frameLength > bytes.length) break;
    frames.push([offset, frameLength]);
    offset += frameLength;
  }
  if (!sampleRate) return null;
  return { frames, sampleRate, toAdts: (list) => concatRanges(bytes, list) };
}

// MP4/M4A input: the audio track's AAC samples, from its sample tables.
function mp4AacFrames(bytes, maxFrames) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const moov = findBox(bytes, view, 0, bytes.length, 'moov');
  if (!moov) return null;
  for (const trak of childBoxes(bytes, view, moov.start, moov.end, 'trak')) {
    const mdia = findBox(bytes, view, trak.start, trak.end, 'mdia');
    const minf = mdia && findBox(bytes, view, mdia.start, mdia.end, 'minf');
    const stbl = minf && findBox(bytes, view, minf.start, minf.end, 'stbl');
    if (!stbl) continue;
    const config = aacConfig(bytes, view, stbl);
    if (!config) continue;
    const offsets = sampleRanges(bytes, view, stbl, maxFrames(ADTS_SAMPLE_RATES[config.rateIndex]));
    if (!offsets) continue;
    return {
      frames: offsets,
      sampleRate: ADTS_SAMPLE_RATES[config.rateIndex],
      toAdts: (list) => framesToAdts(bytes, list, config),
    };
  }
  return null;
}

// stsd > mp4a > esds > DecoderSpecificInfo: AAC object type, sample rate
// index and channels (the AudioSpecificConfig's first 13 bits).
function aacConfig(bytes, view, stbl) {
  const stsd = findBox(bytes, view, stbl.start, stbl.end, 'stsd');
  if (!stsd) return null;
  // stsd: version/flags (4), entry count (4), then sample entries.
  const mp4a = findBox(bytes, view, stsd.start + 8, stsd.end, 'mp4a');
  if (!mp4a) return null;
  // AudioSampleEntry: 28 bytes before its child boxes (v0).
  const esds = findBox(bytes, view, mp4a.start + 28, mp4a.end, 'esds');
  if (!esds) return null;
  // Find the DecoderSpecificInfo descriptor (tag 0x05) in the ES descriptor.
  for (let i = esds.start + 4; i < esds.end - 2; i++) {
    if (bytes[i] !== 0x05) continue;
    let j = i + 1;
    let length = 0;
    for (let k = 0; k < 4 && j < esds.end; k++) {
      const b = bytes[j++];
      length = (length << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    if (length < 2 || j + 2 > esds.end) continue;
    const objectType = bytes[j] >> 3;
    const rateIndex = ((bytes[j] & 0x07) << 1) | (bytes[j + 1] >> 7);
    const channels = (bytes[j + 1] >> 3) & 0x0f;
    if (objectType < 1 || objectType > 4 || !ADTS_SAMPLE_RATES[rateIndex] || channels < 1 || channels > 7) return null;
    return { objectType, rateIndex, channels };
  }
  return null;
}

// [offset, size] of every sample, from stsz, stsc and stco/co64.
function sampleRanges(bytes, view, stbl, maxFrames) {
  const stsz = findBox(bytes, view, stbl.start, stbl.end, 'stsz');
  const stsc = findBox(bytes, view, stbl.start, stbl.end, 'stsc');
  const stco = findBox(bytes, view, stbl.start, stbl.end, 'stco');
  const co64 = findBox(bytes, view, stbl.start, stbl.end, 'co64');
  if (!stsz || !stsc || !(stco || co64)) return null;

  const fixedSize = view.getUint32(stsz.start + 4);
  const count = view.getUint32(stsz.start + 8);
  if (count > maxFrames) return null;
  const sizeOf = (i) => (fixedSize || view.getUint32(stsz.start + 12 + 4 * i));
  if (!fixedSize && stsz.start + 12 + 4 * count > stsz.end) return null;

  const chunkBox = co64 ?? stco;
  const chunkCount = view.getUint32(chunkBox.start + 4);
  const chunkOffset = (i) =>
    co64 ? Number(view.getBigUint64(chunkBox.start + 8 + 8 * i)) : view.getUint32(chunkBox.start + 8 + 4 * i);
  if (chunkBox.start + 8 + (co64 ? 8 : 4) * chunkCount > chunkBox.end) return null;

  const entries = view.getUint32(stsc.start + 4);
  if (stsc.start + 8 + 12 * entries > stsc.end || entries === 0) return null;
  const entry = (k) => ({
    firstChunk: view.getUint32(stsc.start + 8 + 12 * k),
    perChunk: view.getUint32(stsc.start + 12 + 12 * k),
  });

  const ranges = [];
  let sample = 0;
  for (let k = 0; k < entries && sample < count; k++) {
    const { firstChunk, perChunk } = entry(k);
    const lastChunk = k + 1 < entries ? entry(k + 1).firstChunk - 1 : chunkCount;
    for (let chunk = firstChunk; chunk <= lastChunk && sample < count; chunk++) {
      let offset = chunkOffset(chunk - 1);
      for (let s = 0; s < perChunk && sample < count; s++, sample++) {
        const size = sizeOf(sample);
        if (offset + size > bytes.length) return null;
        ranges.push([offset, size]);
        offset += size;
      }
    }
  }
  return ranges.length === count ? ranges : null;
}

// Each raw AAC frame with a 7-byte ADTS header in front (no CRC).
function framesToAdts(bytes, list, config) {
  let total = 0;
  for (const [, size] of list) total += size + 7;
  const out = new Uint8Array(total);
  let at = 0;
  for (const [offset, size] of list) {
    const length = size + 7;
    out[at] = 0xff;
    out[at + 1] = 0xf1; // MPEG-4, layer 0, no CRC
    out[at + 2] = ((config.objectType - 1) << 6) | (config.rateIndex << 2) | (config.channels >> 2);
    out[at + 3] = ((config.channels & 0x03) << 6) | (length >> 11);
    out[at + 4] = (length >> 3) & 0xff;
    out[at + 5] = ((length & 0x07) << 5) | 0x1f;
    out[at + 6] = 0xfc;
    out.set(bytes.subarray(offset, offset + size), at + 7);
    at += length;
  }
  return out;
}

function concatRanges(bytes, list) {
  let total = 0;
  for (const [, size] of list) total += size;
  const out = new Uint8Array(total);
  let at = 0;
  for (const [offset, size] of list) {
    out.set(bytes.subarray(offset, offset + size), at);
    at += size;
  }
  return out;
}
