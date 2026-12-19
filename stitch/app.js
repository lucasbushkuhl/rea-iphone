// Threadmark UI: load an image, digitize it in a worker, preview stitches,
// download machine files.
import { DEFAULTS, CMD, FABRICS as MATERIALS, hex, splitForHoop } from "./engine.js";
import { writeDST, writePES, writeJEF, writeEXP, writeCutSVG, writeVectorSVG, zip, colorSheet, nearestThread, PEC_THREADS, JEF_THREADS } from "./formats.js";
import { SAMPLES } from "./samples.js";

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem("threadmark:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("threadmark:" + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const NUMERIC = ["fillSpacing", "fillStitch", "satinSpacing", "satinMaxWidth", "pullComp", "underlap", "nestMax", "trimJumps", "minArea"];
const PRESET_KEYS = ["fillSpacing", "fillStitch", "satinSpacing", "pullComp", "nestMax"];
const CHECKS = ["removeBg", "removeHoles", "underlay", "ties", "blend", "patch", "cutLine", "baste", "applique", "stipple", "feather"];
const SELECTS = ["fillStyle", "fillPattern", "fillAngle"];
// Sewing fields (mm) of common hoops.
const HOOPS = [["4 × 4 in (100 × 100)", 100, 100], ["5 × 7 in (130 × 180)", 130, 180], ["6 × 10 in (160 × 260)", 160, 260], ["8 × 8 in (200 × 200)", 200, 200], ["8 × 12 in (200 × 300)", 200, 300], ["Cap front, flat hat hoop (76 × 51)", 76, 51], ["Jacket back (360 × 350)", 360, 350]];
const FABRIC_COLORS = [["White", "#f7f7f4"], ["Heather gray", "#b9bcc2"], ["Black", "#1b1c1f"], ["Navy", "#1f2a44"], ["Red", "#a8212c"], ["Khaki", "#c8b48a"], ["Forest", "#2f4a36"]];

const state = {
  image: null,        // { width, height, data } sent to the worker
  source: null,       // canvas holding the original, for the comparison view
  name: "design",
  design: null,       // last result from the worker
  threadOverride: {}, // thread key -> hex chosen by the user (applies to every stop of that thread)
  fabric: store.get("fabric", FABRIC_COLORS[1][1]),
  zoom: 1, panX: 0, panY: 0, divider: 0.5,
  job: 0,
};

// ---------- worker ----------
let worker = null, running = false;
function getWorker() {
  if (!worker) {
    worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    worker.onmessage = (e) => {
      if (e.data.id !== state.job) return;
      running = false;
      $("busy").hidden = true;
      if (e.data.error) { showError(e.data.error); setDesign(null); return; }
      showError("");
      setDesign(e.data.design);
    };
    worker.onerror = (e) => { running = false; $("busy").hidden = true; showError("The digitizer stopped: " + (e.message || "unknown error")); setDesign(null); };
  }
  return worker;
}
// A job still running is for settings that have changed since: stop it
// rather than wait for it (each one can take seconds).
function stopWorker() { if (worker && running) { worker.terminate(); worker = null; running = false; } }

// A setting as a number inside its field's limits; empty or invalid values
// fall back to the default (zero or negative spacings would never finish).
function fallback(k) {
  if (k === "trimJumps") return 3;
  if (k === "width") return 100;
  const m = MATERIALS[$("material").value];
  return PRESET_KEYS.includes(k) && m ? m[k] : DEFAULTS[k];
}
function num(k, v = $(k).value) {
  const e = $(k), n = parseFloat(v);
  if (!Number.isFinite(n)) return fallback(k);
  return clamp(n, e.min === "" ? -Infinity : +e.min, e.max === "" ? Infinity : +e.max);
}
function options() {
  const o = { widthMM: num("width"), colors: +$("colors").value || 0 };
  for (const k of NUMERIC) o[k] = num(k);
  o.removeBackground = $("removeBg").checked;
  o.removeHoles = $("removeHoles").checked;
  o.underlay = $("underlay").checked;
  o.ties = $("ties").checked;
  o.blend = $("blend").checked;
  o.fabric = $("material").value;
  o.fillStyle = $("fillStyle").value;
  o.fillPattern = $("fillPattern").value;
  o.fillAngle = +$("fillAngle").value;
  o.feather = $("feather").checked;
  o.patch = $("patch").checked;
  o.cutLine = $("cutLine").checked;
  o.patchColor = hexToRgb($("patchColor").value);
  o.knockdownColor = hexToRgb(state.fabric);
  o.baste = $("baste").checked;
  o.needles = +$("needles").value || 0;
  o.applique = $("applique").checked;
  o.stipple = $("stipple").checked;
  // Basting thread that stands out from the fabric, so it is easy to remove.
  o.basteColor = luminance(state.fabric) > 0.5 ? [220, 30, 120] : [255, 230, 40];
  return o;
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

let debounce = 0;
function redigitize(delay = 250) {
  if (!state.image) return;
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    state.job++;
    $("busy").hidden = false;
    stopWorker();
    getWorker().postMessage({ id: state.job, image: state.image, options: options() });
    running = true;
  }, delay);
}

