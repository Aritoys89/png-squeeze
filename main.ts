// png-squeeze-01-run-20261127 — squeeze a stored 1280x720 RGBA screenshot PNG into the smallest lossless PNG.
//
// Strategy: decode the stored input, analyse the pixels, then try every colour layout that can hold the image
// exactly (palette when <= 256 colours, grey / grey+alpha when every pixel is grey, RGB when opaque, RGBA
// otherwise, plus single-colour tRNS forms when one fully transparent colour is the only transparency). For
// each layout, build seven filtered streams in one pass (the five fixed filters, a per-row minimum-sum
// choice and a per-row entropy choice), screen them with zlib level 6, re-deflate the best two at level 9 (default and FILTERED strategy,
// plus a memLevel-9 pass on the winner), and keep the smallest finished PNG. Deterministic: same input,
// same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC32 + PNG chunk writing
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf: Uint8Array, start: number, len: number): number {
  let c = 0xffffffff;
  for (let i = start; i < start + len; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out, 4, 4 + data.length), 8 + data.length);
  return out;
}
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// ---------------------------------------------------------------- PNG decoding (input: colour type 6, depth 8)
interface Image {
  width: number;
  height: number;
  rgba: Uint8Array;
}
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function decodePng(bytes: Uint8Array): Image {
  if (bytes.length < 8) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (pos + 12 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const dataAt = pos + 8;
    if (type === 'IHDR') {
      width = (bytes[dataAt] << 24) | (bytes[dataAt + 1] << 16) | (bytes[dataAt + 2] << 8) | bytes[dataAt + 3];
      height = (bytes[dataAt + 4] << 24) | (bytes[dataAt + 5] << 16) | (bytes[dataAt + 6] << 8) | bytes[dataAt + 7];
      if (bytes[dataAt + 8] !== 8) throw new Error('bit depth not 8');
      colorType = bytes[dataAt + 9];
      if (bytes[dataAt + 12] !== 0) throw new Error('interlaced input not supported');
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(dataAt, dataAt + len));
      idatLen += len;
    } else if (type === 'IEND') {
      break;
    }
    pos = dataAt + len + 4;
  }
  if (colorType !== 6) throw new Error('input colour type ' + colorType + ', expected 6');
  const joined = new Uint8Array(idatLen);
  let off = 0;
  for (const part of idat) {
    joined.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(joined);
  const bpp = 4;
  const rowBytes = width * bpp;
  const rgba = new Uint8Array(rowBytes * height);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const rowAt = y * (rowBytes + 1);
    const filter = raw[rowAt];
    const src = raw.subarray(rowAt + 1, rowAt + 1 + rowBytes);
    const out = rgba.subarray(y * rowBytes, (y + 1) * rowBytes);
    if (filter === 0) {
      out.set(src);
    } else if (filter === 1) {
      for (let i = 0; i < rowBytes; i++) out[i] = src[i] + (i >= bpp ? out[i - bpp] : 0);
    } else if (filter === 2) {
      for (let i = 0; i < rowBytes; i++) out[i] = src[i] + (prev ? prev[i] : 0);
    } else if (filter === 3) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bpp ? out[i - bpp] : 0;
        const up = prev ? prev[i] : 0;
        out[i] = src[i] + ((left + up) >> 1);
      }
    } else if (filter === 4) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bpp ? out[i - bpp] : 0;
        const up = prev ? prev[i] : 0;
        const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
        out[i] = src[i] + paeth(left, up, upLeft);
      }
    } else {
      throw new Error('bad filter ' + filter);
    }
    prev = out;
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
interface Analysis {
  opaque: boolean;
  grey: boolean;
  counts: Map<number, number> | null; // packed RGBA -> count, null when more than 256 colours
  trnsRgb: number; // packed RGB (r<<16|g<<8|b) usable as a type-2 tRNS key, or -1
  trnsGrey: number; // grey value usable as a type-0 tRNS key, or -1
}
function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  let partialAlpha = false;
  let counts: Map<number, number> | null = new Map();
  // tRNS candidacy: a single RGB seen with alpha 0, and nothing else non-opaque.
  let zeroRgb = -1;
  let zeroRgbMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) {
      opaque = false;
      if (a === 0) {
        const rgb = (r << 16) | (g << 8) | b;
        if (zeroRgb === -1) zeroRgb = rgb;
        else if (zeroRgb !== rgb) zeroRgbMany = true;
      } else {
        partialAlpha = true;
      }
    }
    if (r !== g || r !== b) grey = false;
    if (counts !== null) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const prevCount = counts.get(key);
      if (prevCount === undefined) {
        if (counts.size === 256) counts = null;
        else counts.set(key, 1);
      } else {
        counts.set(key, prevCount + 1);
      }
    }
  }
  let trnsRgb = -1;
  let trnsGrey = -1;
  if (!opaque && !partialAlpha && !zeroRgbMany && zeroRgb !== -1) {
    // valid only if no opaque pixel uses that RGB
    let clash = false;
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] === 255 && ((rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2]) === zeroRgb) {
        clash = true;
        break;
      }
    }
    if (!clash) {
      trnsRgb = zeroRgb;
      const r = (zeroRgb >> 16) & 0xff;
      const g = (zeroRgb >> 8) & 0xff;
      const b = zeroRgb & 0xff;
      if (r === g && r === b) trnsGrey = r;
    }
  }
  return { opaque, grey, counts, trnsRgb, trnsGrey };
}

