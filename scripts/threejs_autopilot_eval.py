"""Stage 4/5 validation: Three.js simulator + live AI stack (real frames -> YOLO26s/ByteTrack -> fusion ->
decision engine). Runs staged scenarios in headed Edge against the running server (python -m avsim.server)
and scores them from the browser's evaluation log (ground truth used for SCORING ONLY).

Usage: .venv\\Scripts\\python scripts\\threejs_autopilot_eval.py [straight:40 stopped:35 traffic:90 curve:45 ...]
"""
import json, sys, time
from pathlib import Path
import numpy as np
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "reports" / "threejs_stage45"
URL = "http://127.0.0.1:8090/three.html?input=0"   # keyboard ignored: the visible test window must not take the user's typing
DEFAULT = ["straight:40", "stopped:35", "traffic:90", "curve:45", "curve_traffic:60"]


def summarize(name, log, stats, ai):
    rows, ev = log["rows"], log["events"]
    ap = [r for r in rows if r["mode"] == "AUTOPILOT"]
    off = [abs(r["off"]) for r in ap if r["off"] is not None]
    v = [r["v"] * 3.6 for r in ap]
    gaps = [r["gap"] for r in rows if r["gap"] is not None]
    ages = [r["age"] for r in rows if r["age"] is not None]
    rtt = [r["rtt"] for r in rows if r["rtt"] is not None]
    sig = [(r["sig"], r["sigGt"]) for r in rows if r["sig"] and r["sigGt"] and r["sigD"] is not None and r["sigD"] < 60]
    states = {}
    for r in ap:
        states[r["state"]] = states.get(r["state"], 0) + 1
    alerts = {}
    for r in rows:
        for a in r["alerts"]:
            alerts[a] = alerts.get(a, 0) + 1
    return {
        "scenario": name, "replies": len(rows), "autopilot_replies": len(ap),
        "sim_time_s": round(rows[-1]["t"] - rows[0]["t"], 1) if rows else 0,
        "distance_m": round(float(sum(np.hypot(np.diff([r["x"] for r in rows]), np.diff([r["z"] for r in rows])))), 1) if len(rows) > 1 else 0,
        "speed_kmh": {"mean": round(float(np.mean(v)), 1), "max": round(float(np.max(v)), 1)} if v else None,
        "lane_offset_m": {"mean": round(float(np.mean(off)), 3), "p95": round(float(np.percentile(off, 95)), 3),
                          "max": round(float(np.max(off)), 3)} if off else None,
        "min_gap_to_vehicle_ahead_m": round(float(min(gaps)), 2) if gaps else None,
        "decision_states": states, "alerts_reply_count": alerts,
        "events": ev,
        "collisions": [e for e in ev if e["kind"] == "collision"],
        "stop_line_crossings": [e for e in ev if e["kind"] == "stop_line"],
        "red_light_violations": [e for e in ev if e["kind"] == "stop_line" and e["detail"].startswith("red")],
        "disengagements": [e for e in ev if e["kind"] == "disengage"],
        "signal_state_agreement": round(sum(a == b for a, b in sig) / len(sig), 3) if sig else None,
        "signal_samples": len(sig),
        "signal_unsafe_green": sum(a == "green" and b != "green" for a, b in sig),
        "perception_age_ms": {"median": round(float(np.median(ages)) * 1000), "p95": round(float(np.percentile(ages, 95)) * 1000)} if ages else None,
        "round_trip_ms": {"median": round(float(np.median(rtt))), "p95": round(float(np.percentile(rtt, 95)))} if rtt else None,
        "browser": {k: round(stats[k], 2) if isinstance(stats[k], float) else stats[k] for k in ("fps", "frameCpuMs", "aiReadbackMs", "aiJpegMs", "lidarMs")},
        "ai": {"yolo_fps": (ai["latest"] or {}).get("perception", {}).get("fps"), "inference_ms": (ai["latest"] or {}).get("perception", {}).get("inference_ms"),
               "sent": ai["sent"], "recv": ai["recv"], "skipped": ai["dropped"]},
    }


