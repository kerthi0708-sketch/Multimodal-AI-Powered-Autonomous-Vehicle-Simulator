// City map v2 as data: roads, junctions (with control type), districts and named places.
// Everything else (lane graph, road surfaces, scenery, signs, traffic, navigation, the backend HD map) is built
// from this file. World units: metres, x east, z south. Roads are straight (east-west or north-south); the outer
// ring has 90-degree corner curves and the original central grid keeps its two 180-degree loops (street.ts).
//
// The central 480 x 480 m grid (roads at -120 / 0 / 120) keeps its exact lane geometry and lane ids
// (EW0+1 etc.), so existing scenarios and tests behave as before; new districts surround it.

export type RoadClass = "highway" | "arterial" | "collector" | "residential";
export type Control = "signal" | "stop" | "give_way" | "roundabout" | "priority";
export type Style = "downtown" | "bazaar" | "civic" | "station" | "techpark" | "industrial" | "apartments" | "suburban" | "market" | "park";

export interface RoadDef {
  id: string; name: string; axis: 0 | 1;   // 0: east-west (constant z = c), 1: north-south (constant x = c)
  c: number; a0: number; a1: number;       // centre-line coordinate and extent along the road (a0 < a1)
  cls: RoadClass; n: number; w: number;    // lanes per direction, lane width
  median: number; park: number;            // median width (0 = painted double line), kerbside parking/shoulder strip
  kmh: number;                             // speed limit
  walk: number;                            // footpath width
}
const RANK: Record<RoadClass, number> = { highway: 4, arterial: 3, collector: 2, residential: 1 };

const R = (id: string, name: string, axis: 0 | 1, c: number, a0: number, a1: number, cls: RoadClass, o: Partial<RoadDef> = {}): RoadDef => {
  const base: Record<RoadClass, Partial<RoadDef>> = {
    highway: { n: 2, w: 3.75, median: 4, park: 2.5, kmh: 70, walk: 2.5 },
    arterial: { n: 2, w: 3.5, median: 0, park: 0.5, kmh: 50, walk: 3.5 },
    collector: { n: 1, w: 3.6, median: 0, park: 2.4, kmh: 40, walk: 3.0 },
    residential: { n: 1, w: 3.2, median: 0, park: 2.2, kmh: 30, walk: 2.5 },
  };
  return { ...(base[cls] as Omit<RoadDef, "id" | "name" | "axis" | "c" | "a0" | "a1" | "cls">), id, name, axis, c, a0, a1, cls, ...o };
};
const RING = { median: 4, w: 3.75 };   // outer ring roads share lane offsets so the corner curves line up

export const ROAD_DEFS: RoadDef[] = [
  // ---- east-west ----
  R("EXP", "North Expressway", 0, -520, -1000, 1000, "highway"),
  R("TPR", "Tech Park Road", 0, -340, -1000, 0, "arterial", { median: 2.5 }),
  R("EGR", "Eastgate Road", 0, -300, 0, 1000, "arterial"),
  R("HBR", "Harbour Avenue", 0, -120, -240, 240, "arterial"),        // central grid (loops at both ends)
  R("WHL", "Warehouse Lane", 0, -110, 380, 1000, "collector", { park: 3.0 }),
  R("MAR", "Marina Avenue", 0, 0, -240, 240, "arterial"),            // central grid (loops at both ends)
  R("STN", "Station Road", 0, 120, -1000, 1000, "arterial"),
  R("LKR", "Lake Road", 0, 320, -1000, 1000, "arterial"),
  R("MDL", "Meadow Lane", 0, 470, -1000, 0, "residential"),
  R("MKT", "Market Street", 0, 500, 0, 1000, "collector"),
  R("SBV", "Southern Boulevard", 0, 640, -1000, 1000, "arterial", { ...RING, park: 0 }),
  // ---- north-south ----
  R("WRR", "West Ring Road", 1, -1000, -520, 640, "arterial", { ...RING, park: 0 }),
  R("ROS", "Rose Street", 1, -850, 320, 640, "residential"),
  R("HIL", "Hill Road", 1, -700, -520, 640, "collector"),
  R("JAS", "Jasmine Street", 1, -560, 120, 640, "residential"),
  R("PKA", "Park Avenue", 1, -420, -340, 470, "collector", { park: 0.6 }),
  R("MNG", "Mango Street", 1, -260, 320, 640, "residential"),
  R("TMP", "Temple Street", 1, -120, -340, 470, "arterial"),          // central grid
  R("CEN", "Central Avenue", 1, 0, -520, 640, "arterial"),           // central grid
  R("BNK", "Bank Street", 1, 120, -520, 500, "arterial"),            // central grid
  R("NEM", "Neem Street", 1, 250, 320, 640, "residential"),
  R("FAC", "Factory Road", 1, 380, -520, 640, "arterial"),
  R("TEK", "Teak Street", 1, 560, 120, 500, "residential"),
  R("DCK", "Dock Road", 1, 700, -300, 640, "collector", { park: 3.0 }),
  R("PLM", "Palm Street", 1, 850, 320, 640, "residential"),
  R("ERR", "East Ring Road", 1, 1000, -520, 640, "arterial", { ...RING, park: 0 }),
];
/** Roads of the original central grid: lanes keep their old ids and coordinates. */
export const CORE_ROADS = new Set(["HBR", "MAR"]);
export const halfWidth = (r: RoadDef) => r.median / 2 + r.n * r.w + r.park;

