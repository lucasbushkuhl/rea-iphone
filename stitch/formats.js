// Machine file writers: DST (Tajima), PES (Brother/Baby Lock, version 1 with
// PEC block), JEF (Janome), EXP (Melco). Plus a store-only ZIP writer.
//
// Input: a design from engine.js — ops [cmd, xMM, yMM, colorIndex] with the
// origin at the design center and +y down — and its colors.
//
// Trims: DST and EXP have no trim command; machines cut the thread after a
// set number of jump commands in a row (a machine setting, so it's an
// option here: `trimJumps`, default 3). PES/PEC has a trim flag on jumps.

import { CMD } from "./engine.js";

// Brother PEC thread chart (index 1..64), used for PES color indexes.
export const PEC_THREADS = [
  ["Prussian Blue", 0x1a0a94], ["Blue", 0x0f75ff], ["Teal Green", 0x00934c], ["Corn Flower Blue", 0xbabdfe],
  ["Red", 0xec0000], ["Reddish Brown", 0xe4995a], ["Magenta", 0xcc48ab], ["Light Lilac", 0xfdc4fa],
  ["Lilac", 0xdd84cd], ["Mint Green", 0x6bd38a], ["Deep Gold", 0xe4a945], ["Orange", 0xffbd42],
  ["Yellow", 0xffe600], ["Lime Green", 0x6cd900], ["Brass", 0xc1a941], ["Silver", 0xb5ad97],
  ["Russet Brown", 0xba9c5f], ["Cream Brown", 0xfaf59e], ["Pewter", 0x808080], ["Black", 0x000000],
  ["Ultramarine", 0x001cdf], ["Royal Purple", 0xdf00b8], ["Dark Gray", 0x626262], ["Dark Brown", 0x69260d],
  ["Deep Rose", 0xff0060], ["Light Brown", 0xbf8200], ["Salmon Pink", 0xf39178], ["Vermilion", 0xff6805],
  ["White", 0xf0f0f0], ["Violet", 0xc832cd], ["Seacrest", 0xb0bf9b], ["Sky Blue", 0x65bfeb],
  ["Pumpkin", 0xffba04], ["Cream Yellow", 0xfff06c], ["Khaki", 0xfeca15], ["Clay Brown", 0xf38101],
  ["Leaf Green", 0x37a923], ["Peacock Blue", 0x23465f], ["Gray", 0xa6a695], ["Warm Gray", 0xcebfa6],
  ["Dark Olive", 0x96aa02], ["Linen", 0xffe3c6], ["Pink", 0xff99d7], ["Deep Green", 0x007004],
  ["Lavender", 0xedccfb], ["Wisteria Violet", 0xc089d8], ["Beige", 0xe7d9b4], ["Carmine", 0xe90e86],
  ["Amber Red", 0xcf6829], ["Olive Green", 0x408615], ["Dark Fuchsia", 0xdb1797], ["Tangerine", 0xffa704],
  ["Light Blue", 0xb9ffff], ["Emerald Green", 0x228927], ["Purple", 0xb612cd], ["Moss Green", 0x00aa00],
  ["Flesh Pink", 0xfea9dc], ["Harvest Gold", 0xfed510], ["Electric Blue", 0x0097df], ["Lemon Yellow", 0xffff84],
  ["Fresh Green", 0xcfe774], ["Applique Material", 0xffc864], ["Applique Position", 0xffc8c8], ["Applique", 0xffc8c8],
];

// Janome thread chart (JEF color index 1..).
export const JEF_THREADS = [
  ["Black", 0x000000], ["White", 0xffffff], ["Sunflower", 0xffff17], ["Hazel", 0xfaa060], ["Green Dust", 0x5c7649],
  ["Green", 0x40c030], ["Sky", 0x65c2c8], ["Purple", 0xac80be], ["Pink", 0xf5bccb], ["Fresh Red", 0xff0000],
  ["Brown", 0xc08000], ["Blue", 0x0000f0], ["Gold", 0xe4c35d], ["Dark Brown", 0xa52a2a], ["Pale Violet", 0xd5b0d4],
  ["Pale Yellow", 0xfcf294], ["Pale Pink", 0xf0d0c0], ["Peach", 0xffc000], ["Beige", 0xc9a480], ["Wine Red", 0x9b3d4b],
  ["Pale Sky", 0xa0b8cc], ["Yellow Green", 0x7fc21c], ["Silver Gray", 0xb9b9b9], ["Gray", 0xa0a0a0], ["Pale Aqua", 0x98d6bd],
  ["Baby Blue", 0xb8f0f0], ["Powder Blue", 0x368ba0], ["Bright Blue", 0x4f83ab], ["Slate Blue", 0x386a91], ["Navy Blue", 0x00206b],
];

