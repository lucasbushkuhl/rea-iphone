// Threadmark UI in headless Chromium: every control, many kinds of input,
// the preview, downloads, persistence and phone layouts. Skipped when
// Playwright is not installed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let playwright = null;
try { playwright = createRequire(import.meta.url)("playwright"); } catch { /* optional */ }
const skip = !playwright && "Playwright not installed";

let server, browser, base, site;
before(async () => {
  if (!playwright) return;
  site = mkdtempSync(join(tmpdir(), "threadmark-ui-"));
  execFileSync(process.execPath, [join(ROOT, "scripts", "build-web.mjs"), site], { stdio: "pipe" });
  const { serve } = await import("../scripts/serve.mjs");
  server = await serve(site, 0);
  base = `http://127.0.0.1:${server.address().port}/stitch/`;
  browser = await playwright.chromium.launch();
});
after(async () => { await browser?.close(); server?.close(); });

// ---------- helpers ----------
async function open(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true, ...opts });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(base);
  return { ctx, page, errors };
}
const job = (page) => page.evaluate(() => window.__threadmark.state.job);
// Runs `action`, then waits for the digitizer to finish a newer job.
async function after_(page, action) {
  const j = await job(page);
  await action();
  await page.waitForFunction((j) => window.__threadmark.state.job > j && document.getElementById("busy").hidden, j, { timeout: 45000 });
  return page.evaluate(() => window.__threadmark.state.design);
}
const kinds = (page) => page.evaluate(() => window.__threadmark.state.design.colors.map((c) => c.kind));
async function setField(page, sel, value) { await page.fill(sel, value); await page.locator(sel).dispatchEvent("change"); }
async function upload(page, name, mimeType, buffer) {
  return after_(page, () => page.setInputFiles("#file", { name, mimeType, buffer: Buffer.from(buffer) }));
}
// Encodes an image drawn on a canvas in the page.
async function encode(page, { w, h, type, quality, draw }) {
  return page.evaluate(async ({ w, h, type, quality, draw }) => {
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const g = c.getContext("2d");
    new Function("g", "w", "h", draw)(g, w, h);
    const blob = await new Promise((r) => c.toBlob(r, type, quality));
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }, { w, h, type, quality, draw });
}
// A JPEG with an EXIF orientation tag (6: shown rotated 90° clockwise).
function withOrientation(jpeg, orientation) {
  const tiff = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0];
  const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const len = body.length + 2;
  return [0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255, ...body, ...jpeg.slice(2)];
}
// Entries of a store-only ZIP, from its central directory.
function unzip(buf) {
  const out = {};
  for (let i = 0; i + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(i) !== 0x02014b50) continue;
    const size = buf.readUInt32LE(i + 24), nameLen = buf.readUInt16LE(i + 28), local = buf.readUInt32LE(i + 42);
    const name = buf.toString("utf8", i + 46, i + 46 + nameLen);
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    out[name] = buf.subarray(dataAt, dataAt + size);
    i += 45 + nameLen;
  }
  return out;
}
const GIF = "R0lGODdhKAAeAIEAAP///8gUKAAAAAAAACwAAAAAKAAeAEAIbAABCBxIsKDBgwgTBljIsKHDhxAXJgQQsaJFhhMvaoQ4saPHjwQ3isSocKRIkChTqlyZ0eTGli4vwoxZcSZNjiVvRmTJs6fPn0Ap6tyZc6hDm0YlFk2qFCHTo0uZIk061WjVoVd1Bt3KtSvLgAA7";

