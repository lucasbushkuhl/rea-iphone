// Image-to-embroidery engine (pure, no DOM; runs in a Web Worker or Node).
//
// Pipeline:
//   1. Find the design: transparent pixels and a plain border-connected
//      background are left out; the design is cropped to what remains.
//   2. Resample to a working grid (0.1 mm per pixel for normal sizes).
//   3. Thread colors: k-means in CIE Lab, then similar shades and
//      anti-aliasing blends are merged into their parent colors.
//   4. Clean-up: a 3x3 majority filter and removal of specks too small to
//      stitch, so every region is something a needle can sew.
//   5. Stitch type per shape: a distance transform gives each shape's stroke
//      width. Shapes up to the satin limit (7 mm) are satin, split into
//      sections that each follow the local stroke direction (from a
//      structure tensor), so curves like rings and letters turn smoothly.
//      Wider shapes get a tatami fill at the angle that needs the fewest
//      sections.
//   6. Underlay first (a crossing tatami lattice under fills; an edge run
//      and a zigzag under satins), then the top stitching, with pull
//      compensation.
//   7. Sewing order: colors largest first; within a color, nearest shape
//      next. Short moves are nested as small run stitches; longer ones get
//      a tie-off, a trim, a jump and a tie-in (the "tie/trim/tie" transit).
//
// Units: the result is in millimeters, origin at the design center, +y down.

export const DEFAULTS = Object.freeze({
  widthMM: 100,
  colors: 0,               // 0 = automatic
  needles: 0,              // needles on the machine (0 = no limit): the file uses at most this many threads
  maxAutoColors: 10,
  removeBackground: true,
  removeHoles: true,       // background color enclosed by the design (letter counters) is left out too
  fabric: "twill",
  fillSpacing: 0.22,       // mm between tatami rows (measured on professional twill/denim files)
  fillStitch: 4.0,         // mm tatami stitch length
  satinSpacing: 0.4,       // mm between needle points on the same side of a satin
  satinMaxWidth: 7,        // mm: shapes up to this stroke width are satin
  satinMaxStitch: 7.5,     // mm: longer satin strokes are split
  satinMinWidth: 1.0,      // mm: narrower satin strokes are widened to this
  runMaxWidth: 0.9,        // mm: thinner lines are sewn as a running stitch along their center
  runStitch: 1.2,          // mm per running stitch on line art
  underlay: true,
  underlaySpacing: 1.8,    // mm between tatami underlay rows
  underlayStitch: 4.5,     // mm tatami underlay stitch length
  pullComp: 0.15,          // mm added to each end of fill rows and satin strokes
  underlap: 1.0,           // mm a lower layer extends under the shapes sewn on top of it
  layerUnder: 40,          // mm²: smaller details sit on an uncut background (no hole)
  blend: true,             // shaded areas become two overlapping fills with graded density
  fillStyle: "auto",       // auto | tatami | flow | contour | radial | gradient (auto: picked per shape)
  fillPattern: "auto",     // auto | tatami | random | lines | zigzag | diamond (auto: random on flowing fills, tatami elsewhere)
  fillAngle: -1,           // degrees for straight fills; -1 = picked per shape
  feather: true,           // feathered (fur-like) edges where two shaded fills meet
  ties: true,
  tieLength: 0.7,          // mm per tie stitch
  nestMax: 3,              // mm: shorter moves between shapes are sewn, not trimmed
  jumpMax: 2,              // mm: shorter moves over bare fabric are a plain jump, not a trim (Wilcom: connectors under ~3 mm don't show; many machines won't trim them)
  nestStitch: 1.5,         // mm per nested stitch
  branchMax: 35,           // mm: moves hidden under later stitching travel (as a run) instead of trimming
  minArea: 0.8,            // mm²: smaller specks are absorbed by their neighbors
  centerOut: false,        // caps: sew from the center outward
  bean: false,             // line art as bean (triple) stitch
  baste: false,            // a long-stitch box around the design, sewn first
  returnToOrigin: true,    // end at the design center, as professional files do
  knockdown: false,        // pile fabrics: a light lattice under the whole design, 2 mm past its edge
  knockdownColor: null,    // [r,g,b] thread for the knockdown (usually the fabric color)
  patch: false,            // patch: placement line first, satin border last
  patchMargin: 4,          // mm from the design to the border's inner edge (Embrilliance: whitespace about the edge width)
  applique: false,         // large flat areas become fabric: placement, tack-down, satin cover
  appliqueMinArea: 600,    // mm²: fills at least this big become applique
  appliqueCover: 3,        // mm satin cover over the fabric's raw edge
  stipple: false,          // background stipple (quilting meander) around the design, sewn last
  stippleSpacing: 3,       // mm between meander lines
  stippleMargin: 10,       // mm the stipple area extends past the design
  stippleGap: 2,           // mm clear gap between the design and the stipple
  patchBorder: 4.2,        // mm border width (Embrilliance: the standard patch edge is 4.2 mm, 3/16")
  cutLine: false,          // patch: a 2 mm run outside the border, sewn last, to cut along
  typeByColor: null,       // [[r, g, b, "run" | "satin" | "fill"], ...]: force the stitch type of shapes in (nearest to) these colors
});

// Settings per material. Sources: three professional Wilcom files measured
// stitch by stitch (twill patches and a denim jacket back: 0.20 mm fill rows,
// 4.0 mm tatami, 0.4 mm satin, 1.8 mm/4.5 mm crossing underlay), the
// Embrilliance manual (satin 0.4-0.5 mm, 0.5 pushes less; topping and
// knockdown stitches on pile; bean outlines and more compensation on nap;
// caps sewn center-out; looser fabrics need less density) and Wilcom's auto
// fabric notes (denim: minimal pull, longer stitches; knits and fleece: more
// pull compensation and underlay, looser density).
export const FABRICS = Object.freeze({
  twill: { label: "Twill / denim / canvas (patches, jackets)", fillSpacing: 0.22, fillStitch: 4.0, satinSpacing: 0.4, pullComp: 0.15, underlaySpacing: 1.8, nestMax: 3, knockdown: false, centerOut: false,
    tip: "Medium cut-away or heavy tear-away. 75/11 sharp needle, 40 wt thread." },
  woven: { label: "Woven shirt / poplin / bag", fillSpacing: 0.28, fillStitch: 3.5, satinSpacing: 0.42, pullComp: 0.2, underlaySpacing: 1.8, nestMax: 3, knockdown: false, centerOut: false,
    tip: "Tear-away or light cut-away. 75/11 sharp needle." },
  cap: { label: "Cap / hat", fillSpacing: 0.26, fillStitch: 3.5, satinSpacing: 0.4, pullComp: 0.25, underlaySpacing: 1.6, nestMax: 2, knockdown: false, centerOut: true, satinMinWidth: 1.5,
    tip: "Cap backing (tear-away). Sewn from the center out so the front stays flat in the cap frame." },
  pique: { label: "Piqué polo", fillSpacing: 0.3, fillStitch: 3.5, satinSpacing: 0.45, pullComp: 0.3, underlaySpacing: 1.5, nestMax: 2, knockdown: false, centerOut: false,
    tip: "No-show mesh or medium cut-away; water-soluble topping for small text. 75/11 ballpoint needle." },
  knit: { label: "Knit T-shirt / jersey", fillSpacing: 0.34, fillStitch: 3.5, satinSpacing: 0.45, pullComp: 0.35, underlaySpacing: 1.5, nestMax: 2, knockdown: false, centerOut: false, baste: true,
    tip: "Cut-away (never tear-away on knits). 75/11 ballpoint needle. Keep large solid fills to a minimum." },
  home: { label: "Home / soft (Embrilliance default density)", fillSpacing: 0.45, fillStitch: 3.5, satinSpacing: 0.45, pullComp: 0.2, underlaySpacing: 2.0, nestMax: 3, knockdown: false, centerOut: false,
    tip: "Softer, lighter stitching (0.45 mm rows, about half the stitches of production twill work). Medium cut-away or tear-away." },
  sweatshirt: { label: "Sweatshirt / hoodie", fillSpacing: 0.34, fillStitch: 3.5, satinSpacing: 0.45, pullComp: 0.35, underlaySpacing: 1.5, nestMax: 2, knockdown: false, centerOut: false, baste: true,
    tip: "Hooped fusible tear-away plus cut-away; lay the fabric on relaxed, never stretched. Water-soluble topping, basted down. 75/11 ballpoint." },
  fleece: { label: "Polar fleece / minky (pile)", fillSpacing: 0.3, fillStitch: 3.5, satinSpacing: 0.45, pullComp: 0.4, underlaySpacing: 1.4, nestMax: 2, jumpMax: 0, knockdown: true, centerOut: false, bean: true, baste: true,
    tip: "Cut-away plus water-soluble topping. Knockdown in the fabric color keeps the pile under the design." },
  towel: { label: "Towel / terry / velvet (pile)", fillSpacing: 0.26, fillStitch: 3.5, satinSpacing: 0.42, pullComp: 0.4, underlaySpacing: 1.3, nestMax: 2, jumpMax: 0, knockdown: true, centerOut: false, bean: true, baste: true,
    tip: "Tear-away or cut-away plus water-soluble topping. Knockdown stitches flatten the loops so outlines don't sink." },
  leather: { label: "Leather / vinyl", fillSpacing: 0.4, fillStitch: 4.0, satinSpacing: 0.5, pullComp: 0.1, underlaySpacing: 2.5, nestMax: 3, knockdown: false, centerOut: false,
    tip: "Every needle hole is permanent: lighter density, no hand trimming close to the stitching. Cut-away, 75/11 leather or sharp needle." },
});

export const CMD = Object.freeze({ STITCH: 0, JUMP: 1, TRIM: 2, COLOR: 3, END: 4 });
const BG = 255;

// ---------- color ----------
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const LIN = Float64Array.from({ length: 256 }, (_, i) => lin(i));
export function rgbToLab(r, g, b) {
  const R = LIN[r], G = LIN[g], B = LIN[b];
  let x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  let y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  let z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  x = f(x); y = f(y); z = f(z);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
export function labToRgb(L, a, b) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const inv = (t) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const X = inv(fx) * 0.95047, Y = inv(fy), Z = inv(fz) * 1.08883;
  const toS = (c) => { c = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055; return Math.max(0, Math.min(255, Math.round(c * 255))); };
  return [toS(X * 3.2406 - Y * 1.5372 - Z * 0.4986), toS(-X * 0.9689 + Y * 1.8758 + Z * 0.0415), toS(X * 0.0557 - Y * 0.204 + Z * 1.057)];
}
const dE = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
export const hex = ([r, g, b]) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");

// Seeded RNG so the same image always gives the same file.
function rng(seed = 0x9e3779b9) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---------- resampling ----------
// Box-filtered resample of an RGBA rectangle (sx, sy, sw, sh) to (dw, dh).
function resample(img, sx, sy, sw, sh, dw, dh) {
  const out = new Uint8ClampedArray(dw * dh * 4);
  const { width: W, height: H, data } = img;
  const fx = sw / dw, fy = sh / dh;
  const nx = Math.max(1, Math.min(4, Math.ceil(fx))), ny = Math.max(1, Math.min(4, Math.ceil(fy)));
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let j = 0; j < ny; j++) {
        const py = Math.floor(sy + (y + (j + 0.5) / ny) * fy);
        for (let i = 0; i < nx; i++) {
          const px = Math.floor(sx + (x + (i + 0.5) / nx) * fx);
          if (px < 0 || py < 0 || px >= W || py >= H) { n++; continue; } // outside the picture: transparent
          const o = (py * W + px) * 4, al = data[o + 3];
          r += data[o] * al; g += data[o + 1] * al; b += data[o + 2] * al; a += al; n++;
        }
      }
      const o = (y * dw + x) * 4;
      if (a > 0) { out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a; }
      out[o + 3] = a / n;
    }
  }
  return { width: dw, height: dh, data: out };
}

// ---------- background ----------
// The background is the dominant border color, if one color owns most of the
// border; it's removed where it connects to the border (so a white letter
// inside a white-bordered badge stays).
function detectBackground(img) {
  const { width: w, height: h, data } = img;
  const samples = [];
  const take = (x, y) => { const o = (y * w + x) * 4; if (data[o + 3] >= 128) samples.push(rgbToLab(data[o], data[o + 1], data[o + 2])); };
  for (let x = 0; x < w; x++) { take(x, 0); take(x, h - 1); }
  for (let y = 1; y < h - 1; y++) { take(0, y); take(w - 1, y); }
  if (samples.length < (w + h)) return null; // mostly transparent border: alpha does the work
  let best = null, bestN = 0;
  const step = Math.max(1, Math.floor(samples.length / 200));
  for (let i = 0; i < samples.length; i += step) {
    let n = 0;
    for (let j = 0; j < samples.length; j += step) if (dE(samples[i], samples[j]) < 10) n++;
    if (n > bestN) { bestN = n; best = samples[i]; }
  }
  if (bestN / Math.ceil(samples.length / step) < 0.6) return null;
  // Refine: mean of the matching samples.
  const acc = [0, 0, 0]; let n = 0;
  for (const s of samples) if (dE(s, best) < 10) { acc[0] += s[0]; acc[1] += s[1]; acc[2] += s[2]; n++; }
  return acc.map((v) => v / n);
}

// Mask: 1 = design, 0 = left out.
function designMask(img, bgLab, tol = 9, holes = false) {
  const { width: w, height: h, data } = img;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = data[i * 4 + 3] >= 128 ? 1 : 0;
  if (!bgLab) return mask;
  const isBg = (i) => { const o = i * 4; return mask[i] === 1 && dE(rgbToLab(data[o], data[o + 1], data[o + 2]), bgLab) < tol; };
  const stack = [];
  const seed = (i) => { if (isBg(i)) { mask[i] = 0; stack.push(i); } };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
  while (stack.length) {
    const i = stack.pop(), x = i % w, y = (i - x) / w;
    if (x > 0) seed(i - 1);
    if (x < w - 1) seed(i + 1);
    if (y > 0) seed(i - w);
    if (y < h - 1) seed(i + w);
  }
  // Enclosed background (letter counters): only a close match counts, so a
  // cream or off-white part of the design inside it is kept.
  if (holes) for (let i = 0; i < w * h; i++) { const o = i * 4; if (mask[i] && dE(rgbToLab(data[o], data[o + 1], data[o + 2]), bgLab) < Math.min(tol, 4)) mask[i] = 0; }
  return mask;
}

// ---------- palette ----------
function kmeans(points, weights, k, rand, iters = 24) {
  const n = points.length;
  const centers = [points[Math.floor(rand() * n)]];
  const d2 = new Float64Array(n).fill(Infinity);
  while (centers.length < k) {
    let sum = 0;
    const c = centers[centers.length - 1];
    for (let i = 0; i < n; i++) { const d = dE(points[i], c) ** 2; if (d < d2[i]) d2[i] = d; sum += d2[i] * weights[i]; }
    if (sum === 0) break;
    let t = rand() * sum, pick = n - 1;
    for (let i = 0; i < n; i++) { t -= d2[i] * weights[i]; if (t <= 0) { pick = i; break; } }
    centers.push(points[pick]);
  }
  const assign = new Int32Array(n);
  let cs = centers.map((c) => c.slice());
  for (let it = 0; it < iters; it++) {
    const acc = cs.map(() => [0, 0, 0, 0]);
    let moved = 0;
    for (let i = 0; i < n; i++) {
      let bi = 0, bd = Infinity;
      for (let j = 0; j < cs.length; j++) { const d = dE(points[i], cs[j]); if (d < bd) { bd = d; bi = j; } }
      if (assign[i] !== bi) moved++;
      assign[i] = bi;
      const a = acc[bi], w = weights[i];
      a[0] += points[i][0] * w; a[1] += points[i][1] * w; a[2] += points[i][2] * w; a[3] += w;
    }
    cs = acc.map((a, j) => (a[3] ? [a[0] / a[3], a[1] / a[3], a[2] / a[3]] : cs[j]));
    if (moved === 0 && it > 0) break;
  }
  const wsum = new Float64Array(cs.length);
  let sse = 0;
  for (let i = 0; i < n; i++) { wsum[assign[i]] += weights[i]; sse += dE(points[i], cs[assign[i]]) ** 2 * weights[i]; }
  return { centers: cs, weights: Array.from(wsum), sse };
}

// Distance from c to the segment p-q, and where along it (0..1) it falls.
function segDist(c, p, q) {
  const d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
  const L2 = d[0] ** 2 + d[1] ** 2 + d[2] ** 2 || 1;
  const t = ((c[0] - p[0]) * d[0] + (c[1] - p[1]) * d[1] + (c[2] - p[2]) * d[2]) / L2;
  const tt = Math.max(0, Math.min(1, t));
  return { dist: dE(c, [p[0] + d[0] * tt, p[1] + d[1] * tt, p[2] + d[2] * tt]), t };
}

function buildPalette(img, mask, opts) {
  const { width: w, height: h, data } = img;
  // Histogram on 5-bit-per-channel bins; weights are pixel counts.
  const bins = new Map();
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    const o = i * 4, key = ((data[o] >> 3) << 10) | ((data[o + 1] >> 3) << 5) | (data[o + 2] >> 3);
    const b = bins.get(key);
    if (b) { b[0] += data[o]; b[1] += data[o + 1]; b[2] += data[o + 2]; b[3]++; } else bins.set(key, [data[o], data[o + 1], data[o + 2], 1]);
  }
  if (bins.size === 0) return [];
  const points = [], weights = [];
  for (const [r, g, b, n] of bins.values()) { points.push(rgbToLab(Math.round(r / n), Math.round(g / n), Math.round(b / n))); weights.push(n); }
  const rand = rng(1234567);
  const fixed = opts.colors > 0;
  const k = Math.min(points.length, fixed ? opts.colors : opts.maxAutoColors);
  let best = null;
  for (let t = 0; t < 3; t++) { const r = kmeans(points, weights, k, rand); if (!best || r.sse < best.sse) best = r; }
  let pal = best.centers.map((c, i) => ({ lab: c, w: best.weights[i] })).filter((p) => p.w > 0);
  const total = pal.reduce((s, p) => s + p.w, 0);
  const merge = (a, b) => ({ lab: a.lab.map((v, i) => (v * a.w + b.lab[i] * b.w) / (a.w + b.w)), w: a.w + b.w });
  // Merge near-identical shades (always), then, in automatic mode, similar
  // shades and the small in-between colors anti-aliasing leaves at edges.
  const mergeBelow = fixed ? 4 : 12;
  for (;;) {
    let bi = -1, bj = -1, bd = mergeBelow;
    for (let i = 0; i < pal.length; i++) for (let j = i + 1; j < pal.length; j++) { const d = dE(pal[i].lab, pal[j].lab); if (d < bd) { bd = d; bi = i; bj = j; } }
    if (bi < 0) break;
    pal[bi] = merge(pal[bi], pal[bj]); pal.splice(bj, 1);
  }
  // Share of a palette color's pixels whose four neighbors have it too.
  const solid = (k) => {
    const near = new Map();
    for (const key of bins.keys()) {
      const [r, g, b, n] = bins.get(key), lab = rgbToLab(Math.round(r / n), Math.round(g / n), Math.round(b / n));
      let bj = 0, bd = Infinity;
      for (let j = 0; j < pal.length; j++) { const d = dE(lab, pal[j].lab); if (d < bd) { bd = d; bj = j; } }
      near.set(key, bj);
    }
    const at = (i) => { if (!mask[i]) return -1; const o = i * 4; return near.get(((data[o] >> 3) << 10) | ((data[o + 1] >> 3) << 5) | (data[o + 2] >> 3)); };
    let all = 0, inner = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (at(i) !== k) continue;
      all++;
      if (at(i - 1) === k && at(i + 1) === k && at(i - w) === k && at(i + w) === k) inner++;
    }
    return inner >= 200 && inner >= 0.4 * all;
  };
  if (!fixed) {
    for (;;) {
      pal.sort((a, b) => b.w - a.w);
      let drop = -1;
      for (let i = pal.length - 1; i >= 1 && drop < 0; i--) {
        const p = pal[i], share = p.w / total;
        if (share < 0.004) { drop = i; break; }
        if (share > 0.06) continue;
        const anchors = opts.bgLab ? [...pal, { lab: opts.bgLab, w: Infinity }] : pal;
        let between = false;
        for (let a = 0; a < anchors.length && !between; a++) for (let b = a + 1; b < anchors.length; b++) {
          if (a === i || b === i || anchors[a].w < p.w * 2 || anchors[b].w < p.w * 2) continue;
          const s = segDist(p.lab, anchors[a].lab, anchors[b].lab);
          if (s.dist < 12 && s.t > 0.05 && s.t < 0.95) { between = true; break; }
        }
        // An in-between shade is only anti-aliasing if it lives along edges.
        // One that forms solid areas (an eye white, a highlight) is a real
        // detail color and keeps its own thread.
        if (between && !solid(i)) drop = i;
      }
      if (drop < 0) break;
      pal.splice(drop, 1);
    }
  }
  // Needle limit: merge the closest pair of threads (weighted by area) until
  // the design fits the machine's needles.
  const cap = opts.threadCap > 0 ? opts.threadCap : Infinity;
  while (pal.length > cap) {
    let bi = 0, bj = 1, bd = Infinity;
    for (let i = 0; i < pal.length; i++) for (let j = i + 1; j < pal.length; j++) { const d = dE(pal[i].lab, pal[j].lab); if (d < bd) { bd = d; bi = i; bj = j; } }
    pal[bi] = merge(pal[bi], pal[bj]); pal.splice(bj, 1);
  }
  return pal.map((p) => p.lab);
}

// ---------- labels and regions ----------
function labelPixels(img, mask, palette) {
  const { width: w, height: h, data } = img;
  const labels = new Uint8Array(w * h).fill(BG);
  const cache = new Map();
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    const o = i * 4, key = (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
    let l = cache.get(key);
    if (l === undefined) {
      const lab = rgbToLab(data[o], data[o + 1], data[o + 2]);
      let bd = Infinity; l = 0;
      for (let j = 0; j < palette.length; j++) { const d = dE(lab, palette[j]); if (d < bd) { bd = d; l = j; } }
      cache.set(key, l);
    }
    labels[i] = l;
  }
  return labels;
}

// Colors that exist only as thin halos along other colors' edges (JPEG
// ringing, anti-aliasing against a removed background) are folded into
// their neighbors. Real thin details are many pixels wide at 0.1 mm per
// pixel, so few of their pixels touch an edge.
function dropEdgeColors(labels, w, h, palette, bgLab = null) {
  const area = new Map(), edge = new Map();
  let total = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, l = labels[i];
    if (l === BG) continue;
    total++;
    area.set(l, (area.get(l) ?? 0) + 1);
    if ((x > 0 && labels[i - 1] !== l) || (x < w - 1 && labels[i + 1] !== l) || (y > 0 && labels[i - w] !== l) || (y < h - 1 && labels[i + w] !== l)) edge.set(l, (edge.get(l) ?? 0) + 1);
  }
  const near = (l, d) => palette.some((p, j) => j !== l && area.has(j) && dE(p, palette[l]) < d);
  // Anti-aliasing against a removed background: a color between a thread and
  // the background color, living on edges (small text's gray halo).
  const nearBg = (l) => bgLab && palette.some((p, j) => { if (j === l || !area.has(j)) return false; const sd = segDist(palette[l], p, bgLab); return sd.dist < 10 && sd.t > 0.1 && sd.t < 0.9; });
  const drop = new Set([...area].filter(([l, a]) => {
    const share = a / total, ratio = (edge.get(l) ?? 0) / a;
    return (share < 0.1 && ratio > 0.6 && near(l, 40)) || (share < 0.4 && ratio > 0.3 && near(l, 30)) || (share < 0.15 && ratio > 0.4 && nearBg(l));
  }).map(([l]) => l));
  if (!drop.size || drop.size === area.size) return;
  const PENDING = 254;
  for (let i = 0; i < w * h; i++) if (drop.has(labels[i])) labels[i] = PENDING;
  const counts = new Map();
  for (let pass = 0; pass < 64; pass++) {
    const next = labels.slice();
    let left = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (labels[i] !== PENDING) continue;
      counts.clear();
      for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
        const X = x + k, Y = y + j;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const l = labels[Y * w + X];
        if (l !== PENDING) counts.set(l, (counts.get(l) ?? 0) + 1);
      }
      let bl = PENDING, bc = 0;
      for (const [l, c] of counts) if (c > bc || (c === bc && l !== BG)) { bc = c; bl = l; }
      next[i] = bl;
      if (bl === PENDING) left++;
    }
    labels.set(next);
    if (!left) break;
  }
  for (let i = 0; i < w * h; i++) if (labels[i] === PENDING) labels[i] = BG;
}

function majorityFilter(labels, w, h) {
  const out = labels.slice();
  const counts = new Map();
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      counts.clear();
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { const l = labels[(y + j) * w + x + i]; counts.set(l, (counts.get(l) ?? 0) + 1); }
      let bl = labels[y * w + x], bc = 0;
      for (const [l, c] of counts) if (c > bc) { bc = c; bl = l; }
      if (bc >= 5) out[y * w + x] = bl;
    }
  }
  return out;
}

// 4-connected components of equal label. Returns ids (-1 for background).
function components(labels, w, h) {
  const ids = new Int32Array(w * h).fill(-1);
  const comps = [];
  const stack = [];
  for (let s = 0; s < w * h; s++) {
    if (labels[s] === BG || ids[s] >= 0) continue;
    const id = comps.length, l = labels[s];
    let area = 0, x0 = w, y0 = h, x1 = 0, y1 = 0;
    ids[s] = id; stack.push(s);
    while (stack.length) {
      const i = stack.pop(), x = i % w, y = (i - x) / w;
      area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
      for (const n of nb) if (n >= 0 && ids[n] < 0 && labels[n] === l) { ids[n] = id; stack.push(n); }
    }
    comps.push({ id, label: l, area, x0, y0, x1, y1 });
  }
  return { ids, comps };
}

// Specks too small to stitch take the label their border touches most.
function absorbSpecks(labels, w, h, minPx) {
  for (let pass = 0; pass < 3; pass++) {
    const { ids, comps } = components(labels, w, h);
    let changed = false;
    for (const c of comps) {
      if (c.area >= minPx) continue;
      const votes = new Map();
      for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) {
        const i = y * w + x;
        if (ids[i] !== c.id) continue;
        const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
        for (const n of nb) { if (n < 0) { votes.set(BG, (votes.get(BG) ?? 0) + 1); continue; } if (ids[n] !== c.id) votes.set(labels[n], (votes.get(labels[n]) ?? 0) + 1); }
      }
      let bl = BG, bv = -1;
      for (const [l, v] of votes) if (v > bv) { bv = v; bl = l; }
      for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) { const i = y * w + x; if (ids[i] === c.id) labels[i] = bl; }
      changed = true;
    }
    if (!changed) break;
  }
}