function lab(rgb) {
  const l = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const [R, G, B] = rgb.map(l);
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047), y = f(R * 0.2126 + G * 0.7152 + B * 0.0722), z = f((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
const rgbOf = (n) => [(n >> 16) & 255, (n >> 8) & 255, n & 255];
// The PEC "Applique ..." entries (62-64) are machine prompts, not threads:
// a color matched to one shows up as "APPLIQUE MATERIAL" on Brother screens.
export function nearestThread(rgb, chart) {
  const a = lab(rgb);
  let best = 0, bd = Infinity;
  chart.forEach(([name, c], i) => { if (name.startsWith("Applique")) return; const b = lab(rgbOf(c)); const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); if (d < bd) { bd = d; best = i; } });
  return { index: best + 1, name: chart[best][0], rgb: rgbOf(chart[best][1]) };
}

// PES/PEC thread assignment: the distinct threads (first use first), and a
// PEC chart number per thread that no other thread shares, so a repeated
// thread keeps its number (one needle on a Brother multi-needle) and two
// different threads never look alike to a reader that goes by the number.
export function pesThreads(colors) {
  const key = (c) => c.hex.toLowerCase();
  const threads = [], threadOf = [], at = new Map();
  for (const c of colors) {
    if (!at.has(key(c))) { at.set(key(c), threads.length); threads.push(c); }
    threadOf.push(at.get(key(c)));
  }
  const used = new Set(), pecOf = threads.map((t) => {
    const a = lab(t.rgb);
    let best = -1, bd = Infinity;
    PEC_THREADS.forEach(([name, c], i) => { if (name.startsWith("Applique") || used.has(i + 1)) return; const b = lab(rgbOf(c)); const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); if (d < bd) { bd = d; best = i + 1; } });
    if (best < 0) return nearestThread(t.rgb, PEC_THREADS).index; // more than 61 threads
    used.add(best); return best;
  });
  return { threads, threadOf, pec: threadOf.map((t) => pecOf[t]), pecOf };
}

class Bytes {
  constructor() { this.a = []; }
  u8(...v) { for (const b of v) this.a.push(b & 255); return this; }
  i8(v) { return this.u8(v < 0 ? v + 256 : v); }
  u16le(v) { return this.u8(v, v >> 8); }
  u16be(v) { return this.u8(v >> 8, v); }
  u24le(v) { return this.u8(v, v >> 8, v >> 16); }
  i32le(v) { return this.u8(v, v >> 8, v >> 16, v >> 24); }
  str(s) { for (const ch of s) this.a.push(ch.charCodeAt(0) & 255); return this; }
  pad(n, b = 0) { for (let i = 0; i < n; i++) this.a.push(b); return this; }
  get length() { return this.a.length; }
  set(pos, ...v) { v.forEach((b, i) => { this.a[pos + i] = b & 255; }); }
  out() { return Uint8Array.from(this.a); }
}

// Absolute positions in 0.1 mm units, y flipped when the format is y-up.
// Yields { cmd, dx, dy, color } with moves split to at most `max` per axis.
function* steps(design, { yUp, max }) {
  let x = 0, y = 0;
  for (const [cmd, mx, my, ci] of design.ops) {
    if (cmd === CMD.TRIM || cmd === CMD.COLOR || cmd === CMD.END) { yield { cmd, dx: 0, dy: 0, color: ci }; continue; }
    const tx = Math.round(mx * 10), ty = Math.round((yUp ? -my : my) * 10);
    let dx = tx - x, dy = ty - y;
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / max));
    let px = 0, py = 0;
    for (let i = 1; i <= n; i++) {
      const sx = Math.round((dx * i) / n), sy = Math.round((dy * i) / n);
      yield { cmd, dx: sx - px, dy: sy - py, color: ci };
      px = sx; py = sy;
    }
    x = tx; y = ty;
  }
}