// ---------------------------------------------------------------- layouts
interface Layout {
  colorType: number;
  bpp: number;
  rows: Uint8Array; // unfiltered pixel bytes, height * width * bpp
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}
function rowsFrom(img: Image, bpp: number, pick: (rgba: Uint8Array, d: number, out: Uint8Array, o: number) => void): Uint8Array {
  const { width, height, rgba } = img;
  const rows = new Uint8Array(width * height * bpp);
  let o = 0;
  for (let d = 0; d < rgba.length; d += 4) {
    pick(rgba, d, rows, o);
    o += bpp;
  }
  return rows;
}
function paletteLayout(img: Image, counts: Map<number, number>, byLuminance: boolean): Layout {
  const entries = [...counts.entries()]; // [packed RGBA, count]
  const alphaOf = (k: number) => k & 0xff;
  const lumOf = (k: number) => {
    const r = (k >>> 24) & 0xff;
    const g = (k >>> 16) & 0xff;
    const b = (k >>> 8) & 0xff;
    return 2126 * r + 7152 * g + 722 * b;
  };
  entries.sort((x, y) => {
    const xa = alphaOf(x[0]) < 255 ? 0 : 1;
    const ya = alphaOf(y[0]) < 255 ? 0 : 1;
    if (xa !== ya) return xa - ya; // transparent entries first, so tRNS stays short
    if (byLuminance && xa === 1 && ya === 1) return lumOf(x[0]) - lumOf(y[0]) || y[1] - x[1];
    return y[1] - x[1] || x[0] - y[0];
  });
  const plte = new Uint8Array(entries.length * 3);
  const alphas: number[] = [];
  const indexOf = new Map<number, number>();
  entries.forEach(([key], idx) => {
    plte[idx * 3] = (key >>> 24) & 0xff;
    plte[idx * 3 + 1] = (key >>> 16) & 0xff;
    plte[idx * 3 + 2] = (key >>> 8) & 0xff;
    alphas.push(alphaOf(key));
    indexOf.set(key, idx);
  });
  let trnsLen = alphas.length;
  while (trnsLen > 0 && alphas[trnsLen - 1] === 255) trnsLen--;
  const trns = trnsLen > 0 ? new Uint8Array(alphas.slice(0, trnsLen)) : null;
  const rows = new Uint8Array(img.width * img.height);
  const rgba = img.rgba;
  for (let i = 0, d = 0; i < rows.length; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    rows[i] = indexOf.get(key) as number;
  }
  return { colorType: 3, bpp: 1, rows, plte, trns };
}
function layoutsOf(img: Image, an: Analysis): Layout[] {
  const { width, height, rgba } = img;
  const layouts: Layout[] = [];
  if (an.grey) {
    if (an.opaque) {
      layouts.push({ colorType: 0, bpp: 1, rows: rowsFrom(img, 1, (s, d, o, oo) => (o[oo] = s[d])), plte: null, trns: null });
    } else {
      layouts.push({
        colorType: 4,
        bpp: 2,
        rows: rowsFrom(img, 2, (s, d, o, oo) => {
          o[oo] = s[d];
          o[oo + 1] = s[d + 3];
        }),
        plte: null,
        trns: null,
      });
      if (an.trnsGrey >= 0) {
        layouts.push({
          colorType: 0,
          bpp: 1,
          rows: rowsFrom(img, 1, (s, d, o, oo) => (o[oo] = s[d])),
          plte: null,
          trns: new Uint8Array([0, an.trnsGrey]),
        });
      }
    }
    return layouts;
  }
  if (an.counts !== null) {
    layouts.push(paletteLayout(img, an.counts, false));
    layouts.push(paletteLayout(img, an.counts, true));
    return layouts;
  }
  if (an.opaque) {
    layouts.push({
      colorType: 2,
      bpp: 3,
      rows: rowsFrom(img, 3, (s, d, o, oo) => {
        o[oo] = s[d];
        o[oo + 1] = s[d + 1];
        o[oo + 2] = s[d + 2];
      }),
      plte: null,
      trns: null,
    });
  } else if (an.trnsRgb >= 0) {
    const r = (an.trnsRgb >> 16) & 0xff;
    const g = (an.trnsRgb >> 8) & 0xff;
    const b = an.trnsRgb & 0xff;
    layouts.push({
      colorType: 2,
      bpp: 3,
      rows: rowsFrom(img, 3, (s, d, o, oo) => {
        o[oo] = s[d];
        o[oo + 1] = s[d + 1];
        o[oo + 2] = s[d + 2];
      }),
      plte: null,
      trns: new Uint8Array([0, r, 0, g, 0, b]),
    });
    layouts.push({ colorType: 6, bpp: 4, rows: rgba, plte: null, trns: null });
  } else {
    layouts.push({ colorType: 6, bpp: 4, rows: rgba, plte: null, trns: null });
  }
  void width;
  void height;
  return layouts;
}

