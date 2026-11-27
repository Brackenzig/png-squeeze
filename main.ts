// PNG Squeeze v2 — a lossless PNG compressor for make.fun png-squeeze-01.
//
// v2 adds a zopfli-style optimal-parsing DEFLATE encoder (dynamic programming
// over the LZ77 match graph with iterative cost modelling) on top of v1.
// The optimal parse is spent where it buys the most: the best filter stream
// of each instance, in order of (raw stream length ascending, zlib-9 size
// descending), while the cumulative raw length of the streams we parse stays
// within OPT_RAW_BUDGET. The budget is a fixed byte count, NOT a wall clock,
// so the output is deterministic: the same input always takes the same
// decisions, and the grade-local L1 regrade reproduces byte for byte.
// zlib-9 stays as the fallback per instance: whichever of (zlib-9, optimal)
// is smaller wins, so no instance can regress below v1.
//
// Config A (in place, same entry): an eighth filter candidate — the
// brute-force per-row filter (each row's five trials compressed with zlib
// level 4 against the previous 32 KiB as dictionary, smallest wins) —
// built for non-palette instances only and kept only when it is actually
// smallest, so it can never hurt the score. The optimal-parse slot takes
// the brute stream when its zlib-9 is within 1% of the best stream's (see
// Phase 2). A LICENSE file (MIT) is included for submit prep.
//
// Design (written from first principles of the PNG/DEFLATE formats):
//   * Decode the stored input PNG to RGBA with our own parser (any colour type,
//     bit depth 8) and Node's built-in inflate for the zlib stream.
//   * Pick the smallest colour type per image, from the image itself:
//       - all grey and all opaque            -> grey (type 0, 1 byte/px)
//       - at most 256 distinct RGBA colours  -> palette (type 3, 1 byte/px) + tRNS when needed
//       - all grey with alpha                 -> grey+alpha (type 4, 2 bytes/px)
//       - all opaque, many colours           -> RGB (type 2, 3 bytes/px)
//       - otherwise                          -> RGBA (type 6, 4 bytes/px)
//     A fully transparent pixel's colour is preserved exactly, as the rules require.
//   * Per-row filter choice over all five PNG filters, scored by the classic
//     minimum-sum-of-absolute-signed-bytes heuristic (the libpng rule).
//     Plus a second adaptive choice scored by the row's Shannon entropy, and
//     five fixed one-filter-for-the-whole-image choices: a single filter held
//     across all rows can beat per-row choices, because identical rows then
//     filter identically and DEFLATE matches whole rows. Every candidate is
//     compressed for real and the smallest actual output wins — the heuristics
//     only propose, the byte count decides.
//   * The winning filtered stream is compressed with Node's built-in zlib at
//     level 9 (the strongest setting), trying a few settings (memory level,
//     filtered-data strategy) and keeping the smallest. One zlib stream, one
//     IDAT chunk.
//   * The PNG writer is our own: signature, IHDR, PLTE/tRNS when needed, IDAT,
//     IEND, each with a correct CRC-32. Only the chunks the checker accepts.
//   * Deterministic: every decision is a pure function of the input pixels;
//     no clock, no randomness, no environment-dependent choice.
//
// Entry point: node /bot/main.ts (or node main.ts locally).
// Reads  MAKEFUN_INPUT_DIR  (default /input)  — /input/<id>/image.png
// Writes MAKEFUN_OUTPUT_DIR (default /output) — /output/<id>/image.png
// 8 instances, one run, inside the 60 s wall budget (deterministic budget).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (PNG's ISO 3309, polynomial 0xEDB88320), table built once.
// ---------------------------------------------------------------------------
const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG decoding (input). Reads bit depth 8, colour types 0/2/3/4/6, any of the
// five row filters; expands everything to RGBA.
// ---------------------------------------------------------------------------
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  while (off + 8 <= bytes.length) {
    const len = (bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3];
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8];
      colourType = data[9];
      if (bitDepth !== 8) throw new Error('bit depth ' + bitDepth + ', expected 8');
      if (!(colourType in CHANNELS)) throw new Error('colour type ' + colourType);
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idatParts.map((p) => Buffer.from(p))));
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? row[i - ch] : 0;
      const b = prev[i];
      const c = i >= ch ? prev[i - ch] : 0;
      let v = src[i];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
      row[i] = v;
    }
    prev.set(row);
    const out = y * width * 4;
    if (colourType === 6) {
      rgba.set(row, out);
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[out + x * 4] = row[x * 3];
        rgba[out + x * 4 + 1] = row[x * 3 + 1];
        rgba[out + x * 4 + 2] = row[x * 3 + 2];
        rgba[out + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = row[x];
        rgba[out + x * 4] = g;
        rgba[out + x * 4 + 1] = g;
        rgba[out + x * 4 + 2] = g;
        rgba[out + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const g = row[x * 2];
        rgba[out + x * 4] = g;
        rgba[out + x * 4 + 1] = g;
        rgba[out + x * 4 + 2] = g;
        rgba[out + x * 4 + 3] = row[x * 2 + 1];
      }
    } else {
      // palette: PLTE holds RGB triples, tRNS (if any) one alpha per entry.
      for (let x = 0; x < width; x++) {
        const idx = row[x] * 3;
        rgba[out + x * 4] = palette![idx];
        rgba[out + x * 4 + 1] = palette![idx + 1];
        rgba[out + x * 4 + 2] = palette![idx + 2];
        rgba[out + x * 4 + 3] = trns && row[x] < trns.length ? trns[row[x]] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: distinct colours, opacity, greyness.
// ---------------------------------------------------------------------------
interface Analysis {
  counts: Map<number, number>;
  allOpaque: boolean;
  allGrey: boolean;
}

function analyze(rgba: Uint8Array): Analysis {
  const counts = new Map<number, number>();
  let allOpaque = true;
  let allGrey = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    const key = r * 16777216 + g * 65536 + b * 256 + a;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return { counts, allOpaque, allGrey };
}

// ---------------------------------------------------------------------------
// Colour-type choice + conversion to the chosen sample layout.
// ---------------------------------------------------------------------------
interface Plan {
  colourType: number;
  bpp: number; // bytes per pixel in the sample layout
  samples: Uint8Array;
  palette: { r: number; g: number; b: number; a: number }[] | null;
}

function planImage(img: DecodedImage, an: Analysis): Plan {
  const { width, height, rgba } = img;
  const n = width * height;
  // Grey and fully opaque -> grey, 1 byte/px, no palette overhead.
  if (an.allGrey && an.allOpaque) {
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
    return { colourType: 0, bpp: 1, samples, palette: null };
  }
  // At most 256 distinct RGBA colours -> palette, 1 byte/px, tRNS when needed.
  // Palette entries are ordered by descending frequency: the most common
  // colours get the lowest indices, which keeps filter residuals small.
  if (an.counts.size <= 256) {
    const entries = [...an.counts.entries()].sort((a, b) => b[1] - a[1]);
    const palette = entries.map(([key]) => ({
      r: Math.floor(key / 16777216),
      g: Math.floor(key / 65536) % 256,
      b: Math.floor(key / 256) % 256,
      a: key % 256,
    }));
    const indexOf = new Map<number, number>();
    entries.forEach(([key], i) => indexOf.set(key, i));
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = rgba[i * 4] * 16777216 + rgba[i * 4 + 1] * 65536 + rgba[i * 4 + 2] * 256 + rgba[i * 4 + 3];
      samples[i] = indexOf.get(key)!;
    }
    return { colourType: 3, bpp: 1, samples, palette };
  }
  // Grey with alpha -> grey+alpha, 2 bytes/px.
  if (an.allGrey) {
    const samples = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      samples[i * 2] = rgba[i * 4];
      samples[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { colourType: 4, bpp: 2, samples, palette: null };
  }
  // Opaque, many colours -> RGB, 3 bytes/px.
  if (an.allOpaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      samples[i * 3] = rgba[i * 4];
      samples[i * 3 + 1] = rgba[i * 4 + 1];
      samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { colourType: 2, bpp: 3, samples, palette: null };
  }
  // Otherwise RGBA, 4 bytes/px.
  return { colourType: 6, bpp: 4, samples: rgba.slice(), palette: null };
}

// ---------------------------------------------------------------------------
// PNG row filters + the minimum-sum-of-absolute-signed-bytes heuristic.
// ---------------------------------------------------------------------------
function filterRow(dst: Uint8Array, row: Uint8Array, prev: Uint8Array, bpp: number, filter: number): void {
  const n = row.length;
  if (filter === 0) {
    dst.set(row);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = a;
    else if (filter === 2) pred = b;
    else if (filter === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    dst[i] = (row[i] - pred) & 0xff;
  }
}

/** Sum of absolute values of the filtered bytes read as signed bytes. */
function scoreMsad(filtered: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// log2 table for the entropy scorer: log2(k) for k = 1..65536.
const LOG2_TABLE: Float64Array = (() => {
  const t = new Float64Array(65537);
  for (let k = 1; k <= 65536; k++) t[k] = Math.log2(k);
  return t;
})();

/**
 * Shannon entropy of a filtered row, in bits: sum over byte values of
 * count * log2(total / count). A proxy for the row's Huffman cost; it sees
 * what the sum-of-absolute-values misses (a row of few distinct bytes can
 * have large signed values yet compress to almost nothing).
 */
function scoreEntropy(filtered: Uint8Array): number {
  const counts = new Uint16Array(256);
  for (let i = 0; i < filtered.length; i++) counts[filtered[i]]++;
  const total = filtered.length;
  const logTotal = LOG2_TABLE[total];
  let bits = 0;
  for (let b = 0; b < 256; b++) {
    const c = counts[b];
    if (c) bits += c * (logTotal - LOG2_TABLE[c]);
  }
  return bits;
}

/**
 * Filter the whole image seven ways, plus an eighth brute-force candidate
 * for non-palette images, and return all filter-byte-prefixed streams,
 * ready for zlib:
 *   [0] per-row best by minimum sum of absolute signed bytes,
 *   [1] per-row best by minimum Shannon entropy,
 *   [2..6] one fixed filter (None, Sub, Up, Average, Paeth) for every row,
 *   [7] brute-force per-row filter (non-palette only): each row's five
 *       filtered trials compressed with zlib level 4, previous 32 KiB of
 *       the already-written brute stream as dictionary, smallest wins.
 * All five filters are computed once per row into scratch buffers; the
 * streams just take different rows (or the same row) from them. Palette
 * images return seven streams (brute loses badly there — it switches
 * filters where fixed-None rows would match exactly).
 */
function filterCandidates(plan: Plan, width: number, height: number): Uint8Array[] {
  const { samples, bpp } = plan;
  const rowLen = width * bpp;
  const streams: Uint8Array[] = [];
  for (let s = 0; s < 7; s++) streams.push(new Uint8Array(height * (rowLen + 1)));
  const buildBrute = plan.colourType !== 3;
  if (buildBrute) streams.push(new Uint8Array(height * (rowLen + 1)));
  const prev = new Uint8Array(rowLen);
  const scratch: Uint8Array[] = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(rowLen));
  // Trial buffers for the brute candidate: filter byte + filtered row.
  const trial: Uint8Array[] = [];
  for (let f = 0; f < 5; f++) {
    const r = new Uint8Array(rowLen + 1);
    r[0] = f;
    trial.push(r);
  }
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * rowLen, (y + 1) * rowLen);
    let bestMsad = Infinity;
    let bestMsadF = 0;
    let bestEnt = Infinity;
    let bestEntF = 0;
    for (let f = 0; f < 5; f++) {
      filterRow(scratch[f], row, prev, bpp, f);
      const ms = scoreMsad(scratch[f]);
      if (ms < bestMsad) {
        bestMsad = ms;
        bestMsadF = f;
      }
      const en = scoreEntropy(scratch[f]);
      if (en < bestEnt) {
        bestEnt = en;
        bestEntF = f;
      }
    }
    const o = y * (rowLen + 1);
    streams[0][o] = bestMsadF;
    streams[0].set(scratch[bestMsadF], o + 1);
    streams[1][o] = bestEntF;
    streams[1].set(scratch[bestEntF], o + 1);
    for (let f = 0; f < 5; f++) {
      streams[2 + f][o] = f;
      streams[2 + f].set(scratch[f], o + 1);
    }
    if (buildBrute) {
      // Brute-force per-row filter: compress each trial row (filter byte +
      // filtered bytes) with zlib level 4, using the previous 32 KiB of the
      // already-written brute stream as dictionary; smallest wins. The
      // dictionary includes the filter bytes, exactly as the reference does.
      const dict = streams[7].subarray(Math.max(0, o - 32768), o);
      let bestBrute = 0;
      let bestBruteSize = Infinity;
      for (let f = 0; f < 5; f++) {
        trial[f].set(scratch[f], 1);
        const opts = dict.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: dict };
        const z = deflateSync(trial[f], opts).length;
        if (z < bestBruteSize) { bestBruteSize = z; bestBrute = f; }
      }
      streams[7][o] = bestBrute;
      streams[7].set(scratch[bestBrute], o + 1);
    }
    prev.set(row);
  }
  return streams;
}

// ---------------------------------------------------------------------------
// PNG writing: only IHDR, PLTE, tRNS, IDAT, IEND.
// ---------------------------------------------------------------------------
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function writePng(width: number, height: number, plan: Plan, zlibBytes: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = plan.colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace
  const parts: Uint8Array[] = [Uint8Array.from(SIGNATURE), chunk('IHDR', ihdr)];
  if (plan.colourType === 3 && plan.palette) {
    const plte = new Uint8Array(plan.palette.length * 3);
    plan.palette.forEach((c, i) => {
      plte[i * 3] = c.r;
      plte[i * 3 + 1] = c.g;
      plte[i * 3 + 2] = c.b;
    });
    parts.push(chunk('PLTE', plte));
    // tRNS: one alpha per palette entry, trailing opaque entries trimmed.
    let last = -1;
    for (let i = 0; i < plan.palette.length; i++) if (plan.palette[i].a !== 255) last = i;
    if (last >= 0) parts.push(chunk('tRNS', Uint8Array.from(plan.palette.slice(0, last + 1).map((c) => c.a))));
  }
  parts.push(chunk('IDAT', zlibBytes));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Optimal-parsing DEFLATE (zopfli-style), written from first principles of
// RFC 1951. Dynamic programming over the LZ77 match graph with iterative
// cost modelling; emits one dynamic-Huffman block, wrapped as a zlib stream.
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Length-code boundaries: lengths where the length symbol changes, plus 258.
const LEN_BOUNDARIES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

function lenSymbol(len: number): number {
  // binary search over LEN_BASE
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return 257 + lo;
}
const DIST_SYM = new Uint8Array(32769);
const DIST_EXT = new Uint8Array(32769);
{
  for (let d = 1; d <= 32768; d++) {
    let lo = 0, hi = 29;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
    DIST_SYM[d] = lo;
    DIST_EXT[d] = DIST_EXTRA[lo];
  }
}

// ---------------------------------------------------------------------------
// Bit writer (LSB-first, as DEFLATE packs bits).
// ---------------------------------------------------------------------------
class BitWriter {
  bytes: number[] = [];
  private bitBuf = 0;
  private bitCnt = 0;
  writeBits(value: number, count: number): void {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Write a Huffman code: emit its bits most-significant-first into the
  // LSB-first bit stream, i.e. bit-reverse the canonical code value.
  writeCode(code: number, len: number): void {
    let v = 0;
    for (let i = 0; i < len; i++) v |= ((code >> (len - 1 - i)) & 1) << i;
    this.writeBits(v, len);
  }
  alignByte(): void {
    if (this.bitCnt > 0) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  toBytes(): Uint8Array { return Uint8Array.from(this.bytes); }
}

// ---------------------------------------------------------------------------
// Length-limited Huffman code lengths (standard tree + zlib-style overflow fix).
// freq: counts per symbol. maxBits: 15. Returns lengths per symbol.
// ---------------------------------------------------------------------------
function huffmanLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  // Collect symbols with nonzero frequency.
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  // Build a Huffman tree with a simple heap of (freq, [symbols]) nodes.
  // Node: { f, minSym } — tie-break by lowest symbol for determinism.
  interface Node { f: number; minSym: number; left: Node | null; right: Node | null; sym: number; }
  const heap: Node[] = syms.map((s) => ({ f: freq[s], minSym: s, left: null, right: null, sym: s }));
  const cmp = (a: Node, b: Node) => a.f - b.f || a.minSym - b.minSym;
  heap.sort(cmp);
  while (heap.length > 1) {
    const a = heap.shift()!;
    const b = heap.shift()!;
    const node: Node = { f: a.f + b.f, minSym: Math.min(a.minSym, b.minSym), left: a, right: b, sym: -1 };
    // insert sorted
    let pos = heap.findIndex((x) => cmp(node, x) < 0);
    if (pos < 0) pos = heap.length;
    heap.splice(pos, 0, node);
  }
  const depth = new Uint8Array(n);
  const walk = (node: Node, d: number): void => {
    if (node.sym >= 0) { depth[node.sym] = d; return; }
    walk(node.left!, d + 1);
    walk(node.right!, d + 1);
  };
  walk(heap[0], 0);
  // Count codes per length; cap depths beyond maxBits (the code is then
  // oversubscribed) and repair by moving leaves down.
  // NOTE: the classic "overflow -= 2" loop is WRONG here: the number of
  // repair steps the Kraft sum needs is (overflow - K), where K is the
  // number of internal nodes at depth maxBits, which is not overflow/2
  // (for i006's distribution overflow is 31 but 20 steps are needed).
  // So drive the repair by the Kraft sum itself: each move of one leaf
  // from level `bits` down to `bits+1` (as two codes) while removing one
  // code at maxBits reduces the Kraft sum by exactly 2^-maxBits, and the
  // oversubscription of a full binary tree is a whole multiple of
  // 2^-maxBits, so the loop lands on exactly 1 (a complete code).
  const blCount = new Int32Array(maxBits + 2);
  for (const s of syms) {
    const d = depth[s];
    if (d > maxBits) blCount[maxBits]++;
    else blCount[d]++;
  }
  const kraftSum = (): number => {
    let sum = 0;
    for (let l = 1; l <= maxBits; l++) sum += blCount[l] * 2 ** -l;
    return sum;
  };
  while (kraftSum() > 1) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0 || blCount[maxBits] === 0) break; // cannot repair further
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
  }
  // Reassign: most frequent symbols get the shortest lengths.
  const order = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let len = 1; len <= maxBits; len++) {
    for (let k = 0; k < blCount[len]; k++) lengths[order[idx++]] = len;
  }
  return lengths;
}

