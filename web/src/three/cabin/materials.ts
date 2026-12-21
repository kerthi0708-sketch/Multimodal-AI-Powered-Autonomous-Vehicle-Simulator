// Cabin materials: CC0 PBR texture sets (ambientCG, see assets/cockpit/LICENSES.md) with physical tile sizes; geometry UVs
// are in metres. Ambient light is attenuated per vertex by a baked sky-visibility attribute `ao` (cabin/lab.ts bakes it),
// so the footwells are dark and the dash top catches the windscreen light without any extra light source or render pass.
import * as THREE from "three";

const DIR = "/assets/cockpit/";
const loader = new THREE.TextureLoader(), images = new Map<string, { base: THREE.Texture; users: THREE.Texture[] | null }>();
/** neutral 1-pixel stand-in (flat normal, matt, mid grey) so nothing flashes mirror-like while the files load */
function blank(file: string) { const c = document.createElement("canvas"); c.width = c.height = 1; const x = c.getContext("2d")!; x.fillStyle = file.includes("_n.") ? "#8080ff" : file.includes("_r.") ? "#cccccc" : "#808080"; x.fillRect(0, 0, 1, 1); return new THREE.Texture(c); }
function tex(file: string, tile: number, srgb = false) {
  let e = images.get(file);
  if (!e) { const n: { base: THREE.Texture; users: THREE.Texture[] | null } = { base: blank(file), users: [] }; e = n; images.set(file, n);
    loader.load(DIR + file, (full) => { for (const t of n.users ?? []) { t.dispose(); t.source = full.source; t.needsUpdate = true; } n.base = full; n.users = null; }); }
  const t = e.base.clone(); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.setScalar(1 / tile); t.anisotropy = 8;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace; t.needsUpdate = true; e.users?.push(t); return t;
}

/** shared by every cabin material: rotates the cabin reflections with the car heading */
export const envRotation = new THREE.Euler();
export const cabinMaterials: THREE.MeshStandardMaterial[] = [];

function withAo<T extends THREE.MeshStandardMaterial>(m: T): T {
  m.onBeforeCompile = (s) => {
    s.vertexShader = s.vertexShader.replace("#include <common>", "#include <common>\nattribute float ao; varying float vAo;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvAo = ao;");
    s.fragmentShader = s.fragmentShader.replace("#include <common>", "#include <common>\nvarying float vAo;").replace("#include <aomap_fragment>", `
      float ambientOcclusion = vAo; reflectedLight.indirectDiffuse *= ambientOcclusion;
      #if defined( USE_CLEARCOAT )
        clearcoatSpecularIndirect *= ambientOcclusion;
      #endif
      #if defined( USE_SHEEN )
        sheenSpecularIndirect *= ambientOcclusion;
      #endif
      #if defined( USE_ENVMAP ) && defined( STANDARD )
        reflectedLight.indirectSpecular *= computeSpecularOcclusion( saturate( dot( geometryNormal, geometryViewDir ) ), ambientOcclusion, material.roughness );
      #endif`);
  };
  m.customProgramCacheKey = () => "cabin-ao"; m.envMapIntensity = 1.5; return reg(m);
}
export function reg<T extends THREE.MeshStandardMaterial>(m: T): T { m.envMapRotation = envRotation; cabinMaterials.push(m); return m; }

/** perforated leather: small dark holes on a 4 mm grid */
function perforation() {
  const c = document.createElement("canvas"); c.width = c.height = 64; const x = c.getContext("2d")!;
  x.fillStyle = "#fff"; x.fillRect(0, 0, 64, 64); x.fillStyle = "#1a1a1a";
  for (const [a, b] of [[16, 16], [48, 48]]) { x.beginPath(); x.arc(a, b, 6, 0, 7); x.fill(); }
  const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.setScalar(1 / 0.0075); t.anisotropy = 8; t.colorSpace = THREE.SRGBColorSpace; return t;
}

