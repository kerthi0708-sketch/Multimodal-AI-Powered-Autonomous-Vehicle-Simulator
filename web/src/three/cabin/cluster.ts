// Digital instrument cluster, laid out on a 1536 x 540 grid and painted at the canvas size (1024 x 360): rev counter with the gear in the middle, speedometer, driving-assistance panel.
// Boot sequence: backlight, self-test tell-tales, needle sweep, then live values. Speed, gear, mode, set speed and alerts
// are the simulator's own state; the revs are a display model (cabin/engine.ts), because the vehicle physics has no engine.
import type { DashState } from "../cockpit";

export interface ClusterView extends DashState { power: number; sweep: number; boot: number; rpm: number; indicator: "left" | "right" | null; lights: boolean; blink: boolean; ignition: boolean }
const F = "'Barlow Condensed', 'Bahnschrift', 'Arial Narrow', Arial, sans-serif", A0 = Math.PI * 0.75, SW = Math.PI * 1.5;
type Ctx = CanvasRenderingContext2D;
const txt = (x: Ctx, s: string, px: number, py: number, size: number, color: string, weight = 600, align: CanvasTextAlign = "center") => { x.font = `${weight} ${size}px ${F}`; x.textAlign = align; x.textBaseline = "middle"; x.fillStyle = color; x.fillText(s, px, py); };

const faces = new Map<string, HTMLCanvasElement>();                    // static dial faces, drawn once
function face(key: string, R: number, max: number, major: number, minor: number, red: number, unit: string, div = 1) {
  let c = faces.get(key); if (c) return c; c = document.createElement("canvas"); c.width = c.height = R * 2 + 40; const x = c.getContext("2d")!; x.translate(R + 20, R + 20);
  const g = x.createRadialGradient(0, 0, R * 0.2, 0, 0, R); g.addColorStop(0, "#15171b"); g.addColorStop(0.72, "#0a0b0d"); g.addColorStop(1, "#1d2025"); x.fillStyle = g; x.beginPath(); x.arc(0, 0, R, 0, 7); x.fill();
  const rim = x.createLinearGradient(0, -R, 0, R); rim.addColorStop(0, "#c9ced6"); rim.addColorStop(0.45, "#4a4f57"); rim.addColorStop(1, "#8b9098"); x.strokeStyle = rim; x.lineWidth = 5; x.beginPath(); x.arc(0, 0, R + 5, 0, 7); x.stroke();
  if (red < max) { x.strokeStyle = "#d4200f"; x.lineWidth = 9; x.beginPath(); x.arc(0, 0, R - 9, A0 + SW * (red / max), A0 + SW); x.stroke(); }
  for (let i = 0; i <= Math.round(max / minor); i++) { const v = i * minor, a = A0 + SW * (v / max), big = Math.abs(v / major - Math.round(v / major)) < 1e-6, r1 = R - (big ? 34 : 22);
    x.strokeStyle = v >= red ? "#ff4a35" : big ? "#f3f5f8" : "#7d848e"; x.lineWidth = big ? 5 : 2.2; x.beginPath(); x.moveTo(Math.cos(a) * (R - 8), Math.sin(a) * (R - 8)); x.lineTo(Math.cos(a) * r1, Math.sin(a) * r1); x.stroke();
    if (big) txt(x, String(Math.round(v / div)), Math.cos(a) * (R - 58), Math.sin(a) * (R - 58), R > 200 ? 42 : 30, v >= red ? "#ff5a45" : "#e9ecf0", 600); }
  txt(x, unit, 0, R * 0.80, R > 200 ? 22 : 19, "#8b929c", 500); faces.set(key, c); return c;
}
function needle(x: Ctx, cx: number, cy: number, R: number, k: number, r0: number) {
  const a = A0 + SW * Math.max(0, Math.min(1, k)); x.save(); x.translate(cx, cy);
  const g = x.createRadialGradient(0, 0, r0, 0, 0, R); g.addColorStop(0, "rgba(255,60,36,0)"); g.addColorStop(1, "rgba(255,60,36,.34)"); x.fillStyle = g; x.beginPath(); x.moveTo(Math.cos(A0) * r0, Math.sin(A0) * r0); x.arc(0, 0, R - 9, A0, a); x.arc(0, 0, r0, a, A0, true); x.fill();
  x.rotate(a); x.fillStyle = "#ff3a22"; x.shadowColor = "#ff3a22"; x.shadowBlur = 14; x.beginPath(); x.moveTo(r0, -5); x.lineTo(R - 12, -1.6); x.lineTo(R - 12, 1.6); x.lineTo(r0, 5); x.fill(); x.restore();
}
const arrow = (x: Ctx, px: number, py: number, d: number, on: boolean) => { x.fillStyle = on ? "#35e07a" : "#1b2420"; x.beginPath(); x.moveTo(px + 20 * d, py); x.lineTo(px, py - 17); x.lineTo(px, py - 7); x.lineTo(px - 18 * d, py - 7); x.lineTo(px - 18 * d, py + 7); x.lineTo(px, py + 7); x.lineTo(px, py + 17); x.fill(); };