// Canonical Huffman codes from lengths: returns codes per symbol.
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (lengths[i]) blCount[lengths[i]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len) { codes[i] = nextCode[len]; nextCode[len]++; }
  }
  return codes;
}

// ---------------------------------------------------------------------------
// Hash-chain longest match.
// ---------------------------------------------------------------------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

function hash3(data: Uint8Array, i: number): number {
  return ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
}

interface Matches {
  len: Uint16Array; dist: Uint32Array; // longest overall
  lenClose: Uint16Array; distClose: Uint32Array; // longest with dist <= 256
  lenNear: Uint16Array; distNear: Uint32Array; // longest with dist <= 32
}

function findMatches(data: Uint8Array, maxChain: number, goodLen: number): Matches {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Uint32Array(n);
  const lenClose = new Uint16Array(n);
  const distClose = new Uint32Array(n);
  const lenNear = new Uint16Array(n);
  const distNear = new Uint32Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const limit = n - 2;
  for (let i = 0; i < limit; i++) {
    const h = hash3(data, i);
    let bestLen = 0, bestDist = 0;
    let bestClose = 0, bestCloseDist = 0;
    let bestNear = 0, bestNearDist = 0;
    let cand = head[h];
    let chain = maxChain;
    const maxDist = i > 32768 ? i - 32768 : 0;
    while (cand >= maxDist && chain-- > 0) {
      const d = i - cand;
      // Prune with the smallest band best (near) — any candidate that can
      // beat any band must match at that length.
      const pruneLen = bestNear;
      if (data[cand + pruneLen] === data[i + pruneLen] && data[cand] === data[i]) {
        let l = 0;
        const maxL = Math.min(258, n - i);
        while (l < maxL && data[cand + l] === data[i + l]) l++;
        if (l > bestLen) { bestLen = l; bestDist = d; }
        if (d <= 256 && l > bestClose) { bestClose = l; bestCloseDist = d; }
        if (d <= 32 && l > bestNear) { bestNear = l; bestNearDist = d; }
        if (l >= 258) break;
      }
      cand = prev[cand];
      if (bestLen >= goodLen && chain < maxChain - 8) break;
    }
    len[i] = bestLen; dist[i] = bestDist;
    lenClose[i] = bestClose; distClose[i] = bestCloseDist;
    lenNear[i] = bestNear; distNear[i] = bestNearDist;
    prev[i] = head[h];
    head[h] = i;
  }
  return { len, dist, lenClose, distClose, lenNear, distNear };
}

