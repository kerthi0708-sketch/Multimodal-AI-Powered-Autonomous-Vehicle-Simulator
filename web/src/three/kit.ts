// Shared helpers and materials. Batching, canvas textures and the facade/asphalt/paving
// materials are ported from the PetalBot reference (city.js) and adapted to three r187.
import * as THREE from "three";

let seed = 7;
export function setSeed(s: number) { seed = s; }
export function rnd(): number { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; }
export const col = (h: number) => new THREE.Color(h); // r152+: hex is sRGB and converted automatically

export function canvasTex(w: number, h: number, draw: (x: CanvasRenderingContext2D, w: number, h: number) => void,
  srgb = true, repeat = true): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  draw(c.getContext("2d")!, w, h);
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

function speckle(x: CanvasRenderingContext2D, w: number, h: number, n: number, a: number, dark: string, light: string) {
  for (let i = 0; i < n; i++) {
    x.fillStyle = (rnd() < 0.5 ? `rgba(${dark},` : `rgba(${light},`) + (rnd() * a).toFixed(3) + ")";
    const s = 1 + rnd() * 2.2;
    x.fillRect(rnd() * w, rnd() * h, s, s);
  }
}

// ---------------- batching: many small shapes become one mesh per material ----------------
type Buf = { p: number[]; n: number[]; u: number[]; c: number[]; i: number[] };
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler(), _p = new THREE.Vector3(),
  _s = new THREE.Vector3(), _c = new THREE.Color(), _v = new THREE.Vector3(), _nm = new THREE.Matrix3();

export class Batch {
  b: Record<string, Buf> = {};
  add(key: string, geo: THREE.BufferGeometry, color = 0xffffff, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0,
    sx = 1, sy = 1, sz = 1): this {
    _m.compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rx, ry, rz)), _s.set(sx, sy, sz));
    return this.addMatrix(key, geo, color, _m);
  }
  addMatrix(key: string, geo: THREE.BufferGeometry, color: number, m: THREE.Matrix4): this {
    const b = (this.b[key] = this.b[key] || { p: [], n: [], u: [], c: [], i: [] });
    const off = b.p.length / 3, ps = geo.attributes.position, ns = geo.attributes.normal, us = geo.attributes.uv;
    _nm.getNormalMatrix(m);
    _c.set(color);
    for (let i = 0; i < ps.count; i++) {
      _v.fromBufferAttribute(ps as THREE.BufferAttribute, i).applyMatrix4(m); b.p.push(_v.x, _v.y, _v.z);
      _v.fromBufferAttribute(ns as THREE.BufferAttribute, i).applyMatrix3(_nm).normalize(); b.n.push(_v.x, _v.y, _v.z);
      b.u.push(us ? us.getX(i) : 0, us ? us.getY(i) : 0);
      b.c.push(_c.r, _c.g, _c.b);
    }
    if (geo.index) for (let i = 0; i < geo.index.count; i++) b.i.push(geo.index.getX(i) + off);
    else for (let i = 0; i < ps.count; i++) b.i.push(i + off);
    return this;
  }
  static geo(b: Buf): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(b.p, 3));
    g.setAttribute("normal", new THREE.Float32BufferAttribute(b.n, 3));
    g.setAttribute("uv", new THREE.Float32BufferAttribute(b.u, 2));
    g.setAttribute("color", new THREE.Float32BufferAttribute(b.c, 3));
    g.setIndex(b.i);
    return g;
  }
  build(group: THREE.Object3D, mats: Record<string, THREE.Material>, noShadow: string[] = []) {
    for (const k of Object.keys(this.b)) {
      const me = new THREE.Mesh(Batch.geo(this.b[k]), mats[k]);
      me.castShadow = !noShadow.includes(k);
      me.receiveShadow = true;
      me.matrixAutoUpdate = false;
      group.add(me);
    }
    this.b = {};
  }
}

// ---------------- materials ----------------
export const M: Record<string, THREE.Material> = {};

const cv = (w: number, h: number) => { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; };
function tex(c: HTMLCanvasElement, srgb = true, repeat = true) {
  const t = new THREE.CanvasTexture(c); if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8; if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping; return t;
}
function down(c: HTMLCanvasElement, s: number) { const d = cv(s, s); d.getContext("2d")!.drawImage(c, 0, 0, s, s); return d; }

