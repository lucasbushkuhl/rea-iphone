// Threadmark: digitizing and the four machine formats, each read back with an
// independent decoder, plus the app in headless Chromium.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { digitize, finish, CMD, FABRICS, DEFAULTS } from "../stitch/engine.js";
import { writeDST, writePES, writeJEF, writeEXP, zip, crc32, nearestThread, pesThreads, PEC_THREADS } from "../stitch/formats.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// A 600x400 test image: white background, a red disc (fill), a blue bar
// 4 mm tall (satin), a green ring (satin that has to turn), a white hole in
// the disc, and one anti-aliased edge.
function testImage() {
  const W = 600, H = 400, data = new Uint8ClampedArray(W * H * 4);
  const put = (x, y, [r, g, b]) => { const o = (y * W + x) * 4; data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let c = [255, 255, 255];
    const d1 = Math.hypot(x - 170, y - 190);
    if (d1 < 120) c = [200, 30, 45];
    if (d1 < 120 && d1 > 119) c = [228, 140, 150]; // anti-aliased rim
    if (Math.hypot(x - 150, y - 170) < 22) c = [255, 255, 255]; // hole
    if (x >= 330 && x < 570 && y >= 300 && y < 324) c = [30, 60, 170];
    const d2 = Math.hypot(x - 450, y - 150);
    if (d2 > 80 && d2 < 110) c = [40, 150, 70];
    put(x, y, c);
  }
  return { width: W, height: H, data };
}

const design = digitize(testImage(), { widthMM: 100 });

test("digitize: colors, background, size, centering", () => {
  assert.equal(design.colors.length, 3, design.colors.map((c) => c.hex).join(" "));
  const hexes = design.colors.map((c) => c.hex);
  assert.ok(!hexes.includes("#ffffff"), "white background is left out");
  assert.equal(hexes[0], "#c81e2d", "largest color sews first");
  assert.ok(Math.abs(design.widthMM - 100) < 3, `width ${design.widthMM}`);
  const b = design.bounds;
  assert.ok(Math.abs(b.minX + b.maxX) < 0.3 && Math.abs(b.minY + b.maxY) < 0.3, "centered on the origin");
  assert.equal(design.ops.at(-1)[0], CMD.END);
  assert.ok(design.stats.stitches > 2000, `${design.stats.stitches} stitches`);
});

test("digitize: stitch lengths, satin and fill, ties, trims", () => {
  let prev = null, longest = 0;
  const lengths = [];
  for (const [cmd, x, y] of design.ops) {
    if (cmd === CMD.STITCH && prev) { const d = Math.hypot(x - prev[0], y - prev[1]); longest = Math.max(longest, d); lengths.push(d); }
    if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [x, y];
  }
  assert.ok(longest <= 8.1, `longest stitch ${longest.toFixed(2)} mm`);
  // Satin bar (blue, 4 mm): strokes run across it, about 4.4 mm with pull comp.
  const blue = design.colors.findIndex((c) => c.hex === "#1e3caa");
  const blueLens = [];
  prev = null;
  for (const [cmd, x, y, ci] of design.ops) {
    if (cmd === CMD.STITCH && prev && ci === blue) blueLens.push(Math.hypot(x - prev[0], y - prev[1]));
    if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [x, y];
  }
  const across = blueLens.filter((d) => d > 3.8 && d < 5);
  assert.ok(across.length > 150, `satin strokes across the bar: ${across.length}`);
  // Every trim is preceded by a tie-off and followed by a jump.
  design.ops.forEach((op, i) => {
    if (op[0] !== CMD.TRIM) return;
    const next = design.ops[i + 1];
    assert.ok(next[0] === CMD.JUMP || next[0] === CMD.COLOR, "trim then jump or color change");
  });
  assert.equal(design.ops.filter((o) => o[0] === CMD.COLOR).length, design.colors.length - 1);
});

test("digitize: fixed color count and no background removal", () => {
  const d = digitize(testImage(), { widthMM: 60, colors: 2 });
  assert.equal(d.colors.length, 2);
  const all = digitize(testImage(), { widthMM: 60, removeBackground: false });
  assert.ok(all.colors.some((c) => c.hex === "#ffffff"), "background stitched when asked");
  assert.throws(() => digitize({ width: 10, height: 10, data: new Uint8ClampedArray(400) }, {}), /Nothing to stitch/);
});

// A navy disc with a small white star-like dot (enclosed detail), a thin
// black line (line art), and an orange disc that touches the navy one.
function layeredImage() {
  const W = 500, H = 500, data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let c = [255, 255, 255];
    if (Math.hypot(x - 250, y - 250) < 200) c = [31, 58, 95];
    if (Math.hypot(x - 330, y - 200) < 60) c = [232, 163, 61];
    if (Math.hypot(x - 170, y - 170) < 12) c = [250, 215, 60];
    if (Math.abs(y - 360) < 2 && x > 120 && x < 380) c = [10, 10, 10];
    const o = (y * W + x) * 4; data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
  }
  return { width: W, height: H, data };
}