// Splits shapes that have a thick core and thin parts. rPx: satin half-width
// in pixels. Returns true when any shape was split (ids are rewritten).
function splitThickThin(ids, comps, dist, w, h, rPx, minPx) {
  let next = comps.length, changed = false;
  for (const c of comps) {
    let maxD = 0;
    for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) { const i = y * w + x; if (ids[i] === c.id && dist[i] > maxD) maxD = dist[i]; }
    if (maxD <= rPx + 1) continue; // all satin-width already
    const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1;
    const core = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) { const i = (y + c.y0) * w + x + c.x0; if (ids[i] === c.id && dist[i] > rPx) core[y * bw + x] = 1; }
    const thick = dilate(core, bw, bh, Math.ceil(rPx) + 1);
    const thin = new Uint8Array(bw * bh);
    let thinArea = 0;
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) { const i = (y + c.y0) * w + x + c.x0; if (ids[i] === c.id && !thick[y * bw + x]) { thin[y * bw + x] = 1; thinArea++; } }
    if (thinArea < minPx || thinArea < 0.2 * c.area) continue; // outlines, not just sharp tips
    // Each connected thin piece big enough to sew becomes its own shape.
    const seen = new Uint8Array(bw * bh);
    for (let s0 = 0; s0 < bw * bh; s0++) {
      if (!thin[s0] || seen[s0]) continue;
      const piece = [s0]; seen[s0] = 1;
      for (let k = 0; k < piece.length; k++) {
        const q = piece[k], x = q % bw, y = (q - x) / bw;
        for (const n of [x > 0 ? q - 1 : -1, x < bw - 1 ? q + 1 : -1, y > 0 ? q - bw : -1, y < bh - 1 ? q + bw : -1]) if (n >= 0 && thin[n] && !seen[n]) { seen[n] = 1; piece.push(n); }
      }
      if (piece.length < minPx) continue;
      // Only long strokes (an outline, a stem): a corner tip is short.
      let px0 = bw, py0 = bh, px1 = 0, py1 = 0;
      for (const q of piece) { const x = q % bw, y = (q - x) / bw; if (x < px0) px0 = x; if (x > px1) px1 = x; if (y < py0) py0 = y; if (y > py1) py1 = y; }
      if (Math.max(px1 - px0, py1 - py0) < 4 * rPx) continue;
      const id = next++;
      for (const q of piece) ids[(Math.floor(q / bw) + c.y0) * w + (q % bw) + c.x0] = id;
      changed = true;
    }
  }
  return changed;
}

// Rebuilds the shape list from an id map (ids may have gaps: renumbered).
function rebuildComps(ids, labels, w, h) {
  const map = new Map(), comps = [];
  for (let i = 0; i < w * h; i++) {
    const r = ids[i]; if (r < 0) continue;
    let c = map.get(r);
    if (!c) { c = { id: comps.length, label: labels[i], area: 0, x0: w, y0: h, x1: -1, y1: -1 }; map.set(r, c); comps.push(c); }
    const x = i % w, y = (i - x) / w;
    c.area++; if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
    ids[i] = c.id;
  }
  return comps;
}

// Letters of one word: same thread, similar height, close together. If a
// group mixes running stitch and satin, the majority (by count) wins.
function unifyWords(comps, cell, o) {
  const cand = comps.filter((c) => c.type === "run" || c.type === "satin");
  const parent = cand.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  for (let i = 0; i < cand.length; i++) for (let j = i + 1; j < cand.length; j++) {
    const a = cand[i], b = cand[j];
    if (a.label !== b.label) continue;
    const ha = a.y1 - a.y0 + 1, hb = b.y1 - b.y0 + 1;
    if (Math.max(ha, hb) > 2 * Math.min(ha, hb) || Math.max(ha, hb) * cell > 15) continue; // lettering-sized only
    const gx = Math.max(0, Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1)), gy = Math.max(0, Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1));
    if (gx <= 0.6 * Math.max(ha, hb) && gy <= 0.3 * Math.max(ha, hb)) parent[find(i)] = find(j);
  }
  const groups = new Map();
  cand.forEach((c, i) => { const r = find(i); (groups.get(r) ?? groups.set(r, []).get(r)).push(c); });
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const runs = g.filter((c) => c.type === "run").length;
    if (!runs || runs === g.length) continue;
    const type = runs * 2 > g.length ? "run" : "satin";
    for (const c of g) c.type = type;
  }
  void o;
}

function removeHairlines(labels, ids, comps, dist, w, h, maxWidthPx) {
  let changed = false;
  for (const c of comps) {
    let maxD = 0;
    for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) { const i = y * w + x; if (ids[i] === c.id && dist[i] > maxD) maxD = dist[i]; }
    if (2 * maxD - 1 > maxWidthPx) continue;
    const votes = new Map();
    for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) {
      const i = y * w + x; if (ids[i] !== c.id) continue;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) if (j >= 0 && ids[j] !== c.id) votes.set(labels[j], (votes.get(labels[j]) ?? 0) + 1);
    }
    let bl = BG, bv = -1;
    for (const [l, v] of votes) if (v > bv || (v === bv && l !== BG)) { bv = v; bl = l; }
    for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) { const i = y * w + x; if (ids[i] === c.id) labels[i] = bl; }
    changed = true;
  }
  return changed;
}

// Chamfer distance (in pixels) from each pixel to the nearest pixel of a
// different component.
function distanceField(ids, w, h) {
  const d = new Float32Array(w * h);
  const D = 1, DD = Math.SQRT2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, id = ids[i];
    if (id < 0) { d[i] = 0; continue; }
    const edge = x === 0 || y === 0 || x === w - 1 || y === h - 1 || ids[i - 1] !== id || ids[i + 1] !== id || ids[i - w] !== id || ids[i + w] !== id;
    d[i] = edge ? 1 : 1e9;
  }
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x; if (d[i] <= 1) continue; const id = ids[i];
    let v = d[i];
    if (ids[i - 1] === id) v = Math.min(v, d[i - 1] + D);
    if (ids[i - w] === id) v = Math.min(v, d[i - w] + D);
    if (ids[i - w - 1] === id) v = Math.min(v, d[i - w - 1] + DD);
    if (ids[i - w + 1] === id) v = Math.min(v, d[i - w + 1] + DD);
    d[i] = v;
  }
  for (let y = h - 2; y >= 1; y--) for (let x = w - 2; x >= 1; x--) {
    const i = y * w + x; if (d[i] <= 1) continue; const id = ids[i];
    let v = d[i];
    if (ids[i + 1] === id) v = Math.min(v, d[i + 1] + D);
    if (ids[i + w] === id) v = Math.min(v, d[i + w] + D);
    if (ids[i + w + 1] === id) v = Math.min(v, d[i + w + 1] + DD);
    if (ids[i + w - 1] === id) v = Math.min(v, d[i + w - 1] + DD);
    d[i] = v;
  }
  return d;
}

// ---------- satin sections ----------
// Splits a narrow shape into sections whose stitches run across the stroke.
// The stroke direction comes from a structure tensor of the distance field's
// gradient (doubled angles, so the two sides of a stroke agree).
function satinSections(comp, ids, dist, w, cellMM, bins = 12) {
  const { x0, y0, x1, y1, id } = comp;
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  const W1 = bw + 1;
  const Sxx = new Float64Array(W1 * (bh + 1)), Syy = new Float64Array(W1 * (bh + 1)), Sxy = new Float64Array(W1 * (bh + 1));
  const dAt = (x, y) => (x < 0 || y < 0 || x >= w || ids[y * w + x] !== id ? 0 : dist[y * w + x]);
  for (let y = 0; y < bh; y++) {
    let rxx = 0, ryy = 0, rxy = 0;
    for (let x = 0; x < bw; x++) {
      const X = x + x0, Y = y + y0;
      let gx = 0, gy = 0;
      if (ids[Y * w + X] === id) { gx = dAt(X + 1, Y) - dAt(X - 1, Y); gy = dAt(X, Y + 1) - dAt(X, Y - 1); }
      rxx += gx * gx - gy * gy; ryy += gx * gx + gy * gy; rxy += 2 * gx * gy;
      const o = (y + 1) * W1 + x + 1;
      Sxx[o] = Sxx[o - W1] + rxx; Syy[o] = Syy[o - W1] + ryy; Sxy[o] = Sxy[o - W1] + rxy;
    }
  }
  const r = Math.max(2, Math.min(24, Math.round(Math.max(1.5, comp.widthMM * 0.6) / cellMM)));
  const box = (S, x, y) => {
    const xa = Math.max(0, x - r), xb = Math.min(bw, x + r + 1), ya = Math.max(0, y - r), yb = Math.min(bh, y + r + 1);
    return S[yb * W1 + xb] - S[ya * W1 + xb] - S[yb * W1 + xa] + S[ya * W1 + xa];
  };
  const bin = new Int16Array(bw * bh).fill(-1);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    if (ids[(y + y0) * w + x + x0] !== id) continue;
    const a = Math.atan2(box(Sxy, x, y), box(Sxx, x, y)) / 2; // gradient direction, -pi/2..pi/2
    bin[y * bw + x] = ((Math.round(((a + Math.PI) % Math.PI) / (Math.PI / bins)) % bins) + bins) % bins;
  }
  // Connected sections of equal bin.
  const sec = new Int32Array(bw * bh).fill(-1);
  const secs = [];
  const stack = [];
  for (let s = 0; s < bw * bh; s++) {
    if (bin[s] < 0 || sec[s] >= 0) continue;
    const sid = secs.length, b = bin[s];
    let area = 0;
    sec[s] = sid; stack.push(s);
    while (stack.length) {
      const i = stack.pop(), x = i % bw, y = (i - x) / bw; area++;
      for (const n of [x > 0 ? i - 1 : -1, x < bw - 1 ? i + 1 : -1, y > 0 ? i - bw : -1, y < bh - 1 ? i + bw : -1]) {
        if (n >= 0 && sec[n] < 0 && bin[n] === b) { sec[n] = sid; stack.push(n); }
      }
    }
    secs.push({ area, alive: true, bin: b });
  }
  // Merge small sections into the neighbor they share the most border with.
  const minArea = Math.max(Math.max(4, comp.widthMM * comp.widthMM * 1.5) / (cellMM * cellMM), comp.area * 0.04);
  const parent = secs.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let round = 0; round < 8; round++) {
    const border = new Map();
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const i = y * bw + x; if (sec[i] < 0) continue;
      const a = find(sec[i]);
      for (const n of [x < bw - 1 ? i + 1 : -1, y < bh - 1 ? i + bw : -1]) {
        if (n < 0 || sec[n] < 0) continue;
        const b = find(sec[n]); if (a === b) continue;
        const k1 = a + ":" + b, k2 = b + ":" + a;
        border.set(k1, (border.get(k1) ?? 0) + 1); border.set(k2, (border.get(k2) ?? 0) + 1);
      }
    }
    const order = secs.map((s, i) => i).filter((i) => find(i) === i && secs[i].area < minArea).sort((a, b) => secs[a].area - secs[b].area);
    if (!order.length) break;
    let merged = false;
    for (const s of order) {
      if (find(s) !== s) continue;
      let best = -1, bv = 0;
      for (const [k, v] of border) { const [a, b] = k.split(":").map(Number); if (a === s && find(b) !== s && v > bv) { bv = v; best = find(b); } }
      if (best < 0) continue;
      parent[s] = best; secs[best].area += secs[s].area; merged = true;
    }
    if (!merged) break;
  }
  // Final section map and each section's mean stitch angle.
  const roots = new Map();
  const out = new Int32Array(bw * bh).fill(-1);
  const acc = [];
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const i = y * bw + x; if (sec[i] < 0) continue;
    const rt = find(sec[i]);
    let k = roots.get(rt);
    if (k === undefined) { k = acc.length; roots.set(rt, k); acc.push([0, 0, 0]); }
    out[i] = k;
    const a = (bin[i] * Math.PI) / bins;
    acc[k][0] += Math.cos(2 * a); acc[k][1] += Math.sin(2 * a); acc[k][2]++;
  }
  return { map: out, bw, bh, x0, y0, angles: acc.map(([c, s]) => Math.atan2(s, c) / 2), count: acc.length };
}

// ---------- scanline rows ----------
// Runs of `inside(x, y, row)` along rows at `angle` (row direction), rows
// `spacing` apart. Coordinates in pixels. Each run: { u0, u1, row, v }.
function scanRows(inside, box, angle, spacing, step = 0.5) {
  const c = Math.cos(angle), s = Math.sin(angle);
  const corners = [[box.x0, box.y0], [box.x1 + 1, box.y0], [box.x0, box.y1 + 1], [box.x1 + 1, box.y1 + 1]];
  let umin = Infinity, umax = -Infinity, vmin = Infinity, vmax = -Infinity;
  for (const [x, y] of corners) { const u = x * c + y * s, v = -x * s + y * c; umin = Math.min(umin, u); umax = Math.max(umax, u); vmin = Math.min(vmin, v); vmax = Math.max(vmax, v); }
  const rows = [];
  const firstRow = Math.ceil(vmin / spacing + 0.5);
  for (let r = firstRow; (r - 0.5) * spacing < vmax; r++) {
    const v = (r - 0.5) * spacing;
    const runs = [];
    let start = null, last = null;
    for (let u = umin; u <= umax; u += step) {
      const x = u * c - v * s, y = u * s + v * c;
      const ins = inside(x, y, r);
      if (ins && start === null) start = u;
      if (!ins && start !== null) { runs.push({ u0: start, u1: last, row: r, v }); start = null; }
      if (ins) last = u;
    }
    if (start !== null) runs.push({ u0: start, u1: last, row: r, v });
    if (runs.length) rows.push(runs);
  }
  return { rows, c, s, toXY: (u, v) => [u * c - v * s, u * s + v * c] };
}

// Orders runs into chains that sew back and forth across neighboring rows.
// Chains start at a run with no unsewn neighbor on one side, so a fill sews
// from one end of a section to the other (no unstitched line through it).
function chainRuns(rows, pen, toXY, maxConnect) {
  const byRow = new Map();
  for (const runs of rows) for (const r of runs) { r.used = false; (byRow.get(r.row) ?? byRow.set(r.row, []).get(r.row)).push(r); }
  const all = rows.flat();
  let remaining = all.length;
  const overl = (a, b) => b.u0 <= a.u1 && b.u1 >= a.u0;
  // The next row over; rows a blend gives to the other thread are skipped
  // (stopping at a row already sewn), so graded rows still chain.
  const free = (run, dr) => {
    for (let k = 1; k <= 6; k++) {
      const near = (byRow.get(run.row + dr * k) ?? []).filter((x) => overl(run, x));
      if (near.length) return near.filter((x) => !x.used);
    }
    return [];
  };
  const chains = [];
  while (remaining > 0) {
    let best = null, bd = Infinity, bestEnd = 0;
    for (const r of all) {
      if (r.used) continue;
      const endpoint = free(r, -1).length === 0 || free(r, 1).length === 0;
      for (const e of [0, 1]) {
        const p = toXY(e ? r.u1 : r.u0, r.v);
        const d = Math.hypot(p[0] - pen[0], p[1] - pen[1]) + (endpoint ? 0 : 1e6);
        if (d < bd) { bd = d; best = r; bestEnd = e; }
      }
    }
    const chain = [];
    let cur = best, enterEnd = bestEnd;
    const dir = free(cur, 1).length ? 1 : -1;
    for (;;) {
      cur.used = true; remaining--;
      const a = enterEnd ? cur.u1 : cur.u0, b = enterEnd ? cur.u0 : cur.u1;
      chain.push({ ua: a, ub: b, v: cur.v, row: cur.row });
      const cand = free(cur, dir);
      if (!cand.length) break;
      let nb = null, nd = Infinity, ne = 0;
      for (const x of cand) for (const e of [0, 1]) { const d = Math.abs((e ? x.u1 : x.u0) - b); if (d < nd) { nd = d; nb = x; ne = e; } }
      const pa = toXY(b, cur.v), pb = toXY(ne ? nb.u1 : nb.u0, nb.v);
      if (Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) > maxConnect) break;
      cur = nb; enterEnd = ne;
    }
    const last = chain[chain.length - 1];
    pen = toXY(last.ub, last.v);
    chains.push(chain);
  }
  return chains;
}

// ---------- line art: skeleton and running stitch ----------
// Zhang-Suen thinning of a component, then one continuous path over the
// skeleton (depth-first, doubling back along side branches, as a digitizer
// runs a detail line over itself instead of trimming).
function thin(comp, ids, w) {
  const { x0, y0, x1, y1, id } = comp;
  const bw = x1 - x0 + 3, bh = y1 - y0 + 3;
  const im = new Uint8Array(bw * bh);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (ids[y * w + x] === id) im[(y - y0 + 1) * bw + x - x0 + 1] = 1;
  const nb = (i) => [im[i - bw], im[i - bw + 1], im[i + 1], im[i + bw + 1], im[i + bw], im[i + bw - 1], im[i - 1], im[i - bw - 1]];
  for (let changed = true; changed;) {
    changed = false;
    for (const step of [0, 1]) {
      const del = [];
      for (let y = 1; y < bh - 1; y++) for (let x = 1; x < bw - 1; x++) {
        const i = y * bw + x; if (!im[i]) continue;
        const p = nb(i), B = p.reduce((a, b) => a + b, 0);
        if (B < 2 || B > 6) continue;
        let A = 0; for (let k = 0; k < 8; k++) if (!p[k] && p[(k + 1) % 8]) A++;
        if (A !== 1) continue;
        if (step === 0 ? (p[0] * p[2] * p[4] || p[2] * p[4] * p[6]) : (p[0] * p[2] * p[6] || p[0] * p[4] * p[6])) continue;
        del.push(i);
      }
      for (const i of del) im[i] = 0;
      if (del.length) changed = true;
    }
  }
  return { im, bw, bh, ox: x0 - 1, oy: y0 - 1 };
}

function skeletonPath(comp, ids, w, start) {
  const { im, bw } = thin(comp, ids, w);
  const { x0, y0 } = comp;
  pruneSpurs(im, bw, 2);
  const pts = [];
  for (let i = 0; i < im.length; i++) if (im[i]) pts.push(i);
  if (!pts.length) return [];
  const OFF = [-bw - 1, -bw, -bw + 1, -1, 1, bw - 1, bw, bw + 1];
  const deg = (i) => OFF.reduce((a, o) => a + im[i + o], 0);
  const toXY = (i) => [(i % bw) + x0 - 1 + 0.5, Math.floor(i / bw) + y0 - 1 + 0.5];
  // Start at the end of a line nearest the needle.
  let s0 = pts[0], sd = Infinity;
  for (const i of pts) { const [x, y] = toXY(i); const d = Math.hypot(x - start[0], y - start[1]) + (deg(i) === 1 ? 0 : 1e5); if (d < sd) { sd = d; s0 = i; } }
  const seen = new Uint8Array(im.length), path = [s0], stack = [[s0, 0]];
  seen[s0] = 1;
  let lastForward = 0;
  while (stack.length) {
    const top = stack[stack.length - 1];
    let moved = false;
    while (top[1] < 8) {
      const j = top[0] + OFF[top[1]++];
      if (im[j] && !seen[j]) { seen[j] = 1; stack.push([j, 0]); path.push(j); lastForward = path.length; moved = true; break; }
    }
    if (!moved) { stack.pop(); if (stack.length) path.push(stack[stack.length - 1][0]); }
  }
  return path.slice(0, lastForward).map(toXY);
}

// Thinning leaves short side branches (spurs) where a line's edge was
// uneven; sewn, they are little hooks off the line. Branches shorter than
// maxLen from a line end to a junction are removed.
function pruneSpurs(im, bw, maxLen) {
  const OFF = [-bw - 1, -bw, -bw + 1, -1, 1, bw - 1, bw, bw + 1];
  const deg = (i) => { let n = 0; for (const o of OFF) n += im[i + o]; return n; };
  for (let pass = 0; pass < 2; pass++) {
    let removed = false;
    for (let i = bw; i < im.length - bw; i++) {
      if (!im[i] || deg(i) !== 1) continue;
      const branch = [i];
      let prev = -1, cur = i, junction = false;
      while (branch.length <= maxLen) {
        let next = -1;
        for (const o of OFF) { const j = cur + o; if (im[j] && j !== prev && !branch.includes(j)) { next = j; break; } }
        if (next < 0) break;
        if (deg(next) >= 3) { junction = true; break; }
        prev = cur; cur = next; branch.push(cur);
      }
      if (junction && branch.length <= maxLen) { for (const j of branch) im[j] = 0; removed = true; }
    }
    if (!removed) break;
  }
}

// A pixel skeleton is a staircase. Before stitching, each stretch of it is
// smoothed (true corners kept as corners), simplified, and the stitches are
// spaced evenly along it, with a needle drop at every corner.
function cleanRunPath(path, cell) {
  if (path.length < 3) return path;
  // Only pixel skeletons (neighbor to neighbor) are cleaned; sparse paths
  // (travel routes, drawn lines) are already what they should be.
  let dense = 0;
  for (let i = 1; i < path.length; i++) if (Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]) <= 1.5) dense++;
  if (dense < 0.9 * (path.length - 1)) return path;
  // Split where the path doubles back on itself (DFS retracing a branch).
  const pieces = [];
  let cur = [path[0]];
  for (let i = 1; i < path.length; i++) {
    cur.push(path[i]);
    const a = path[i - 1], c = path[i + 1];
    if (c && a[0] === c[0] && a[1] === c[1]) { pieces.push(cur); cur = [path[i]]; }
  }
  pieces.push(cur);
  const k = Math.max(3, Math.round(0.5 / cell));
  const out = [];
  for (const P of pieces) {
    const n = P.length;
    let Q = P;
    if (n >= 5) {
      // Corners: a sharp turn between the points k behind and k ahead.
      const corner = new Uint8Array(n); corner[0] = corner[n - 1] = 1;
      const turn = new Float32Array(n);
      for (let i = 1; i < n - 1; i++) {
        const a = P[Math.max(0, i - k)], b = P[i], c = P[Math.min(n - 1, i + k)];
        const v1 = [b[0] - a[0], b[1] - a[1]], v2 = [c[0] - b[0], c[1] - b[1]];
        const L = Math.hypot(...v1) * Math.hypot(...v2);
        turn[i] = L ? Math.acos(Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / L))) : 0;
      }
      let lastCorner = -Infinity;
      for (let i = 1; i < n - 1; i++) {
        if (turn[i] <= 0.75 || i - lastCorner <= k) continue;
        let peak = true;
        for (let j = Math.max(1, i - k); j <= Math.min(n - 2, i + k); j++) if (turn[j] > turn[i]) peak = false;
        if (peak) { corner[i] = 1; lastCorner = i; }
      }
      // Smooth each stretch between corners, ends fixed.
      Q = P.map((p) => [p[0], p[1]]);
      for (let it = 0; it < 3; it++) {
        const R = Q.map((p) => [p[0], p[1]]);
        for (let i = 1; i < n - 1; i++) {
          if (corner[i]) continue;
          let sx = 0, sy = 0, m = 0;
          sx = Q[i][0]; sy = Q[i][1]; m = 1;
          for (const dir of [-1, 1]) for (let j = i + dir; Math.abs(j - i) <= 2 && j >= 0 && j < n; j += dir) { sx += Q[j][0]; sy += Q[j][1]; m++; if (corner[j]) break; }
          R[i] = [sx / m, sy / m];
        }
        Q = R;
      }
      // Simplify (Douglas-Peucker), keeping corners.
      const keep = new Uint8Array(n);
      const eps = Math.max(0.35, 0.06 / cell);
      const rdp = (s, e) => {
        keep[s] = keep[e] = 1;
        let bi = -1, bd = eps;
        const [ax, ay] = Q[s], [bx, by] = Q[e], L = Math.hypot(bx - ax, by - ay);
        for (let i = s + 1; i < e; i++) {
          if (corner[i]) { bi = i; break; }
          // A closed loop (ends together) splits at the point farthest from its start.
          const d = L < 1e-6 ? Math.hypot(Q[i][0] - ax, Q[i][1] - ay) : Math.abs((bx - ax) * (ay - Q[i][1]) - (ax - Q[i][0]) * (by - ay)) / L;
          if (d > bd) { bd = d; bi = i; }
        }
        if (bi > 0) { rdp(s, bi); rdp(bi, e); }
      };
      rdp(0, n - 1);
      Q = Q.filter((_, i) => keep[i]);
    }
    for (const q of (out.length ? Q.slice(1) : Q)) out.push(q);
  }
  return out;
}

// ---------- column satin ----------
// A stroke-like shape (lettering, outlines, rings, bands) is sewn as satin
// columns along its centerline, as a digitizer draws them: the skeleton is
// split into paths that run straight on through junctions, and each path
// gets strokes square to it, from edge to edge, so curves turn smoothly
// instead of in faceted steps.

