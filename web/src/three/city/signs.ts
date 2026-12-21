// Road signs and painted road text: one canvas atlas (2048 x 2048) shared by every sign in the city.
// Generic, original artwork: Indian-style regulatory signs, green/blue guide signs, street name blades.
import * as THREE from "three";
import type { Batch } from "../kit";

export interface UV { u0: number; v0: number; u1: number; v1: number }
const S = 2048, SH = 4096;

export class SignAtlas {
  canvas = document.createElement("canvas");
  ctx: CanvasRenderingContext2D;
  private x = 0; private y = 0; private rowH = 0;
  private cache = new Map<string, UV>();
  tex!: THREE.CanvasTexture;
  constructor() { this.canvas.width = S; this.canvas.height = SH; this.ctx = this.canvas.getContext("2d")!; }
  /** reserve a w x h pixel cell and draw into it (cached by key) */
  add(key: string, w: number, h: number, draw: (x: CanvasRenderingContext2D, w: number, h: number) => void): UV {
    const hit = this.cache.get(key); if (hit) return hit;
    if (this.x + w > S) { this.x = 0; this.y += this.rowH + 2; this.rowH = 0; }
    if (this.y + h > SH) { console.warn("sign atlas full", key); return this.cache.values().next().value!; }
    const c = this.ctx; c.save(); c.translate(this.x, this.y); c.beginPath(); c.rect(0, 0, w, h); c.clip(); draw(c, w, h); c.restore();
    const uv = { u0: this.x / S, v0: 1 - (this.y + h) / SH, u1: (this.x + w) / S, v1: 1 - this.y / SH };
    this.x += w + 2; this.rowH = Math.max(this.rowH, h); this.cache.set(key, uv);
    return uv;
  }
  texture() {
    this.tex = new THREE.CanvasTexture(this.canvas); this.tex.colorSpace = THREE.SRGBColorSpace; this.tex.anisotropy = 8;
    this.tex.generateMipmaps = true; return this.tex;
  }
}

/** vertical sign face (both sides: front textured, back plain grey via a second quad) */
export function signFace(b: Batch, uv: UV, x: number, y: number, z: number, ry: number, w: number, h: number, back = true) {
  const g = new THREE.PlaneGeometry(w, h), a = g.attributes.uv;
  for (let i = 0; i < a.count; i++) a.setXY(i, a.getX(i) ? uv.u1 : uv.u0, a.getY(i) ? uv.v1 : uv.v0);
  b.add("sign", g, 0xffffff, x, y, z, 0, ry, 0);
  if (back) b.add("metal", new THREE.PlaneGeometry(w, h), 0x8c9096, x - Math.sin(ry) * 0.02, y, z - Math.cos(ry) * 0.02, 0, ry + Math.PI, 0);
}
/** flat painted text on the road surface; `ry` = heading of the reader's travel (text reads upright to the driver) */
export function roadText(b: Batch, uv: UV, x: number, z: number, ry: number, w: number, len: number) {
  const g = new THREE.PlaneGeometry(w, len), a = g.attributes.uv;
  for (let i = 0; i < a.count; i++) a.setXY(i, a.getX(i) ? uv.u1 : uv.u0, a.getY(i) ? uv.v1 : uv.v0);
  g.rotateX(-Math.PI / 2);
  b.add("roadtext", g, 0xffffff, x, 0.013, z, 0, ry - Math.PI / 2, 0);
}

