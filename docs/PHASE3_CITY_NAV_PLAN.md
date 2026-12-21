# Phase 3 plan: city expansion, navigation, day/night, junctions, UI

Worktree `.claude/worktrees/petaledge` (branch `petaledge-phase1`, base 83e31b6). Nothing is committed or pushed.

## 1. How the simulator works today (what Phase 3 has to change)

| Part | Where | Today | Limits for Phase 3 |
|---|---|---|---|
| Road network | `web/src/three/street.ts` | 3 x 3 grid (roads at x/z = -120, 0, 120), 480 x 480 m, 2 lanes per direction, two 180-degree loops at x = +-240. Every lane is one straight line across the whole city; a junction is the crossing of two such lanes. | Same spacing, width and junction everywhere; 9 signalised junctions 120 m apart. |
| Junction control | `street.ts` `signalState`, `stopLines` | Every junction is signalised (near + far heads per approach). | No stop / give-way / roundabout concept. |
| Scenery | `street.ts` `block()` / `building()`, `kit.ts` | One building generator (Indian shop-houses) on every block. | All areas look alike. |
| Lighting | `main.ts` lines 30-60 | Fixed sun, sky, fog, exposure. Car headlight beams only. | No time of day, no street or building lights. |
| Traffic | `traffic.ts` | Per-lane IDM; never turns; wraps at the city edge. | Lanes that end at a junction need turning traffic. |
| Pedestrians | `peds.ts` | Walk between grid junction corners using the grid signal timing. | Tied to the 3 x 3 grid. |
| Backend map | `avsim/sim/threejs_map.py` | Rebuilds the lane graph from `mapJson()` behind MetaDrive's lane API (straight + arc lanes, stops with signal-head positions). | No junction types, road names, speed limits. |
| Junction turns | `avsim/control/turn_planner.py` | On request, turns at the *next* reachable junction; builds a temporary route lane (lane change + arc + exit lane). Hard-coded 2-lane offsets (1.75 / 5.25 m) and a 7.5 m junction box. | Needs targeted junctions, variable lane counts, roundabouts. |
| Signals | `avsim/control/signal_planner.py` | Camera + YOLO + colour classifier at mapped stop lines; unknown = stop. | Must only apply to signalised stops. |
| Cockpit map | `cockpit.ts` centre display | Draws the grid roads and the ego. | No route, destination, ETA. |
| HUD layout | `web/three.html` CSS, PetalEdge panel | Fixed pixel positions. | PetalEdge panel overlaps the AI status panel below ~900 px height. |

Scenarios used by the other session's checks (`scenario("straight" | "turn_left" | "rec_*" ...)` in `main.ts`) place the car on lanes `EW0+0/1` at fixed `s` values, and `scripts/threejs_*` depend on them.

## 2. Key design decisions

1. **The current central grid stays where it is, with the same lane ids and coordinates.** The other session's scenarios and checks keep working. Its junction controls and scenery change. New districts are added around it and connected by chained road segments (the `next` link the loops already use).
2. **City map v2 is defined as data first** (`web/src/three/city/layout.ts`): districts, roads (class, lanes per direction, width, speed limit, name), junctions (type: signal / stop / give-way / roundabout / priority). The lane graph, scenery, signs, traffic, navigation and the backend map are all built from it. Nothing is placed by hand twice.
3. **Roads stay straight (east-west / north-south) or circular arcs** (loops, roundabouts, highway curves). The backend lane, turn and recovery code supports exactly these two lane types; diagonal roads would need new lane geometry in every planner. Variety comes from irregular spacing, T-junctions, lane counts (1-3 per direction), medians, roundabouts and district scenery.
4. **Signals only at major crossings, at least ~300 m apart on a road.** In the central grid: 2-3 signals. Elsewhere: two-way stops (minor road meets major road), give-way (residential), roundabouts (2), priority (through roads).
5. **Navigation = route planner in the browser, autopilot executes manoeuvres.** The nav module finds the route on the road graph (Dijkstra, road class weights) and sends the backend an ordered manoeuvre list (`{junction, turn: left|right|straight|roundabout exit, exit road}`) plus the destination point. The backend's existing turn planner executes each manoeuvre at *that* junction (lane change gap check, yielding, arc), the signal planner and the new junction planner handle control, and a destination stop constraint ends the trip. If the car leaves the route (missed manoeuvre, manual driving), the browser reroutes. The simulator's ground truth is never an autopilot input, as now.
6. **Junction control for the autopilot from perception only:** stop sign = full stop at the line, then go when no perceived vehicle is in the box or approaching on the cross road within a time gap; give-way = slow down, stop only for a perceived conflict; roundabout = give way to perceived circulating traffic, then follow the ring route. Traffic cars follow the same rules from ground truth (they are scripted actors).
7. **Day/night from local time**, with a manual time slider for testing. Gradual sky, sun, fog and exposure changes; streetlight glow and light pools, building window lights, car head/tail lights, and a small pool of real lights near the ego, so the cameras still see at night.
8. **Rendering cost stays bounded:** scenery batched per 160 m tile so the camera frustum culls tiles; far tiles switch to a simplified version (LOD); repeated props instanced; traffic and pedestrians simulated around the ego only.

