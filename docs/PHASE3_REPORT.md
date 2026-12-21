# Phase 3 report: city, navigation, day/night, junctions, UI

Worktree `.claude/worktrees/petaledge`, branch `petaledge-phase1`, based on 83e31b6. Nothing is committed or pushed.
The demo runs at http://127.0.0.1:8091/three.html. The plan is in `docs/PHASE3_CITY_NAV_PLAN.md`. Screenshots are in `docs/phase3/`.

## What was built

| Area | Result |
|---|---|
| Voice and gesture | Unchanged. All commands stay enabled (ON, Forward, Backward, Left, Right and the rest). Emergency braking, command priority, gear safety rules and Pause Voice are kept. The false-trigger warning is still shown. The PetalEdge models are untouched. |
| City | 26 named roads (highway, arterial, collector, residential). 30 named places across districts: Marina Central, Civic Quarter, Temple Square, Old Bazaar, Station Square, Hillside Residency, Green Meadows, Silicon Gardens, Eastgate Industrial, Riverside, Sunrise Layout, Banyan Park, and others. Each district has its own building styles, road widths, vegetation, parking and roadside objects. Includes landmarks, street-name blades, direction boards and area names. |
| Junctions | Five control types: signal (major junctions only), stop, give-way, roundabout and priority. Stop lines and signs sit at each approach. The signal cycle is 10 s green, 3 s amber and 2 s all-red. Traffic obeys every control type and now also yields to the player's car. |
| Navigation | Search by place, area or road, or drop a pin on the full map. The route is planned in the browser (Dijkstra over lanes, junction delays included). The card shows the next turn, a mini map, arrival time, minutes and distance, plus Change and Cancel. The expanded map has a list of turns. The cockpit centre screen shows the route as well. |
| Autopilot route following | New `avsim/control/route_follower.py` follows the route across junctions. It obeys signals (camera only), stop and give-way signs, roundabout yield and right-turn yield, and makes lane changes for upcoming turns. It stops at the destination. On the new map it replaces TurnPlanner; `turn_planner.py` is unchanged. |
| Rerouting | Recalculates when the car is more than 9 m off the route for 1.5 s, or when the backend reports a missed turn. A driver `turn_left` / `turn_right` while navigating is carried out first, then the route is recalculated. |
| Day and night | Follows the local system clock with smooth transitions (sun and moon, sky, fog, light, exposure). At night it turns on street lights (real lights at the 4 lamps nearest the car), lit windows, shop signs, traffic head and tail lights, and automatic headlights (a manual headlight choice wins). The time pill at the top left offers Morning, Noon, Evening, Night, a slider and Auto. `?time=21.5` also works. |
| UI | The PetalEdge panel no longer overlaps the autopilot panel. The interface is laid out in left, centre and right columns, with a dark glass navigation style. Responsive at 1280×720, 1366×768 and 1920×1080. |

## Test results (measured)

| Test | Result |
|---|---|
| `tests/test_threejs_map.py` + `tests/test_petaledge_phase2.py` | **14 passed**. One assertion was updated: the packet now carries a `route` command, which holds map legs only, no road users or signals. |
| Route planning (Node), every place plus chained routes | 30/30 places and 29/29 chains planned. 2.4 ms on average, 16 ms worst case. |
| Offline route following (backend) | 59/59 routes arrived. Largest lateral error 0.06 m. `update` takes 0.41 ms on average (p99 2.85 ms). Single turns: 6/6 completed. |
| Traffic, 60 s, 110 vehicles | 0 overlaps, 0 vehicles stuck, 39 junction paths used. |
| Map-wide LiDAR corridor check (446 junction paths) | Paths with a static object closer than 8 m inside the safety corridor: **116 before the fix, 0 after**. |
| Live: arrive at Lotus Market (via a give-way T-junction left turn and a stop sign) | **Arrived** in 107 s with a controlled stop and the "Arrived" card. |
| Live: autopilot left turn at a stop junction (J-120_0) | Completed. Emergency braking fired once for a pedestrian 6 m ahead; autopilot stayed engaged. |
| Live: driver right turn while navigating (signal J0_0) | Yielded to oncoming traffic, turned, then "Rerouted (driver turn)". It then followed the new 485 m route, including a stop sign. |
| Live: manual driving off the route | "Rerouted (off route)" within 4.5 s. |
| Live: City Hospital, 1.19 km to Lotus Market | Stopped for a red signal, completed a right turn with oncoming-traffic yield and handled two stop signs. Earlier runs found a collision and a stall; both are fixed (see below). |
| Night detection (same traffic scene, day and night alternated 3×) | Moving traffic: a vehicle in 83% of frames by day (confidence 0.66) and 61% at night (0.37). Stopped car ahead: 100% in both (0.52 by day, 0.69 at night with headlights). |
| Layout at 1280×720, 1366×768 and 1920×1080 | No panel overlaps and nothing off-screen. The PetalEdge panel scrolls internally at the two smaller sizes. |