def main(specs, headed=False):
    OUT.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as p:
        # Default: new-headless Edge, still GPU-rendered (ANGLE D3D11) but with no window for the OS to minimise or
        # occlude (a covered/minimised headed window drops rAF to ~1 FPS and invalidates a run). --headed shows it.
        args = ["--ignore-gpu-blocklist", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
                "--disable-background-timer-throttling", "--disable-features=CalculateNativeWinOcclusion"]
        if not headed:
            args += ["--headless=new", "--use-angle=d3d11"]
        b = p.chromium.launch(channel="msedge", headless=not headed, args=args)
        pg = b.new_page(viewport={"width": 1600, "height": 900})
        errs = []
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        pg.goto(URL)
        pg.wait_for_function("window.__avsim !== undefined", timeout=90000)
        pg.bring_to_front()
        t0 = time.time()
        pg.wait_for_function("window.__avsim.ai().state === 'ready'", timeout=180000)
        print(f"AI ready in {time.time() - t0:.1f}s:", pg.evaluate("window.__avsim.ai().info"), flush=True)
        for spec in specs:
            name, dur = spec.split(":")
            # special tests reuse a staged scenario and act through the same key map the keyboard writes to
            base = {"manual_aeb": "stopped", "override": "straight", "stale": "straight"}.get(name, name)
            pg.evaluate(f"window.__avsim.scenario('{base}', {str(name not in ('manual', 'manual_aeb')).lower()})")
            time.sleep(1.0)
            pg.evaluate("window.__avsim.evalLog()")
            if name == "manual_aeb":            # driver holds the accelerator towards a stopped car, never brakes
                pg.evaluate("window.__avsim.keys.KeyW = true")
            trace = []
            for k in range(int(dur)):
                time.sleep(1.0)
                trace.append(pg.evaluate("(() => { const s = window.__avsim.stats(), a = window.__avsim.ai(); return [Math.round(s.speedKmh * 10) / 10, a.autopilot ? 'AP' : 'M']; })()"))
                if name == "override" and k == 10:       # driver taps the brake -> disengage; re-engage 4 s later
                    pg.evaluate("window.__avsim.keys.KeyS = true"); time.sleep(0.3); pg.evaluate("window.__avsim.keys.KeyS = false")
                if name == "override" and k == 14:
                    pg.evaluate("window.__avsim.engage()")
                if name == "override" and k == 20:       # steering input -> disengage
                    pg.evaluate("window.__avsim.keys.KeyA = true"); time.sleep(0.2); pg.evaluate("window.__avsim.keys.KeyA = false")
                if name == "stale" and k == 8:           # perception / link stall for 4 s
                    pg.evaluate("window.__avsim.aiPause(true)")
                if name == "stale" and k == 12:
                    pg.evaluate("window.__avsim.aiPause(false)")
                if k in (int(dur) // 3, 2 * int(dur) // 3) or (name == "stale" and k == 10) or (name == "manual_aeb" and k == 9):
                    pg.screenshot(path=str(OUT / f"{name}_{k:02d}s.png"))
            pg.evaluate("Object.keys(window.__avsim.keys).forEach(k => window.__avsim.keys[k] = false)")
            log = pg.evaluate("window.__avsim.evalLog()")
            s = summarize(name, log, pg.evaluate("window.__avsim.stats()"), pg.evaluate("window.__avsim.ai()"))
            s["speed_mode_1hz"] = trace
            (OUT / f"{name}_log.json").write_text(json.dumps(log))
            results.append(s)
            print(json.dumps({k: s[k] for k in s if k not in ("events",)}, indent=None), flush=True)
        b.close()
    rep = OUT / "summary.json"
    old = json.loads(rep.read_text()) if rep.exists() else {}
    old.update({r["scenario"]: r for r in results})
    old["_console_errors"] = errs[-10:]
    rep.write_text(json.dumps(old, indent=1))
    print("errors:", errs[-5:])


if __name__ == "__main__":
    argv = [a for a in sys.argv[1:] if a != "--headed"]
    main(argv or DEFAULT, headed="--headed" in sys.argv)
