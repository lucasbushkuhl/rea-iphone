# Professional digitizing rules (reference for the Threadmark engine)

Sources: the Embrilliance Platform manual v1.180 (Windows edition, chapters on
StitchArtist L1–L3, Enthusiast, Density Repair Kit, PatchArtist), the
professional PES files the engine was measured against, and the Wilcom/PE-Design
practice already built into `stitch/engine.js`. Units: 1 "point" = 0.1 mm.

## Density
- Satin: normal 4–5 points (0.4–0.5 mm). 0.5 mm is often preferred: it pushes the
  fabric less and still covers. The density is held on the OUTSIDE of a turn.
  Narrow columns look denser, so open them up (the engine adds up to +30% at 1 mm).
- Fill: 4 points (0.4 mm) or tighter was the old cut-away "full coverage" rule.
  Go to 5 points or looser for soft, wearable work. Two crossing fills at half
  density each are more stable than one full fill. "If your fill sews out like a
  soup bowl, you needed less density and more stabilization."
- Six or more thread layers in one spot "undoubtedly will produce poor embroidery
  results" (Density Map, red). The engine's `threadLayers()` measures this.
- Gradient fills are an effect, not coverage: row spacing grows from the start
  density to the end density.

## Compensation
- Pull compensation: 0–3 points (0–0.3 mm), or 2–3% on shapes whose width varies,
  capped by a maximum. Overlapping a shape onto its neighbor usually beats compensation.
- Push compensation shortens column ends (thread grows the fabric along the
  column). Use it very sparingly.

## Satin columns
- Corners: professionals mostly just turn, leaning the stitches into the turn and
  back out. Short-stitch on the inside of turns. Other options:
  - Cap: three columns (entry, flat cap, exit). The cap overlaps the entry by
    about a stitch, and the exit sits snug against the cap.
  - Overlap: for a corner too tight to turn, break into two columns that overlap.
    The engine does this automatically for columns whose strokes would cross.
  - Miter: for corners around 90° (picture frame). Hard turns give long miters
    with too many small stitches.
- Joins: a later column overlaps the earlier one by a few points. At acute angles
  (letter "k"), keep the angle constant and overlap; sew the acute stroke first.
  Ending a column inside a corner hides its tie-off.
- Crossing an earlier stroke (Celtic knots): an exposed connector stitch is fine
  when it is under 3 mm and close to the satin angle.
- Narrow columns: 1 mm satin stresses the fabric (puckers). 1.5 mm of stitch
  travel is preferred. Clip points, or "chisel" the angle near a point so the
  stitches stay longer while the column narrows.
- Underlay: center run for narrow columns; edge runs inset about half a needle
  (0.8 mm for lettering); zigzag or parallel for wider ones. Denser underlay
  (0.8–1.2 mm) under lighter top stitching keeps coverage with less pull.
- Long stitches: anchor, length limit, or split (a needle land in the middle).
  For wide borders, use a split of 2 with no reverse pattern.

## Fills
- Travel between sections runs under rows still to be sewn. Run it along the edge
  only for very open fills (trapunto).
- Curved fills: the guide curve must extend past the shape's edges, stay simple
  (no loops), and avoid hard turns, which cause thin/thick density.
- Feathered edges (random extend/shorten) simulate fur, over other stitching.
- Pattern "none" emulates a satin, for very small areas only. Random needle
  lands make tatami smoother.

## Runs
- Curved runs shorten stitches on tight turns (chord gap). Every corner (cusp)
  gets a needle drop.
- Bean (2 forward, 1 back) stands out on pile. Lengthen it when repeating.
- Don't branch single runs: travel under them adds visible weight.

## Ties, transits and trims
- Ties: a few stitches forward and back at an innocuous angle along the stitch
  direction. Underlay absorbs a missed tie-in.
- Transits: nest short moves as two 1.5 mm stitches (up to 4.5 mm). Beyond that,
  tie off, trim and tie in. Commercial work nests and avoids trims; hobby work
  trims everywhere. Machines often won't trim a move under ~5 mm, so the ties
  matter.
- DST trims are several jumps in a row (machine dependent). Return-to-origin is
  added for commercial machines.

## Sequencing (branching)
- Underlay of touching satins is sewn first, then the top stitching returns to
  the exit. In lettering, keep the order the eye expects (the bar of an "A" under
  both legs).
- Don't branch objects that wholly contain others, and sequence objects inside
  holes manually.

## Patches
- The standard edge is 4.2 mm (3/16"), with 3.6 mm of interior space for the
  overlock look. Leave about one edge width of whitespace around the design.
- Production order: position run, material (or fill), design, then edge. With a
  stabilizer that perforates, sew the edge after the design.
- Military style: a light fill at about half normal density over twill, for color
  and texture.

## PES files (Embrilliance compatibility)
- Version 5 and later carry real thread colors. Embrilliance matches threads to
  stops one-to-one, as a professional v7 file lays them out: one thread-table
  entry per color stop (repeats listed again), segments naming their stop, and
  one PEC number per thread.