// junction control decided by design (everything else follows the priority rules below)
const SIGNALS = new Set(["0,0", "-120,-120", "0,-520", "380,-520", "-700,-520", "0,640", "380,120", "700,320"]);
const ROUNDABOUTS = new Set(["0,320", "-700,120"]);
const JUNCTION_NAMES: Record<string, string> = { "0,320": "Lotus Circle", "-700,120": "Banyan Circle", "0,0": "Marina Junction",
  "0,-520": "Expressway Junction", "380,120": "Factory Junction" };
export const RING_CORNER_R = 45;                       // outer ring corner curve radius (centre line)

export interface JunctionDef {
  id: string; x: number; z: number; ew: RoadDef; ns: RoadDef;
  kind: "cross" | "T" | "corner";
  ends: RoadDef | null;                    // road that terminates here (T)
  type: Control;                           // signal / stop / give_way / roundabout / priority (uncontrolled crossing)
  prioAxis: 0 | 1;                         // axis whose approaches have priority at stop / give-way junctions
  minor: Control;                          // control on the non-priority approaches
  name: string;
}
const near = (a: number, b: number) => Math.abs(a - b) < 0.01;

function deriveJunctions(): JunctionDef[] {
  const out: JunctionDef[] = [];
  for (const ew of ROAD_DEFS.filter((r) => r.axis === 0)) for (const ns of ROAD_DEFS.filter((r) => r.axis === 1)) {
    const x = ns.c, z = ew.c;
    const inEw = x >= ew.a0 - 0.01 && x <= ew.a1 + 0.01, inNs = z >= ns.a0 - 0.01 && z <= ns.a1 + 0.01;
    if (!inEw || !inNs) continue;
    const ewEnds = near(x, ew.a0) || near(x, ew.a1), nsEnds = near(z, ns.a0) || near(z, ns.a1);
    const key = `${x},${z}`;
    const kind = ewEnds && nsEnds ? "corner" : ewEnds || nsEnds ? "T" : "cross";
    const ends = kind === "T" ? (ewEnds ? ew : ns) : null;
    let type: Control, prioAxis: 0 | 1, minor: Control;
    if (ROUNDABOUTS.has(key)) { type = "roundabout"; prioAxis = 0; minor = "roundabout"; }
    else if (SIGNALS.has(key)) { type = "signal"; prioAxis = 0; minor = "signal"; }
    else {
      if (ends) prioAxis = ends.axis === 0 ? 1 : 0;                         // the through road has priority
      else if (RANK[ew.cls] !== RANK[ns.cls]) prioAxis = RANK[ew.cls] > RANK[ns.cls] ? 0 : 1;
      else prioAxis = 0;
      const major = prioAxis === 0 ? ew : ns;
      minor = RANK[major.cls] >= 3 ? "stop" : "give_way";
      type = minor;
    }
    out.push({ id: `J${x}_${z}`, x, z, ew, ns, kind, ends, type, prioAxis, minor,
      name: JUNCTION_NAMES[key] ?? (kind === "corner" ? `${ew.name} / ${ns.name}` : `${ew.name} × ${ns.name}`) });
  }
  return out;
}
export const JUNCTION_DEFS = deriveJunctions();