function showError(msg) { $("error").hidden = !msg; $("error").textContent = msg; }

// The current result, or none (loading a new image, or an error): stale
// stats, threads and downloads from an earlier design are never shown.
function setDesign(d) {
  state.design = d;
  remapOverrides();
  for (const b of document.querySelectorAll("#dlAll, [data-fmt]")) b.disabled = !d;
  if (d) { updateAll(); return; }
  $("stats").replaceChildren(); $("threads").replaceChildren(); $("warnings").replaceChildren(); $("warnings").hidden = true;
  $("simInfo").textContent = "";
  noteHeight(); sizeCanvas(); draw();
}

// ---------- loading images ----------
async function loadBlob(blob, name) {
  showError("");
  try {
    let bmp;
    const isSvg = blob.type === "image/svg+xml" || /\.svg$/i.test(name);
    if (isSvg || typeof createImageBitmap !== "function") {
      const url = URL.createObjectURL(blob);
      bmp = new Image();
      bmp.src = url;
      await bmp.decode();
      URL.revokeObjectURL(url);
    } else {
      bmp = await createImageBitmap(blob);
    }
    let w = bmp.naturalWidth || bmp.width, h = bmp.naturalHeight || bmp.height;
    if (!w || !h) { w = 1000; h = 1000; }
    // SVGs are drawn large; photos are capped (about 1000-1600 px is plenty
    // at 0.1 mm per pixel).
    const k = isSvg ? 1600 / Math.max(w, h) : Math.min(1, 1600 / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * k)), ch = Math.max(1, Math.round(h * k));
    const c = document.createElement("canvas");
    c.width = cw; c.height = ch;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(bmp, 0, 0, cw, ch);
    const id = g.getImageData(0, 0, cw, ch);
    state.image = { width: cw, height: ch, data: id.data };
    state.source = c;
    state.name = (name.replace(/\.[a-z0-9]+$/i, "").replace(/[^A-Za-z0-9 _-]/g, "").trim() || "design").slice(0, 16);
    $("name").value = state.name;
    state.threadOverride = {};
    state.zoom = 1; state.panX = 0; state.panY = 0; state.divider = 0.5;
    $("preview").hidden = false; $("side").hidden = false; $("layout").classList.add("loaded");
    $("drop").querySelector("p").textContent = name;
    setDesign(null);
    redigitize(0);
  } catch (err) {
    showError("That image couldn't be opened. Try a PNG, JPG, WebP or SVG.");
  }
}

$("pick").onclick = () => $("file").click();
$("file").onchange = () => { const f = $("file").files[0]; if (f) loadBlob(f, f.name); $("file").value = ""; };
// Files dropped anywhere on the page are opened here (the browser would
// otherwise leave the app to show the file).
const drop = $("drop");
const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
window.addEventListener("dragover", (e) => { if (!hasFiles(e)) return; e.preventDefault(); drop.classList.toggle("over", drop.contains(e.target)); });
window.addEventListener("dragleave", (e) => { if (!e.relatedTarget) drop.classList.remove("over"); });
window.addEventListener("drop", (e) => { if (!hasFiles(e)) return; e.preventDefault(); drop.classList.remove("over"); const f = e.dataTransfer.files[0]; if (f) loadBlob(f, f.name); });
window.addEventListener("paste", (e) => { const f = [...(e.clipboardData?.files ?? [])].find((x) => x.type.startsWith("image/")); if (f) loadBlob(f, f.name || "pasted.png"); });

