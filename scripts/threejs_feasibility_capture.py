"""Capture staged AI-camera frames + exact visible ground truth from the Three.js street (evaluation only).
Styles: real (procedural realistic fleet), petal (PetalBot stylised cars), concept (Khronos CarConcept, CC-BY-4.0).
Run: .venv\\Scripts\\python scripts\\threejs_feasibility_capture.py [--n 150]
"""
import base64, json, subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "reports" / "threejs_feasibility"

def main(n=150):
    srv = subprocess.Popen("npx vite preview --port 5181 --strictPort --host 127.0.0.1", cwd=ROOT / "web", shell=True)
    try:
        time.sleep(4)
        with sync_playwright() as p:
            b = p.chromium.launch(channel="msedge", headless=False, args=["--ignore-gpu-blocklist"])
            pg = b.new_page(viewport={"width": 1280, "height": 720})
            errs = []; pg.on("pageerror", lambda e: errs.append(str(e)))
            pg.goto("http://127.0.0.1:5181/three.html?q=high&stream=0"); time.sleep(4)
            for style in ("real", "petal", "concept"):
                d = OUT / style; d.mkdir(parents=True, exist_ok=True)
                rows = []
                t0 = time.time()
                for k in range(n):
                    r = pg.evaluate(f"window.__avsim.captureFrame('{style}', {k})")
                    name = f"f{k:04d}.jpg"
                    (d / name).write_bytes(base64.b64decode(r["jpeg"]))
                    rows.append({"file": name, "gt": r["gt"], "meta": r["meta"]})
                (d / "gt.json").write_text(json.dumps(rows))
                print(style, len(rows), "frames", f"{time.time() - t0:.0f}s", "errors", errs[-1:] if errs else 0, flush=True)
            b.close()
    finally:
        subprocess.run(f"taskkill /PID {srv.pid} /T /F", shell=True, capture_output=True)

if __name__ == "__main__":
    main(int(sys.argv[sys.argv.index("--n") + 1]) if "--n" in sys.argv else 150)