// ---------------- artwork ----------------
const font = (px: number, bold = true) => `${bold ? "bold " : ""}${px}px "Segoe UI", Arial, sans-serif`;
function fit(c: CanvasRenderingContext2D, text: string, maxW: number, px: number, bold = true) {
  let s = px; c.font = font(s, bold); while (c.measureText(text).width > maxW && s > 10) { s -= 2; c.font = font(s, bold); } return s;
}
function plate(c: CanvasRenderingContext2D, w: number, h: number, bg: string, border = "#ffffff", r = 14, bw = 8) {
  c.fillStyle = bg; c.beginPath(); c.roundRect(0, 0, w, h, r); c.fill();
  c.strokeStyle = border; c.lineWidth = bw; c.beginPath(); c.roundRect(bw, bw, w - 2 * bw, h - 2 * bw, r * 0.6); c.stroke();
}
export function arrow(c: CanvasRenderingContext2D, x: number, y: number, s: number, dir: "left" | "up" | "right" | "ahead-left" | "ahead-right", color = "#fff") {
  c.save(); c.translate(x, y); c.rotate(dir === "left" ? -Math.PI / 2 : dir === "right" ? Math.PI / 2 : dir === "ahead-left" ? -Math.PI / 4 : dir === "ahead-right" ? Math.PI / 4 : 0);
  c.fillStyle = color; c.beginPath();
  c.moveTo(0, -s / 2); c.lineTo(s * 0.42, -s * 0.06); c.lineTo(s * 0.14, -s * 0.06); c.lineTo(s * 0.14, s / 2); c.lineTo(-s * 0.14, s / 2); c.lineTo(-s * 0.14, -s * 0.06); c.lineTo(-s * 0.42, -s * 0.06);
  c.closePath(); c.fill(); c.restore();
}