for (const s of SAMPLES) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "btn small"; b.textContent = s.name;
  b.onclick = () => { $("width").value = $("widthR").value = s.widthMM; loadBlob(new Blob([s.svg], { type: "image/svg+xml" }), s.id + ".svg"); };
  $("samples").append(b);
}

// ---------- settings ----------
for (let n = 1; n <= 15; n++) $("colors").append(new Option(`${n} color${n > 1 ? "s" : ""}`, n));
for (const [k, m] of Object.entries(MATERIALS)) $("material").append(new Option(m.label, k));
for (let a = 0; a < 180; a += 15) $("fillAngle").append(new Option(`${a}°`, a));
HOOPS.forEach(([n], i) => $("hoop").append(new Option(n, i)));
$("hoop").value = store.get("hoop", 1);
$("hoop").onchange = () => { store.set("hoop", +$("hoop").value); if (state.design) updateAll(); };
function materialTip() {
  const m = MATERIALS[$("material").value];
  $("materialTip").textContent = m.tip + (m.knockdown ? " Knockdown stitches are added in the fabric color." : "");
}
function applyMaterial() {
  const m = MATERIALS[$("material").value];
  for (const k of PRESET_KEYS) $(k).value = m[k];
  $("baste").checked = !!m.baste;
  materialTip();
}
// Controls that depend on a checkbox.
function syncChecks() { $("removeHoles").disabled = !$("removeBg").checked; $("patchOpts").hidden = !$("patch").checked; }
function applyDefaults() {
  for (const k of NUMERIC) $(k).value = k === "trimJumps" ? 3 : DEFAULTS[k];
  $("underlay").checked = true; $("ties").checked = true; $("blend").checked = true;
  $("patch").checked = false; $("cutLine").checked = false; $("applique").checked = false; $("stipple").checked = false;
  $("fillStyle").value = DEFAULTS.fillStyle; $("fillPattern").value = DEFAULTS.fillPattern; $("fillAngle").value = DEFAULTS.fillAngle; $("feather").checked = DEFAULTS.feather;
  $("material").value = DEFAULTS.fabric;
  applyMaterial();
}
applyDefaults();
const saved = store.get("settings", null);
if (saved) {
  if (saved.material && MATERIALS[saved.material]) { $("material").value = saved.material; materialTip(); }
  for (const k of NUMERIC) if (saved[k] != null) $(k).value = num(k, saved[k]);
  for (const k of CHECKS) if (saved[k] != null) $(k).checked = !!saved[k];
  for (const k of SELECTS) if (saved[k] != null && $(k).querySelector(`option[value="${saved[k]}"]`)) $(k).value = saved[k];
  if (saved.width) $("width").value = $("widthR").value = num("width", saved.width);
  if (saved.colors != null && $("colors").querySelector(`option[value="${+saved.colors}"]`)) $("colors").value = +saved.colors;
  if (saved.needles != null && $("needles").querySelector(`option[value="${+saved.needles}"]`)) $("needles").value = +saved.needles;
  if (/^#[0-9a-f]{6}$/i.test(saved.patchColor ?? "")) $("patchColor").value = saved.patchColor;
}
syncChecks();
function saveSettings() {
  const s = { width: num("width"), colors: +$("colors").value, needles: +$("needles").value, material: $("material").value, patchColor: $("patchColor").value };
  for (const k of NUMERIC) s[k] = num(k);
  for (const k of CHECKS) s[k] = $(k).checked;
  for (const k of SELECTS) s[k] = $(k).value;
  store.set("settings", s);
}
$("widthR").oninput = () => { $("width").value = $("widthR").value; noteHeight(); saveSettings(); redigitize(350); };
$("width").onchange = () => { $("width").value = num("width"); $("widthR").value = $("width").value; noteHeight(); saveSettings(); redigitize(); };
for (const k of NUMERIC) $(k).addEventListener("change", () => { $(k).value = num(k); saveSettings(); redigitize(); });
$("colors").addEventListener("change", () => { saveSettings(); redigitize(); });
$("needles").addEventListener("change", () => { saveSettings(); redigitize(); });
for (const k of CHECKS) $(k).addEventListener("change", () => { syncChecks(); saveSettings(); redigitize(); });
$("material").addEventListener("change", () => { applyMaterial(); saveSettings(); redigitize(); });
$("patchColor").addEventListener("change", () => { saveSettings(); redigitize(); });
for (const k of SELECTS) $(k).addEventListener("change", () => { saveSettings(); redigitize(); });
$("reset").onclick = () => { applyDefaults(); syncChecks(); saveSettings(); redigitize(); };
$("name").oninput = () => { state.name = $("name").value.replace(/[^A-Za-z0-9 _-]/g, "").slice(0, 16) || "design"; };

function noteHeight() {
  const s = state.design?.source;
  if (!s) { $("heightNote").textContent = ""; return; }
  const w = num("width");
  $("heightNote").textContent = `Height about ${Math.round((w * s.heightMM) / s.widthMM)} mm. Designs from 20 mm cap logos up to 400 mm jacket backs.`;
}

for (const [name, color] of FABRIC_COLORS) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "sw"; b.style.background = color; b.title = name; b.setAttribute("aria-label", name + " fabric");
  b.setAttribute("aria-pressed", String(color === state.fabric));
  b.onclick = () => { state.fabric = color; store.set("fabric", color); for (const x of $("fabrics").children) if (x.classList.contains("sw")) x.setAttribute("aria-pressed", String(x === b)); draw(); };
  $("fabrics").append(b);
}
const custom = document.createElement("input");
custom.type = "color"; custom.value = state.fabric; custom.title = "Custom fabric color"; custom.setAttribute("aria-label", "Custom fabric color");
custom.style.cssText = "width:40px;height:34px;border:1px solid var(--line);border-radius:8px;padding:0;background:none";
custom.oninput = () => { state.fabric = custom.value; store.set("fabric", custom.value); for (const x of $("fabrics").children) if (x.classList?.contains("sw")) x.setAttribute("aria-pressed", "false"); draw(); };
$("fabrics").append(custom);