test("pro layering: background first, no hole under small details, underlap under neighbors", () => {
  const d = digitize(layeredImage(), { widthMM: 100 });
  assert.equal(d.colors[0].hex, "#1f3a5f", "background (largest, lowest layer) sews first");
  // Source pixel -> design millimeters.
  const { crop, widthMM, offsetX, offsetY } = d.source;
  const k = widthMM / crop.w;
  const toMM = (px, py) => [(px - crop.x) * k + offsetX, (py - crop.y) * k + offsetY];
  const navy = d.ops.filter((o) => o[0] === CMD.STITCH && o[3] === 0);
  const near = ([x, y], r) => navy.some((o) => Math.hypot(o[1] - x, o[2] - y) < r);
  assert.ok(near(toMM(170, 170), 1), "background continues under the small dot (no hole)");
  const [ox, oy] = toMM(330, 200);
  const buried = navy.filter((o) => Math.hypot(o[1] - ox, o[2] - oy) < 10).length;
  assert.ok(buried < 40, `a large shape on top gets a hole, not a buried fill (${buried} navy points, travel only)`);
  assert.ok(near(toMM(330 - 59, 200), 0.8), "background reaches under the orange disc's edge (underlap)");
});

test("pro pathing: short moves never travel over bare fabric", () => {
  // Two 6 mm bars 2 mm apart (0.1 mm per pixel): the move between them
  // can't be hidden, so it is a trim, not a run stitch across the gap.
  const W = 340, H = 200, data = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let y = 25; y < 175; y++) for (const x0 of [70, 150]) for (let x = x0; x < x0 + 60; x++) { const o = (y * W + x) * 4; data[o] = 200; data[o + 1] = 30; data[o + 2] = 45; }
  const d = digitize({ width: W, height: H, data }, { widthMM: 14 });
  let prev = null, across = 0;
  for (const [cmd, x, y] of d.ops) {
    if (cmd === CMD.STITCH && prev) for (let k = 0; k <= 20; k++) if (Math.abs(prev[0] + ((x - prev[0]) * k) / 20) < 0.5) across++;
    if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [x, y];
  }
  assert.equal(across, 0, "no stitch crosses the middle of the gap");
  assert.ok(d.stats.trims >= 2, `trims ${d.stats.trims}`);
});

test("pro pathing: hidden travel instead of trims, line art as running stitch", () => {
  const d = digitize(layeredImage(), { widthMM: 100 });
  assert.ok(d.stats.trims <= 10, `trims ${d.stats.trims}`);
  assert.ok(d.stats.branches >= 1, "some moves travel hidden under later stitching");
  const black = d.colors.findIndex((c) => c.hex === "#0a0a0a");
  assert.ok(black >= 0, d.colors.map((c) => c.hex).join(" "));
  let prev = null; const lens = [];
  for (const [cmd, x, y, ci] of d.ops) { if (cmd === CMD.STITCH && prev && ci === black) lens.push(Math.hypot(x - prev[0], y - prev[1])); if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [x, y]; }
  const runLike = lens.filter((l) => l > 0.8 && l < 1.5).length;
  assert.ok(runLike / lens.length > 0.6, "the 0.4 mm line is a ~1.2 mm running stitch, not a satin");
});

test("travel stays hidden: none on top of finished stitching, satin rings sewn as columns", () => {
  const d = digitize(testImage(), { widthMM: 100, trace: true });
  // Mark 0.2 mm cells covered by each stitch, newest last; a travel stitch
  // is exposed when nothing sewn after it covers its middle.
  const segs = [];
  let prev = null;
  for (const [cmd, x, y, , , k] of d.ops) { if (cmd === CMD.STITCH && prev) segs.push([prev[0], prev[1], x, y, k]); if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [x, y]; }
  const later = new Map(), key = (x, y) => Math.round(x / 0.2) * 100000 + Math.round(y / 0.2);
  let exposed = 0, travel = 0;
  for (let i = segs.length - 1; i >= 0; i--) {
    const [ax, ay, bx, by, k] = segs[i], L = Math.hypot(bx - ax, by - ay);
    if (k === "travel" && L > 0.5) { travel += L; if (!later.has(key((ax + bx) / 2, (ay + by) / 2))) exposed += L; }
    const n = Math.max(1, Math.ceil(L / 0.1));
    for (let j = 0; j <= n; j++) { const x = ax + ((bx - ax) * j) / n, y = ay + ((by - ay) * j) / n; for (const [dx, dy] of [[0, 0], [0.2, 0], [-0.2, 0], [0, 0.2], [0, -0.2]]) later.set(key(x + dx, y + dy), 1); }
  }
  assert.ok(exposed < 15, `exposed travel ${exposed.toFixed(1)} mm of ${travel.toFixed(1)} mm`);
  // Without debug, ops stay four fields.
  assert.equal(design.ops[0].length, 4);
});

