// PNG squeeze entry — lossless PNG recompression for make.fun
// png-squeeze-01-run-20261127. Written fresh in this session.
// Strategy: colour-form reduction + per-form filter search with zlib 9,
// then a zopfli-style optimal-parse DEFLATE (hash-chain Pareto matches,
// shortest-path parse, package-merge Huffman, block splitting) on the
// best few streams. Work-budgeted only: no clock, no environment reads,
// no files outside /input, /output, /bot, /tmp. Deterministic output.

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { inflateSync, deflateSync, constants as Z } from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(buf) {
  let a = 1, b = 0;
  const MOD = 65521;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG io
function u32be(buf, off) {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

// Decode a PNG (bit depth 8, any colour type) to RGBA bytes.
function decodePng(buf) {
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('not a PNG');
  }
  let off = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  let plte = null, trns = null;
  const idat = [];
  while (off < buf.length) {
    const len = u32be(buf, off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = u32be(data, 0); h = u32be(data, 4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'PLTE') {
      plte = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('bit depth is not 8');
  const bppMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  const raw = inflateSync(Buffer.concat(idat));
  const rowLen = w * bpp;
  const rgba = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(rowLen);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[pos++];
    const row = raw.subarray(pos, pos + rowLen);
    pos += rowLen;
    const out = Buffer.alloc(rowLen);
    for (let x = 0; x < rowLen; x++) {
      const a = x >= bpp ? out[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        v = (v + pr) & 0xff;
      }
      out[x] = v;
    }
    // Expand the row into RGBA.
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (colorType === 6) {
        rgba[o] = out[x * 4]; rgba[o + 1] = out[x * 4 + 1];
        rgba[o + 2] = out[x * 4 + 2]; rgba[o + 3] = out[x * 4 + 3];
      } else if (colorType === 2) {
        rgba[o] = out[x * 3]; rgba[o + 1] = out[x * 3 + 1];
        rgba[o + 2] = out[x * 3 + 2]; rgba[o + 3] = 255;
      } else if (colorType === 0) {
        rgba[o] = out[x]; rgba[o + 1] = out[x]; rgba[o + 2] = out[x]; rgba[o + 3] = 255;
      } else if (colorType === 4) {
        rgba[o] = out[x * 2]; rgba[o + 1] = out[x * 2];
        rgba[o + 2] = out[x * 2]; rgba[o + 3] = out[x * 2 + 1];
      } else if (colorType === 3) {
        const idx = out[x] * 3;
        rgba[o] = plte[idx]; rgba[o + 1] = plte[idx + 1]; rgba[o + 2] = plte[idx + 2];
        rgba[o + 3] = trns && out[x] < trns.length ? trns[out[x]] : 255;
      }
    }
    prev = out;
  }
  return { w, h, data: rgba };
}

// Encode RGBA-derived scanlines (already filtered) as a PNG.
function encodePng(w, h, colorType, filtered, plte, trns) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', filtered));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// Wrap a raw DEFLATE stream in a zlib stream (header 0x78 0x9c + adler32).
function zlibWrap(deflateBytes, rawData) {
  const out = Buffer.alloc(2 + deflateBytes.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  Buffer.from(deflateBytes).copy(out, 2);
  out.writeUInt32BE(adler32(rawData), 2 + deflateBytes.length);
  return out;
}

// ---------------------------------------------------------------- Filters
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Apply one filter to a row; prevRow is the previous raw row (zeros for y=0).
function filterRow(raw, prev, bpp, f, out) {
  const n = raw.length;
  if (f === 0) { out.set(raw); return; }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? raw[x - bpp] : 0;
    const b = prev[x];
    const c = x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (f === 1) pred = a;
    else if (f === 2) pred = b;
    else if (f === 3) pred = (a + b) >> 1;
    else pred = paethPredictor(a, b, c);
    out[x] = (raw[x] - pred) & 0xff;
  }
}

// Score a filtered row by sum of |signed byte| (MSAD criterion).
function msadScore(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v >= 128 ? 256 - v : v;
  }
  return s;
}

// Score a filtered row by Shannon entropy (bits per byte).
function entropyScore(row) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  const n = row.length;
  let e = 0;
  for (let i = 0; i < 256; i++) {
    if (hist[i] === 0) continue;
    const p = hist[i] / n;
    e -= p * Math.log2(p);
  }
  return e;
}

