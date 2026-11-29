// Threadmark fuzzing helpers: synthetic test images and machine-safety
// invariants for a digitized design. Used by stitch-fuzz.test.js.
import { CMD, DEFAULTS, FABRICS } from "../stitch/engine.js";

// ---------- images ----------
// A canvas-free RGBA image with 2x2 supersampled (anti-aliased) shapes.
// `paint(x, y)` returns [r, g, b, a] (a 0..255) or null for the background.
export function raster(W, H, bg, paint, ss = 2) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = 0; j < ss; j++) for (let i = 0; i < ss; i++) {
      const c = paint(x + (i + 0.5) / ss, y + (j + 0.5) / ss) ?? bg;
      const al = c[3] ?? 255;
      r += c[0] * al; g += c[1] * al; b += c[2] * al; a += al;
    }
    const o = (y * W + x) * 4;
    if (a > 0) { data[o] = r / a; data[o + 1] = g / a; data[o + 2] = b / a; }
    data[o + 3] = a / (ss * ss);
  }
  return { width: W, height: H, data };
}

const WHITE = [255, 255, 255, 255], CLEAR = [0, 0, 0, 0];
const RAINBOW = [[228, 3, 3], [255, 140, 0], [255, 237, 0], [0, 128, 38], [0, 77, 255], [117, 7, 135], [240, 120, 190], [30, 30, 30]];