// Small lettering: an "e"-like glyph 4.4 mm across, strokes 0.9 mm wide,
// with two counters. Pull compensation and the minimum width scale down on
// narrow strokes and the curves sew as columns, so no stitch reaches deep
// into a counter (sections at one angle each used to fill them in).
test("small lettering: counters stay open", () => {
  // The glyph plus a dot 10 mm away from its left edge, so the design is
  // the 10 mm minimum and the glyph is sewn at its drawn size.
  const S = 20, W = 12 * S, H = 6 * S, data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const mx = (x + 0.5) / S - 1, my = (y + 0.5) / S - 3, dx = mx - 2.2, r = Math.hypot(dx, my);
    const ink = (r < 2.2 && r > 1.3) || (r <= 1.3 && Math.abs(my) < 0.45) || (mx > 8.5 && mx < 10 && Math.abs(my) < 0.75);
    const o = (y * W + x) * 4; data[o] = data[o + 1] = data[o + 2] = ink ? 30 : 255; data[o + 3] = 255;
  }
  const d = digitize({ width: W, height: H, data }, { widthMM: 10 });
  // Thread 0.35 mm wide along every stitch; how much of each counter (away
  // from its very edge) it covers. Sewn in blocks with full pull
  // compensation the counters were about 78% covered.
  const depth = (x, y) => { const r = Math.hypot(x + 2.8, y); return Math.min(1.3 - r, Math.abs(y) - 0.45); };
  const segs = [];
  let prev = null;
  for (const [cmd, x, y] of d.ops) { if (cmd === CMD.STITCH && prev) segs.push([...prev, x, y]); if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [x, y]; }
  const near = (px, py, [ax, ay, bx, by]) => { const vx = bx - ax, vy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy || 1))); return Math.hypot(px - ax - t * vx, py - ay - t * vy) < 0.175; };
  let n = 0, covered = 0;
  for (let y = -1.3; y <= 1.3; y += 0.04) for (let x = -4.1; x <= -1.5; x += 0.04) if (depth(x, y) > 0.1) { n++; if (segs.some((sg) => near(x, y, sg))) covered++; }
  assert.ok(Math.abs(d.widthMM - 10) < 0.6, `design ${d.widthMM} mm wide`);
  assert.ok(n > 1000 && covered / n < 0.6, `counters ${((100 * covered) / n).toFixed(0)}% covered`);
});

// Tatami rows are ~0.22 mm apart, so the turn onto each new row is shorter
// than the 0.3 mm short-stitch filter. When it was dropped the thread cut
// diagonally to the next needle point, leaving bare slivers along the edge.
test("fill edges: every tatami row reaches the edge", () => {
  const S = 10, W = 50 * S, H = 40 * S, data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const ink = x >= 5 * S && x < 45 * S && y >= 5 * S && y < 35 * S;
    const o = (y * W + x) * 4; data[o] = ink ? 200 : 255; data[o + 1] = data[o + 2] = ink ? 40 : 255; data[o + 3] = 255;
  }
  const d = digitize({ width: W, height: H, data }, { widthMM: 40, trace: true });
  const segs = [];
  let prev = null;
  for (const [cmd, x, y, , , m] of d.ops) { if (cmd === CMD.STITCH && prev && m === "") segs.push([...prev, x, y]); if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [x, y]; }
  assert.ok(segs.length > 500);
  const near = (px, py) => segs.some(([ax, ay, bx, by]) => { const vx = bx - ax, vy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy || 1))); return Math.hypot(px - ax - t * vx, py - ay - t * vy) < 0.15; });
  // Points 0.4 mm inside each edge of the 40 x 30 mm square need thread on
  // them (about 8% were bare before the fix, about 4% after).
  let bare = 0, n = 0;
  for (let t = -13; t <= 13; t += 0.05) for (const [x, y] of [[-19.6, t], [19.6, t]]) { n++; if (!near(x, y)) bare++; }
  for (let t = -18; t <= 18; t += 0.05) for (const [x, y] of [[t, -14.6], [t, 14.6]]) { n++; if (!near(x, y)) bare++; }
  assert.ok(bare / n < 0.055, `${bare} of ${n} points along the edges bare`);
});