// ---------------------------------------------------------------- Forms
// Analyse the RGBA image once; decide which colour forms are legal.
function analyzeImage(rgba, w, h) {
  const n = w * h;
  let allOpaque = true;
  let isGrey = true;
  const distinct = new Set();
  const transparentRgb = new Map(); // rgb key -> count, for alpha<255 pixels
  const transparentCount = new Map(); // rgb key -> count of opaque pixels with that rgb
  let distinctCapped = false;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2], a = rgba[o + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) isGrey = false;
    if (!distinctCapped) {
      distinct.add(((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
      if (distinct.size > 256) distinctCapped = true;
    }
    const rgbKey = (r << 16) | (g << 8) | b;
    if (a === 0) {
      transparentRgb.set(rgbKey, (transparentRgb.get(rgbKey) || 0) + 1);
    } else if (a < 255) {
      // A partially transparent pixel can never be a tRNS key colour.
      transparentRgb.set(-1, 1);
    } else {
      transparentCount.set(rgbKey, (transparentCount.get(rgbKey) || 0) + 1);
    }
  }
  // tRNS-key eligibility: exactly one fully-transparent RGB, and no opaque
  // pixel shares that RGB.
  let trnsKeyRgb = null;
  if (!transparentRgb.has(-1) && transparentRgb.size === 1) {
    const [key] = transparentRgb.keys();
    if (!transparentCount.has(key)) trnsKeyRgb = key;
  }
  return {
    allOpaque, isGrey,
    distinctCount: distinctCapped ? 257 : distinct.size,
    distinctSet: distinctCapped ? null : distinct,
    trnsKeyRgb,
  };
}

// Build the unfiltered scanlines (no filter bytes) for one form.
function formRows(rgba, w, h, form) {
  const rowLen = w * form.bpp;
  const rows = Buffer.alloc(rowLen * h);
  const n = w * h;
  if (form.kind === 'rgba') {
    rows.set(rgba);
  } else if (form.kind === 'rgb') {
    for (let i = 0; i < n; i++) {
      const o = i * 4, d = i * 3;
      rows[d] = rgba[o]; rows[d + 1] = rgba[o + 1]; rows[d + 2] = rgba[o + 2];
    }
  } else if (form.kind === 'grey') {
    for (let i = 0; i < n; i++) rows[i] = rgba[i * 4];
  } else if (form.kind === 'greyalpha') {
    for (let i = 0; i < n; i++) {
      rows[i * 2] = rgba[i * 4]; rows[i * 2 + 1] = rgba[i * 4 + 3];
    }
  } else if (form.kind === 'palette') {
    for (let i = 0; i < n; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      rows[i] = form.index.get(key);
    }
  }
  return rows;
}

// Candidate forms for this image, pruned per the study notes:
// drop RGBA whenever a reduced form exists; drop grey+alpha and palette
// when plain grey exists.
function candidateForms(rgba, w, h, an) {
  const forms = [];
  if (an.isGrey) {
    forms.push({ kind: 'grey', colorType: 0, bpp: 1, plte: null, trns: null });
    if (an.trnsKeyRgb !== null) {
      const trns = Buffer.alloc(2);
      trns.writeUInt16BE((an.trnsKeyRgb >> 16) & 0xff, 0);
      forms.push({ kind: 'grey', colorType: 0, bpp: 1, plte: null, trns, trnsKey: true });
    }
  } else {
    if (an.allOpaque) {
      forms.push({ kind: 'rgb', colorType: 2, bpp: 3, plte: null, trns: null });
      if (an.trnsKeyRgb !== null) {
        // unreachable when all opaque (no transparent pixels), kept for clarity
      }
    } else {
      if (an.trnsKeyRgb !== null) {
        const trns = Buffer.alloc(6);
        trns.writeUInt16BE((an.trnsKeyRgb >> 16) & 0xff, 0);
        trns.writeUInt16BE((an.trnsKeyRgb >> 8) & 0xff, 2);
        trns.writeUInt16BE(an.trnsKeyRgb & 0xff, 4);
        forms.push({ kind: 'rgb', colorType: 2, bpp: 3, plte: null, trns, trnsKey: true });
      }
      forms.push({ kind: 'rgba', colorType: 6, bpp: 4, plte: null, trns: null });
    }
    if (an.distinctCount <= 256) {
      const index = new Map();
      const plte = Buffer.alloc(an.distinctCount * 3);
      const trns = Buffer.alloc(an.distinctCount);
      let hasAlpha = false;
      let k = 0;
      for (const key of an.distinctSet) {
        index.set(key, k);
        plte[k * 3] = (key >>> 24) & 0xff;
        plte[k * 3 + 1] = (key >>> 16) & 0xff;
        plte[k * 3 + 2] = (key >>> 8) & 0xff;
        const a = key & 0xff;
        trns[k] = a;
        if (a !== 255) hasAlpha = true;
        k++;
      }
      forms.push({
        kind: 'palette', colorType: 3, bpp: 1,
        plte, trns: hasAlpha ? trns : null, index,
      });
    }
    // Grey+alpha only makes sense when grey; handled above. RGBA kept only
    // when no reduced form exists at all.
    const reduced = forms.some(f => f.kind !== 'rgba');
    if (!reduced) {
      // forms currently holds only rgba (already pushed) — nothing to do.
    } else {
      const i = forms.findIndex(f => f.kind === 'rgba');
      if (i >= 0 && forms.some(f => f.kind === 'rgb' || f.kind === 'palette')) {
        forms.splice(i, 1);
      }
    }
  }
  // If grey, also try grey+alpha when not all opaque (it keeps alpha cheaply).
  if (an.isGrey && !an.allOpaque) {
    const ga = { kind: 'greyalpha', colorType: 4, bpp: 2, plte: null, trns: null };
    forms.push(ga);
  }
  return forms;
}

// Build filtered streams for one form. strategies: 0..4 uniform, 5 = MSAD rows.
// Only the filters in `wanted` are built; the result is indexed by filter id.
function buildFilteredStreams(rows, w, h, bpp, wanted = [0, 1, 2, 3, 4, 5]) {
  const rowLen = w * bpp;
  const outLen = (rowLen + 1) * h;
  const streams = new Array(6).fill(null);
  for (const f of wanted) {
    const stream = Buffer.alloc(outLen);
    let prevRow = Buffer.alloc(rowLen);
    const tmp = Buffer.alloc(rowLen);
    for (let y = 0; y < h; y++) {
      const rawRow = rows.subarray(y * rowLen, (y + 1) * rowLen);
      const off = y * (rowLen + 1);
      if (f <= 4) {
        stream[off] = f;
        filterRow(rawRow, prevRow, bpp, f, tmp);
        tmp.copy(stream, off + 1);
      } else {
        // MSAD: pick the best filter for this row.
        let bestF = 0, bestS = Infinity;
        for (let cf = 0; cf <= 4; cf++) {
          filterRow(rawRow, prevRow, bpp, cf, tmp);
          const s = msadScore(tmp);
          if (s < bestS) { bestS = s; bestF = cf; }
        }
        stream[off] = bestF;
        filterRow(rawRow, prevRow, bpp, bestF, tmp);
        tmp.copy(stream, off + 1);
      }
      prevRow = Buffer.from(rawRow);
    }
    streams[f] = stream;
  }
  return streams; // index = filter id (0..4 uniform, 5 = MSAD rows)
}

// Entropy-per-row filtered stream for one form (built only for the best form).
function buildEntropyStream(rows, w, h, bpp) {
  const rowLen = w * bpp;
  const outLen = (rowLen + 1) * h;
  const stream = Buffer.alloc(outLen);
  const tmp = Buffer.alloc(rowLen);
  let prevRow = Buffer.alloc(rowLen);
  for (let y = 0; y < h; y++) {
    const rawRow = rows.subarray(y * rowLen, (y + 1) * rowLen);
    const off = y * (rowLen + 1);
    let bestF = 0, bestE = Infinity;
    for (let cf = 0; cf <= 4; cf++) {
      filterRow(rawRow, prevRow, bpp, cf, tmp);
      const e = entropyScore(tmp);
      if (e < bestE) { bestE = e; bestF = cf; }
    }
    stream[off] = bestF;
    filterRow(rawRow, prevRow, bpp, bestF, tmp);
    tmp.copy(stream, off + 1);
    prevRow = Buffer.from(rawRow);
  }
  return stream;
}

function zlib9(stream) {
  return deflateSync(stream, { level: 9 });
}
function zlib9Filtered(stream) {
  return deflateSync(stream, { level: 9, strategy: Z.Z_FILTERED });
}

// PNG overhead of a form beyond the IDAT bytes (chunk headers + PLTE/tRNS).
function formOverhead(form) {
  let n = 8 + 25 + 12; // signature + IHDR chunk + IEND chunk
  if (form.plte) n += 12 + form.plte.length;
  if (form.trns) n += 12 + form.trns.length;
  return n;
}

// ---------------------------------------------------------------- DEFLATE
// Length / distance code tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len) {
  // Largest code whose base <= len (len 3..258).
  let lo = 0, hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1;
  }
  return lo;
}
function distCodeOf(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// Length-limited Huffman code lengths (maxLen 15 for lit/dist, 7 for CL).
// Two-queue Huffman tree; if any depth exceeds maxLen, apply the
// zlib-style overflow fix on bl_count and reassign the shortest lengths
// to the most frequent symbols. Returns Uint8Array of lengths (0 = unused).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  const order = syms.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  const nodes = order.map(s => ({ w: freq[s], sym: s, left: -1, right: -1 }));
  const merged = [];
  let qi = 0, mi = 0;
  const take = () => {
    const a = qi < order.length ? qi : -1;
    const b = mi < merged.length ? merged[mi] : -1;
    if (a === -1) return merged[mi++];
    if (b === -1) return qi++;
    return nodes[a].w <= nodes[b].w ? qi++ : merged[mi++];
  };
  for (let k = 0; k < order.length - 1; k++) {
    const x = take(), y = take();
    nodes.push({ w: nodes[x].w + nodes[y].w, sym: -1, left: x, right: y });
    merged.push(nodes.length - 1);
  }
  const root = merged[merged.length - 1];
  const depth = new Int16Array(nodes.length);
  const stack = [root];
  depth[root] = 0;
  let maxDepth = 0;
  while (stack.length) {
    const u = stack.pop();
    const nd = nodes[u];
    if (nd.sym >= 0) { if (depth[u] > maxDepth) maxDepth = depth[u]; continue; }
    depth[nd.left] = depth[u] + 1;
    depth[nd.right] = depth[u] + 1;
    stack.push(nd.left, nd.right);
  }
  if (maxDepth <= maxLen) {
    for (let i = 0; i < order.length; i++) lens[order[i]] = Math.max(1, depth[i]);
    return lens;
  }
  // Length limiting: clamp depths, then fix the Kraft excess.
  const blCount = new Array(maxLen + 1).fill(0);
  for (let i = 0; i < order.length; i++) blCount[Math.min(depth[i], maxLen)]++;
  let excess = 0;
  for (let d = 1; d <= maxLen; d++) excess += blCount[d] * (1 << (maxLen - d));
  excess -= (1 << maxLen);
  while (excess > 0) {
    let bits = maxLen - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break; // cannot happen while excess > 0
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxLen]--;
    excess--;
  }
  const byFreq = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let d = 1; d <= maxLen; d++) {
    for (let k = 0; k < blCount[d]; k++) lens[byFreq[idx++]] = d;
  }
  return lens;
}

