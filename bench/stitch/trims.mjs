#!/usr/bin/env node
// Trims per design: on entering a shape vs inside one (between its
// sections), and how many of those were longer than branchMax.
//   node bench/stitch/trims.mjs [id,id]
import { digitize } from "../../stitch/engine.js";
import { DESIGNS } from "./designs.mjs";
import { rasterizeAll } from "./run.mjs";

const list = DESIGNS.filter((d) => !process.argv[2] || process.argv[2].split(",").includes(d.id));
const imgs = await rasterizeAll(list);
for (const D of list) {
  const d = digitize(imgs.get(D.id), { ...D.opts, trace: true });
  const t = d.trace.trims, n = (f) => t.filter(f).length;
  console.log(D.id.padEnd(10), "trims", String(d.stats.trims).padStart(3), " entry", String(n((x) => x.entry)).padStart(3), `(>35mm ${n((x) => x.entry && x.d > 35)})`, " inside", String(n((x) => !x.entry)).padStart(3), `(>35mm ${n((x) => !x.entry && x.d > 35)})`);
}