export const stopSign = (A: SignAtlas) => A.add("stop", 128, 128, (c, w) => {
  const r = w / 2, k = r / Math.cos(Math.PI / 8);
  c.translate(r, r);
  const oct = (rr: number) => { c.beginPath(); for (let i = 0; i < 8; i++) { const a = Math.PI / 8 + (i * Math.PI) / 4; c.lineTo(rr * Math.cos(a), rr * Math.sin(a)); } c.closePath(); };
  c.fillStyle = "#fff"; oct(k * 0.99); c.fill(); c.fillStyle = "#c8102e"; oct(k * 0.9); c.fill();
  c.fillStyle = "#fff"; c.textAlign = "center"; c.textBaseline = "middle"; c.font = font(38); c.fillText("STOP", 0, 2);
});
export const giveWaySign = (A: SignAtlas) => A.add("giveway", 128, 112, (c, w, h) => {
  const tri = (m: number) => { c.beginPath(); c.moveTo(m * 1.15, m * 0.6); c.lineTo(w - m * 1.15, m * 0.6); c.lineTo(w / 2, h - m); c.closePath(); };
  c.fillStyle = "#c8102e"; tri(2); c.fill(); c.fillStyle = "#fff"; tri(16); c.fill();
  c.fillStyle = "#1a1a1a"; c.textAlign = "center"; c.font = font(15); c.fillText("GIVE", w / 2, 36); c.fillText("WAY", w / 2, 54);
});
export const roundaboutSign = (A: SignAtlas) => A.add("roundabout", 128, 128, (c, w) => {
  const r = w / 2; c.translate(r, r);
  c.fillStyle = "#fff"; c.beginPath(); c.arc(0, 0, r - 1, 0, 7); c.fill(); c.fillStyle = "#1554a6"; c.beginPath(); c.arc(0, 0, r - 7, 0, 7); c.fill();
  c.strokeStyle = "#fff"; c.lineWidth = 9; c.fillStyle = "#fff";
  for (let k = 0; k < 3; k++) {                                  // three clockwise arrows (keep left)
    const a0 = (k * 2 * Math.PI) / 3; c.beginPath(); c.arc(0, 0, 30, a0 + 0.3, a0 + 1.5); c.stroke();
    const ax = 30 * Math.cos(a0 + 1.75), ay = 30 * Math.sin(a0 + 1.75), t = a0 + 1.75 + Math.PI / 2;
    c.beginPath(); c.moveTo(ax + 11 * Math.cos(t), ay + 11 * Math.sin(t)); c.lineTo(ax + 11 * Math.cos(t + 2.4), ay + 11 * Math.sin(t + 2.4)); c.lineTo(ax + 11 * Math.cos(t - 2.4), ay + 11 * Math.sin(t - 2.4)); c.fill();
  }
});
export const speedSign = (A: SignAtlas, kmh: number) => A.add("speed" + kmh, 128, 128, (c, w) => {
  const r = w / 2; c.translate(r, r);
  c.fillStyle = "#fff"; c.beginPath(); c.arc(0, 0, r - 1, 0, 7); c.fill(); c.fillStyle = "#c8102e"; c.beginPath(); c.arc(0, 0, r - 2, 0, 7); c.fill();
  c.fillStyle = "#fff"; c.beginPath(); c.arc(0, 0, r - 14, 0, 7); c.fill();
  c.fillStyle = "#111"; c.textAlign = "center"; c.textBaseline = "middle"; c.font = font(48); c.fillText(String(kmh), 0, 3);
});
export const nameBlade = (A: SignAtlas, name: string) => A.add("blade:" + name, 512, 96, (c, w, h) => {
  plate(c, w, h, "#0d6b3c", "#ffffff", 10, 5);
  c.fillStyle = "#fff"; c.textAlign = "center"; c.textBaseline = "middle"; fit(c, name.toUpperCase(), w - 40, 52); c.fillText(name.toUpperCase(), w / 2, h / 2 + 3);
});
export const districtBoard = (A: SignAtlas, name: string, tag: string) => A.add("district:" + name, 512, 256, (c, w, h) => {
  plate(c, w, h, "#14375e", "#ffffff", 18, 8);
  c.fillStyle = "#9fc6ee"; c.textAlign = "center"; c.font = font(26, false); c.fillText("WELCOME TO", w / 2, 62);
  c.fillStyle = "#fff"; fit(c, name.toUpperCase(), w - 60, 54); c.fillText(name.toUpperCase(), w / 2, 130);
  c.fillStyle = "#ffcc4d"; fit(c, tag, w - 60, 28, false); c.fillText(tag, w / 2, 190);
});
export interface DirRow { dir: "left" | "up" | "right"; text: string }
export const directionBoard = (A: SignAtlas, key: string, rows: DirRow[], highway: boolean) => A.add("dir:" + (highway ? "h" : "c") + key, 384, 40 + rows.length * 68, (c, w, h) => {
  plate(c, w, h, highway ? "#0b6e3b" : "#16488f", "#ffffff", 12, 5);
  rows.forEach((r, i) => {
    const y = 20 + i * 68 + 34;
    arrow(c, r.dir === "right" ? w - 46 : 46, y, 46, r.dir);
    c.fillStyle = "#fff"; c.textBaseline = "middle"; c.textAlign = r.dir === "right" ? "right" : "left";
    fit(c, r.text, w - 120, 32); c.fillText(r.text, r.dir === "right" ? w - 84 : 84, y + 2);
    if (i < rows.length - 1) { c.fillStyle = "rgba(255,255,255,.5)"; c.fillRect(22, y + 34, w - 44, 2); }
  });
});
export const placeBoard = (A: SignAtlas, name: string, color: string) => A.add("place:" + name, 512, 128, (c, w, h) => {
  plate(c, w, h, color, "#ffffff", 12, 6);
  c.fillStyle = "#fff"; c.textAlign = "center"; c.textBaseline = "middle"; fit(c, name.toUpperCase(), w - 40, 50); c.fillText(name.toUpperCase(), w / 2, h / 2 + 3);
});
export const stopText = (A: SignAtlas) => A.add("road:STOP", 256, 128, (c, w, h) => {
  c.fillStyle = "rgba(240,240,235,1)"; c.textAlign = "center"; c.textBaseline = "middle"; c.font = font(120); c.save(); c.scale(1, 0.95); c.fillText("STOP", w / 2, h / 2 + 6); c.restore();
});
export const giveWayMark = (A: SignAtlas) => A.add("road:GW", 128, 192, (c, w, h) => {
  c.fillStyle = "rgba(240,240,235,1)"; c.beginPath(); c.moveTo(4, 4); c.lineTo(w - 4, 4); c.lineTo(w / 2, h - 4); c.closePath(); c.fill();
  c.globalCompositeOperation = "destination-out"; c.beginPath(); c.moveTo(26, 18); c.lineTo(w - 26, 18); c.lineTo(w / 2, h - 46); c.closePath(); c.fill();
});