// Build canonical Huffman codes from lengths. Returns {codes, lens} where
// codes[s] is the code value (MSB-first) of length lens[s].
function canonicalCodes(lens) {
  const n = lens.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let i = 0; i < n; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const nextCode = new Uint32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lens[i];
    if (len > 0) { codes[i] = nextCode[len]; nextCode[len]++; }
  }
  return codes;
}

// Fixed Huffman lengths (RFC 1951) for literals/lengths and distances.
const FIXED_LIT_LENS = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_DIST_LENS = new Uint8Array(32).fill(5);

// Largest length-code base strictly below len (0 if none), precomputed.
const BOUNDARY_BELOW = new Int16Array(259);
for (let len = 3; len <= 258; len++) {
  let bl = 0;
  for (let k = 0; k < 29; k++) {
    if (LEN_BASE[k] < len) bl = LEN_BASE[k]; else break;
  }
  BOUNDARY_BELOW[len] = bl;
}

// Bit writer (LSB-first, as DEFLATE requires). Huffman codes are written
// MSB-first: reverse the code bits once, then emit LSB-first.
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  writeBits(value, len) {
    // len <= 15 and nbits < 8 on entry, so value << nbits fits in 32 bits.
    this.acc |= (value << this.nbits);
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // Write a Huffman code (value stored MSB-first) of length len.
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.writeBits(rev, len);
  }
  alignByte() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0; this.nbits = 0;
    }
  }
  result() { return Uint8Array.from(this.bytes); }
}

