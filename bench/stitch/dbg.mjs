#!/usr/bin/env node
// Lists the trims (moves that couldn't be hidden) of one benchmark design.
//   node bench/stitch/dbg.mjs <id> ['{"option": value}']
import { digitize } from "../../stitch/engine.js";
import { DESIGNS } from "./designs.mjs";
import { rasterizeAll } from "./run.mjs";

const D = DESIGNS.find((d) => d.id === process.argv[2]);
const img = (await rasterizeAll([D])).get(D.id);
const d = digitize(img, { ...D.opts, trace: true, ...JSON.parse(process.argv[3] ?? "{}") });
const f = (p) => p.map((v) => v.toFixed(1)).join(",");
for (const t of d.trace.trims) {
  const c = d.trace.comps[t.shape];
  console.log(`trim in shape#${t.shape} (${c?.type ?? "-"} L${c?.label ?? "-"}) ${t.d.toFixed(1)} mm  ${f(t.from)} -> ${f(t.to)}`);
}
console.log(JSON.stringify(d.stats));
