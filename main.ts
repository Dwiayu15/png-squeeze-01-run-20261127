// png-squeeze: a small lossless PNG re-encoder for 1280x720 RGBA screenshots.
// Reads each stored input PNG, re-expresses it in the cheapest exact form
// (palette / grey / grey+alpha / RGB / RGBA, with a tRNS key when the image
// has a single fully-transparent colour), picks a filter per scanline by a
// cheap per-row cost, and deflates at level 9. Deterministic: the amount of
// work depends only on the pixels, never on the clock or the environment.
import { inflateSync, deflateSync, constants as zconst } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const W = 1280;
const H = 720;

// ---- CRC-32 (PNG's polynomial) -------------------------------------------
const CRC_TAB = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TAB[n] = c;
}
function crc32(buf, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TAB[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG writing ------------------------------------------------------------
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function assemble(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = colourType;
  const parts = [SIG, chunkBytes('IHDR', ihdr)];
  if (plte) parts.push(chunkBytes('PLTE', plte));
  if (trns) parts.push(chunkBytes('tRNS', trns));
  parts.push(chunkBytes('IDAT', idat));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---- PNG reading (only what this contest's stored inputs need, plus the
// ---- general unfiltering so any valid filter byte in the input still works) --
function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return (pb <= pc) ? b : c;
}

function readStoredPng(bytes) {
  // Walk the chunks; collect the IDAT payload and the IHDR geometry.
  let at = 8;
  let width = 0, height = 0, colourType = 6;
  const idatParts = [];
  while (at + 12 <= bytes.length) {
    const len = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      colourType = data[9];
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * channels;
  const joined = idatParts.length === 1
    ? idatParts[0]
    : Buffer.concat(idatParts.map((p) => Buffer.from(p)));
  const raw = inflateSync(joined);
  // Unfilter into plain samples.
  const samples = new Uint8Array(height * stride);
  const bpp = channels;
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? samples[dst + i - bpp] : 0;
      const above = y > 0 ? samples[up + i] : 0;
      const upLeft = (y > 0 && i >= bpp) ? samples[up + i - bpp] : 0;
      let pred = 0;
      if (f === 1) pred = left;
      else if (f === 2) pred = above;
      else if (f === 3) pred = (left + above) >> 1;
      else if (f === 4) pred = paethPredict(left, above, upLeft);
      samples[dst + i] = (raw[src + i] + pred) & 0xff;
    }
  }
  if (colourType === 6) return { width, height, rgba: samples };
  // Expand any other accepted colour type to RGBA (inputs here are type 6,
  // but keep the decoder honest).
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0, d = 0; i < width * height; i++, d += 4) {
    if (colourType === 0) { const g = samples[i]; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255; }
    else if (colourType === 2) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255; s += 3; }
    else if (colourType === 4) { const g = samples[s]; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = samples[s + 1]; s += 2; }
    else { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255; s += 3; }
  }
  return { width, height, rgba };
}

// ---- Image analysis ---------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!tooMany) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const prev = counts.get(key);
      if (prev === undefined) {
        if (counts.size >= 256) tooMany = true;
        else counts.set(key, 1);
      } else counts.set(key, prev + 1);
    }
  }
  return { opaque, grey, colours: tooMany ? null : counts };
}

// One fully-transparent colour that no opaque pixel shares, if it exists:
// then a tRNS key can replace the alpha channel entirely.
function findTransparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : ((rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2]);
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : ((rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2]);
    if (v === key) return -1;
  }
  return key;
}

// ---- Colour-form construction ------------------------------------------------
// A form: { colourType, bpp, samples, plte, trns }.
function paletteForm(rgba, counts, order) {
  const entries = [...counts.entries()].map(([key, count]) => ({
    r: (key >>> 24) & 0xff, g: (key >>> 16) & 0xff, b: (key >>> 8) & 0xff,
    a: key & 0xff, key, count,
  }));
  const lum = (e) => 299 * e.r + 587 * e.g + 114 * e.b;
  entries.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0, ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return (lum(x) - lum(y)) || (x.key - y.key);
    return (y.count - x.count) || (x.key - y.key);
  });
  const index = new Map(entries.map((e, i) => [e.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = -1;
  entries.forEach((e, i) => {
    plte[i * 3] = e.r; plte[i * 3 + 1] = e.g; plte[i * 3 + 2] = e.b;
    if (e.a !== 255) lastTransparent = i;
  });
  const trns = lastTransparent < 0
    ? null
    : Uint8Array.from(entries.slice(0, lastTransparent + 1), (e) => e.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba, colourType) {
  const n = rgba.length >>> 2;
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else if (colourType === 2) { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; out[s + 3] = rgba[d + 3]; }
  }
  return { colourType, bpp: ch, samples: out, plte: null, trns: null };
}

function keyedForm(rgba, grey, key) {
  // RGB (or grey) + tRNS key instead of an alpha channel.
  if (grey) {
    const form = channelForm(rgba, 0);
    form.trns = Uint8Array.of(0, key & 0xff);
    return form;
  }
  const form = channelForm(rgba, 2);
  form.trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  return form;
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? -1 : findTransparentKey(rgba, grey);
  if (key >= 0) {
    forms.push(keyedForm(rgba, grey, key));
  } else if (grey) {
    forms.push(channelForm(rgba, opaque ? 0 : 4));
  } else {
    forms.push(channelForm(rgba, opaque ? 2 : 6));
  }
  return forms;
}

// ---- Filtering ---------------------------------------------------------------
// Filter one row of `cur` (bpp bytes per pixel) against `prev` (or null)
// with filter `type` into `out`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const above = prev === null ? 0 : prev[i];
    const upLeft = (prev === null || i < bpp) ? 0 : prev[i - bpp];
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = above;
    else if (type === 3) pred = (left + above) >> 1;
    else pred = paethPredict(left, above, upLeft);
    out[i] = (cur[i] - pred) & 0xff;
  }
}