// ---------- design with the user's thread colors ----------
function threadColors() {
  const d = state.design;
  return d.colors.map((c) => state.threadOverride[c.thread]?.to ?? c.hex);
}
// Overrides are keyed by thread; a new result can number its colors
// differently, so each override moves to the thread nearest the color it
// replaced (special threads such as the patch border keep their key).
function remapOverrides() {
  const d = state.design, old = state.threadOverride;
  if (!d || !Object.keys(old).length) return;
  const next = {}, dist = (a, b) => { const x = hexToRgb(a), y = hexToRgb(b); return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]); };
  const numeric = (t) => /^\d+$/.test(String(t));
  for (const [k, ov] of Object.entries(old)) {
    if (!numeric(k)) { if (d.colors.some((c) => c.thread === k)) next[k] = ov; continue; }
    let best = null, bd = 48;
    for (const c of d.colors) if (numeric(c.thread) && !next[c.thread] && dist(c.hex, ov.from) < bd) { best = c; bd = dist(c.hex, ov.from); }
    if (best) next[best.thread] = { from: best.hex, to: ov.to };
  }
  state.threadOverride = next;
}
function designForExport() {
  const d = state.design;
  const cols = threadColors();
  return { ...d, colors: d.colors.map((c, i) => ({ ...c, hex: cols[i], rgb: hexToRgb(cols[i]) })) };
}
const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

