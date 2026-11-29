#!/usr/bin/env node
// Diagnostic: the travel moves of one benchmark design that are not hidden.
//   node bench/stitch/diag.mjs <id> ['{"option": value}']
import { digitize } from "../../stitch/engine.js";
import { DESIGNS } from "./designs.mjs";
import { rasterizeAll } from "./run.mjs";
import { analyze } from "./check.mjs";

const id = process.argv[2], extra = JSON.parse(process.argv[3] ?? "{}");
const D = DESIGNS.find((d) => d.id === id);
const img = (await rasterizeAll([D])).get(id);
const d = digitize(img, { ...D.opts, trace: true, ...extra });
const a = analyze(d);
const f = (v) => v.toFixed(1);
for (const m of a.issues.slice(0, +process.env.N || 40)) {
  const c = d.trace.comps[m.shape];
  console.log(`op${m.op} shape#${m.shape}(${c?.type} L${c?.label}) len ${f(m.len)} ${m.from.map(f)} -> ${m.to.map(f)} bare ${f(m.bare)} sewn ${f(m.sewn)} run ${f(m.run)}`);
}
const { issues, spills, ...rest } = a;
console.log(`${issues.length} visible moves`, JSON.stringify(rest), JSON.stringify(d.stats));
if (process.env.SPILL) for (const s of a.spills.slice(0, 30)) console.log("spill", s.map((v) => (typeof v === "number" ? +v.toFixed(2) : v)).join(" "), d.trace.comps[s[1]]?.type);