// Skeleton graph: nodes (line ends and junctions) and the branches between.
function skeletonGraph(comp, ids, dist, w) {
  const { im, bw, bh, ox, oy } = thin(comp, ids, w);
  const OFF = [-bw - 1, -bw, -bw + 1, -1, 1, bw - 1, bw, bw + 1];
  const nbrs = (i) => { const out = []; for (const o of OFF) if (im[i + o]) out.push(i + o); return out; };
  const touch = (a, b) => Math.abs((a % bw) - (b % bw)) <= 1 && Math.abs(Math.floor(a / bw) - Math.floor(b / bw)) <= 1;
  // Number of separate neighbor groups: 1 = line end, 2 = line, 3+ = junction.
  const groups = (i) => {
    const n = nbrs(i), g = n.map((_, k) => k);
    const f = (k) => (g[k] === k ? k : (g[k] = f(g[k])));
    for (let a = 0; a < n.length; a++) for (let b = a + 1; b < n.length; b++) if (touch(n[a], n[b])) g[f(a)] = f(b);
    return new Set(n.map((_, k) => f(k))).size;
  };
  // Staircase pixels whose neighbors hang together anyway are removed, so
  // line pixels have two neighbors.
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < im.length; i++) { if (!im[i]) continue; const n = nbrs(i).length; if (n >= 2 && n <= 4 && groups(i) === 1) { im[i] = 0; changed = true; } }
  }
  // Line pixels have two neighbors in two groups; anything else (ends,
  // forks, a fork spread over a few pixels) is part of a node.
  const deg = new Int8Array(im.length);
  for (let i = 0; i < im.length; i++) if (im[i]) deg[i] = nbrs(i).length > 2 ? 3 : groups(i);
  const node = new Int32Array(im.length).fill(-1), nodes = [];
  const dAt = (i) => { const X = (i % bw) + ox, Y = Math.floor(i / bw) + oy; return X >= 0 && Y >= 0 && X < w ? dist[Y * w + X] : 1; };
  for (let s = 0; s < im.length; s++) {
    if (!im[s] || deg[s] === 2 || node[s] >= 0) continue;
    const id = nodes.length, px = [s], st = [s];
    node[s] = id;
    while (st.length) { const i = st.pop(); for (const j of nbrs(i)) if (deg[j] !== 2 && node[j] < 0) { node[j] = id; px.push(j); st.push(j); } }
    let sx = 0, sy = 0, r = 0;
    for (const i of px) { sx += (i % bw) + 0.5; sy += Math.floor(i / bw) + 0.5; r = Math.max(r, dAt(i)); }
    nodes.push({ id, px, x: sx / px.length + ox, y: sy / px.length + oy, r, deg: 0, paths: [] });
  }
  const xy = (i) => [(i % bw) + ox + 0.5, Math.floor(i / bw) + oy + 0.5];
  const seen = new Uint8Array(im.length), branches = [];
  const walk = (from, first, a) => {
    const pts = [from, first];
    let prev = from, cur = first;
    if (node[first] >= 0) return { a, b: node[first], px: pts };
    seen[first] = 1;
    for (;;) {
      const cand = nbrs(cur).filter((k) => k !== prev && (node[k] >= 0 ? node[k] !== a || pts.length > 3 : !seen[k]));
      if (!cand.length) return null;
      const end = cand.find((k) => node[k] >= 0);
      if (end !== undefined) { pts.push(end); return { a, b: node[end], px: pts }; }
      const [fx, fy] = xy(prev);
      let nx = cand[0], nd = -1;
      for (const k of cand) { const [x, y] = xy(k); const d = Math.hypot(x - fx, y - fy); if (d > nd) { nd = d; nx = k; } }
      seen[nx] = 1; pts.push(nx); prev = cur; cur = nx;
    }
  };
  const direct = new Set();
  for (const N of nodes) for (const q of N.px) for (const j of nbrs(q)) {
    if (node[j] === N.id) continue;
    if (node[j] >= 0) { const k = Math.min(N.id, node[j]) + ":" + Math.max(N.id, node[j]); if (direct.has(k)) continue; direct.add(k); }
    else if (seen[j]) continue;
    const b = walk(q, j, N.id);
    if (b) branches.push(b);
  }
  // Closed loops with no node (an O, a ring).
  for (let s = 0; s < im.length; s++) {
    if (!im[s] || seen[s] || node[s] >= 0) continue;
    const pts = [s]; seen[s] = 1;
    let prev = -1, cur = s;
    for (;;) {
      const cand = nbrs(cur).filter((k) => k !== prev && !seen[k] && node[k] < 0);
      if (!cand.length) break;
      prev = cur; cur = cand[0]; seen[cur] = 1; pts.push(cur);
    }
    if (pts.length > 4) branches.push({ a: -1, b: -1, px: pts, closed: true });
  }
  for (const b of branches) {
    b.pts = b.px.map(xy);
    b.len = 0; for (let k = 1; k < b.pts.length; k++) b.len += Math.hypot(b.pts[k][0] - b.pts[k - 1][0], b.pts[k][1] - b.pts[k - 1][1]);
    b.live = true;
    if (b.a >= 0) nodes[b.a].deg++;
    if (b.b >= 0) nodes[b.b].deg++;
  }
  // Spurs: short branches from a junction to a line end (corners of thick
  // strokes leave them) are pruned.
  for (let changed = true; changed;) {
    changed = false;
    for (const b of branches) {
      if (!b.live || b.closed) continue;
      for (const [end, other] of [[b.a, b.b], [b.b, b.a]]) {
        if (nodes[end].deg !== 1 || nodes[other].deg < 3) continue;
        if (b.len < nodes[other].r * 1.6 + 2) { b.live = false; nodes[end].deg--; nodes[other].deg--; changed = true; break; }
      }
    }
  }
  return { nodes, branches: branches.filter((b) => b.live) };
}

// Joins branches into paths that run on through junctions with the least
// turn (a T's bar goes straight across; its stem is a path of its own).
function columnPaths(g) {
  const { nodes, branches } = g;
  const atNode = nodes.map(() => []);
  for (const b of branches) { if (b.a >= 0) atNode[b.a].push(b); if (b.b >= 0 && b.b !== b.a) atNode[b.b].push(b); }
  // Unit direction leaving node n along branch b.
  const leave = (b, n) => {
    const P = b.a === n ? b.pts : b.pts.slice().reverse();
    const k = Math.min(P.length - 1, Math.max(3, Math.round(nodes[n].r * 1.5)));
    const dx = P[k][0] - P[0][0], dy = P[k][1] - P[0][1], L = Math.hypot(dx, dy) || 1;
    return [dx / L, dy / L];
  };
  const used = new Set(), paths = [];
  const order = branches.slice().sort((p, q) => q.len - p.len);
  for (const b0 of order) {
    if (used.has(b0)) continue;
    used.add(b0);
    let pts = b0.pts.slice(), a = b0.a, z = b0.b;
    const passes = [];
    if (!b0.closed) {
      for (const fwd of [true, false]) {
        for (;;) {
          const n = fwd ? z : a;
          if (n < 0) break;
          const arrive = (() => { const P = fwd ? pts : pts.slice().reverse(); const k = Math.max(0, P.length - 1 - Math.max(3, Math.round(nodes[n].r * 1.5))); const dx = P[P.length - 1][0] - P[k][0], dy = P[P.length - 1][1] - P[k][1], L = Math.hypot(dx, dy) || 1; return [dx / L, dy / L]; })();
          let best = null, bc = -2;
          for (const c of atNode[n]) { if (used.has(c)) continue; const d = leave(c, n); const cos = d[0] * arrive[0] + d[1] * arrive[1]; if (cos > bc) { bc = cos; best = c; } }
          if (!best || (nodes[n].deg > 2 && bc < Math.cos((55 * Math.PI) / 180))) break;
          used.add(best);
          const seg = best.a === n ? best.pts : best.pts.slice().reverse();
          const far = best.a === n ? best.b : best.a;
          if (fwd) { passes.push({ node: n, at: pts.length - 1 }); pts = pts.concat(seg.slice(1)); z = far; }
          else { const add = seg.slice(1).reverse(); for (const p of passes) p.at += add.length; passes.push({ node: n, at: add.length }); pts = add.concat(pts); a = far; }
          if (far === (fwd ? a : z) && far >= 0) break; // came round to the other end
        }
      }
    }
    const P = { pts, a, z, passes, closed: !!b0.closed || (a === z && a >= 0 && pts.length > 8 && Math.hypot(pts[0][0] - pts.at(-1)[0], pts[0][1] - pts.at(-1)[1]) < 3) };
    paths.push(P);
    for (const n of new Set([a, z, ...passes.map((p) => p.node)])) if (n >= 0) nodes[n].paths.push(P);
  }
  return paths;
}

// Strokes across a path: centerline smoothed and resampled, a normal at each
// sample, both edges found by stepping out to the shape's boundary. Strokes
// are kept `spPx` apart on whichever edge moves faster (the outside of a
// curve), so the outside stays covered and the inside gets short stitches.
function columnStrokes(P, nodes, comp, ids, dist, w, spPx) {
  const id = comp.id;
  const inside = (x, y) => { const xi = Math.floor(x), yi = Math.floor(y); return xi >= 0 && yi >= 0 && xi < w && ids[yi * w + xi] === id; };
  const hwAt = (x, y) => { const xi = Math.floor(x), yi = Math.floor(y); return inside(x, y) ? dist[yi * w + xi] : 0.5; };
  let pts = P.pts;
  if (pts.length < 2) return [];
  // Smooth: moving average over about the stroke's half width.
  const n = pts.length;
  const hwMed = (() => { const v = pts.map(([x, y]) => hwAt(x, y)).sort((p, q) => p - q); return v[v.length >> 1] || 1; })();
  const win = Math.max(2, Math.min(10, Math.round(hwMed * 0.8)));
  const sm = pts.map((_, i) => {
    let k = win;
    if (!P.closed) k = Math.min(k, i, n - 1 - i);
    let sx = 0, sy = 0;
    for (let j = -k; j <= k; j++) { const q = pts[P.closed ? (i + j + n) % n : i + j]; sx += q[0]; sy += q[1]; }
    return [sx / (2 * k + 1), sy / (2 * k + 1)];
  });
  // Resample every half pixel, remembering where the junction passes fall.
  const res = [], passAt = new Map();
  const passIdx = new Map(P.passes.map((p) => [p.at, p.node]));
  for (let i = 0; i < sm.length; i++) {
    if (passIdx.has(i)) passAt.set(res.length, passIdx.get(i));
    if (i === 0) { res.push(sm[0]); continue; }
    const [ax, ay] = sm[i - 1], [bx, by] = sm[i], L = Math.hypot(bx - ax, by - ay), m = Math.max(1, Math.ceil(L / 0.5));
    for (let k = 1; k <= m; k++) res.push([ax + ((bx - ax) * k) / m, ay + ((by - ay) * k) / m]);
  }
  if (P.closed) res.push(res[0]);
  // Line ends: carry on along the end direction to the shape's end.
  const endDir = (fromStart) => { const k = Math.min(res.length - 1, Math.max(4, Math.round(hwMed * 2))); const [p, q] = fromStart ? [res[k], res[0]] : [res[res.length - 1 - k], res[res.length - 1]]; const L = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1; return [(q[0] - p[0]) / L, (q[1] - p[1]) / L]; };
  const extend = (fromStart) => {
    const [dx, dy] = endDir(fromStart), q = fromStart ? res[0] : res[res.length - 1], add = [];
    for (let t = 0.5; t < hwMed * 3 + 3; t += 0.5) { const p = [q[0] + dx * t, q[1] + dy * t]; if (!inside(p[0], p[1])) break; add.push(p); }
    return add;
  };
  const trimEnd = (nid, fromStart) => {
    // A path that ends where another runs through stops just inside it.
    if (nid < 0) return;
    const N = nodes[nid];
    if (!N.paths.some((Q) => Q !== P && Q.passes.some((p) => p.node === nid))) return;
    const R = N.r * 0.8;
    while (res.length > 2) { const p = fromStart ? res[0] : res[res.length - 1]; if (Math.hypot(p[0] - N.x, p[1] - N.y) >= R) break; if (fromStart) { res.shift(); const s = new Map(); for (const [k, v] of passAt) s.set(k - 1, v); passAt.clear(); for (const [k, v] of s) passAt.set(k, v); } else res.pop(); }
  };
  const freeA = !P.closed && (P.a < 0 || nodes[P.a].deg === 1), freeZ = !P.closed && (P.z < 0 || nodes[P.z].deg === 1);
  if (!P.closed) {
    if (freeA) { const add = extend(true).reverse(); res.unshift(...add); const s = new Map(); for (const [k, v] of passAt) s.set(k + add.length, v); passAt.clear(); for (const [k, v] of s) passAt.set(k, v); } else trimEnd(P.a, true);
    if (freeZ) res.push(...extend(false)); else trimEnd(P.z, false);
  }
  // Toward a free end the strokes keep the direction they have 1.5 widths
  // before it, so a rounded end is covered by parallel strokes (as a
  // digitizer ends a column), not by a fan that piles up at one point.
  const arc = [0];
  for (let i = 1; i < res.length; i++) arc.push(arc[i - 1] + Math.hypot(res[i][0] - res[i - 1][0], res[i][1] - res[i - 1][1]));
  const zone = hwMed * 1.5, total = arc[arc.length - 1];
  const iA = freeA ? Math.max(0, arc.findIndex((v) => v >= Math.min(zone, total / 2))) : -1;
  const iZ = freeZ ? Math.max(0, arc.findLastIndex((v) => v <= Math.max(total - zone, total / 2))) : -1;
  // Normals and edges.
  const N = res.length, span = Math.max(2, Math.round(hwMed * 1.2));
  const strokes = [];
  let last = null;
  for (let i = 0; i < N; i++) {
    const p = res[i];
    if (passAt.has(i)) strokes.push({ pass: passAt.get(i) });
    if (!inside(p[0], p[1])) continue;
    const j = iA >= 0 && i < iA ? iA : iZ >= 0 && i > iZ ? iZ : i;
    const i0 = P.closed ? (j - span + N - 1) % (N - 1) : Math.max(0, j - span), i1 = P.closed ? (j + span) % (N - 1) : Math.min(N - 1, j + span);
    let tx = res[i1][0] - res[i0][0], ty = res[i1][1] - res[i0][1];
    const L = Math.hypot(tx, ty); if (!L) continue;
    tx /= L; ty /= L;
    const nx = -ty, ny = tx, hw = hwAt(p[0], p[1]), lim = hw * 2.2 + 3;
    const edge = (s) => { let t = 0; while (t < lim && inside(p[0] + s * nx * (t + 0.25), p[1] + s * ny * (t + 0.25))) t += 0.25; return [p[0] + s * nx * (t + 0.25), p[1] + s * ny * (t + 0.25)]; };
    const A = edge(1), B = edge(-1);
    if (!last || Math.max(Math.hypot(A[0] - last.A[0], A[1] - last.A[1]), Math.hypot(B[0] - last.B[0], B[1] - last.B[1])) >= spPx) {
      last = { A, B, i };
      strokes.push(last);
    }
  }
  return strokes;
}

// ---------- the stitch list ----------
const TOP = new Set(["fill", "satin", "run"]);
class Plan {
  constructor(opts, cell) { this.o = opts; this.cell = cell; this.ops = []; this.pen = null; this.tied = false; this.cut = true; this.colorIndex = -1; this.route = null; this.tag = -1; this.mode = ""; this.laying = false; this.onLay = null; }
  mm(p) { return [p[0] * this.cell, p[1] * this.cell]; }
  push(cmd, p) {
    const op = [cmd, p[0], p[1], this.colorIndex];
    if (this.o.trace) op.push(this.tag, this.mode || (this.laying ? "" : "under")); // benchmark: which shape; travel/tie/underlay stitches
    this.ops.push(op);
    // Top stitching (not underlay, travel or ties) is recorded where it
    // lands, so later travel knows which fabric is already covered.
    if (cmd === CMD.STITCH && this.laying && !this.mode && this.pen && this.onLay) this.onLay(this.pen, p);
    if (cmd !== CMD.TRIM && cmd !== CMD.COLOR) this.pen = p;
  }
  // Runs fn with the stitches marked as one kind: tie and travel moves,
  // underlay, or top stitching (fill, satin, run), which is recorded as laid.
  as(kind, fn) {
    const m = this.mode, l = this.laying;
    if (kind === "tie" || kind === "travel") this.mode = kind;
    else { this.mode = ""; this.laying = kind !== "underlay"; }
    try { return fn(); } finally { this.mode = m; this.laying = l; }
  }
  stitch(p) {
    if (this.pen && Math.hypot(p[0] - this.pen[0], p[1] - this.pen[1]) < 0.05) return;
    // After a plain jump (no tie-in) the first stitch stays short, so the
    // thread locks in before a long stitch pulls on it.
    if (this.lockIn) {
      this.lockIn = false;
      const d = Math.hypot(p[0] - this.pen[0], p[1] - this.pen[1]);
      if (d > 1.2) this.push(CMD.STITCH, [this.pen[0] + (p[0] - this.pen[0]) / d, this.pen[1] + (p[1] - this.pen[1]) / d]);
    }
    this.push(CMD.STITCH, p);
  }
  // Short forward-and-back stitches that knot the thread.
  tieAt(p, toward) {
    if (!this.o.ties) return;
    if (Math.hypot(toward[0] - p[0], toward[1] - p[1]) < 1e-6) toward = [p[0] + 1, p[1]]; // no direction: any will do
    const L = this.o.tieLength, d = Math.hypot(toward[0] - p[0], toward[1] - p[1]);
    const q = [p[0] + ((toward[0] - p[0]) / d) * L, p[1] + ((toward[1] - p[1]) / d) * L];
    const m = this.mode; this.mode = "tie";
    this.push(CMD.STITCH, q); this.push(CMD.STITCH, p); this.push(CMD.STITCH, q); this.push(CMD.STITCH, p);
    this.mode = m;
  }
  lastDirFrom() {
    for (let i = this.ops.length - 2; i >= 0; i--) {
      const o = this.ops[i];
      if (o[0] !== CMD.STITCH) break;
      if (Math.hypot(o[1] - this.pen[0], o[2] - this.pen[1]) > 0.2) return [o[1], o[2]];
    }
    return [this.pen[0] + 1, this.pen[1]];
  }
  tieOff() { if (this.pen && this.tied) { this.tieAt(this.pen, this.lastDirFrom()); } this.tied = false; }
  runTo(p, step) {
    const a = this.pen, d = Math.hypot(p[0] - a[0], p[1] - a[1]);
    const n = Math.max(1, Math.ceil(d / step));
    for (let i = 1; i <= n; i++) this.stitch([a[0] + ((p[0] - a[0]) * i) / n, a[1] + ((p[1] - a[1]) * i) / n]);
  }
  // Moves the needle to p (mm), next stitch heading toward `next`.
  // A move travels as a run only where stitching still to come will hide
  // it (a short straight hop when the line is hidden, "nesting"; otherwise
  // a hidden route, "branching"); anything else gets tie-off, trim, jump,
  // tie-in. Hops under 0.5 mm (across a seam) are always sewn.
  moveTo(p, next) {
    const entering = this.entering;
    this.entering = false;
    if (!this.pen || this.cut) { this.push(CMD.JUMP, p); this.tieAt(p, next); this.tied = true; this.cut = false; return; }
    const d = Math.hypot(p[0] - this.pen[0], p[1] - this.pen[1]);
    if (d < 0.25) return;
    const path = d <= this.o.branchMax ? this.route?.(this.pen, p) ?? (d <= 0.5 ? [this.pen, p] : null) : null;
    if (path) {
      this.mode = "travel";
      const step = path.length === 2 && d <= this.o.nestMax ? this.o.nestStitch : 2.2;
      for (const q of path.slice(1)) this.runTo(q, step);
      if (d > this.o.nestMax || path.length > 2) this.branches = (this.branches ?? 0) + 1;
      this.mode = "";
      return;
    }
    if (d <= (this.o.jumpMax ?? 0)) {
      // A connector this short reads as part of the lettering, and a trim
      // there would leave two tails and two tie knots instead.
      this.push(CMD.JUMP, p);
      this.lockIn = !!this.o.ties;
      return;
    }
    if (this.o.trace) (this.trimLog ??= []).push({ shape: this.tag, from: this.pen, to: p, d, entry: entering });
    this.tieOff();
    this.push(CMD.TRIM, this.pen);
    this.push(CMD.JUMP, p);
    this.tieAt(p, next);
    this.tied = true;
  }
  changeColor(ci) {
    if (this.pen) { this.tieOff(); this.push(CMD.TRIM, this.pen); }
    this.colorIndex = ci;
    if (this.pen) this.push(CMD.COLOR, this.pen);
    this.cut = true;
  }
}

// Emits chains. kind: "fill" | "satin" | "underlay".
function sewChains(plan, chains, scan, kind, tag = kind) {
  plan.as(tag, () => sewChains_(plan, chains, scan, kind));
}
function sewChains_(plan, chains, scan, kind) {
  const o = plan.o, cell = plan.cell;
  const L = (kind === "underlay" ? o.underlayStitch : o.fillStitch) / cell;
  const minGap = 0.8 / cell, minRun = 0.5 / cell, minSatin = plan.minSatin ?? o.satinMinWidth / cell;
  for (const chain of chains) {
    const segs = kind === "fill" ? chain.filter((s) => Math.abs(s.ub - s.ua) >= minRun) : chain;
    if (!segs.length) continue;
    const first = segs[0];
    const pens = []; // satin needle points, for short stitching
    // The tie-in heads toward the first needle point that isn't the start
    // (a run at a shape's tip can be a single point).
    const a0 = plan.mm(scan.toXY(first.ua, first.v));
    let toward = null;
    for (let k = 0; k < segs.length && !toward; k++) for (const u of [segs[k].ua, segs[k].ub]) {
      const q = plan.mm(scan.toXY(u, segs[k].v));
      if (Math.hypot(q[0] - a0[0], q[1] - a0[1]) > 0.2) { toward = q; break; }
    }
    plan.moveTo(a0, toward ?? [a0[0] + 1, a0[1]]);
    segs.forEach((seg, k) => {
      let { ua, ub } = seg;
      const { v, row } = seg;
      const dir = ub >= ua ? 1 : -1;
      if (kind === "satin") {
        // Narrow strokes are widened to the minimum a needle can form.
        const len = Math.abs(ub - ua);
        if (len < minSatin) { const g = ((minSatin - len) / 2) * dir; ua -= g; ub += g; }
        // Short stitching: on the inside of a tight turn the needle points
        // crowd together; a stroke that would land too close to the point
        // two strokes back (same side) stops short of the edge instead.
        const endP = plan.mm(scan.toXY(ub, v));
        const back = pens.length >= 2 ? pens[pens.length - 2] : null;
        if (back && Math.hypot(endP[0] - back[0], endP[1] - back[1]) < o.satinSpacing * 0.45) ub = ua + (ub - ua) * 0.62;
        // Needle holes per 0.25 mm spot across the whole shape: where
        // sections meet (a corner of a small shape) strokes converge, so a
        // stroke whose point would make a third hole there stops short.
        if (plan.holes) {
          const hk = (q) => Math.floor(q[0] / 0.25) * 65536 + Math.floor(q[1] / 0.25);
          const u0 = ub;
          for (const f of [1, 0.85, 0.7, 0.55]) { const t = ua + (u0 - ua) * f; ub = t; if ((plan.holes.get(hk(plan.mm(scan.toXY(t, v)))) ?? 0) < 2) break; }
          const q = plan.mm(scan.toXY(ub, v)), k2 = hk(q);
          plan.holes.set(k2, (plan.holes.get(k2) ?? 0) + 1);
        }
        // Needle only at the two edges: consecutive strokes zigzag across.
        if (k === 0) { const s0 = plan.mm(scan.toXY(ua, v)); plan.stitch(s0); pens.push(s0); }
        else {
          // A stroke that starts well away from the last one (the chain steps
          // along a curved edge) gets a needle point at its start, so the
          // step doesn't add to the stroke's length.
          const s0 = plan.mm(scan.toXY(ua, v));
          const firstTo = plan.mm(scan.toXY(ua + (ub - ua) / Math.max(1, Math.ceil(Math.abs(ub - ua) / (o.satinMaxStitch / cell))), v));
          if (Math.hypot(s0[0] - plan.pen[0], s0[1] - plan.pen[1]) > 1.5 || Math.hypot(firstTo[0] - plan.pen[0], firstTo[1] - plan.pen[1]) > o.satinMaxStitch) plan.stitch(s0);
        }
        const n = Math.max(1, Math.ceil(Math.abs(ub - ua) / (o.satinMaxStitch / cell)));
        // Split strokes stagger their split points: odd rows split at the
        // half steps, which takes one more point (no part longer than 1/n).
        const off = n > 1 && row % 2 ? 0.5 : 0;
        for (let i = 1; i < n + (off ? 1 : 0); i++) plan.stitch(plan.mm(scan.toXY(ua + ((ub - ua) * (i - off)) / n, v)));
        const e = plan.mm(scan.toXY(ub, v));
        plan.stitch(e); pens.push(e);
        return;
      }
      // The turn onto a new row is shorter than the 0.3 mm the short-stitch
      // filter keeps (rows are ~0.22 mm apart), so it would be dropped and
      // the thread would cut diagonally to the row's first inner needle
      // point, leaving a sliver of the edge bare on every other row. The
      // row instead starts just far enough along that the turn is kept, with
      // room for the 0.1 mm rounding of the file (0.42 mm before rounding).
      if (plan.pen && kind === "fill") {
        const room = Math.abs(ub - ua) * 0.25;
        for (let t = 0; t <= room; t += 0.05 / cell) {
          const q = plan.mm(scan.toXY(ua + dir * t, v));
          if (Math.hypot(q[0] - plan.pen[0], q[1] - plan.pen[1]) >= 0.42) { ua += dir * t; break; }
        }
      }
      plan.stitch(plan.mm(scan.toXY(ua, v)));
      // Tatami: each row's needle points shift 3/8 of a stitch from the last
      // (as measured on professional files), so no lines show in the fill.
      const ph = kind === "underlay" ? 0 : (((row * 0.625) % 1) + 1) % 1;
      const lo = Math.min(ua, ub), hi = Math.max(ua, ub);
      let pts = [];
      if (kind === "fill" && plan.pattern && plan.pattern !== "tatami") pts = patternPoints(lo, hi, row, L, plan.pattern, minGap);
      else for (let m = Math.ceil(lo / L - ph); (m + ph) * L < hi; m++) { const u = (m + ph) * L; if (u - lo > minGap && hi - u > minGap) pts.push(u); }
      if (dir < 0) pts.reverse();
      for (const u of pts) plan.stitch(plan.mm(scan.toXY(u, v)));
      plan.stitch(plan.mm(scan.toXY(ub, v)));
    });
  }
}

// ---------- fill patterns and curved fills ----------
// Fill styles a professional picks per shape: straight tatami at an angle
// chosen for the shape; flow (curved rows that follow the shape's form, as a
// curved fill does); contour (rows echo the outline inward); radial (rows
// fan out from the center, a sunburst); gradient (rows open up across the
// shape, from full cover to light). Patterns are where the needle lands
// along the rows: the classic offset tatami, random (no lines at all),
// lines, zigzag and diamond textures.
export const FILL_STYLES = ["auto", "tatami", "flow", "contour", "radial", "gradient"];
export const FILL_PATTERNS = ["tatami", "random", "lines", "zigzag", "diamond"];

const hash01 = (n) => { let x = Math.imul(n | 0, 0x9e3779b1); x ^= x >>> 15; x = Math.imul(x, 0x85ebca77); x ^= x >>> 13; return (x >>> 0) / 4294967296; };

