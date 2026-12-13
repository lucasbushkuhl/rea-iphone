// Threadmark machine formats, audited with decoders written from the format
// descriptions (Tajima DST, Brother PES v6 + PEC, Janome JEF, Melco EXP),
// independent of stitch/formats.js. Every design is decoded back to needle
// positions and compared with the design's own coordinates, and every header
// field is checked against what the decoded stitches say.
import { test } from "node:test";
import assert from "node:assert/strict";
import { finish, digitize, CMD } from "../stitch/engine.js";
import { writeDST, writePES, writeJEF, writeEXP, nearestThread, pesThreads, PEC_THREADS, JEF_THREADS } from "../stitch/formats.js";

const latin1 = (u8) => Buffer.from(u8).toString("latin1");
const i32 = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);
const s8 = (v) => (v & 0x80 ? v - 256 : v);

// ---------- what a file should contain ----------
// Tokens: needle positions in 0.1 mm (file y direction), with consecutive
// jumps merged into one move (formats split long jumps; DST/EXP write trims
// as jumps). A trim is a jump token flagged `trim`.
function expectTokens(d, yUp) {
  const out = [];
  let x = 0, y = 0;
  const jump = (trim) => {
    const last = out.at(-1);
    if (last?.t === "jump") { last.x = x; last.y = y; last.trim ||= trim; } else out.push({ t: "jump", x, y, trim });
  };
  for (const [cmd, mx, my] of d.ops) {
    if (cmd === CMD.STITCH || cmd === CMD.JUMP) { x = Math.round(mx * 10) + 0; y = Math.round((yUp ? -my : my) * 10) + 0; } // + 0: no -0
    if (cmd === CMD.STITCH) out.push({ t: "stitch", x, y });
    else if (cmd === CMD.JUMP) jump(false);
    else if (cmd === CMD.TRIM) jump(true);
    else if (cmd === CMD.COLOR) out.push({ t: "color" });
  }
  return { tokens: out, end: [x, y] };
}
// Extents of the needle path, start point included.
function pathExtents(tokens) {
  let minX = 0, maxX = 0, minY = 0, maxY = 0;
  for (const k of tokens) if (k.t !== "color") { minX = Math.min(minX, k.x); maxX = Math.max(maxX, k.x); minY = Math.min(minY, k.y); maxY = Math.max(maxY, k.y); }
  return { minX, maxX, minY, maxY };
}
// Decoders push raw records through this to build comparable tokens.
function tokenizer() {
  const out = [];
  let x = 0, y = 0;
  return {
    out,
    get pos() { return [x, y]; },
    stitch(dx, dy) { x += dx; y += dy; out.push({ t: "stitch", x, y }); },
    jump(dx, dy, trim = false) {
      x += dx; y += dy;
      const last = out.at(-1);
      if (last?.t === "jump") { last.x = x; last.y = y; last.trim ||= trim; last.records++; last.min = Math.min(last.min, x, y); last.max = Math.max(last.max, x, y); }
      else out.push({ t: "jump", x, y, trim, records: 1, min: Math.min(x, y), max: Math.max(x, y) });
    },
    color() { out.push({ t: "color" }); },
  };
}
const strip = (tokens) => tokens.map((k) => (k.t === "color" ? "C" : `${k.t[0]}${k.x},${k.y}`));