// Trim as N jumps that end where they started: +2, -4, +4, ..., back to 0
// (0.2 mm wiggles; no zero-length jumps, which some controllers skip).
// N is a whole number >= 1; anything else would leave the needle offset.
function trimJumps(n) {
  n = Number.isFinite(n) ? Math.max(1, Math.round(n)) : 3;
  if (n === 1) return [[0, 0]];
  const out = [];
  let p = 0;
  for (let i = 0; i < n; i++) { const q = i === n - 1 ? 0 : i % 2 ? -2 : 2; out.push([q - p, q - p]); p = q; }
  return out;
}

// Extents of what the file actually encodes (0.1 mm, the format's own y
// direction): every needle position, jumps included, and the start point,
// so they are never negative and are 0 for an empty design. `end` is where
// the needle finishes.
function extents(design, yUp) {
  let minX = 0, maxX = 0, minY = 0, maxY = 0, x = 0, y = 0;
  for (const [cmd, mx, my] of design.ops) {
    if (cmd !== CMD.STITCH && cmd !== CMD.JUMP) continue;
    x = Math.round(mx * 10); y = Math.round((yUp ? -my : my) * 10);
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return { minX, maxX, minY, maxY, end: [x, y] };
}

// ---------- DST ----------
function dstRecord(dx, dy, flags) {
  let b0 = 0, b1 = 0, b2 = 0x03 | flags;
  const enc = (v, bits) => {
    // bits: [+81,-81,+27,-27,+9,-9,+3,-3,+1,-1] positions as [byte, mask]
    for (const [w, pi, ni] of [[81, 0, 1], [27, 2, 3], [9, 4, 5], [3, 6, 7], [1, 8, 9]]) {
      if (v > w / 2) { v -= w; set(bits[pi]); } else if (v < -w / 2) { v += w; set(bits[ni]); }
    }
  };
  const set = ([byte, mask]) => { if (byte === 0) b0 |= mask; else if (byte === 1) b1 |= mask; else b2 |= mask; };
  // Balanced ternary, largest weight first.
  enc(dx, [[2, 0x04], [2, 0x08], [1, 0x04], [1, 0x08], [0, 0x04], [0, 0x08], [1, 0x01], [1, 0x02], [0, 0x01], [0, 0x02]]);
  enc(dy, [[2, 0x20], [2, 0x10], [1, 0x20], [1, 0x10], [0, 0x20], [0, 0x10], [1, 0x80], [1, 0x40], [0, 0x80], [0, 0x40]]);
  return [b0, b1, b2];
}

export function writeDST(design, { label = "DESIGN", trimJumps: tj = 3 } = {}) {
  const body = new Bytes();
  let records = 0, colorChanges = 0;
  for (const s of steps(design, { yUp: true, max: 121 })) {
    if (s.cmd === CMD.STITCH) { body.u8(...dstRecord(s.dx, s.dy, 0)); records++; }
    else if (s.cmd === CMD.JUMP) { body.u8(...dstRecord(s.dx, s.dy, 0x80)); records++; }
    else if (s.cmd === CMD.TRIM) { for (const [dx, dy] of trimJumps(tj)) { body.u8(...dstRecord(dx, dy, 0x80)); records++; } }
    else if (s.cmd === CMD.COLOR) { body.u8(0, 0, 0xc3); records++; colorChanges++; }
  }
  body.u8(0, 0, 0xf3); records++;
  const e = extents(design, true);
  const name = label.replace(/[^\x20-\x7e]/g, "").slice(0, 16).padEnd(16, " ");
  const n = (v, w) => String(v).padStart(w);
  const signed = (v) => (v < 0 ? "-" : "+") + n(Math.abs(v), 5);
  // Same header layout Embrilliance writes. AX/AY: where the needle ends,
  // relative to the start.
  const head = `LA:${name}\rST:${n(records, 7)}\rCO:${n(colorChanges, 3)}\r` +
    `+X:${n(e.maxX, 5)}\r-X:${n(-e.minX, 5)}\r+Y:${n(e.maxY, 5)}\r-Y:${n(-e.minY, 5)}\r` +
    `AX:${signed(e.end[0])}\rAY:${signed(e.end[1])}\rMX:+    0\rMY:+    0\rPD:******\r\x1a`;
  const out = new Bytes().str(head);
  out.pad(512 - out.length, 0x20);
  return Uint8Array.from([...out.out(), ...body.out()]);
}

// ---------- EXP ----------
export function writeEXP(design, { trimJumps: tj = 3 } = {}) {
  const b = new Bytes();
  for (const s of steps(design, { yUp: true, max: 127 })) {
    if (s.cmd === CMD.STITCH) b.i8(s.dx).i8(s.dy);
    else if (s.cmd === CMD.JUMP) b.u8(0x80, 0x04).i8(s.dx).i8(s.dy);
    else if (s.cmd === CMD.TRIM) for (const [dx, dy] of trimJumps(tj)) b.u8(0x80, 0x04).i8(dx).i8(dy);
    else if (s.cmd === CMD.COLOR) b.u8(0x80, 0x01, 0x00, 0x00);
  }
  return b.out();
}

// ---------- JEF ----------
export function writeJEF(design, { date = new Date() } = {}) {
  const body = new Bytes();
  let points = 0;
  for (const s of steps(design, { yUp: true, max: 127 })) {
    if (s.cmd === CMD.STITCH) { body.i8(s.dx).i8(s.dy); points++; }
    else if (s.cmd === CMD.JUMP) { body.u8(0x80, 0x02).i8(s.dx).i8(s.dy); points += 2; }
    else if (s.cmd === CMD.TRIM) { body.u8(0x80, 0x02, 0x00, 0x00); points += 2; }
    else if (s.cmd === CMD.COLOR) { body.u8(0x80, 0x01, 0x00, 0x00); points += 2; }
  }
  body.u8(0x80, 0x10); points++;
  const colors = design.colors.map((c) => nearestThread(c.rgb, JEF_THREADS).index);
  const e = extents(design, true);
  const halfW = Math.max(e.maxX, -e.minX), halfH = Math.max(e.maxY, -e.minY);
  const hoops = [[1100, 1100, 0], [500, 500, 1], [1400, 2000, 2], [1260, 1100, 3], [2000, 2000, 4]];
  const fit = hoops.filter(([w, h]) => halfW * 2 <= w && halfH * 2 <= h).sort((a, b) => a[0] * a[1] - b[0] * b[1])[0];
  const pad2 = (n) => String(n).padStart(2, "0");
  const ds = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  const h = new Bytes();
  h.i32le(0x74 + colors.length * 8).i32le(0x14).str(ds).u8(0, 0).i32le(colors.length).i32le(points).i32le(fit ? fit[2] : 2);
  h.i32le(-e.minX).i32le(e.maxY).i32le(e.maxX).i32le(-e.minY); // left, top, right, bottom
  // Distances to the edges of hoop codes 0..3 (110x110, 50x50, 140x200, 126x110).
  for (const [w, hh] of [[1100, 1100], [500, 500], [1400, 2000], [1260, 1100]]) {
    if (halfW * 2 <= w && halfH * 2 <= hh) { const x = w / 2 - halfW, y = hh / 2 - halfH; h.i32le(x).i32le(y).i32le(x).i32le(y); }
    else h.i32le(-1).i32le(-1).i32le(-1).i32le(-1);
  }
  for (const c of colors) h.i32le(c);
  for (let i = 0; i < colors.length; i++) h.i32le(0x0d);
  return Uint8Array.from([...h.out(), ...body.out()]);
}

// ---------- PES / PEC ----------
function pecThumb(design, ci) {
  // 48x38 one-bit image, rows of 6 bytes, least significant bit = leftmost.
  const W = 48, H = 38, bits = new Uint8Array(6 * H);
  const set = (x, y) => { if (x >= 0 && y >= 0 && x < W && y < H) bits[y * 6 + (x >> 3)] |= 1 << (x & 7); };
  // Frame inset one row from the top and bottom, as Brother's own icons:
  // the stitch data ends with 0xFF and readers look for FF 00, so the first
  // thumbnail byte must be 0 or they read the picture as stitches.
  for (let x = 1; x < W - 1; x++) { set(x, 1); set(x, H - 2); }
  for (let y = 1; y < H - 1; y++) { set(0, y); set(W - 1, y); }
  const b = design.bounds, sw = Math.max(1, b.maxX - b.minX), sh = Math.max(1, b.maxY - b.minY);
  const k = Math.min((W - 6) / sw, (H - 6) / sh);
  const ox = (W - sw * k) / 2, oy = (H - sh * k) / 2;
  let prev = null;
  for (const [cmd, x, y, c] of design.ops) {
    if (cmd !== CMD.STITCH) { if (cmd !== CMD.TRIM) prev = cmd === CMD.JUMP ? [x, y] : prev; continue; }
    if (prev && (ci === undefined || c === ci)) {
      const n = Math.max(1, Math.ceil(Math.hypot(x - prev[0], y - prev[1]) * k));
      for (let i = 0; i <= n; i++) set(Math.round(ox + (prev[0] + ((x - prev[0]) * i) / n - b.minX) * k), Math.round(oy + (prev[1] + ((y - prev[1]) * i) / n - b.minY) * k));
    }
    prev = [x, y];
  }
  return bits;
}

export function writePEC(design, { label = "DESIGN" } = {}) {
  const colors = pesThreads(design.colors).pec;
  // One byte holds colors - 1 and 0xFF means "no colors": 255 stops at most.
  if (colors.length > 255) throw new RangeError(`PES/PEC holds at most 255 color stops (this design has ${colors.length})`);
  const b = new Bytes();
  // Brother machines show 8 characters (PE-Design, pyembroidery and
  // libembroidery all write at most 8, space padded to 16).
  b.str("LA:").str(label.replace(/[^\x20-\x7e]/g, "").slice(0, 8).padEnd(16, " ")).str("\r");
  b.pad(12, 0x20).u8(0xff, 0x00).u8(6, 38).pad(12, 0x20);
  b.u8(Math.max(0, colors.length - 1));
  for (const c of colors) b.u8(c);
  b.pad(463 - colors.length, 0x20);
  // Stitch block.
  const blockStart = b.length;
  b.u8(0, 0).u24le(0).u8(0x31, 0xff, 0xf0);
  const e = extents(design, false);
  b.u16le(e.maxX - e.minX).u16le(e.maxY - e.minY).u16le(0x1e0).u16le(0x1b0);
  b.u16be(0x9000 | (-e.minX & 0xfff)).u16be(0x9000 | (-e.minY & 0xfff));
  let toggle = 2, trimNext = false;
  const long = (v, flag) => { const n = (v & 0x0fff) | 0x8000 | (flag << 8); b.u16be(n); };
  for (const s of steps(design, { yUp: false, max: 2047 })) {
    // A trim rides on the jump that follows it; with no jump next (a color
    // change, the end) it is written on its own, so it still cuts first.
    if (trimNext && s.cmd !== CMD.JUMP && s.cmd !== CMD.TRIM) { long(0, 0x20); long(0, 0x20); trimNext = false; }
    if (s.cmd === CMD.STITCH) {
      if (s.dx >= -64 && s.dx <= 63 && s.dy >= -64 && s.dy <= 63) b.u8(s.dx & 0x7f, s.dy & 0x7f);
      else { long(s.dx, 0); long(s.dy, 0); }
    } else if (s.cmd === CMD.JUMP) {
      const f = trimNext ? 0x20 : 0x10; long(s.dx, f); long(s.dy, f); trimNext = false;
    } else if (s.cmd === CMD.TRIM) trimNext = true;
    else if (s.cmd === CMD.COLOR) { b.u8(0xfe, 0xb0, toggle); toggle = toggle === 2 ? 1 : 2; }
  }
  b.u8(0xff);
  const thumbOffset = b.length - blockStart;
  b.set(blockStart + 2, thumbOffset & 255, (thumbOffset >> 8) & 255, (thumbOffset >> 16) & 255);
  for (const x of pecThumb(design)) b.u8(x);
  for (let i = 0; i < colors.length; i++) for (const x of pecThumb(design, i)) b.u8(x);
  return b.out();
}

// PES version 7: real thread colors (exact RGB; Embrilliance: "use version
// 5 and later for real threads"; version 1 only holds Brother chart
// numbers, so colors snap to the nearest Brother thread). Then the design
// as PES blocks for PC software and the PEC section machines sew from.
export function writePES(design, opts = {}) {
  const b = new Bytes();
  const str8 = (s) => { s = String(s ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 255); b.u8(s.length).str(s); };
  const str16 = (s) => b.u16le(s.length).str(s);
  const dv = new DataView(new ArrayBuffer(4));
  const f32 = (v) => { dv.setFloat32(0, v, true); b.u8(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)); };
  const colors = design.colors;
  if (colors.length > 255) throw new RangeError(`PES/PEC holds at most 255 color stops (this design has ${colors.length})`);
  const pt = pesThreads(colors);
  // Laid out as a professional PES v7 that Embrilliance reads correctly:
  // one thread-table entry per color stop (repeats listed again), blocks
  // naming their stop, the same PEC number for the same thread and
  // different numbers for different threads, no trailing addendum.
  b.str("#PES0070");
  const pecAt = b.length;
  b.i32le(0);
  // Header: name, page and grid settings, then the thread table.
  b.u16le(1).str("10");
  str8(String(opts.label ?? "DESIGN").slice(0, 32)); str8(""); str8(""); str8(""); str8("");
  for (const v of [0, 0, 100, 100, 0, 200, 200, 100, 100, 100, 7, 19, 1, 1, 0, 100, 1, 0]) b.u16le(v);
  b.u8(0);
  for (const v of [1, 0, 0, 1, 0, 0]) f32(v);
  b.u16le(0).u16le(0).u16le(0);
  // One entry per color stop, exact RGB.
  b.u16le(colors.length);
  colors.forEach((c, i) => {
    const t = pt.threadOf[i];
    str8(String(t + 1));
    b.u8(c.rgb[0], c.rgb[1], c.rgb[2], 0).i32le(1);
    str8(`${c.hex.toUpperCase()} ~${PEC_THREADS[pt.pecOf[t] - 1][0]}`); str8("Threadmark"); str8("");
  });
  // Blocks (0.1 mm, y down): stitch runs, and jumps as [from, to].
  const blocks = [];
  let x = 0, y = 0, cur = null;
  for (const [cmd, mx, my, stop] of design.ops) {
    if (cmd === CMD.COLOR || cmd === CMD.TRIM || cmd === CMD.END) { if (cmd !== CMD.TRIM || (cur && cur.flag === 0)) cur = null; continue; }
    const ci = Math.max(0, Math.min(colors.length - 1, stop ?? 0)); // blocks name their stop
    const nx = Math.round(mx * 10), ny = Math.round(my * 10);
    if (cmd === CMD.STITCH) {
      if (!cur || cur.flag !== 0 || cur.color !== ci) { cur = { flag: 0, color: ci, pts: [] }; blocks.push(cur); }
      cur.pts.push([nx, ny]);
    } else if (cmd === CMD.JUMP) {
      if (!cur || cur.flag !== 1 || cur.color !== ci) { cur = { flag: 1, color: ci, pts: [[x, y], [nx, ny]] }; blocks.push(cur); }
      else cur.pts[1] = [nx, ny];
    }
    x = nx; y = ny;
  }
  const e = extents(design, false), W = e.maxX - e.minX, H = e.maxY - e.minY;
  b.u16le(blocks.length ? 1 : 0); // distinct block objects
  if (blocks.length) {
    b.u16le(0xffff).u16le(0);
    str16("CEmbOne");
    b.pad(16, 0);
    for (const v of [1, 0, 0, 1, 350 + 650 - W / 2, 100 + H + 900 - H / 2]) f32(v);
    b.u16le(1).u16le(0).u16le(0).u16le(W).u16le(H).pad(8, 0);
    b.u16le(blocks.length);
    b.u16le(0xffff).u16le(0);
    str16("CSewSeg");
    const log = [];
    let prev = -1;
    blocks.forEach((k, i) => {
      if (i) b.u16le(0x8003);
      if (k.color !== prev) { log.push([i, k.color]); prev = k.color; }
      b.u16le(k.flag).u16le(k.color).u16le(k.pts.length);
      for (const [px, py] of k.pts) b.u16le(px - e.minX).u16le(py - e.maxY);
    });
    b.u16le(log.length);
    for (const [i, c] of log) b.u16le(i).u16le(c);
    b.u16le(0).u16le(0);
    b.i32le(0).i32le(0);
    for (let i = 0; i < log.length; i++) b.i32le(i).i32le(0);
  } else b.u16le(0).u16le(0);
  const at = b.length;
  b.set(pecAt, at, at >> 8, at >> 16, at >> 24);
  for (const v of writePEC(design, opts)) b.u8(v);
  return b.out();
}

