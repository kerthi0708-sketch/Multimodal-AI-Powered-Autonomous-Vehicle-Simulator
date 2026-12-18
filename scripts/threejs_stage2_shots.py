"""Stage 2 (street + cockpit) screenshots and stats, headed Edge on the real GPU."""
import json, subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "reports" / "threejs_stage2"

def main(quality="med"):
    OUT.mkdir(parents=True, exist_ok=True)
    srv = subprocess.Popen("npx vite preview --port 5180 --strictPort --host 127.0.0.1", cwd=ROOT / "web", shell=True)
    errs, res = [], {}
    try:
        time.sleep(4)
        with sync_playwright() as p:
            b = p.chromium.launch(channel="msedge", headless=False, args=["--ignore-gpu-blocklist"])
            pg = b.new_page(viewport={"width": 1600, "height": 900})
            pg.on("console", lambda m: m.type == "error" and errs.append(m.text)); pg.on("pageerror", lambda e: errs.append(str(e)))
            t0 = time.time(); pg.goto(f"http://127.0.0.1:5180/three.html?q={quality}")
            pg.bring_to_front(); pg.wait_for_function("window.__avsim !== undefined", timeout=60000); res["load_s"] = round(time.time() - t0, 2); time.sleep(3)
            shot = lambda n: pg.screenshot(path=str(OUT / n))
            shot("01_fpv_start.png")
            pg.keyboard.down("KeyW"); time.sleep(4); pg.keyboard.up("KeyW"); time.sleep(1.5)
            shot("02_fpv_driving.png"); res["fpv"] = pg.evaluate("window.__avsim.stats()")
            pg.keyboard.press("KeyC"); pg.keyboard.down("KeyW"); time.sleep(2); pg.keyboard.up("KeyW"); time.sleep(1)
            shot("03_chase.png"); res["chase"] = pg.evaluate("window.__avsim.stats()")
            pg.keyboard.press("KeyC")
            views = {"04_street_pedestrian.png": ([60, 1.7, 9.5], [100, 3, 4]), "05_junction.png": ([-22, 6, -18], [0, 0, 0]),
                     "06_street_aerial.png": ([-40, 30, 40], [30, 4, 0])}
            for n, (pp, tg) in views.items():
                pg.evaluate(f"window.__avsim.freeView({pp}, {tg})"); time.sleep(1); shot(n)
            pg.evaluate("window.__avsim.freeView(null)"); time.sleep(0.5)
            res["street_view_stats"] = pg.evaluate("window.__avsim.stats()")
            b.close()
    finally:
        subprocess.run(f"taskkill /PID {srv.pid} /T /F", shell=True, capture_output=True)
    res["console_errors"] = errs
    (OUT / f"stats_{quality}.json").write_text(json.dumps(res, indent=2))
    print(json.dumps(res, indent=2))

if __name__ == "__main__":
    main(next((a.split("=")[1] for a in sys.argv if a.startswith("--q=")), "med"))