// Seeded RNG (mulberry32).
export function rand(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// Smooth value noise in 0..1.
function valueNoise(W, H, cells, seed) {
  const r = rand(seed), gw = cells + 2, gh = Math.ceil((cells * H) / W) + 2;
  const g = Float64Array.from({ length: gw * gh }, () => r());
  return (x, y) => {
    const u = (x / W) * cells, v = (y / W) * cells, i = Math.floor(u), j = Math.floor(v), fu = u - i, fv = v - j;
    const s = (t) => t * t * (3 - 2 * t), a = s(fu), b = s(fv);
    const at = (p, q) => g[Math.min(gh - 1, q) * gw + Math.min(gw - 1, p)];
    return (at(i, j) * (1 - a) + at(i + 1, j) * a) * (1 - b) + (at(i, j + 1) * (1 - a) + at(i + 1, j + 1) * a) * b;
  };
}

// Every image generator: name -> () => image. Sizes are kept moderate so the
// default fuzz run stays quick; `huge*` and `tall/wide` stress the limits.
export const IMAGES = {
  logo: () => raster(400, 300, WHITE, (x, y) => {
    if (Math.hypot(x - 130, y - 150) < 100) return Math.hypot(x - 110, y - 130) < 25 ? null : [200, 30, 45];
    if (x > 250 && x < 380 && y > 60 && y < 90) return [30, 60, 170];
    if (Math.abs(Math.hypot(x - 315, y - 190) - 60) < 12) return [40, 150, 70];
    return null;
  }),
  rings: () => raster(300, 300, WHITE, (x, y) => {
    const d = Math.hypot(x - 150, y - 150);
    for (const [r, w] of [[140, 6], [110, 3], [80, 12], [50, 1.5], [25, 20]]) if (Math.abs(d - r) < w / 2) return [20, 40, 120];
    return null;
  }),
  rainbow: () => raster(400, 220, WHITE, (x, y) => {
    const d = Math.hypot(x - 200, y - 210);
    if (y > 210 || d < 80 || d > 200) return null;
    return RAINBOW[Math.min(RAINBOW.length - 1, Math.floor((d - 80) / 15))];
  }),
  checker: () => raster(240, 240, WHITE, (x, y) => ((Math.floor(x / 20) + Math.floor(y / 20)) % 2 ? [10, 10, 10] : [230, 40, 40]), 1),
  checkerFine: () => raster(200, 200, WHITE, (x, y) => ((Math.floor(x / 3) + Math.floor(y / 3)) % 2 ? [10, 10, 10] : null), 1),
  lineArt: () => raster(400, 400, WHITE, (x, y) => {
    for (let k = 0; k < 8; k++) { const a = (k * Math.PI) / 8, c = Math.cos(a), s = Math.sin(a); if (Math.abs((x - 200) * s - (y - 200) * c) < 1 && Math.hypot(x - 200, y - 200) < 180) return [0, 0, 0]; }
    if (Math.abs(Math.hypot(x - 200, y - 200) - 185) < 1.2) return [0, 0, 0];
    return null;
  }),
  hairline: () => raster(500, 300, WHITE, (x, y) => (Math.abs(y - 150 - 40 * Math.sin(x / 40)) < 0.4 && x > 20 && x < 480 ? [0, 0, 0] : null)),
  thinWide: () => raster(1000, 200, WHITE, (x, y) => {
    if (y > 20 && y < 24 && x > 10 && x < 990) return [0, 90, 200]; // long thin bar
    if (y > 60 && y < 180 && x > 10 && x < 990) return [200, 120, 0]; // very wide block
    if (x > 495 && x < 498 && y > 30 && y < 55) return [0, 0, 0]; // short tick
    return null;
  }),
  specks: () => { const r = rand(7); const pts = Array.from({ length: 300 }, () => [r() * 600, r() * 400]); return raster(600, 400, WHITE, (x, y) => (pts.some(([px, py]) => Math.abs(px - x) < 0.6 && Math.abs(py - y) < 0.6) ? [0, 0, 0] : null), 1); },
  dots: () => { const r = rand(11); const pts = Array.from({ length: 120 }, () => [10 + r() * 380, 10 + r() * 280, 1 + r() * 6]); return raster(400, 300, WHITE, (x, y) => (pts.some(([px, py, pr]) => Math.hypot(px - x, py - y) < pr) ? [180, 20, 120] : null)); },
  singlePixel: () => raster(500, 500, WHITE, (x, y) => (Math.floor(x) === 250 && Math.floor(y) === 250 ? [0, 0, 0] : null), 1),
  detailPixel: () => raster(500, 500, WHITE, (x, y) => (Math.hypot(x - 200, y - 250) < 150 ? [30, 90, 30] : Math.floor(x) === 450 && Math.floor(y) === 250 ? [0, 0, 0] : null), 1),
  allWhite: () => raster(200, 200, WHITE, () => null, 1),
  allTransparent: () => raster(200, 200, CLEAR, () => null, 1),
  transparentLogo: () => raster(300, 300, CLEAR, (x, y) => {
    const d = Math.hypot(x - 150, y - 150);
    if (d < 120) return d < 60 ? [250, 200, 30, 255] : [20, 20, 160, 255];
    if (d < 140) return [20, 20, 160, Math.round(255 * (140 - d) / 20)]; // soft glow
    return null;
  }),
  semiTransparent: () => raster(200, 200, CLEAR, (x, y) => [200, 0, 0, Math.round((x / 200) * 255)], 1),
  gradient: () => raster(300, 200, WHITE, (x) => [Math.round(240 - x * 0.6), Math.round(200 - x * 0.5), Math.round(50 + x * 0.3)], 1),
  radialGradient: () => raster(300, 300, WHITE, (x, y) => { const d = Math.hypot(x - 150, y - 150); if (d > 140) return null; const t = d / 140; return [Math.round(250 - 200 * t), Math.round(80 + 100 * t), Math.round(40 + 180 * t)]; }, 1),
  photo: () => {
    const n1 = valueNoise(320, 240, 6, 3), n2 = valueNoise(320, 240, 20, 4), r = rand(5);
    return raster(320, 240, WHITE, (x, y) => { const a = n1(x, y), b = n2(x, y); return [Math.round(255 * a), Math.round(255 * (0.6 * b + 0.4 * a)), Math.round(255 * (1 - a) * 0.8 + 40 * r())]; }, 1);
  },
  noise: () => { const r = rand(9); return raster(200, 150, WHITE, () => [Math.round(r() * 255), Math.round(r() * 255), Math.round(r() * 255)], 1); },
  tiny16: () => raster(16, 16, WHITE, (x, y) => (Math.hypot(x - 8, y - 8) < 6 ? [200, 0, 0] : null)),
  tiny3: () => raster(3, 3, WHITE, (x, y) => (Math.floor(x) === 1 && Math.floor(y) === 1 ? [0, 0, 200] : null), 1),
  onePixel: () => raster(1, 1, WHITE, () => [10, 200, 10], 1),
  wideStrip: () => raster(2000, 12, WHITE, (x, y) => (y > 3 && y < 9 && x > 5 && x < 1995 ? [120, 0, 0] : null), 1),
  tallStrip: () => raster(12, 2000, WHITE, (x, y) => (x > 3 && x < 9 && y > 5 && y < 1995 ? [0, 0, 120] : null), 1),
  huge: () => raster(4000, 3000, WHITE, (x, y) => {
    const d = Math.hypot(x - 2000, y - 1500);
    if (d < 1300) return d < 500 ? [240, 200, 40] : [20, 60, 140];
    return null;
  }, 1),
  // Satin shapes arranged so the layering rules form a cycle: a disc
  // enclosed by a thin ring (on top of it), a bar crossing the ring (fills
  // under satins) that is larger than the ring (larger below smaller).
  layerCycle: () => raster(600, 400, WHITE, (x, y) => {
    const d = Math.hypot(x - 200, y - 200);
    if (Math.hypot(x - 450, y - 200) < 9) return [250, 210, 40]; // a detail on the bar
    if (Math.hypot(x - 160, y - 160) < 9) return [250, 210, 40]; // and one on the disc
    if (Math.abs(y - 200) < 15 && x > 260 && x < 590) return [30, 60, 170]; // bar into the disc
    if (d < 100) return [200, 30, 45];
    if (d < 108) return [40, 150, 70];
    return null;
  }),
};

// ---------- invariants ----------
const isNum = Number.isFinite;

// Design-reference mask from the source image (independent of the engine):
// opaque pixels, minus the border-connected (or, with removeHoles, every)
// pixel of the dominant border color. Returns a distance map in source px.
function referenceDistance(image, opts) {
  const { width: W, height: H, data } = image;
  const k = Math.max(1, Math.ceil(Math.max(W, H) / 700)); // work on a reduced grid
  const w = Math.ceil(W / k), h = Math.ceil(H / k);
  const m = new Uint8Array(w * h);
  const at = (x, y) => (Math.min(H - 1, y * k + (k >> 1)) * W + Math.min(W - 1, x * k + (k >> 1))) * 4;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) m[y * w + x] = data[at(x, y) + 3] >= 64 ? 1 : 0;
  if (opts.removeBackground) {
    const counts = new Map(); let n = 0;
    const take = (x, y) => { const o = at(x, y); if (data[o + 3] < 128) return; const key = (data[o] >> 4) << 8 | (data[o + 1] >> 4) << 4 | data[o + 2] >> 4; counts.set(key, (counts.get(key) ?? 0) + 1); n++; };
    for (let x = 0; x < w; x++) { take(x, 0); take(x, h - 1); }
    for (let y = 0; y < h; y++) { take(0, y); take(w - 1, y); }
    let bk = -1, bn = 0; for (const [key, c] of counts) if (c > bn) { bn = c; bk = key; }
    // As the engine: a mostly transparent border means alpha alone decides.
    if (n > (w + h) * 1.02 && bn / n > 0.5) {
      const isBg = (i) => { const o = at(i % w, Math.floor(i / w)); const key = (data[o] >> 4) << 8 | (data[o + 1] >> 4) << 4 | data[o + 2] >> 4; return m[i] && key === bk; };
      if (opts.removeHoles) { for (let i = 0; i < w * h; i++) if (isBg(i)) m[i] = 0; } else {
        const st = [];
        const seed = (i) => { if (isBg(i)) { m[i] = 0; st.push(i); } };
        for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
        for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
        while (st.length) { const i = st.pop(), x = i % w; if (x > 0) seed(i - 1); if (x < w - 1) seed(i + 1); if (i >= w) seed(i - w); if (i < w * (h - 1)) seed(i + w); }
      }
    }
  }
  // Chamfer distance to the nearest design pixel (in reduced px).
  const d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = m[i] ? 0 : 1e9;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; let v = d[i]; if (x) v = Math.min(v, d[i - 1] + 1); if (y) v = Math.min(v, d[i - w] + 1); if (x && y) v = Math.min(v, d[i - w - 1] + 1.414); if (y && x < w - 1) v = Math.min(v, d[i - w + 1] + 1.414); d[i] = v; }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) { const i = y * w + x; let v = d[i]; if (x < w - 1) v = Math.min(v, d[i + 1] + 1); if (y < h - 1) v = Math.min(v, d[i + w] + 1); if (x < w - 1 && y < h - 1) v = Math.min(v, d[i + w + 1] + 1.414); if (y < h - 1 && x) v = Math.min(v, d[i + w - 1] + 1.414); d[i] = v; }
  return { d, w, h, k };
}