// ---------- output ----------
function updateAll() {
  const d = state.design;
  const st = d.stats;
  const h = Math.floor(st.minutes / 60), m = Math.round(st.minutes % 60);
  const stats = [
    ["Size", `${Math.round(d.widthMM)} × ${Math.round(d.heightMM)} mm`],
    ["Stitches", st.stitches.toLocaleString()],
    ["Threads", +$("needles").value > 0 ? `${st.colors} of ${$("needles").value} needles` : st.colors],
    ["Stops", st.stops],
    ["Trims", st.trims],
    ["Sewing time", h ? `${h} h ${m} min` : `~${Math.max(1, m)} min`],
  ];
  $("stats").replaceChildren(...stats.map(([k, v]) => { const e = document.createElement("div"); e.className = "stat"; e.innerHTML = `<div class="k"></div><div class="v"></div>`; e.children[0].textContent = k; e.children[1].textContent = v; return e; }));
  // Checks: hoop fit, density compared with professional files, stop limits.
  const [hn, hw, hh] = HOOPS[+$("hoop").value] ?? HOOPS[1];
  const w = d.widthMM, hgt = d.heightMM, warn = [];
  if (!((w <= hw && hgt <= hh) || (w <= hh && hgt <= hw))) { const parts = splitForHoop(d, hw, hh); warn.push(`Too big for the ${hn} hoop (${Math.round(w)} × ${Math.round(hgt)} mm): the ZIP includes the design split into ${parts?.length ?? "several"} hoopings with alignment marks and instructions. Or reduce the width or choose a larger hoop.`); }
  else if (!(w <= hw && hgt <= hh)) warn.push(`Fits the ${hn} hoop only rotated 90°: rotate the design on the machine.`);
  const area = Math.max(1, w * hgt);
  if (st.overDenseMM2 / area > 0.2 || st.maxLayers > 20) warn.push("Heavier than professional files in places (thread stacking). Consider the knit or woven material setting, or a larger size.");
  if (st.stops > 127) warn.push(`${st.stops} stops: more than Brother machines accept (127). Use fewer colors.`);
  else if (st.stops > 100) warn.push(`${st.stops} stops: older Brother machines accept up to 100.`);
  $("warnings").hidden = !warn.length;
  $("warnings").replaceChildren(...warn.map((t) => { const li = document.createElement("li"); li.textContent = t; return li; }));
  renderThreads();
  noteHeight();
  $("sim").value = 1000;
  sizeCanvas();
  draw();
}

const KIND = { placement: "Guide line: machine stops, place the twill", tackdown: "Tack-down and satin border", knockdown: "Knockdown (fabric color)", cutline: "Cutting line", baste: "Basting box: remove after sewing", "applique-placement": "Applique placement: machine stops, lay the fabric", "applique-tackdown": "Applique tack-down: then trim the fabric close", stipple: "Background stipple", alignment: "Alignment marks" };
function renderThreads() {
  const d = state.design, cols = threadColors();
  $("threads").replaceChildren(...d.colors.map((c, i) => {
    const row = document.createElement("div");
    row.className = "thread";
    const n = document.createElement("span"); n.className = "n"; n.textContent = i + 1;
    const inp = document.createElement("input"); inp.type = "color"; inp.value = cols[i]; inp.dataset.thread = c.thread; inp.setAttribute("aria-label", `Stop ${i + 1} thread color`);
    const t = document.createElement("div"); t.className = "t";
    t.innerHTML = `<span class="mono"></span><small></small>`;
    const label = (hx) => {
      const b = nearestThread(hexToRgb(hx), PEC_THREADS), j = nearestThread(hexToRgb(hx), JEF_THREADS);
      t.children[0].textContent = hx.toUpperCase();
      t.children[1].textContent = (KIND[c.kind] ? KIND[c.kind] + " · " : "") + `Brother ${b.name} · Janome ${j.name}`;
    };
    label(cols[i]);
    inp.relabel = label;
    const s = document.createElement("span"); s.className = "muted mono"; s.style.fontSize = "12.5px"; s.textContent = c.stitches.toLocaleString();
    inp.oninput = () => {
      state.threadOverride[c.thread] = { from: c.hex, to: inp.value };
      for (const other of $("threads").querySelectorAll("input[data-thread]")) if (other.dataset.thread === String(c.thread)) { other.value = inp.value; other.relabel(inp.value); }
      draw();
    };
    row.append(n, inp, t, s);
    return row;
  }));
}