// Cheap per-row cost: sum of |filtered byte| read as signed.
function rowCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter a whole image by the per-row minimum-cost choice ('minsum'), and
// also try every row under one fixed filter; return the best raw stream
// found among those candidates by actual level-9 size later. The caller
// screens the candidates with real deflates.
function filteredMinsum(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestType = 0, bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const c = rowCost(trial[t]);
      if (c < bestCost) { bestCost = c; bestType = t; }
    }
    const at = y * (stride + 1);
    raw[at] = bestType;
    raw.set(trial[bestType], at + 1);
  }
  return raw;
}

function filteredFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// How many distinct neighbouring byte pairs a filtered row holds.
function pairsCost(row) {
  const seen = new Set();
  for (let i = 1; i < row.length; i++) seen.add((row[i - 1] << 8) | row[i]);
  return seen.size;
}

// Filter a whole image by the per-row fewest-pairs choice.
function filteredPairs(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestType = 0, bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const c = pairsCost(trial[t]);
      if (c < bestCost) { bestCost = c; bestType = t; }
    }
    const at = y * (stride + 1);
    raw[at] = bestType;
    raw.set(trial[bestType], at + 1);
  }
  return raw;
}

// Brute-force filter choice: for each row, compress each of the five
// filtered rows (filter byte included) at level 4 with the previous 32 KiB
// of chosen output as dictionary, and keep the filter whose trial
// compresses smallest. A row whose best trial is all zeroes is decided
// immediately without trying the rest. This is the expensive search, so
// the caller runs it only for the form that already won the cheap screen.
function filteredBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const dict = raw.subarray(Math.max(0, at - 32768), at);
    let bestType = 0, bestLen = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let allZero = true;
      for (let i = 1; i < trial[t].length; i++) {
        if (trial[t][i] !== 0) { allZero = false; break; }
      }
      if (allZero) { bestType = t; bestLen = -1; break; }
      const len = deflateSync(trial[t], dict.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: dict }).length;
      if (len < bestLen) { bestLen = len; bestType = t; }
    }
    raw.set(trial[bestType], at);
  }
  return raw;
}

// ---- Deflate screening -------------------------------------------------------
// Cheap screen: one level-6 deflate, used to rank every candidate.
// Compress `raw` at level 9 under two strategies and keep the smaller stream.
function bestDeflate(raw) {
  const a = deflateSync(raw, { level: 9, memLevel: 9, strategy: zconst.Z_DEFAULT_STRATEGY });
  const b = deflateSync(raw, { level: 9, memLevel: 9, strategy: zconst.Z_FILTERED });
  return a.length <= b.length ? a : b;
}
function screenDeflate(raw) {
  return deflateSync(raw, { level: 6, memLevel: 9, strategy: zconst.Z_DEFAULT_STRATEGY });
}

// Encode one image: screen each colour form with the cheap filter choices
// (per-row minimum-sum, per-row fewest-pairs, every fixed filter) at level 6,
// then run the brute-force per-row search on the winning form only, and
// write the best two raw streams at level 9, keeping the smaller PNG.
function encodeImage(rgba, width, height) {
  let bestRaw = null;
  let bestForm = null;
  let bestScreen = Infinity;
  for (const form of formsOf(rgba)) {
    const overhead = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    const candidates = [
      filteredMinsum(form.samples, width, height, form.bpp),
      filteredPairs(form.samples, width, height, form.bpp),
      // Every fixed filter: on images with large flat transparent areas
      // the unfiltered rows compress far better than any per-row choice.
      filteredFixed(form.samples, width, height, form.bpp, 0),
      filteredFixed(form.samples, width, height, form.bpp, 1),
      filteredFixed(form.samples, width, height, form.bpp, 2),
      filteredFixed(form.samples, width, height, form.bpp, 4),
    ];
    for (const raw of candidates) {
      const total = screenDeflate(raw).length + overhead;
      if (total < bestScreen) {
        bestScreen = total;
        bestRaw = raw;
        bestForm = form;
      }
    }
  }
  const overhead = (bestForm.plte ? 12 + bestForm.plte.length : 0) + (bestForm.trns ? 12 + bestForm.trns.length : 0);
  const bruteRaw = filteredBrute(bestForm.samples, width, height, bestForm.bpp);
  let best = { total: Infinity, form: bestForm, stream: null };
  for (const raw of [bestRaw, bruteRaw]) {
    const stream = bestDeflate(raw);
    if (stream.length + overhead < best.total) {
      best = { total: stream.length + overhead, form: bestForm, stream };
    }
  }
  return assemble(width, height, best.form.colourType, best.form.plte, best.form.trns, best.stream);
}

// ---- Main ----------------------------------------------------------------------
for (const id of readdirSync(IN_DIR).sort()) {
  const image = readStoredPng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  const png = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), png);
}