// ---------------------------------------------------------------------------
// Optimal parse: DP shortest path with a cost model, iterated.
// Returns the symbol sequence as two arrays: sym (literal byte or 256+lenSym
// encoded as 1000+len for matches) — simpler: emit ops arrays.
// ---------------------------------------------------------------------------
interface ParseResult {
  // ops: for each op, isMatch, value (literal byte OR match length), dist
  isMatch: Uint8Array;
  value: Uint32Array;
  dist: Uint32Array;
  count: number;
}

function optimalParse(data: Uint8Array, m: Matches, iterations: number): ParseResult {
  const n = data.length;
  // Cost model: code lengths for literals/lengths and distances.
  const litLen = new Float64Array(286);
  const distLen = new Float64Array(30);
  // Start from fixed-Huffman lengths.
  for (let s = 0; s < 286; s++) litLen[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  for (let s = 0; s < 30; s++) distLen[s] = 5;
  const lenCost = new Float64Array(259); // per match length 3..258
  const distCost = new Float64Array(32769);
  const rebuildCosts = () => {
    for (let l = 3; l <= 258; l++) {
      const s = lenSymbol(l);
      lenCost[l] = litLen[s] + LEN_EXTRA[s - 257];
    }
    for (let d = 1; d <= 32768; d++) distCost[d] = distLen[DIST_SYM[d]] + DIST_EXT[d];
  };
  rebuildCosts();

  const cost = new Float64Array(n + 1);
  const choice = new Int32Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  // Hoisted per-position match candidates. The DP below used to allocate a
  // fresh 3-pair array at every position; these two preallocated arrays hold
  // the same three (length, distance) pairs instead, so no allocation happens
  // inside the hot loop. The values written are identical, so the DP — and
  // therefore every output byte — is unchanged; only the parse runs faster.
  // Measured: the parse itself is ~32% faster (research prototype, i006
  // 3,152→2,156 ms), but the whole-entry wall is essentially unchanged
  // (~50 s direct run) because the parse is a small share of the total —
  // the win is real but small. Verified by grade-local: score exactly
  // 722,114, identical per-instance numbers, L1 regrade byte for byte.
  const candL = new Float64Array(3);
  const candD = new Float64Array(3);
  let isMatch = new Uint8Array(0);
  let value = new Uint32Array(0);
  let distArr = new Uint32Array(0);
  let count = 0;

  for (let iter = 0; iter < iterations; iter++) {
    cost.fill(Infinity);
    cost[0] = 0;
    for (let i = 0; i < n; i++) {
      const c = cost[i];
      if (c === Infinity) continue;
      // literal
      const nc = c + litLen[data[i]];
      if (nc < cost[i + 1]) { cost[i + 1] = nc; choice[i + 1] = 0; }
      // match: expand length-code boundaries for each candidate
      // (longest overall, longest within dist<=256, longest within dist<=32).
      // A shorter match at a close distance is often cheaper than the
      // longest match at a far distance.
      candL[0] = m.len[i]; candD[0] = m.dist[i];
      candL[1] = m.lenClose[i]; candD[1] = m.distClose[i];
      candL[2] = m.lenNear[i]; candD[2] = m.distNear[i];
      for (let ci = 0; ci < 3; ci++) {
        const L = candL[ci];
        if (L < 3) continue;
        const dc = distCost[candD[ci]];
        const base = c + dc;
        for (let b = 0; b < LEN_BOUNDARIES.length; b++) {
          const bl = LEN_BOUNDARIES[b];
          if (bl > L) break;
          const nc2 = base + lenCost[bl];
          if (nc2 < cost[i + bl]) { cost[i + bl] = nc2; choice[i + bl] = bl; choiceDist[i + bl] = candD[ci]; }
        }
      }
    }
    // Backtrack into ops.
    const opsM: number[] = [];
    const opsV: number[] = [];
    const opsD: number[] = [];
    let pos = n;
    while (pos > 0) {
      const ch = choice[pos];
      if (ch === 0) { opsM.push(0); opsV.push(data[pos - 1]); opsD.push(0); pos -= 1; }
      else { opsM.push(1); opsV.push(ch); opsD.push(choiceDist[pos]); pos -= ch; }
    }
    opsM.reverse(); opsV.reverse(); opsD.reverse();
    count = opsM.length;
    isMatch = Uint8Array.from(opsM);
    value = Uint32Array.from(opsV);
    distArr = Uint32Array.from(opsD);
    if (iter === iterations - 1) break;
    // Count frequencies, rebuild the cost model.
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    for (let k = 0; k < count; k++) {
      if (isMatch[k]) {
        litFreq[lenSymbol(value[k])]++;
        distFreq[DIST_SYM[distArr[k]]]++;
      } else litFreq[value[k]]++;
    }
    litFreq[256] = 1; // end of block
    const ll = huffmanLengths(litFreq, 15);
    const dl = huffmanLengths(distFreq, 15);
    for (let s = 0; s < 286; s++) litLen[s] = ll[s] || 8;
    for (let s = 0; s < 30; s++) distLen[s] = dl[s] || 5;
    rebuildCosts();
  }
  return { isMatch, value, dist: distArr, count };
}

// ---------------------------------------------------------------------------
// Emit one dynamic-Huffman DEFLATE block from a parse.
// ---------------------------------------------------------------------------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitDynamicBlock(w: BitWriter, parse: ParseResult, isFinal: boolean): void {
  const { isMatch, value, dist, count } = parse;
  // Frequencies for this block.
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let k = 0; k < count; k++) {
    if (isMatch[k]) { litFreq[lenSymbol(value[k])]++; distFreq[DIST_SYM[dist[k]]]++; }
    else litFreq[value[k]]++;
  }
  litFreq[256] = 1;
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  // Trim trailing zero lengths.
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  // Build the code-length sequence for lit+dist lengths, with RLE.
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLengths[i]);
  // RLE into (symbol, extra) tokens.
  const tokens: [number, number][] = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); tokens.push([18, take]); left -= take; }
      if (left >= 3) { tokens.push([17, left]); left = 0; }
      while (left > 0) { tokens.push([0, 0]); left--; }
    } else {
      tokens.push([v, 0]);
      let left = run - 1;
      while (left >= 3) { const take = Math.min(left, 6); tokens.push([16, take]); left -= take; }
      while (left > 0) { tokens.push([v, 0]); left--; }
    }
    i += run;
  }
  // Code-length code lengths.
  const clFreq = new Uint32Array(19);
  for (const [s] of tokens) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCodes = canonicalCodes(clLengths);
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  // Header.
  w.writeBits(isFinal ? 1 : 0, 1);
  w.writeBits(2, 2); // dynamic
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLengths[CL_ORDER[k]], 3);
  for (const [s, extra] of tokens) {
    w.writeCode(clCodes[s], clLengths[s]);
    if (s === 16) w.writeBits(extra - 3, 2);
    else if (s === 17) w.writeBits(extra - 3, 3);
    else if (s === 18) w.writeBits(extra - 11, 7);
  }
  // Data.
  for (let k = 0; k < count; k++) {
    if (!isMatch[k]) {
      w.writeCode(litCodes[value[k]], litLengths[value[k]]);
    } else {
      const L = value[k];
      const s = lenSymbol(L);
      w.writeCode(litCodes[s], litLengths[s]);
      const eb = LEN_EXTRA[s - 257];
      if (eb) w.writeBits(L - LEN_BASE[s - 257], eb);
      const d = dist[k];
      const ds = DIST_SYM[d];
      w.writeCode(distCodes[ds], distLengths[ds]);
      const deb = DIST_EXT[d];
      if (deb) w.writeBits(d - DIST_BASE[ds], deb);
    }
  }
  w.writeCode(litCodes[256], litLengths[256]); // end of block
}