// A cartoon: two fills of different colors side by side, a light eye on one
// of them, a small tan patch on the purple, all drawn with a black outline.
// As a professional digitizes it: the outline goes last (over every color
// edge), each color is sewn in one stop where layering allows, touching
// fills get different angles, and the eye white (a color between tan and
// lavender) keeps its own thread instead of being folded away as
// anti-aliasing.
function cartoon() {
  const S = 10, W = 80 * S, H = 60 * S, data = new Uint8ClampedArray(W * H * 4);
  const put = (x, y, [r, g, b]) => { const o = (y * W + x) * 4; data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const X = x / S, Y = y / S;
    const head = Math.hypot((X - 30) / 22, (Y - 30) / 24) <= 1, muzzle = Math.hypot((X - 55) / 18, (Y - 36) / 12) <= 1;
    const headIn = Math.hypot((X - 30) / 20.5, (Y - 30) / 22.5) <= 1, muzzleIn = Math.hypot((X - 55) / 16.5, (Y - 36) / 10.5) <= 1;
    let c = null;
    if (head || muzzle) c = [0, 0, 0];
    if (headIn && !muzzle) c = [14, 2, 27];
    if (muzzleIn) c = [174, 131, 110];
    if (Math.hypot(X - 22, Y - 20) <= 4) c = [0, 0, 0];
    if (Math.hypot(X - 22, Y - 20) <= 3) c = [168, 147, 147];
    if (Math.hypot(X - 22, Y - 20) <= 1.2) c = [0, 0, 0];
    if (Math.hypot(X - 18, Y - 40) <= 3.5) c = [174, 131, 110];
    if (Math.abs(X - 12) <= 0.5 && Y > 26 && Y < 34) c = [130, 117, 143];
    put(x, y, c ?? [255, 255, 255]);
  }
  return { width: W, height: H, data };
}

test("cartoon: outline last, one stop per color, varied fill angles, eye white kept", () => {
  const d = digitize(cartoon(), { widthMM: 80, trace: true });
  const hexes = d.colors.map((c) => c.hex);
  const black = hexes.findIndex((h) => parseInt(h.slice(1, 3), 16) < 20 && parseInt(h.slice(5, 7), 16) < 20);
  assert.ok(black >= 0, hexes.join(" "));
  assert.equal(hexes.at(-1), hexes[black], `outline sewn last: ${hexes.join(" ")}`);
  const distinct = new Set(hexes).size;
  assert.ok(distinct >= 5, `eye white and highlight keep their threads: ${hexes.join(" ")}`);
  assert.ok(d.stats.stops <= distinct + 1, `${d.stats.stops} stops for ${distinct} colors: ${hexes.join(" ")}`);
  // Fill angles: the tan and purple fills (rows of top stitching) differ.
  const ang = new Map();
  let prev = null;
  for (const [cmd, x, y, , tag, m] of d.ops) {
    if (cmd === CMD.STITCH && prev && m === "" && d.trace.comps[tag]?.type === "fill") {
      const L = Math.hypot(x - prev[0], y - prev[1]);
      if (L > 2) { const a = (Math.atan2(y - prev[1], x - prev[0]) + Math.PI) % Math.PI; const k = d.trace.comps[tag].label; (ang.get(k) ?? ang.set(k, []).get(k)).push(a); }
    }
    if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [x, y];
  }
  const med = [...ang.values()].filter((v) => v.length > 100).map((v) => v.sort((a, b) => a - b)[v.length >> 1]);
  assert.ok(med.length >= 2, "two fills");
  const diff = Math.abs(med[0] - med[1]) % Math.PI;
  assert.ok(Math.min(diff, Math.PI - diff) > Math.PI / 8, `fill angles ${med.map((a) => Math.round((a * 180) / Math.PI))}`);
});

// Fill styles, as a professional picks them per shape. Shapes drawn in one
// color on white, 10 px per mm.
function shapeImage(W, H, inside) {
  const S = 10, data = new Uint8ClampedArray(W * S * H * S * 4);
  for (let y = 0; y < H * S; y++) for (let x = 0; x < W * S; x++) {
    const ink = inside(x / S, y / S), o = (y * W * S + x) * 4;
    data[o] = ink ? 30 : 255; data[o + 1] = ink ? 90 : 255; data[o + 2] = ink ? 160 : 255; data[o + 3] = 255;
  }
  return { width: W * S, height: H * S, data };
}
// A bent band (a crescent), a disc and a rectangle.
const crescent = (x, y) => { const r = Math.hypot(x - 30, y - 34); return r >= 16 && r <= 26 && y <= 34; };
const disc = (x, y) => Math.hypot(x - 15, y - 15) <= 10;
const rect = (x, y) => x >= 5 && x < 45 && y >= 5 && y < 25;
const topSegs = (d) => { const segs = []; let prev = null; for (const [cmd, x, y, , , m] of d.ops) { if (cmd === CMD.STITCH && prev && m === "") segs.push([...prev, x, y]); if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [x, y]; } return segs; };

