// Stitch counts by mode (travel / tie / sewing) for one benchmark design.
import { digitize, CMD } from "../../stitch/engine.js";
import { DESIGNS } from "./designs.mjs";
import { rasterizeAll } from "./run.mjs";
const D = DESIGNS.find((d) => d.id === process.argv[2]);
const img = (await rasterizeAll([D])).get(D.id);
const d = digitize(img, { ...D.opts, trace: true });
const n = {};
for (const op of d.ops) if (op[0] === CMD.STITCH) n[op[5] || "sew"] = (n[op[5] || "sew"] ?? 0) + 1;
console.log(D.id, JSON.stringify(n), "trims", d.stats.trims, "branches", d.stats.branches);