// Needle points along one row, between lo and hi (row units), as the fill
// pattern places them, at least minGap from both ends and from each other.
function patternPoints(lo, hi, row, L, pattern, minGap) {
  const raw = [];
  const family = (ph) => { for (let m = Math.ceil(lo / L - ph) - 1; (m + ph) * L < hi + L; m++) raw.push((m + ph) * L); };
  const frac = (v) => ((v % 1) + 1) % 1;
  switch (pattern) {
    case "random": { // each row and stitch shifted at random: the smoothest look, no lines
      const ph = hash01(row * 7919 + 13);
      for (let m = Math.ceil(lo / L - ph) - 1; (m + ph) * L < hi + L; m++) raw.push((m + ph + 0.18 * (2 * hash01(row * 104729 + m * 31 + 7) - 1)) * L);
      break;
    }
    case "lines": family(frac(row * 0.1)); break; // needle points step a tenth per row: fine diagonal lines
    case "zigzag": { const t = frac(row / 24); family(0.7 * (t < 0.5 ? 2 * t : 2 - 2 * t)); break; } // chevrons
    case "diamond": { const a = frac(row * 0.07); family(a); family(frac(-a)); break; } // two crossing families: a diamond lattice
    default: family(frac(row * 0.625)); // classic tatami: each row 5/8 of a stitch on, no lines show
  }
  raw.sort((a, b) => a - b);
  const out = [];
  for (const u of raw) if (u - lo > minGap && hi - u > minGap && (!out.length || u - out[out.length - 1] > minGap * 0.75)) out.push(u);
  return out;
}

// Exact Euclidean distance (px) from each mask pixel to the nearest pixel
// outside the mask (Felzenszwalb-Huttenlocher), for contour rows.
function edt(mask, w, h) {
  const n = Math.max(w, h), f = new Float64Array(n), dd = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  const D = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) D[i] = mask[i] ? 1e12 : 0;
  const dt = (len) => {
    let k = 0; v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
    for (let q = 1; q < len; q++) {
      let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; dd[q] = (q - v[k]) ** 2 + f[v[k]]; }
  };
  for (let x = 0; x < w; x++) { for (let y = 0; y < h; y++) f[y] = D[y * w + x]; dt(h); for (let y = 0; y < h; y++) D[y * w + x] = dd[y]; }
  for (let y = 0; y < h; y++) { for (let x = 0; x < w; x++) f[x] = D[y * w + x]; dt(w); for (let x = 0; x < w; x++) D[y * w + x] = Math.sqrt(dd[x]); }
  return D;
}

// Iso-lines of phi at the levels (k + 0.5) * sp, inside the mask (marching
// squares over pixel centers, cells with all four corners inside), linked
// into polylines. Returns [{ k, pts: [[x, y], ...], closed }] in pixel
// coordinates offset by (ox, oy).
function isoLines(phi, mask, w, h, sp, ox, oy) {
  const levels = new Map();
  const edgeKey = (x, y, vert) => 2 * (y * w + x) + (vert ? 1 : 0);
  for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
    const i = y * w + x;
    if (!mask[i] || !mask[i + 1] || !mask[i + w] || !mask[i + w + 1]) continue;
    const a = phi[i], b = phi[i + 1], c = phi[i + w + 1], d = phi[i + w];
    const lo = Math.min(a, b, c, d), hi = Math.max(a, b, c, d);
    for (let k = Math.ceil(lo / sp - 0.5); (k + 0.5) * sp <= hi; k++) {
      const L = (k + 0.5) * sp;
      if (L < lo) continue;
      const idx = (a >= L ? 1 : 0) | (b >= L ? 2 : 0) | (c >= L ? 4 : 0) | (d >= L ? 8 : 0);
      if (idx === 0 || idx === 15) continue;
      const P = {
        T: () => [edgeKey(x, y, 0), x + (L - a) / (b - a), y],
        R: () => [edgeKey(x + 1, y, 1), x + 1, y + (L - b) / (c - b)],
        B: () => [edgeKey(x, y + 1, 0), x + (L - d) / (c - d), y + 1],
        Lf: () => [edgeKey(x, y, 1), x, y + (L - a) / (d - a)],
      };
      const center = (a + b + c + d) / 4 >= L;
      const pairs = {
        1: [["Lf", "T"]], 2: [["T", "R"]], 3: [["Lf", "R"]], 4: [["R", "B"]],
        5: center ? [["T", "R"], ["B", "Lf"]] : [["Lf", "T"], ["R", "B"]],
        6: [["T", "B"]], 7: [["Lf", "B"]], 8: [["B", "Lf"]], 9: [["T", "B"]],
        10: center ? [["Lf", "T"], ["R", "B"]] : [["T", "R"], ["B", "Lf"]],
        11: [["R", "B"]], 12: [["Lf", "R"]], 13: [["T", "R"]], 14: [["Lf", "T"]],
      }[idx];
      let lv = levels.get(k);
      if (!lv) levels.set(k, (lv = []));
      for (const [e1, e2] of pairs) lv.push([P[e1](), P[e2]()]);
    }
  }
  const out = [];
  for (const [k, segs] of levels) {
    const at = new Map();
    segs.forEach((s, j) => { for (const e of s) { const l = at.get(e[0]); if (l) l.push(j); else at.set(e[0], [j]); } });
    const used = new Uint8Array(segs.length);
    const walk = (j, fromKey) => {
      const pts = [];
      let key = fromKey;
      for (;;) {
        used[j] = 1;
        const s = segs[j], [e0, e1] = s[0][0] === key ? [s[0], s[1]] : [s[1], s[0]];
        if (!pts.length) pts.push([e0[1] + ox + 0.5, e0[2] + oy + 0.5]);
        pts.push([e1[1] + ox + 0.5, e1[2] + oy + 0.5]);
        key = e1[0];
        const nx = (at.get(key) ?? []).find((q) => !used[q]);
        if (nx === undefined) return { pts, end: key };
        j = nx;
      }
    };
    // Open lines first (from an end), then closed loops.
    for (let j = 0; j < segs.length; j++) {
      if (used[j]) continue;
      const s = segs[j], end = s.find((e) => at.get(e[0]).length === 1);
      if (!end) continue;
      const { pts } = walk(j, end[0]);
      out.push({ k, pts: simplify(pts, 0.25), closed: false });
    }
    for (let j = 0; j < segs.length; j++) {
      if (used[j]) continue;
      const start = segs[j][0][0], { pts, end } = walk(j, start);
      // A loop is simplified as two halves (its two ends are one point).
      let f = 0, fd = -1; pts.forEach((q, i) => { const d = Math.hypot(q[0] - pts[0][0], q[1] - pts[0][1]); if (d > fd) { fd = d; f = i; } });
      out.push({ k, pts: f > 0 ? [...simplify(pts.slice(0, f + 1), 0.25), ...simplify(pts.slice(f), 0.25).slice(1)] : pts, closed: end === start });
    }
  }
  return out;
}

// Ramer-Douglas-Peucker: drops points within eps (px) of the line.
function simplify(pts, eps) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [i, j] = st.pop();
    const [ax, ay] = pts[i], [bx, by] = pts[j], L = Math.hypot(bx - ax, by - ay) || 1;
    let bd = -1, bk = -1;
    for (let k = i + 1; k < j; k++) { const d = Math.abs((bx - ax) * (ay - pts[k][1]) - (ax - pts[k][0]) * (by - ay)) / L; if (d > bd) { bd = d; bk = k; } }
    if (bd > eps) { keep[bk] = 1; st.push([i, bk], [bk, j]); }
  }
  return pts.filter((_, k) => keep[k]);
}

const plen = (pts) => { let s = 0; for (let k = 1; k < pts.length; k++) s += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]); return s; };

// Orders curved rows into chains that sew back and forth across
// neighboring rows (like chainRuns for straight rows): a chain starts at a
// row with no unsewn neighbor on one side, nearest the needle, and steps to
// the next row over while its end is within maxConnect.
function chainPolys(rows, pen, maxConnect, sp) {
  const cs = 2 * sp, grid = new Map();
  rows.forEach((r, j) => {
    r.used = false; r.nb = new Set();
    const pts = r.pts;
    for (let k = 0; k < pts.length; k++) {
      const a = pts[k], b = pts[k + 1] ?? a, n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / sp));
      for (let t = 0; t < n; t++) { const x = a[0] + ((b[0] - a[0]) * t) / n, y = a[1] + ((b[1] - a[1]) * t) / n, key = Math.floor(x / cs) * 100003 + Math.floor(y / cs); const l = grid.get(key); if (!l) grid.set(key, new Set([j])); else l.add(j); }
    }
  });
  for (const [key, set] of grid) {
    const gx = Math.round(key / 100003), gy = key - gx * 100003;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const o = grid.get((gx + dx) * 100003 + gy + dy); if (!o) continue;
      for (const a of set) for (const b of o) if (Math.abs(rows[a].k - rows[b].k) === 1) { rows[a].nb.add(b); rows[b].nb.add(a); }
    }
  }
  const free = (r, dir) => [...r.nb].filter((q) => !rows[q].used && rows[q].k === r.k + dir);
  const nearestOn = (r, p) => {
    if (!r.closed) { const a = r.pts[0], b = r.pts[r.pts.length - 1]; const da = Math.hypot(a[0] - p[0], a[1] - p[1]), db = Math.hypot(b[0] - p[0], b[1] - p[1]); return da <= db ? { d: da, at: 0 } : { d: db, at: -1 }; }
    let bd = Infinity, bi = 0; r.pts.forEach((q, i) => { const d = Math.hypot(q[0] - p[0], q[1] - p[1]); if (d < bd) { bd = d; bi = i; } }); return { d: bd, at: bi };
  };
  const orient = (r, at) => {
    if (!r.closed) return at === 0 ? r.pts : r.pts.slice().reverse();
    const p = r.pts.slice(0, -1); return [...p.slice(at), ...p.slice(0, at), p[at]];
  };
  const chains = [];
  let left = rows.length;
  while (left > 0) {
    let best = null, bd = Infinity, bat = 0;
    for (const r of rows) {
      if (r.used) continue;
      const edge = free(r, -1).length === 0 || free(r, 1).length === 0;
      const { d, at } = nearestOn(r, pen);
      const v = d + (edge ? 0 : 1e6);
      if (v < bd) { bd = v; best = r; bat = at; }
    }
    const chain = [];
    let cur = best, at = bat;
    const dir = free(cur, 1).length ? 1 : -1;
    for (;;) {
      cur.used = true; left--;
      const pts = orient(cur, at);
      chain.push({ pts, row: cur.k, closed: cur.closed });
      const end = pts[pts.length - 1];
      let nb = null, nd = Infinity, nat = 0;
      for (const q of free(cur, dir)) { const { d, at: a } = nearestOn(rows[q], end); if (d < nd) { nd = d; nb = rows[q]; nat = a; } }
      if (!nb || nd > maxConnect) break;
      cur = nb; at = nat;
    }
    pen = chain[chain.length - 1].pts.at(-1);
    chains.push(chain);
  }
  return chains;
}

// Sews chains of curved rows (pixel polylines). Needle points follow the
// fill pattern along each row's length; where a row bends, extra points
// keep every stitch within 0.15 mm of the curve.
function sewPolyChains(plan, chains, kind, pattern) {
  plan.as(kind, () => {
    const o = plan.o, cell = plan.cell;
    const L = (kind === "underlay" ? o.underlayStitch : o.fillStitch) / cell, minGap = 0.8 / cell, tol = 0.15 / cell, minSt = 0.9 / cell;
    for (const chain of chains) {
      const first = chain[0].pts;
      plan.moveTo(plan.mm(first[0]), plan.mm(first[Math.min(1, first.length - 1)]));
      for (const { pts: P0, row } of chain) {
        let pts = P0;
        // Keep the turn onto a new row (see sewChains_): start a little along.
        const S0 = plen(pts);
        if (plan.pen && kind !== "underlay" && S0 > 0) {
          const cum = [0]; for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
          for (let t = 0; t <= S0 * 0.25; t += 0.05 / cell) {
            const q = plan.mm(pointAt(pts, cum, t));
            if (Math.hypot(q[0] - plan.pen[0], q[1] - plan.pen[1]) >= 0.42) { if (t > 0) pts = [pointAt(pts, cum, t), ...pts.slice(cum.findIndex((c) => c > t))]; break; }
          }
        }
        const cum = [0]; for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
        const S = cum[cum.length - 1];
        // Long hop onto the row (radial: back toward the center) as stitches.
        const st = plan.mm(pts[0]);
        if (plan.pen && Math.hypot(st[0] - plan.pen[0], st[1] - plan.pen[1]) > o.fillStitch) plan.runTo(st, o.fillStitch * 0.8);
        const us = [0, ...(kind === "underlay" ? patternPoints(0, S, 0, L, "tatami0", minGap) : patternPoints(0, S, row, L, pattern, minGap)), S];
        // Refine where the chord leaves the curve.
        const out = [0];
        const refine = (ua, ub, depth) => {
          if (depth < 6 && ub - ua > 2 * minSt) {
            const A = pointAt(pts, cum, ua), B = pointAt(pts, cum, ub), Lc = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1;
            let bd = 0, bu = 0;
            for (let k = 0; k < pts.length; k++) if (cum[k] > ua && cum[k] < ub) { const d = Math.abs((B[0] - A[0]) * (A[1] - pts[k][1]) - (A[0] - pts[k][0]) * (B[1] - A[1])) / Lc; if (d > bd) { bd = d; bu = cum[k]; } }
            if (bd > tol) { const m = Math.min(ub - minSt, Math.max(ua + minSt, bu)); refine(ua, m, depth + 1); refine(m, ub, depth + 1); return; }
          }
          out.push(ub);
        };
        for (let k = 1; k < us.length; k++) refine(us[k - 1], us[k], 0);
        for (const u of out) plan.stitch(plan.mm(pointAt(pts, cum, u)));
      }
    }
  });
}
function pointAt(pts, cum, u) {
  if (u <= 0) return pts[0];
  let lo = 0, hi = cum.length - 1;
  if (u >= cum[hi]) return pts[hi];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= u) lo = m; else hi = m; }
  const t = (u - cum[lo]) / (cum[hi] - cum[lo] || 1);
  return [pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t, pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t];
}

// Extends (or, feathered, shortens) an open row's two ends along its own
// direction: pull compensation, and fur-like feathered edges.
function extendRow(pts, e0, e1) {
  if (pts.length < 2) return pts;
  const ext = (p, q, e) => { const d = Math.hypot(p[0] - q[0], p[1] - q[1]) || 1; return [p[0] + ((p[0] - q[0]) / d) * e, p[1] + ((p[1] - q[1]) / d) * e]; };
  let P = pts.slice();
  const trim = (arr, e) => { // shorten from the start by e
    let left = e;
    while (arr.length > 2) { const d = Math.hypot(arr[1][0] - arr[0][0], arr[1][1] - arr[0][1]); if (d > left) break; left -= d; arr.shift(); }
    const d = Math.hypot(arr[1][0] - arr[0][0], arr[1][1] - arr[0][1]) || 1, t = Math.min(0.9, left / d);
    arr[0] = [arr[0][0] + (arr[1][0] - arr[0][0]) * t, arr[0][1] + (arr[1][1] - arr[0][1]) * t];
    return arr;
  };
  if (e0 >= 0) P[0] = ext(P[0], P[1], e0); else P = trim(P, -e0);
  if (e1 >= 0) P[P.length - 1] = ext(P[P.length - 1], P[P.length - 2], e1); else P = trim(P.reverse(), -e1).reverse();
  return P;
}

// Flow direction for a curved fill: which way the rows run at each point.
// Two sources, as a digitizer reads them off the picture: the shape's own
// edges (rows run along the edges, as a curved fill follows a tongue or a
// collar) and the picture's texture inside the shape (rows run along the
// fur, the way hair lies: across the picture's light-to-dark changes,
// smoothed over a couple of millimeters), with the shape's long axis as a
// light default where neither says much. Returned as doubled-angle row
// normals on a coarse grid (lines have no sign), for streamRows.
function flowField(mask, w, h, D, ox, oy, cell, axis, elong, lum, gw) {
  const G = Math.max(2, Math.round(0.4 / cell)), cw = Math.ceil(w / G), ch = Math.ceil(h / G);
  const C = new Float64Array(cw * ch), S = new Float64Array(cw * ch), W = new Float64Array(cw * ch);
  const Ci = new Float64Array(cw * ch), Si = new Float64Array(cw * ch), Ti = new Float64Array(cw * ch);
  const band = 1.2 / cell;
  let trSum = 0, trN = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x; if (!mask[i]) continue;
    const ci = Math.floor(y / G) * cw + Math.floor(x / G);
    if (D[i] <= band) {
      const gx = D[i + 1] - D[i - 1], gy = D[i + w] - D[i - w];
      if (Math.hypot(gx, gy) >= 0.5) { const a = Math.atan2(gy, gx); C[ci] += Math.cos(2 * a); S[ci] += Math.sin(2 * a); W[ci] += 1; }
    }
    if (lum) {
      const X = x + ox, Y = y + oy, g = Y * gw + X;
      if (X < 1 || Y < 1 || X >= gw - 1 || Y * gw + X + gw >= lum.length) continue;
      const gx = lum[g + 1] - lum[g - 1] + 0.5 * (lum[g + 1 - gw] - lum[g - 1 - gw] + lum[g + 1 + gw] - lum[g - 1 + gw]);
      const gy = lum[g + gw] - lum[g - gw] + 0.5 * (lum[g + gw - 1] - lum[g - gw - 1] + lum[g + gw + 1] - lum[g - gw + 1]);
      const xx = gx * gx, yy = gy * gy, xy = gx * gy;
      Ci[ci] += xx - yy; Si[ci] += 2 * xy; Ti[ci] += xx + yy; trSum += xx + yy; trN++;
    }
  }
  const sig = 2 / (G * cell), R = Math.ceil(2.5 * sig), ker = []; for (let k = -R; k <= R; k++) ker.push(Math.exp(-(k * k) / (2 * sig * sig)));
  const blur = (A) => {
    const T = new Float64Array(cw * ch), U = new Float64Array(cw * ch);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { let s = 0; for (let k = -R; k <= R; k++) { const X = x + k; if (X >= 0 && X < cw) s += A[y * cw + X] * ker[k + R]; } T[y * cw + x] = s; }
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { let s = 0; for (let k = -R; k <= R; k++) { const Y = y + k; if (Y >= 0 && Y < ch) s += T[Y * cw + x] * ker[k + R]; } U[y * cw + x] = s; }
    return U;
  };
  const Cb = blur(C), Sb = blur(S), Wb = blur(W);
  const k = trN ? trN / Math.max(1e-9, trSum) : 0; // texture energy, scaled to about one per pixel
  const Cib = blur(Ci), Sib = blur(Si), Tib = blur(Ti);
  const pa = 2 * (axis + Math.PI / 2), prior = elong > 1.3 ? 0.3 : 0.1;
  const FC = new Float64Array(cw * ch), FS = new Float64Array(cw * ch);
  for (let i = 0; i < cw * ch; i++) {
    const wt = Wb[i] + k * Tib[i];
    const c = (wt > 1e-9 ? (Cb[i] + k * Cib[i]) / wt : 0) + prior * Math.cos(pa), s = (wt > 1e-9 ? (Sb[i] + k * Sib[i]) / wt : 0) + prior * Math.sin(pa);
    const m = Math.hypot(c, s) || 1; FC[i] = c / m; FS[i] = s / m;
  }
  return { G, cw, ch, FC, FS };
}

// Rows that follow the flow: evenly spaced streamlines (Jobard and Lefer)
// traced along the field, one row spacing apart. A row stops at the
// shape's edge or where it runs into a neighbor (rows that converge end
// there, as short rows do in a curved fill), and new rows start wherever a
// gap of a full spacing opens. Points are in grid pixels (offset ox, oy);
// each row notes whether each end is at the edge (for pull compensation).
function streamRows(mask, w, h, F, sp, ox, oy) {
  const { G, cw, FC, FS } = F, ch = F.ch;
  const inM = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[Math.floor(y) * w + Math.floor(x)] === 1;
  const dirAt = (x, y) => {
    const fx = Math.min(cw - 1, Math.max(0, x / G - 0.5)), fy = Math.min(ch - 1, Math.max(0, y / G - 0.5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(cw - 1, x0 + 1), y1 = Math.min(ch - 1, y0 + 1), tx = fx - x0, ty = fy - y0;
    const L = (A) => (A[y0 * cw + x0] * (1 - tx) + A[y0 * cw + x1] * tx) * (1 - ty) + (A[y1 * cw + x0] * (1 - tx) + A[y1 * cw + x1] * tx) * ty;
    const a = Math.atan2(L(FS), L(FC)) / 2; // row normal
    return [-Math.sin(a), Math.cos(a)]; // row direction
  };
  const dsep = 1.1 * sp, dtest = 0.5 * dsep, cs = dsep, grid = new Map();
  const key = (x, y) => Math.floor(x / cs) * 65536 + Math.floor(y / cs);
  const near = (x, y, d, self, selfFrom) => {
    const gx = Math.floor(x / cs), gy = Math.floor(y / cs);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const l = grid.get((gx + dx) * 65536 + gy + dy); if (!l) continue;
      for (const p of l) { if (p[2] === self && p[3] > selfFrom) continue; if ((p[0] - x) ** 2 + (p[1] - y) ** 2 < d * d) return true; }
    }
    return false;
  };
  const nearest = (x, y) => {
    let bd = cs * cs; const gx = Math.floor(x / cs), gy = Math.floor(y / cs);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) for (const p of grid.get((gx + dx) * 65536 + gy + dy) ?? []) bd = Math.min(bd, (p[0] - x) ** 2 + (p[1] - y) ** 2);
    return Math.sqrt(bd);
  };
  const add = (x, y, id, n) => { const k2 = key(x, y); const l = grid.get(k2); const p = [x, y, id, n]; if (l) l.push(p); else grid.set(k2, [p]); };
  const step = 0.8, maxN = 40000;
  const rows = [];
  const trace = (sx, sy, id) => {
    const half = (sgn) => {
      const pts = [];
      let x = sx, y = sy, [px, py] = dirAt(sx, sy); px *= sgn; py *= sgn;
      let edge = false;
      for (;;) {
        let [dx, dy] = dirAt(x, y); if (dx * px + dy * py < 0) { dx = -dx; dy = -dy; }
        let [ex, ey] = dirAt(x + dx * step * 0.5, y + dy * step * 0.5); if (ex * dx + ey * dy < 0) { ex = -ex; ey = -ey; }
        const nx = x + ex * step, ny = y + ey * step;
        if (!inM(nx, ny)) { edge = true; break; }
        // Running into another row (or back into this one, a loop) ends it.
        if (near(nx, ny, dtest, id, -1e9)) break;
        x = nx; y = ny; px = ex; py = ey; pts.push([x, y]);
        if (pts.length > maxN) break;
        // Closed back on its own start.
        if (pts.length > 20 && Math.hypot(x - sx, y - sy) < dtest) break;
      }
      return { pts, edge };
    };
    const a = half(-1), b = half(1);
    const pts = [...a.pts.reverse(), [sx, sy], ...b.pts];
    return { pts, e0: a.edge, e1: b.edge };
  };
  // A seed is good where nothing is within a spacing.
  const ok = (x, y) => inM(x, y) && !near(x, y, dsep * 0.98, -3, 0);
  const queue = [];
  const place = (sx, sy) => {
    const id = rows.length;
    const r = trace(sx, sy, id);
    if (r.pts.length < 2) { add(sx, sy, -5, 0); return; }
    r.pts.forEach((p, n) => add(p[0], p[1], id, n));
    rows.push(r); queue.push(id);
  };
  // Seed from the middle (farthest from the edges) first.
  const order = [];
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) if (mask[y * w + x]) order.push([x + 0.5, y + 0.5]);
  let qi = 0, oi = 0;
  const S0 = order.length ? order[order.length >> 1] : null;
  if (S0) place(S0[0], S0[1]);
  while (qi < queue.length || oi < order.length) {
    if (qi < queue.length) {
      const r = rows[queue[qi++]];
      for (let k = 0; k < r.pts.length; k += 2) {
        const a = r.pts[Math.max(0, k - 1)], b = r.pts[Math.min(r.pts.length - 1, k + 1)], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        const nx = -(b[1] - a[1]) / L, ny = (b[0] - a[0]) / L, [x, y] = r.pts[k];
        for (const sgn of [1, -1]) {
          const sx = x + sgn * nx * dsep, sy = y + sgn * ny * dsep;
          if (!inM(sx, sy)) continue;
          const d1 = nearest(sx, sy);
          if (d1 >= 0.98 * dsep) { place(sx, sy); continue; }
          // A gap narrower than two spacings but wider than 1.4: a row down
          // its middle, so no gap shows between rows.
          const G = dsep + d1;
          if (G < 1.4 * dsep) continue;
          const mx = x + (sgn * nx * G) / 2, my = y + (sgn * ny * G) / 2;
          if (inM(mx, my) && nearest(mx, my) >= 0.65 * dsep) place(mx, my);
        }
      }
      continue;
    }
    const [x, y] = order[oi++];
    if (ok(x, y)) place(x, y);
  }
  for (const r of rows) { r.pts = simplify(r.pts, 0.25).map((p) => [p[0] + ox, p[1] + oy]); r.closed = false; }
  return rows.filter((r) => r.pts.length >= 2);
}

// Orders flow rows into chains: from the end of each row to the nearest
// end of an unsewn row, while that is within maxConnect (the rows beside
// it); otherwise a new chain starts at the unsewn row end nearest the pen.
function chainStreams(rows, pen, maxConnect) {
  const cs = Math.max(4, maxConnect), grid = new Map();
  const key = (p) => Math.floor(p[0] / cs) * 65536 + Math.floor(p[1] / cs);
  rows.forEach((r, j) => { for (const e of [0, 1]) { const p = e ? r.pts[r.pts.length - 1] : r.pts[0], k = key(p); (grid.get(k) ?? grid.set(k, []).get(k)).push([j, e]); } r.used = false; });
  const nearestEnd = (p, rad) => {
    let best = null, bd = rad;
    const gx = Math.floor(p[0] / cs), gy = Math.floor(p[1] / cs), R = Math.ceil(rad / cs);
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) for (const [j, e] of grid.get((gx + dx) * 65536 + gy + dy) ?? []) {
      if (rows[j].used) continue; const q = e ? rows[j].pts[rows[j].pts.length - 1] : rows[j].pts[0], d = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (d < bd) { bd = d; best = [j, e]; }
    }
    return best;
  };
  const chains = [];
  let left = rows.length, chain = null;
  while (left > 0) {
    let pick = chain ? nearestEnd(pen, maxConnect) : null;
    if (!pick) {
      chain = []; chains.push(chain);
      pick = nearestEnd(pen, 64 * cs);
      if (!pick) { let bd = Infinity; rows.forEach((r, j) => { if (r.used) return; for (const e of [0, 1]) { const q = e ? r.pts[r.pts.length - 1] : r.pts[0], d = Math.hypot(q[0] - pen[0], q[1] - pen[1]); if (d < bd) { bd = d; pick = [j, e]; } } }); }
    }
    const [j, e] = pick, r = rows[j];
    r.used = true; left--;
    const pts = e ? r.pts.slice().reverse() : r.pts;
    chain.push({ pts, row: j, closed: false });
    pen = pts[pts.length - 1];
  }
  return chains;
}