test("fill styles: a bent band gets flow rows that turn with it, a disc radial, a rectangle straight tatami", () => {
  const styleOf = (img, mm) => digitize(img, { widthMM: mm, trace: true }).trace.comps.filter((c) => c.type === "fill").map((c) => c.style);
  assert.deepEqual(styleOf(shapeImage(60, 40, crescent), 60), ["flow"]);
  assert.deepEqual(styleOf(shapeImage(30, 30, disc), 20), ["radial"]);
  assert.deepEqual(styleOf(shapeImage(50, 30, rect), 50), ["tatami"]);
  // The band's rows run along it: stitches at its left end run up and
  // down, at its top they run across.
  const d = digitize(shapeImage(60, 40, crescent), { widthMM: 60, trace: true });
  const segs = topSegs(d).filter(([ax, ay, bx, by]) => Math.hypot(bx - ax, by - ay) > 1);
  const cx = (Math.min(...segs.map((s) => s[0])) + Math.max(...segs.map((s) => s[0]))) / 2;
  const top = Math.min(...segs.map((s) => s[1]));
  const angleNear = (fx, fy) => {
    const v = segs.filter(([ax, ay]) => fx(ax) && fy(ay)).map(([ax, ay, bx, by]) => { const a = Math.abs(Math.atan2(by - ay, bx - ax)); return Math.min(a, Math.PI - a); });
    v.sort((a, b) => a - b); return v[v.length >> 1];
  };
  const leftEnd = angleNear((x) => x < cx - 20, (y) => y > top + 19), crown = angleNear((x) => Math.abs(x - cx) < 4, (y) => y < top + 6);
  assert.ok(leftEnd > (55 * Math.PI) / 180, `left end rows at ${Math.round((leftEnd * 180) / Math.PI)} degrees`);
  assert.ok(crown < Math.PI / 6, `top rows at ${Math.round((crown * 180) / Math.PI)} degrees`);
});

test("fill styles: every style and pattern covers its shape", () => {
  const img = shapeImage(60, 40, crescent);
  for (const [fillStyle, fillPattern] of [["tatami", "tatami"], ["flow", "random"], ["contour", "tatami"], ["radial", "lines"], ["tatami", "diamond"], ["tatami", "zigzag"]]) {
    const d = digitize(img, { widthMM: 60, fillStyle, fillPattern, trace: true });
    const segs = topSegs(d);
    const cell = d.trace.cell, near = (px, py) => segs.some(([ax, ay, bx, by]) => { const vx = bx - ax, vy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy || 1))); return Math.hypot(px - ax - t * vx, py - ay - t * vy) < 0.25; });
    // Points 0.5 mm or more inside the band (the design is centered).
    const { gw, gh, ids, dist, offsetX, offsetY } = d.trace;
    let n = 0, bare = 0;
    for (let y = 0; y < gh; y += 7) for (let x = 0; x < gw; x += 7) { const i = y * gw + x; if (ids[i] < 0 || dist[i] < 0.5 / cell) continue; n++; if (!near(x * cell + offsetX, y * cell + offsetY)) bare++; }
    assert.ok(n > 200 && bare / n < 0.02, `${fillStyle}/${fillPattern}: ${bare} of ${n} points bare`);
  }
});