// Checks every machine-safety and consistency rule. Returns { problems, notes }.
// Problems are rule violations; notes are noteworthy but legal (e.g. a
// stitch over 8 mm).
export function checkDesign(design, image, options = {}) {
  const o = { ...DEFAULTS, ...(FABRICS[options.fabric ?? DEFAULTS.fabric] ?? {}), ...options };
  const problems = [], notes = [];
  const bad = (msg) => { if (problems.length < 40) problems.push(msg); };
  const { ops, colors, stats, bounds } = design;
  if (!Array.isArray(ops) || !ops.length) { bad("no ops"); return { problems, notes }; }

  // Coordinates and color indices.
  ops.forEach((op, i) => {
    if (op.length !== 4 || !isNum(op[1]) || !isNum(op[2])) bad(`op ${i}: non-finite coordinates ${JSON.stringify(op)}`);
    if (!Number.isInteger(op[3]) || op[3] < 0 || op[3] >= colors.length) bad(`op ${i}: color index ${op[3]} of ${colors.length}`);
    if (![CMD.STITCH, CMD.JUMP, CMD.TRIM, CMD.COLOR, CMD.END].includes(op[0])) bad(`op ${i}: unknown command ${op[0]}`);
  });

  // Ending.
  if (ops.at(-1)[0] !== CMD.END) bad("design does not end with END");
  if (ops.filter((op) => op[0] === CMD.END).length !== 1) bad("END appears more than once");
  if (o.returnToOrigin) {
    const j = ops.at(-2);
    if (!j || j[0] !== CMD.JUMP || j[1] !== 0 || j[2] !== 0) bad("returnToOrigin: no JUMP to 0,0 before END");
  }

  // Needle-path rules.
  let pen = null, prevCmd = null, longest = 0, over8 = 0;
  let colorCount = 0, curColor = ops[0][3];
  const stitchesPer = new Array(colors.length).fill(0);
  for (let i = 0; i < ops.length; i++) {
    const [cmd, x, y, ci] = ops[i];
    if (cmd === CMD.STITCH) {
      stitchesPer[ci] = (stitchesPer[ci] ?? 0) + 1;
      if (ci !== curColor) bad(`op ${i}: stitch in color ${ci} without a color change (current ${curColor})`);
      if (pen) {
        const d = Math.hypot(x - pen[0], y - pen[1]);
        if (d > longest) longest = d;
        if (d > 12.1) bad(`op ${i}: stitch ${d.toFixed(2)} mm > 12.1 mm`);
        else if (d > 8) { over8++; if (over8 <= 3) notes.push(`op ${i}: stitch ${d.toFixed(2)} mm (color ${ci}, ${colors[ci]?.kind})`); }
        const next = ops[i + 1]?.[0];
        if (d < 0.3 && next === CMD.STITCH) bad(`op ${i}: ${d.toFixed(2)} mm stitch inside a run`);
      } else bad(`op ${i}: stitch before any jump (needle position unknown)`);
      pen = [x, y];
    } else if (cmd === CMD.JUMP) {
      if (pen && prevCmd !== CMD.TRIM && prevCmd !== CMD.COLOR && prevCmd !== CMD.JUMP) {
        const d = Math.hypot(x - pen[0], y - pen[1]);
        // Connectors up to 2 mm are left untrimmed, as professional files do.
        if (d > 2.05) bad(`op ${i}: jump of ${d.toFixed(2)} mm without a trim (thread drags)`);
      }
      pen = [x, y];
    } else if (cmd === CMD.TRIM) {
      const next = ops[i + 1]?.[0];
      if (next !== CMD.JUMP && next !== CMD.COLOR) bad(`op ${i}: trim followed by ${next}`);
      if (o.ties) {
        // A tie-off: the last needle points go back and forth at the trim point.
        const prev = ops.slice(Math.max(0, i - 4), i);
        const sewnBefore = ops.slice(0, i).some((p) => p[0] === CMD.STITCH);
        const tied = prev.length === 4 && prev.every((p) => p[0] === CMD.STITCH) && Math.hypot(prev[3][1] - prev[1][1], prev[3][2] - prev[1][2]) < 0.15 && Math.hypot(prev[2][1] - prev[0][1], prev[2][2] - prev[0][2]) < 0.15;
        const afterSewing = ops.slice(0, i).reverse().find((p) => p[0] !== CMD.TRIM)?.[0] === CMD.STITCH;
        if (sewnBefore && afterSewing && !tied) bad(`op ${i}: trim without a tie-off`);
        if (!afterSewing) notes.push(`op ${i}: trim with nothing sewn since the last trim/jump`);
      }
    } else if (cmd === CMD.COLOR) {
      colorCount++;
      if (ci !== curColor + 1) bad(`op ${i}: color change to ${ci} after ${curColor}`);
      curColor = ci;
      if (prevCmd !== CMD.TRIM) bad(`op ${i}: color change without a trim before it`);
    }
    // First needle point after a jump: tie-in (when ties are on).
    if (cmd === CMD.JUMP && o.ties && ops[i + 1]?.[0] === CMD.STITCH && i < ops.length - 2) {
      const a = ops[i + 1], b = ops[i + 2];
      if (b?.[0] === CMD.STITCH) {
        const d1 = Math.hypot(a[1] - x, a[2] - y);
        if (d1 > 1.2) bad(`op ${i}: first stitch after a jump is ${d1.toFixed(2)} mm (no tie-in)`);
      }
    }
    prevCmd = cmd;
  }
  if (colorCount !== colors.length - 1) bad(`${colorCount} color changes for ${colors.length} colors`);
  stitchesPer.forEach((n, ci) => { if (!n) bad(`color ${ci} (${colors[ci]?.kind}) has no stitches (an empty machine stop)`); });

  // Stats and bounds agree with the ops.
  const st = ops.filter((op) => op[0] === CMD.STITCH);
  if (stats.stitches !== st.length) bad(`stats.stitches ${stats.stitches} != ${st.length}`);
  if (stats.trims !== ops.filter((op) => op[0] === CMD.TRIM).length) bad("stats.trims mismatch");
  if (stats.jumps !== ops.filter((op) => op[0] === CMD.JUMP).length) bad("stats.jumps mismatch");
  if (stats.stops !== colors.length) bad("stats.stops mismatch");
  colors.forEach((c, i) => { if (c.stitches !== stitchesPer[i]) bad(`colors[${i}].stitches ${c.stitches} != ${stitchesPer[i]}`); if (!/^#[0-9a-f]{6}$/.test(c.hex)) bad(`colors[${i}].hex ${c.hex}`); });
  if (st.length) {
    const b = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
    for (const p of st) { b.minX = Math.min(b.minX, p[1]); b.maxX = Math.max(b.maxX, p[1]); b.minY = Math.min(b.minY, p[2]); b.maxY = Math.max(b.maxY, p[2]); }
    for (const k of Object.keys(b)) if (Math.abs(b[k] - bounds[k]) > 1e-9) bad(`bounds.${k} ${bounds[k]} != ${b[k]}`);
    if (Math.abs(b.minX + b.maxX) > 0.25 || Math.abs(b.minY + b.maxY) > 0.25) bad(`not centered: x ${b.minX}..${b.maxX}, y ${b.minY}..${b.maxY}`);
    if (Math.abs(design.widthMM - (b.maxX - b.minX)) > 0.11) bad("widthMM disagrees with bounds");
    // Size: within the requested width (the basting box and knockdown sit
    // outside the design on purpose).
    const asked = Math.max(10, Math.min(400, o.widthMM));
    const extra = (o.baste ? 10.5 : 0) + (o.knockdown ? 6.5 : 0) + 1.2; // knockdown: 3 mm each side
    if (design.widthMM > asked + extra) bad(`width ${design.widthMM} mm for ${asked} mm asked`);
    if (design.heightMM > 400 + extra) bad(`height ${design.heightMM} mm: larger than any hoop`);
  }

  // Stitches stay on the design; no travel across bare fabric.
  if (image && design.source && st.length) {
    const ref = referenceDistance(image, o);
    const { crop, widthMM, offsetX, offsetY } = design.source;
    const k = crop.w / widthMM; // source px per mm
    const pxMM = 1 / k;
    const pixTol = 1.5 * pxMM * ref.k; // the reference is only as sharp as the source pixels
    const tol = 0.6 + Math.max(0, o.pullComp) + pixTol;
    const nest = Math.max(0, o.nestMax);
    const distMM = (x, y) => {
      const sx = (x - offsetX) * k + crop.x, sy = (y - offsetY) * k + crop.y;
      const rx = Math.floor(sx / ref.k), ry = Math.floor(sy / ref.k);
      if (rx < 0 || ry < 0 || rx >= ref.w || ry >= ref.h) {
        const cx = Math.max(0, Math.min(ref.w - 1, rx)), cy = Math.max(0, Math.min(ref.h - 1, ry));
        return (ref.d[cy * ref.w + cx] + Math.hypot(rx - cx, ry - cy)) * ref.k * pxMM;
      }
      return ref.d[ry * ref.w + rx] * ref.k * pxMM;
    };
    // How far each kind of stitching may sit from the artwork: design
    // stitches on it (a nested move may cut across up to nestMax); the
    // knockdown 2 mm past it; patch stitches within margin + border.
    const allowOff = (kind) => (kind === "baste" ? Infinity : kind === "knockdown" ? 3 + 3.5 + pixTol /* 3 mm margin; also covers small bare holes inside the design */ : kind === "design" ? tol + nest / 2 : o.patchMargin + o.patchBorder + 2.6 + pixTol);
    let farthest = 0, farAt = -1, bareRuns = 0, worstBare = 0, worstAt = -1;
    let bare = 0; // length of the current stretch of thread over bare fabric
    pen = null;
    for (let i = 0; i < ops.length; i++) {
      const [cmd, x, y, ci] = ops[i];
      const kind = colors[ci]?.kind;
      const lim = allowOff(kind);
      if (cmd === CMD.STITCH && lim !== Infinity) {
        const dd = distMM(x, y);
        if (dd > lim && dd - lim > farthest) { farthest = dd - lim; farAt = i; }
        if (pen && kind === "design") {
          // Stretches of thread over bare fabric, across consecutive stitches
          // (a hidden travel run is many short stitches).
          const L = Math.hypot(x - pen[0], y - pen[1]), n = Math.max(1, Math.ceil(L / 0.1));
          for (let s = 1; s <= n; s++) {
            const px = pen[0] + ((x - pen[0]) * s) / n, py = pen[1] + ((y - pen[1]) * s) / n;
            if (distMM(px, py) > tol) {
              bare += L / n;
              if (bare > nest + 0.6 && bare - L / n <= nest + 0.6) bareRuns++;
              if (bare > worstBare) { worstBare = bare; worstAt = i; }
            } else bare = 0;
          }
        } else bare = 0;
      } else if (cmd !== CMD.STITCH) bare = 0;
      if (cmd === CMD.STITCH || cmd === CMD.JUMP) pen = [x, y];
    }
    if (farthest > 0.5) bad(`a stitch lies ${farthest.toFixed(2)} mm beyond the allowed distance from the artwork (op ${farAt}, ${colors[ops[farAt][3]].kind})`);
    else if (farthest > 0) notes.push(`stitches up to ${farthest.toFixed(2)} mm past tolerance`);
    if (bareRuns) bad(`${bareRuns} stretch(es) of thread over bare fabric longer than ${(nest + 0.6).toFixed(1)} mm; worst ${worstBare.toFixed(2)} mm ending at op ${worstAt}`);
    else if (worstBare > 0) notes.push(`longest thread over bare fabric ${worstBare.toFixed(2)} mm`);
  }
  notes.push(`longest stitch ${longest.toFixed(2)} mm${over8 ? `, ${over8} over 8 mm` : ""}`);
  return { problems, notes };
}

// Same input, same file.
export function sameDesign(a, b) {
  if (a.ops.length !== b.ops.length) return false;
  for (let i = 0; i < a.ops.length; i++) for (let j = 0; j < 4; j++) if (a.ops[i][j] !== b.ops[i][j]) return false;
  return JSON.stringify(a.colors) === JSON.stringify(b.colors);
}
