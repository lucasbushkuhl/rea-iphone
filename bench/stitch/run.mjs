#!/usr/bin/env node
// Threadmark sewing-order/pathing benchmark.
//
//   node bench/stitch/run.mjs [--json out.json] [--only id,id] [--compare base.json] [--runs n] [--opts '{"k":v}']
//
// Rasterizes each design in bench/stitch/designs.mjs with headless Chromium
// (cached), digitizes it, and reports trims, jumps, stops, color revisits,
// travel length, stitches, sewing time and runtime, plus machine-safety and
// quality checks: longest stitch, travel over bare fabric / over threads
// already sewn / under single run stitches, stitching that spills onto bare
// fabric or sewn colors, and coverage of each shape by its own thread.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { digitize } from "../../stitch/engine.js";
import { analyze } from "./check.mjs";
import { DESIGNS } from "./designs.mjs";

const args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const only = arg("--only")?.split(",");
const CACHE = join(tmpdir(), "threadmark-bench");
mkdirSync(CACHE, { recursive: true });

// ---------- rasterizing (as the app does: SVGs drawn 1600 px on the long side) ----------
export async function rasterizeAll(list) {
  const need = list.filter((d) => !existsSync(cachePath(d)));
  if (need.length) {
    const { chromium } = createRequire(import.meta.url)("playwright");
    const browser = await chromium.launch();
    const page = await browser.newPage();
    await page.setContent("<html><body></body></html>");
    for (const d of need) {
      const b64 = await page.evaluate(async (svg) => {
        const img = new Image();
        img.src = "data:image/svg+xml;base64," + btoa(unescape(encodeURIComponent(svg)));
        await img.decode();
        const k = 1600 / Math.max(img.naturalWidth, img.naturalHeight);
        const c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        const g = c.getContext("2d");
        g.drawImage(img, 0, 0, c.width, c.height);
        const data = g.getImageData(0, 0, c.width, c.height).data;
        let s = ""; for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode.apply(null, data.subarray(i, i + 0x8000));
        return JSON.stringify({ w: c.width, h: c.height, b: btoa(s) });
      }, d.svg);
      writeFileSync(cachePath(d), b64);
    }
    await browser.close();
  }
  return new Map(list.map((d) => { const j = JSON.parse(readFileSync(cachePath(d), "utf8")); return [d.id, { width: j.w, height: j.h, data: new Uint8ClampedArray(Buffer.from(j.b, "base64")) }]; }));
}
function cachePath(d) { return join(CACHE, createHash("sha1").update(d.svg).digest("hex").slice(0, 16) + ".json"); }

// ---------- run ----------
if (process.argv[1]?.endsWith("run.mjs")) await main();

async function main() {
const list = DESIGNS.filter((d) => !only || only.includes(d.id));
const images = await rasterizeAll(list);
const results = [];
for (const D of list) {
  // Runtime: best of --runs (other load on the machine only adds time).
  let d, ms = Infinity;
  for (let k = 0; k < (+arg("--runs") || 1); k++) { const t = Date.now(); d = digitize(images.get(D.id), { ...D.opts, ...JSON.parse(arg("--opts") ?? "{}"), trace: true }); ms = Math.min(ms, Date.now() - t); }
  const a = analyze(d);
  const s = d.stats;
  results.push({
    id: D.id, stitches: s.stitches, trims: s.trims, jumps: s.jumps, stops: s.stops, revisits: a.revisits,
    branches: s.branches, travelMM: Math.round(a.travelMM), jumpMM: Math.round(a.jumpMM), minutes: +s.minutes.toFixed(2), ms,
    maxStitch: +a.maxStitch.toFixed(2), maxJump: +a.maxJump.toFixed(1),
    travelBare: +a.travelBareMM.toFixed(1), travelSewn: +a.travelSewnMM.toFixed(1), travelRun: +a.travelRunMM.toFixed(1), travelOwn: +a.travelOwnMM.toFixed(1),
    spillBare: +a.spillBareMM.toFixed(1), spillSewn: +a.spillSewnMM.toFixed(1),
    coverage: +(a.coverage * 100).toFixed(2), maxLayers: s.maxLayers, overDense: s.overDenseMM2,
  });
}
const cols = ["id", "stitches", "trims", "jumps", "stops", "revisits", "branches", "travelMM", "jumpMM", "minutes", "ms", "maxStitch", "travelBare", "travelSewn", "travelRun", "travelOwn", "spillBare", "spillSewn", "coverage", "maxLayers", "overDense"];
const base = arg("--compare") ? new Map(JSON.parse(readFileSync(arg("--compare"), "utf8")).map((r) => [r.id, r])) : null;
const cell = (r, k) => { const v = r[k]; if (!base || k === "id" || !base.get(r.id)) return String(v); const b = base.get(r.id)[k]; return b === v ? String(v) : `${b}>${v}`; };
const rows = [cols, ...results.map((r) => cols.map((k) => cell(r, k)))];
const sum = (k) => results.reduce((s, r) => s + r[k], 0);
const totals = ["TOTAL", ...cols.slice(1).map((k) => (["coverage", "maxLayers", "maxStitch"].includes(k) ? "" : String(+sum(k).toFixed(2))))];
if (base) totals.splice(1, totals.length - 1, ...cols.slice(1).map((k) => { if (["coverage", "maxLayers", "maxStitch"].includes(k)) return ""; const b = [...base.values()].filter((x) => results.some((r) => r.id === x.id)).reduce((s, x) => s + x[k], 0); return `${+b.toFixed(2)}>${+sum(k).toFixed(2)}`; }));
rows.push(totals);
const wd = cols.map((_, j) => Math.max(...rows.map((r) => r[j].length)));
for (const r of rows) console.log(r.map((v, j) => v.padStart(wd[j])).join("  "));
if (arg("--json")) writeFileSync(arg("--json"), JSON.stringify(results, null, 1));
}