// Facade styles. One texture tile = 4 bays (3.2 m) x 4 floors (3.4 m) = 12.8 m x 13.6 m; UVs are in metres.
export const FACADE_KINDS = ["office", "brick", "flat", "apartment", "plaster", "ribbon", "arched"] as const;
export type FacadeKind = (typeof FACADE_KINDS)[number];
/** materials whose emissive glow the day/night system turns up at night (lit windows, shop signs) */
export const NIGHT_MATS = { windows: [] as THREE.MeshStandardMaterial[], signs: [] as THREE.MeshStandardMaterial[] };
function facade(kind: FacadeKind): THREE.MeshStandardMaterial {
  const S = 1024, N = 4, u = S / N;
  const cm = cv(S, S), cr = cv(S, S), x = cm.getContext("2d")!, r = cr.getContext("2d")!;
  // night: emissive mask of lit windows (deterministic hash, so the seeded random sequence is unchanged)
  const ce = cv(S / 2, S / 2), e = ce.getContext("2d")!; e.fillStyle = "#000"; e.fillRect(0, 0, S / 2, S / 2);
  const litWin = (gx: number, gy: number, gw: number, gh: number) => {
    let hsh = (Math.round(gx) * 374761393 + Math.round(gy) * 668265263 + kind.length * 2246822519) | 0;   // integer hash (no visible pattern)
    hsh = Math.imul(hsh ^ (hsh >>> 15), 2246822507); hsh = Math.imul(hsh ^ (hsh >>> 13), 3266489909); hsh = (hsh ^ (hsh >>> 16)) >>> 0;
    if (hsh % 100 >= 30) return;                                                  // ~30 % of windows lit
    const warm = ["#ffcf80", "#ffe2a8", "#e8e4d6", "#ffbf66", "#cfe0ff"][hsh % 5];
    const ix = Math.min(gw * 0.12, 6), iy = Math.min(gh * 0.12, 6);              // lit glass inside the frame
    e.fillStyle = warm; e.globalAlpha = 0.3 + ((hsh >>> 8) % 45) / 100;
    e.fillRect((gx + ix) / 2, (gy + iy) / 2, (gw - 2 * ix) / 2, (gh - 2 * iy) / 2); e.globalAlpha = 1;
  };
  r.fillStyle = "rgb(0,232,0)"; r.fillRect(0, 0, S, S);                       // G roughness, B metalness
  const base = { office: "#70767d", brick: "#a9a19a", flat: "#e6e3dc", apartment: "#efede8", plaster: "#ebe6dc", ribbon: "#a9a59d", arched: "#efe7d6" }[kind];
  x.fillStyle = base; x.fillRect(0, 0, S, S);
  if (kind === "brick") for (let row = 0; row < 128; row++) for (let c = -1; c < 44; c++) {
    const v = (140 + rnd() * 70) | 0; x.fillStyle = `rgb(${v},${(v * 0.72) | 0},${(v * 0.6) | 0})`;
    x.fillRect(c * 24 + (row % 2 ? 12 : 0), row * 8, 22.5, 6.6);
  }
  speckle(x, S, S, 26000, 0.08, "0,0,0", "255,255,255");
  // glass pane: reflective gradient + roughness/metal mask
  const glass = (gx: number, gy: number, gw: number, gh: number, top: string, bot: string, shiny = true) => {
    const g = x.createLinearGradient(gx, gy, gx + gw * 0.3, gy + gh); g.addColorStop(0, top); g.addColorStop(1, bot);
    x.fillStyle = g; x.fillRect(gx, gy, gw, gh); litWin(gx, gy, gw, gh);
    if (rnd() < 0.5) { x.fillStyle = `rgba(230,235,240,${(0.05 + rnd() * 0.12).toFixed(2)})`; x.beginPath(); x.moveTo(gx, gy + gh); x.lineTo(gx + gw * 0.5, gy); x.lineTo(gx + gw * 0.8, gy); x.lineTo(gx + gw * 0.3, gy + gh); x.fill(); }
    r.fillStyle = shiny ? "rgb(0,45,150)" : "rgb(0,90,40)"; r.fillRect(gx, gy, gw, gh);
  };
  const curtain = (gx: number, gy: number, gw: number, gh: number) => {
    if (rnd() < 0.45) { x.fillStyle = ["#d8c7a8", "#a8463c", "#e8e0cf", "#5c6e8a", "#c9a24a"][Math.floor(rnd() * 5)]; const w = gw * (0.2 + rnd() * 0.4); x.globalAlpha = 0.85; x.fillRect(rnd() < 0.5 ? gx : gx + gw - w, gy, w, gh); x.globalAlpha = 1; }
  };
  const stain = (sx: number, sy: number, w: number, len: number) => {
    const g = x.createLinearGradient(0, sy, 0, sy + len); g.addColorStop(0, "rgba(60,52,40,.16)"); g.addColorStop(1, "rgba(60,52,40,0)");
    x.fillStyle = g; x.fillRect(sx, sy, w, len);
  };
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const X = i * u, Y = j * u;
    if (kind === "office") {
      x.fillStyle = "#3d4249"; x.fillRect(X, Y + u - 46, u, 46);
      const t = 135 + rnd() * 45; glass(X + 3, Y + 4, u - 6, u - 52, `rgb(${t | 0},${(t * 1.1) | 0},${(t * 1.2) | 0})`, "#5a7184");
      x.fillStyle = "#8a9096"; x.fillRect(X + u / 2 - 2, Y, 4, u - 46); x.fillRect(X, Y, 3, u); r.fillStyle = "rgb(0,120,200)"; r.fillRect(X + u / 2 - 2, Y, 4, u - 46);
    } else if (kind === "brick") {
      x.fillStyle = "#ece8df"; x.fillRect(X + 54, Y + 46, u - 108, u - 86);
      glass(X + 62, Y + 54, u - 124, u - 104, "#7f93a4", "#3f4f5e", false); curtain(X + 62, Y + 54, u - 124, u - 104);
      x.fillStyle = "#ece8df"; x.fillRect(X + u / 2 - 3, Y + 54, 6, u - 104); x.fillRect(X + 46, Y + u - 44, u - 92, 10);
      stain(X + 50, Y + u - 34, u - 100, 40);
    } else if (kind === "flat") {
      for (const ox of [26, 134]) {
        x.fillStyle = "#f6f4ef"; x.fillRect(X + ox - 6, Y + 36, 108, u - 72);
        glass(X + ox, Y + 42, 96, u - 84, "#8aa0b2", "#465a6b", false); curtain(X + ox, Y + 42, 96, u - 84);
        x.fillStyle = "#f6f4ef"; x.fillRect(X + ox + 46, Y + 42, 4, u - 84);
        stain(X + ox, Y + u - 36, 96, 50);
      }
    } else if (kind === "apartment") {
      const door = rnd() < 0.3, wx = X + (door ? 70 : 52), ww = door ? u - 140 : u - 104, wy = door ? Y + 66 : Y + 84, wh = door ? u - 72 : u - 146;
      glass(wx, wy, ww, wh, "#5d6873", "#2f363d", false); curtain(wx, wy, ww, wh);
      x.strokeStyle = "rgba(25,28,32,.85)"; x.lineWidth = 2.2;                                    // window grille
      for (let gx = wx + 12; gx < wx + ww; gx += 13) { x.beginPath(); x.moveTo(gx, wy); x.lineTo(gx, wy + wh); x.stroke(); }
      for (const f of [0.33, 0.66]) { x.beginPath(); x.moveTo(wx, wy + wh * f); x.lineTo(wx + ww, wy + wh * f); x.stroke(); }
      x.fillStyle = "#f7f6f2"; x.fillRect(wx - 18, wy - 22, ww + 36, 12);                         // chajja sunshade
      const sh = x.createLinearGradient(0, wy - 10, 0, wy + 26); sh.addColorStop(0, "rgba(0,0,0,.32)"); sh.addColorStop(1, "rgba(0,0,0,0)");
      x.fillStyle = sh; x.fillRect(wx - 18, wy - 10, ww + 36, 36);
      stain(wx - 18, wy - 10, 10, 60 + rnd() * 90); stain(wx + ww + 8, wy - 10, 10, 60 + rnd() * 90);
      if (!door && rnd() < 0.3) { const ax = rnd() < 0.5 ? X + 8 : X + u - 50; x.fillStyle = "#dedfdc"; x.fillRect(ax, wy + wh - 40, 42, 34); x.fillStyle = "#9a9c99"; for (let k = 0; k < 5; k++) x.fillRect(ax + 4, wy + wh - 36 + k * 6, 34, 2); stain(ax, wy + wh - 6, 42, 70); }
      x.fillStyle = "rgba(0,0,0,.08)"; x.fillRect(X, Y + u - 10, u, 10);
    } else if (kind === "plaster") {
      x.fillStyle = "rgba(90,80,70,.22)"; x.fillRect(X, Y + u - 28, u, 28);
      glass(X + 18, Y + 62, u - 36, u - 124, "#7d9cbc", "#34506d"); x.fillStyle = "#c9ccd0"; x.fillRect(X + 14, Y + 58, u - 28, 5); x.fillRect(X + u / 2 - 2, Y + 62, 4, u - 124);
      stain(X + 14, Y + u - 62, u - 28, 34);
    } else if (kind === "ribbon") {
      glass(X, Y + 58, u, u - 118, "#8295a6", "#4a5a68"); x.fillStyle = "#59606a"; x.fillRect(X, Y + 58, 3, u - 118); x.fillRect(X + u / 2, Y + 58, 3, u - 118);
      x.fillStyle = "rgba(0,0,0,.14)"; x.fillRect(X, Y + u - 60, u, 6);
    } else {
      const wx = X + 78, ww = u - 156, wy = Y + 58, wh = u - 96;
      x.fillStyle = "#f7f1e4"; x.beginPath(); x.moveTo(wx - 10, wy + wh + 4); x.lineTo(wx - 10, wy + ww / 2); x.arc(wx + ww / 2, wy + ww / 2, ww / 2 + 10, Math.PI, 0); x.lineTo(wx + ww + 10, wy + wh + 4); x.fill();
      x.save(); x.beginPath(); x.moveTo(wx, wy + wh); x.lineTo(wx, wy + ww / 2); x.arc(wx + ww / 2, wy + ww / 2, ww / 2, Math.PI, 0); x.lineTo(wx + ww, wy + wh); x.clip();
      glass(wx, wy, ww, wh, "#6f8295", "#33414e", false); x.restore();
      x.fillStyle = ["#3f5a3a", "#5b3a26", "#2f4b5c"][j % 3]; x.fillRect(wx - 34, wy + 20, 22, wh - 20); x.fillRect(wx + ww + 12, wy + 20, 22, wh - 20);
      x.fillStyle = "#ddd2ba"; x.fillRect(X, Y + u - 18, u, 18); x.fillStyle = "rgba(0,0,0,.18)"; x.fillRect(X, Y + u, u, 6);
      stain(wx, wy + wh, ww, 40);
    }
  }
  // weathering: large soft blotches + soot at the floor slabs
  for (let k = 0; k < 14; k++) {
    const g = x.createRadialGradient(0, 0, 4, 0, 0, 120 + rnd() * 120); g.addColorStop(0, `rgba(70,62,50,${(0.04 + rnd() * 0.06).toFixed(3)})`); g.addColorStop(1, "rgba(70,62,50,0)");
    x.save(); x.translate(rnd() * S, rnd() * S); x.fillStyle = g; x.fillRect(-240, -240, 480, 480); x.restore();
  }
  const m = new THREE.MeshStandardMaterial({ map: tex(cm), roughnessMap: tex(down(cr, 512), false), metalnessMap: tex(down(cr, 512), false),
    metalness: 1, roughness: 1, vertexColors: true, emissiveMap: tex(ce), emissive: 0xffffff, emissiveIntensity: 0 });
  NIGHT_MATS.windows.push(m);
  return m;
}