// ---------- tests ----------
test("ui: every kind of input file, paste and drop", { skip }, async () => {
  const { ctx, page, errors } = await open();
  try {
    // A file that is not an image, before anything was loaded: the error is visible.
    await page.setInputFiles("#file", { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
    await page.waitForSelector("#error:not([hidden])");
    assert.match(await page.textContent("#error"), /couldn't be opened/);
    await page.setInputFiles("#file", { name: "broken.jpg", mimeType: "image/jpeg", buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2, 3]) });
    await page.waitForFunction(() => /couldn't be opened/.test(document.getElementById("error").textContent));

    await page.evaluate(() => { document.getElementById("width").value = 40; }); // small designs digitize fast
    const logo = "g.fillStyle='#c81e2d';g.beginPath();g.arc(w*0.3,h*0.5,h*0.4,0,7);g.fill();g.fillStyle='#1e3caa';g.fillRect(w*0.6,h*0.3,w*0.35,h*0.4);";
    const png = await encode(page, { w: 300, h: 150, type: "image/png", draw: logo }); // transparent background
    let d = await upload(page, "Logo (final).png", "image/png", png);
    assert.equal(await page.isVisible("#error"), false);
    assert.equal(Math.round(d.source.widthMM), 40);
    assert.equal(d.stats.colors, 2, "two thread colors, the transparency is left out");
    assert.equal(await page.inputValue("#name"), "Logo final");

    const jpg = await encode(page, { w: 400, h: 300, type: "image/jpeg", quality: 0.8, draw: "const gr=g.createLinearGradient(0,0,w,h);gr.addColorStop(0,'#234');gr.addColorStop(1,'#9cf');g.fillStyle=gr;g.fillRect(0,0,w,h);g.fillStyle='#fc3';g.beginPath();g.arc(w/2,h/2,90,0,7);g.fill();" });
    d = await upload(page, "photo.jpg", "image/jpeg", jpg);
    assert.ok(d.stats.stitches > 500, "photo digitized");

    const webp = await encode(page, { w: 200, h: 200, type: "image/webp", quality: 0.9, draw: "g.fillStyle='#fff';g.fillRect(0,0,w,h);" + logo });
    d = await upload(page, "logo.webp", "image/webp", webp);
    assert.ok(d.stats.colors >= 2);

    d = await upload(page, "logo.gif", "image/gif", Buffer.from(GIF, "base64"));
    assert.equal(d.stats.colors, 1);

    // SVG with a viewBox but no width or height: drawn at its own aspect.
    d = await upload(page, "nosize.svg", "image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect x="10" y="10" width="80" height="80" fill="#c00"/><circle cx="150" cy="50" r="40" fill="#06c"/></svg>');
    assert.ok(Math.abs(d.source.heightMM / d.source.widthMM - 0.5) < 0.1, "SVG aspect kept");

    // EXIF orientation: a wide JPEG tagged "rotate 90°" is loaded tall.
    const wide = await encode(page, { w: 300, h: 120, type: "image/jpeg", quality: 0.9, draw: "g.fillStyle='#fff';g.fillRect(0,0,w,h);g.fillStyle='#a00';g.fillRect(10,10,280,100);" });
    await upload(page, "rotated.jpg", "image/jpeg", withOrientation(wide, 6));
    const dims = await page.evaluate(() => [window.__threadmark.state.image.width, window.__threadmark.state.image.height]);
    assert.ok(dims[1] > dims[0], `EXIF rotation applied (${dims})`);

    // A very large image is scaled down before digitizing.
    const huge = await encode(page, { w: 6000, h: 3000, type: "image/png", draw: "g.fillStyle='#fff';g.fillRect(0,0,w,h);g.fillStyle='#05c';g.beginPath();g.arc(1500,1500,1200,0,7);g.fill();" });
    await upload(page, "huge.png", "image/png", huge);
    assert.equal(await page.evaluate(() => Math.max(window.__threadmark.state.image.width, window.__threadmark.state.image.height)), 1600);

    // A tiny image still works.
    const tiny = await encode(page, { w: 4, h: 4, type: "image/png", draw: "g.fillStyle='#fff';g.fillRect(0,0,w,h);g.fillStyle='#d00';g.fillRect(1,1,2,2);" });
    d = await upload(page, "tiny.png", "image/png", tiny);
    assert.ok(d.stats.stitches > 0);

    // Nothing to stitch: an explanation, and no stale results or downloads.
    const blank = await encode(page, { w: 100, h: 100, type: "image/png", draw: "g.fillStyle='#fff';g.fillRect(0,0,w,h);" });
    await upload(page, "blank.png", "image/png", blank);
    assert.match(await page.textContent("#error"), /Nothing to stitch/);
    assert.equal(await page.locator("#stats .stat").count(), 0, "old stats cleared");
    assert.equal(await page.locator("#threads .thread").count(), 0, "old threads cleared");
    assert.ok(await page.isDisabled("#dlAll"), "nothing to download");
    // Turning background removal off gives a design again.
    d = await after_(page, () => page.uncheck("#removeBg"));
    assert.ok(d && (await page.isEnabled("#dlAll")));
    assert.equal(await page.isVisible("#error"), false);
    await page.check("#removeBg");

    // Paste from the clipboard.
    d = await after_(page, () => page.evaluate((bytes) => {
      const dt = new DataTransfer(); dt.items.add(new File([Uint8Array.from(bytes)], "image.png", { type: "image/png" }));
      window.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt }));
    }, png));
    assert.equal(await page.inputValue("#name"), "image");
    // Drag and drop, also onto the preview (the browser must not navigate away).
    for (const target of ["#drop .ic", "#cv"]) {
      const prevented = [];
      d = await after_(page, async () => prevented.push(...await page.evaluate(({ bytes, target }) => {
        const dt = new DataTransfer(); dt.items.add(new File([Uint8Array.from(bytes)], "dropped.webp", { type: "image/webp" }));
        const el = document.querySelector(target);
        const over = new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true });
        const drop = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true });
        el.dispatchEvent(over); el.dispatchEvent(drop);
        return [over.defaultPrevented, drop.defaultPrevented];
      }, { bytes: webp, target })));
      assert.deepEqual(prevented, [true, true], target);
      assert.equal(await page.inputValue("#name"), "dropped");
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("ui: settings, validation, persistence, thread colors, downloads", { skip }, async () => {
  const { ctx, page, errors } = await open();
  try {
    await page.getByRole("button", { name: "Flower" }).click();
    await page.waitForFunction(() => window.__threadmark.state.design && document.getElementById("busy").hidden, null, { timeout: 45000 });
    await after_(page, () => setField(page, "#width", "40"));

    // Material: preset fields and tip change.
    const tip0 = await page.textContent("#materialTip");
    await after_(page, () => page.selectOption("#material", "towel"));
    assert.equal(await page.inputValue("#fillSpacing"), "0.26");
    assert.notEqual(await page.textContent("#materialTip"), tip0);
    assert.match(await page.textContent("#materialTip"), /Knockdown/);
    assert.ok((await kinds(page)).includes("knockdown"));
    await after_(page, () => page.selectOption("#material", "twill"));

    // Hoop: warnings follow the hoop without re-digitizing.
    await page.selectOption("#hoop", "5"); // cap, 130 x 60
    await after_(page, () => setField(page, "#width", "90"));
    assert.match(await page.innerText("#warnings"), /Too big for the Cap/);
    await page.selectOption("#hoop", "3");
    assert.doesNotMatch(await page.isVisible("#warnings") ? await page.innerText("#warnings") : "", /Too big/);
    await after_(page, () => setField(page, "#width", "40"));

    // Width limits (without waiting: each change replaces the job before it).
    for (const [v, want] of [["10", "20"], ["900", "400"], ["", "100"], ["-5", "20"]]) {
      await setField(page, "#width", v);
      assert.equal(await page.inputValue("#width"), want, `width ${v}`);
      assert.equal(await page.inputValue("#widthR"), want);
    }
    assert.equal(Math.round((await after_(page, () => setField(page, "#width", "40"))).source.widthMM), 40);

    // Patch, cutting line, basting box; "Restore defaults" hides the patch options.
    await after_(page, () => page.check("#patch"));
    assert.ok(await page.isVisible("#patchOpts"));
    assert.deepEqual((await kinds(page)).slice(0, 2), ["placement", "tackdown"]);
    await after_(page, () => page.check("#cutLine"));
    assert.equal((await kinds(page)).at(-1), "cutline");
    await page.click("summary");
    await after_(page, () => page.click("#reset"));
    assert.equal(await page.isChecked("#patch"), false);
    assert.equal(await page.isVisible("#patchOpts"), false);
    await after_(page, () => page.check("#baste"));
    assert.equal((await kinds(page))[0], "baste");
    await after_(page, () => page.uncheck("#baste"));

    // Invalid stitch settings are corrected (negative spacing used to hang the digitizer forever).
    for (const [k, v, want] of [["fillSpacing", "-1", "0.15"], ["fillSpacing", "", "0.22"], ["satinSpacing", "0", "0.3"], ["fillStitch", "-2", "2"], ["trimJumps", "0", "1"], ["minArea", "50", "10"]]) {
      await after_(page, () => setField(page, "#" + k, v));
      assert.equal(await page.inputValue("#" + k), want, `${k} = ${JSON.stringify(v)}`);
    }
    await after_(page, () => page.click("#reset"));
    assert.equal(await page.inputValue("#fillSpacing"), "0.22");

    // Thread colors: every stop of a thread follows; PES and JEF use the new color.
    await after_(page, () => page.check("#patch"));
    const fileColors = () => page.evaluate(() => {
      const f = window.__threadmark.files(), p = f.pes.data, j = f.jef.data;
      const n = new DataView(j.buffer).getInt32(24, true);
      const o = p[8] | (p[9] << 8) | (p[10] << 16) | (p[11] << 24); // PEC offset (v6 header)
      return { pes: Array.from(p.slice(o + 49, o + 49 + p[o + 48] + 1)), jef: Array.from(new Int32Array(j.slice(0x74, 0x74 + 4 * n).buffer)) };
    });
    const before = await fileColors();
    await page.locator("#threads input").first().evaluate((i) => { i.value = "#ff0000"; i.dispatchEvent(new Event("input", { bubbles: true })); });
    const rows = await page.$$eval("#threads .thread", (rs) => rs.slice(0, 2).map((r) => [r.querySelector("input").value, r.querySelector(".t").innerText]));
    for (const [value, text] of rows) { assert.equal(value, "#ff0000"); assert.match(text, /#FF0000/); assert.match(text, /Brother Red/); }
    assert.match(rows[0][1], /Guide line/, "the stop's role stays in its label");
    const changed = await fileColors();
    assert.notEqual(changed.pes[0], before.pes[0]); assert.equal(changed.pes[0], changed.pes[1]);
    assert.notEqual(changed.jef[0], before.jef[0]); assert.equal(changed.jef[0], changed.jef[1]);
    // A design thread recolored, then the design re-digitized: the new color stays on the same thread color.
    const target = await page.evaluate(() => { const c = window.__threadmark.state.design.colors.find((c) => c.kind === "design"); return c.hex; });
    await page.locator("#threads input").nth(2).evaluate((i) => { i.value = "#00ff00"; i.dispatchEvent(new Event("input", { bubbles: true })); });
    await after_(page, () => setField(page, "#width", "44"));
    const pairs = await page.evaluate(() => { const t = window.__threadmark; const d = t.state.design; return d.colors.map((c, i) => [c.hex, document.querySelectorAll("#threads input")[i].value]); });
    const green = pairs.filter(([, v]) => v === "#00ff00");
    assert.ok(green.length >= 1, "override kept");
    const near = (a, b) => { const x = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16)), y = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16)); return Math.hypot(...x.map((v, i) => v - y[i])) < 48; };
    for (const [hex] of green) assert.ok(near(hex, target), `override on ${hex}, was set on ${target}`);
    assert.ok(pairs.filter(([, v]) => v === "#ff0000").length === 2, "border override kept");

    // Downloads: names, ZIP contents.
    await page.fill("#name", "My Flower");
    for (const fmt of ["dst", "pes", "jef", "exp"]) {
      const [dl] = await Promise.all([page.waitForEvent("download"), page.click(`[data-fmt=${fmt}]`)]);
      assert.equal(dl.suggestedFilename(), `My_Flower.${fmt}`);
      assert.ok(readFileSync(await dl.path()).length > 100);
    }
    const [dz] = await Promise.all([page.waitForEvent("download"), page.click("#dlAll")]);
    assert.equal(dz.suggestedFilename(), "My_Flower_embroidery.zip");
    const entries = unzip(readFileSync(await dz.path()));
    assert.deepEqual(Object.keys(entries).sort(), ["My_Flower.dst", "My_Flower.exp", "My_Flower.jef", "My_Flower.pes", "My_Flower_project.json", "My_Flower_stitchartist.svg", "My_Flower_threads.txt"]);
    for (const [n, data] of Object.entries(entries)) assert.ok(data.length > 50, n);
    assert.equal(entries["My_Flower.pes"].subarray(0, 8).toString(), "#PES0070");
    assert.equal(JSON.parse(entries["My_Flower_project.json"]).name, "My Flower");
    assert.match(entries["My_Flower.dst"].subarray(0, 20).toString("latin1"), /^LA:My Flower/);

    // Rapid changes: only the last one counts, and stale jobs are not waited for.
    const t0 = Date.now();
    for (const n of ["1", "2", "3", "4", "2"]) { await page.selectOption("#colors", n); await page.waitForTimeout(300); }
    await page.waitForFunction(() => document.getElementById("busy").hidden, null, { timeout: 45000 });
    const d = await page.evaluate(() => window.__threadmark.state.design);
    assert.equal(d.colors.filter((c) => c.kind === "design").length >= 1, true);
    assert.equal(await page.evaluate(() => window.__threadmark.state.design.stats.colors), 3, "2 colors + patch border");
    assert.ok(Date.now() - t0 < 30000);

    // Saved settings across a reload.
    await page.selectOption("#material", "fleece");
    await page.uncheck("#removeBg");
    await page.selectOption("#hoop", "4");
    await page.getByRole("button", { name: "Navy fabric" }).click();
    await page.reload();
    assert.equal(await page.inputValue("#material"), "fleece");
    assert.match(await page.textContent("#materialTip"), /Knockdown stitches are added/);
    assert.equal(await page.isChecked("#removeBg"), false);
    assert.ok(await page.isDisabled("#removeHoles"));
    assert.equal(await page.inputValue("#hoop"), "4");
    assert.equal(await page.inputValue("#width"), "44");
    assert.equal(await page.inputValue("#colors"), "2");
    assert.equal(await page.locator('[aria-label="Navy fabric"]').getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#patchOpts").getAttribute("hidden"), null);

    // Bad values in storage (from an older version) are corrected, and the app still works.
    await page.evaluate(() => localStorage.setItem("threadmark:settings", JSON.stringify({ width: -4, colors: 99, fillSpacing: -1, satinSpacing: 0, fillStitch: "x", trimJumps: 0, patchColor: "red" })));
    await page.reload();
    assert.equal(await page.inputValue("#fillSpacing"), "0.15");
    assert.equal(await page.inputValue("#satinSpacing"), "0.3");
    assert.equal(await page.inputValue("#fillStitch"), "4");
    assert.equal(await page.inputValue("#colors"), "0");
    await page.getByRole("button", { name: "Flower" }).click();
    await page.waitForFunction(() => window.__threadmark.state.design && document.getElementById("busy").hidden, null, { timeout: 45000 });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("ui: preview divider, zoom, pan, sew-out, jumps, keyboard, resize", { skip }, async () => {
  const { ctx, page, errors } = await open();
  try {
    await page.evaluate(() => { document.getElementById("width").value = 50; });
    await page.getByRole("button", { name: "Trail badge" }).click();
    await page.waitForFunction(() => window.__threadmark.state.design && document.getElementById("busy").hidden, null, { timeout: 45000 });
    const S = () => page.evaluate(() => { const s = window.__threadmark.state; return { zoom: s.zoom, panX: s.panX, panY: s.panY, divider: s.divider }; });
    const cv = page.locator("#cv");
    await cv.scrollIntoViewIfNeeded();
    let box = await cv.boundingBox();
    // Divider: drag.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.85, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    assert.ok(Math.abs((await S()).divider - 0.85) < 0.02);
    // Left side shows the image, right side stitches: the pixels differ.
    // Keyboard.
    await cv.focus();
    await page.keyboard.press("ArrowLeft");
    assert.ok(Math.abs((await S()).divider - 0.83) < 0.02);
    await page.keyboard.press("Home");
    assert.equal((await S()).divider, 0);
    await page.keyboard.press("+");
    assert.equal((await S()).zoom, 1.5);
    await page.keyboard.press("-");
    assert.equal((await S()).zoom, 1);
    // Zoom buttons, pan, zoom out resets the pan.
    await page.click("#zin"); await page.click("#zin");
    assert.equal((await S()).zoom, 2.25);
    box = await cv.boundingBox();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.5, { steps: 4 });
    await page.mouse.up();
    const p = await S();
    assert.ok(Math.abs(p.panX - 0.1) < 0.02 && Math.abs(p.panY + 0.1) < 0.02, JSON.stringify(p));
    for (let i = 0; i < 3; i++) await page.click("#zout");
    assert.deepEqual(await S(), { zoom: 1, panX: 0, panY: 0, divider: 0 });
    // Wheel zooms in; wheel down at 1x scrolls the page instead of being trapped.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -200);
    await page.waitForFunction(() => window.__threadmark.state.zoom > 1);
    await page.mouse.wheel(0, 200);
    await page.waitForFunction(() => window.__threadmark.state.zoom === 1);
    const y0 = await page.evaluate(() => scrollY);
    await page.mouse.wheel(0, 300);
    await page.waitForFunction((y0) => scrollY > y0, y0);
    // Sew-out and jumps.
    await page.locator("#sim").fill("300");
    assert.match(await page.textContent("#simInfo"), /of .* stitches/);
    await page.locator("#sim").fill("1000");
    assert.equal(await page.textContent("#simInfo"), "");
    await page.check("#showJumps");
    // Fabric swatches and a custom color change the preview background.
    const corner = () => page.evaluate(() => Array.from(document.getElementById("cv").getContext("2d").getImageData(2, 2, 1, 1).data.slice(0, 3)));
    await page.getByRole("button", { name: "Black fabric" }).click();
    const black = await corner();
    assert.ok(black.every((v) => v < 60), String(black));
    await page.locator('input[aria-label="Custom fabric color"]').evaluate((i) => { i.value = "#ff8800"; i.dispatchEvent(new Event("input")); });
    const orange = await corner();
    assert.ok(orange[0] > 200 && orange[2] < 60, String(orange));
    assert.equal(await page.getByRole("button", { name: "Black fabric" }).getAttribute("aria-pressed"), "false");
    // Resize: the canvas follows its box at the device pixel ratio.
    await page.setViewportSize({ width: 700, height: 900 });
    await page.waitForFunction(() => Math.abs(cv.width - cv.clientWidth * devicePixelRatio) < 2);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("ui: phones and tablets, light and dark: layout, labels, timing", { skip }, async () => {
  const devices = [["iPhone 13", "light"], ["iPhone 13", "dark"], ["Pixel 7", "dark"], ["iPad (gen 7)", "light"]];
  for (const [name, colorScheme] of devices) {
    const { ctx, page, errors } = await open({ ...playwright.devices[name], colorScheme });
    try {
      const t0 = Date.now();
      await page.getByRole("button", { name: "Team lettering" }).click(); // 100 mm
      await page.waitForFunction(() => window.__threadmark.state.design && document.getElementById("busy").hidden, null, { timeout: 45000 });
      const ms = Date.now() - t0;
      assert.ok(ms < 30000, `${name}: first preview of a 100 mm design took ${ms} ms`);
      const dpr = await page.evaluate(() => devicePixelRatio);
      assert.ok(Math.abs(await page.evaluate(() => cv.width / cv.clientWidth) - Math.min(3, dpr)) < 0.02, "sharp on high-DPI screens");
      // Colors follow the scheme.
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      assert.equal(bg, colorScheme === "dark" ? "rgb(16, 19, 24)" : "rgb(245, 246, 248)");
      // Every visible control has an accessible name.
      await page.click("summary");
      const unnamed = await page.evaluate(() => [...document.querySelectorAll("input, select, button, textarea")]
        .filter((e) => e.offsetParent && !(e.getAttribute("aria-label") || e.labels?.[0]?.textContent.trim() || e.textContent.trim() || e.title))
        .map((e) => e.id || e.outerHTML.slice(0, 60)));
      assert.deepEqual(unnamed, [], `${name}: controls without a name`);
      if (name === "iPhone 13") {
        await page.check("#patch");
        for (const w of [320, 360, 375, 390, 414, 430]) {
          await page.setViewportSize({ width: w, height: 800 });
          const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.equal(over, 0, `${colorScheme}: scrolls sideways at ${w} px`);
        }
        // Landscape: the preview (which takes every touch) leaves room to scroll the page.
        await page.setViewportSize({ width: 844, height: 390 });
        await page.waitForFunction(() => cv.clientHeight <= 390 * 0.7 + 1);
        assert.ok(await page.evaluate(() => Math.abs(cv.width / cv.clientWidth - cv.height / cv.clientHeight) < 0.05), "not stretched");
      }
      assert.deepEqual(errors, [], name);
    } finally { await ctx.close(); }
  }
  // Offline: the service worker is only registered over HTTPS (skipped on
  // http://127.0.0.1 here), so check what it would precache instead.
  const sw = readFileSync(join(site, "stitch", "sw.js"), "utf8");
  for (const f of ["./", "index.html", "app.js", "engine.js", "formats.js", "worker.js", "samples.js", "manifest.webmanifest", "icons/icon-192.png"]) assert.ok(sw.includes(`"${f}"`), f);
});