// ---------- DST ----------
// Ternary weights per bit: [byte, bit, dx, dy].
const DST_BITS = [
  [0, 0, 1, 0], [0, 1, -1, 0], [0, 2, 9, 0], [0, 3, -9, 0], [0, 4, 0, -9], [0, 5, 0, 9], [0, 6, 0, -1], [0, 7, 0, 1],
  [1, 0, 3, 0], [1, 1, -3, 0], [1, 2, 27, 0], [1, 3, -27, 0], [1, 4, 0, -27], [1, 5, 0, 27], [1, 6, 0, -3], [1, 7, 0, 3],
  [2, 2, 81, 0], [2, 3, -81, 0], [2, 4, 0, -81], [2, 5, 0, 81],
];
function dstDelta(r) {
  let dx = 0, dy = 0;
  for (const [byte, bit, wx, wy] of DST_BITS) if (r[byte] & (1 << bit)) { dx += wx; dy += wy; }
  // A well-formed record never sets both +w and -w of one weight.
  for (let k = 0; k < DST_BITS.length; k += 2) assert.ok(!((r[DST_BITS[k][0]] >> DST_BITS[k][1]) & 1 && (r[DST_BITS[k + 1][0]] >> DST_BITS[k + 1][1]) & 1), "both signs of one weight");
  return [dx, dy];
}
function decodeDST(buf) {
  assert.ok(buf.length >= 515 && (buf.length - 512) % 3 === 0, "512-byte header + 3-byte records");
  const text = latin1(buf.subarray(0, 512));
  const eof = text.indexOf("\x1a");
  assert.ok(eof > 0, "header ends with 0x1A");
  assert.match(text.slice(eof + 1), /^ *$/, "header padded with spaces to 512");
  // Fixed-width fields, in Tajima order.
  const m = text.slice(0, eof).match(/^LA:(.{16})\rST:([ \d]{7})\rCO:([ \d]{3})\r\+X:([ \d]{5})\r-X:([ \d]{5})\r\+Y:([ \d]{5})\r-Y:([ \d]{5})\rAX:([+-][ \d]{5})\rAY:([+-][ \d]{5})\rMX:\+ {4}0\rMY:\+ {4}0\rPD:\*{6}\r$/s);
  assert.ok(m, `header layout: ${JSON.stringify(text.slice(0, eof))}`);
  const num = (s) => Number(s.replace(/ /g, ""));
  const header = { LA: m[1], ST: num(m[2]), CO: num(m[3]), px: num(m[4]), nx: num(m[5]), py: num(m[6]), ny: num(m[7]), AX: num(m[8]), AY: num(m[9]) };
  const t = tokenizer();
  let records = 0, colors = 0, ended = false;
  for (let i = 512; i < buf.length; i += 3) {
    assert.ok(!ended, "nothing after the END record");
    const r = buf.subarray(i, i + 3);
    records++;
    assert.equal(r[2] & 0x03, 0x03, "byte 3 bits 0 and 1 always set");
    if (r[2] === 0xf3) { assert.deepEqual([r[0], r[1]], [0, 0]); ended = true; continue; }
    if ((r[2] & 0xc0) === 0xc0) { assert.deepEqual([...r], [0, 0, 0xc3], "color change record"); colors++; t.color(); continue; }
    assert.equal(r[2] & 0x40, 0, "no sequin records");
    const [dx, dy] = dstDelta(r);
    if (r[2] & 0x80) t.jump(dx, dy); else t.stitch(dx, dy);
  }
  assert.ok(ended, "ends with an END record");
  return { header, tokens: t.out, records, colors, end: t.pos };
}

// ---------- PES / PEC ----------
function decodePES(buf, { colorsExpected } = {}) {
  assert.equal(latin1(buf.subarray(0, 8)), "#PES0070", "v7: real thread colors");
  const pec = i32(buf, 8);
  assert.ok(pec > 12 && pec < buf.length, "PEC offset inside the file");
  const P = buf.subarray(pec);
  assert.equal(latin1(P.subarray(0, 3)), "LA:");
  const label = latin1(P.subarray(3, 19));
  assert.equal(P[19], 0x0d);
  assert.deepEqual([...P.subarray(20, 32)], new Array(12).fill(0x20));
  assert.deepEqual([P[32], P[33], P[34], P[35]], [0xff, 0x00, 6, 38], "FF 00, thumbnail 6 bytes x 38 rows");
  assert.deepEqual([...P.subarray(36, 48)], new Array(12).fill(0x20));
  assert.notEqual(P[48], 0xff, "0xFF would mean no colors");
  const nColors = P[48] + 1;
  const palette = [...P.subarray(49, 49 + nColors)];
  for (const c of palette) assert.ok(c >= 1 && c <= 64, `palette index ${c}`);
  assert.ok(P.subarray(49 + nColors, 512).every((b) => b === 0x20), "palette padded with spaces to 512");
  if (colorsExpected !== undefined) assert.equal(nColors, colorsExpected);
  const B = P.subarray(512);
  assert.deepEqual([B[0], B[1]], [0, 0]);
  const blockLen = B[2] | (B[3] << 8) | (B[4] << 16);
  assert.deepEqual([B[5], B[6], B[7]], [0x31, 0xff, 0xf0]);
  const u16 = (o) => B[o] | (B[o + 1] << 8);
  const width = u16(8), height = u16(10);
  assert.deepEqual([u16(12), u16(14)], [0x1e0, 0x1b0]);
  const be = (o) => (B[o] << 8) | B[o + 1];
  assert.equal(be(16) & 0xf000, 0x9000); assert.equal(be(18) & 0xf000, 0x9000);
  const startX = be(16) & 0xfff, startY = be(18) & 0xfff;
  const t = tokenizer();
  let i = 20, toggle = 2, forms = [];
  const val = () => {
    const b = B[i];
    if (b & 0x80) { const v = ((b & 0x0f) << 8) | B[i + 1]; i += 2; return { v: v & 0x800 ? v - 0x1000 : v, flags: b & 0x70, long: true }; }
    i += 1; return { v: b & 0x40 ? b - 0x80 : b, flags: 0, long: false };
  };
  for (;;) {
    assert.ok(i < B.length, "stitch block ends with 0xFF");
    if (B[i] === 0xff) { assert.equal(B[i + 1], 0x00, "end of stitches reads as FF 00 (pyembroidery, Embrilliance)"); i++; break; }
    if (B[i] === 0xfe) {
      assert.equal(B[i + 1], 0xb0); assert.equal(B[i + 2], toggle, "color change byte alternates 2, 1, 2, ...");
      toggle = 3 - toggle; i += 3; t.color(); continue;
    }
    const a = val(), b = val();
    assert.equal(a.flags, b.flags, "both axes carry the same flags");
    assert.equal(a.flags & ~0x30, 0, "only jump (0x10) and trim (0x20) flags");
    if (a.flags) { assert.ok(a.long && b.long); t.jump(a.v, b.v, !!(a.flags & 0x20)); }
    else { t.stitch(a.v, b.v); forms.push({ dx: a.v, dy: b.v, short: !a.long && !b.long }); }
  }
  assert.equal(i, blockLen, "block length field points just past the 0xFF");
  const thumbs = B.subarray(blockLen);
  assert.equal(thumbs.length, 228 * (nColors + 1), "one 48x38 thumbnail plus one per color, and nothing else (as professional v7 files)");
  return { label, palette, nColors, width, height, startX, startY, tokens: t.out, end: t.pos, forms, thumbs };
}

