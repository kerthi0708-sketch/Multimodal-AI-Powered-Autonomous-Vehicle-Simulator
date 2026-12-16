"""Browser smoke test of the game UI against the LIVE simulator (uses installed Microsoft Edge via Playwright).

Starts the gateway, opens the UI, starts a scenario, engages autopilot, takes screenshots of the
driver view, chase view with AI picture-in-picture, pause menu and help; records a short clip.
Run: .venv\\Scripts\\python scripts\\ui_smoke.py [--preset free_drive] [--out reports/phase6_ui]
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--preset", default="free_drive")
    ap.add_argument("--port", type=int, default=8777)
    ap.add_argument("--out", default=str(ROOT / "reports" / "phase6_ui"))
    ap.add_argument("--record", action="store_true")
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    base = f"http://127.0.0.1:{a.port}"
    srv = subprocess.Popen([sys.executable, "-m", "avsim.server", "--port", str(a.port)], cwd=ROOT,
                           env={**os.environ, "PYTHONUTF8": "1"})
    report = {"console_errors": [], "screens": []}
    try:
        for _ in range(120):
            try:
                if httpx.get(f"{base}/api/health", timeout=1).status_code == 200:
                    break
            except httpx.HTTPError:
                time.sleep(0.5)
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser = p.chromium.launch(channel="msedge", headless=True)
            page = browser.new_page(viewport={"width": 1600, "height": 900})
            page.on("console", lambda m: m.type == "error" and report["console_errors"].append(m.text))
            page.on("pageerror", lambda e: report["console_errors"].append(str(e)))
            page.goto(base)
            page.wait_for_selector(".card", timeout=30000)
            page.wait_for_selector(".conn.ok", timeout=30000)
            page.screenshot(path=str(out / "01_start.png"))
            page.click(f".card[data-id='{a.preset}']")
            page.click("button.go")
            page.wait_for_selector(".drive", timeout=240000)
            page.wait_for_selector(".speedo", timeout=60000)
            time.sleep(2)
            page.keyboard.press("Tab")                       # engage autopilot
            time.sleep(8)
            page.screenshot(path=str(out / "02_drive_autopilot.png"))
            report["mode_text"] = page.inner_text(".mode-badge")
            report["perception_text"] = page.inner_text(".perception-card")
            if a.record:
                page.keyboard.press("KeyR")
            time.sleep(6)
            page.screenshot(path=str(out / "03_drive_later.png"))
            page.keyboard.press("KeyC")                      # chase view + AI PiP
            time.sleep(4)
            page.screenshot(path=str(out / "04_chase_pip.png"))
            page.keyboard.press("KeyC")
            if a.record:
                page.keyboard.press("KeyR")
                time.sleep(2)
            page.keyboard.press("Escape")                    # pause
            time.sleep(1)
            page.screenshot(path=str(out / "05_pause.png"))
            page.keyboard.press("Escape")
            # manual driving via keyboard
            page.keyboard.press("Tab")
            page.keyboard.down("KeyW")
            time.sleep(3)
            page.screenshot(path=str(out / "06_manual_throttle.png"))
            page.keyboard.up("KeyW")
            report["final_health"] = httpx.get(f"{base}/api/health", timeout=10).json()
            browser.close()
        report["recordings"] = httpx.get(f"{base}/api/recordings", timeout=10).json()
        httpx.delete(f"{base}/api/session", timeout=60)
    finally:
        srv.terminate()
        srv.wait(timeout=30)
    (out / "ui_smoke.json").write_text(json.dumps(report, indent=2, default=str))
    print(json.dumps({k: v for k, v in report.items() if k != "final_health"}, indent=2, default=str))


if __name__ == "__main__":
    main()
