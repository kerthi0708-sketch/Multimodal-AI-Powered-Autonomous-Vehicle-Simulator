"""Asset review: renders the traffic fleet models parked in a row (front and rear 3/4 views)."""
import json, subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "reports" / "vehicle_assets" / "showroom"

def main(group=5):
    OUT.mkdir(parents=True, exist_ok=True)
    srv = subprocess.Popen("npx vite preview --port 5181 --strictPort --host 127.0.0.1", cwd=ROOT / "web", shell=True)
    errs, res = [], {}
    try:
        time.sleep(4)
        with sync_playwright() as p:
            b = p.chromium.launch(channel="msedge", headless=False, args=["--ignore-gpu-blocklist"])
            pg = b.new_page(viewport={"width": 1600, "height": 900})
            pg.on("console", lambda m: m.type == "error" and errs.append(m.text)); pg.on("pageerror", lambda e: errs.append(str(e)))
            pg.goto("http://127.0.0.1:5181/three.html?q=med"); time.sleep(5)
            n = pg.evaluate("window.__avsim.modelCount()")
            for k in range(0, n, group):
                for name, ang in (("front", 0.6), ("rear", -0.6)):
                    keys = pg.evaluate(f"window.__avsim.showroom({k}, {group}, {ang})"); time.sleep(0.8)
                    f = OUT / f"group{k // group}_{name}.png"; pg.screenshot(path=str(f)); res[f.name] = keys
            b.close()
    finally:
        subprocess.run(f"taskkill /PID {srv.pid} /T /F", shell=True, capture_output=True)
    res["console_errors"] = errs
    print(json.dumps(res, indent=2))

if __name__ == "__main__":
    main(int(sys.argv[1]) if len(sys.argv) > 1 else 5)