export function paintCluster(c: HTMLCanvasElement, s: ClusterView) {
  const x = c.getContext("2d")!, W = 1536, H = 540, k = c.width / W; x.setTransform(k, 0, 0, k, 0, 0); x.globalAlpha = 1; x.fillStyle = "#020203"; x.fillRect(0, 0, W, H);
  if (s.power < 0.01) return;
  x.globalAlpha = Math.min(1, s.power);
  const bg = x.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, "#0d0e11"); bg.addColorStop(1, "#040405"); x.fillStyle = bg; x.fillRect(0, 0, W, H);
  const mix = (v: number, max: number) => Math.max(v / max, s.sweep), RT = 246, RS = 196, cy = 274;
  // rev counter (centre)
  x.drawImage(face("rpm", RT, 8000, 1000, 250, 6750, "x1000 r/min", 1000), W / 2 - RT - 20, cy - RT - 20); needle(x, W / 2, cy, RT, mix(s.rpm, 8000), 112);
  x.fillStyle = "#08090b"; x.beginPath(); x.arc(W / 2, cy, 112, 0, 7); x.fill(); x.strokeStyle = "#3b4048"; x.lineWidth = 3; x.stroke();
  const gc = s.gear === "R" ? "#ffb020" : s.gear === "P" ? "#ff5a45" : "#ffffff"; txt(x, s.gear, W / 2, cy - 36, 92, gc, 700);
  txt(x, String(Math.round(s.kmh)), W / 2, cy + 38, 62, "#fff", 700); txt(x, "km/h", W / 2, cy + 78, 20, "#9aa1ab", 500);
  ["P", "R", "N", "D"].forEach((g, i) => txt(x, g, W / 2 - 63 + i * 42, cy + 148, g === s.gear ? 34 : 26, g === s.gear ? "#35e07a" : "#4d545d", 700));
  // speedometer (left)
  const lx = 250; x.drawImage(face("kmh", RS, 160, 20, 5, 999, "km/h"), lx - RS - 20, cy - RS - 20); needle(x, lx, cy, RS, mix(s.kmh, 160), 70); txt(x, String(Math.round(s.kmh)), lx, cy, 74, "#fff", 700);
  if (s.accSetKmh != null) { const a = A0 + SW * (s.accSetKmh / 160); x.strokeStyle = "#3dd6f5"; x.lineWidth = 7; x.beginPath(); x.arc(lx, cy, RS - 2, a - 0.03, a + 0.03); x.stroke(); }
  // driving panel (right)
  const rx = W - 250, ap = s.mode === "AUTOPILOT"; x.drawImage(face("blank", RS, 1, 2, 2, 9, ""), rx - RS - 20, cy - RS - 20);
  x.strokeStyle = "#22262c"; x.lineWidth = 10; x.beginPath(); x.arc(rx, cy, RS - 16, Math.PI * 0.62, Math.PI * 1.38); x.stroke(); x.beginPath(); x.arc(rx, cy, RS - 16, -Math.PI * 0.38, Math.PI * 0.38); x.stroke();
  const th = Math.max(s.throttle, s.sweep), br = Math.max(s.brake, s.sweep);
  if (br > 0.01) { x.strokeStyle = "#ff3a22"; x.beginPath(); x.arc(rx, cy, RS - 16, Math.PI * 0.62, Math.PI * (0.62 + 0.76 * br)); x.stroke(); }
  if (th > 0.01) { x.strokeStyle = "#35e07a"; x.beginPath(); x.arc(rx, cy, RS - 16, Math.PI * 0.38, Math.PI * (0.38 - 0.76 * th), true); x.stroke(); }
  txt(x, "BRAKE", rx - 88, cy + 108, 17, "#8b929c", 500); txt(x, "POWER", rx + 88, cy + 108, 17, "#8b929c", 500);
  x.fillStyle = ap ? "rgba(61,214,245,.20)" : "rgba(255,255,255,.07)"; x.beginPath(); x.roundRect(rx - 104, cy - 82, 208, 46, 9); x.fill(); txt(x, s.mode, rx, cy - 58, 32, ap ? "#3dd6f5" : "#e2e6eb", 700);
  txt(x, s.accSetKmh != null ? `SET ${Math.round(s.accSetKmh)}` : "SET --", rx, cy - 8, 38, s.accSetKmh != null ? "#3dd6f5" : "#5a626c", 600);
  const d = new Date(); txt(x, `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`, rx, cy + 34, 30, "#cfd4db", 600); txt(x, `${s.odoKm.toFixed(1)} km`, rx, cy + 70, 24, "#9aa1ab", 500);
  // tell-tales: all lit during the self-test, then only the active ones
  const test = s.boot > 0.35 && s.boot < 2.3, sx = W / 2; arrow(x, 520, 42, -1, test || (s.indicator === "left" && s.blink)); arrow(x, W - 520, 42, 1, test || (s.indicator === "right" && s.blink));
  const tell: [string, string, boolean][] = [["ABS", "#ffb020", false], ["ESC", "#ffb020", false], ["LIGHTS", "#35e07a", s.lights], ["(P)", "#ff4a35", s.gear === "P"], ["AIRBAG", "#ff4a35", false], ["OIL", "#ff4a35", s.boot < 1.3], ["BATT", "#ff4a35", s.boot < 1.3]];
  tell.forEach(([t, col, on], i) => { if (test || on) txt(x, t, 70 + (i < 4 ? i * 96 : W - 140 - (6 - i) * 96 - 70), 512, 24, col, 700); });
  if (s.alert) { const col = s.alertLevel === 2 ? "#ff3322" : "#f5a623"; x.fillStyle = col; x.beginPath(); x.roundRect(sx - 190, 6, 380, 62, 10); x.fill(); txt(x, s.alert, sx, 39, 42, "#0a0a0a", 700); }
  x.globalAlpha = 1;
}
/** climate strip below the centre vents */
export function paintClimate(c: HTMLCanvasElement) {
  const x = c.getContext("2d")!; x.fillStyle = "#030304"; x.fillRect(0, 0, 768, 96);
  txt(x, "21.5°", 90, 50, 58, "#e8ebef"); txt(x, "21.5°", 678, 50, 58, "#e8ebef"); txt(x, "AUTO", 246, 50, 34, "#ff6a4a"); txt(x, "A/C", 522, 50, 34, "#e8ebef");
  for (let i = 0; i < 7; i++) { x.fillStyle = i < 3 ? "#ff6a4a" : "#3a3d42"; x.fillRect(328 + i * 17, 62 - i * 5, 10, 10 + i * 5); }
}
