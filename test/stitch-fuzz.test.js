// Threadmark fuzzing: many synthetic images and option sets, each checked
// against the machine-safety invariants in stitch-check.js.
// STITCH_FUZZ=long runs the full matrix (several minutes).
import { test } from "node:test";
import assert from "node:assert/strict";
import { digitize } from "../stitch/engine.js";
import { IMAGES, checkDesign, sameDesign } from "./stitch-check.js";

const LONG = process.env.STITCH_FUZZ === "long";
const cases = [
  ["logo", { widthMM: 100 }], ["rings", { widthMM: 50 }], ["rainbow", { widthMM: 60 }], ["lineArt", { widthMM: 50 }],
  ["dots", { widthMM: 50 }], ["checker", { widthMM: 40 }], ["transparentLogo", { widthMM: 50 }], ["radialGradient", { widthMM: 80, colors: 8 }],
  ["logo", { widthMM: 80, colors: 5 }], ["layerCycle", { widthMM: 50 }], ["tallStrip", { widthMM: 100 }], ["wideStrip", { widthMM: 100 }],
  ["hairline", { widthMM: 100 }], ["thinWide", { widthMM: 60 }], ["tiny3", { widthMM: 30 }],
  ["logo", { widthMM: 60, patch: true, cutLine: true, baste: true }], ["logo", { widthMM: 50, fabric: "towel" }],
  ["rings", { widthMM: 50, blend: false, underlay: false, ties: false, returnToOrigin: false }], ["logo", { widthMM: 50, fabric: "cap", bean: true }],
  // Fill styles and patterns forced on every fill.
  ["logo", { widthMM: 80, fillStyle: "radial" }], ["rings", { widthMM: 50, fillStyle: "contour", fillPattern: "diamond" }],
  ["photo", { widthMM: 80, fillStyle: "flow" }], ["logo", { widthMM: 80, fillStyle: "gradient", fillAngle: 30 }],
  ["layerCycle", { widthMM: 50, fillStyle: "flow", fillPattern: "zigzag" }], ["rainbow", { widthMM: 60, fillPattern: "lines" }],
];
if (LONG) {
  for (const w of [20, 50, 100, 250, 400]) for (const img of ["logo", "rings", "lineArt", "rainbow", "dots", "tiny16"]) cases.push([img, { widthMM: w }]);
  for (const k of [1, 2, 3, 5, 8, 12, 15]) for (const img of ["photo", "rainbow", "logo", "radialGradient"]) cases.push([img, { widthMM: 80, colors: k }]);
  for (const f of ["twill", "woven", "cap", "pique", "knit", "fleece", "towel", "leather"]) for (const img of ["logo", "rings", "lineArt"]) cases.push([img, { widthMM: 90, fabric: f }]);
  for (const img of ["photo", "noise", "gradient", "semiTransparent", "checkerFine", "detailPixel", "singlePixel", "huge"]) cases.push([img, { widthMM: 100 }]);
}

for (const [img, opts] of cases) {
  test(`fuzz: ${img} ${JSON.stringify(opts)}`, () => {
    const image = IMAGES[img]();
    const t = Date.now();
    const d = digitize(image, opts);
    const ms = Date.now() - t;
    const { problems } = checkDesign(d, image, opts);
    assert.deepEqual(problems, []);
    assert.ok(ms < 20000, `${ms} ms`);
    if (img === "logo" || img === "layerCycle") assert.ok(sameDesign(d, digitize(image, opts)), "deterministic");
  });
}

test("fuzz: empty designs fail with a message, not a crash", () => {
  for (const img of ["specks", "allWhite", "allTransparent"]) assert.throws(() => digitize(IMAGES[img](), { widthMM: 100 }), /Nothing to stitch/);
});