function files() {
  const d = designForExport(), label = state.name || "design", base = label.replace(/\s+/g, "_");
  return {
    dst: { name: base + ".dst", data: writeDST(d, { label, trimJumps: num("trimJumps") }) },
    pes: { name: base + ".pes", data: writePES(d, { label }) },
    jef: { name: base + ".jef", data: writeJEF(d) },
    exp: { name: base + ".exp", data: writeEXP(d, { trimJumps: num("trimJumps") }) },
    txt: { name: base + "_threads.txt", data: colorSheet(d, label, MATERIALS[$("material").value]) },
    ...(writeCutSVG(d) ? { svg: { name: base + "_applique_cut.svg", data: writeCutSVG(d) } } : {}),
    ...(d.vectors?.length ? { vec: { name: base + "_stitchartist.svg", data: writeVectorSVG(d, { name: label }) } } : {}),
    ...splitFiles(d, label, base),
    json: { name: base + "_project.json", data: new TextEncoder().encode(JSON.stringify({ app: "Threadmark", name: label, created: new Date().toISOString(), settings: options(), threads: d.colors.map((c) => ({ hex: c.hex, kind: c.kind, stitches: c.stitches })), stats: d.stats }, null, 2)) },
  };
}
// Designs bigger than the chosen hoop: one set of files per hooping, with
// alignment marks and written instructions.
function splitFiles(d, label, base) {
  const [hn, hw, hh] = HOOPS[+$("hoop").value] ?? HOOPS[1];
  const parts = splitForHoop(d, hw, hh) ?? (hw !== hh ? splitForHoop(d, hh, hw) : null);
  if (!parts) return {};
  const out = {}, lines = [`${label}: ${Math.round(d.widthMM)} x ${Math.round(d.heightMM)} mm, split for the ${hn} hoop into ${parts.length} hoopings.`, ""];
  for (const p of parts) {
    const n = `${base}_part${p.index}_${p.name}`;
    out[n + "_dst"] = { name: n + ".dst", data: writeDST(p.design, { label: `${label} ${p.index}`, trimJumps: num("trimJumps") }) };
    out[n + "_pes"] = { name: n + ".pes", data: writePES(p.design, { label: `${label}${p.index}` }) };
    out[n + "_jef"] = { name: n + ".jef", data: writeJEF(p.design) };
    out[n + "_exp"] = { name: n + ".exp", data: writeEXP(p.design, { trimJumps: num("trimJumps") }) };
    lines.push(`Part ${p.index} (${p.name}): ${p.design.widthMM} x ${p.design.heightMM} mm, centered ${p.offset[0]} mm right and ${p.offset[1]} mm down from the design center.${p.fits ? "" : " WARNING: larger than the hoop field."}`);
  }
  lines.push("", "Sew the parts in order. The first stop of each part sews alignment crosses on the shared edges:", "after re-hooping, jog the needle so the new part's crosses land exactly on the crosses already sewn, then continue.", "Float the fabric on hooped stabilizer or baste it, so it doesn't shift between hoopings.");
  out.split = { name: base + "_hooping_instructions.txt", data: new TextEncoder().encode(lines.join("\r\n") + "\r\n") };
  return out;
}
// Inside a claude.ai artifact the page can't download directly: files go
// through the viewer's downloads capability, which takes only some file
// types, so machine files (PES, DST, ...) are handed over in a ZIP there.
const ALLOWED = new Set("gif png jpg jpeg webp txt json md csv html svg pdf zip".split(" "));
const downloadsNS = (async () => { try { return (await globalThis.claude?.use?.("downloads")) ?? null; } catch { return null; } })();
function anchorSave(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
async function save(name, data, type = "application/octet-stream") {
  const dl = await Promise.race([downloadsNS, new Promise((r) => setTimeout(() => r(null), 300))]);
  if (!dl) return anchorSave(name, data, type);
  const ext = name.split(".").pop().toLowerCase();
  const file = ALLOWED.has(ext) ? { filename: name, data } : { filename: name + ".zip", data: zip([{ name, data }]) };
  try { await dl.save({ filename: file.filename, data: new Blob([file.data]) }); }
  catch (e) {
    if (e?.code === "declined" || e?.code === "rate_limited") return;
    if (e?.code === "host_unavailable") { alert("This app can't save files. Open the page in a browser or on a computer to download."); return; }
    anchorSave(name, data, type);
  }
}
$("dlAll").onclick = () => { if (!state.design) return; const f = files(); save((state.name || "design").replace(/\s+/g, "_") + "_embroidery.zip", zip(Object.values(f)), "application/zip"); };
for (const b of document.querySelectorAll("[data-fmt]")) b.onclick = () => { if (!state.design) return; const f = files()[b.dataset.fmt]; if (f) save(f.name, f.data, b.dataset.fmt === "vec" ? "image/svg+xml" : undefined); };

// ---------- preview ----------
const cv = $("cv"), g = cv.getContext("2d");
function sizeCanvas() {
  const w = cv.parentElement.clientWidth || 600;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const src = state.design?.source ?? (state.source ? { widthMM: state.source.width, heightMM: state.source.height } : { widthMM: 1, heightMM: 1 });
  const aspect = clamp(src.heightMM / src.widthMM, 0.5, 1.4);
  // At most 70% of the window tall (phones in landscape), so the page can
  // still be scrolled past the preview, which takes every touch.
  const h = Math.min(w * aspect, Math.max(240, window.innerHeight * 0.7));
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
}
window.addEventListener("resize", () => { sizeCanvas(); draw(); });

function viewTransform() {
  const d = state.design;
  const s = d.source;
  const W = cv.width, H = cv.height, margin = 0.08;
  const scale = Math.min((W * (1 - 2 * margin)) / s.widthMM, (H * (1 - 2 * margin)) / s.heightMM) * state.zoom;
  return { scale, ox: W / 2 + state.panX * cv.width, oy: H / 2 + state.panY * cv.height };
}

function drawFabric() {
  g.fillStyle = state.fabric; g.fillRect(0, 0, cv.width, cv.height);
  g.save(); g.globalAlpha = 0.08; g.strokeStyle = luminance(state.fabric) > 0.5 ? "#000" : "#fff"; g.lineWidth = 1;
  const step = Math.max(4, cv.width / 160);
  g.beginPath();
  for (let x = -cv.height; x < cv.width; x += step) { g.moveTo(x, 0); g.lineTo(x + cv.height, cv.height); }
  g.stroke(); g.restore();
}
const luminance = (h) => { const [r, gg, b] = hexToRgb(h); return (0.299 * r + 0.587 * gg + 0.114 * b) / 255; };

// The stitches are drawn into a layer once per view; moving the divider
// only composites it (drawing every stitch on each pointer move takes tens
// of milliseconds at phone pixel ratios).
const layer = document.createElement("canvas"), lg = layer.getContext("2d");
let layerDesign = null, layerKey = "", layerShown = 0;
function stitchLayer(d, cols, scale, ox, oy, limit, showJumps) {
  const key = [cols.join(), cv.width, cv.height, scale, ox, oy, limit, showJumps].join("|");
  if (d === layerDesign && key === layerKey) return layerShown;
  layer.width = cv.width; layer.height = cv.height;
  const tw = Math.max(1, 0.42 * scale);
  lg.lineCap = "round"; lg.lineJoin = "round";
  let prev = null, shown = 0;
  for (let i = 0; i < limit; i++) {
    const [cmd, x, y, ci] = d.ops[i];
    const X = ox + x * scale, Y = oy + y * scale;
    if (cmd === CMD.STITCH && prev) {
      lg.strokeStyle = "rgba(0,0,0,0.28)"; lg.lineWidth = tw * 1.15;
      lg.beginPath(); lg.moveTo(prev[0], prev[1] + tw * 0.15); lg.lineTo(X, Y + tw * 0.15); lg.stroke();
      lg.strokeStyle = cols[ci]; lg.lineWidth = tw;
      lg.beginPath(); lg.moveTo(prev[0], prev[1]); lg.lineTo(X, Y); lg.stroke();
      lg.strokeStyle = "rgba(255,255,255,0.22)"; lg.lineWidth = tw * 0.32;
      lg.beginPath(); lg.moveTo(prev[0] - tw * 0.12, prev[1] - tw * 0.12); lg.lineTo(X - tw * 0.12, Y - tw * 0.12); lg.stroke();
      shown++;
    } else if (cmd === CMD.JUMP && prev && showJumps) {
      lg.save(); lg.setLineDash([4, 4]); lg.strokeStyle = "#e0245e"; lg.lineWidth = 1.2; lg.beginPath(); lg.moveTo(prev[0], prev[1]); lg.lineTo(X, Y); lg.stroke(); lg.restore();
    }
    if (cmd === CMD.STITCH || cmd === CMD.JUMP) prev = [X, Y];
  }
  layerDesign = d; layerKey = key; layerShown = shown;
  return shown;
}

function draw() {
  if (!state.source) return;
  if (!state.design) {
    // Before the first result: just the picture.
    g.fillStyle = state.fabric; g.fillRect(0, 0, cv.width, cv.height);
    const k = Math.min(cv.width / state.source.width, cv.height / state.source.height) * 0.84;
    g.drawImage(state.source, (cv.width - state.source.width * k) / 2, (cv.height - state.source.height * k) / 2, state.source.width * k, state.source.height * k);
    return;
  }
  const d = state.design, { scale, ox, oy } = viewTransform();
  const divX = state.divider * cv.width;
  const limit = Math.round((+$("sim").value / 1000) * d.ops.length);
  drawFabric();
  // Right side: stitches.
  const shown = stitchLayer(d, threadColors(), scale, ox, oy, limit, $("showJumps").checked);
  g.save();
  g.beginPath(); g.rect(divX, 0, cv.width - divX, cv.height); g.clip();
  g.drawImage(layer, 0, 0);
  g.restore();
  // Left side: the original, at the same scale and place.
  g.save();
  g.beginPath(); g.rect(0, 0, divX, cv.height); g.clip();
  const s = d.source, c = s.crop;
  g.drawImage(state.source, c.x, c.y, c.w, c.h, ox + s.offsetX * scale, oy + s.offsetY * scale, s.widthMM * scale, s.heightMM * scale);
  g.restore();
  // Divider and handle.
  g.fillStyle = "#2f5fd0"; g.fillRect(divX - 1.5, 0, 3, cv.height);
  const r = 22 * (cv.width / cv.clientWidth || 1);
  g.beginPath(); g.arc(divX, cv.height / 2, r, 0, Math.PI * 2); g.fillStyle = "#2f5fd0"; g.fill();
  g.lineWidth = 3; g.strokeStyle = "#fff"; g.stroke();
  g.beginPath(); g.moveTo(divX - r * 0.2, cv.height / 2 - r * 0.32); g.lineTo(divX - r * 0.48, cv.height / 2); g.lineTo(divX - r * 0.2, cv.height / 2 + r * 0.32);
  g.moveTo(divX + r * 0.2, cv.height / 2 - r * 0.32); g.lineTo(divX + r * 0.48, cv.height / 2); g.lineTo(divX + r * 0.2, cv.height / 2 + r * 0.32); g.stroke();
  const pct = Math.round((limit / d.ops.length) * 100);
  $("simInfo").textContent = pct < 100 ? `${shown.toLocaleString()} of ${d.stats.stitches.toLocaleString()} stitches` : "";
}

$("sim").oninput = draw;
$("showJumps").onchange = draw;
$("zin").onclick = () => { state.zoom = Math.min(12, state.zoom * 1.5); draw(); };
$("zout").onclick = () => { state.zoom = Math.max(1, state.zoom / 1.5); if (state.zoom === 1) { state.panX = 0; state.panY = 0; } draw(); };
cv.addEventListener("wheel", (e) => { if (!state.design || (state.zoom === 1 && e.deltaY > 0)) return; e.preventDefault(); state.zoom = clamp(state.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), 1, 12); if (state.zoom === 1) { state.panX = 0; state.panY = 0; } draw(); }, { passive: false });