// ---------------- districts ----------------
export interface District { id: string; name: string; style: Style; x0: number; z0: number; x1: number; z1: number }
/** First match wins (smaller areas first). */
export const DISTRICTS: District[] = [
  { id: "park", name: "Banyan Park", style: "park", x0: -690, z0: -110, x1: -430, z1: 110 },
  { id: "downtown", name: "Marina Central", style: "downtown", x0: -120, z0: -120, x1: 120, z1: 120 },
  { id: "temple", name: "Temple Square", style: "bazaar", x0: -120, z0: -240, x1: 120, z1: -120 },
  { id: "stationsq", name: "Station Square", style: "station", x0: -120, z0: 120, x1: 120, z1: 240 },
  { id: "bazaar", name: "Old Bazaar", style: "bazaar", x0: -320, z0: -240, x1: -120, z1: 240 },
  { id: "civic", name: "Civic Quarter", style: "civic", x0: 120, z0: -240, x1: 320, z1: 240 },
  { id: "techpark", name: "Silicon Gardens", style: "techpark", x0: -1000, z0: -600, x1: -120, z1: -240 },
  { id: "eastgate", name: "Eastgate Industrial Estate", style: "industrial", x0: 120, z0: -600, x1: 1000, z1: -240 },
  { id: "warehouse", name: "Eastgate Industrial Estate", style: "industrial", x0: 320, z0: -240, x1: 1080, z1: 120 },
  { id: "hillside", name: "Hillside Residency", style: "apartments", x0: -1080, z0: -240, x1: -320, z1: 320 },
  { id: "riverside", name: "Riverside Residency", style: "apartments", x0: 120, z0: 120, x1: 1080, z1: 320 },
  { id: "market", name: "Lotus Market", style: "market", x0: 0, z0: 440, x1: 1080, z1: 560 },
  { id: "meadows", name: "Green Meadows", style: "suburban", x0: -1080, z0: 240, x1: 0, z1: 720 },
  { id: "sunrise", name: "Sunrise Layout", style: "suburban", x0: 0, z0: 240, x1: 1080, z1: 720 },
];
export function districtAt(x: number, z: number): District {
  for (const d of DISTRICTS) if (x >= d.x0 && x < d.x1 && z >= d.z0 && z < d.z1) return d;
  return DISTRICTS[DISTRICTS.length - 1];
}

// ---------------- named places (destination search) ----------------
export interface Place { name: string; x: number; z: number; kind: "landmark" | "area" | "road" }
export const PLACES: Place[] = [
  { name: "Central Railway Station", x: 40, z: 175, kind: "landmark" },
  { name: "City Hospital", x: 175, z: -60, kind: "landmark" },
  { name: "Municipal Corporation", x: 175, z: 60, kind: "landmark" },
  { name: "Marina Tower", x: 60, z: -60, kind: "landmark" },
  { name: "Temple Square", x: -60, z: -180, kind: "landmark" },
  { name: "Old Bazaar Market", x: -180, z: 50, kind: "landmark" },
  { name: "Silicon Gardens Tech Park", x: -560, z: -420, kind: "landmark" },
  { name: "Infinity IT Campus", x: -850, z: -260, kind: "landmark" },
  { name: "Eastgate Logistics Hub", x: 850, z: -420, kind: "landmark" },
  { name: "Container Yard", x: 560, z: -200, kind: "landmark" },
  { name: "Banyan Lake", x: -560, z: 0, kind: "landmark" },
  { name: "Hillside Residency", x: -850, z: 220, kind: "landmark" },
  { name: "Riverside Apartments", x: 560, z: 220, kind: "landmark" },
  { name: "Green Meadows Club", x: -500, z: 560, kind: "landmark" },
  { name: "Lotus Market", x: 500, z: 520, kind: "landmark" },
  { name: "Sunrise School", x: 700, z: 580, kind: "landmark" },
  { name: "Expressway Junction", x: 0, z: -500, kind: "landmark" },
  ...DISTRICTS.filter((d, i, a) => a.findIndex((e) => e.name === d.name) === i)
    .map((d) => ({ name: d.name, x: (d.x0 + d.x1) / 2, z: (d.z0 + d.z1) / 2, kind: "area" as const })),
];