// ---------- ZIP (store) ----------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

export function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  const enc = new TextEncoder();
  for (const { name, data } of files) {
    const nm = enc.encode(name), crc = crc32(data);
    const local = new Bytes().i32le(0x04034b50).u16le(20).u16le(0x0800).u16le(0).u16le(0).u16le(0x21).i32le(crc).i32le(data.length).i32le(data.length).u16le(nm.length).u16le(0);
    parts.push(local.out(), nm, data);
    central.push(new Bytes().i32le(0x02014b50).u16le(20).u16le(20).u16le(0x0800).u16le(0).u16le(0).u16le(0x21).i32le(crc).i32le(data.length).i32le(data.length).u16le(nm.length).u16le(0).u16le(0).u16le(0).u16le(0).i32le(0).i32le(offset).out(), nm);
    offset += 30 + nm.length + data.length;
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const end = new Bytes().i32le(0x06054b50).u16le(0).u16le(0).u16le(files.length).u16le(files.length).i32le(cdSize).i32le(offset).u16le(0).out();
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
  let p = 0;
  for (const part of all) { out.set(part, p); p += part.length; }
  return out;
}

// Thread list for the operator, in sewing order.
export function colorSheet(design, name, material) {
  const lines = [`${name}`, `Size: ${design.widthMM} x ${design.heightMM} mm`, `Stitches: ${design.stats.stitches}   Colors: ${design.colors.length}   Trims: ${design.stats.trims}`, `Estimated sewing time: ${Math.round(design.stats.minutes)} min`, "", "Sewing order:"];
  design.colors.forEach((c, i) => {
    const b = nearestThread(c.rgb, PEC_THREADS), j = nearestThread(c.rgb, JEF_THREADS);
    lines.push(`${i + 1}. ${c.hex.toUpperCase()}  ${c.stitches} stitches  ~${(c.threadMM / 1000).toFixed(1)} m  (Brother: ${b.name}; Janome: ${j.name})`);
  });
  // Needle assignment (multi-needle machines): one needle per thread, in
  // the order the threads first appear.
  const needleOf = new Map();
  design.colors.forEach((c) => { const k = c.thread ?? c.hex; if (!needleOf.has(k)) needleOf.set(k, { n: needleOf.size + 1, c }); });
  lines.push("", `Needles (${needleOf.size} threads):`);
  for (const { n, c } of needleOf.values()) lines.push(`Needle ${n}: ${c.hex.toUpperCase()} (Brother: ${nearestThread(c.rgb, PEC_THREADS).name})${c.kind && c.kind !== "design" ? ` - ${c.kind}` : ""}`);
  lines.push("", "Before you sew:");
  if (material) lines.push(`- ${material.label}: ${material.tip}`);
  lines.push(
    "- Sew a test on a scrap of the same fabric and stabilizer first.",
    "- Hoop drum-tight (or float on hooped stabilizer); start from the design center.",
    "- Use the smallest sharp needle for the thread (75/11 for 40 wt).",
    "If something goes wrong:",
    "- Thread loops on the back: the TOP thread has no tension or missed the take-up lever.",
    "- Bobbin thread showing on top: bobbin tension too loose or bobbin not in its tension spring.",
    "- Gaps between colors: hoop tighter, more stabilizer, or a firmer material setting.",
    "- Machine-gun sound: the hoop is bouncing; check how it is mounted and use a sharp needle.",
  );
  return new TextEncoder().encode(lines.join("\r\n") + "\r\n");
}