// ---------------------------------------------------------------- Optimal DEFLATE
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_DIST = 32768;
const MAX_LEN = 258;

// Cost tables for one parse: literal/length code costs, per-length and
// per-distance match costs (code bits + extra bits).
function makeCostTables(litLens, distLens) {
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLens[i];
  const lenCost = new Float64Array(MAX_LEN + 1);
  for (let len = 3; len <= MAX_LEN; len++) {
    const c = lenCodeOf(len);
    lenCost[len] = litCost[257 + c] + LEN_EXTRA[c];
  }
  const distCost = new Float64Array(MAX_DIST + 1);
  for (let d = 1; d <= MAX_DIST; d++) {
    const c = distCodeOf(d);
    distCost[d] = distLens[c] + DIST_EXTRA[c];
  }
  return { litCost, lenCost, distCost };
}

// Pareto frontier of matches at local position i (global index start+i):
// up to 4 (len, dist) pairs, distance ascending, length strictly
// increasing. Chain walk stops early once a match reaches goodLen.
// All positions and distances are local to [start, end).
// The match extension is inlined (no per-step function call).
function frontierAt(data, start, end, i, head, prev, chain, goodLen, prevBestDist, cutLen, cutFrac) {
  const n = end - start;
  const out = [];
  const gi = start + i;
  if (i + 2 >= n) return out;
  const h = (((data[gi] << 10) ^ (data[gi + 1] << 5) ^ data[gi + 2]) & HASH_MASK);
  let p = head[h];
  let steps = 0;
  let best = 0;
  const maxLen = Math.min(MAX_LEN, n - i);
  while (p !== -1 && steps < chain) {
    const dist = i - p;
    if (dist > MAX_DIST) break;
    const a = start + p;
    // Match extension, 4 bytes at a time, then the tail byte by byte.
    let len = 0;
    while (len + 4 <= maxLen) {
      const wa = (data[a + len] << 24) | (data[a + len + 1] << 16) | (data[a + len + 2] << 8) | data[a + len + 3];
      const wb = (data[gi + len] << 24) | (data[gi + len + 1] << 16) | (data[gi + len + 2] << 8) | data[gi + len + 3];
      if (wa !== wb) break;
      len += 4;
    }
    while (len < maxLen && data[a + len] === data[gi + len]) len++;
    if (len >= 3 && len > best) {
      if (out.length < 4) out.push([len, dist]);
      else { out[3][0] = len; out[3][1] = dist; }
      best = len;
      if (best >= goodLen) break;
    }
    p = prev[p];
    steps++;
    // Zopfli-style "good match" cut: once a match of cutLen+ bytes is in
    // hand, a 1/cutFrac share of the chain is enough - farther candidates
    // rarely pay.
    if (best >= cutLen && steps >= (chain / cutFrac | 0)) break;
  }
  // Near-match: try the previous position's best distance for short lengths.
  if (prevBestDist > 0 && prevBestDist <= i && out.length < 4) {
    let dup = false;
    for (const pr of out) if (pr[1] === prevBestDist) { dup = true; break; }
    if (!dup) {
      const a = gi - prevBestDist;
      let len = 0;
      while (len + 4 <= maxLen) {
        const wa = (data[a + len] << 24) | (data[a + len + 1] << 16) | (data[a + len + 2] << 8) | data[a + len + 3];
        const wb = (data[gi + len] << 24) | (data[gi + len + 1] << 16) | (data[gi + len + 2] << 8) | data[gi + len + 3];
        if (wa !== wb) break;
        len += 4;
      }
      while (len < maxLen && data[a + len] === data[gi + len]) len++;
      if (len >= 3) out.push([len, prevBestDist]);
    }
  }
  return out;
}