// ---------------------------------------------------------------- filtering
function filterRowInto(type: number, src: Uint8Array, srcAt: number, prev: Uint8Array | null, bpp: number, len: number, out: Uint8Array): void {
  if (type === 0) {
    out.set(src.subarray(srcAt, srcAt + len));
    return;
  }
  for (let i = 0; i < len; i++) {
    const x = src[srcAt + i];
    const left = i >= bpp ? src[srcAt + i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    if (type === 1) out[i] = x - left;
    else if (type === 2) out[i] = x - up;
    else if (type === 3) out[i] = x - ((left + up) >> 1);
    else {
      const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
      out[i] = x - paeth(left, up, upLeft);
    }
  }
}
function msadScore(buf: Uint8Array, len: number): number {
  let s = 0;
  for (let i = 0; i < len; i++) {
    const v = buf[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
/** Build the candidate filtered streams for a layout: the five fixed filters, the per-row MSAD choice
 *  and the per-row entropy choice. */
const LOG2 = new Float64Array(8192);
for (let i = 1; i < LOG2.length; i++) LOG2[i] = Math.log2(i);
function filteredStreams(layout: Layout, width: number, height: number): Uint8Array[] {
  const rowBytes = width * layout.bpp;
  const stride = rowBytes + 1;
  const streams: Uint8Array[] = [];
  for (let f = 0; f < 7; f++) streams.push(new Uint8Array(stride * height));
  const scratch: Uint8Array[] = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(rowBytes));
  const hist = new Int32Array(256);
  const rows = layout.rows;
  for (let y = 0; y < height; y++) {
    const srcAt = y * rowBytes;
    const prev = y > 0 ? rows.subarray(srcAt - rowBytes, srcAt) : null;
    let bestMsad = 0;
    let bestMsadScore = Infinity;
    let bestEnt = 0;
    let bestEntScore = -Infinity;
    for (let f = 0; f < 5; f++) {
      filterRowInto(f, rows, srcAt, prev, layout.bpp, rowBytes, scratch[f]);
      const stream = streams[f];
      const at = y * stride;
      stream[at] = f;
      stream.set(scratch[f], at + 1);
      const score = msadScore(scratch[f], rowBytes);
      if (score < bestMsadScore) {
        bestMsadScore = score;
        bestMsad = f;
      }
      // Entropy estimate: the filter whose byte histogram has the largest sum of c*log2(c) has the
      // lowest zero-order entropy.
      hist.fill(0);
      const s = scratch[f];
      for (let i = 0; i < rowBytes; i++) hist[s[i]]++;
      let ent = 0;
      for (let b = 0; b < 256; b++) {
        const c = hist[b];
        if (c > 0) ent += c * LOG2[c];
      }
      if (ent > bestEntScore) {
        bestEntScore = ent;
        bestEnt = f;
      }
    }
    const at = y * stride;
    const msad = streams[5];
    msad[at] = bestMsad;
    msad.set(scratch[bestMsad], at + 1);
    const entStream = streams[6];
    entStream[at] = bestEnt;
    entStream.set(scratch[bestEnt], at + 1);
  }
  return streams;
}

// ---------------------------------------------------------------- encoding
function ihdrOf(width: number, height: number, colorType: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return chunk('IHDR', ihdr);
}
function assemblePng(width: number, height: number, layout: Layout, idat: Buffer): Buffer {
  const parts: Buffer[] = [PNG_SIG, ihdrOf(width, height, layout.colorType)];
  if (layout.plte) parts.push(chunk('PLTE', layout.plte));
  if (layout.trns) parts.push(chunk('tRNS', layout.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}
function encodeLayout(img: Image, layout: Layout): Buffer {
  const streams = filteredStreams(layout, img.width, img.height);
  // Screen every stream at level 6; the best two earn level-9 passes.
  const screened = streams
    .map((stream, i) => ({ i, size: deflateSync(stream, { level: 6 }).length }))
    .sort((a, b) => a.size - b.size || a.i - b.i);
  let best: Buffer | null = null;
  const finalists = screened.slice(0, 2);
  for (const { i } of finalists) {
    const stream = streams[i];
    const tries: Buffer[] = [
      deflateSync(stream, { level: 9 }),
      deflateSync(stream, { level: 9, strategy: constants.Z_FILTERED }),
    ];
    if (layout.colorType === 3) tries.push(deflateSync(stream, { level: 9, strategy: constants.Z_RLE }));
    for (const idat of tries) {
      const png = assemblePng(img.width, img.height, layout, idat);
      if (best === null || png.length < best.length) best = png;
    }
  }
  // One memLevel-9 pass on the single best screened stream.
  const top = streams[screened[0].i];
  const extra = assemblePng(img.width, img.height, layout, deflateSync(top, { level: 9, memLevel: 9 }));
  if (best === null || extra.length < best.length) best = extra;
  return best as Buffer;
}
function squeeze(img: Image): Buffer {
  const an = analyse(img.rgba);
  let best: Buffer | null = null;
  for (const layout of layoutsOf(img, an)) {
    const png = encodeLayout(img, layout);
    if (best === null || png.length < best.length) best = png;
  }
  return best as Buffer;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = squeeze(img);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
