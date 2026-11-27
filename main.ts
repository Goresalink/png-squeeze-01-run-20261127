// png-squeeze-01: a lossless PNG re-encoder that squeezes screenshots smaller.
//
// Strategy, all in pure Node stdlib, deterministic (no clock, no randomness):
//  1. Decode the input PNG (bit depth 8, colour types 0/2/3/4/6, filters 0-4).
//  2. Pick the smallest lossless representation:
//     - at most 256 distinct RGBA colours -> palette (colour type 3), trying
//       frequency order and luminance order, with tRNS for any alpha < 255;
//     - all pixels grey -> grey (type 0) or grey+alpha (type 4);
//     - all alpha 255 -> RGB (type 2); otherwise RGBA (type 6).
//  3. Filter rows in horizontal bands: for each band, try the five fixed
//     filters plus per-row minimum-sum-of-absolute-values, deflate the band
//     and keep the mode that compresses smallest. Bands adapt the filter to
//     the local content (flat areas like None, text like Paeth, ...).
//  4. Deflate the whole image at level 9, memLevel 8, trying strategies
//     default and filtered, and keep the smaller stream.
//  5. Write a minimal PNG: IHDR, PLTE/tRNS when needed, one IDAT, IEND.
//
// The house baseline is fixed Paeth on RGBA at level 9; colour-type
// reduction plus band-adaptive filtering plus the strategy choice beat it
// on every practice image (see README for the numbers).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- decode
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e];
      rgba[d + 1] = palette[e + 1];
      rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev ? prev[i] : 0);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter the whole image in bands of bandRows rows. Inside a band, every
// row is filtered all five ways once; each candidate mode (fixed 0..4, or
// per-row minimum-sum) is assembled from those rows and deflated, and the
// mode with the smallest deflated band wins the band.
function filterBanded(samples, width, height, bpp, bandRows) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y0 = 0; y0 < height; y0 += bandRows) {
    const rows = Math.min(bandRows, height - y0);
    // Pre-filter every row of the band all five ways.
    const pre = [];
    for (let r = 0; r < rows; r++) {
      const y = y0 + r;
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const five = Array.from({ length: 5 }, () => new Uint8Array(stride));
      for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, five[t]);
      pre.push(five);
    }
    // Minimum-sum choice per row, from the pre-filtered rows.
    const minsumChoice = new Uint8Array(rows);
    for (let r = 0; r < rows; r++) {
      let best = Infinity;
      let bt = 0;
      for (let t = 0; t < 5; t++) {
        const s = signedSum(pre[r][t]);
        if (s < best) {
          best = s;
          bt = t;
        }
      }
      minsumChoice[r] = bt;
    }
    // Try each mode on this band alone.
    const band = new Uint8Array(rows * (stride + 1));
    let bestSize = Infinity;
    let bestMode = 0;
    for (let mode = 0; mode <= 5; mode++) {
      for (let r = 0; r < rows; r++) {
        const t = mode === 5 ? minsumChoice[r] : mode;
        band.set(pre[r][t], r * (stride + 1) + 1);
        band[r * (stride + 1)] = t;
      }
      const size = deflateSync(band, { level: 9, strategy: 0, memLevel: 8 }).length;
      if (size < bestSize) {
        bestSize = size;
        bestMode = mode;
      }
    }
    // Write the winning mode into the output.
    for (let r = 0; r < rows; r++) {
      const t = bestMode === 5 ? minsumChoice[r] : bestMode;
      const y = y0 + r;
      raw.set(pre[r][t], y * (stride + 1) + 1);
      raw[y * (stride + 1)] = t;
    }
  }
  return raw;
}

// ---------------------------------------------------------------- representations
// Returns a list of lossless representations to try, cheapest shape first:
// { colourType, samples, bpp, plte, trns }.
function representations(rgba, width, height) {
  const n = width * height;
  let allOpaque = true;
  let allGrey = true;
  const seen = new Map();
  let distinct = 0;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (distinct <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const c = seen.get(key);
      if (c === undefined) {
        distinct++;
        seen.set(key, 1);
      } else {
        seen.set(key, c + 1);
      }
    }
  }
  const reps = [];
  if (allGrey) {
    if (allOpaque) {
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
      reps.push({ colourType: 0, samples, bpp: 1, plte: null, trns: null });
    } else {
      const samples = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        samples[i * 2] = rgba[i * 4];
        samples[i * 2 + 1] = rgba[i * 4 + 3];
      }
      reps.push({ colourType: 4, samples, bpp: 2, plte: null, trns: null });
    }
    return reps;
  }
  if (distinct <= 256) {
    const entries = [...seen.entries()];
    for (const order of ['freq', 'lum']) {
      const sorted = [...entries];
      if (order === 'freq') sorted.sort((x, y) => y[1] - x[1]);
      else {
        sorted.sort((x, y) => {
          const lx = ((x[0] >>> 24) & 255) * 3 + ((x[0] >>> 16) & 255) * 6 + ((x[0] >>> 8) & 255);
          const ly = ((y[0] >>> 24) & 255) * 3 + ((y[0] >>> 16) & 255) * 6 + ((y[0] >>> 8) & 255);
          return lx - ly;
        });
      }
      const idx = new Map();
      const plte = new Uint8Array(sorted.length * 3);
      const trns = new Uint8Array(sorted.length);
      sorted.forEach(([key], e) => {
        idx.set(key, e);
        plte[e * 3] = (key >>> 24) & 255;
        plte[e * 3 + 1] = (key >>> 16) & 255;
        plte[e * 3 + 2] = (key >>> 8) & 255;
        trns[e] = key & 255;
      });
      let trnsLen = 0;
      for (let e = 0; e < sorted.length; e++) if (trns[e] !== 255) trnsLen = e + 1;
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
        samples[i] = idx.get(key);
      }
      reps.push({ colourType: 3, samples, bpp: 1, plte, trns: trnsLen > 0 ? trns.subarray(0, trnsLen) : null });
    }
    return reps;
  }
  if (allOpaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      samples[i * 3] = rgba[i * 4];
      samples[i * 3 + 1] = rgba[i * 4 + 1];
      samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    reps.push({ colourType: 2, samples, bpp: 3, plte: null, trns: null });
    return reps;
  }
  reps.push({ colourType: 6, samples: rgba, bpp: 4, plte: null, trns: null });
  return reps;
}

// ---------------------------------------------------------------- encode one image
function encodePng(rgba, width, height) {
  let best = null;
  for (const rep of representations(rgba, width, height)) {
    const raw = filterBanded(rep.samples, width, height, rep.bpp, 60);
    for (const strategy of [0, 1]) {
      const compressed = deflateSync(raw, { level: 9, strategy, memLevel: 8 });
      const chunks = [['IHDR', ihdrOf(width, height, rep.colourType)]];
      if (rep.plte) chunks.push(['PLTE', rep.plte]);
      if (rep.trns) chunks.push(['tRNS', rep.trns]);
      chunks.push(['IDAT', new Uint8Array(compressed)]);
      chunks.push(['IEND', new Uint8Array(0)]);
      const png = pngOf(chunks);
      if (best === null || png.length < best.length) best = png;
    }
  }
  return best;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
}
