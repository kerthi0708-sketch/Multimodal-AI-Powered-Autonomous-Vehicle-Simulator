"""Stage 6/7 validation of the reusable vehicle command interface, HUD event log and recording, plus one
concurrent rendering + inference measurement (traffic + pedestrians + recording + AI at the same time).

Every command goes through the HTTP API (POST /api/three/command), which the server relays to the running
simulator page; the page executes it through the same code path as the keyboard and the HUD buttons.
Needs the server running (python -m avsim.server --port 8090). Writes reports/threejs_stage67/command_test.json.
"""
import json, subprocess, time, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "reports" / "threejs_stage67"
API = "http://127.0.0.1:8090/api/three"
URL = "http://127.0.0.1:8090/three.html?input=0"


def http(path, body=None):
    req = urllib.request.Request(API + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"}, method="GET" if body is None else "POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:200]


def gpu():
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=utilization.gpu,memory.used", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=10).stdout.strip().split(",")
        return {"util_pct": int(out[0]), "mem_mb": int(out[1])}
    except Exception as e:  # noqa: BLE001
        return {"error": str(e)}


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    steps, perf = [], []
    t_start = time.time()

    def cmd(name, expect_ok=True, **args):
        code, res = http("/command", {"command": name, "args": args, "source": "api-test"})
        ok = code == 200 and isinstance(res, dict) and res.get("ok") == expect_ok
        st = res.get("state", {}) if isinstance(res, dict) else {}
        row = {"t": round(time.time() - t_start, 1), "command": name, "args": args, "http": code,
               "ok": res.get("ok") if isinstance(res, dict) else None, "message": res.get("message") if isinstance(res, dict) else res,
               "expected_ok": expect_ok, "pass": ok,
               "state": {k: st.get(k) for k in ("mode", "speed_kmh", "ignition", "set_kmh", "headlights", "camera", "indicator",
                                                  "controlled_stop", "turn", "recording", "gear")}}
        steps.append(row)
        print(json.dumps(row), flush=True)
        return res

    def check(name, cond, detail=""):
        steps.append({"t": round(time.time() - t_start, 1), "check": name, "pass": bool(cond), "detail": detail})
        print(("PASS " if cond else "FAIL ") + name, detail, flush=True)

    with sync_playwright() as p:
        b = p.chromium.launch(channel="msedge", headless=True, args=["--headless=new", "--use-angle=d3d11", "--ignore-gpu-blocklist"])
        pg = b.new_page(viewport={"width": 1600, "height": 900})
        errs = []
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.goto(URL)
        pg.wait_for_function("window.__avsim && window.__avsim.ai().state === 'ready'", timeout=180000)
        pg.evaluate("window.__avsim.scenario('traffic', false)")      # traffic + ambient pedestrians, manual mode
        time.sleep(2)

        code, cmds = http("/commands")
        check("GET /commands lists the interface", code == 200 and len(cmds) == 16, f"{len(cmds)} commands")
        cmd("status")
        cmd("ignition", on=False)
        cmd("autopilot", expect_ok=False)                    # refused: ignition off
        cmd("ignition", on=True)
        cmd("gear", position="R")                            # manual, standstill: reverse selected
        cmd("gear", position="N")
        cmd("gear", position="D")
        time.sleep(1.5)
        cmd("autopilot")
        cmd("gear", expect_ok=False, position="R")           # refused: the autopilot selects the gear
        cmd("set_speed", kmh=30)
        cmd("headlights", on=True)
        cmd("horn", duration_s=0.5)
        cmd("camera", view="driver")
        cmd("record", on=True)
        for _ in range(12):
            time.sleep(1)
            perf.append(pg.evaluate("(() => { const s = window.__avsim.stats(), a = window.__avsim.ai(), l = a.latest || {}; return {fps: s.fps, frameCpuMs: s.frameCpuMs, aiRenderMs: s.aiRenderMs, readMs: s.aiReadbackMs, jpegMs: s.aiJpegMs, lidarMs: s.lidarMs, heapMB: s.heapMB, peds: window.__avsim.pedCount(), cars: s.trafficCount, yolo_fps: (l.perception||{}).fps, inference_ms: (l.perception||{}).inference_ms, timing: l.timing_ms, rtt: a.rtt, sent: a.sent, recv: a.recv}; })()") | {"gpu": gpu()})
        code, st = http("/state")
        check("GET /state while driving", code == 200 and (st.get("speed_kmh") or 0) > 5, json.dumps({k: st.get(k) for k in ("mode", "speed_kmh", "set_kmh", "lane", "decision")}))
        check("ignition off refused while moving", cmd("ignition", expect_ok=False, on=False).get("ok") is False)
        cmd("stop")
        time.sleep(9)
        s = cmd("status")
        check("controlled stop reaches standstill", s.get("state", {}).get("speed_kmh", 99) < 1.0, str(s.get("state", {}).get("speed_kmh")))
        cmd("resume")
        time.sleep(6)
        s = cmd("status")
        check("resume drives on", s.get("state", {}).get("speed_kmh", 0) > 5, str(s.get("state", {}).get("speed_kmh")))
        cmd("turn_left")
        turn_seq = []
        for _ in range(40):
            time.sleep(1)
            t = (pg.evaluate("window.__avsim.status()") or {}).get("turn")
            key = None if not t else f"{t.get('direction')}:{t.get('state')}"
            if not turn_seq or turn_seq[-1] != key:
                turn_seq.append(key)
            if t and t.get("state") in ("done", "rejected", "cancelled"):
                break
        check("turn_left via API completes or is safely rejected", any(k and k.endswith(("done", "rejected")) for k in turn_seq), str(turn_seq))
        cmd("camera", view="chase")
        cmd("manual")
        rec = cmd("record", on=False)
        time.sleep(4)
        code, ev = http("/events?n=300")
        kinds = sorted({e.get("code") for e in ev}) if code == 200 else []
        check("GET /events returns the event log", code == 200 and len(ev) > 5, f"{len(ev)} events, kinds={kinds}")
        hud = pg.evaluate("window.__avsim.events().length")
        check("HUD event log populated", hud > 5, f"{hud} entries")
        pg.screenshot(path=str(OUT / "command_test_end.png"))
        b.close()

    recs = sorted((p for p in (ROOT / "recordings").glob("*") if p.name != "events"), key=lambda q: q.stat().st_mtime)[-3:]
    newest = [r for r in recs if r.stat().st_mtime > t_start]
    files = {str(r.relative_to(ROOT)): sorted(f.name for f in r.iterdir()) if r.is_dir() else r.stat().st_size for r in newest}
    check("recording produced files", bool(newest), json.dumps(files))
    res = {"steps": steps, "perf_samples": perf, "recording_files": files, "page_errors": errs[-5:],
           "passed": sum(1 for s in steps if s.get("pass")), "total": len(steps)}
    (OUT / "command_test.json").write_text(json.dumps(res, indent=1))
    import numpy as np
    def med(k): v = [q[k] for q in perf if q.get(k) is not None]; return round(float(np.median(v)), 1) if v else None
    res["perf_median"] = {k: med(k) for k in ("fps", "frameCpuMs", "aiRenderMs", "readMs", "jpegMs", "lidarMs", "yolo_fps", "inference_ms", "rtt", "peds", "cars")}
    res["perf_median"]["gpu_util_pct"] = round(float(np.median([q["gpu"].get("util_pct", 0) for q in perf])), 1) if perf else None
    res["perf_median"]["backend_total_ms"] = round(float(np.median([q["timing"]["backend_total"] for q in perf if q.get("timing")])), 1) if perf else None
    (OUT / "command_test.json").write_text(json.dumps(res, indent=1))
    print("perf (median of 12 x 1 s samples, traffic + pedestrians + recording + AI):", res["perf_median"])
    print(f"passed {res['passed']}/{res['total']}; page errors: {errs[-3:]}")


if __name__ == "__main__":
    main()
