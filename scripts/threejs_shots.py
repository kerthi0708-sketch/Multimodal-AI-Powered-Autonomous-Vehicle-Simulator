"""Screenshots + stats of the Three.js street prototype (headed Edge so the real GPU path is used)."""
import json, subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "reports" / "threejs_t0"

def main(headless=False, quality="med"):
    OUT.mkdir(parents=True, exist_ok=True)
    srv = subprocess.Popen("npx vite preview --port 5180 --strictPort --host 127.0.0.1", cwd=ROOT / "web", shell=True)
    errs, res = [], {}
    try:
        time.sleep(4)
        with sync_playwright() as p:
            b = p.chromium.launch(channel="msedge", headless=headless, args=["--ignore-gpu-blocklist"])
            pg = b.new_page(viewport={"width": 1600, "height": 900})
            pg.on("console", lambda m: m.type == "error" and errs.append(m.text)); pg.on("pageerror", lambda e: errs.append(str(e)))
            pg.goto(f"http://127.0.0.1:5180/three.html?q={quality}"); time.sleep(5)
            pg.screenshot(path=str(OUT / "01_fpv_start.png"))
            pg.keyboard.down("KeyW"); time.sleep(5); pg.keyboard.up("KeyW"); time.sleep(1)
            pg.screenshot(path=str(OUT / "02_fpv_driving.png")); res["driving"] = pg.evaluate("window.__avsim.stats()")
            pg.keyboard.press("KeyC"); pg.keyboard.down("KeyW"); time.sleep(3); pg.keyboard.up("KeyW"); time.sleep(1)
            pg.screenshot(path=str(OUT / "03_chase.png")); res["chase"] = pg.evaluate("window.__avsim.stats()")
            pg.keyboard.press("KeyV"); time.sleep(1.5); pg.screenshot(path=str(OUT / "04_chase_petal_style.png"))
            pg.keyboard.press("KeyV"); pg.keyboard.press("KeyC")
            b.close()
    finally:
        subprocess.run(f"taskkill /PID {srv.pid} /T /F", shell=True, capture_output=True)
    res["console_errors"] = errs
    (OUT / f"shots_stats_{quality}.json").write_text(json.dumps(res, indent=2))
    print(json.dumps(res, indent=2))

if __name__ == "__main__":
    main(headless="--headless" in sys.argv, quality=next((a.split("=")[1] for a in sys.argv if a.startswith("--q=")), "med"))