// A loop traced from a ring skeleton ends next to where it started: close it.
function closeLoop(path) {
  if (path.length < 3) return path;
  const a = path[0], b = path[path.length - 1];
  return Math.hypot(a[0] - b[0], a[1] - b[1]) <= 2.5 ? [...path, a] : path;
}

// Zigzag along a path: needle points alternate `widthMM/2` either side,
// advancing `stepMM` (a tack-down).
function sewZigzag(plan, path, stepMM, widthMM) {
  if (path.length < 2) return;
  const pts = path.map((p) => plan.mm(p));
  const samples = [];
  let acc = 0;
  samples.push([pts[0], pts[1]]);
  for (let i = 1; i < pts.length; i++) {
    acc += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (acc >= stepMM) { samples.push([pts[i], pts[Math.min(pts.length - 1, i + 3)], pts[Math.max(0, i - 3)]]); acc = 0; }
  }
  const h = widthMM / 2;
  samples.forEach(([p, a, b], k) => {
    const dirA = a ?? p, dirB = b ?? p;
    let dx = dirA[0] - dirB[0], dy = dirA[1] - dirB[1];
    const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
    const side = k % 2 ? 1 : -1;
    const q = [p[0] - dy * h * side, p[1] + dx * h * side];
    if (k === 0) plan.moveTo(q, p); else plan.stitch(q);
  });
}

// Resamples a pixel path to running stitches of `stepMM`, keeping corners.
function sewRun(plan, path, stepMM, bean = false, tag = "run") {
  if (path.length < 2) return;
  plan.as(tag, () => sewRun_(plan, path, stepMM, bean));
}
function sewRun_(plan, path, stepMM, bean) {
  const pts = cleanRunPath(path, plan.cell).map((p) => plan.mm(p));
  if (pts.length < 2) return;
  plan.moveTo(pts[0], pts[1]);
  // Corners: vertices that turn more than 35 degrees get a needle drop;
  // between them the stitches are spaced evenly (shorter on curves).
  const isCorner = (i) => {
    if (i === 0 || i === pts.length - 1) return true;
    const a = pts[i - 1], b = pts[i], c = pts[i + 1], v1 = [b[0] - a[0], b[1] - a[1]], v2 = [c[0] - b[0], c[1] - b[1]];
    const L = Math.hypot(...v1) * Math.hypot(...v2);
    return !L || (v1[0] * v2[0] + v1[1] * v2[1]) / L < Math.cos((35 * Math.PI) / 180);
  };
  let piece = [pts[0]];
  const flush = () => {
    if (piece.length < 2) return;
    const L = [0]; for (let i = 1; i < piece.length; i++) L.push(L[i - 1] + Math.hypot(piece[i][0] - piece[i - 1][0], piece[i][1] - piece[i - 1][1]));
    const total = L[L.length - 1];
    if (total < 1e-6) return;
    const step = piece.length > 2 ? stepMM * 0.85 : stepMM;
    const n = Math.max(1, Math.round(total / step));
    let j = 1;
    for (let k = 1; k <= n; k++) {
      const d = (total * k) / n;
      while (j < L.length - 1 && L[j] < d) j++;
      const t = (d - L[j - 1]) / (L[j] - L[j - 1] || 1);
      const p = [piece[j - 1][0] + (piece[j][0] - piece[j - 1][0]) * t, piece[j - 1][1] + (piece[j][1] - piece[j - 1][1]) * t];
      const from = plan.pen;
      plan.stitch(p);
      if (bean && from) { plan.stitch(from); plan.stitch(p); } // bean (triple) stitch: stands out on pile
    }
  };
  for (let i = 1; i < pts.length; i++) { piece.push(pts[i]); if (isCorner(i)) { flush(); piece = [pts[i]]; } }
}

// ---------- shading, dilation, patch border ----------
// A pixel is in a blend zone when its color sits between its own thread and
// another one (not just near its own thread). Thin bands (anti-aliasing) are
// dropped: only zones at least ~0.5 mm wide count.
function findBlends(img, labels, palette, w, h, A, B, T) {
  const cache = new Map();
  const raw = new Uint8Array(w * h);
  // Only threads that are still in the design (a color folded away at
  // clean-up has no shapes: rows given to it would be gaps).
  const present = new Uint8Array(palette.length);
  for (let i = 0; i < w * h; i++) if (labels[i] !== BG) present[labels[i]] = 1;
  for (let i = 0; i < w * h; i++) {
    const l = labels[i];
    if (l === BG) continue;
    const o = i * 4, key = (img.data[o] << 16) | (img.data[o + 1] << 8) | img.data[o + 2];
    let r = cache.get(key + ":" + l);
    if (r === undefined) {
      r = null;
      const lab = rgbToLab(img.data[o], img.data[o + 1], img.data[o + 2]);
      const dl = dE(lab, palette[l]);
      if (dl > 5) {
        let bd = Infinity;
        for (let j = 0; j < palette.length; j++) {
          if (j === l || !present[j]) continue;
          const s = segDist(lab, palette[l], palette[j]);
          if (s.t > 0.12 && s.t < 0.88 && s.dist < Math.min(0.5 * dl, 9) && s.dist < bd) { bd = s.dist; r = [j, s.t]; }
        }
      }
      cache.set(key + ":" + l, r);
    }
    if (r) { A[i] = l; B[i] = r[0]; T[i] = r[1]; raw[i] = 1; }
  }
  // Opening: keep blend pixels whose 5x5 neighborhood is mostly blend.
  const keep = new Uint8Array(w * h);
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x; if (!raw[i]) continue;
    let n = 0; for (let j = -2; j <= 2; j++) for (let k = -2; k <= 2; k++) n += raw[i + j * w + k];
    if (n >= 18) keep[i] = 1;
  }
  for (let i = 0; i < w * h; i++) if (!keep[i]) A[i] = B[i] = -1;
}

// Exact Euclidean dilation (Felzenszwalb-Huttenlocher distance transform),
// so grown shapes stay round.
function dilate(mask, w, h, r) {
  const INF = 1e20, f = new Float64Array(Math.max(w, h)), d = new Float64Array(w * h);
  const edt1 = (n, get, set) => {
    const v = new Int32Array(n), z = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) f[i] = get(i);
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s;
      for (;;) { s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); if (s <= z[k] && k > 0) k--; else break; }
      if (s <= z[k]) { v[0] = q; z[0] = -INF; z[1] = INF; k = 0; continue; }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; set(q, (q - v[k]) ** 2 + f[v[k]]); }
  };
  for (let i = 0; i < w * h; i++) d[i] = mask[i] ? 0 : INF;
  for (let x = 0; x < w; x++) edt1(h, (y) => d[y * w + x], (y, val) => { d[y * w + x] = val; });
  for (let y = 0; y < h; y++) edt1(w, (x) => d[y * w + x], (x, val) => { d[y * w + x] = val; });
  const out = new Uint8Array(w * h), r2 = r * r;
  for (let i = 0; i < w * h; i++) out[i] = d[i] <= r2 ? 1 : 0;
  return out;
}

// A blend pixel needs a fill of each of its two threads that can reach it
// through the zone; otherwise it is sewn solid in its own thread.
function pruneBlends(ids, comps, w, h, A, B) {
  for (const L of new Set(comps.map((c) => c.label))) {
    const seen = new Uint8Array(w * h), q = [];
    for (let i = 0; i < w * h; i++) {
      const r = ids[i];
      if (r >= 0 && comps[r].label === L && comps[r].type === "fill") { seen[i] = 1; q.push(i); }
    }
    for (let k = 0; k < q.length; k++) {
      const i = q[k], x = i % w;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= w * h || seen[j] || !(A[j] === L || B[j] === L)) continue;
        seen[j] = 1; q.push(j);
      }
    }
    for (let i = 0; i < w * h; i++) if ((A[i] === L || B[i] === L) && !seen[i]) { A[i] = -1; B[i] = -1; }
  }
  for (let i = 0; i < w * h; i++) { const r = ids[i]; if (A[i] >= 0 && (r < 0 || comps[r].type !== "fill")) { A[i] = -1; B[i] = -1; } }
}

// Patch border: the design grown by the margin, holes filled, smoothed;
// the outer `border` mm of that shape is the satin band.
function patchBand(designPx, w, h, cell, marginMM, borderMM) {
  // Work on a grid padded so the border fits.
  const pad = Math.ceil((marginMM + borderMM + 1) / cell);
  const W = w + 2 * pad, H = h + 2 * pad;
  const m = new Uint8Array(W * H);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) m[(y + pad) * W + x + pad] = designPx[y * w + x];
  let s = dilate(m, W, H, Math.round((marginMM + borderMM) / cell));
  // Fill holes: anything not reachable from the outside.
  const out = new Uint8Array(W * H), st = [0];
  out[0] = 1;
  while (st.length) { const i = st.pop(), x = i % W, y = (i - x) / W; for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1]) if (j >= 0 && !out[j] && !s[j]) { out[j] = 1; st.push(j); } }
  for (let i = 0; i < W * H; i++) s[i] = out[i] ? 0 : 1;
  // Smooth (round off concave corners): close then open with a 1.5 mm disk.
  const r = Math.max(1, Math.round(1.5 / cell));
  const inv = (a) => a.map((v) => 1 - v);
  s = inv(dilate(inv(dilate(s, W, H, r)), W, H, r));
  const inner = inv(dilate(inv(s), W, H, Math.round(borderMM / cell)));
  const ids = new Int32Array(w * h).fill(-1);
  let x0 = w, y0 = h, x1 = -1, y1 = -1, area = 0;
  // The band is clipped to the working grid (the design is cropped with a
  // margin, so it fits except at the very edge).
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = (y + pad) * W + x + pad;
    if (s[k] && !inner[k]) { ids[y * w + x] = 0; area++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  const dist = distanceField(ids, w, h);
  // Placement line: the band's middle.
  const comp = { id: 0, label: -1, area, x0, y0, x1, y1, widthMM: borderMM };
  const centerline = closeLoop(skeletonPath(comp, ids, w, [x0, (y0 + y1) / 2]));
  // Outline for the cutting line: a thin ring 0.5 mm outside the border.
  const grown = dilate(s, W, H, Math.max(1, Math.round(0.5 / cell)));
  const ring = new Int32Array(w * h).fill(-1);
  let rx0 = w, ry0 = h, rx1 = -1, ry1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = (y + pad) * W + x + pad;
    if (grown[k] && !s[k]) { ring[y * w + x] = 0; if (x < rx0) rx0 = x; if (x > rx1) rx1 = x; if (y < ry0) ry0 = y; if (y > ry1) ry1 = y; }
  }
  const outline = closeLoop(skeletonPath({ id: 0, x0: rx0, y0: ry0, x1: rx1, y1: ry1 }, ring, w, [rx0, (ry0 + ry1) / 2]));
  return { ids, dist, comp, centerline, outline };
}

// Stipple: a random spanning tree on a grid of nodes 2*spacing apart, inside
// the stipple area; the outline of the tree's thin shape is one closed,
// non-crossing meander whose lines are `spacing` apart.
function stipplePath(designPx, w, h, cell, spacingMM, marginMM, gapMM, seed) {
  const p = Math.max(1, spacingMM / cell); // fine-grid pixel, in working pixels
  const near = dilate(designPx, w, h, Math.round(gapMM / cell));
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (designPx[y * w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return [];
  const m = marginMM / cell;
  const X0 = Math.max(0, x0 - m), Y0 = Math.max(0, y0 - m), X1 = Math.min(w - 1, x1 + m), Y1 = Math.min(h - 1, y1 + m);
  const FW = Math.floor((X1 - X0) / p), FH = Math.floor((Y1 - Y0) / p);
  // A fine cell is usable when its whole square is clear of the design gap.
  const ok = (fx, fy) => {
    if (fx < 0 || fy < 0 || fx >= FW || fy >= FH) return false;
    for (let j = 0; j <= 2; j++) for (let i = 0; i <= 2; i++) {
      const x = Math.min(w - 1, Math.round(X0 + (fx + i / 2) * p)), y = Math.min(h - 1, Math.round(Y0 + (fy + j / 2) * p));
      if (near[y * w + x]) return false;
    }
    return true;
  };
  const NW = Math.floor((FW + 1) / 2), NH = Math.floor((FH + 1) / 2);
  const node = (i, j) => ok(2 * i, 2 * j);
  const mask = new Uint8Array(FW * FH);
  const seen = new Uint8Array(NW * NH);
  const rnd = rng(seed);
  // Largest connected area only: start at the usable node with most room.
  let start = -1;
  for (let k = 0; k < NW * NH && start < 0; k++) { const i = k % NW, j = (k - i) / NW; if (node(i, j)) start = k; }
  if (start < 0) return [];
  const stack = [start]; seen[start] = 1; mask[(2 * Math.floor(start / NW)) * FW + 2 * (start % NW)] = 1;
  while (stack.length) {
    const k = stack[stack.length - 1], i = k % NW, j = (k - i) / NW;
    const opts = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([a, b]) => { const I = i + a, J = j + b; return I >= 0 && J >= 0 && I < NW && J < NH && !seen[J * NW + I] && node(I, J) && ok(2 * i + a, 2 * j + b); });
    if (!opts.length) { stack.pop(); continue; }
    const [a, b] = opts[Math.floor(rnd() * opts.length)];
    const I = i + a, J = j + b, kk = J * NW + I;
    seen[kk] = 1; mask[(2 * j + b) * FW + 2 * i + a] = 1; mask[2 * J * FW + 2 * I] = 1;
    stack.push(kk);
  }
  // Trace the outline of the mask along pixel corners (interior on the
  // right). The tree has no loops, so this is one closed curve.
  const inM = (x, y) => x >= 0 && y >= 0 && x < FW && y < FH && mask[y * FW + x] === 1;
  let sx = -1, sy = -1;
  for (let k = 0; k < FW * FH; k++) if (mask[k]) { sx = k % FW; sy = (k - sx) / FW; break; }
  // Start at the top-left corner of the first pixel, heading right.
  const pts = [];
  let cx = sx, cy = sy, dx = 1, dy = 0;
  const startState = `${cx},${cy},${dx},${dy}`;
  for (let guard = 0; guard < 8 * FW * FH + 8; guard++) {
    pts.push([cx, cy]);
    cx += dx; cy += dy;
    // Cells around corner (cx, cy) relative to heading: front-left / front-right.
    const L = (ddx, ddy) => (ddx === 1 ? [cx, cy - 1] : ddx === -1 ? [cx - 1, cy] : ddy === 1 ? [cx, cy] : [cx - 1, cy - 1]);
    const R = (ddx, ddy) => (ddx === 1 ? [cx, cy] : ddx === -1 ? [cx - 1, cy - 1] : ddy === 1 ? [cx - 1, cy] : [cx, cy - 1]);
    // Right-hand rule: turn right if possible, else straight, else left.
    const rdx = -dy, rdy = dx, ldx = dy, ldy = -dx;
    if (inM(...R(rdx, rdy)) && !inM(...L(rdx, rdy))) { dx = rdx; dy = rdy; }
    else if (inM(...R(dx, dy)) && !inM(...L(dx, dy))) { /* straight */ }
    else { dx = ldx; dy = ldy; }
    if (`${cx},${cy},${dx},${dy}` === startState) break;
  }
  // Corners to working pixels, then two rounds of corner cutting (smooth).
  let path = pts.map(([x, y]) => [X0 + x * p, Y0 + y * p]);
  for (let r = 0; r < 2; r++) {
    const q = [];
    for (let i = 0; i < path.length; i++) { const a = path[i], b = path[(i + 1) % path.length]; q.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]); }
    path = q;
  }
  return path.length ? [...path, path[0]] : path;
}

// Splits a design that is bigger than the hoop's sewing field into parts
// (rows x columns) sewn in separate hoopings. Each stitched section goes to
// the part its middle falls in; parts are re-centered on their own field and
// start with two alignment crosses on each shared edge, sewn in every part
// that shares it, so the fabric can be lined up for the next hooping.
export function splitForHoop(design, fieldW, fieldH, overlap = 10) {
  const W = design.widthMM, H = design.heightMM, b = design.bounds;
  const fits = (w, h) => w <= fieldW && h <= fieldH;
  if (fits(W, H)) return null;
  const cols = Math.max(1, Math.ceil((W - overlap) / (fieldW - overlap))), rows = Math.max(1, Math.ceil((H - overlap) / (fieldH - overlap)));
  const cw = (b.maxX - b.minX) / cols, ch = (b.maxY - b.minY) / rows;
  const parts = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) parts.push({ r, c, sections: [] });
  // Each part keeps the stitches in its own field (plus 1 mm of overlap so
  // the parts meet). Where stitching leaves the field and comes back close
  // by (fill rows turning beyond the seam), the part stitches straight
  // across the gap; otherwise it starts a new section (tied and trimmed).
  const inside = (P, x, y, h) => x >= b.minX + P.c * cw - h && x <= b.minX + (P.c + 1) * cw + h && y >= b.minY + P.r * ch - h && y <= b.minY + (P.r + 1) * ch + h;
  const lap = Math.min(1, overlap / 2);
  for (const P of parts) {
    let cur = null, last = null, lastCi = null, skipped = false;
    for (const op of design.ops) {
      if (op[0] !== CMD.STITCH) { if (op[0] !== CMD.END) { cur = null; last = null; } continue; }
      if (!inside(P, op[1], op[2], lap)) { skipped = true; continue; }
      const gap = last ? Math.hypot(op[1] - last[1], op[2] - last[2]) : Infinity;
      const cont = cur && last && lastCi === op[3] && (!skipped || gap <= 10);
      if (!cont) { cur = { ops: [], ci: op[3] }; P.sections.push(cur); }
      else if (skipped && gap > 2.5) {
        // Run along the seam in short stitches to the next row.
        const n = Math.ceil(gap / 2.5);
        for (let i = 1; i < n; i++) cur.ops.push([CMD.STITCH, last[1] + ((op[1] - last[1]) * i) / n, last[2] + ((op[2] - last[2]) * i) / n, op[3]]);
      }
      cur.ops.push(op);
      last = op; lastCi = op[3]; skipped = false;
    }
    P.sections = P.sections.filter((x) => x.ops.length > 1);
  }
  const names = rows > 1 && cols === 1 ? ["top", ...Array.from({ length: rows - 2 }, (_, i) => `middle${i + 1}`), "bottom"] : null;
  const out = [];
  for (const part of parts) {
    if (!part.sections.length) continue;
    const ops = [], colors = [];
    const ox = b.minX + (part.c + 0.5) * cw, oy = b.minY + (part.r + 0.5) * ch;
    // Alignment crosses on the shared edges (same physical spot in each part).
    const marks = [];
    const cross = (x, y) => [[x - 4, y], [x, y], [x + 4, y], [x, y], [x, y - 4], [x, y], [x, y + 4], [x, y]];
    if (part.c > 0) { const x = b.minX + part.c * cw; marks.push(cross(x, oy - ch / 4), cross(x, oy + ch / 4)); }
    if (part.c < cols - 1) { const x = b.minX + (part.c + 1) * cw; marks.push(cross(x, oy - ch / 4), cross(x, oy + ch / 4)); }
    if (part.r > 0) { const y = b.minY + part.r * ch; marks.push(cross(ox - cw / 4, y), cross(ox + cw / 4, y)); }
    if (part.r < rows - 1) { const y = b.minY + (part.r + 1) * ch; marks.push(cross(ox - cw / 4, y), cross(ox + cw / 4, y)); }
    const stopOf = new Map();
    const useColor = (ci, c) => { if (!stopOf.has(ci) || ops.length && ops[ops.length - 1]?.[3] !== stopOf.get(ci)) { if (colors.length) ops.push([CMD.TRIM, ...ops[ops.length - 1].slice(1, 3), colors.length - 1], [CMD.COLOR, ...ops[ops.length - 1].slice(1, 3), colors.length]); colors.push({ ...c }); stopOf.set(ci, colors.length - 1); } return stopOf.get(ci); };
    if (marks.length) {
      colors.push({ rgb: [20, 20, 20], hex: "#141414", thread: "alignment", kind: "alignment" });
      for (const m of marks) { ops.push([CMD.JUMP, m[0][0] - ox, m[0][1] - oy, 0]); for (const [x, y] of m) ops.push([CMD.STITCH, x - ox, y - oy, 0]); }
      stopOf.set(-1, 0);
    }
    let lastCi = null;
    for (const s of part.sections) {
      const src = design.colors[s.ci];
      if (lastCi !== s.ci) {
        if (colors.length) { const L = ops[ops.length - 1]; ops.push([CMD.TRIM, L[1], L[2], colors.length - 1], [CMD.COLOR, L[1], L[2], colors.length]); }
        colors.push({ rgb: src.rgb, hex: src.hex, thread: src.thread, kind: src.kind });
        lastCi = s.ci;
      } else if (ops.length) { const L = ops[ops.length - 1]; ops.push([CMD.TRIM, L[1], L[2], colors.length - 1]); }
      const ci = colors.length - 1;
      const pts = s.ops.map((o) => [o[1] - ox, o[2] - oy]);
      // Ties at both ends: each cut section is trimmed on its own.
      const tie = (a, toward) => { const d = Math.hypot(toward[0] - a[0], toward[1] - a[1]) || 1, q = [a[0] + ((toward[0] - a[0]) / d) * 0.7, a[1] + ((toward[1] - a[1]) / d) * 0.7]; return [q, a, q, a]; };
      ops.push([CMD.JUMP, pts[0][0], pts[0][1], ci]);
      if (pts.length > 1) for (const q of tie(pts[0], pts[1])) ops.push([CMD.STITCH, q[0], q[1], ci]);
      for (const q of pts) ops.push([CMD.STITCH, q[0], q[1], ci]);
      if (pts.length > 1) for (const q of tie(pts[pts.length - 1], pts[pts.length - 2])) ops.push([CMD.STITCH, q[0], q[1], ci]);
    }
    void useColor;
    const L = ops[ops.length - 1];
    ops.push([CMD.TRIM, L[1], L[2], L[3]], [CMD.JUMP, 0, 0, L[3]], [CMD.END, 0, 0, L[3]]);
    const d = finish(ops.map(([cmd, x, y, ci]) => [cmd, round1(x), round1(y), ci]), colors);
    const name = names ? names[part.r] : `r${part.r + 1}c${part.c + 1}`;
    out.push({ name, index: out.length + 1, design: d, offset: [round1(ox), round1(oy)], fits: fits(d.widthMM, d.heightMM) || fits(d.heightMM, d.widthMM) });
  }
  return out;
}