### Problems found by testing and fixed
1. **Collision at a junction.** Traffic cars yielding for a right turn, a stop sign or a give-way sign looked only at other traffic cars, never at the player's car. They now yield to it, and they wait while it is inside the junction. The all-red phase was raised from 1 s to 2 s.
2. **Autopilot stuck before a tight left turn.** The safety net in `decision.path_net_range` (shared code, not changed) checks a single arc from the car to the path point 15 m ahead. Before a tight left turn that arc crosses the corner footpath, so a corner street-name pole (and, on 116 junction paths, corner bollards) counted as obstacles inside the 8 m minimum gap. The car then waited forever. Poles and bollards now stand back from the corner, and the map-wide check finds 0 affected paths.
3. A manual turn while navigating was silently ignored. It now overrides the route, then the route is recalculated.
4. Night windows looked like a checkerboard. They are now sparse, warm and irregular.
5. The ETA was too optimistic. It now uses a lower speed factor and adds junction delays.

## Performance

Measured in headless Edge (ANGLE D3D11) on a Quadro P4000, with YOLO running on the same GPU and the AI camera readback taking 100–150 ms. Expect a visible desktop browser to be faster.

| View | fps | Draw calls | Triangles | JS heap |
|---|---|---|---|---|
| Old city, driver view (before Phase 3) | ~15 | 416 | 1.25 M | 88 MB |
| New city, driver view, day | 11–15.5 | 584–586 | 0.92 M | 193–198 MB |
| New city, traffic scene at night (4 point lights) | 16.2 | 476 | 0.31 M | 246 MB |
| Aerial views, unlimited distance | 13–25 | 343–973 | – | – |

Techniques used:
- Static geometry merged per map tile and culled by the camera.
- Instanced vehicles (the existing fleet). Traffic is simulated within 470 m and drawn within 260 m.
- Window lights come from one emissive mask per facade material, not one light per window.
- Street lighting uses a pool of 4 real lights plus additive light-pool decals.

## Remaining limitations

- **Night detection:** camera detection of distant moving vehicles drops (61% vs 83% of frames). The LiDAR safety net does not depend on lighting.
- **Safety-net arc approximation:** this shared code (decision.py) is unchanged. Any new object near the inside corner of a tight left turn could stall the autopilot again. A polyline-based corridor would remove this, but it belongs to the collision-avoidance area of the other session. The scratch checker (`arccheck.py`) can re-check the map after map edits.
- **Pedestrians:** they still walk only in the original central grid, and they time their crossings from a signal phase, even at junctions that are now stop or priority junctions. `peds.ts` is not changed.
- **ETA:** still optimistic in busy areas. The last 478 m leg showed "1 min" and took 107 s.
- **LOD and memory:** there are no separate low-detail building meshes. The JS heap grew from about 88 MB to about 200 MB.
- **Emergency braking:** when it switches the car to manual (existing behaviour), navigation stays active but autopilot must be re-engaged.
- **Voice:** movement commands stay enabled for simulator testing only, with the false-trigger warning kept.

## Shared files edited (other sessions)

`main.ts`, `traffic.ts` (rewritten), `cockpit.ts`, `hud.tsx`, `ailink.ts`, `kit.ts`, `street.ts` (rewritten), `three.html`, `avsim/server/threejs_bridge.py`, `tests/test_threejs_map.py`.

The main checkout has had no new commits since 83e31b6. The **cockpit worktree** also has uncommitted edits to `cockpit.ts`. Both change the import lines at the top, so a merge will need a small manual fix there. The other changes (mirrors there, the centre map here) do not overlap.