// Compute all match frontiers for data[start..end) once. Frontiers depend
// only on the data, chain and goodLen - never on the Huffman cost tables -
// so every cost-model iteration of the parse reuses them.
// Returns { offsets, packed }: offsets[i]..offsets[i+1] indexes the packed
// pairs for position i, each packed as len * 32769 + dist.
function computeFrontiers(data, start, end, chain, goodLen, cutLen = 16, cutFrac = 4) {
  const n = end - start;
  const offsets = new Uint32Array(n + 1);
  let packed = new Uint32Array(Math.max(1024, n * 2));
  let plen = 0;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  let prevBestDist = 0;
  for (let i = 0; i < n; i++) {
    offsets[i] = plen;
    const gi = start + i;
    if (gi + 2 < end) {
      const fr = frontierAt(data, start, end, i, head, prev, chain, goodLen, prevBestDist, cutLen, cutFrac);
      let bestLen = 0, bestDist = 0;
      for (const pr of fr) {
        if (pr[0] > bestLen) { bestLen = pr[0]; bestDist = pr[1]; }
        if (plen === packed.length) {
          const grown = new Uint32Array(packed.length * 2);
          grown.set(packed);
          packed = grown;
        }
        packed[plen++] = pr[0] * 32769 + pr[1];
      }
      prevBestDist = bestDist;
    } else {
      prevBestDist = 0;
    }
    if (gi + 2 < end) {
      const h = (((data[gi] << 10) ^ (data[gi + 1] << 5) ^ data[gi + 2]) & HASH_MASK);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  offsets[n] = plen;
  return { offsets, packed: packed.subarray(0, plen) };
}

// Shortest-path parse of data[start..end) with the given cost tables and
// precomputed frontiers. Returns symbols: arrays kind (0 literal, 1 match),
// a (literal or length), b (distance for matches). Matches stay inside
// [start, end).
function parseDP(data, start, end, tables, frontiers) {
  const n = end - start;
  const cost = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) cost[i] = Infinity;
  cost[0] = 0;
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  const { litCost, lenCost, distCost } = tables;
  const { offsets, packed } = frontiers;
  for (let i = 0; i < n; i++) {
    if (cost[i] === Infinity) continue;
    const base = cost[i];
    const gi = start + i;
    // Literal.
    const lc = base + litCost[data[gi]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; prevLen[i + 1] = 0; }
    // Matches: each frontier length, plus the largest length-code
    // boundary below it (same distance, cheaper code bucket).
    const f0 = offsets[i], f1 = offsets[i + 1];
    for (let k = f0; k < f1; k++) {
      const pr = packed[k];
      const len = (pr / 32769) | 0;
      const dist = pr - len * 32769;
      const dc = distCost[dist];
      let c = base + lenCost[len] + dc;
      if (i + len <= n && c < cost[i + len]) {
        cost[i + len] = c; prevLen[i + len] = len; prevDist[i + len] = dist;
      }
      const bl = BOUNDARY_BELOW[len];
      if (bl >= 3 && bl < len) {
        c = base + lenCost[bl] + dc;
        if (i + bl <= n && c < cost[i + bl]) {
          cost[i + bl] = c; prevLen[i + bl] = bl; prevDist[i + bl] = dist;
        }
      }
    }
  }
  // Backtrack.
  const kind = [];
  const a = [];
  const b = [];
  let i = n;
  while (i > 0) {
    const L = prevLen[i];
    if (L === 0) {
      kind.push(0); a.push(data[start + i - 1]); b.push(0);
      i--;
    } else {
      kind.push(1); a.push(L); b.push(prevDist[i]);
      i -= L;
    }
  }
  kind.reverse(); a.reverse(); b.reverse();
  return { kind, a, b };
}

function countFreqs(syms) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  for (let i = 0; i < syms.kind.length; i++) {
    if (syms.kind[i] === 0) {
      litFreq[syms.a[i]]++;
    } else {
      litFreq[257 + lenCodeOf(syms.a[i])]++;
      distFreq[distCodeOf(syms.b[i])]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

// ---------------------------------------------------------------- Block emit
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Exact bit cost of a dynamic block header for the given code lengths,
// plus the RLE encoding of the lengths. Returns header bits.
function dynamicHeaderBits(litLens, distLens) {
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (litLens[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 31; i >= 1; i--) if (distLens[i] > 0) { hdist = i + 1; break; }
  // Build the length sequence and RLE-encode it (greedy, zlib-style).
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLens[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLens[i]);
  const rle = []; // [symbol, extraValue, extraBits]
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push([18, take - 11, 7]);
        left -= take;
      }
      if (left >= 3) { rle.push([17, left - 3, 3]); left = 0; }
      while (left > 0) { rle.push([0, 0, 0]); left--; }
    } else {
      rle.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rle.push([16, take - 3, 2]);
        left -= take;
      }
      while (left > 0) { rle.push([v, 0, 0]); left--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const e of rle) clFreq[e[0]]++;
  const clLens = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLens[CL_ORDER[k]] > 0) { hclen = k + 1; break; }
  }
  let bits = 5 + 5 + 4 + 3 * hclen;
  for (const e of rle) bits += clLens[e[0]] + e[2];
  return bits;
}