// ---------- main ----------
export function digitize(image, options = {}) {
  const preset = FABRICS[options.fabric ?? DEFAULTS.fabric] ?? {};
  const o = { ...DEFAULTS, ...preset, ...options };
  // Settings are clamped to sewable ranges; anything not a number falls back
  // to the material's or the default value (a cleared field must never hang
  // the digitizer or drop stitches).
  const RANGES = { widthMM: [10, 400], fillSpacing: [0.15, 2], fillStitch: [1.5, 7], satinSpacing: [0.2, 2], satinMaxWidth: [0, 12], satinMaxStitch: [3, 10], jumpMax: [0, 5],
    satinMinWidth: [0.5, 3], runMaxWidth: [0, 3], runStitch: [0.8, 5], underlaySpacing: [0.8, 6], underlayStitch: [1.5, 7], pullComp: [0, 1], underlap: [0, 3],
    layerUnder: [0, 400], needles: [0, 20], tieLength: [0.3, 1.5], nestMax: [0, 10], nestStitch: [0.8, 3], branchMax: [0, 100], minArea: [0.1, 50], patchMargin: [0.5, 15], patchBorder: [1.5, 10], colors: [0, 15] };
  for (const [k, [lo, hi]] of Object.entries(RANGES)) {
    let v = Number(o[k]);
    if (!Number.isFinite(v)) v = preset[k] ?? DEFAULTS[k];
    o[k] = Math.min(hi, Math.max(lo, v));
  }
  if (!FILL_STYLES.includes(o.fillStyle)) o.fillStyle = "auto";
  if (o.fillPattern !== "auto" && !FILL_PATTERNS.includes(o.fillPattern)) o.fillPattern = "auto";
  { const a = Number(o.fillAngle); o.fillAngle = Number.isFinite(a) && a >= 0 ? ((a % 180) + 180) % 180 : -1; }
  o.feather = o.feather !== false;
  const t0 = Date.now();

  // 1. Find the design on a coarse copy and crop to it.
  const cw = Math.min(image.width, 600), ch = Math.max(1, Math.round((image.height * cw) / image.width));
  const coarse = resample(image, 0, 0, image.width, image.height, cw, ch);
  const bgLab = o.removeBackground ? detectBackground(coarse) : null;
  const cmask = o.removeBackground || hasTransparency(coarse) ? designMask(coarse, bgLab) : new Uint8Array(cw * ch).fill(1);
  let bx0 = cw, by0 = ch, bx1 = -1, by1 = -1;
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (cmask[y * cw + x]) { if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y; }
  if (bx1 < 0) throw new Error("Nothing to stitch: the whole image looks like background. Turn off background removal or use an image with a design on it.");
  const sxk = image.width / cw, syk = image.height / ch;
  const crop = {
    x: Math.max(0, (bx0 - 1) * sxk), y: Math.max(0, (by0 - 1) * syk),
    x2: Math.min(image.width, (bx1 + 2) * sxk), y2: Math.min(image.height, (by1 + 2) * syk),
  };
  crop.w = crop.x2 - crop.x; crop.h = crop.y2 - crop.y;

  // Patches: widthMM is the whole patch; the artwork leaves room for the
  // margin and the border, and the working area grows to hold them.
  if (o.patch || o.stipple) {
    const P = (o.patch ? o.patchMargin + o.patchBorder + 1 : 0) + (o.stipple ? o.stippleMargin + 1 : 0);
    const artW = Math.max(10, Math.min(400, o.widthMM) - 2 * P);
    const k = crop.w / artW;
    crop.x -= P * k; crop.y -= P * k; crop.w += 2 * P * k; crop.h += 2 * P * k; crop.x2 = crop.x + crop.w; crop.y2 = crop.y + crop.h;
  }
  // 2. Working grid.
  let widthMM = Math.max(10, Math.min(400, o.widthMM));
  let heightMM = (widthMM * crop.h) / crop.w;
  // The height is capped like the width: a very tall image would otherwise
  // become meters of stitching.
  if (heightMM > 400) { widthMM *= 400 / heightMM; heightMM = 400; }
  let cell = Math.max(0.1, widthMM / 1400, heightMM / 1600);
  const gw = Math.max(8, Math.round(widthMM / cell));
  // The cell fits the width exactly, and the height keeps the aspect ratio.
  // A sliver under 8 cells wide is widened to 8 (as a flat one is made taller).
  if (gw * cell > widthMM + cell) widthMM = gw * cell; else cell = widthMM / gw;
  const gh = Math.max(8, Math.round(heightMM / cell));
  const img = resample(image, crop.x, crop.y, crop.w, crop.h, gw, gh);
  const mask = o.removeBackground || hasTransparency(img) ? designMask(img, bgLab, 9, o.removeHoles) : new Uint8Array(gw * gh).fill(1);

  // 3-4. Colors and clean-up.
  o.bgLab = bgLab;
  // Needles on the machine: every thread the file uses must have a needle,
  // including the basting, knockdown, patch border and cutting-line threads.
  if (o.needles > 0) {
    const extras = (o.baste ? 1 : 0) + (o.knockdown ? 1 : 0) + (o.patch ? 1 : 0) + (o.patch && o.cutLine ? 1 : 0);
    o.threadCap = Math.max(1, o.needles - extras);
  }
  const paletteLab = buildPalette(img, mask, o);
  if (!paletteLab.length) throw new Error("Nothing to stitch after removing the background.");
  let labels = labelPixels(img, mask, paletteLab);
  if (!(o.colors > 0)) dropEdgeColors(labels, gw, gh, paletteLab, bgLab);
  labels = majorityFilter(labels, gw, gh);
  absorbSpecks(labels, gw, gh, Math.max(4, o.minArea / (cell * cell)));
  let { ids, comps } = components(labels, gw, gh);
  let dist = distanceField(ids, gw, gh);
  // Hairlines (edge seams under 0.25 mm wide) can't be sewn; fold them into
  // the neighbors they run along.
  if (removeHairlines(labels, ids, comps, dist, gw, gh, 0.25 / cell)) {
    ({ ids, comps } = components(labels, gw, gh));
    dist = distanceField(ids, gw, gh);
  }
  if (!comps.length) throw new Error("Nothing to stitch: every detail is too small to sew at this size. Make the design larger or lower the smallest shape setting.");

  // Shapes that are wide in one place and thin elsewhere (a fill with its
  // outline strokes attached, ears on a head outline) are split: the thick
  // core is filled, the thin strokes become their own satins.
  if (splitThickThin(ids, comps, dist, gw, gh, (o.satinMaxWidth / 2) / cell, Math.max(4, o.minArea / (cell * cell)))) {
    comps = rebuildComps(ids, labels, gw, gh);
    dist = distanceField(ids, gw, gh);
  }

  const pcPx = o.pullComp / cell;
  const extend = (rows, pc = pcPx) => { for (const runs of rows) for (const r of runs) { r.u0 -= pc; r.u1 += pc; } return rows; };
  // Narrow satin (small lettering) pulls in less than a wide column, and
  // every 0.1 mm it grows closes counters and joins letters, so pull
  // compensation and the minimum width scale down with the stroke width
  // (full at 3 mm, about a third at 1.4 mm and below).
  const pcFor = (wMM) => (o.pullComp * Math.min(1, Math.max(0.35, (wMM - 0.6) / 2.4))) / cell;
  const minFor = (wMM) => Math.min(o.satinMinWidth, Math.max(0.6, 0.7 * wMM)) / cell;
  // 5. Stitch type per shape: run (line art), satin (strokes up to the
  //    satin width) or tatami fill.
  for (const c of comps) {
    let maxD = 0;
    const ds = [];
    for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) { const i = y * gw + x; if (ids[i] === c.id) { ds.push(dist[i]); if (dist[i] > maxD) maxD = dist[i]; } }
    ds.sort((a, b) => a - b);
    const typical = ds[Math.floor(ds.length * 0.95)] ?? maxD; // crossings of thin lines don't make them "wide"
    c.widthMM = Math.max(cell, (2 * maxD - 1) * cell);
    c.type = Math.max(cell, (2 * typical - 1) * cell) <= o.runMaxWidth ? "run" : c.widthMM <= o.satinMaxWidth + 0.25 ? "satin" : "fill";
    c.cx = (c.x0 + c.x1) / 2; c.cy = (c.y0 + c.y1) / 2;
  }
  // Neighboring letters of one thread (a word) share one stitch type, so a
  // word isn't half running stitch and half satin.
  unifyWords(comps, cell, o);
  // Stitch types set by the user per thread color: [[r, g, b, "run" | "satin" | "fill", satinSpacingMM?], ...].
  // Each palette color takes the type (and, for satin, the exact needle spacing) of the nearest listed color.
  if (Array.isArray(o.typeByColor) && o.typeByColor.length) {
    const want = o.typeByColor.map(([r, g, b, t]) => [rgbToLab(r, g, b), t]);
    const want2 = o.typeByColor.map((e, k) => [want[k][0], e[3], e[4]]);
    const ofLabel = paletteLab.map((lab) => { let be = null, bd = Infinity; for (const e of want2) { const d = dE(lab, e[0]); if (d < bd) { bd = d; be = e; } } return be; });
    for (const c of comps) {
      const [, t, sp] = ofLabel[c.label] ?? [];
      if (t === "run" || t === "satin" || t === "fill") c.type = t;
      if (Number.isFinite(sp) && sp >= 0.2) c.satinSpacing = sp;
    }
  }
  const N = comps.length;

  // 6. Shading: pixels whose color lies between two threads become a blend
  //    zone sewn by both, at the same angle, with opposite graded densities.
  const blendA = new Int16Array(gw * gh).fill(-1), blendB = new Int16Array(gw * gh).fill(-1), blendT = new Float32Array(gw * gh);
  if (o.blend && paletteLab.length > 1) { findBlends(img, labels, paletteLab, gw, gh, blendA, blendB, blendT); pruneBlends(ids, comps, gw, gh, blendA, blendB); }
  const hasBlend = new Uint8Array(N);
  for (let i = 0; i < gw * gh; i++) if (blendA[i] >= 0 && ids[i] >= 0) hasBlend[ids[i]] = 1;
  const anyBlend = hasBlend.some((v) => v);
  let lum = null; // picture brightness, for the flow of fur

  // 7. Layers. Shapes touching each other are ordered: fills below satins
  //    below line art, larger below smaller. A shape is sewn only after
  //    every shape below it, and lower layers extend under the upper ones.
  const shared = new Map(), perim = new Float64Array(N);
  const addEdge = (a, b) => { perim[a]++; if (b < 0) return; perim[b]++; const k = a < b ? a * N + b : b * N + a; shared.set(k, (shared.get(k) ?? 0) + 1); };
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    const i = y * gw + x, a = ids[i];
    if (x + 1 < gw && ids[i + 1] !== a) { if (a >= 0) addEdge(a, ids[i + 1]); else if (ids[i + 1] >= 0) addEdge(ids[i + 1], -1); }
    if (y + 1 < gh && ids[i + gw] !== a) { if (a >= 0) addEdge(a, ids[i + gw]); else if (ids[i + gw] >= 0) addEdge(ids[i + gw], -1); }
  }
  const rank = (c) => (c.type === "fill" ? 2 : c.type === "satin" ? 1 : 0) * 1e12 + c.area * 1000 + c.id / N;
  const sharedOf = (a, b) => shared.get(a < b ? a * N + b : b * N + a) ?? 0;
  const enclosed = (r, p) => perim[r] > 0 && sharedOf(r, p) / perim[r] >= 0.8;
  // r is sewn after (on top of) q. A shape enclosed by another always goes
  // on top of it (a center on its ring, a star on its sky).
  // A shape enclosed by a FILL goes on top of it (a star on its sky). An
  // outline around a fill is not a background: the fill goes below it.
  const encl = (r, q) => enclosed(r, q) && comps[q].type === "fill";
  const onTop = (r, q) => (encl(r, q) && !encl(q, r) ? true : encl(q, r) && !encl(r, q) ? false : rank(comps[r]) < rank(comps[q]));
  const below = Array.from({ length: N }, () => []), above = Array.from({ length: N }, () => []);
  const minShared = Math.max(3, 0.5 / cell);
  // Tiny shapes (slivers, dots) don't force a thread revisit: they only
  // wait for the shape that encloses them.
  const tiny = (r) => comps[r].area * cell * cell < 4;
  // The outline thread: the color whose thin shapes (satin and run) border
  // the most other colors, like the black line art of a cartoon. As a
  // professional sews it, the outline goes on top of everything it touches
  // and comes last, covering every edge where two colors meet.
  const thin = (c) => c.type !== "fill";
  let outline = -1;
  {
    const per = new Map(); let all = 0;
    for (const [k, v] of shared) {
      const a = Math.floor(k / N), b = k % N;
      if (comps[a].label === comps[b].label) continue;
      all += v;
      for (const [r, q] of [[a, b], [b, a]]) if (thin(comps[r])) per.set(comps[r].label, (per.get(comps[r].label) ?? 0) + v);
    }
    const thinArea = new Map(), area = new Map();
    for (const c of comps) { area.set(c.label, (area.get(c.label) ?? 0) + c.area); if (thin(c)) thinArea.set(c.label, (thinArea.get(c.label) ?? 0) + c.area); }
    let best = 0;
    for (const [l, v] of per) if (v > best && v >= 0.3 * all && (thinArea.get(l) ?? 0) >= 0.4 * area.get(l)) { best = v; outline = l; }
  }
  const isOutline = (c) => c.label === outline && thin(c);
  // Hard edges must hold (a detail on the shape that encloses it, satins
  // and line art over fills, the outline over its neighbors). Two fills or
  // two satins of different colors that only touch can go either way: the
  // one sewn first goes below (and extends under the other), so the order
  // that needs the fewest thread changes wins.
  const soft = Array.from({ length: N }, () => []);
  const softEdge = (a, b) => {
    const A = comps[a], B = comps[b];
    if (A.label === B.label || A.type !== B.type || A.type === "run") return false;
    if (enclosed(a, b) || enclosed(b, a) || isOutline(A) || isOutline(B) || hasBlend[a] || hasBlend[b]) return false;
    return true;
  };
  for (const [k, v] of shared) {
    if (v < minShared) continue;
    const a = Math.floor(k / N), b = k % N;
    if (softEdge(a, b)) { soft[a].push(b); soft[b].push(a); continue; }
    const [top, bot] = isOutline(comps[a]) !== isOutline(comps[b]) && !encl(isOutline(comps[a]) ? a : b, isOutline(comps[a]) ? b : a) ? (isOutline(comps[a]) ? [a, b] : [b, a]) : onTop(a, b) ? [a, b] : [b, a];
    if (tiny(top) && !enclosed(top, bot)) continue;
    below[top].push(bot); above[bot].push(top);
  }

  // Stitching masks for fills: own pixels, plus an underlap under the
  // shapes on top (up to the middle of an outline), plus the whole of small
  // enclosed details (no hole cut), plus the blend zones this color shares.
  const U = o.underlap / cell;
  const masks = new Map();
  function fillMask(P) {
    if (masks.has(P.id)) return masks.get(P.id);
    let x0 = Math.max(0, P.x0 - Math.ceil(U) - 1), y0 = Math.max(0, P.y0 - Math.ceil(U) - 1), x1 = Math.min(gw - 1, P.x1 + Math.ceil(U) + 1), y1 = Math.min(gh - 1, P.y1 + Math.ceil(U) + 1);
    const limit = new Map();
    for (const r of above[P.id]) {
      const R = comps[r];
      const whole = R.area * cell * cell <= o.layerUnder && enclosed(r, P.id);
      limit.set(r, whole ? Infinity : Math.min(U, (R.widthMM / 2 + 0.1) / cell));
      if (whole) { x0 = Math.min(x0, R.x0); y0 = Math.min(y0, R.y0); x1 = Math.max(x1, R.x1); y1 = Math.max(y1, R.y1); }
    }
    // Blend zones of this color can reach across a neighbor.
    if (hasBlend[P.id] || [...above[P.id], ...below[P.id]].some((r) => hasBlend[r])) { x0 = 0; y0 = 0; x1 = gw - 1; y1 = gh - 1; }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const m = new Uint8Array(bw * bh), d = new Float32Array(bw * bh).fill(Infinity);
    const q = [];
    for (let y = P.y0; y <= P.y1; y++) for (let x = P.x0; x <= P.x1; x++) if (ids[y * gw + x] === P.id) { const k = (y - y0) * bw + x - x0; m[k] = 1; d[k] = 0; q.push(k); }
    const L = P.label;
    for (let h = 0; h < q.length; h++) {
      const k = q[h], x = k % bw, y = (k - x) / bw;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= bw || Y >= bh) continue;
        const kk = Y * bw + X, gi = (Y + y0) * gw + X + x0, r = ids[gi];
        if (m[kk] || r < 0) continue;
        const blend = blendA[gi] >= 0 && (blendA[gi] === L || blendB[gi] === L);
        const lim = blend ? Infinity : limit.get(r);
        if (lim === undefined) continue;
        const nd = blend ? 0 : d[k] + 1;
        if (nd > lim) continue;
        m[kk] = 1; d[kk] = nd; q.push(kk);
      }
    }
    const res = { x0, y0, bw, bh, m, box: { x0, y0, x1, y1 } };
    masks.set(P.id, res);
    return res;
  }
  const thr = (row) => ((row * 0.6180339887 + 0.31) % 1 + 1) % 1;
  const inFill = (P) => {
    const M = fillMask(P), L = P.label;
    return (x, y, row) => {
      const xi = Math.floor(x) - M.x0, yi = Math.floor(y) - M.y0;
      if (xi < 0 || yi < 0 || xi >= M.bw || yi >= M.bh || !M.m[yi * M.bw + xi]) return false;
      const gi = (yi + M.y0) * gw + xi + M.x0;
      if (blendA[gi] < 0 || row === undefined) return true;
      if (blendA[gi] !== L && blendB[gi] !== L) return true;
      // Each row of a blend zone goes to exactly one of the two threads, in
      // proportion to the shade: graded densities that interlock, no gaps.
      const first = Math.min(blendA[gi], blendB[gi]);
      const wFirst = blendA[gi] === first ? 1 - blendT[gi] : blendT[gi];
      return L === first ? wFirst > thr(row) : wFirst <= thr(row);
    };
  };
  const inComp = (id, insetPx = 0) => (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    if (xi < 0 || yi < 0 || xi >= gw || yi >= gh) return false;
    const i = yi * gw + xi;
    return ids[i] === id && blendA[i] < 0 && (insetPx <= 0 || dist[i] >= insetPx);
  };

  // Fill angles, as a professional sets them: rows along the shape's length
  // (a tongue lengthwise, an ear along the ear), and touching fills at
  // clearly different angles so neighbors catch the light differently.
  // Fewer sections (fewer travels) still count. Blends share one angle.
  const fillAngle = new Float64Array(N).fill(Math.PI / 4);
  const shapeInfo = new Array(N).fill(null);
  {
    const fills = comps.filter((c) => c.type === "fill" && !hasBlend[c.id]).sort((a, b) => b.area - a.area);
    const near = Array.from({ length: N }, () => []);
    for (const [k, v] of shared) { if (v < minShared) continue; const a = Math.floor(k / N), b = k % N; near[a].push(b); near[b].push(a); }
    const chosen = new Map();
    const cands = []; for (let k = 0; k < 12; k++) cands.push((k * Math.PI) / 12);
    for (const c of fills) {
      let sx = 0, sy = 0, n = 0;
      for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) if (ids[y * gw + x] === c.id) { sx += x; sy += y; n++; }
      const mx = sx / n, my = sy / n; let xx = 0, yy = 0, xy = 0;
      for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) if (ids[y * gw + x] === c.id) { xx += (x - mx) ** 2; yy += (y - my) ** 2; xy += (x - mx) * (y - my); }
      const axis = 0.5 * Math.atan2(2 * xy, xx - yy);
      const tr = xx + yy, det = Math.sqrt(Math.max(0, ((xx - yy) / 2) ** 2 + xy * xy));
      const elong = Math.sqrt((tr / 2 + det) / Math.max(1e-9, tr / 2 - det)); // long / short axis
      const inside = inComp(c.id);
      const box = { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 };
      const secs = cands.map((a) => { const sc = scanRows(inside, box, a, 1.5 / cell, 1); return chainRuns(sc.rows, [c.cx, c.cy], sc.toXY, (4 * 1.5) / cell).length; });
      const nMin = Math.min(...secs);
      // Neighbors: fills that touch it, or that only an outline (a satin or
      // run between them) separates from it.
      const nb = new Map();
      for (const q of near[c.id]) {
        if (chosen.has(q)) nb.set(q, Math.max(nb.get(q) ?? 0, sharedOf(c.id, q)));
        if (comps[q].type !== "fill") for (const f of near[q]) if (f !== c.id && chosen.has(f)) nb.set(f, Math.max(nb.get(f) ?? 0, Math.min(sharedOf(c.id, q), sharedOf(q, f))));
      }
      const nbrs = [...nb].map(([q, v]) => [chosen.get(q), v]);
      const tot = nbrs.reduce((t, [, v]) => t + v, 0) || 1;
      const diff = (a, b) => { const d = Math.abs(a - b) % Math.PI; return Math.min(d, Math.PI - d); };
      let best = 0, bv = Infinity;
      cands.forEach((a, k) => {
        let v = 0.6 * (secs[k] - nMin);
        v += Math.min(3, elong - 1) * 2 * Math.sin(diff(a, axis)) ** 2;
        for (const [b, w] of nbrs) { const d = diff(a, b); if (d < Math.PI / 6) v += (4 * (Math.PI / 6 - d)) / (Math.PI / 6) * (w / tot); }
        v += 0.05 * Math.sin(2 * diff(a, Math.PI / 4)) ** 2; // ties: the classic 45 degrees
        if (v < bv) { bv = v; best = a; }
      });
      chosen.set(c.id, best); fillAngle[c.id] = best;
      // Convex hull area, for how solid (not hollowed, not lobed) it is.
      const bp = [];
      for (let y = c.y0; y <= c.y1; y++) { let a = -1, b = -1; for (let x = c.x0; x <= c.x1; x++) if (ids[y * gw + x] === c.id) { if (a < 0) a = x; b = x; } if (a >= 0) bp.push([a, y], [b + 1, y], [a, y + 1], [b + 1, y + 1]); }
      bp.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
      const cr = (o_, a, b) => (a[0] - o_[0]) * (b[1] - o_[1]) - (a[1] - o_[1]) * (b[0] - o_[0]);
      const lo = [], hi = [];
      for (const q of bp) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
      for (let k = bp.length - 1; k >= 0; k--) { const q = bp[k]; while (hi.length >= 2 && cr(hi[hi.length - 2], hi[hi.length - 1], q) <= 0) hi.pop(); hi.push(q); }
      const hull = [...lo.slice(0, -1), ...hi.slice(0, -1)];
      let ha = 0; for (let k = 0; k < hull.length; k++) { const a = hull[k], b = hull[(k + 1) % hull.length]; ha += a[0] * b[1] - b[0] * a[1]; }
      // Holes (shapes sewn on top of it, letters cut out of a background)
      // count as part of it: a disk with a mountain on it is still solid.
      const bw2 = c.x1 - c.x0 + 3, bh2 = c.y1 - c.y0 + 3, out = new Uint8Array(bw2 * bh2), q = [0];
      out[0] = 1;
      for (let h2 = 0; h2 < q.length; h2++) {
        const k = q[h2], x = k % bw2, y = (k - x) / bw2;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= bw2 || Y >= bh2) continue;
          const kk = Y * bw2 + X, gx = X + c.x0 - 1, gy = Y + c.y0 - 1;
          if (out[kk] || (gx >= c.x0 && gx <= c.x1 && gy >= c.y0 && gy <= c.y1 && ids[gy * gw + gx] === c.id)) continue;
          out[kk] = 1; q.push(kk);
        }
      }
      const filled = bw2 * bh2 - q.length;
      shapeInfo[c.id] = { axis, elong, solidity: filled / Math.max(1, Math.abs(ha) / 2), solid: c.area / Math.max(1, Math.abs(ha) / 2) };
    }
  }
  // Fill style per shape, as a professional picks it: small shapes plain
  // tatami; a round, solid shape with nothing on it a radial (sunburst)
  // fill; a bending or lobed organic shape (fur, a petal, a tongue) a flow
  // fill whose rows follow its form; everything else straight tatami at the
  // angle chosen above. Blends keep straight rows (their two threads
  // interlock row by row). The app's settings can force one style or angle.
  const fillStyle = new Array(N).fill("tatami"), usedStyle = new Array(N).fill(null);
  for (const c of comps) {
    if (c.type !== "fill") continue;
    if (o.fillAngle >= 0) fillAngle[c.id] = (o.fillAngle * Math.PI) / 180;
    const info = shapeInfo[c.id];
    if (hasBlend[c.id] || !info || c.applique) continue;
    if (o.fillStyle !== "auto") { fillStyle[c.id] = o.fillStyle; continue; }
    const aMM = c.area * cell * cell;
    const topEnclosed = above[c.id].some((r) => enclosed(r, c.id));
    if (aMM < 12) continue;
    if (info.elong < 1.12 && info.solid > 0.94 && aMM >= 40 && aMM <= 500 && !topEnclosed) fillStyle[c.id] = "radial";
    else if (aMM >= 25 && (info.solidity < 0.86 || info.elong >= 2.2)) fillStyle[c.id] = "flow";
  }

  // 8. Sewing order: layer by layer, batching colors so a thread is only
  //    revisited when layering requires it; nearest shape next (or from the
  //    center out, for caps).
  const plan = new Plan(o, cell);
  const sewn = new Uint8Array(N);
  let curLabel = -1;
  // Hidden travel. A move may run under stitching still to come (the shape
  // being sewn, or shapes not sewn yet), never across bare fabric, another
  // thread's finished stitching or run stitches (a single run can't hide a
  // travel). Over this thread's own finished stitching it is allowed but
  // costs 2x (it shows a little). `laid` records where top stitching has
  // landed (thread label + 1), so the finished part of the shape being sewn
  // counts as finished too.
  const laid = new Uint8Array(gw * gh);
  plan.layLabel = 0;
  plan.onLay = (a, b) => {
    const ax = a[0] / cell, ay = a[1] / cell, bx = b[0] / cell, by = b[1] / cell;
    const n = Math.ceil(Math.hypot(bx - ax, by - ay)) + 1, L = plan.layLabel;
    for (let k = 0; k <= n; k++) {
      const x = Math.floor(ax + ((bx - ax) * k) / n), y = Math.floor(ay + ((by - ay) * k) / n);
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { const X = x + i, Y = y + j; if (X >= 0 && Y >= 0 && X < gw && Y < gh) laid[Y * gw + X] = L; }
    }
  };
  const pxCost = (x, y) => {
    if (x < 0 || y < 0 || x >= gw || y >= gh) return Infinity;
    const i = y * gw + x, l = laid[i];
    if (l === plan.layLabel) return ownCost; // this thread's finished stitching: a run on top shows
    if (plan.ownArea?.(x, y)) return 1; // the object being sewn will cover it
    const r = ids[i];
    if (r < 0 || comps[r].type === "run") return Infinity;
    if (!sewn[r]) return 1; // a shape still to come covers it (even over a lower layer)
    if (l) return Infinity; // another thread's finished stitching
    return comps[r].label === curLabel ? 2 : Infinity;
  };
  // A straight hop is hidden when every 0.05 mm of it is, except within
  // 0.35 mm of the two ends (needle points sit on pull-compensated row ends).
  const endTol = 0.35 / cell;
  const hiddenLine = (p, q, A, B, maxC = 1) => {
    const L = Math.hypot(q[0] - p[0], q[1] - p[1]), n = Math.max(1, Math.ceil(L / 0.5));
    for (let k = 0; k <= n; k++) {
      const x = p[0] + ((q[0] - p[0]) * k) / n, y = p[1] + ((q[1] - p[1]) * k) / n;
      if (Math.hypot(x - A[0], y - A[1]) < endTol || Math.hypot(x - B[0], y - B[1]) < endTol) continue;
      if (pxCost(Math.floor(x), Math.floor(y)) > maxC) return false;
    }
    return true;
  };
  // Otherwise A* on a 0.3 mm grid, in the window a route no longer than
  // branchMax can reach (the ellipse around both ends), then shortcut to the
  // turning points a straight hidden line can't skip.
  const RG = Math.max(1, Math.round(0.3 / cell));
  // A run over this thread's finished stitching shows as a line on top of
  // it, so routes avoid it; only when there is no other way does a route
  // cross it, and then for at most ownMax mm: a short run over same-colour
  // satin is far less trouble than a trim (a jump thread to cut by hand on
  // machines without a trimmer), so only longer crossings become trims.
  let ownCost = Infinity;
  const ownMax = 5 / cell;
  const overOwn = (pts) => {
    let n = 0;
    for (let k = 1; k < pts.length; k++) {
      const [p, q] = [pts[k - 1], pts[k]], L = Math.hypot(q[0] - p[0], q[1] - p[1]), m = Math.max(1, Math.ceil(L / 0.5));
      for (let i = 0; i < m; i++) { const x = Math.floor(p[0] + ((q[0] - p[0]) * (i + 0.5)) / m), y = Math.floor(p[1] + ((q[1] - p[1]) * (i + 0.5)) / m); if (x >= 0 && y >= 0 && x < gw && y < gh && laid[y * gw + x] === plan.layLabel) n += L / m; }
    }
    return n;
  };
  plan.route = (a, b) => {
    ownCost = Infinity;
    const strict = route_(a, b);
    if (strict) return strict;
    ownCost = 2;
    const loose = route_(a, b);
    ownCost = Infinity;
    return loose && overOwn(loose.map((q) => [q[0] / cell, q[1] / cell])) <= ownMax ? loose : null;
  };
  const route_ = (a, b) => {
    const A = [a[0] / cell, a[1] / cell], B = [b[0] / cell, b[1] / cell];
    const d = Math.hypot(B[0] - A[0], B[1] - A[1]), maxLen = o.branchMax / cell;
    if (d > maxLen) return null;
    if (hiddenLine(A, B, A, B)) return [a, b];
    const pad = Math.sqrt(Math.max(0, maxLen * maxLen - d * d)) / 2 + RG; // the ellipse's half-width
    const cx0 = Math.max(0, Math.floor((Math.min(A[0], B[0]) - pad) / RG)), cy0 = Math.max(0, Math.floor((Math.min(A[1], B[1]) - pad) / RG));
    const cx1 = Math.min(Math.ceil(gw / RG) - 1, Math.floor((Math.max(A[0], B[0]) + pad) / RG)), cy1 = Math.min(Math.ceil(gh / RG) - 1, Math.floor((Math.max(A[1], B[1]) + pad) / RG));
    const W = cx1 - cx0 + 1, H = cy1 - cy0 + 1;
    const cellOf = (P) => Math.min(H - 1, Math.max(0, Math.floor(P[1] / RG) - cy0)) * W + Math.min(W - 1, Math.max(0, Math.floor(P[0] / RG) - cx0));
    const start = cellOf(A), goal = cellOf(B);
    const ctr = (k) => [((k % W) + cx0) * RG + RG / 2, (Math.floor(k / W) + cy0) * RG + RG / 2];
    const cost = new Float32Array(W * H).fill(-1);
    const costOf = (k) => {
      if (cost[k] >= 0) return cost[k];
      const [x, y] = ctr(k);
      if (Math.hypot(x - A[0], y - A[1]) + Math.hypot(x - B[0], y - B[1]) > maxLen + 2 * RG) return (cost[k] = Infinity); // too far round
      const c = Math.hypot(x - A[0], y - A[1]) < endTol || Math.hypot(x - B[0], y - B[1]) < endTol ? 1 : pxCost(Math.min(gw - 1, Math.floor(x)), Math.min(gh - 1, Math.floor(y)));
      return (cost[k] = c);
    };
    const gx = goal % W, gy = Math.floor(goal / W);
    const h = (k) => Math.hypot((k % W) - gx, Math.floor(k / W) - gy);
    const g = new Float32Array(W * H).fill(Infinity), from = new Int32Array(W * H).fill(-1);
    // Binary heap of cells keyed by f = g + h.
    const hk = [], hv = [];
    const push = (k, f) => { hk.push(k); hv.push(f); let i = hk.length - 1; while (i > 0) { const q = (i - 1) >> 1; if (hv[q] <= f) break; hk[i] = hk[q]; hv[i] = hv[q]; i = q; } hk[i] = k; hv[i] = f; };
    const pop = () => { const top = hk[0], lk = hk.pop(), lv = hv.pop(), n = hk.length; if (n) { let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i, mv = lv; if (l < n && hv[l] < mv) { m = l; mv = hv[l]; } if (r < n && hv[r] < mv) m = r; if (m === i) break; hk[i] = hk[m]; hv[i] = hv[m]; i = m; } hk[i] = lk; hv[i] = lv; } return top; };
    g[start] = 0; push(start, h(start));
    let found = false;
    while (hk.length) {
      const fk = hv[0], k = pop();
      if (k === goal) { found = true; break; }
      const x = k % W, y = (k - x) / W, gk = g[k];
      if (fk - h(k) > gk + 1e-6) continue; // stale entry
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
        const kk = Y * W + X, c = kk === goal ? 1 : costOf(kk);
        if (c === Infinity) continue;
        const nd = gk + (dx && dy ? Math.SQRT2 : 1) * c;
        if (nd < g[kk]) { g[kk] = nd; from[kk] = k; push(kk, nd + h(kk)); }
      }
    }
    if (!found) return null;
    const cells = [];
    for (let k = goal; k !== -1; k = from[k]) cells.push(k);
    cells.reverse();
    const pts = cells.map(ctr), cc = cells.map((k) => (k === start || k === goal ? 1 : costOf(k)));
    pts[0] = A; pts[pts.length - 1] = B;
    // A shortcut may not cross anything costlier than the cells it skips.
    const out = [A];
    let i = 0;
    while (i < pts.length - 1) {
      const m = [];
      for (let k = i, v = 1; k < pts.length; k++) m[k] = v = Math.max(v, cc[k]);
      let j = pts.length - 1;
      while (j > i + 1 && !hiddenLine(pts[i], pts[j], A, B, m[j])) j--;
      out.push(pts[j]); i = j;
    }
    let len = 0; for (let k = 1; k < out.length; k++) len += Math.hypot(out[k][0] - out[k - 1][0], out[k][1] - out[k - 1][1]);
    return len <= maxLen ? out.map((q) => [q[0] * cell, q[1] * cell]) : null;
  };
  const penPx = () => (plan.pen ? [plan.pen[0] / cell, plan.pen[1] / cell] : [gw / 2, gh / 2]);
  const stops = [];
  const newStop = (rgb, thread, kind = "design") => { plan.changeColor(stops.length); stops.push({ rgb, hex: hex(rgb), thread, kind, opsFrom: plan.ops.length }); };

  // Basting box: a long-stitch box 5 mm outside the design, sewn first, to
  // hold fabric and topping to the stabilizer (removed after sewing).
  if (o.baste) {
    let x0 = gw, y0 = gh, x1 = 0, y1 = 0;
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) if (ids[y * gw + x] >= 0) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const m = 5 / cell;
    const box = [[x0 - m, y0 - m], [x1 + m, y0 - m], [x1 + m, y1 + m], [x0 - m, y1 + m], [x0 - m, y0 - m]].map((p) => plan.mm(p));
    newStop(o.basteColor ?? [230, 230, 230], "baste", "baste");
    plan.ownArea = null;
    plan.moveTo(box[0], box[1]);
    for (const q of box.slice(1)) plan.runTo(q, 4); // long stitches, easy to unpick
  }

  // Pile fabrics: knockdown lattice first, in the fabric's color.
  const designPx = new Uint8Array(gw * gh);
  for (let i = 0; i < gw * gh; i++) designPx[i] = ids[i] >= 0 ? 1 : 0;
  if (o.knockdown) {
    const kd = dilate(designPx, gw, gh, Math.round(3 / cell)); // Embrilliance default: 3 mm past the design
    const rgb = o.knockdownColor ?? [205, 205, 205];
    newStop(rgb, "knockdown", "knockdown");
    plan.ownArea = (x, y) => kd[y * gw + x] === 1;
    for (const a of [Math.PI / 4, -Math.PI / 4]) {
      const sc = scanRows((x, y) => { const xi = Math.floor(x), yi = Math.floor(y); return xi >= 0 && yi >= 0 && xi < gw && yi < gh && kd[yi * gw + xi] === 1; }, { x0: 0, y0: 0, x1: gw - 1, y1: gh - 1 }, a, 1.6 / cell);
      sewChains(plan, chainRuns(sc.rows, penPx(), sc.toXY, 4 / cell), sc, "underlay");
    }
  }

  // Patches: the border shape, and a placement line sewn first.
  let patch = null;
  if (o.patch) {
    patch = patchBand(designPx, gw, gh, cell, o.patchMargin, o.patchBorder);
    const darkest = paletteLab.reduce((b, p, i) => (p[0] < paletteLab[b][0] ? i : b), 0);
    patch.rgb = o.patchColor ?? labToRgb(...paletteLab[darkest]);
    // As on professional twill patches: guide line (machine stops so the
    // twill can be placed), then a zigzag tack-down 2.5 mm wide advancing
    // 1 mm, then the satin border, then the artwork.
    newStop(patch.rgb, "border", "placement");
    plan.ownArea = null;
    sewRun(plan, patch.centerline, 2.0);
    newStop(patch.rgb, "border", "tackdown");
    plan.ownArea = (x, y) => patch.ids[y * gw + x] === 0;
    sewZigzag(plan, patch.centerline, 1.0, 2.5);
    plan.layLabel = 255; // never travelled over
    sewSatinShape(patch.comp, patch.ids, patch.dist, true);
  }

  // Applique: large flat fills are cut from fabric instead of stitched.
  // As on professional applique files (and grouped by step across pieces,
  // so the machine stops as few times as possible): placement lines for
  // every piece (machine stops: lay the fabric), tack-down (stop: trim the
  // fabric close), then each piece's satin cover in its place in the order.
  const appliques = [];
  if (o.applique) {
    for (const c of comps) {
      if (c.type !== "fill" || hasBlend[c.id] || c.area * cell * cell < o.appliqueMinArea) continue;
      const line = closeLoop(ringPath(c, 0.3));
      if (line.length < 8) continue;
      c.applique = true;
      appliques.push({ c, line, tack: closeLoop(ringPath(c, Math.min(1.2, o.appliqueCover * 0.4))) });
    }
    const byLabel = new Map();
    for (const a of appliques) (byLabel.get(a.c.label) ?? byLabel.set(a.c.label, []).get(a.c.label)).push(a);
    for (const [label, list] of byLabel) {
      const rgb = labToRgb(...paletteLab[label]);
      newStop(rgb, label, "applique-placement");
      plan.ownArea = null;
      for (const a of list) { plan.tag = a.c.id; sewRun(plan, a.line, 2.0); }
      newStop(rgb, label, "applique-tackdown");
      for (const a of list) { plan.tag = a.c.id; sewZigzag(plan, a.tack, 1.0, 1.2); }
    }
  }
  function ringPath(c, insetMM) {
    const inset = insetMM / cell, ring = new Int32Array(gw * gh).fill(-1);
    for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) { const i = y * gw + x; if (ids[i] === c.id && dist[i] >= inset && dist[i] < inset + 1.5) ring[i] = 0; }
    return skeletonPath({ id: 0, x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 }, ring, gw, penPx());
  }

  const remaining = below.map((b) => b.length);
  const hardAbove = above.map((a) => a.slice()); // soft edges are added to above[] as shapes are sewn
  const avail = new Set(comps.filter((c) => remaining[c.id] === 0).map((c) => c.id));
  // Next thread: the one with the most area ready to sew, minus what is
  // still blocked (so a color isn't started only to be revisited). Threads
  // that can be finished in this stop come first; the outline waits until
  // every other thread that can go is done.
  const scoreLabels = (av, sw) => {
    const score = new Map(), blocked = new Map();
    for (const r of av) score.set(comps[r].label, (score.get(comps[r].label) ?? 0) + comps[r].area);
    for (const c of comps) if (!sw[c.id] && !av.has(c.id) && score.has(c.label)) blocked.set(c.label, (blocked.get(c.label) ?? 0) + c.area);
    const outlineOnly = (l) => l === outline && score.size > 1 && [...av].every((r) => comps[r].label !== l || isOutline(comps[r]));
    const out = new Map();
    for (const [l, a] of score) out.set(l, (outlineOnly(l) ? -1e13 : 0) + (blocked.has(l) ? 0 : 1e12) + a - 0.5 * (blocked.get(l) ?? 0));
    return out;
  };
  const bestOf = (sc) => { let bl = -1, bs = -Infinity; for (const [l, v] of sc) if (v > bs) { bs = v; bl = l; } return bl; };
  const release = (av, sw, rem) => { let br = -1, bv = Infinity; for (const c of comps) if (!sw[c.id] && rem[c.id] < bv) { bv = rem[c.id]; br = c.id; } av.add(br); };
  // Thread stops needed from here if `first` is sewn next and the plain
  // rule above picks every thread after it (layering only: the order within
  // a thread doesn't change the count).
  const stopsIf = (first) => {
    const rem = remaining.slice(), sw = sewn.slice(), av = new Set(avail);
    let left = 0; for (let r = 0; r < N; r++) if (!sw[r]) left++;
    let cur = first, n = 1;
    while (left > 0) {
      if (!av.size) release(av, sw, rem);
      let cand = [...av].filter((r) => comps[r].label === cur);
      if (!cand.length) { cur = bestOf(scoreLabels(av, sw)); n++; cand = [...av].filter((r) => comps[r].label === cur); }
      for (const r of cand) { av.delete(r); sw[r] = 1; left--; for (const q of hardAbove[r]) if (--rem[q] === 0 && !sw[q]) av.add(q); }
    }
    return n;
  };
  const center = [gw / 2, gh / 2];
  let done = 0;
  const sewOrder = []; // shape ids in sewing order (for the vector export)
  while (done < N) {
    if (!avail.size) {
      // A layering cycle (rare): release the shape with the fewest waits.
      release(avail, sewn, remaining);
    }
    let cand = [...avail].filter((r) => comps[r].label === curLabel);
    if (!cand.length) {
      // Next thread: the one that leaves the fewest thread changes for the
      // whole design (each choice is played out to the end), then the plain
      // rule's favorite. The outline still comes last.
      const sc = scoreLabels(avail, sewn);
      let bl = -1, bn = Infinity, bs = -Infinity;
      for (const [l, v] of sc) {
        const n = v < -1e12 ? Infinity : stopsIf(l);
        if (n < bn || (n === bn && v > bs)) { bn = n; bs = v; bl = l; }
      }
      if (bl < 0) bl = bestOf(sc);
      curLabel = bl;
      newStop(labToRgb(...paletteLab[bl]), bl);
      cand = [...avail].filter((r) => comps[r].label === curLabel);
    }
    const p = penPx();
    let next = cand[0], nd = Infinity;
    for (const r of cand) {
      const c = comps[r];
      const d = o.centerOut ? Math.hypot(c.cx - center[0], c.cy - center[1]) : Math.hypot(Math.max(c.x0 - p[0], 0, p[0] - c.x1), Math.max(c.y0 - p[1], 0, p[1] - c.y1));
      if (d < nd) { nd = d; next = r; }
    }
    avail.delete(next);
    comps[next].stop = stops.length - 1;
    sewOrder.push(next);
    // Soft neighbors still to come go on top of this shape.
    for (const r of soft[next]) if (!sewn[r]) { above[next].push(r); below[r].push(next); }
    sewShape(comps[next]);
    sewn[next] = 1; done++;
    // (A shape released early from a layering cycle is already sewn.)
    for (const r of hardAbove[next]) if (--remaining[r] === 0 && !sewn[r]) avail.add(r);
  }

  if (o.stipple) {
    // Background stipple: a meander that never crosses itself, kept a clear
    // gap away from the design, sewn last in the main thread.
    const path = stipplePath(designPx, gw, gh, cell, o.stippleSpacing, o.stippleMargin, o.stippleGap, 7);
    if (path.length > 2) {
      const main = comps.reduce((b, c) => (c.area > b.area ? c : b), comps[0]).label;
      newStop(labToRgb(...paletteLab[main]), main, "stipple");
      plan.ownArea = null;
      plan.laying = true;
      sewRun(plan, path, 2.5);
      plan.laying = false;
    }
  }

  if (patch && o.cutLine) {
    // Cutting line: a 2 mm run just outside the border, for cutting out.
    newStop(o.cutLineColor ?? [34, 160, 64], "cutline", "cutline");
    plan.ownArea = null;
    sewRun(plan, patch.outline, 2.0);
  }
  plan.tieOff();
  plan.push(CMD.END, plan.pen);

  function sewShape(c) {
    plan.ownArea = null;
    plan.tag = c.id;
    plan.layLabel = c.label + 1;
    plan.entering = true;
    // A line drawn 0.6 mm or wider (a highlight, a whisker) is sewn as a
    // bean (triple) stitch: a single run is a hairline that sinks into the
    // fabric and looks broken next to satin and fill.
    if (c.type === "run") { plan.laying = true; sewRun(plan, skeletonPath(c, ids, gw, penPx()), o.runStitch, o.bean || c.widthMM >= 0.6); plan.laying = false; return; }
    if (c.type === "satin") { plan.ownArea = (x, y) => ids[y * gw + x] === c.id; sewSatinShape(c, ids, dist, o.underlay); return; }
    if (c.applique) {
      // Cover: a satin band over the fabric's raw edge (no underlay: the
      // tack-down holds the fabric).
      const band = new Int32Array(gw * gh).fill(-1), w = o.appliqueCover / cell;
      for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) { const i = y * gw + x; if (ids[i] === c.id && dist[i] <= w) band[i] = c.id; }
      plan.ownArea = (x, y) => band[y * gw + x] === c.id;
      sewSatinShape({ ...c, widthMM: o.appliqueCover }, band, distanceField(band, gw, gh), false);
      return;
    }
    const inside = inFill(c);
    plan.ownArea = (x, y) => inside(x + 0.5, y + 0.5);
    const M = fillMask(c), box = M.box;
    // Fill angle: chosen per shape above (blends share one angle).
    const angle = fillAngle[c.id];
    const sp = o.fillSpacing / cell;
    let style = fillStyle[c.id];
    let polyRows = null;
    if (style === "flow" || style === "contour" || style === "radial") {
      polyRows = style === "radial" ? radialRows(c, M, sp) : curvedRows(c, M, sp, style);
      if (!polyRows || !polyRows.length) { style = "tatami"; polyRows = null; }
    }
    usedStyle[c.id] = style;
    const pattern = o.fillPattern === "auto" ? (style === "flow" || style === "contour" ? "random" : "tatami") : o.fillPattern;
    if (o.underlay) {
      // Edge run first (even coverage at the edges, as a crayon works the
      // outline), then the crossing tatami lattice. A gradient fades to an
      // open fill, so it gets the edge run alone (a lattice would show).
      edgeRun(c, ids, dist, 0.6, 2.5);
      if (style !== "gradient") {
        const sc = scanRows(inComp(c.id, 0.6 / cell), { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 }, angle + Math.PI / 2, o.underlaySpacing / cell);
        sewChains(plan, chainRuns(sc.rows, penPx(), sc.toXY, 4 / cell), sc, "underlay");
      }
    }
    plan.laying = true;
    plan.pattern = pattern;
    if (polyRows) {
      const chains = style === "radial" ? polyRows : style === "flow" ? chainStreams(polyRows, penPx(), 3 * sp + 1 / cell) : chainPolys(polyRows, penPx(), 3 * sp + 1 / cell, sp);
      sewPolyChains(plan, chains, "fill", pattern);
    } else {
      const sc = scanRows(inside, box, angle, sp);
      let rows = sc.rows;
      if (style === "gradient") rows = gradientRows(rows);
      featherRows(c, rows, sc);
      sewChains(plan, chainRuns(rows, penPx(), sc.toXY, (style === "gradient" ? 8 : 3) * sp + 1 / cell), sc, "fill");
    }
    plan.pattern = null;
    plan.laying = false;
  }

  // Row ends: pull compensation, and where two shaded fills meet (fur, a
  // painted look) feathered edges: each row ends a little short of or past
  // the boundary at random, so the colors mesh as hair does instead of
  // meeting on a hard line (Embrilliance's feathering, used for fur).
  function endExt(c, end, prev, key) {
    let e = pcPx;
    if (!o.feather || !(anyBlend || fillStyle[c.id] === "flow")) return e;
    const dx = end[0] - prev[0], dy = end[1] - prev[1], L = Math.hypot(dx, dy) || 1;
    const px = Math.floor(end[0] + (dx / L) * (0.4 / cell)), py = Math.floor(end[1] + (dy / L) * (0.4 / cell));
    if (px < 0 || py < 0 || px >= gw || py >= gh) return e;
    const r = ids[py * gw + px];
    if (r < 0 || r === c.id || !soft[c.id].includes(r)) return e;
    return e + Math.max(-0.7 * U, (hash01(key * 2654435761 + c.id * 40503) * 0.8 - 0.3) / cell);
  }
  function featherRows(c, rows, sc) {
    for (const runs of rows) runs.forEach((r, j) => {
      const a = sc.toXY(r.u0, r.v), b = sc.toXY(r.u1, r.v);
      const ea = endExt(c, a, b, r.row * 64 + j * 2), eb = endExt(c, b, a, r.row * 64 + j * 2 + 1);
      r.u0 -= ea; r.u1 += eb;
      if (r.u1 < r.u0) { const m = (r.u0 + r.u1) / 2; r.u0 = r.u1 = m; }
    });
    return rows;
  }
  // Gradient: rows open up from full cover on one side to about a quarter
  // on the other (row spacing growing row by row), for shading.
  function gradientRows(rows) {
    if (rows.length < 4) return rows;
    const r0 = rows[0][0].row, r1 = rows[rows.length - 1][0].row, out = [];
    let acc = 1;
    for (const runs of rows) {
      const t = (runs[0].row - r0) / Math.max(1, r1 - r0);
      acc += 1 / (1 + 3 * t);
      if (acc >= 1) { acc -= 1; out.push(runs); }
    }
    return out;
  }
  // Curved rows: flow (rows follow the shape's form) or contour (rows echo
  // the outline inward), as level lines on the shape's stitching mask.
  function curvedRows(c, M, sp, style) {
    const { bw, bh, m } = M;
    const D = edt(m, bw, bh);
    let rows;
    if (style === "flow") {
      const info = shapeInfo[c.id];
      if (!info) return null;
      if (!lum) { lum = new Float32Array(gw * gh); for (let i = 0; i < gw * gh; i++) lum[i] = 0.3 * img.data[4 * i] + 0.59 * img.data[4 * i + 1] + 0.11 * img.data[4 * i + 2]; }
      rows = streamRows(m, bw, bh, flowField(m, bw, bh, D, M.x0, M.y0, cell, info.axis, info.elong, lum, gw), sp, M.x0, M.y0);
    } else rows = isoLines(D, m, bw, bh, sp, M.x0, M.y0);
    rows = rows.filter((r) => r.pts.length >= 2 && plen(r.pts) >= 0.4 / cell);
    rows.forEach((r, j) => {
      if (r.closed) return;
      const P = r.pts, n = P.length;
      // Flow rows that end against another row (not at the edge) get no pull compensation.
      const e0 = r.e0 === false ? 0 : endExt(c, P[0], P[1], j * 2 + (r.k ?? 0) * 977), e1 = r.e1 === false ? 0 : endExt(c, P[n - 1], P[n - 2], j * 2 + 1 + (r.k ?? 0) * 977);
      r.pts = extendRow(P, e0, e1);
    });
    return rows;
  }
  // Radial (sunburst): rays from the shape's center out to its edge. Rays
  // drop out toward the center in halves (every other ray stops at half
  // the radius, and so on), so the rows stay about one spacing apart and
  // the center doesn't pile up. Sewn out along one ray and back in along
  // the next.
  function radialRows(c, M, sp) {
    const { bw, bh, m, x0, y0 } = M;
    const inM = (x, y) => { const xi = Math.floor(x) - x0, yi = Math.floor(y) - y0; return xi >= 0 && yi >= 0 && xi < bw && yi < bh && m[yi * bw + xi] === 1; };
    let sx = 0, sy = 0, n = 0;
    for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) if (ids[y * gw + x] === c.id) { sx += x + 0.5; sy += y + 0.5; n++; }
    const cx = sx / n, cy = sy / n;
    if (!inM(cx, cy)) return null;
    let Rmax = 0;
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (m[y * bw + x]) Rmax = Math.max(Rmax, Math.hypot(x + x0 + 0.5 - cx, y + y0 + 0.5 - cy));
    const nr = 2 ** Math.max(3, Math.ceil(Math.log2((2 * Math.PI * Rmax) / (1.2 * sp)))), dA = (2 * Math.PI) / nr, rc = 0.3 / cell;
    const rays = [];
    for (let j = 0; j < nr; j++) {
      let tz = 0; if (j === 0) tz = Math.log2(nr); else while (!((j >> tz) & 1)) tz++;
      const a = j * dA, ca = Math.cos(a), sa = Math.sin(a);
      const r0 = Math.max(rc, (0.6 * sp) / (2 ** tz * dA));
      if (!inM(cx + ca * r0, cy + sa * r0)) continue;
      let r = r0; while (r < Rmax + 2 && inM(cx + ca * (r + 0.5), cy + sa * (r + 0.5))) r += 0.5;
      if (r - r0 < 0.4 / cell) continue;
      r += pcPx;
      rays.push({ pts: [[cx + ca * r0, cy + sa * r0], [cx + ca * r, cy + sa * r]], row: j, closed: false });
    }
    rays.forEach((ray, k) => { if (k % 2) ray.pts.reverse(); });
    // One chain while the hop between rays stays on the shape.
    const chains = [];
    let cur = null;
    for (const ray of rays) {
      const a = cur?.at(-1).pts.at(-1), b = ray.pts[0];
      let ok = !!a;
      if (a) {
        const L = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.ceil(L * 2), skip = pcPx + 1.5;
        for (let t = 1; t < n && ok; t++) { const d = (L * t) / n; if (d > skip && L - d > skip) ok = inM(a[0] + ((b[0] - a[0]) * t) / n, a[1] + ((b[1] - a[1]) * t) / n); }
      }
      if (!ok) chains.push((cur = []));
      cur.push(ray);
    }
    return chains;
  }

  // Satin, section by section, each following the local stroke direction.
  // A running stitch just inside a shape's edge (edge-run underlay).
  function edgeRun(c, ids_, dist_, insetMM, stepMM) {
    const inset = insetMM / cell;
    const ring = new Int32Array(gw * gh).fill(-1);
    let n = 0;
    for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) {
      const i = y * gw + x;
      if (ids_[i] === c.id && dist_[i] >= inset && dist_[i] < inset + 1.5) { ring[i] = 0; n++; }
    }
    if (n > 10) sewRun(plan, closeLoop(skeletonPath({ id: 0, x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 }, ring, gw, penPx())), stepMM, false, "underlay");
  }

  // Is the shape a stroke (long for its width)? Then its satin follows its
  // centerline as columns.
  function columnPlan(c, ids_, dist_) {
    if (o.columns === false) return null;
    const g = skeletonGraph(c, ids_, dist_, gw);
    if (!g.branches.length) return null;
    const paths = columnPaths(g);
    let total = 0;
    const hws = [];
    for (const P of paths) for (let k = 0; k < P.pts.length; k++) {
      const [x, y] = P.pts[k];
      hws.push(dist_[Math.floor(y) * gw + Math.floor(x)] || 1);
      if (k) total += Math.hypot(x - P.pts[k - 1][0], y - P.pts[k - 1][1]);
    }
    hws.sort((a, b) => a - b);
    const hw = hws[hws.length >> 1];
    if (total < 3.5 * 2 * hw) return null; // a blob, not a stroke
    return { g, paths, widthMM: Math.max(cell, (2 * hw - 1) * cell) };
  }

  // Column satin: each path gets underlay out to its far end and satin back
  // over it; paths branching off are sewn where the satin reaches them, so
  // the needle never has to travel back over finished satin.
  function sewColumns(c, ids_, dist_, underlay, col) {
    const { g, paths, widthMM } = col;
    const narrow = widthMM < 2 ? 1 + 0.3 * Math.min(1, 2 - widthMM) : 1;
    const spPx = (c.satinSpacing ?? o.satinSpacing * narrow) / 2 / cell;
    for (const P of paths) P.strokes = columnStrokes(P, g.nodes, c, ids_, dist_, gw, spPx);
    // Underlay by width (professional small-text practice: a center run only
    // under narrow columns, since zigzag or edge runs poke out at their
    // edges; zigzag from 2 mm, edge runs from 2.5 mm).
    const zig = underlay && widthMM >= 2, center = underlay && widthMM >= 1 && !zig;
    const minPx = minFor(widthMM), maxPx = o.satinMaxStitch / cell, shortPx = (o.satinSpacing * 0.45) / cell, pc = pcFor(widthMM);
    // Needle point on one side of a stroke: pull compensation and minimum width.
    const needle = (st, sideA) => {
      const [a, b] = sideA ? [st.A, st.B] : [st.B, st.A];
      const dx = a[0] - b[0], dy = a[1] - b[1], L = Math.hypot(dx, dy) || 1, ext = pc + Math.max(0, (minPx - L) / 2);
      return [a[0] + (dx / L) * ext, a[1] + (dy / L) * ext];
    };
    let side = null, back1 = null, back2 = null;
    // Needle holes per 0.25 mm cell: where strokes converge (the inside of
    // a tight turn, a fan) a point steps in along its stroke to a free cell,
    // or the stroke is left out, so holes never pile up in one spot.
    const HC = 0.25 / cell, holes = new Map();
    const hk = (q) => Math.floor(q[0] / HC) * 65536 + Math.floor(q[1] / HC);
    const satinStroke = (st) => {
      if (side === null) {
        const pen = penPx(), a = needle(st, true), b = needle(st, false);
        side = Math.hypot(a[0] - pen[0], a[1] - pen[1]) <= Math.hypot(b[0] - pen[0], b[1] - pen[1]);
        const e = side ? a : b;
        plan.moveTo(plan.mm(e), plan.mm(side ? b : a));
        back1 = e; back2 = null;
      }
      let q = needle(st, !side);
      // Short stitching: on the inside of a turn, a needle point that would
      // land on the one before it (same side) stops short of the edge.
      if (back2 && Math.hypot(q[0] - back2[0], q[1] - back2[1]) < shortPx) { const r = needle(st, side); q = [r[0] + (q[0] - r[0]) * 0.62, r[1] + (q[1] - r[1]) * 0.62]; }
      if ((holes.get(hk(q)) ?? 0) >= 2) {
        const r = needle(st, side), q0 = q;
        q = null;
        for (const f of [0.8, 0.6, 0.4]) { const t = [r[0] + (q0[0] - r[0]) * f, r[1] + (q0[1] - r[1]) * f]; if ((holes.get(hk(t)) ?? 0) < 2) { q = t; break; } }
        if (!q) return;
      }
      side = !side;
      holes.set(hk(q), (holes.get(hk(q)) ?? 0) + 1);
      const f = back1, m = Math.max(1, Math.ceil(Math.hypot(q[0] - f[0], q[1] - f[1]) / maxPx));
      plan.as("satin", () => { for (let i = 1; i < m; i++) plan.stitch(plan.mm([f[0] + ((q[0] - f[0]) * i) / m, f[1] + ((q[1] - f[1]) * i) / m])); plan.stitch(plan.mm(q)); });
      back2 = back1; back1 = q;
    };
    const mid = (st) => [(st.A[0] + st.B[0]) / 2, (st.A[1] + st.B[1]) / 2];
    const underlayOut = (S) => {
      if (center) { const pts = []; let acc = Infinity, prev = null; for (const st of S) { const m = mid(st); if (prev) acc += Math.hypot(m[0] - prev[0], m[1] - prev[1]); prev = m; if (acc >= 2 / cell) { pts.push(m); acc = 0; } } if (prev && pts.at(-1) !== prev) pts.push(prev); sewRun(plan, pts, 2.0, false, "underlay"); return; }
      // Zigzag every millimeter, 0.45 mm in from the edges.
      let acc = Infinity, prev = null, k = 0;
      const inset = 0.45 / cell;
      plan.as("underlay", () => {
        for (const st of S) {
          const m = mid(st);
          if (prev) acc += Math.hypot(m[0] - prev[0], m[1] - prev[1]);
          prev = m;
          if (acc < 1 / cell) continue;
          acc = 0;
          const [a, b] = k % 2 ? [st.A, st.B] : [st.B, st.A];
          const dx = a[0] - b[0], dy = a[1] - b[1], L = Math.hypot(dx, dy) || 1, t = Math.min(inset, L * 0.3);
          const q = plan.mm([a[0] - (dx / L) * t, a[1] - (dy / L) * t]);
          if (k === 0) plan.moveTo(q, plan.mm(m)); else plan.stitch(q);
          k++;
        }
      });
    };
    const done = new Set();
    const visitNode = (n) => { if (n >= 0) for (const Q of g.nodes[n].paths) if (!done.has(Q)) sewPath(Q, n); };
    const sewPath = (P, from) => {
      done.add(P);
      let S = P.strokes, a = P.a, z = P.z;
      const real = S.filter((st) => st.A);
      if (!real.length) { for (const st of S) if (st.pass !== undefined) visitNode(st.pass); visitNode(a); visitNode(z); return; }
      const pen = penPx(), d0 = Math.hypot(mid(real[0])[0] - pen[0], mid(real[0])[1] - pen[1]), d1 = Math.hypot(mid(real.at(-1))[0] - pen[0], mid(real.at(-1))[1] - pen[1]);
      if (from != null ? z === from && a !== from : d1 < d0) { S = S.slice().reverse(); [a, z] = [z, a]; }
      visitNode(a);
      const out = zig || center;
      if (out) { underlayOut(S.filter((st) => st.A)); visitNode(z); S = S.slice().reverse(); }
      side = null;
      for (const st of S) {
        if (st.pass !== undefined) { const before = done.size; visitNode(st.pass); if (done.size !== before) side = null; continue; }
        satinStroke(st);
      }
      visitNode(out ? a : z);
    };
    for (;;) {
      const left = paths.filter((P) => !done.has(P) && P.strokes.some((st) => st.A));
      if (!left.length) break;
      const pen = penPx();
      let best = left[0], bd = Infinity;
      for (const P of left) for (const st of [P.strokes.find((x) => x.A), P.strokes.findLast((x) => x.A)]) { const m = mid(st), d = Math.hypot(m[0] - pen[0], m[1] - pen[1]); if (d < bd) { bd = d; best = P; } }
      sewPath(best, null);
    }
  }

  // A column folds when its strokes cross each other (a turn tighter than
  // its width): sewn as a column it would fan and pile thread at the pivot,
  // so such a shape is sewn as angled satin sections instead.
  function folds(paths, c, ids_, dist_, col) {
    const narrow = col.widthMM < 2 ? 1 + 0.3 * Math.min(1, 2 - col.widthMM) : 1;
    const spPx = (c.satinSpacing ?? o.satinSpacing * narrow) / 2 / cell;
    const cross = (p, q) => {
      const d = (a, b, c2) => (b[0] - a[0]) * (c2[1] - a[1]) - (b[1] - a[1]) * (c2[0] - a[0]);
      const d1 = d(p.A, p.B, q.A), d2 = d(p.A, p.B, q.B), d3 = d(q.A, q.B, p.A), d4 = d(q.A, q.B, p.B);
      return d1 * d2 < 0 && d3 * d4 < 0;
    };
    let n = 0, bad = 0;
    for (const P of paths) {
      const S = columnStrokes(P, col.g.nodes, c, ids_, dist_, gw, spPx).filter((st) => st.A);
      for (let i = 0; i < S.length; i++) {
        n++;
        for (let j = i + 1; j < Math.min(S.length, i + 6); j++) if (cross(S[i], S[j])) { bad++; break; }
      }
    }
    // Small lettering turns tightly for its width, so neighbouring strokes
    // cross on the inside of curves; the column sewing fans those (short
    // stitches, skipped holes), which reads far cleaner than sections at
    // one angle each (those close counters and break a letter's curve into
    // blocks). Wider shapes that fold are sewn as sections.
    const limit = col.widthMM <= 2.5 ? 0.3 : col.widthMM >= 4 ? 0.03 : 0.3 - (0.27 * (col.widthMM - 2.5)) / 1.5;
    return n > 0 && bad / n > limit;
  }

  function sewSatinShape(c, ids_, dist_, underlay) {
    const col = columnPlan(c, ids_, dist_);
    if (col && !folds(col.paths, c, ids_, dist_, col)) {
      if (underlay && col.widthMM >= 2.5) edgeRun(c, ids_, dist_, Math.min(0.8, col.widthMM * 0.2), 2.0);
      sewColumns(c, ids_, dist_, underlay, col);
      return;
    }
    // Satin underlay by width (Embrilliance/Wilcom practice): a center run
    // under narrow columns; edge runs (inset ~0.8 mm) plus zigzag under
    // wider ones. Both bind the stabilizer against the satin's pull and lift
    // its edges out of the fabric.
    if (underlay && c.widthMM >= 2.5) edgeRun(c, ids_, dist_, Math.min(0.8, c.widthMM * 0.2), 2.0);
    else if (underlay && c.widthMM >= 1) sewRun(plan, skeletonPath(c, ids_, gw, penPx()), 2.0, false, "underlay");
    const S = satinSections(c, ids_, dist_, gw, cell);
    const left = new Set(Array.from({ length: S.count }, (_, i) => i));
    const secBox = Array.from({ length: S.count }, () => ({ x0: Infinity, y0: Infinity, x1: -1, y1: -1 }));
    for (let y = 0; y < S.bh; y++) for (let x = 0; x < S.bw; x++) {
      const k = S.map[y * S.bw + x]; if (k < 0) continue;
      const b = secBox[k], X = x + S.x0, Y = y + S.y0;
      if (X < b.x0) b.x0 = X; if (X > b.x1) b.x1 = X; if (Y < b.y0) b.y0 = Y; if (Y > b.y1) b.y1 = Y;
    }
    const inSec = (k, insetPx = 0) => (x, y) => {
      const xi = Math.floor(x) - S.x0, yi = Math.floor(y) - S.y0;
      if (xi < 0 || yi < 0 || xi >= S.bw || yi >= S.bh || S.map[yi * S.bw + xi] !== k) return false;
      return insetPx <= 0 || dist_[(yi + S.y0) * gw + xi + S.x0] >= insetPx;
    };
    // Satin spacing is measured between needle points on the same side,
    // so strokes are half that apart. Narrow columns look denser than they
    // are, so their spacing opens up a little (up to +30% at 1 mm).
    const narrow = c.widthMM < 2 ? 1 + 0.3 * Math.min(1, 2 - c.widthMM) : 1;
    const sp = (c.satinSpacing ?? o.satinSpacing * narrow) / 2 / cell;
    plan.holes = new Map();
    const top = (k) => {
      const sc = scanRows(inSec(k), secBox[k], S.angles[k], sp);
      extend(sc.rows, pcFor(c.widthMM));
      plan.laying = true; plan.minSatin = minFor(c.widthMM);
      sewChains(plan, chainRuns(sc.rows, penPx(), sc.toXY, 3 * sp + 0.8 / cell), sc, "satin");
      plan.laying = false; plan.minSatin = null;
    };
    // Sections in the order a digitizer sews a letter: from the section
    // nearest the needle, out along each branch (underlay going out) and
    // satin coming back, so every move runs under stitching still to come
    // and nothing travels over finished satin or needs a trim.
    const adj = Array.from({ length: S.count }, () => new Map());
    for (let y = 0; y < S.bh; y++) for (let x = 0; x < S.bw; x++) {
      const k = S.map[y * S.bw + x]; if (k < 0) continue;
      for (const j of [x + 1 < S.bw ? S.map[y * S.bw + x + 1] : -1, y + 1 < S.bh ? S.map[(y + 1) * S.bw + x] : -1]) if (j >= 0 && j !== k) { adj[k].set(j, (adj[k].get(j) ?? 0) + 1); adj[j].set(k, (adj[j].get(k) ?? 0) + 1); }
    }
    const zigUnder = underlay && c.widthMM >= 2;
    const under = (k) => { const usc = scanRows(inSec(k, 0.45 / cell), secBox[k], S.angles[k], 1 / cell); sewChains(plan, chainRuns(usc.rows, penPx(), usc.toXY, 4 / cell), usc, "satin", "underlay"); };
    const boxDist = (k) => { const p = penPx(), b = secBox[k]; return Math.hypot(Math.max(b.x0 - p[0], 0, p[0] - b.x1), Math.max(b.y0 - p[1], 0, p[1] - b.y1)); };
    const visit = (k) => {
      left.delete(k);
      if (zigUnder) under(k);
      for (;;) {
        let nb = -1, nd = Infinity;
        for (const j of adj[k].keys()) if (left.has(j)) { const d = boxDist(j); if (d < nd) { nd = d; nb = j; } }
        if (nb < 0) break;
        visit(nb);
      }
      top(k);
    };
    while (left.size) { let k = -1, kd = Infinity; for (const s of left) { const d = boxDist(s); if (d < kd) { kd = d; k = s; } } visit(k); }
    plan.holes = null;
  }

  // Center the design on (0, 0).
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const op of plan.ops) { if (op[1] < minX) minX = op[1]; if (op[1] > maxX) maxX = op[1]; if (op[2] < minY) minY = op[2]; if (op[2] > maxY) maxY = op[2]; }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const ops = plan.ops.map(([cmd, x, y, ci, ...tr]) => [cmd, round1(x - cx), round1(y - cy), ci, ...tr]);
  if (o.returnToOrigin) {
    // Professional files end where they began (worksheets show End X/Y 0).
    const end = ops.pop();
    const last = ops[ops.length - 1];
    ops.push([CMD.TRIM, last[1], last[2], last[3]], [CMD.JUMP, 0, 0, last[3]], [CMD.END, 0, 0, end[3]]);
  }
  const design = finish(ops, stops.map(({ rgb, thread, kind }) => ({ rgb, hex: hex(rgb), thread, kind })));
  design.stats.branches = plan.branches ?? 0;
  design.source = { crop, widthMM, heightMM, offsetX: -cx, offsetY: -cy };
  if (appliques.length) design.applique = appliques.map((a) => ({ hex: hex(labToRgb(...paletteLab[a.c.label])), path: a.line.map(([x, y]) => [round1(x * cell - cx), round1(y * cell - cy)]) }));
  // Vector outlines in sewing order, for digitizing software (StitchArtist,
  // etc.): fills carry their underlap under the shapes on top (no gaps, no
  // stacked artwork), each shape tagged with its thread stop and stitch.
  if (o.vectors !== false) design.vectors = sewOrder.map((id) => {
    const c = comps[id];
    let path;
    if (c.type === "fill" && !c.applique) {
      const M = fillMask(c);
      path = maskPath((x, y) => M.m[(y - M.y0) * M.bw + (x - M.x0)] === 1, M.x0, M.y0, M.x0 + M.bw - 1, M.y0 + M.bh - 1, cell, -cx, -cy);
    } else path = maskPath((x, y) => ids[y * gw + x] === id, c.x0, c.y0, c.x1, c.y1, cell, -cx, -cy);
    const a = fillAngle?.[id];
    return { stop: c.stop, hex: design.colors[c.stop]?.hex ?? "#000000", type: c.applique ? "applique" : c.type, widthMM: Math.round(c.widthMM * 10) / 10, angle: c.type === "fill" && Number.isFinite(a) ? Math.round((((-a * 180) / Math.PI) % 180 + 180) % 180) : null, style: usedStyle[id] ?? null, path };
  }).filter((v) => v.path);
  design.timeMs = Date.now() - t0;
  // Benchmark/debug: the working grid and shapes, so a checker can verify
  // where every stitch lands (ops then carry [.., shapeId, mode]).
  if (o.trace) design.trace = { trims: plan.trimLog ?? [], cell, gw, gh, ids, dist, blendA, blendB, comps: comps.map((c) => ({ label: c.label, type: c.type, area: c.area, widthMM: c.widthMM, below: below[c.id], stop: c.stop, style: usedStyle[c.id], blend: !!hasBlend[c.id], info: shapeInfo[c.id], x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 })), offsetX: -cx, offsetY: -cy };
  return design;
}