## 3. Stages (each ends with the simulator working and a short check)

| # | Stage | Main files | Check |
|---|---|---|---|
| 0 | UI layout fix: PetalEdge panel no longer overlaps the AI status panel; responsive right column; voice "simulator testing only" warning | `three.html`, `petaledge/ui.*` | Screenshots at 1280x720, 1366x768, 1920x1080 |
| 1 | City map v2 data + lane graph + map v2 for the backend (backward compatible) | `city/layout.ts`, `street.ts`, `threejs_map.py` | Existing PetalEdge/side-lane/junction tests; map graph connectivity test (every road reachable) |
| 2 | District scenery, road widths, junction markings and types, signs (road names, area names, direction boards), tiles + LOD | `city/scenery/*.ts`, `city/signs.ts`, `street.ts` | Screenshots per district; frame time |
| 3 | Day/night | `daynight.ts`, `main.ts` | Screenshots morning / noon / evening / night; YOLO detections at night |
| 4 | Traffic + pedestrians on the new network (turning, stop / give-way / roundabout rules, spawn around the ego) | `traffic.ts`, `peds.ts` | 5 min soak: no traffic-traffic overlaps |
| 5 | Autopilot: junction planner (stop, give-way, roundabout), targeted turns, variable lane counts, manoeuvre list, destination stop | `junction_planner.py`, `turn_planner.py`, `threejs_bridge.py` | Unit tests + live runs per junction type |
| 6 | Navigation UI: search by place / area, pick on the map, route with ETA, distance and next turns on the side map and cockpit screen, reroute, change / cancel | `nav/*.ts(x)`, `cockpit.ts` (centre display only) | Browser test: destination in 3+ districts, forced wrong turn -> reroute, arrival stop |
| 7 | Validation + performance | scripts | Route runs across areas, signals, night; FPS / frame time vs today; existing command test |

## 4. Shared files (other sessions)

- The other autopilot session (main checkout, branch `threejs-adapter`) has no uncommitted work and the branch has not moved since 83e31b6. Phase 3 edits files it owns: `street.ts`, `traffic.ts`, `peds.ts`, `main.ts`, `turn_planner.py`, `threejs_bridge.py`, `threejs_map.py`. Edits are kept additive where possible, and existing scenarios keep their lane ids.
- The cockpit worktree changes the instrument cluster in `cockpit.ts`. Phase 3 only replaces the centre-display map function in the same file (a different region), so the two should merge cleanly.

## 5. Known risks and limits up front

- Scope is large; stages 1-2 (map and scenery) are the foundation and come first. If time runs short, the extra polish (more building styles, extra signs) is cut, not the safety rules.
- The sound model's false triggers remain (Phase 2 finding); voice movement commands stay enabled for simulator testing, with the warning visible in the panel.
- Roundabouts and stop signs rely on perceiving cross traffic; LiDAR range and camera field of view limit how early the car sees it, so it is deliberately cautious (it waits longer rather than going early).