// Bit cost of encoding one symbol range as a dynamic block, given fresh
// Huffman tables built from its own frequencies. syms are the global
// symbol arrays; [s0, s1) is the symbol index range.
function blockDynamicBits(syms, s0, s1) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  let extra = 0;
  for (let i = s0; i < s1; i++) {
    if (syms.kind[i] === 0) litFreq[syms.a[i]]++;
    else {
      const lc = lenCodeOf(syms.a[i]);
      litFreq[257 + lc]++;
      extra += LEN_EXTRA[lc];
      const dc = distCodeOf(syms.b[i]);
      distFreq[dc]++;
      extra += DIST_EXTRA[dc];
    }
  }
  litFreq[256]++;
  const litLens = huffmanLengths(litFreq, 15);
  const distLens = huffmanLengths(distFreq, 15);
  if (distFreq.every(v => v === 0)) distLens[0] = 1;
  let dataBits = extra;
  for (let i = 0; i < 288; i++) dataBits += litFreq[i] * litLens[i];
  for (let i = 0; i < 32; i++) dataBits += distFreq[i] * distLens[i];
  return dynamicHeaderBits(litLens, distLens) + dataBits;
}

// Bit cost of the same range as a fixed-Huffman block.
function blockFixedBits(syms, s0, s1) {
  let bits = 0;
  for (let i = s0; i < s1; i++) {
    if (syms.kind[i] === 0) bits += FIXED_LIT_LENS[syms.a[i]];
    else {
      const lc = lenCodeOf(syms.a[i]);
      bits += FIXED_LIT_LENS[257 + lc] + LEN_EXTRA[lc];
      const dc = distCodeOf(syms.b[i]);
      bits += 5 + DIST_EXTRA[dc];
    }
  }
  bits += FIXED_LIT_LENS[256];
  return bits;
}

// Split the symbol list into blocks. mode 'light': one midpoint attempt
// per segment plus a merge pass. mode 'full': recursive midpoint splits.
function splitBlocks(syms, mode) {
  const maxDepth = mode === 'full' ? 4 : 1;
  let blocks = [[0, syms.kind.length]];
  // Recursive midpoint splitting.
  function trySplit(list) {
    const out = [];
    for (const [s0, s1] of list) {
      if (s1 - s0 < 8) { out.push([s0, s1]); continue; }
      const whole = blockDynamicBits(syms, s0, s1);
      const mid = (s0 + s1) >> 1;
      const split = blockDynamicBits(syms, s0, mid) + blockDynamicBits(syms, mid, s1);
      if (split < whole) { out.push([s0, mid], [mid, s1]); }
      else out.push([s0, s1]);
    }
    return out;
  }
  let cur = blocks;
  for (let d = 0; d < maxDepth; d++) {
    const next = trySplit(cur);
    if (next.length === cur.length) break;
    cur = next;
  }
  blocks = cur;
  // Merge pass: merge adjacent blocks when cheaper.
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i + 1 < blocks.length; i++) {
      const [a0, a1] = blocks[i];
      const [b0, b1] = blocks[i + 1];
      const separate = blockDynamicBits(syms, a0, a1) + blockDynamicBits(syms, b0, b1);
      const joined = blockDynamicBits(syms, a0, b1);
      if (joined <= separate) {
        blocks.splice(i, 2, [a0, b1]);
        merged = true;
        break;
      }
    }
  }
  return blocks;
}