// ---------------------------------------------------------------------------
// Full optimal deflate of one stream (single dynamic block for now).
// ---------------------------------------------------------------------------
function optimalDeflate(data: Uint8Array, maxChain: number, goodLen: number, iterations: number): Uint8Array {
  const m = findMatches(data, maxChain, goodLen);
  const parse = optimalParse(data, m, iterations);
  const w = new BitWriter();
  emitDynamicBlock(w, parse, true);
  w.alignByte();
  return w.toBytes();
}

function adler32(data: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function zlibWrap(raw: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// Driver: three phases.
//   Phase 1: decode + plan + filter every instance; zlib-9 every candidate
//     stream; remember the best stream per instance.
//   Phase 2: optimal-parse the best streams, in order of (raw length
//     ascending, zlib-9 size descending), while the cumulative raw length of
//     the streams we parse stays within OPT_RAW_BUDGET. The budget is a
//     fixed byte count, NOT a wall clock, so the output is deterministic.
//     Keep whichever of (zlib-9, optimal) is smaller per instance.
//   Phase 3: write every PNG.
// ---------------------------------------------------------------------------
const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const OPT_RAW_BUDGET = 8_000_000; // bytes of raw stream optimally parsed
const OPT_CHAIN = 1024; // hash-chain depth (zlib level 9 uses 4096; 1024 keeps ~99% of the gain at half the time)
const OPT_GOOD_LEN = 258; // only stop the chain walk early on a max-length match, so far matches are found
const OPT_ITERATIONS = 3; // cost-model refinements (the DP is cheap; the chain walk dominates)
// Measured (post-Config-A grade): iter6 on i006's brute stream gains
// 1,274 B (+4.6 pts) for +4.0 s wall; iter8 gains nothing more. NOT
// applied — the gain does not change the outcome (still ~24k below the
// paid line) and the extra wall time (47 s -> 51 s) shrinks the margin
// on the server's 1 CPU. Slow but sure.

interface InstanceWork {
  id: string;
  width: number;
  height: number;
  plan: Plan;
  bestIdx: number;
  bestZlib: Uint8Array;
  bestStream: Uint8Array;
  rawLen: number;
  finalZlib: Uint8Array;
  usedOptimal: boolean;
  bruteStream: Uint8Array | null;
  bruteL9: number;
  bestL9: number;
  parsedBrute: boolean;
}

const t0 = Date.now();
const ids = readdirSync(IN_DIR).sort();
const work: InstanceWork[] = [];
for (const id of ids) {
  const img = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  const an = analyze(img.rgba);
  const plan = planImage(img, an);
  const streams = filterCandidates(plan, img.width, img.height);
  // zlib-9 (level 9, memLevel 9) size of every candidate stream.
  const l9bufs: Uint8Array[] = streams.map((s) => deflateSync(s, { level: 9, memLevel: 9 }));
  const l9sizes = l9bufs.map((z) => z.length);
  const hasBrute = streams.length === 8;
  const bruteL9 = hasBrute ? l9sizes[7] : 0;
  // The entry keeps the best of 3 zlib settings per stream, so the winner
  // must be picked by best-of-3, not by the single level-9 size: a
  // runner-up within 5% at level 9 can win on the other settings
  // (measured on the fresh draw: i002's brute wins level 9 but loses
  // best-of-3 by 413 B — picking by level 9 alone regresses that instance).
  // Contenders beyond 5% cannot flip: the largest settings improvement
  // seen is ~2.4% of the stream. Only the winner and close contenders get
  // the extra settings, so this costs ~1 s, not a full extra pass.
  const byL9 = streams.map((_, s) => s).sort((a, b) => l9sizes[a] - l9sizes[b]);
  const extraSettings: { level: number; memLevel: number; strategy?: number }[] = [
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 8 },
  ];
  const best3sizes = [...l9sizes];
  const best3bufs = [...l9bufs];
  for (const s of byL9) {
    if (s !== byL9[0] && l9sizes[s] > l9sizes[byL9[0]] * 1.05) break;
    for (const opts of extraSettings) {
      const z = deflateSync(streams[s], opts);
      if (z.length < best3sizes[s]) { best3sizes[s] = z.length; best3bufs[s] = z; }
    }
  }
  let bestIdx = byL9[0];
  for (let s = 0; s < streams.length; s++) {
    if (best3sizes[s] < best3sizes[bestIdx]) bestIdx = s;
  }
  // This is the fallback the optimal parse must beat, so it must be the best zlib-9.
  const bestZlib = best3bufs[bestIdx];
  const bestL9 = l9sizes[bestIdx];
  work.push({
    id, width: img.width, height: img.height, plan, bestIdx,
    bestZlib, bestStream: streams[bestIdx], rawLen: streams[0].length,
    finalZlib: bestZlib, usedOptimal: false,
    bruteStream: hasBrute ? streams[7] : null, bruteL9, bestL9, parsedBrute: false,
  });
}

// Phase 2: optimal-parse in priority order under the raw-byte budget.
const order = [...work].sort((a, b) => (a.rawLen - b.rawLen) || (b.bestZlib.length - a.bestZlib.length));
let spent = 0;
for (const w of order) {
  if (spent + w.rawLen > OPT_RAW_BUDGET) continue;
  spent += w.rawLen;
  // Config A: the parse slot takes the brute stream when it exists and its
  // zlib-9 size is within 1% of the best stream's — brute streams carry more
  // parser-exploitable structure, so a near-tie at zlib level can still win
  // after the optimal parse (measured on practice: i006 brute is 0.14%
  // behind at zlib-9 but wins by 1,083 B parsed; i008 brute is 3.0% behind
  // and loses parsed, so it stays on the best stream). The min() below
  // still protects the instance: the parsed stream must beat the best
  // zlib-9 to be kept. Deterministic: a pure function of the sizes.
  let parseStream = w.bestStream;
  let parsedBrute = false;
  if (w.bruteStream !== null && w.bruteL9 <= w.bestL9 * 1.01) {
    parseStream = w.bruteStream;
    parsedBrute = true;
  }
  const raw = optimalDeflate(parseStream, OPT_CHAIN, OPT_GOOD_LEN, OPT_ITERATIONS);
  const wrapped = zlibWrap(raw, parseStream);
  if (wrapped.length < w.bestZlib.length) {
    w.finalZlib = wrapped;
    w.usedOptimal = true;
    w.parsedBrute = parsedBrute;
  }
}

// Phase 3: write.
for (const w of work) {
  const png = writePng(w.width, w.height, w.plan, w.finalZlib);
  mkdirSync(join(OUT_DIR, w.id), { recursive: true });
  writeFileSync(join(OUT_DIR, w.id, 'image.png'), png);
  console.log(`${w.id}: colour type ${w.plan.colourType}, strategy ${w.bestIdx}, ${w.usedOptimal ? (w.parsedBrute ? 'optimal(brute)' : 'optimal') : 'zlib-9'}, ${png.length} bytes`);
}
console.log(`total ${Date.now() - t0}ms, optimal-parse raw budget used ${spent}/${OPT_RAW_BUDGET}`);