// Ground-floor shopfront atlas: 4 x 5 cells, one cell = one ~5 m shop unit, 4.2 m high. Generic names only.
export const SHOP_COLS = 4, SHOP_ROWS = 5;
const SHOPS = ["SRI LAKSHMI STORES", "NEW CITY MEDICALS", "ANNAI BAKERY", "MOBILE ZONE", "KUMAR HARDWARES", "SELVAM TEXTILES",
  "GANESH SWEETS", "VISION OPTICALS", "FRESH VEG MART", "RAJ ELECTRICALS", "ROYAL TAILORS", "TEA STALL", "STAR XEROX & PRINTS",
  "BALAJI FANCY STORE", "CITY DENTAL CLINIC", "SAKTHI AUTO SPARES", "HOTEL ANNAPOORNA", "SRI DEVI JEWELLERY", "BOOK CENTRE", "PHARMACY 24x7"];
const SIGN_BG = ["#b3261e", "#1f4f8b", "#f2c230", "#1d6b3a", "#ffffff", "#6b2f6b", "#e46b1c", "#101418", "#0f7f8a", "#c41e5a"];
function shopAtlas(): THREE.MeshStandardMaterial {
  const W = 2048, H = 2048, cw = W / SHOP_COLS, ch = H / SHOP_ROWS;
  const c = cv(W, H), x = c.getContext("2d")!, cr = cv(W, H), r = cr.getContext("2d")!;
  r.fillStyle = "rgb(0,220,0)"; r.fillRect(0, 0, W, H);
  SHOPS.forEach((name, k) => {
    const X = (k % SHOP_COLS) * cw, Y = Math.floor(k / SHOP_COLS) * ch;
    x.fillStyle = ["#d9d3c7", "#cfc8bb", "#e3ddd0", "#bfb9ae"][k % 4]; x.fillRect(X, Y, cw, ch);
    const sb = ch * 0.23, bg = SIGN_BG[k % SIGN_BG.length];
    x.fillStyle = bg; x.fillRect(X + 6, Y + 8, cw - 12, sb);
    x.fillStyle = "rgba(0,0,0,.25)"; x.fillRect(X + 6, Y + 8 + sb - 6, cw - 12, 6);
    x.fillStyle = ["#ffffff", "#f2c230", "#101418"][bg === "#ffffff" || bg === "#f2c230" ? 2 : k % 2]; x.textAlign = "center"; x.textBaseline = "middle";
    let fs = 54; x.font = `bold ${fs}px Arial`; while (x.measureText(name).width > cw - 40 && fs > 20) { fs -= 2; x.font = `bold ${fs}px Arial`; }
    x.fillText(name, X + cw / 2, Y + 8 + sb * 0.46);
    const oy = Y + sb + 22, oh = ch - sb - 34, ox = X + 26, ow = cw - 52;
    x.fillStyle = "rgba(0,0,0,.35)"; x.fillRect(ox - 4, oy - 4, ow + 8, oh + 8);
    const kind = k % 3;
    if (kind === 0) {                                               // rolling shutter, part-open
      const open = 0.2 + rnd() * 0.7, sh = oh * (1 - open);
      const g = x.createLinearGradient(0, oy, 0, oy + oh); g.addColorStop(0, "#2a2622"); g.addColorStop(1, "#4a4038"); x.fillStyle = g; x.fillRect(ox, oy, ow, oh);
      for (let s = 0; s < 6; s++) { x.fillStyle = `hsl(${(rnd() * 360) | 0},45%,${(35 + rnd() * 25) | 0}%)`; x.fillRect(ox + 10 + rnd() * (ow - 90), oy + sh + 20 + rnd() * (oh - sh - 60), 30 + rnd() * 60, 20 + rnd() * 40); }
      for (let yy = 0; yy < sh; yy += 7) { x.fillStyle = yy % 14 ? "#9aa0a6" : "#7c8288"; x.fillRect(ox, oy + yy, ow, 7); }
    } else if (kind === 1) {                                        // open shop with shelves
      const g = x.createLinearGradient(0, oy, 0, oy + oh); g.addColorStop(0, "#3a3029"); g.addColorStop(1, "#211b17"); x.fillStyle = g; x.fillRect(ox, oy, ow, oh);
      for (let s = 1; s < 5; s++) { const yy = oy + (oh * s) / 5; x.fillStyle = "#7a5a3c"; x.fillRect(ox + 6, yy, ow - 12, 5);
        for (let q = ox + 10; q < ox + ow - 20; q += 14 + rnd() * 20) { x.fillStyle = `hsl(${(rnd() * 360) | 0},${(40 + rnd() * 40) | 0}%,${(40 + rnd() * 30) | 0}%)`; const hh = 14 + rnd() * 30; x.fillRect(q, yy - hh, 10 + rnd() * 10, hh); } }
      x.fillStyle = "#cfd3d6"; x.fillRect(ox, oy + oh - 46, ow, 46);
    } else {                                                        // glass storefront
      glassShop(x, r, ox, oy, ow, oh);
    }
    x.fillStyle = "#8d877c"; x.fillRect(X, Y + ch - 12, cw, 12);
  });
  const map = tex(c, true, false);
  const m = new THREE.MeshStandardMaterial({ map, roughnessMap: tex(down(cr, 1024), false, false),
    metalnessMap: tex(down(cr, 1024), false, false), roughness: 1, metalness: 1, emissiveMap: map, emissive: 0xffffff, emissiveIntensity: 0 });
  NIGHT_MATS.signs.push(m);
  return m;
}
function glassShop(x: CanvasRenderingContext2D, r: CanvasRenderingContext2D, ox: number, oy: number, ow: number, oh: number) {
  const g = x.createLinearGradient(0, oy, 0, oy + oh); g.addColorStop(0, "#d9d4c8"); g.addColorStop(0.15, "#a59c8c"); g.addColorStop(1, "#5d564c");
  x.fillStyle = g; x.fillRect(ox, oy, ow, oh); r.fillStyle = "rgb(0,40,110)"; r.fillRect(ox, oy, ow, oh);
  for (let k = 0; k < 4; k++) { x.fillStyle = "#fff6e0"; x.fillRect(ox + 20 + k * (ow / 4), oy + 10, ow / 6, 6); }               // ceiling lights
  x.fillStyle = "#8a6a4a"; x.fillRect(ox + 10, oy + oh * 0.62, ow * 0.55, oh * 0.38);                                              // counter
  for (let s = 0; s < 9; s++) { x.fillStyle = `hsl(${(rnd() * 360) | 0},45%,${(45 + rnd() * 25) | 0}%)`; x.fillRect(ox + 14 + rnd() * (ow - 60), oy + oh * 0.25 + rnd() * oh * 0.3, 16 + rnd() * 26, 30 + rnd() * 40); }
  const rf = x.createLinearGradient(ox, oy, ox + ow, oy + oh); rf.addColorStop(0, "rgba(200,220,235,.35)"); rf.addColorStop(0.5, "rgba(200,220,235,.05)"); rf.addColorStop(1, "rgba(200,220,235,.25)");
  x.fillStyle = rf; x.fillRect(ox, oy, ow, oh);
  x.fillStyle = "#2d3136"; x.fillRect(ox, oy, ow, 6); x.fillRect(ox + ow * 0.62, oy, 6, oh); x.fillRect(ox, oy + oh - 6, ow, 6);
  x.fillStyle = "rgba(20,24,28,.75)"; x.fillRect(ox + ow * 0.64, oy + 8, ow * 0.33, oh - 14);
}