test("fill patterns: needle points land differently, density stays the same", () => {
  const img = shapeImage(50, 30, rect), pts = {};
  for (const p of ["tatami", "random", "lines", "zigzag"]) pts[p] = new Set(topSegs(digitize(img, { widthMM: 50, fillPattern: p, trace: true })).map(([, , x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`));
  for (const p of ["random", "lines", "zigzag"]) {
    const shared = [...pts[p]].filter((k) => pts.tatami.has(k)).length;
    assert.ok(shared < 0.5 * pts[p].size, `${p} shares ${shared} of ${pts[p].size} needle points with tatami`);
    assert.ok(Math.abs(pts[p].size - pts.tatami.size) < 0.15 * pts.tatami.size, `${p}: ${pts[p].size} needle points vs ${pts.tatami.size}`);
  }
});

test("gradients: two threads interlock in the blend zone", () => {
  const W = 400, H = 200, data = new Uint8ClampedArray(W * H * 4);
  const A = [240, 200, 50], B = [200, 40, 40];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const t = Math.min(1, Math.max(0, (x - 120) / 160));
    const o = (y * W + x) * 4; for (let k = 0; k < 3; k++) data[o + k] = Math.round(A[k] + (B[k] - A[k]) * t); data[o + 3] = 255;
  }
  const d = digitize({ width: W, height: H, data }, { widthMM: 80, colors: 2, removeBackground: false });
  assert.equal(d.colors.length, 2);
  // Both threads have needle points in the middle of the gradient.
  const mid = d.ops.filter((o) => o[0] === CMD.STITCH && Math.abs(o[1]) < 5);
  const by = new Set(mid.map((o) => o[3]));
  assert.equal(by.size, 2, "both threads are sewn across the blend zone");
});

test("patches and pile fabrics: guide line, tack-down and border first, cutting line last", () => {
  const d = digitize(layeredImage(), { widthMM: 100, patch: true, cutLine: true, fabric: "towel", knockdownColor: [200, 200, 200] });
  const kinds = d.colors.map((c) => c.kind);
  assert.deepEqual(kinds.slice(0, 4), ["baste", "knockdown", "placement", "tackdown"], "towel: baste the topping, knockdown, then the patch steps");
  assert.equal(kinds.at(-1), "cutline");
  assert.ok(Math.abs(d.widthMM - 100) < 2, `patch width ${d.widthMM}`);
  assert.ok(FABRICS.towel.knockdown && FABRICS.cap.centerOut && FABRICS.knit.pullComp > FABRICS.twill.pullComp);
  assert.equal(DEFAULTS.fillSpacing, 0.22);
  // PES lists one color per stop, revisits included.
  const pes = writePES(d, { label: "P" });
  const pec = pes[8] | (pes[9] << 8) | (pes[10] << 16);
  assert.equal(pes[pec + 48] + 1, d.colors.length);
});

test("manual rules: return to origin, no short stitches, basting box, density check", () => {
  const d = digitize(layeredImage(), { widthMM: 80, baste: true });
  const ops = d.ops;
  assert.deepEqual(ops.at(-1).slice(0, 3), [CMD.END, 0, 0]);
  assert.deepEqual(ops.at(-2).slice(0, 3), [CMD.JUMP, 0, 0], "ends with a jump back to the design center");
  assert.equal(d.colors[0].kind, "baste");
  let prev = null, short = 0;
  for (let i = 0; i < ops.length; i++) {
    const [cmd, x, y] = ops[i];
    if (cmd === CMD.STITCH && prev && ops[i + 1]?.[0] === CMD.STITCH && Math.hypot(x - prev[0], y - prev[1]) < 0.3) short++;
    if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [x, y];
  }
  assert.equal(short, 0, "no stitches under 0.3 mm inside a run of stitches");
  assert.ok(d.stats.maxLayers > 1 && Number.isFinite(d.stats.overDenseMM2));
});

test("applique, stipple and hoop splitting", async () => {
  const { splitForHoop } = await import("../stitch/engine.js");
  const { writeCutSVG } = await import("../stitch/formats.js");
  const W = 400, H = 400, data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let c = [255, 255, 255];
    if (Math.hypot(x - 200, y - 200) < 140) c = [40, 90, 180];
    if (Math.hypot(x - 200, y - 200) < 40) c = [240, 200, 40];
    data.set([...c, 255], (y * W + x) * 4);
  }
  const img = { width: W, height: H, data };
  // Applique: placement and tack-down stops before the covers; a cut file.
  const a = digitize(img, { widthMM: 100, applique: true });
  const kinds = a.colors.map((c) => c.kind);
  assert.equal(kinds[0], "applique-placement");
  assert.equal(kinds[1], "applique-tackdown");
  assert.ok(a.applique.length >= 1 && a.applique[0].path.length > 50);
  assert.match(new TextDecoder().decode(writeCutSVG(a)), /^<svg[^>]+width="[\d.]+mm"/);
  // Stipple: sewn last, outside the design, no long stitches.
  const s = digitize(img, { widthMM: 100, stipple: true });
  assert.equal(s.colors.at(-1).kind, "stipple");
  let prev = null, longest = 0;
  for (const [cmd, x, y] of s.ops) { if (cmd === CMD.STITCH && prev) longest = Math.max(longest, Math.hypot(x - prev[0], y - prev[1])); if (cmd <= 1) prev = [x, y]; }
  assert.ok(longest <= 8.1, `longest ${longest}`);
  // Splitting: every part fits the field and the stitching is kept.
  const big = digitize(img, { widthMM: 240 });
  assert.equal(splitForHoop(big, 260, 260), null);
  const parts = splitForHoop(big, 130, 180);
  assert.ok(parts.length >= 2);
  for (const p of parts) { assert.ok(p.fits, `${p.name} ${p.design.widthMM}x${p.design.heightMM}`); assert.equal(p.design.colors[0].kind, "alignment"); }
  const total = parts.reduce((t, p) => t + p.design.stats.stitches, 0);
  assert.ok(total >= big.stats.stitches * 0.95 && total <= big.stats.stitches * 1.25, `${total} vs ${big.stats.stitches}`);
});

// Positions the encoder should produce: absolute 0.1 mm, needle moves only.
function expected(d, yUp) {
  const pts = [];
  for (const [cmd, x, y] of d.ops) if (cmd === CMD.STITCH || cmd === CMD.JUMP) pts.push([Math.round(x * 10), Math.round((yUp ? -y : y) * 10), cmd]);
  return pts;
}
const stitchesOf = (pts) => pts.filter((p) => p[2] === CMD.STITCH).map(([x, y]) => `${x},${y}`);

// ---------- DST ----------
function readDST(buf) {
  const header = Buffer.from(buf.subarray(0, 512)).toString("latin1");
  const out = [];
  let x = 0, y = 0, colors = 0, records = 0;
  for (let i = 512; i + 2 < buf.length; i += 3) {
    const [b0, b1, b2] = [buf[i], buf[i + 1], buf[i + 2]];
    records++;
    if (b2 === 0xf3) break;
    if ((b2 & 0xc3) === 0xc3) { colors++; continue; }
    const bit = (b, m) => ((b & m) ? 1 : 0);
    const dx = bit(b0, 1) - bit(b0, 2) + 9 * (bit(b0, 4) - bit(b0, 8)) + 3 * (bit(b1, 1) - bit(b1, 2)) + 27 * (bit(b1, 4) - bit(b1, 8)) + 81 * (bit(b2, 4) - bit(b2, 8));
    const dy = bit(b0, 0x80) - bit(b0, 0x40) + 9 * (bit(b0, 0x20) - bit(b0, 0x10)) + 3 * (bit(b1, 0x80) - bit(b1, 0x40)) + 27 * (bit(b1, 0x20) - bit(b1, 0x10)) + 81 * (bit(b2, 0x20) - bit(b2, 0x10));
    x += dx; y += dy;
    out.push([x, y, b2 & 0x80 ? CMD.JUMP : CMD.STITCH]);
  }
  return { header, out, colors, records };
}

test("DST: Tajima header and ternary records decode to the same stitches", () => {
  const buf = writeDST(design, { label: "TEST", trimJumps: 3 });
  const r = readDST(buf);
  assert.match(r.header, /^LA:TEST {12}\rST: *\d+\rCO: *2\r\+X: *\d+\r-X: *\d+\r\+Y: *\d+\r-Y: *\d+\rAX:\+ {4}0\rAY:\+ {4}0\rMX:\+ {4}0\rMY:\+ {4}0\rPD:\*{6}\r\x1a/);
  assert.equal(Number(r.header.match(/ST: *(\d+)/)[1]), r.records);
  assert.equal(r.colors, 2);
  assert.equal(buf.length, 512 + r.records * 3);
  assert.deepEqual(stitchesOf(r.out), stitchesOf(expected(design, true)));
  const e = design.bounds;
  assert.equal(Number(r.header.match(/\+X: *(\d+)/)[1]), Math.round(e.maxX * 10));
  // A trim is three jumps that return to where they started.
  const trims = design.stats.trims;
  const jumpsInFile = r.out.filter((p) => p[2] === CMD.JUMP).length;
  assert.ok(jumpsInFile >= trims * 4, `${jumpsInFile} jumps for ${trims} trims`);
});

test("DST: record encoding covers every move from -121 to 121", () => {
  for (let dx = -121; dx <= 121; dx += 1) {
    const ops = [[CMD.STITCH, 0, 0, 0], [CMD.STITCH, dx / 10, -((dx * 7) % 121) / 10, 0], [CMD.END, 0, 0, 0]];
    const d = finish(ops, [{ rgb: [0, 0, 0], hex: "#000000" }]);
    const r = readDST(writeDST(d));
    assert.deepEqual(r.out.at(-1).slice(0, 2), [dx, ((dx * 7) % 121) + 0]);
  }
});

// ---------- PES / PEC ----------
function readPES(buf) {
  assert.equal(Buffer.from(buf.subarray(0, 8)).toString("latin1"), "#PES0060");
  const pec = buf[8] | (buf[9] << 8) | (buf[10] << 16) | (buf[11] << 24);
  assert.equal(Buffer.from(buf.subarray(pec, pec + 3)).toString("latin1"), "LA:");
  const nColors = buf[pec + 48] + 1;
  const colors = [...buf.subarray(pec + 49, pec + 49 + nColors)];
  const block = pec + 512;
  const thumb = buf[block + 2] | (buf[block + 3] << 8) | (buf[block + 4] << 16);
  let i = block + 20, x = 0, y = 0;
  const out = [];
  let changes = 0;
  const val = () => {
    const b = buf[i];
    if (b & 0x80) { const v = ((b & 0x0f) << 8) | buf[i + 1]; const flags = b & 0x70; i += 2; return { v: v & 0x800 ? v - 0x1000 : v, flags }; }
    i += 1; return { v: b & 0x40 ? b - 0x80 : b, flags: 0 };
  };
  for (;;) {
    if (buf[i] === 0xff) { i++; break; }
    if (buf[i] === 0xfe && buf[i + 1] === 0xb0) { i += 3; changes++; continue; }
    const a = val(), b = val();
    x += a.v; y += b.v;
    out.push([x, y, a.flags & 0x30 ? CMD.JUMP : CMD.STITCH, a.flags]);
  }
  return { colors, changes, out, thumbAt: block + thumb, end: i, nColors };
}

test("PES: version 6 header, PEC palette, stitch block and thumbnails", () => {
  const buf = writePES(design, { label: "TEST" });
  const r = readPES(buf);
  assert.equal(r.nColors, 3);
  assert.deepEqual(r.colors, pesThreads(design.colors).pec);
  assert.equal(r.changes, 2);
  assert.equal(r.thumbAt, r.end, "thumbnail offset points just past the stitches");
  assert.equal(buf.length, r.end + 228 * (r.nColors + 1) + 130 + 0x93 * r.nColors, "one 48x38 thumbnail plus one per color, then the v6 RGB addendum");
  assert.deepEqual(stitchesOf(r.out), stitchesOf(expected(design, false)));
  assert.ok(r.out.some((p) => p[3] & 0x20), "trims are flagged on jumps");
  assert.equal(nearestThread([0, 0, 0], PEC_THREADS).name, "Black");
});

// ---------- JEF ----------
test("JEF: header, hoop, colors and stitches", () => {
  const buf = writeJEF(design, { date: new Date(2026, 0, 2, 3, 4, 5) });
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const start = dv.getInt32(0, true), nColors = dv.getInt32(24, true);
  assert.equal(nColors, 3);
  assert.equal(start, 0x74 + 8 * nColors);
  assert.equal(Buffer.from(buf.subarray(8, 22)).toString("latin1"), "20260102030405");
  assert.equal(dv.getInt32(32, true), 0, "a 100 x 55 mm design fits the 110x110 hoop");
  let i = start, x = 0, y = 0;
  const out = [];
  for (;;) {
    if (buf[i] === 0x80) {
      const c = buf[i + 1];
      if (c === 0x10) break;
      if (c === 0x02) { x += dv.getInt8(i + 2); y += dv.getInt8(i + 3); out.push([x, y, CMD.JUMP]); }
      i += 4; continue;
    }
    x += dv.getInt8(i); y += dv.getInt8(i + 1); out.push([x, y, CMD.STITCH]); i += 2;
  }
  assert.equal(i + 2, buf.length);
  assert.deepEqual(stitchesOf(out), stitchesOf(expected(design, true)));
});

// ---------- EXP ----------
test("EXP: signed byte pairs with jump and color codes", () => {
  const buf = writeEXP(design);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let i = 0, x = 0, y = 0, colors = 0;
  const out = [];
  while (i < buf.length) {
    if (buf[i] === 0x80) {
      if (buf[i + 1] === 0x01) colors++;
      if (buf[i + 1] === 0x04) { x += dv.getInt8(i + 2); y += dv.getInt8(i + 3); out.push([x, y, CMD.JUMP]); }
      i += 4; continue;
    }
    x += dv.getInt8(i); y += dv.getInt8(i + 1); out.push([x, y, CMD.STITCH]); i += 2;
  }
  assert.equal(colors, 2);
  assert.deepEqual(stitchesOf(out), stitchesOf(expected(design, true)));
});

test("ZIP: store-only archive with correct CRCs", () => {
  const a = new Uint8Array([1, 2, 3]), b = new TextEncoder().encode("hello");
  const z = zip([{ name: "a.dst", data: a }, { name: "b.txt", data: b }]);
  const dv = new DataView(z.buffer);
  assert.equal(dv.getUint32(0, true), 0x04034b50);
  assert.equal(dv.getUint32(14, true), crc32(a));
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const eocd = z.length - 22;
  assert.equal(dv.getUint32(eocd, true), 0x06054b50);
  assert.equal(dv.getUint16(eocd + 10, true), 2);
});

// ---------- the app ----------
let playwright = null;
try { playwright = createRequire(import.meta.url)("playwright"); } catch { /* optional */ }
let server;
after(() => server?.close?.());

test("app: builds, digitizes a sample in a worker, downloads all formats", { skip: !playwright && "Playwright not installed" }, async () => {
  const site = mkdtempSync(join(tmpdir(), "threadmark-site-"));
  execFileSync(process.execPath, [join(ROOT, "scripts", "build-web.mjs"), site], { stdio: "pipe" });
  for (const f of ["index.html", "app.js", "engine.js", "formats.js", "worker.js", "samples.js", "sw.js", "manifest.webmanifest", "icons/icon-180.png"]) assert.ok(existsSync(join(site, "stitch", f)), f);
  assert.doesNotMatch(readFileSync(join(site, "stitch", "sw.js"), "utf8"), /__VERSION__|__PRECACHE__/);
  const { serve } = await import("../scripts/serve.mjs");
  server = await serve(site, 0); // any free port: test files run in parallel
  const browser = await playwright.chromium.launch();
  try {
    for (const colorScheme of ["light", "dark"]) {
      const ctx = await browser.newContext({ ...playwright.devices["iPhone 13"], colorScheme, deviceScaleFactor: 1, acceptDownloads: true });
      const page = await ctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
      await page.goto(`http://127.0.0.1:${server.address().port}/stitch/`);
      await page.getByRole("button", { name: "Team lettering" }).click();
      await page.waitForFunction(() => window.__threadmark?.state.design, null, { timeout: 60000 });
      assert.ok(page.workers().some((w) => w.url().endsWith("/worker.js")), "digitizing runs in a worker");
      assert.match(await page.textContent("#stats"), /Stitches/);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.equal(overflow, 0, `${colorScheme}: scrolls sideways`);
      const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#dlAll")]);
      assert.equal(dl.suggestedFilename(), "script_embroidery.zip");
      const z = readFileSync(await dl.path());
      for (const ext of [".dst", ".pes", ".jef", ".exp", "_threads.txt", "_project.json"]) assert.ok(z.includes(Buffer.from("script" + ext)), ext);
      assert.deepEqual(errors, []);
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
});