// ---------- JEF ----------
function decodeJEF(buf) {
  const off = i32(buf, 0), nColors = i32(buf, 24), points = i32(buf, 28);
  assert.equal(i32(buf, 4), 0x14, "flags");
  assert.match(latin1(buf.subarray(8, 22)), /^\d{14}$/, "date yyyymmddhhmmss");
  assert.deepEqual([buf[22], buf[23]], [0, 0]);
  assert.equal(off, 0x74 + 8 * nColors, "stitches start after the thread table");
  const hoop = i32(buf, 32);
  const ext = { left: i32(buf, 36), top: i32(buf, 40), right: i32(buf, 44), bottom: i32(buf, 48) };
  const edges = [0, 1, 2, 3].map((k) => [0, 1, 2, 3].map((j) => i32(buf, 52 + k * 16 + j * 4)));
  const threads = [0, 1].map((k) => Array.from({ length: nColors }, (_, j) => i32(buf, 0x74 + k * 4 * nColors + 4 * j)));
  assert.ok(threads[1].every((v) => v === 0x0d), "thread type 0x0D per color");
  const t = tokenizer();
  let i = off, ended = false;
  while (i < buf.length) {
    if (buf[i] === 0x80) {
      const c = buf[i + 1];
      if (c === 0x10) { ended = true; i += 2; break; }
      if (c === 0x01) { assert.deepEqual([buf[i + 2], buf[i + 3]], [0, 0]); t.color(); }
      else if (c === 0x02) { const dx = s8(buf[i + 2]), dy = s8(buf[i + 3]); t.jump(dx, dy, dx === 0 && dy === 0); }
      else assert.fail(`unknown JEF command 80 ${c.toString(16)}`);
      i += 4; continue;
    }
    const dx = s8(buf[i]), dy = s8(buf[i + 1]);
    assert.ok(dx > -128 && dy > -128);
    t.stitch(dx, dy); i += 2;
  }
  assert.ok(ended && i === buf.length, "ends with 80 10");
  assert.equal(points, (buf.length - off) / 2, "point count = 2-byte units of stitch data");
  return { nColors, hoop, ext, edges, threads: threads[0], tokens: t.out, end: t.pos, points };
}

// ---------- EXP ----------
function decodeEXP(buf) {
  assert.equal(buf.length % 2, 0);
  const t = tokenizer();
  for (let i = 0; i < buf.length;) {
    if (buf[i] === 0x80) {
      const c = buf[i + 1];
      if (c === 0x01) { assert.deepEqual([buf[i + 2], buf[i + 3]], [0, 0]); t.color(); }
      else if (c === 0x04) t.jump(s8(buf[i + 2]), s8(buf[i + 3]));
      else assert.fail(`unknown EXP command 80 ${c.toString(16)}`);
      i += 4; continue;
    }
    t.stitch(s8(buf[i]), s8(buf[i + 1])); i += 2;
  }
  return { tokens: t.out, end: t.pos };
}