/** Convert a greyscale canvas height field into a linear tangent-space normal map. */
function heightToNormal(src: HTMLCanvasElement, strength = 1.6): THREE.CanvasTexture {
  const w = src.width, h = src.height;
  const sd = src.getContext("2d")!.getImageData(0, 0, w, h).data;
  const out = cv(w, h), ox = out.getContext("2d")!, img = ox.createImageData(w, h);
  const lum = (x: number, y: number) => sd[(((y + h) % h) * w + ((x + w) % w)) * 4] / 255;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dx = (lum(x + 1, y) - lum(x - 1, y)) * strength;
    const dy = (lum(x, y + 1) - lum(x, y - 1)) * strength;
    const nx = -dx, ny = -dy, nz = 1.0;
    const il = 1 / Math.hypot(nx, ny, nz);
    const o = (y * w + x) * 4;
    img.data[o] = ((nx * il * 0.5 + 0.5) * 255) | 0;
    img.data[o + 1] = ((ny * il * 0.5 + 0.5) * 255) | 0;
    img.data[o + 2] = ((nz * il * 0.5 + 0.5) * 255) | 0;
    img.data[o + 3] = 255;
  }
  ox.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(out);
  t.colorSpace = THREE.NoColorSpace;
  t.anisotropy = 4;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

