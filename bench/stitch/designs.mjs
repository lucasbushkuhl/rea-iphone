// Benchmark artwork for Threadmark's sewing order and pathing (original art).
// Each entry: id, what it exercises, digitize options (realistic sizes), SVG.
import { SAMPLES } from "../../stitch/samples.js";

const sample = (id) => SAMPLES.find((s) => s.id === id).svg;

// Seeded scatter for the confetti design.
function scatter(n, seed, w, h, pad) {
  let s = seed >>> 0;
  const r = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const pts = [];
  while (pts.length < n) {
    const p = [pad + r() * (w - 2 * pad), pad + r() * (h - 2 * pad)];
    if (pts.every((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) > 34)) pts.push(p);
  }
  return pts.map((p) => [...p, r()]);
}

const star = (cx, cy, R, r, rot = 0) => {
  const pts = [];
  for (let i = 0; i < 10; i++) { const a = rot + (i * Math.PI) / 5 - Math.PI / 2, d = i % 2 ? r : R; pts.push(`${(cx + d * Math.cos(a)).toFixed(1)},${(cy + d * Math.sin(a)).toFixed(1)}`); }
  return `<polygon points="${pts.join(" ")}"/>`;
};

const confetti = (() => {
  const cols = ["#e63946", "#2a9d8f", "#f4a261", "#264653"];
  const body = scatter(44, 7, 600, 400, 20).map(([x, y, t], i) => {
    const c = cols[i % 4], k = Math.floor(t * 3);
    if (k === 0) return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="11" fill="${c}"/>`;
    if (k === 1) return `<g fill="${c}">${star(x, y, 16, 7, t)}</g>`;
    return `<rect x="${(x - 10).toFixed(1)}" y="${(y - 6).toFixed(1)}" width="20" height="12" fill="${c}" transform="rotate(${Math.round(t * 180)} ${x.toFixed(1)} ${y.toFixed(1)})"/>`;
  }).join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400"><rect width="600" height="400" fill="#ffffff"/>${body}</svg>`;
})();

const rainbow = (() => {
  const cols = ["#e53935", "#fb8c00", "#fdd835", "#43a047", "#1e88e5", "#5e35b1"];
  const bands = cols.map((c, i) => {
    const R = 280 - i * 36, r = R - 36;
    return `<path d="M${300 - R} 300 A${R} ${R} 0 0 1 ${300 + R} 300 L${300 + r} 300 A${r} ${r} 0 0 0 ${300 - r} 300 Z" fill="${c}"/>`;
  }).join("\n");
  const cloud = (x) => `<g fill="#eceff1"><circle cx="${x}" cy="300" r="40"/><circle cx="${x - 40}" cy="315" r="30"/><circle cx="${x + 42}" cy="314" r="31"/><rect x="${x - 70}" y="310" width="142" height="36" rx="18"/></g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 360"><rect width="600" height="360" fill="#ffffff"/>${bands}${cloud(56)}${cloud(544)}</svg>`;
})();

const target = (() => {
  const rings = [];
  for (let i = 0; i < 7; i++) rings.push(`<circle cx="200" cy="200" r="${190 - i * 27}" fill="${["#c62828", "#fafafa"][i % 2]}"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><rect width="400" height="400" fill="#7d8ea0"/>${rings.join("")}</svg>`;
})();

const polka = (() => {
  const dots = [];
  for (let y = 0; y < 5; y++) for (let x = 0; x < 7; x++) dots.push(`<circle cx="${50 + x * 75 + (y % 2) * 37}" cy="${50 + y * 70}" r="16"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 380"><rect width="600" height="380" fill="#ffffff"/><rect x="10" y="10" width="580" height="360" rx="30" fill="#1d3557"/><g fill="#ffd60a">${dots.join("")}</g></svg>`;
})();

const lineArt = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 500">
<rect width="500" height="500" fill="#ffffff"/>
<g fill="none" stroke="#222222" stroke-linecap="round" stroke-linejoin="round">
<path d="M120 200 L140 420 Q145 450 175 450 L305 450 Q335 450 340 420 L360 200 Z" stroke-width="5"/>
<path d="M360 240 Q430 240 425 300 Q420 360 345 365" stroke-width="5"/>
<path d="M180 170 Q160 130 190 100 Q215 75 195 40" stroke-width="2.5"/>
<path d="M240 170 Q220 130 250 100 Q275 75 255 40" stroke-width="2.5"/>
<path d="M300 170 Q280 130 310 100 Q335 75 315 40" stroke-width="2.5"/>
<path d="M90 470 L410 470" stroke-width="2.5"/>
</g>
<path d="M150 260 L330 260 L322 340 L158 340 Z" fill="#8d5524"/>
<text x="240" y="318" font-family="Arial Black, Arial, sans-serif" font-weight="900" font-size="40" fill="#ffffff" text-anchor="middle">JOE</text>
</svg>`;

const sunset = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f9d423"/><stop offset="1" stop-color="#e65c00"/></linearGradient></defs>
<rect width="400" height="400" fill="#ffffff"/>
<circle cx="200" cy="200" r="180" fill="url(#g)"/>
<path d="M20 260 L120 170 L170 215 L250 130 L380 260 L380 300 Q200 420 20 300 Z" fill="#3b1f4a"/>
</svg>`;

const smallText = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 700 260">
<rect width="700" height="260" fill="#ffffff"/>
<text x="350" y="95" font-family="Arial Black, Arial, sans-serif" font-weight="900" font-size="74" fill="#14213d" text-anchor="middle">BREWING CO.</text>
<rect x="60" y="125" width="580" height="8" fill="#fca311"/>
<text x="350" y="205" font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="50" fill="#14213d" text-anchor="middle" letter-spacing="6">EST. 1998</text>
</svg>`;

const capLogo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300">
<rect width="400" height="300" fill="#ffffff"/>
<ellipse cx="200" cy="150" rx="190" ry="140" fill="#0b3d91"/>
<ellipse cx="200" cy="150" rx="160" ry="112" fill="#ffffff"/>
<text x="200" y="196" font-family="Georgia, 'Times New Roman', serif" font-weight="700" font-size="140" fill="#c1121f" text-anchor="middle">RX</text>
</svg>`;

const shield = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 460">
<rect width="400" height="460" fill="#ffffff"/>
<path d="M200 20 L370 70 L360 250 Q340 380 200 440 Q60 380 40 250 L30 70 Z" fill="#d4af37"/>
<path d="M200 46 L346 89 L337 248 Q318 362 200 414 Q82 362 63 248 L54 89 Z" fill="#7b1e1e"/>
<path d="M200 46 L346 89 L342 160 L58 160 L54 89 Z" fill="#1c2541"/>
<g fill="#f5f5f5">${star(200, 104, 38, 15)}</g>
<path d="M120 200 L280 200 L280 220 L210 220 L210 360 L190 360 L190 220 L120 220 Z" fill="#d4af37"/>
</svg>`;

const mosaic = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
<rect width="400" height="400" fill="#ffffff"/>
<polygon points="20,20 200,20 20,200" fill="#ef476f"/>
<polygon points="200,20 380,20 380,200" fill="#ffd166"/>
<polygon points="200,20 380,200 200,200 20,200" fill="#06d6a0"/>
<polygon points="20,200 200,200 20,380" fill="#118ab2"/>
<polygon points="200,200 380,200 380,380 200,380" fill="#ef476f"/>
<polygon points="200,200 200,380 20,380" fill="#ffd166"/>
<rect x="250" y="250" width="80" height="80" fill="#073b4c"/>
<circle cx="110" cy="290" r="30" fill="#073b4c"/>
<circle cx="290" cy="110" r="30" fill="#073b4c"/>
</svg>`;

const patchArt = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
<rect width="400" height="400" fill="#ffffff"/>
<circle cx="200" cy="200" r="180" fill="#2b4162"/>
<path d="M50 260 L140 140 L190 200 L240 120 L350 260 Z" fill="#fa9f42"/>
<path d="M240 120 L222 150 L240 145 L256 155 Z" fill="#ffffff"/>
<text x="200" y="320" font-family="Arial Black, Arial, sans-serif" font-weight="900" font-size="42" fill="#ffffff" text-anchor="middle">ALPINE</text>
</svg>`;

export const DESIGNS = [
  { id: "badge", what: "layered badge: fills, satin text, enclosed details", opts: { widthMM: 90 }, svg: sample("badge") },
  { id: "script", what: "script lettering + numerals", opts: { widthMM: 100 }, svg: sample("script") },
  { id: "flower", what: "petals, stem satin, centre circles", opts: { widthMM: 70 }, svg: sample("flower") },
  { id: "rainbow", what: "6 adjacent arc bands + clouds (outside-in)", opts: { widthMM: 120 }, svg: rainbow },
  { id: "confetti", what: "44 scattered small shapes, 4 colors", opts: { widthMM: 100 }, svg: confetti },
  { id: "lineart", what: "line art runs + satin outline + fill + text", opts: { widthMM: 80 }, svg: lineArt },
  { id: "patch", what: "twill patch with border and lettering", opts: { widthMM: 80, patch: true }, svg: patchArt },
  { id: "sunset", what: "gradient blend + silhouette", opts: { widthMM: 80 }, svg: sunset },
  { id: "smalltext", what: "small lettering (5-9 mm caps)", opts: { widthMM: 70 }, svg: smallText },
  { id: "cap", what: "cap front logo, centre-out", opts: { widthMM: 60, fabric: "cap" }, svg: capLogo },
  { id: "shield", what: "crest: border band, panels, star, cross", opts: { widthMM: 70 }, svg: shield },
  { id: "target", what: "concentric rings, 2 colors alternating", opts: { widthMM: 60 }, svg: target },
  { id: "polka", what: "35 dots on a background panel", opts: { widthMM: 90 }, svg: polka },
  { id: "mosaic", what: "adjacent tiles, colors repeating", opts: { widthMM: 80 }, svg: mosaic },
  { id: "jacket", what: "badge at jacket-back size", opts: { widthMM: 250 }, svg: sample("badge") },
];