// ---------- checks shared by every design ----------
function checkAll(d, { label = "AUDIT", trimJumps = 3 } = {}) {
  const up = expectTokens(d, true), down = expectTokens(d, false);
  const trims = d.ops.filter((o) => o[0] === CMD.TRIM).length;
  const colorChanges = d.ops.filter((o) => o[0] === CMD.COLOR).length;

  // DST
  const dst = decodeDST(writeDST(d, { label, trimJumps }));
  assert.deepEqual(strip(dst.tokens), strip(up.tokens), "DST needle path");
  assert.deepEqual(dst.end, up.end, "DST: no rounding drift");
  up.tokens.forEach((k, i) => { if (k.trim) assert.ok(dst.tokens[i].records >= Math.round(trimJumps), `DST trim ${i}: ${dst.tokens[i].records} jumps`); });
  const eu = pathExtents(up.tokens);
  assert.deepEqual([dst.header.px, dst.header.nx, dst.header.py, dst.header.ny], [eu.maxX, 0 - eu.minX, eu.maxY, 0 - eu.minY], "DST +X -X +Y -Y");
  assert.equal(dst.header.ST, dst.records, "ST = records");
  assert.equal(dst.header.CO, colorChanges);
  assert.equal(dst.colors, colorChanges);
  assert.deepEqual([dst.header.AX, dst.header.AY], dst.end, "AX/AY = end position");
  assert.equal(dst.header.LA, label.slice(0, 16).padEnd(16));

  // EXP
  const exp = decodeEXP(writeEXP(d, { trimJumps }));
  assert.deepEqual(strip(exp.tokens), strip(up.tokens), "EXP needle path");
  assert.deepEqual(exp.end, up.end);
  up.tokens.forEach((k, i) => { if (k.trim) assert.ok(exp.tokens[i].records >= Math.round(trimJumps), "EXP trim as jumps"); });

  // JEF
  const jef = decodeJEF(writeJEF(d, { date: new Date(2026, 10, 29, 12, 0, 0) }));
  assert.deepEqual(strip(jef.tokens), strip(up.tokens), "JEF needle path");
  assert.deepEqual(jef.end, up.end);
  up.tokens.forEach((k, i) => { if (k.trim) assert.ok(jef.tokens[i].trim, "JEF trim (80 02 00 00)"); });
  assert.equal(jef.nColors, d.colors.length);
  assert.deepEqual(jef.threads, d.colors.map((c) => nearestThread(c.rgb, JEF_THREADS).index));
  for (const v of jef.threads) assert.ok(v >= 1 && v <= JEF_THREADS.length);
  assert.deepEqual(jef.ext, { left: 0 - eu.minX, top: eu.maxY, right: eu.maxX, bottom: 0 - eu.minY }, "JEF extents");
  const halfW = Math.max(jef.ext.left, jef.ext.right), halfH = Math.max(jef.ext.top, jef.ext.bottom);
  [[1100, 1100], [500, 500], [1400, 2000], [1260, 1100]].forEach(([w, h], k) => {
    const x = w / 2 - halfW, y = h / 2 - halfH;
    assert.deepEqual(jef.edges[k], x >= 0 && y >= 0 ? [x, y, x, y] : [-1, -1, -1, -1], `JEF hoop edge slot ${k}`);
  });
  const HOOPS = { 0: [1100, 1100], 1: [500, 500], 2: [1400, 2000], 3: [1260, 1100], 4: [2000, 2000] };
  if (halfW * 2 <= 2000 && halfH * 2 <= 2000) {
    const [w, h] = HOOPS[jef.hoop];
    assert.ok(halfW * 2 <= w && halfH * 2 <= h, `JEF hoop code ${jef.hoop} fits the design`);
  }

  // PES / PEC
  const pes = decodePES(writePES(d, { label }), { colorsExpected: d.colors.length });
  assert.deepEqual(strip(pes.tokens), strip(down.tokens), "PEC needle path");
  assert.deepEqual(pes.end, down.end);
  assert.deepEqual(pes.tokens.map((k) => !!k.trim), down.tokens.map((k) => !!k.trim), "PEC trims flagged where the design trims");
  assert.deepEqual(pes.palette, pesThreads(d.colors).pec);
  // One PEC number per thread: same color, same number; different colors, different numbers.
  d.colors.forEach((a, i) => d.colors.forEach((b, j) => { if (pes.palette.length < 62) assert.equal(a.hex === b.hex, pes.palette[i] === pes.palette[j], `stops ${i} and ${j}`); }));
  const ed = pathExtents(down.tokens);
  assert.deepEqual([pes.width, pes.height], [ed.maxX - ed.minX, ed.maxY - ed.minY], "PEC width/height");
  assert.deepEqual([pes.startX, pes.startY], [0 - ed.minX, 0 - ed.minY], "PEC start point from the top-left");
  for (const f of pes.forms) if (f.dx >= -64 && f.dx <= 63 && f.dy >= -64 && f.dy <= 63) assert.ok(f.short, `short form for ${f.dx},${f.dy}`);
  assert.equal(pes.label, label.slice(0, 8).padEnd(16));
  // Thumbnails: 6 bytes x 38 rows, first and last rows blank, a frame inside them.
  for (let k = 0; k <= pes.nColors; k++) {
    const th = pes.thumbs.subarray(k * 228, (k + 1) * 228);
    assert.deepEqual([...th.subarray(0, 6)], [0, 0, 0, 0, 0, 0], "blank top row");
    assert.deepEqual([...th.subarray(6, 12)], [255, 255, 255, 255, 255, 255], "top frame row");
    assert.deepEqual([...th.subarray(216, 222)], [255, 255, 255, 255, 255, 255], "bottom frame row");
    assert.deepEqual([...th.subarray(222, 228)], [0, 0, 0, 0, 0, 0], "blank bottom row");
  }
  return { dst, exp, jef, pes, trims };
}