/** Shared uniform updated each frame so tree foliage sways organically in the breeze (zero CPU per tree). */
export const WIND = { uTime: { value: 0 }, uStrength: { value: 0.08 } };

/** Anti-tiling: modulate the base colour by the same texture sampled at a much lower frequency. */
function antiTile(m: THREE.MeshStandardMaterial, scale: number, amount: number) {
  m.onBeforeCompile = (s) => {
    s.fragmentShader = s.fragmentShader.replace("#include <map_fragment>", `#include <map_fragment>
      { float m1 = texture2D(map, vMapUv * ${scale.toFixed(4)}).r; float m2 = texture2D(map, vMapUv * ${(scale * 0.37).toFixed(4)} + 0.31).g;
        diffuseColor.rgb *= 1.0 + ${amount.toFixed(3)} * ((m1 + m2) * 3.2 - 1.6); }`);
  };
  m.customProgramCacheKey = () => `antitile${scale}${amount}`;
}

export function makeMaterials() {
  M.paint = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0 });
  M.metal = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.34, metalness: 0.85 });
  M.glow = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
  M.glass = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.06, metalness: 0.7 });
  for (const k of FACADE_KINDS) M["f_" + k] = facade(k);
  M.shopfront = shopAtlas();
  // plaster for plain walls, parapets, sunshades: fine grain so large flat faces are not flat-shaded colour
  const plaster = canvasTex(256, 256, (x, w, h) => { x.fillStyle = "#e6e6e6"; x.fillRect(0, 0, w, h); speckle(x, w, h, 9000, 0.1, "0,0,0", "255,255,255"); });
  M.plaster = new THREE.MeshStandardMaterial({ map: plaster, vertexColors: true, roughness: 0.9 });
  // interlocking paver blocks (Indian footpaths), 4 m tile
  const pavCanvas = cv(512, 512);
  {
    const x = pavCanvas.getContext("2d")!, w = 512, h = 512;
    x.fillStyle = "#77736c"; x.fillRect(0, 0, w, h);
    const bw = 25.6, bh = 12.8;
    for (let j = 0; j < h / bh; j++) for (let i = -1; i < w / bw + 1; i++) {
      const v = (150 + rnd() * 30) | 0, red = j % 16 === 0 || j % 16 === 1;
      x.fillStyle = red ? `rgb(${v - 10},${(v * 0.62) | 0},${(v * 0.55) | 0})` : `rgb(${v},${v - 3},${v - 9})`;
      x.fillRect(i * bw + (j % 2 ? bw / 2 : 0) + 1, j * bh + 1, bw - 2, bh - 2);
    }
    speckle(x, w, h, 14000, 0.14, "40,35,30", "255,255,255");
    for (let k = 0; k < 8; k++) { const g = x.createRadialGradient(0, 0, 2, 0, 0, 60); g.addColorStop(0, "rgba(40,34,26,.18)"); g.addColorStop(1, "rgba(40,34,26,0)"); x.save(); x.translate(rnd() * w, rnd() * h); x.fillStyle = g; x.fillRect(-60, -60, 120, 120); x.restore(); }
  }
  const pav = tex(pavCanvas, true, true);
  const pavN = heightToNormal(down(pavCanvas, 256), 1.4);
  M.paving = new THREE.MeshStandardMaterial({ map: pav, normalMap: pavN, normalScale: new THREE.Vector2(0.45, 0.45), vertexColors: true, roughness: 0.9, metalness: 0.0 });
  antiTile(M.paving as THREE.MeshStandardMaterial, 0.09, 0.08);
  const aspCanvas = cv(1024, 1024);
  {
    const x = aspCanvas.getContext("2d")!, w = 1024, h = 1024;
    x.fillStyle = "#47484b"; x.fillRect(0, 0, w, h);
    speckle(x, w, h, 160000, 0.32, "12,12,14", "200,200,204");
    for (let i = 0; i < 14; i++) {
      const g = x.createRadialGradient(0, 0, 10, 0, 0, 90 + rnd() * 160);
      const d = rnd() < 0.5; g.addColorStop(0, d ? "rgba(22,22,26,.20)" : "rgba(120,120,124,.10)"); g.addColorStop(1, "rgba(20,20,24,0)");
      x.save(); x.translate(rnd() * w, rnd() * h); x.fillStyle = g; x.fillRect(-260, -260, 520, 520); x.restore();
    }
    x.strokeStyle = "rgba(18,18,20,.55)"; x.lineWidth = 1.4;
    for (let i = 0; i < 10; i++) {
      let a = rnd() * w, b = rnd() * h; x.beginPath(); x.moveTo(a, b);
      for (let k = 0; k < 12; k++) { a += rnd() * 36 - 15; b += rnd() * 36 - 15; x.lineTo(a, b); } x.stroke();
    }
    for (let i = 0; i < 3; i++) { x.fillStyle = "rgba(30,30,33,.35)"; x.fillRect(rnd() * w, rnd() * h, 60 + rnd() * 120, 40 + rnd() * 80); }
  }
  const asp = tex(aspCanvas, true, true);
  const aspN = heightToNormal(down(aspCanvas, 256), 1.9);
  M.asphalt = new THREE.MeshStandardMaterial({ map: asp, normalMap: aspN, normalScale: new THREE.Vector2(0.55, 0.55), vertexColors: true, roughness: 0.88, metalness: 0.0 });
  antiTile(M.asphalt as THREE.MeshStandardMaterial, 0.071, 0.07);
  const gr = canvasTex(512, 512, (x, w, h) => {
    x.fillStyle = "#5a6b3a"; x.fillRect(0, 0, w, h);
    for (let i = 0; i < 20000; i++) { const g = (70 + rnd() * 75) | 0; x.strokeStyle = `rgba(${(g * 0.72) | 0},${g},${(g * 0.4) | 0},.55)`; const a = rnd() * w, b = rnd() * h; x.beginPath(); x.moveTo(a, b); x.lineTo(a + rnd() * 4 - 2, b - 3 - rnd() * 6); x.stroke(); }
    for (let i = 0; i < 30; i++) { x.fillStyle = "rgba(120,100,70,.25)"; x.beginPath(); x.ellipse(rnd() * w, rnd() * h, 6 + rnd() * 20, 4 + rnd() * 12, rnd() * 3, 0, 7); x.fill(); }
  });
  M.grass = new THREE.MeshStandardMaterial({ map: gr, vertexColors: true, roughness: 1 });
  // worn road paint (UVs in metres)
  const mk = canvasTex(256, 256, (x, w, h) => {
    x.fillStyle = "#f2f2f2"; x.fillRect(0, 0, w, h);
    for (let i = 0; i < 2600; i++) { x.fillStyle = `rgba(70,70,74,${(rnd() * 0.55).toFixed(2)})`; const s = 1 + rnd() * 3; x.fillRect(rnd() * w, rnd() * h, s, s); }
    for (let i = 0; i < 6; i++) { const g = x.createRadialGradient(0, 0, 2, 0, 0, 40); g.addColorStop(0, "rgba(80,80,84,.35)"); g.addColorStop(1, "rgba(80,80,84,0)"); x.save(); x.translate(rnd() * w, rnd() * h); x.fillStyle = g; x.fillRect(-40, -40, 80, 80); x.restore(); }
  });
  M.mark = new THREE.MeshStandardMaterial({ map: mk, vertexColors: true, roughness: 0.6, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  // tyre wear / oil darkening (transparent overlays)
  const wear = canvasTex(64, 64, (x, w, h) => {
    const d = x.createImageData(w, h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const f = (t: number) => Math.min(1, t / 0.25, (1 - t) / 0.25);
      const a = Math.max(0, f(i / (w - 1))) * Math.max(0, f(j / (h - 1))); const o = (j * w + i) * 4;
      d.data[o] = d.data[o + 1] = d.data[o + 2] = 255; d.data[o + 3] = (a * 255) | 0;
    }
    x.putImageData(d, 0, 0);
  }, false, false);
  M.wear = new THREE.MeshBasicMaterial({ color: 0x0c0c0e, alphaMap: wear, transparent: true, opacity: 0.22, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  const stain = canvasTex(128, 128, (x, w, h) => {
    x.fillStyle = "#000"; x.fillRect(0, 0, w, h);
    for (let i = 0; i < 9; i++) { const g = x.createRadialGradient(0, 0, 1, 0, 0, 12 + rnd() * 26); g.addColorStop(0, "rgba(255,255,255,.55)"); g.addColorStop(1, "rgba(255,255,255,0)"); x.save(); x.translate(34 + rnd() * 60, 34 + rnd() * 60); x.fillStyle = g; x.fillRect(-40, -40, 80, 80); x.restore(); }
  }, false, false);
  M.stain = new THREE.MeshBasicMaterial({ color: 0x08080a, alphaMap: stain, transparent: true, opacity: 0.5, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  // foliage: dense small leaves with self-shadowing, irregular silhouette
  const leaf = canvasTex(512, 512, (x) => {
    x.clearRect(0, 0, 512, 512);
    for (let i = 0; i < 2600; i++) {
      const a = rnd() * 6.28, rr = Math.pow(rnd(), 0.6) * 230, px = 256 + Math.cos(a) * rr, py = 256 + Math.sin(a) * rr * 0.85;
      if (Math.hypot(px - 256, (py - 256) / 0.85) > 200 + 40 * Math.sin(a * 5 + 1.3)) continue;
      const shade = 0.55 + 0.45 * (1 - (py - 30) / 480) * (0.7 + rnd() * 0.3), g = (90 + rnd() * 80) * shade;
      x.save(); x.translate(px, py); x.rotate(rnd() * 6.28);
      x.fillStyle = `rgb(${(g * 0.55) | 0},${g | 0},${(g * 0.3) | 0})`;
      x.beginPath(); x.ellipse(0, 0, 7 + rnd() * 4, 3 + rnd() * 2, 0, 0, 7); x.fill(); x.restore();
    }
  }, true, false);
  const leafMat = new THREE.MeshStandardMaterial({ map: leaf, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.82, metalness: 0.0, vertexColors: true });
  leafMat.onBeforeCompile = (sh) => {
    sh.uniforms.uWindTime = WIND.uTime;
    sh.uniforms.uWindStrength = WIND.uStrength;
    sh.vertexShader = `uniform float uWindTime; uniform float uWindStrength;\n` + sh.vertexShader;
    sh.vertexShader = sh.vertexShader.replace(
      "#include <begin_vertex>",
      `#include <begin_vertex>
       float wf = sin(uWindTime * 1.4 + position.x * 0.35 + position.z * 0.28) * uWindStrength;
       float wf2 = cos(uWindTime * 2.1 + position.z * 0.45) * uWindStrength * 0.45;
       transformed.x += wf * clamp((position.y - 1.5) * 0.25, 0.0, 1.5);
       transformed.z += wf2 * clamp((position.y - 1.5) * 0.25, 0.0, 1.5);`,
    );
  };
  leafMat.customProgramCacheKey = () => "leafwind";
  M.leaf = leafMat;
  const bark = canvasTex(128, 256, (x, w, h) => { x.fillStyle = "#5a4836"; x.fillRect(0, 0, w, h); for (let i = 0; i < 400; i++) { x.fillStyle = `rgba(${rnd() < 0.5 ? "30,24,18" : "140,124,104"},.35)`; x.fillRect(rnd() * w, rnd() * h, 1 + rnd() * 2, 6 + rnd() * 20); } });
  M.bark = new THREE.MeshStandardMaterial({ map: bark, vertexColors: true, roughness: 0.95 });
}

/** Fine grain map for interior plastics/fabric (neutral grey, multiplies vertex colour). */
export function grainTexture(fabric = false) {
  return canvasTex(256, 256, (x, w, h) => {
    x.fillStyle = "#e0e0e0"; x.fillRect(0, 0, w, h);
    if (fabric) { for (let j = 0; j < h; j += 2) { x.fillStyle = `rgba(0,0,0,${j % 4 ? 0.05 : 0.12})`; x.fillRect(0, j, w, 1); } for (let i = 0; i < w; i += 2) { x.fillStyle = "rgba(255,255,255,.05)"; x.fillRect(i, 0, 1, h); } }
    speckle(x, w, h, 12000, 0.12, "0,0,0", "255,255,255");
  });
}

// Tight world-space oriented helpers
export const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
