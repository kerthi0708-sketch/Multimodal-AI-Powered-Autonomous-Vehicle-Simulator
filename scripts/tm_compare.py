"""Compare ACES, AgX and Neutral tone mapping across day/dusk/night and assert live exposure parity.

Also records post-processing cost & FPS across q=low, q=med, q=high.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import urlopen

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent


def wait_server(url: str, timeout: float = 35.0) -> bool:
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        try:
            with urlopen(url, timeout=2) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.4)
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
    raise RuntimeError("No Chromium/Edge browser available")


def main():
    port = 8101
    out = ROOT / "reports" / "indian_traffic" / "realism_v2"
    out.mkdir(parents=True, exist_ok=True)
    shots = out / "tm_shots"
    shots.mkdir(exist_ok=True)

    env = {**os.environ, "AVSIM_PETALEDGE_AUTH": "off"}
    srv = subprocess.Popen(
        [sys.executable, "-m", "avsim.server", "--port", str(port)],
        cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    report: dict = {"exposure_checks": [], "presets": {}, "console_errors": []}
    try:
        if not wait_server(f"http://127.0.0.1:{port}/three.html", 40):
            raise RuntimeError("Server did not start")
        with sync_playwright() as p:
            b = launch_browser(p)

            # 1. Tone-mapping comparison & exposure parity at q=med
            ctx = b.new_context(viewport={"width": 1920, "height": 1080})
            pg = ctx.new_page()
            pg.on("console", lambda m: m.type == "error" and report["console_errors"].append(m.text))
            pg.on("pageerror", lambda e: report["console_errors"].append(str(e)))
            pg.goto(f"http://127.0.0.1:{port}/three.html?q=med&input=0", wait_until="commit")
            for _ in range(90):
                if pg.evaluate("() => Boolean(window.__avsim && window.__avsim.exposureCheck)"):
                    break
                time.sleep(0.5)
            time.sleep(3.5)

            pg.evaluate("() => { window.__avsim.aerial(false); window.__avsim.freeView([38, 18, 38], [0, 1, 0]); }")
            for tm in ("aces", "agx", "neutral"):
                for label, hour in (("day", 13.0), ("dusk", 18.2), ("night", 21.5)):
                    pg.evaluate("([t, h]) => { window.__avsim.setToneMapping(t); window.__avsim.time(h); }", [tm, hour])
                    time.sleep(1.3)
                    ec = pg.evaluate("() => window.__avsim.exposureCheck()")
                    assert ec["match"], f"Exposure mismatch for {tm} @ {label}: {ec}"
                    report["exposure_checks"].append({"tm": tm, "time": label, "hour": hour, **ec})
                    pg.screenshot(path=str(shots / f"{tm}_{label}.png"))

            # Close-up driver view with clearcoat/normal/post check
            pg.evaluate("() => { window.__avsim.setToneMapping('agx'); window.__avsim.time(13.0); window.__avsim.freeView(null); window.__avsim.setView('fpv'); }")
            time.sleep(1.2)
            pg.screenshot(path=str(shots / "agx_day_driver.png"))
            pg.evaluate("() => { window.__avsim.setRain(true); window.__avsim.time(18.2); }")
            time.sleep(2.5)
            pg.screenshot(path=str(shots / "agx_dusk_rain_driver.png"))
            report["presets"]["med"] = pg.evaluate("() => window.__avsim.stats()")
            ctx.close()

            # 2. Quick FPS & post-cost check on low and high presets
            for q in ("low", "high"):
                ctx2 = b.new_context(viewport={"width": 1920, "height": 1080})
                pg2 = ctx2.new_page()
                pg2.goto(f"http://127.0.0.1:{port}/three.html?q={q}&input=0", wait_until="commit")
                for _ in range(90):
                    if pg2.evaluate("() => Boolean(window.__avsim && window.__avsim.stats)"):
                        break
                    time.sleep(0.5)
                time.sleep(4.0)
                st = pg2.evaluate("() => window.__avsim.stats()")
                report["presets"][q] = st
                if q == "high":
                    pg2.evaluate("() => { window.__avsim.time(21.5); window.__avsim.freeView([38, 18, 38], [0, 1, 0]); }")
                    time.sleep(1.4)
                    pg2.screenshot(path=str(shots / "high_night_junction.png"))
                ctx2.close()

            b.close()
    finally:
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