const round1 = (v) => Math.round(v * 10) / 10;
function hasTransparency(img) { for (let i = 3; i < img.data.length; i += 4) if (img.data[i] < 128) return true; return false; }

// Drops zero-length stitches and computes stats.
// Internals, for tests.
export const _internal = { skeletonGraph, columnPaths, columnStrokes, thin, components, distanceField, resample };

export function finish(ops, colors) {
  // Short-stitch filter: stitches under 0.3 mm make too many holes and bunch
  // the fabric; drop them, except the last before a trim/jump/stop.
  const out = [];
  let px = null, py = null;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op[0] === CMD.STITCH && px !== null) {
      const d = Math.hypot(op[1] - px, op[2] - py);
      if (d === 0) continue;
      if (d < 0.3 && ops[i + 1]?.[0] === CMD.STITCH) continue;
    }
    out.push(op);
    if (op[0] === CMD.STITCH || op[0] === CMD.JUMP) { px = op[1]; py = op[2]; }
  }
  let stitches = 0, trims = 0, jumps = 0, thread = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const perColor = colors.map(() => ({ stitches: 0, threadMM: 0 }));
  px = null;
  for (const [cmd, x, y, ci] of out) {
    if (cmd === CMD.STITCH) {
      stitches++;
      if (px !== null) { const d = Math.hypot(x - px, y - py); thread += d; if (perColor[ci]) perColor[ci].threadMM += d; }
      if (perColor[ci]) perColor[ci].stitches++;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    if (cmd === CMD.TRIM) trims++;
    if (cmd === CMD.JUMP) jumps++;
    if (cmd === CMD.STITCH || cmd === CMD.JUMP) { px = x; py = y; }
  }
  const colorChanges = Math.max(0, colors.length - 1);
  const threads = new Set(colors.map((c) => c.thread ?? c.hex)).size;
  // Sewing time: 650 stitches/min (typical home machine), ~6 s per trim,
  // ~30 s per thread change on a single-needle machine.
  const minutes = stitches / 650 + (trims * 6) / 60 + (colorChanges * 30) / 60;
  colors.forEach((c, i) => Object.assign(c, perColor[i]));
  const density = threadLayers(out, minX, minY, maxX, maxY);
  return {
    ops: out, colors,
    bounds: { minX, minY, maxX, maxY },
    widthMM: round1(maxX - minX), heightMM: round1(maxY - minY),
    stats: { stitches, trims, jumps, colorChanges, colors: threads, stops: colors.length, minutes, threadM: thread / 1000, ...density },
  };
}