// ---------- designs ----------
function rand(seed) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const palette = (n, r = rand(n)) => Array.from({ length: n }, () => { const rgb = [0, 0, 0].map(() => Math.floor(r() * 256)); return { rgb, hex: "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("") }; });
// Random designs shaped like engine output: jump + stitches per stop,
// trim/jump transits, trim before each color change, back to the origin.
function randomDesign({ seed = 1, stops = 3, perStop = 300, spanX = 50, spanY = 40, maxStitch = 7, round = true, returnToOrigin = true }) {
  const r = rand(seed), q = (v) => (round ? Math.round(v * 10) / 10 : v);
  const pt = () => [q((r() * 2 - 1) * spanX), q((r() * 2 - 1) * spanY)];
  const ops = [];
  let p = null;
  for (let s = 0; s < stops; s++) {
    if (p) { ops.push([CMD.TRIM, ...p, s - 1], [CMD.COLOR, ...p, s]); }
    p = pt(); ops.push([CMD.JUMP, ...p, s]);
    for (let k = 0; k < perStop; k++) {
      if (r() < 0.03) { ops.push([CMD.TRIM, ...p, s]); p = pt(); ops.push([CMD.JUMP, ...p, s]); continue; }
      const a = r() * Math.PI * 2, L = 0.3 + r() * (maxStitch - 0.3);
      p = [q(Math.max(-spanX, Math.min(spanX, p[0] + Math.cos(a) * L))), q(Math.max(-spanY, Math.min(spanY, p[1] + Math.sin(a) * L)))];
      ops.push([CMD.STITCH, ...p, s]);
    }
  }
  if (returnToOrigin && p) ops.push([CMD.TRIM, ...p, stops - 1], [CMD.JUMP, 0, 0, stops - 1]);
  ops.push([CMD.END, ...(returnToOrigin || !p ? [0, 0] : p), Math.max(0, stops - 1)]);
  return finish(ops, palette(Math.max(1, stops), rand(seed + 7)));
}
// A design object built by hand (bypasses finish()'s short-stitch filter).
const raw = (ops, n = 1) => {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [c, x, y] of ops) if (c === CMD.STITCH) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  return { ops, colors: palette(n), bounds: { minX, minY, maxX, maxY } };
};

// ---------- tests ----------
test("formats: random designs decode exactly in all four formats", () => {
  for (let seed = 1; seed <= 6; seed++) checkAll(randomDesign({ seed, stops: 1 + (seed % 4) }));
});

test("formats: off-grid coordinates do not drift (absolute rounding, both y directions)", () => {
  const d = randomDesign({ seed: 42, stops: 3, perStop: 2000, round: false, maxStitch: 6 });
  checkAll(d);
  // Exact .5 cases: y = 0.25 mm rounds differently up and down.
  const h = raw([[CMD.JUMP, 0.25, 0.25, 0], [CMD.STITCH, 0.25, 0.25, 0], [CMD.STITCH, -0.35, -0.45, 0], [CMD.STITCH, 1.05, 2.55, 0], [CMD.END, 1.05, 2.55, 0]]);
  checkAll(h);
});

test("formats: a design that does not end at the origin", () => {
  const d = randomDesign({ seed: 9, stops: 2, returnToOrigin: false });
  const { dst } = checkAll(d);
  assert.notDeepEqual(dst.end, [0, 0]);
  assert.deepEqual([dst.header.AX, dst.header.AY], dst.end, "AX/AY report where the needle stops");
});

test("formats: one stop, no color changes", () => {
  const { dst, pes, jef } = checkAll(randomDesign({ seed: 3, stops: 1 }));
  assert.equal(dst.header.CO, 0);
  assert.equal(pes.nColors, 1);
  assert.ok(!pes.tokens.some((k) => k.t === "color"));
  assert.equal(jef.nColors, 1);
});

test("formats: an empty design (no stitches) writes valid files", () => {
  const d = finish([[CMD.END, 0, 0, 0]], palette(1));
  const { dst, pes, jef } = checkAll(d);
  assert.deepEqual([dst.header.px, dst.header.nx, dst.header.py, dst.header.ny], [0, 0, 0, 0]);
  assert.equal(dst.records, 1);
  assert.deepEqual([pes.width, pes.height, pes.startX, pes.startY], [0, 0, 0, 0]);
  assert.equal(jef.hoop, 1, "smallest hoop");
  assert.equal(writeEXP(d).length, 0);
});

test("formats: an off-center design has non-negative extents that include the start point", () => {
  const d = finish([[CMD.JUMP, 5, 5, 0], [CMD.STITCH, 5, 5, 0], [CMD.STITCH, 10, 8, 0], [CMD.STITCH, 12, 3, 0], [CMD.END, 12, 3, 0]], palette(1));
  const { dst, pes } = checkAll(d);
  assert.deepEqual([dst.header.px, dst.header.nx, dst.header.py, dst.header.ny], [120, 0, 0, 80]);
  assert.deepEqual([pes.startX, pes.startY, pes.width, pes.height], [0, 0, 120, 80]);
});

test("formats: 400 mm design with long jumps", () => {
  const d = randomDesign({ seed: 5, stops: 4, perStop: 400, spanX: 200, spanY: 200 });
  const { dst, pes } = checkAll(d);
  assert.ok(dst.header.px + dst.header.nx > 3500, `width ${dst.header.px + dst.header.nx}`);
  assert.ok(pes.tokens.some((k) => k.t === "jump" && k.records > 1), "PEC splits jumps over 204.7 mm");
  // A 405 mm jump straight across, then a stitch.
  const j = raw([[CMD.JUMP, -202.5, -202.5, 0], [CMD.STITCH, -202.5, -202.5, 0], [CMD.TRIM, -202.5, -202.5, 0], [CMD.JUMP, 202.5, 202.5, 0], [CMD.STITCH, 202.5, 202.5, 0], [CMD.STITCH, 202.5, 196, 0], [CMD.END, 202.5, 196, 0]]);
  const r = checkAll(j);
  assert.ok(r.dst.tokens[2].records >= 3 + Math.ceil(4050 / 121), "DST: trim + 12.1 mm jump records");
});

test("formats: PEC at the 4095 (409.5 mm) limit", () => {
  const d = raw([[CMD.JUMP, -204.7, -204.7, 0], [CMD.STITCH, -204.7, -204.7, 0], [CMD.STITCH, -200, -200, 0], [CMD.TRIM, -200, -200, 0], [CMD.JUMP, 204.8, 204.8, 0], [CMD.STITCH, 204.8, 204.8, 0], [CMD.STITCH, 200, 200, 0], [CMD.END, 200, 200, 0]]);
  const { pes } = checkAll(d);
  assert.deepEqual([pes.width, pes.height, pes.startX, pes.startY], [4095, 4095, 2047, 2047]);
});

test("formats: many colors, and the PEC 255-stop limit", () => {
  const { dst, pes } = checkAll(randomDesign({ seed: 11, stops: 60, perStop: 20 }));
  assert.equal(dst.header.CO, 59);
  assert.equal(pes.nColors, 60);
  const d255 = randomDesign({ seed: 12, stops: 255, perStop: 3 });
  assert.equal(decodePES(writePES(d255)).nColors, 255);
  const d256 = randomDesign({ seed: 13, stops: 256, perStop: 3 });
  assert.throws(() => writePES(d256), RangeError, "256 stops cannot be written (0xFF means no colors)");
  // The other formats have no such limit.
  assert.equal(decodeDST(writeDST(d256)).colors, 255);
  assert.equal(decodeJEF(writeJEF(d256)).nColors, 256);
});

test("DST: every (dx, dy) in -121..121 encodes exactly", () => {
  const ops = [];
  for (let dx = -121; dx <= 121; dx++) for (let dy = -121; dy <= 121; dy++) ops.push([CMD.STITCH, dx / 10, -dy / 10, 0], [CMD.JUMP, 0, 0, 0]);
  ops.push([CMD.END, 0, 0, 0]);
  const buf = writeDST(raw(ops));
  let k = 0;
  for (let dx = -121; dx <= 121; dx++) for (let dy = -121; dy <= 121; dy++) {
    const s = buf.subarray(512 + k * 6, 512 + k * 6 + 3), j = buf.subarray(512 + k * 6 + 3, 512 + k * 6 + 6);
    assert.equal(s[2] & 0xc0, 0, "stitch record");
    assert.deepEqual(dstDelta(s), [dx, dy]);
    assert.equal(j[2] & 0xc0, 0x80, "jump record");
    assert.deepEqual(dstDelta(j), [0 - dx, 0 - dy]);
    k++;
  }
});

test("DST/EXP: trims are N jumps that come back to the same point", () => {
  const d = randomDesign({ seed: 21, stops: 2, perStop: 200 });
  for (const n of [1, 2, 3, 4, 5, 8]) checkAll(d, { trimJumps: n });
  // Odd values must not shift the rest of the design.
  for (const n of [0, -1, 1.5, 2.6, NaN]) {
    const r = decodeDST(writeDST(d, { trimJumps: n }));
    assert.deepEqual(strip(r.tokens), strip(expectTokens(d, true).tokens), `trimJumps ${n}`);
    assert.deepEqual(decodeEXP(writeEXP(d, { trimJumps: n })).end, [0, 0]);
  }
});

test("PEC: short form for -64..63, long form outside, exact at the edges", () => {
  const vals = [-2048 + 1, -65, -64, -63, -1, 0, 1, 62, 63, 64, 2047];
  const ops = [[CMD.JUMP, 0, 0, 0]];
  let x = 0, y = 0;
  for (const a of vals) for (const b of [-64, 63, 64, -65, 0]) { x += a; y += b; ops.push([CMD.STITCH, x / 10, y / 10, 0]); }
  ops.push([CMD.END, x / 10, y / 10, 0]);
  const pes = decodePES(writePES(raw(ops)));
  assert.equal(pes.forms.length, vals.length * 5);
  let k = 0;
  for (const a of vals) for (const b of [-64, 63, 64, -65, 0]) {
    const f = pes.forms[k++];
    assert.deepEqual([f.dx, f.dy], [a, b]);
    assert.equal(f.short, a >= -64 && a <= 63 && b >= -64 && b <= 63, `${a},${b}`);
  }
  assert.deepEqual(pes.end, [x, y]);
});

test("PEC: the trim before a color change is written before the change", () => {
  const d = raw([[CMD.JUMP, 1, 1, 0], [CMD.STITCH, 1, 1, 0], [CMD.STITCH, 3, 1, 0], [CMD.TRIM, 3, 1, 0], [CMD.COLOR, 3, 1, 1], [CMD.JUMP, 10, 10, 1], [CMD.STITCH, 10, 10, 1], [CMD.STITCH, 12, 10, 1], [CMD.END, 12, 10, 1]], 2);
  const pes = decodePES(writePES(d));
  const at = pes.tokens.findIndex((k) => k.t === "color");
  assert.ok(pes.tokens[at - 1].t === "jump" && pes.tokens[at - 1].trim, "trim, then color change");
  assert.ok(!pes.tokens[at + 1].trim, "the jump after the change does not trim the new thread");
});

test("PES: palette never maps to the applique pseudo-threads; label is 8 characters", () => {
  for (const rgb of [[255, 200, 100], [255, 200, 200], [255, 199, 99]]) assert.ok(nearestThread(rgb, PEC_THREADS).index <= 61, rgb.join());
  const pes = decodePES(writePES(randomDesign({ seed: 2 }), { label: "Long design name" }));
  assert.equal(pes.label, "Long des        ");
});

test("formats: digitized designs, with and without return to origin", () => {
  const W = 300, H = 200, data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let c = [255, 255, 255];
    if (Math.hypot(x - 90, y - 100) < 70) c = [200, 30, 45];
    if (x > 180 && x < 280 && y > 40 && y < 60) c = [30, 60, 170];
    if (Math.hypot(x - 230, y - 140) < 40 && Math.hypot(x - 230, y - 140) > 25) c = [40, 150, 70];
    const o = (y * W + x) * 4; data.set([...c, 255], o);
  }
  const img = { width: W, height: H, data };
  for (const returnToOrigin of [true, false]) {
    const d = digitize(img, { widthMM: 70, returnToOrigin });
    const { dst, trims } = checkAll(d, { label: "Digitized" });
    assert.ok(trims > 0);
    if (returnToOrigin) assert.deepEqual(dst.end, [0, 0]);
  }
});

test("PES v7: the header thread table holds each stop's exact RGB, the blocks hold every stitch", () => {
  const rgbs = [[31, 58, 95], [242, 238, 227], [232, 163, 61]];
  const ops = [];
  rgbs.forEach((_, ci) => { if (ci) ops.push([CMD.TRIM, ci, ci, ci - 1], [CMD.COLOR, ci, ci, ci]); for (let k = 0; k < 5; k++) ops.push([CMD.STITCH, ci * 3 + k * 0.7, k * 0.5, ci]); });
  ops.push([CMD.END, 0, 0, 2]);
  const d = finish(ops, rgbs.map((rgb) => ({ rgb, hex: "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("") })));
  const buf = writePES(d, { label: "rgb" });
  let i = 12;
  const s8 = () => { const n = buf[i++]; const t = latin1(buf.subarray(i, i + n)); i += n; return t; };
  i += 4; for (let k = 0; k < 5; k++) s8(); i += 36 + 1 + 24 + 6;
  const n = buf[i] | (buf[i + 1] << 8); i += 2;
  assert.equal(n, 3);
  for (let k = 0; k < n; k++) { s8(); assert.deepEqual([buf[i], buf[i + 1], buf[i + 2]], rgbs[k]); i += 4; assert.equal(i32(buf, i), 1); i += 4; s8(); s8(); s8(); }
});

// The PES side as PC software reads it: the header thread table and the
// CSewSeg blocks with the thread each one names.
function readPESTable(buf) {
  let i = 12;
  const s8 = () => { const n = buf[i++]; const t = latin1(buf.subarray(i, i + n)); i += n; return t; };
  const u16 = () => { const v = buf[i] | (buf[i + 1] << 8); i += 2; return v; };
  i += 4; for (let k = 0; k < 5; k++) s8(); i += 36 + 1 + 24 + 6;
  const threads = [];
  for (let n = u16(), k = 0; k < n; k++) { s8(); threads.push("#" + [buf[i], buf[i + 1], buf[i + 2]].map((v) => v.toString(16).padStart(2, "0")).join("")); i += 8; s8(); s8(); s8(); }
  const blocks = [];
  if (u16() === 1) {
    i += 4; const a = u16(); i += a + 16 + 24 + 10 + 8;
    const nBlocks = u16(); i += 4; const b = u16(); i += b;
    for (let k = 0; k < nBlocks; k++) {
      if (k) assert.equal(u16(), 0x8003, "section separator");
      const flag = u16(), color = u16(), n = u16();
      i += 4 * n;
      blocks.push({ flag, color, n });
    }
  }
  const pec = i32(buf, 8), nc = buf[pec + 48] + 1;
  return { threads, blocks, palette: [...buf.subarray(pec + 49, pec + 49 + nc)] };
}

test("PES: repeated threads and look-alike colors keep every color on its own shapes", () => {
  // Cream, navy, cream again, a second navy that the Brother chart also
  // calls Peacock Blue, orange, navy again: the stops a layered badge makes.
  const rgbs = [[242, 238, 227], [31, 58, 95], [242, 238, 227], [35, 70, 95], [232, 163, 61], [31, 58, 95]];
  const hx = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
  const ops = [];
  rgbs.forEach((_, ci) => { if (ci) { const L = ops.at(-1); ops.push([CMD.TRIM, L[1], L[2], ci - 1], [CMD.COLOR, L[1], L[2], ci]); } ops.push([CMD.JUMP, ci * 12, 0, ci]); for (let k = 0; k < 8; k++) ops.push([CMD.STITCH, ci * 12 + (k % 2) * 6, k * 0.6, ci]); });
  const d = finish(ops, rgbs.map((rgb) => ({ rgb, hex: hx(rgb) })));
  const buf = writePES(d, { label: "layers" });
  const t = readPESTable(buf);
  // As a professional v7 file that Embrilliance reads correctly (one
  // thread-table entry per stop, repeats listed again; blocks name their
  // stop): stop k sews table entry k.
  assert.deepEqual(t.threads, rgbs.map(hx));
  const stitchBlocks = t.blocks.filter((b) => b.flag === 0);
  assert.deepEqual(stitchBlocks.map((b) => t.threads[b.color]), rgbs.map(hx), "every stop sews its own color");
  // PEC list: one entry per stop; the same thread keeps its number (one
  // needle on a multi-needle machine), different threads never share one.
  assert.equal(t.palette.length, 6);
  assert.equal(new Set(t.palette).size, 4);
  assert.equal(t.palette[0], t.palette[2]); assert.equal(t.palette[1], t.palette[5]);
  assert.notEqual(t.palette[1], t.palette[3], "look-alike navies get different numbers");
  // The end marker is FF 00, so the stitches stop where they should.
  decodePES(buf, { colorsExpected: 6 });
});

test("SVG for StitchArtist: one closed shape per object, in sewing order, grouped by stop", async () => {
  const { digitize } = await import("../stitch/engine.js");
  const { writeVectorSVG } = await import("../stitch/formats.js");
  const w = 120, h = 80, data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4, inA = x > 10 && x < 70 && y > 10 && y < 70, inB = (x - 85) ** 2 + (y - 40) ** 2 < 400;
    const c = inB ? [200, 30, 30] : inA ? [20, 40, 160] : [255, 255, 255];
    data.set([...c, 255], o);
  }
  const d = digitize({ width: w, height: h, data }, { widthMM: 60 });
  assert.ok(d.vectors.length >= 2);
  for (let i = 1; i < d.vectors.length; i++) assert.ok(d.vectors[i].stop >= d.vectors[i - 1].stop, "vectors follow the sewing order");
  for (const v of d.vectors) assert.match(v.path, /^M[^M]*Z/);
  const s = new TextDecoder().decode(writeVectorSVG(d, { name: "t" }));
  assert.match(s, /^<\?xml/);
  assert.equal((s.match(/<g id="stop-/g) || []).length, new Set(d.vectors.map((v) => v.stop)).size);
  assert.equal((s.match(/<path /g) || []).length, d.vectors.length);
  assert.match(s, /width="[\d.]+mm"/);
});

test("typeByColor forces the stitch type of shapes in a color", async () => {
  const { digitize } = await import("../stitch/engine.js");
  const w = 160, h = 60, data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const red = x > 10 && x < 70 && y > 10 && y < 50, blue = x > 90 && x < 150 && y > 10 && y < 50;
    data.set([...(red ? [255, 0, 0] : blue ? [0, 0, 255] : [255, 255, 255]), 255], (y * w + x) * 4);
  }
  const img = { width: w, height: h, data };
  const plain = digitize(img, { widthMM: 60 });
  assert.ok(plain.vectors.every((v) => v.type === "fill"));
  const forced = digitize(img, { widthMM: 60, typeByColor: [[255, 0, 0, "satin"], [0, 0, 255, "fill"]] });
  const byHex = Object.fromEntries(forced.vectors.map((v) => [v.hex, v.type]));
  assert.deepEqual(Object.values(byHex).sort(), ["fill", "satin"]);
});
