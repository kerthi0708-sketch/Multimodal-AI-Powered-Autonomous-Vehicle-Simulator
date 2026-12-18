"""Capture staged AI-camera frames + exact visible ground truth from the Three.js street (evaluation only).
Layouts use the in-traffic GLB fleet on the current street (stage 2 graphics); ground truth comes from a
flat-colour ID pass and is used for SCORING ONLY.
Run: .venv\\Scripts\\python scripts\\threejs_feasibility_capture.py [--n 200] [--out reports/threejs_stage3/frames]
"""
import base64, json, subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent


def arg(name, default):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default


def main(n: int, out: Path):
    srv = subprocess.Popen("npx vite preview --port 5181 --strictPort --host 127.0.0.1", cwd=ROOT / "web", shell=True)
    try:
        time.sleep(4)
        with sync_playwright() as p:
            b = p.chromium.launch(channel="msedge", headless=False, args=["--ignore-gpu-blocklist"])
            pg = b.new_page(viewport={"width": 1280, "height": 720})
            errs = []; pg.on("pageerror", lambda e: errs.append(str(e)))
            pg.goto("http://127.0.0.1:5181/three.html?q=high&ai=0")
            pg.wait_for_function("window.__avsim !== undefined", timeout=60000)
            pg.bring_to_front(); time.sleep(2)
            out.mkdir(parents=True, exist_ok=True)
            rows, t0 = [], time.time()
            for k in range(n):
                r = pg.evaluate(f"window.__avsim.captureFrame({k})")
                name = f"f{k:04d}.jpg"
                (out / name).write_bytes(base64.b64decode(r["jpeg"]))
                rows.append({"file": name, "gt": r["gt"], "meta": r["meta"]})
            (out / "gt.json").write_text(json.dumps(rows))
            print(len(rows), "frames", f"{time.time() - t0:.0f}s", "errors", errs[-1:] if errs else 0, flush=True)
            b.close()
    finally:
        subprocess.run(f"taskkill /PID {srv.pid} /T /F", shell=True, capture_output=True)


if __name__ == "__main__":
    main(int(arg("--n", 200)), ROOT / arg("--out", "reports/threejs_stage3/frames"))