export function cabinMats() {
  const D = THREE.DoubleSide, n2 = (k: number) => new THREE.Vector2(k, k);
  const leather = (color: number, rough = 1.35, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) => withAo(new THREE.MeshStandardMaterial({ color, roughness: rough,
    normalMap: tex("leather_n.jpg", 0.16), normalScale: n2(0.9), roughnessMap: tex("leather_r.jpg", 0.16), side: D, ...extra }));
  return {
    suede: withAo(new THREE.MeshPhysicalMaterial({ color: 0x34343a, map: tex("suede_c.jpg", 0.22, true), roughness: 1, normalMap: tex("suede_n.jpg", 0.12), normalScale: n2(0.6), sheen: 0.55, sheenRoughness: 0.55, sheenColor: new THREE.Color(0x8a8a92), side: D })),
    black: leather(0x26262a), tan: leather(0x9a4d26, 1.25), perf: leather(0x303035, 1.25, { map: perforation() }),
    carbon: withAo(new THREE.MeshPhysicalMaterial({ color: 0xffffff, map: tex("carbon_c.jpg", 0.05, true), normalMap: tex("carbon_n.jpg", 0.05), normalScale: n2(0.7), roughness: 0.42, metalness: 0.35, clearcoat: 1, clearcoatRoughness: 0.06, side: D })),
    metal: withAo(new THREE.MeshStandardMaterial({ color: 0xb4b7bd, metalness: 1, roughness: 0.62, roughnessMap: tex("brushed_r.jpg", 0.2), normalMap: tex("brushed_n.jpg", 0.2), normalScale: n2(0.35), side: D })),
    dark: withAo(new THREE.MeshStandardMaterial({ color: 0x3a3c41, metalness: 1, roughness: 0.34, side: D })),
    gloss: withAo(new THREE.MeshStandardMaterial({ color: 0x060607, roughness: 0.12, side: D })),
    plastic: withAo(new THREE.MeshStandardMaterial({ color: 0x1d1d20, roughness: 0.66, side: D })),
    red: withAo(new THREE.MeshStandardMaterial({ color: 0xa3120c, metalness: 0.55, roughness: 0.32, side: D })),
    carpet: withAo(new THREE.MeshStandardMaterial({ color: 0x1c1c1e, roughness: 1, normalMap: tex("carpet_n.jpg", 0.2), side: D })),
    liner: withAo(new THREE.MeshStandardMaterial({ color: 0x3c3c41, roughness: 1, normalMap: tex("suede_n.jpg", 0.12), normalScale: n2(0.5), side: D })),
  };
}
export type MatKey = keyof ReturnType<typeof cabinMats>;
export const clothTextures = () => ({ normalMap: tex("cloth_n.jpg", 0.05), roughnessMap: tex("cloth_r.jpg", 0.05) });

/** what the cabin reflects: dark interior, bright windscreen, side and rear windows, the sun-lit horizon */
export function cabinEnvironment(r: THREE.WebGLRenderer) {
  const s = new THREE.Scene(), box = (w: number, h: number, d: number, x: number, y: number, z: number, c: number, k: number) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial({ color: new THREE.Color(c).multiplyScalar(k), side: THREE.DoubleSide })); m.position.set(x, y, z); s.add(m); };
  s.background = new THREE.Color(0x1a1a1d);
  box(20, 0.1, 20, 0, -3, 0, 0x3a3632, 1.1);                                                   // floor, seats
  box(0.1, 2.6, 8, 5, 2.4, 0, 0xcfe2f5, 4.2); box(0.1, 0.9, 8, 5, 0.6, 0, 0x8d8f90, 1.7);      // windscreen: sky over the road
  box(5, 1.7, 0.1, 0.5, 1.5, 4, 0xc2d4e4, 2.6); box(5, 1.7, 0.1, 0.5, 1.5, -4, 0xb5a894, 1.8);  // side windows
  box(0.1, 1.2, 5, -5, 1.7, 0, 0xc2d4e4, 2.4);                                                  // rear window
  box(0.1, 3, 0.35, 4.7, 2, 3.4, 0x050505, 1); box(0.1, 3, 0.35, 4.7, 2, -3.4, 0x050505, 1);    // pillars
  const g = new THREE.PMREMGenerator(r), t = g.fromScene(s, 0.015).texture; g.dispose();
  s.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { m.geometry.dispose(); (m.material as THREE.Material).dispose(); } });
  return t;
}