// Applique cut file: each piece's placement outline as an SVG path in
// millimeters (1:1), for ScanNCut, Cricut or Silhouette.
export function writeCutSVG(design) {
  const parts = design.applique ?? [];
  if (!parts.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of parts) for (const [x, y] of p.path) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const pad = 2, W = x1 - x0 + 2 * pad, H = y1 - y0 + 2 * pad;
  const paths = parts.map((p) => `<path d="M${p.path.map(([x, y]) => `${(x - x0 + pad).toFixed(2)} ${(y - y0 + pad).toFixed(2)}`).join(" L")} Z" fill="none" stroke="${p.hex}" stroke-width="0.3"/>`).join("\n");
  return new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="${W.toFixed(2)}mm" height="${H.toFixed(2)}mm" viewBox="0 0 ${W.toFixed(2)} ${H.toFixed(2)}">\n${paths}\n</svg>\n`);
}

// ---------- SVG for digitizing software (StitchArtist and others) ----------
// The design's shapes as clean vector outlines, in sewing order and grouped
// by thread stop, with stitch notes on each shape. Lower shapes already run
// about a millimeter under the shapes on top, so nothing gaps or piles up,
// and the outlines are smooth curves with few nodes: import, set the stitch
// type and angle shown, and sew.
export function writeVectorSVG(design, { name = "design" } = {}) {
  const V = design.vectors ?? [];
  if (!V.length) return null;
  const b = design.bounds, pad = 3;
  const x0 = b.minX - pad, y0 = b.minY - pad, W = b.maxX - b.minX + 2 * pad, H = b.maxY - b.minY + 2 * pad;
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const what = (v) => v.type === "fill" ? `Fill${v.angle != null ? ` at ${v.angle} degrees` : ""}${v.style && v.style !== "tatami" ? ` (${v.style} rows)` : ""}` : v.type === "satin" ? `Satin, about ${v.widthMM} mm wide` : v.type === "applique" ? "Applique" : "Run (line art)";
  const groups = [];
  let cur = null;
  V.forEach((v, i) => {
    const hex = design.colors[v.stop]?.hex ?? v.hex;
    if (!cur || cur.stop !== v.stop) { cur = { stop: v.stop, hex, items: [] }; groups.push(cur); }
    cur.items.push({ ...v, hex, n: i + 1 });
  });
  const body = groups.map((g) => {
    const c = design.colors[g.stop] ?? {};
    const label = `Stop ${g.stop + 1} - ${g.hex.toUpperCase()}${c.kind && c.kind !== "design" ? ` (${c.kind})` : ""}`;
    const items = g.items.map((v) => `    <path id="s${String(v.n).padStart(3, "0")}-${v.type}" d="${v.path}" fill="${v.hex}" fill-rule="evenodd" stroke="none"><title>${esc(`${v.n}. ${what(v)}`)}</title></path>`).join("\n");
    return `  <g id="stop-${String(g.stop + 1).padStart(2, "0")}" fill="${g.hex}">\n    <title>${esc(label)}</title>\n${items}\n  </g>`;
  }).join("\n");
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${esc(name)}: vector outlines from Threadmark, in sewing order, one group per thread stop.
     Shapes are flattened with about 1 mm of underlap under the shapes on top (no gaps, no stacking).
     In StitchArtist (Level 2+): Vector import, keep the object order, then set each object's stitch
     type from its title (fill angle in degrees, counterclockwise from horizontal; satin width). -->
<svg xmlns="http://www.w3.org/2000/svg" width="${W.toFixed(2)}mm" height="${H.toFixed(2)}mm" viewBox="${x0.toFixed(2)} ${y0.toFixed(2)} ${W.toFixed(2)} ${H.toFixed(2)}">
  <title>${esc(name)}</title>
${body}
</svg>
`;
  return new TextEncoder().encode(svg);
}
