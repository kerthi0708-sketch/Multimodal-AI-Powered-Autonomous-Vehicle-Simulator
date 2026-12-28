"""Benchmark, screenshots, video and soak verifier for the Three.js Indian city traffic simulator.

Usage:
  .venv\\Scripts\\python scripts\\indian_traffic_bench.py --phase phase0 --port 8092 [--with-ai] [--video] [--soak 600]
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import urlopen

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
FFMPEG = "ffmpeg"


def wait_server(url: str, timeout: float = 30.0) -> bool:
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        try:
            with urlopen(url, timeout=2) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.5)
    return False


def launch_browser(p):
    args = [
        "--ignore-gpu-blocklist",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-background-timer-throttling",
        "--disable-features=CalculateNativeWinOcclusion",
        "--headless=new",
        "--use-angle=d3d11",
    ]
    for ch in ("msedge", "chrome", None):
        try:
            kw = {"headless": True, "args": args}
            if ch:
                kw["channel"] = ch
            return p.chromium.launch(**kw)
        except Exception:
            continue
    raise RuntimeError("No Chromium/Edge browser available for Playwright")


def count_vehicles_within(pg, dist_m: float = 100.0) -> dict:
    return pg.evaluate(
        """(d) => {
            const av = window.__avsim;
            if (av.trafficStats) return av.trafficStats(d);
            return { within: null, total: av.stats().trafficCount };
        }""",
        dist_m,
    )


def wait_ready(pg, timeout: float = 40.0):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        ok = pg.evaluate("() => Boolean(window.__avsim && window.__avsim.stats)")
        if ok:
            time.sleep(2.5)
            return
        time.sleep(0.4)
    raise TimeoutError("window.__avsim did not become ready")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--phase", default="phase0")
    ap.add_argument("--port", type=int, default=8092)
    ap.add_argument("--q", default="med")
    ap.add_argument("--video", action="store_true")
    ap.add_argument("--video-s", type=int, default=60)
    ap.add_argument("--soak", type=int, default=0)
    ap.add_argument("--rain", action="store_true", help="Also capture rain/wet road screenshots")
    ap.add_argument("--static", action="store_true", help="Serve web/dist directly via http.server (no AI perception)")
    args = ap.parse_args()

    out = ROOT / "reports" / "indian_traffic" / args.phase
    out.mkdir(parents=True, exist_ok=True)
    shots = out / "shots"
    shots.mkdir(exist_ok=True)

    env = {**os.environ, "AVSIM_PORT": str(args.port), "AVSIM_PETALEDGE_AUTH": "off"}
    if args.static:
        srv = subprocess.Popen(
            [sys.executable, "-m", "http.server", str(args.port), "--bind", "127.0.0.1"],
            cwd=ROOT / "web" / "dist",
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        base_url = f"http://127.0.0.1:{args.port}/three.html?q={args.q}&ai=0&input=0"
    else:
        srv = subprocess.Popen(
            [sys.executable, "-m", "avsim.server", "--port", str(args.port)],
            cwd=ROOT,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        base_url = f"http://127.0.0.1:{args.port}/three.html?q={args.q}&input=0"

    errors: list[str] = []
    report: dict = {"phase": args.phase, "quality": args.q, "with_ai": not args.static}
    try:
        print(f"[{args.phase}] Starting server on :{args.port} (static={args.static})...", flush=True)
        if not wait_server(f"http://127.0.0.1:{args.port}/three.html", 40):
            raise RuntimeError("Server did not start in time")
        print(f"[{args.phase}] Server ready, launching browser...", flush=True)

        with sync_playwright() as p:
            b = launch_browser(p)
            print(f"[{args.phase}] Browser launched, opening {base_url}", flush=True)
            ctx_kw = {"viewport": {"width": 1920, "height": 1080}}
            if args.video:
                vid_tmp = out / "vid_tmp"
                vid_tmp.mkdir(exist_ok=True)
                ctx_kw["record_video_dir"] = str(vid_tmp)
                ctx_kw["record_video_size"] = {"width": 1280, "height": 720}
            ctx = b.new_context(**ctx_kw)
            pg = ctx.new_page()
            pg.on("console", lambda m: m.type == "error" and errors.append(m.text))
            pg.on("pageerror", lambda e: errors.append(str(e)))

            pg.goto(base_url, wait_until="commit")
            wait_ready(pg, 60)

            # Warm up (let AI load if enabled)
            if not args.static:
                for _ in range(30):
                    st = pg.evaluate("() => window.__avsim.ai().state")
                    if st == "ready":
                        break
                    time.sleep(1.0)
            time.sleep(4.0)

            # Collect baseline driving metrics on Marina Avenue (main arterial)
            pg.evaluate("() => window.__avsim.time(13.0)")
            pg.evaluate("() => window.__avsim.setView('fpv')")
            pg.evaluate("() => window.__avsim.freeView(null)")
            pg.evaluate("() => { window.__avsim.keys.KeyW = true; }")
            time.sleep(4.0)
            pg.evaluate("() => { window.__avsim.keys.KeyW = false; }")
            time.sleep(2.0)

            stats = pg.evaluate("() => window.__avsim.stats()")
            ai = pg.evaluate("() => window.__avsim.ai()")
            near = count_vehicles_within(pg, 100.0)
            report["stats"] = stats
            report["ai_state"] = ai.get("state")
            report["perception_fps"] = (ai.get("latest") or {}).get("perception", {}).get("fps")
            report["perception_ms"] = (ai.get("latest") or {}).get("perception", {}).get("inference_ms")
            report["ai_sent"] = ai.get("sent")
            report["ai_recv"] = ai.get("recv")
            report["ai_rtt_ms"] = ai.get("rtt")
            report["vehicles_100m"] = near

            # Screenshots across views & times of day
            def snap(name: str, setup_js: str, wait_s: float = 1.2):
                pg.evaluate(setup_js)
                time.sleep(wait_s)
                pg.screenshot(path=str(shots / f"{name}.png"))

            # Day (13:00)
            snap("day_driver", "() => { window.__avsim.time(13.0); window.__avsim.aerial(false); window.__avsim.freeView(null); window.__avsim.setView('fpv'); }")
            snap("day_chase", "() => { window.__avsim.time(13.0); window.__avsim.aerial(false); window.__avsim.freeView(null); window.__avsim.setView('chase'); }")
            snap("day_junction", "() => { window.__avsim.time(13.0); window.__avsim.aerial(false); window.__avsim.freeView([38, 18, 38], [0, 1, 0]); }")
            snap("day_aerial", "() => { window.__avsim.time(13.0); window.__avsim.aerial(true); window.__avsim.freeView([0, 260, 180], [0, 0, 0]); }", 1.5)

            # Dusk (18.2)
            snap("dusk_driver", "() => { window.__avsim.time(18.2); window.__avsim.aerial(false); window.__avsim.freeView(null); window.__avsim.setView('fpv'); }")
            snap("dusk_junction", "() => { window.__avsim.time(18.2); window.__avsim.aerial(false); window.__avsim.freeView([38, 18, 38], [0, 1, 0]); }")

            # Night (21.5)
            snap("night_driver", "() => { window.__avsim.time(21.5); window.__avsim.aerial(false); window.__avsim.freeView(null); window.__avsim.setView('fpv'); }")
            snap("night_chase", "() => { window.__avsim.time(21.5); window.__avsim.aerial(false); window.__avsim.freeView(null); window.__avsim.setView('chase'); }")
            snap("night_junction", "() => { window.__avsim.time(21.5); window.__avsim.aerial(false); window.__avsim.freeView([38, 18, 38], [0, 1, 0]); }")

            if args.rain:
                snap("rain_driver", "() => { window.__avsim.setRain && window.__avsim.setRain(true); window.__avsim.time(18.2); window.__avsim.aerial(false); window.__avsim.freeView(null); window.__avsim.setView('fpv'); }", 2.5)
                snap("rain_night_junction", "() => { window.__avsim.time(21.5); window.__avsim.freeView([38, 18, 38], [0, 1, 0]); }", 2.0)
                pg.evaluate("() => window.__avsim.setRain && window.__avsim.setRain(false)")

            # Optional 60s video sweep
            if args.video:
                seg = max(4.0, args.video_s / 6.0)
                pg.evaluate("() => { window.__avsim.time(13.0); window.__avsim.aerial(false); window.__avsim.freeView(null); window.__avsim.setView('fpv'); window.__avsim.keys.KeyW = true; }")
                time.sleep(seg)
                pg.evaluate("() => { window.__avsim.setView('chase'); }")
                time.sleep(seg)
                pg.evaluate("() => { window.__avsim.keys.KeyW = false; window.__avsim.freeView([38, 18, 38], [0, 1, 0]); }")
                time.sleep(seg)
                pg.evaluate("() => { window.__avsim.time(18.2); window.__avsim.freeView(null); window.__avsim.setView('chase'); window.__avsim.keys.KeyW = true; }")
                time.sleep(seg)
                pg.evaluate("() => { window.__avsim.time(21.5); window.__avsim.setView('fpv'); }")
                time.sleep(seg)
                pg.evaluate("() => { window.__avsim.keys.KeyW = false; window.__avsim.freeView([38, 18, 38], [0, 1, 0]); }")
                time.sleep(seg)

            # Optional soak test
            if args.soak > 0:
                pg.evaluate("() => { window.__avsim.time(13.0); window.__avsim.aerial(false); window.__avsim.freeView(null); window.__avsim.setView('chase'); }")
                t0 = time.monotonic()
                samples = []
                while time.monotonic() - t0 < args.soak:
                    time.sleep(5.0)
                    s = pg.evaluate("() => window.__avsim.trafficStats ? window.__avsim.trafficStats(100) : null")
                    st = pg.evaluate("() => window.__avsim.stats()")
                    samples.append({"t": round(time.monotonic() - t0, 1), "fps": round(st["fps"], 1), "traffic": s})
                report["soak_samples"] = samples

            vid_path = pg.video.path() if args.video and pg.video else None
            ctx.close()
            b.close()

            if vid_path and Path(vid_path).exists():
                mp4 = out / f"{args.phase}_tour.mp4"
                subprocess.run([FFMPEG, "-y", "-i", str(vid_path), "-c:v", "libx264", "-preset", "fast", "-crf", "26", "-pix_fmt", "yuv420p", str(mp4)],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if mp4.exists():
                    report["video"] = str(mp4)
    finally:
        report["console_errors"] = errors
        (out / "metrics.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        try:
            srv.terminate()
            srv.wait(timeout=5)
        except Exception:
            try:
                srv.kill()
            except Exception:
                pass

    print(json.dumps(report, indent=2), flush=True)


if __name__ == "__main__":
    main()
