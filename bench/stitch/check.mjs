// Checks for a traced design (digitize(..., { trace: true })): where every
// stitch lands on the working grid, and when each shape is sewn.
//
// Travel (nested and routed moves) must stay hidden: never over bare fabric,
// never over another thread already sewn, never under (or across) another
// thread's run stitches. Travel over this thread's own finished shapes is
// counted separately (allowed, but it shows). Ordinary stitching that lands
// well outside its shape on bare fabric or on another sewn thread is "spill".
import { CMD } from "../../stitch/engine.js";

const TOL_TRAVEL = 0.4, TOL_SPILL = 0.6; // mm past an edge before it counts

export function analyze(d) {
  const T = d.trace, { cell, gw, gh, ids, dist, blendA, blendB, comps } = T;
  const ops = d.ops;
  const lastOp = new Int32Array(comps.length).fill(-1);
  ops.forEach((op, i) => { if (op[4] >= 0) lastOp[op[4]] = i; });
  // Distance (grid px) from bare fabric to the design.
  const out = new Float32Array(gw * gh);
  for (let i = 0; i < gw * gh; i++) out[i] = ids[i] >= 0 ? 0 : 1e9;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { const i = y * gw + x; if (x) out[i] = Math.min(out[i], out[i - 1] + 1); if (y) out[i] = Math.min(out[i], out[i - gw] + 1); }
  for (let y = gh - 1; y >= 0; y--) for (let x = gw - 1; x >= 0; x--) { const i = y * gw + x; if (x < gw - 1) out[i] = Math.min(out[i], out[i + 1] + 1); if (y < gh - 1) out[i] = Math.min(out[i], out[i + gw] + 1); }
  // Grid pixel under a point (clamped: rounding to 0.1 mm can step just off the grid).
  const pix = (x, y) => {
    const gx = Math.floor((x - T.offsetX) / cell), gy = Math.floor((y - T.offsetY) / cell);
    if (gx < -2 || gy < -2 || gx >= gw + 2 || gy >= gh + 2) return -1;
    return Math.min(gh - 1, Math.max(0, gy)) * gw + Math.min(gw - 1, Math.max(0, gx));
  };

  const r = { maxStitch: 0, maxJump: 0, travelMM: 0, jumpMM: 0, travelBareMM: 0, travelSewnMM: 0, travelRunMM: 0, travelOwnMM: 0, spillBareMM: 0, spillSewnMM: 0, issues: [], spills: [] };
  const COV = 2, cw = Math.ceil(gw / COV), ch = Math.ceil(gh / COV);
  const cov = new Map();
  let px = null, py = null, move = null;
  for (let i = 0; i < ops.length; i++) {
    const [cmd, x, y, ci, tag, mode] = ops[i];
    const color = d.colors[ci];
    if (cmd === CMD.JUMP && px !== null) { const L = Math.hypot(x - px, y - py); r.maxJump = Math.max(r.maxJump, L); r.jumpMM += L; }
    if (cmd === CMD.STITCH && mode === "travel") {
      if (!move) { move = { op: i, shape: tag, from: [px, py], len: 0, bare: 0, sewn: 0, run: 0, own: 0 }; r.issues.push(move); }
      move.to = [x, y];
    } else if (cmd === CMD.STITCH || cmd === CMD.JUMP) move = null;
    if (cmd === CMD.STITCH && px !== null) {
      const L = Math.hypot(x - px, y - py);
      r.maxStitch = Math.max(r.maxStitch, L);
      if (mode === "travel") { r.travelMM += L; move.len += L; }
      if (color?.kind === "design") {
        const thread = color.thread;
        const n = Math.max(1, Math.ceil(L / 0.1)), seg = L / n;
        let g = cov.get(thread);
        if (!g) cov.set(thread, (g = new Uint8Array(cw * ch)));
        for (let k = 0; k <= n; k++) {
          const p = pix(px + ((x - px) * k) / n, py + ((y - py) * k) / n);
          const w = k === 0 || k === n ? seg / 2 : seg;
          if (mode !== "travel" && mode !== "tie" && p >= 0) {
            const gx = Math.floor((p % gw) / COV), gy = Math.floor(Math.floor(p / gw) / COV);
            for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const X = gx + dx, Y = gy + dy; if (X >= 0 && Y >= 0 && X < cw && Y < ch) g[Y * cw + X] = 1; }
          }
          const id = p >= 0 ? ids[p] : -1;
          if (id < 0) {
            const depth = p >= 0 ? out[p] * cell : 99;
            if (mode === "travel") { if (depth > TOL_TRAVEL) { r.travelBareMM += w; move.bare += w; } } else if (depth > TOL_SPILL) { r.spillBareMM += w; if (r.spills.length < 200) r.spills.push([i, tag, mode, depth, px, py, x, y]); }
            continue;
          }
          const c = comps[id], depth = dist[p] * cell, sewnBefore = lastOp[id] >= 0 && lastOp[id] < i;
          const blendOwn = blendA[p] >= 0 && (blendA[p] === thread || blendB[p] === thread);
          if (mode === "travel") {
            if (c.type === "run" && c.label !== thread) { r.travelRunMM += w; move.run += w; } else if (c.label !== thread && sewnBefore && depth > TOL_TRAVEL && !blendOwn) { r.travelSewnMM += w; move.sewn += w; } else if (c.label === thread && sewnBefore && id !== tag) { r.travelOwnMM += w; move.own += w; }
          } else if (c.label !== thread && sewnBefore && depth > TOL_SPILL && !blendOwn && mode !== "tie") { r.spillSewnMM += w; if (r.spills.length < 200) r.spills.push([i, tag, "sewn#" + id, depth, px, py, x, y]); }
        }
      }
    }
    if (cmd === CMD.STITCH || cmd === CMD.JUMP) { px = x; py = y; }
  }
  r.issues = r.issues.filter((m) => m.bare + m.sewn + m.run > 0.05);
  // Coverage: design pixels at least 0.3 mm inside their shape (outside
  // blend zones), sampled, that have a stitch of their own thread nearby.
  let tot = 0, hit = 0;
  for (let y = 0; y < gh; y += 3) for (let x = 0; x < gw; x += 3) {
    const i = y * gw + x, id = ids[i];
    if (id < 0 || dist[i] * cell < 0.3 || blendA[i] >= 0) continue;
    tot++;
    const g = cov.get(comps[id].label);
    if (g && g[Math.floor(y / COV) * cw + Math.floor(x / COV)]) hit++;
  }
  r.coverage = tot ? hit / tot : 1;
  const design = d.colors.filter((c) => c.kind === "design");
  r.revisits = design.length - new Set(design.map((c) => c.thread)).size;
  return r;
}
