"""Run the vehicle asset lab: contact sheet + staged detection frames per candidate GLB."""
import base64, json, subprocess, sys, time
from pathlib import Path
import cv2, numpy as np
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "reports" / "vehicle_assets"

def main(frames=12):
    OUT.mkdir(parents=True, exist_ok=True)
    srv = subprocess.Popen("npx vite preview --port 5182 --strictPort --host 127.0.0.1", cwd=ROOT / "web", shell=True)
    try:
        time.sleep(4)
        with sync_playwright() as p:
            b = p.chromium.launch(channel="msedge", headless=False, args=["--ignore-gpu-blocklist"])
            pg = b.new_page(viewport={"width": 960, "height": 540}); errs = []
            pg.on("pageerror", lambda e: errs.append(str(e)))
            pg.goto("http://127.0.0.1:5182/lab.html"); time.sleep(3)
            cands = pg.evaluate("window.__lab.init()")
            tiles, meta = [], []
            for c in cands:
                s = pg.evaluate(f"window.__lab.sheet({c['i']})")
                img = cv2.imdecode(np.frombuffer(base64.b64decode(s["jpeg"]), np.uint8), 1)
                img = cv2.resize(img, (320, 180)); cv2.rectangle(img, (0, 0), (320, 22), (0, 0, 0), -1)
                cv2.putText(img, f"{c['i']} {c['type']} {c['title'][:18]}", (4, 15), 0, 0.45, (255, 255, 255), 1)
                tiles.append(img); meta.append({**c, **{k: s[k] for k in ("dims", "parts", "body")}})
                d = OUT / "frames" / f"{c['i']:02d}"; d.mkdir(parents=True, exist_ok=True); rows = []
                for k in range(frames):
                    r = pg.evaluate(f"window.__lab.capture({c['i']}, {k})")
                    (d / f"f{k:02d}.jpg").write_bytes(base64.b64decode(r["jpeg"])); rows.append({"file": f"f{k:02d}.jpg", "gt": r["gt"]})
                (d / "gt.json").write_text(json.dumps(rows))
                print(c["i"], c["type"], c["title"], "done", errs[-1:] if errs else "", flush=True)
            while len(tiles) % 6: tiles.append(np.zeros_like(tiles[0]))
            sheet = np.vstack([np.hstack(tiles[r:r + 6]) for r in range(0, len(tiles), 6)])
            cv2.imwrite(str(OUT / "contact_sheet.jpg"), sheet, [cv2.IMWRITE_JPEG_QUALITY, 88])
            (OUT / "lab_meta.json").write_text(json.dumps(meta, indent=1))
            b.close()
    finally:
        subprocess.run(f"taskkill /PID {srv.pid} /T /F", shell=True, capture_output=True)

if __name__ == "__main__":
    main()
