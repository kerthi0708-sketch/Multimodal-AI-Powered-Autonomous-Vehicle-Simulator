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

function facade(kind: "office" | "brick" | "flat" | "shop"): THREE.MeshStandardMaterial {
  const S = 512, N = 4, u = S / N, wins: number[][] = [];
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = i * u, y = j * u;
    if (kind === "office") wins.push([x + 5, y + 10, u - 10, u - 34]);
    else if (kind === "brick") wins.push([x + 38, y + 28, u - 76, u - 56]);
    else { wins.push([x + 20, y + 22, 40, u - 48]); wins.push([x + 68, y + 22, 40, u - 48]); }
  }
  const lit = wins.map(() => rnd() < 0.2);
  const base = kind === "brick" ? "#a9a19a" : kind === "shop" ? "#d8cfc2" : "#dcdad5";
  const map = canvasTex(S, S, (x) => {
    x.fillStyle = base; x.fillRect(0, 0, S, S);
    if (kind === "brick") for (let r = 0; r < 64; r++) for (let c = -1; c < 22; c++) {
      const v = (150 + rnd() * 70) | 0;
      x.fillStyle = `rgb(${v},${(v * 0.93) | 0},${(v * 0.88) | 0})`;
      x.fillRect(c * 24 + (r % 2 ? 12 : 0), r * 8, 22.5, 6.6);
    }
    speckle(x, S, S, 5000, 0.1, "0,0,0", "255,255,255");
    wins.forEach((w) => {
      x.fillStyle = kind === "office" ? "#5a626b" : "#f4f2ee"; x.fillRect(w[0] - 3, w[1] - 3, w[2] + 6, w[3] + 6);
      const g = x.createLinearGradient(0, w[1], 0, w[1] + w[3]); g.addColorStop(0, "#8ea4b8"); g.addColorStop(1, "#5d7286");
      x.fillStyle = g; x.fillRect(w[0], w[1], w[2], w[3]);
      if (rnd() < 0.4) { x.fillStyle = "rgba(225,220,205,.5)"; x.fillRect(w[0], w[1], w[2], w[3] * (0.2 + rnd() * 0.5)); }
      x.fillStyle = kind === "office" ? "#5a626b" : "#f4f2ee"; x.fillRect(w[0] + w[2] / 2 - 1.5, w[1], 3, w[3]);
      x.fillStyle = "rgba(0,0,0,.3)"; x.fillRect(w[0], w[1], w[2], 5);
    });
  });
  const mr = canvasTex(S, S, (x) => {
    x.fillStyle = "rgb(0,215,0)"; x.fillRect(0, 0, S, S);
    wins.forEach((w) => { x.fillStyle = "rgb(0,26,225)"; x.fillRect(w[0], w[1], w[2], w[3]); });
  }, false);
  const em = canvasTex(S, S, (x) => {
    x.fillStyle = "#000"; x.fillRect(0, 0, S, S);
    wins.forEach((w, k) => { if (lit[k]) { x.fillStyle = "#c09060"; x.fillRect(w[0], w[1], w[2], w[3]); } });
  });
  return new THREE.MeshStandardMaterial({ map, roughnessMap: mr, metalnessMap: mr, metalness: 1, roughness: 1,
    emissiveMap: em, emissive: 0xffffff, emissiveIntensity: 0.25, vertexColors: true });
}

export function makeMaterials() {
  M.paint = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0 });
  M.metal = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.34, metalness: 0.85 });
  M.glow = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
  M.glass = new THREE.MeshStandardMaterial({ color: 0x9fb7c6, roughness: 0.05, metalness: 0.6, vertexColors: false });
  M.office = facade("office"); M.brick = facade("brick"); M.flat = facade("flat"); M.shop = facade("shop");
  const pav = canvasTex(512, 512, (x, w, h) => {
    x.fillStyle = "#b3aea6"; x.fillRect(0, 0, w, h);
    for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) {
      const v = (165 + rnd() * 26) | 0; x.fillStyle = `rgb(${v},${v - 4},${v - 11})`; x.fillRect(i * 64 + 1.5, j * 64 + 1.5, 61, 61);
    }
    speckle(x, w, h, 9000, 0.13, "40,35,30", "255,255,255");
  });
  pav.repeat.set(1, 1);
  M.paving = new THREE.MeshStandardMaterial({ map: pav, vertexColors: true, roughness: 0.88 });
  const asp = canvasTex(1024, 1024, (x, w, h) => {
    x.fillStyle = "#3f4044"; x.fillRect(0, 0, w, h);
    speckle(x, w, h, 90000, 0.3, "15,15,18", "190,190,195");
    for (let i = 0; i < 9; i++) {
      const g = x.createRadialGradient(0, 0, 10, 0, 0, 150);
      g.addColorStop(0, "rgba(20,20,24,.22)"); g.addColorStop(1, "rgba(20,20,24,0)");
      x.save(); x.translate(160 + rnd() * 700, 160 + rnd() * 700); x.fillStyle = g; x.fillRect(-150, -150, 300, 300); x.restore();
    }
    x.strokeStyle = "rgba(18,18,20,.5)"; x.lineWidth = 1.6;
    for (let i = 0; i < 7; i++) {
      let a = 100 + rnd() * 800, b = 100 + rnd() * 800;
      x.beginPath(); x.moveTo(a, b);
      for (let k = 0; k < 9; k++) { a += rnd() * 40 - 16; b += rnd() * 40 - 16; x.lineTo(a, b); }
      x.stroke();
    }
  });
  const gr = canvasTex(512, 512, (x, w, h) => {
    x.fillStyle = '#4f6e30'; x.fillRect(0, 0, w, h);
    for (let i = 0; i < 16000; i++) { const g = (70 + rnd() * 75) | 0; x.strokeStyle = `rgba(${(g * 0.66) | 0},${g},${(g * 0.36) | 0},.6)`; const a = rnd() * w, b = rnd() * h; x.beginPath(); x.moveTo(a, b); x.lineTo(a + rnd() * 4 - 2, b - 3 - rnd() * 6); x.stroke(); }
  });
  M.grass = new THREE.MeshStandardMaterial({ map: gr, vertexColors: true, roughness: 1 });
  M.asphalt = new THREE.MeshStandardMaterial({ map: asp, vertexColors: true, roughness: 0.9 });
  M.mark = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, polygonOffset: true,
    polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const leaf = canvasTex(256, 256, (x) => {
    x.clearRect(0, 0, 256, 256);
    for (let i = 0; i < 330; i++) {
      const a = rnd() * 6.28, r = Math.sqrt(rnd()) * 112, g = (78 + rnd() * 92) | 0;
      x.save(); x.translate(128 + Math.cos(a) * r, 128 + Math.sin(a) * r); x.rotate(rnd() * 6.28);
      x.fillStyle = `rgb(${(g * 0.62) | 0},${g},${(g * 0.3) | 0})`;
      x.beginPath(); x.ellipse(0, 0, 10 + rnd() * 5, 4 + rnd() * 2, 0, 0, 7); x.fill(); x.restore();
    }
  }, true, false);
  M.leaf = new THREE.MeshStandardMaterial({ map: leaf, alphaTest: 0.42, side: THREE.DoubleSide, roughness: 0.9 });
}

// Tight world-space oriented helpers
export const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