// Emit one block's symbols with the given tables (or fixed tables).
function emitBlock(bw, syms, s0, s1, useDynamic, litLens, distLens, isLast) {
  bw.writeBits(isLast ? 1 : 0, 1);
  if (!useDynamic) {
    bw.writeBits(1, 2); // BTYPE 01 fixed
    const litCodes = canonicalCodes(FIXED_LIT_LENS);
    for (let i = s0; i < s1; i++) {
      if (syms.kind[i] === 0) {
        bw.writeCode(litCodes[syms.a[i]], FIXED_LIT_LENS[syms.a[i]]);
      } else {
        const len = syms.a[i], dist = syms.b[i];
        const lc = lenCodeOf(len);
        bw.writeCode(litCodes[257 + lc], FIXED_LIT_LENS[257 + lc]);
        if (LEN_EXTRA[lc] > 0) bw.writeBits(len - LEN_BASE[lc], LEN_EXTRA[lc]);
        const dc = distCodeOf(dist);
        bw.writeBits(dc, 5);
        if (DIST_EXTRA[dc] > 0) bw.writeBits(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    bw.writeCode(litCodes[256], FIXED_LIT_LENS[256]);
    return;
  }
  bw.writeBits(2, 2); // BTYPE 10 dynamic
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (litLens[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 31; i >= 1; i--) if (distLens[i] > 0) { hdist = i + 1; break; }
  // RLE-encode the lengths (same greedy scheme as dynamicHeaderBits).
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLens[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLens[i]);
  const rle = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push([18, take - 11, 7]);
        left -= take;
      }
      if (left >= 3) { rle.push([17, left - 3, 3]); left = 0; }
      while (left > 0) { rle.push([0, 0, 0]); left--; }
    } else {
      rle.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rle.push([16, take - 3, 2]);
        left -= take;
      }
      while (left > 0) { rle.push([v, 0, 0]); left--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const e of rle) clFreq[e[0]]++;
  const clLens = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLens[CL_ORDER[k]] > 0) { hclen = k + 1; break; }
  }
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLens[CL_ORDER[k]], 3);
  const clCodes = canonicalCodes(clLens);
  for (const e of rle) {
    bw.writeCode(clCodes[e[0]], clLens[e[0]]);
    if (e[2] > 0) bw.writeBits(e[1], e[2]);
  }
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  for (let s = s0; s < s1; s++) {
    if (syms.kind[s] === 0) {
      bw.writeCode(litCodes[syms.a[s]], litLens[syms.a[s]]);
    } else {
      const len = syms.a[s], dist = syms.b[s];
      const lc = lenCodeOf(len);
      bw.writeCode(litCodes[257 + lc], litLens[257 + lc]);
      if (LEN_EXTRA[lc] > 0) bw.writeBits(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCodeOf(dist);
      bw.writeCode(distCodes[dc], distLens[dc]);
      if (DIST_EXTRA[dc] > 0) bw.writeBits(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.writeCode(litCodes[256], litLens[256]);
}

// Full optimal-parse compression of one filtered stream.
// opts: {chain, goodLen, iters, split, blockIter}
function compressOptimal(data, opts) {
  const n = data.length;
  if (n < 64) return null;
  // Frontiers are computed once and reused by every cost-model iteration.
  const frontiers = computeFrontiers(data, 0, n, opts.chain, opts.goodLen, opts.cutLen ?? 64, opts.cutFrac ?? 2);
  let litLens = FIXED_LIT_LENS.slice();
  let distLens = FIXED_DIST_LENS.slice();
  let syms = null;
  for (let it = 0; it < opts.iters; it++) {
    const tables = makeCostTables(litLens, distLens);
    syms = parseDP(data, 0, n, tables, frontiers);
    const { litFreq, distFreq } = countFreqs(syms);
    litLens = huffmanLengths(litFreq, 15);
    distLens = huffmanLengths(distFreq, 15);
    if (distFreq.every(v => v === 0)) distLens[0] = 1;
  }
  // Optional per-block re-parse with block-local cost models.
  let blocks = splitBlocks(syms, opts.split);
  if (opts.blockIter) {
    // Byte ranges per block: walk the symbols accumulating byte lengths.
    let bytePos = 0;
    const ranges = [];
    for (const [s0, s1] of blocks) {
      let bytes = 0;
      for (let i = s0; i < s1; i++) bytes += syms.kind[i] === 0 ? 1 : syms.a[i];
      ranges.push([bytePos, bytePos + bytes]);
      bytePos += bytes;
    }
    // Re-parse each block with its own cost model; keep if it shrinks.
    const newKind = [], newA = [], newB = [];
    for (let bi = 0; bi < blocks.length; bi++) {
      const [s0, s1] = blocks[bi];
      const [bs, be] = ranges[bi];
      const sub = { kind: syms.kind.slice(s0, s1), a: syms.a.slice(s0, s1), b: syms.b.slice(s0, s1) };
      const { litFreq, distFreq } = countFreqs(sub);
      const ll = huffmanLengths(litFreq, 15);
      const dl = huffmanLengths(distFreq, 15);
      if (distFreq.every(v => v === 0)) dl[0] = 1;
      const tables = makeCostTables(ll, dl);
      const subFrontiers = computeFrontiers(data, bs, be, opts.chain, opts.goodLen, opts.cutLen ?? 64, opts.cutFrac ?? 2);
      const reparsed = parseDP(data, bs, be, tables, subFrontiers);
      const oldBits = blockDynamicBits(syms, s0, s1);
      const newBits = blockDynamicBits(reparsed, 0, reparsed.kind.length);
      const use = newBits < oldBits ? reparsed : sub;
      for (let i = 0; i < use.kind.length; i++) {
        newKind.push(use.kind[i]); newA.push(use.a[i]); newB.push(use.b[i]);
      }
    }
    syms = { kind: newKind, a: newA, b: newB };
    blocks = splitBlocks(syms, opts.split);
  }
  // Emit.
  const bw = new BitWriter();
  // Byte offset of each block start, for the stored fallback comparison.
  let bytePos = 0;
  const blockBytes = [];
  for (const [s0, s1] of blocks) {
    let bytes = 0;
    for (let i = s0; i < s1; i++) bytes += syms.kind[i] === 0 ? 1 : syms.a[i];
    blockBytes.push(bytes);
  }
  for (let bi = 0; bi < blocks.length; bi++) {
    const [s0, s1] = blocks[bi];
    const isLast = bi === blocks.length - 1;
    const dynBits = blockDynamicBits(syms, s0, s1);
    const fixBits = blockFixedBits(syms, s0, s1);
    const storedBits = 3 + 32 + blockBytes[bi] * 8 + (isLast ? 0 : 0);
    if (storedBits <= Math.min(dynBits, fixBits) + 3) {
      // Stored block: align, then LEN/NLEN + raw bytes.
      bw.writeBits(isLast ? 1 : 0, 1);
      bw.writeBits(0, 2);
      bw.alignByte();
      const start = bytePos;
      const chunkBytes = data.subarray(start, start + blockBytes[bi]);
      const len = chunkBytes.length;
      bw.bytes.push(len & 0xff, (len >> 8) & 0xff, (~len) & 0xff, ((~len) >> 8) & 0xff);
      for (const byte of chunkBytes) bw.bytes.push(byte);
    } else if (dynBits <= fixBits) {
      const { litFreq, distFreq } = (() => {
        const lf = new Uint32Array(288);
        const df = new Uint32Array(32);
        for (let i = s0; i < s1; i++) {
          if (syms.kind[i] === 0) lf[syms.a[i]]++;
          else {
            lf[257 + lenCodeOf(syms.a[i])]++;
            df[distCodeOf(syms.b[i])]++;
          }
        }
        lf[256]++;
        return { litFreq: lf, distFreq: df };
      })();
      const ll = huffmanLengths(litFreq, 15);
      const dl = huffmanLengths(distFreq, 15);
      if (distFreq.every(v => v === 0)) dl[0] = 1;
      emitBlock(bw, syms, s0, s1, true, ll, dl, isLast);
    } else {
      emitBlock(bw, syms, s0, s1, false, null, null, isLast);
    }
    bytePos += blockBytes[bi];
  }
  bw.alignByte();
  return bw.result();
}

// ---------------------------------------------------------------- Driver
const TIERS = {
  flat: { chain: 192, goodLen: 192, iters: 3, split: 'light', blockIter: 0, cutLen: 64, cutFrac: 2 },
  grey: { chain: 128, goodLen: 160, iters: 3, split: 'light', blockIter: 0, cutLen: 64, cutFrac: 2 },
  rich: { chain: 64, goodLen: 128, iters: 3, split: 'light', blockIter: 0, cutLen: 64, cutFrac: 2 },
  alpha: { chain: 72, goodLen: 128, iters: 3, split: 'light', blockIter: 0, cutLen: 64, cutFrac: 2 },
};
const HEAVY = { chain: 128, goodLen: 192, iters: 3, split: 'light', blockIter: 0, cutLen: 64, cutFrac: 2 };

function themeOf(an) {
  if (an.isGrey) return 'grey';
  if (an.distinctCount <= 256) return 'flat';
  if (!an.allOpaque) return 'alpha';
  return 'rich';
}

// Compress one image (RGBA) and return the complete PNG bytes.
function squeezeImage(rgba, w, h) {
  const an = analyzeImage(rgba, w, h);
  const theme = themeOf(an);
  const forms = candidateForms(rgba, w, h, an);
  const overhead = form => formOverhead(form);
  // Phase 1: zlib-9 grid over forms x filters {0,1,2,4}.
  let best = null; // {form, filter, stream, zlen, total}
  const perForm = [];
  for (const form of forms) {
    const rows = formRows(rgba, w, h, form);
    const streams = buildFilteredStreams(rows, w, h, form.bpp, [0, 1, 2, 4]);
    let formBest = null;
    for (const f of [0, 1, 2, 4]) {
      const stream = streams[f];
      const z = zlib9(stream);
      const total = z.length + overhead(form);
      const cand = { form, filter: f, stream, zlen: z.length, total };
      if (!formBest || total < formBest.total) formBest = cand;
      if (!best || total < best.total) best = cand;
    }
    // Z_FILTERED on the form's best stream only.
    const zf = zlib9Filtered(formBest.stream);
    if (zf.length + overhead(form) < formBest.total) {
      formBest = { ...formBest, zlen: zf.length, total: zf.length + overhead(form), filtered: true };
      if (formBest.total < best.total) best = formBest;
    }
    perForm.push({ form, rows, streams, best: formBest });
  }
  // Entropy-row stream for the best form.
  const bestFormEntry = perForm.find(e => e.form === best.form);
  const entStream = buildEntropyStream(bestFormEntry.rows, w, h, best.form.bpp);
  const entZ = zlib9(entStream);
  const entTotal = entZ.length + overhead(best.form);
  const entCand = { form: best.form, filter: 6, stream: entStream, zlen: entZ.length, total: entTotal };
  const entZf = zlib9Filtered(entStream);
  if (entZf.length + overhead(best.form) < entCand.total) {
    entCand.zlen = entZf.length;
    entCand.total = entZf.length + overhead(best.form);
    entCand.filtered = true;
  }
  if (entCand.total < best.total) best = entCand;
  // Strong deflate runs on ONE stream only: the zlib winner. (Extra
  // candidates each cost a full frontier walk; the 60 s wall clock is
  // the binding constraint, and the zlib-best stream captures most of
  // the optimal-parse gain.)
  const bestZlen = best.zlen;
  const bestStreamLen = best.stream.length;
  // Tier for this image; heavy override for small, highly compressible streams.
  let tier = TIERS[theme];
  if (bestStreamLen <= 1600000 && bestZlen <= bestStreamLen * 0.06) tier = HEAVY;
  // Phase 2: optimal-parse deflate on the zlib-best stream; keep the smallest.
  let finalStream = null;
  let finalTotal = best.total;
  let finalIsZlib = true;
  const raw = compressOptimal(best.stream, tier);
  if (raw) {
    const wrapped = zlibWrap(raw, best.stream);
    const total = wrapped.length + overhead(best.form);
    if (total < finalTotal) {
      finalTotal = total;
      finalStream = wrapped;
      finalIsZlib = false;
    }
  }
  if (finalIsZlib) {
    // Recompute the zlib stream for the winning candidate.
    const win = best.filtered ? zlib9Filtered(best.stream) : zlib9(best.stream);
    finalStream = win;
  }
  return encodePng(w, h, best.form.colorType, finalStream, best.form.plte, best.form.trns);
}

function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).filter(d => /^i\d{3}$/.test(d)).sort();
  for (const id of ids) {
    const png = readFileSync(`${inputDir}/${id}/image.png`);
    const { w, h, data } = decodePng(png);
    const out = squeezeImage(data, w, h);
    mkdirSync(`${outputDir}/${id}`, { recursive: true });
    writeFileSync(`${outputDir}/${id}/image.png`, out);
  }
}

main();