cv.addEventListener("keydown", (e) => {
  if (!state.design) return;
  const step = e.shiftKey ? 0.1 : 0.02;
  if (e.key === "ArrowLeft") state.divider = clamp(state.divider - step, 0, 1);
  else if (e.key === "ArrowRight") state.divider = clamp(state.divider + step, 0, 1);
  else if (e.key === "Home") state.divider = 0;
  else if (e.key === "End") state.divider = 1;
  else if (e.key === "+" || e.key === "=") { $("zin").click(); e.preventDefault(); return; }
  else if (e.key === "-") { $("zout").click(); e.preventDefault(); return; }
  else return;
  e.preventDefault(); draw();
});

let drag = null;
cv.addEventListener("pointerdown", (e) => {
  if (!state.design) return;
  const rect = cv.getBoundingClientRect();
  const x = (e.clientX - rect.left) / rect.width;
  drag = Math.abs(x - state.divider) * rect.width < 30 || state.zoom === 1 ? { mode: "divider" } : { mode: "pan", x: e.clientX, y: e.clientY, px: state.panX, py: state.panY };
  if (drag.mode === "divider") { state.divider = clamp(x, 0, 1); draw(); }
  cv.setPointerCapture(e.pointerId);
});
cv.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const rect = cv.getBoundingClientRect();
  if (drag.mode === "divider") state.divider = clamp((e.clientX - rect.left) / rect.width, 0, 1);
  else { state.panX = drag.px + (e.clientX - drag.x) / rect.width; state.panY = drag.py + (e.clientY - drag.y) / rect.height; }
  draw();
});
cv.addEventListener("pointerup", () => { drag = null; });
cv.addEventListener("pointercancel", () => { drag = null; });

// Offline support.
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});

// Exposed for automated tests.
window.__threadmark = { state, loadBlob, files };
void hex;