// Thread layers: how many layers of 40 wt thread (about 0.4 mm wide) cover
// each 0.5 mm cell. The Embrilliance density map warns at six layers or more
// ("undoubtedly will produce poor embroidery results").
export function threadLayers(ops, minX, minY, maxX, maxY) {
  if (!Number.isFinite(minX)) return { maxLayers: 0, overDenseMM2: 0 };
  const C = 0.5, W = Math.ceil((maxX - minX) / C) + 2, H = Math.ceil((maxY - minY) / C) + 2;
  const grid = new Float32Array(W * H);
  const per = (0.25 * 0.4) / (C * C); // each 0.25 mm sample of a 0.4 mm thread
  let px = null, py = null;
  for (const [cmd, x, y] of ops) {
    if (cmd === CMD.STITCH && px !== null) {
      const d = Math.hypot(x - px, y - py), n = Math.max(1, Math.round(d / 0.25));
      for (let k = 0; k < n; k++) {
        const sx = px + ((x - px) * (k + 0.5)) / n, sy = py + ((y - py) * (k + 0.5)) / n;
        grid[Math.floor((sy - minY) / C + 1) * W + Math.floor((sx - minX) / C + 1)] += (per * d) / n / 0.25;
      }
    }
    if (cmd === CMD.STITCH || cmd === CMD.JUMP) { px = x; py = y; }
  }
  let max = 0, over = 0;
  for (const v of grid) { if (v > max) max = v; if (v >= 6) over++; }
  return { maxLayers: Math.round(max * 10) / 10, overDenseMM2: over * C * C };
}

// ---------- Vector outlines (SVG for StitchArtist and other digitizers) ----------
// Every boundary loop of a mask (outer edges and holes), traced along pixel
// edges: x, y in grid corners. `inside(x, y)` for x0..x1, y0..y1.
export function traceLoops(inside, x0, y0, x1, y1) {
  const W = x1 - x0 + 3, key = (x, y) => (y - y0 + 1) * W + (x - x0 + 1);
  const out = new Map(); // start vertex -> [end vertex keys]
  const at = (x, y) => x >= x0 && y >= y0 && x <= x1 && y <= y1 && inside(x, y);
  const add = (ax, ay, bx, by) => { const k = key(ax, ay); const v = [bx, by]; const l = out.get(k); if (l) l.push(v); else out.set(k, [v]); };
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    if (!at(x, y)) continue;
    // Inside on the right of each edge (clockwise on screen, y down).
    if (!at(x, y - 1)) add(x, y, x + 1, y);
    if (!at(x + 1, y)) add(x + 1, y, x + 1, y + 1);
    if (!at(x, y + 1)) add(x + 1, y + 1, x, y + 1);
    if (!at(x - 1, y)) add(x, y + 1, x, y);
  }
  const loops = [];
  for (const [k0, list] of out) {
    while (list.length) {
      const sx = (k0 % W) + x0 - 1, sy = Math.floor(k0 / W) + y0 - 1;
      const loop = [[sx, sy]];
      let px = sx, py = sy, dx = 0, dy = 0, guard = 0;
      for (;;) {
        const l = out.get(key(px, py));
        if (!l || !l.length) break;
        // Where two edges leave one corner (pixels touching diagonally),
        // turn right: diagonal neighbors stay separate shapes.
        let j = 0;
        if (l.length > 1) { let best = -Infinity; l.forEach(([nx, ny], i) => { const ex = nx - px, ey = ny - py; const turn = dx * ey - dy * ex; if (turn > best) { best = turn; j = i; } }); }
        const [nx, ny] = l.splice(j, 1)[0];
        dx = nx - px; dy = ny - py; px = nx; py = ny;
        if (px === sx && py === sy) break;
        loop.push([px, py]);
        if (++guard > 4e6) break;
      }
      if (loop.length >= 4) loops.push(loop);
    }
  }
  return loops;
}

// Signed area (positive = clockwise on screen).
function loopArea(L) { let a = 0; for (let i = 0; i < L.length; i++) { const [x1, y1] = L[i], [x2, y2] = L[(i + 1) % L.length]; a += x1 * y2 - x2 * y1; } return a / 2; }

// Douglas-Peucker on a closed loop.
function simplifyLoop(L, eps) {
  if (L.length < 5) return L;
  // Split at the two points farthest apart so the loop has fixed ends.
  let a = 0, b = 0, bd = -1;
  for (let i = 0; i < L.length; i++) { const d = (L[i][0] - L[0][0]) ** 2 + (L[i][1] - L[0][1]) ** 2; if (d > bd) { bd = d; b = i; } }
  const rdp = (pts) => {
    if (pts.length < 3) return pts;
    const [ax, ay] = pts[0], [bx, by] = pts[pts.length - 1], len = Math.hypot(bx - ax, by - ay) || 1;
    let k = -1, kd = 0;
    for (let i = 1; i < pts.length - 1; i++) { const d = Math.abs((bx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (by - ay)) / len; if (d > kd) { kd = d; k = i; } }
    if (kd <= eps) return [pts[0], pts[pts.length - 1]];
    return [...rdp(pts.slice(0, k + 1)).slice(0, -1), ...rdp(pts.slice(k))];
  };
  const p1 = rdp(L.slice(a, b + 1)), p2 = rdp([...L.slice(b), L[0]]);
  return [...p1.slice(0, -1), ...p2.slice(0, -1)];
}

// A loop as smooth curves: corner points (turning more than ~55 degrees)
// stay sharp, everything between is a Catmull-Rom curve (cubic Beziers), so a
// digitizer gets few, clean curve nodes instead of hundreds of line nodes.
function loopToPath(P, fmt) {
  const n = P.length;
  if (n < 3) return "";
  const corner = P.map((p, i) => {
    const a = P[(i - 1 + n) % n], c = P[(i + 1) % n];
    const ux = p[0] - a[0], uy = p[1] - a[1], vx = c[0] - p[0], vy = c[1] - p[1];
    const cos = (ux * vx + uy * vy) / ((Math.hypot(ux, uy) * Math.hypot(vx, vy)) || 1);
    return cos < 0.57;
  });
  let d = `M${fmt(P[0])}`;
  for (let i = 0; i < n; i++) {
    const p0 = P[(i - 1 + n) % n], p1 = P[i], p2 = P[(i + 1) % n], p3 = P[(i + 2) % n];
    const t1 = corner[i] ? p1 : p0, t2 = corner[(i + 1) % n] ? p2 : p3;
    // Handles no longer than a third of this segment: a long neighbor
    // (the side of a rectangle) can't make the curve overshoot or curl.
    const seg = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]), cap = (v) => { const L = Math.hypot(v[0], v[1]); return L > seg / 3 && L > 0 ? [(v[0] * seg) / 3 / L, (v[1] * seg) / 3 / L] : v; };
    const h1 = cap([(p2[0] - t1[0]) / 6, (p2[1] - t1[1]) / 6]), h2 = cap([(t2[0] - p1[0]) / 6, (t2[1] - p1[1]) / 6]);
    const c1 = [p1[0] + h1[0], p1[1] + h1[1]], c2 = [p2[0] - h2[0], p2[1] - h2[1]];
    d += corner[i] && corner[(i + 1) % n] ? ` L${fmt(p2)}` : ` C${fmt(c1)} ${fmt(c2)} ${fmt(p2)}`;
  }
  return d + " Z";
}

// The outlines of a mask as one SVG path (even-odd: holes cut out), in mm.
export function maskPath(inside, x0, y0, x1, y1, cell, ox, oy, minAreaPx = 4) {
  const loops = traceLoops(inside, x0, y0, x1, y1).filter((L) => Math.abs(loopArea(L)) >= minAreaPx);
  const eps = Math.max(0.8, 0.15 / cell); // thread cannot hold detail finer than ~0.2 mm
  const fmt = ([x, y]) => `${(x * cell + ox).toFixed(2)} ${(y * cell + oy).toFixed(2)}`;
  return loops.map((L) => {
    // Edge midpoints first: the staircase becomes a diagonal.
    const M = L.map((p, i) => { const q = L[(i + 1) % L.length]; return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; });
    // Light smoothing (pixel noise off curves; corners move < 0.1 mm), then
    // the fewest points that stay within tolerance.
    const n = M.length, S = n < 12 ? M : M.map((_, i) => { let sx = 0, sy = 0; for (let k = -2; k <= 2; k++) { const q = M[(i + k + n) % n]; sx += q[0]; sy += q[1]; } return [sx / 5, sy / 5]; });
    return loopToPath(simplifyLoop(S, eps), fmt);
  }).filter(Boolean).join(" ");
}
