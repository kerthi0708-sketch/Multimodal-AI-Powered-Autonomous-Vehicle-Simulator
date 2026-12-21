"""Phase 1 browser test: the real page, server and model process, in headless Edge on port 8092 (nothing is saved).

Part A  REAL face model, recorded video of people who are NOT enrolled: the car must stay locked on every path.
Part B  CONSTRUCTED face results (this script only, never the application): the chain after a match, i.e. unlock, one
        engine start, driving, lock, reload. Recognizing a real enrolled driver is the live webcam demonstration.

Usage: <simulator python> scripts/petaledge_e2e.py <folder with insightface's sample t1.jpg> [screenshot folder]"""
import json
import sys
import tempfile
import threading
import time
from concurrent.futures import Future
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import cv2
import httpx
import uvicorn
from playwright.sync_api import sync_playwright

from avsim.petaledge import api, config

PORT, TMP = 8092, Path(tempfile.mkdtemp(prefix="pe_e2e_"))
URL, SHOTS = f"http://127.0.0.1:{PORT}", Path(sys.argv[2]) if len(sys.argv) > 2 else TMP
config.LOCAL = TMP / "local.json"                  # never touch this machine's real driver list
api.PE.cfg["auth"].update(mode="enforce", authorized=[])
api.PE.auth = api.DriverAuth(api.PE.cfg["auth"])
results = []


def check(name, ok, detail=""):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'}  {name}{'  ' + str(detail) if detail != '' else ''}", flush=True)


def make_video() -> Path:
    img, out = cv2.imread(str(Path(sys.argv[1]) / "t1.jpg")), TMP / "cam.mjpeg"
    h, w = img.shape[:2]
    s = min(640 / w, 480 / h)
    with open(out, "wb") as f:
        for k in range(30):                        # full group, then a slow zoom towards the middle
            z = 1 + k / 15
            cw, ch = int(640 / s / z), int(480 / s / z)
            x, y = max(0, (w - cw) // 2), max(0, (h - ch) // 2)
            f.write(cv2.imencode(".jpg", cv2.resize(img[y:y + ch, x:x + cw], (640, 480)))[1].tobytes())
    return out


class ConstructedSidecar:
    """Part B only: returns the face result the test asks for."""
    running, faces = True, []

    def ensure(self, slot, path):
        return api.PE.face

    def submit(self, op, **_):
        f = Future()
        f.set_result({"ok": True, "faces": list(self.faces), "ms": 1.0})
        return f

    def stop(self):
        pass


def main():
    server = uvicorn.Server(uvicorn.Config("avsim.server.app:app", host="127.0.0.1", port=PORT, log_level="warning", ws_max_size=1 << 20))
    threading.Thread(target=server.run, daemon=True).start()
    while not server.started:
        time.sleep(0.05)
    cmd = lambda name, **a: httpx.post(f"{URL}/api/three/command", json={"command": name, "args": a}, timeout=10).status_code
    real = api.PE.sidecar
    with sync_playwright() as p:
        b = p.chromium.launch(channel="msedge", headless=True, args=["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
            f"--use-file-for-fake-video-capture={make_video()}", "--autoplay-policy=no-user-gesture-required", "--use-angle=d3d11"])
        pg = b.new_page(viewport={"width": 1440, "height": 900})
        errors = []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.add_init_script("""window.__eng = []; const pm = MessagePort.prototype.postMessage;
          MessagePort.prototype.postMessage = function (m, ...r) { if (m && ['start', 'run', 'stop'].includes(m.type)) window.__eng.push(m.type); return pm.call(this, m, ...r); };""")
        status = lambda: pg.evaluate("window.__avsim.status()")
        js_cmd = lambda n, a=None: pg.evaluate("([n, a]) => window.__avsim.command(n, a)", [n, a or {}])
        speed = lambda: status()["speed_kmh"]

        print("--- Part A: real face model, people who are not enrolled")
        pg.goto(f"{URL}/three.html?ai=0&q=low&peds=0")
        pg.wait_for_function("window.__avsim !== undefined", timeout=90000)
        check("page opens locked, ignition off, gear P", status()["ignition"] is False and status()["gear"] == "P" and pg.locator(".pe-lock").is_visible())
        pg.locator(".pe-drivers").wait_for(timeout=90000)
        labels = api.PE.face["labels"]
        check("first start lists the identities of the package", pg.locator(".pe-list label").count() == len(labels), len(labels))
        pg.screenshot(path=str(SHOTS / "a_setup.png"))
        pg.locator(".pe-list input").first.check()
        pg.get_by_role("button", name="Save drivers").click()
        seen, observe = [], api.PE.auth.observe
        api.PE.auth.observe = lambda faces, now: (seen.append((faces, observe(faces, now))), seen[-1][1])[1]
        t0 = time.time()
        while len(seen) < 45 and time.time() - t0 < 120:
            pg.wait_for_timeout(100)
        wall = time.time() - t0
        pg.screenshot(path=str(SHOTS / "a_unknown.png"))
        n_faces = sum(len(f) for f, _ in seen)
        best = max((f["similarity"] for fs, _ in seen for f in fs), default=0)
        check("45 frames with strangers analysed, car still locked", len(seen) >= 45 and n_faces >= 45 and not any(u for _, u in seen) and api.PE.auth.locked,
              f"{n_faces} faces, highest similarity {best:.2f}, {len(seen) / wall:.1f} frames/s")
        check("status on screen is a refusal", "good" not in pg.locator(".pe-status").get_attribute("class"), pg.locator(".pe-status").inner_text())
        check("no engine start while locked", "start" not in pg.evaluate("window.__eng"))
        pg.keyboard.press("KeyI")
        check("key I refused", status()["ignition"] is False)
        check("page command refused", js_cmd("ignition", {"on": True})["ok"] is False and js_cmd("autopilot")["ok"] is False and js_cmd("gear", {"position": "D"})["ok"] is False)
        check("HTTP ignition and autopilot answer 403", cmd("ignition", on=True) == 403 and cmd("autopilot") == 403)
        check("stop is never refused by the lock", js_cmd("stop")["ok"] and cmd("stop") != 403)
        pg.evaluate("window.__avsim.scenario('manual', false)")
        pg.keyboard.down("KeyW"); pg.wait_for_timeout(1200); pg.keyboard.up("KeyW")
        check("test hook + accelerator cannot drive a locked car", speed() == 0 and status()["ignition"] is False)
        pid = real.proc.pid
        real.proc.kill(); real.proc.wait(10); n = len(seen)
        t0 = time.time()
        while len(seen) < n + 3 and time.time() - t0 < 60:
            pg.wait_for_timeout(100)
        check("model process crash: car stays locked, process restarts", api.PE.auth.locked and real.running and real.proc.pid != pid and len(seen) >= n + 3)

        print("--- Part B: constructed match (test only), workflow after recognition")
        me, other = labels[0], labels[1]
        stub = ConstructedSidecar()
        face = lambda label, sim: [{"label": label, "best": label, "similarity": sim, "margin": 0.4, "det": 0.9, "box": [.3, .2, .6, .7], "eye_px": 80}]
        api.PE.sidecar = stub
        stub.faces = face(other, 0.9); pg.wait_for_timeout(1500)
        check("enrolled but not authorized person: locked", api.PE.auth.locked and api.PE.auth.status == "not_authorized")
        stub.faces = face(me, 0.40); pg.wait_for_timeout(1500)
        check("low similarity: locked", api.PE.auth.locked and api.PE.auth.status == "low_confidence")
        stub.faces = face(me, 0.66); pg.locator(".pe-panel").wait_for(timeout=10000)
        check("authorized person: unlocked, ignition on by itself, gear P", status()["ignition"] and status()["gear"] == "P")
        check("name and similarity shown", me in pg.locator(".pe-who").inner_text() and "0.66" in pg.locator(".pe-who").inner_text())
        n = len(seen); pg.wait_for_timeout(2500)
        check("engine starts once while the face stays in view", pg.evaluate("window.__eng").count("start") == 1, pg.evaluate("window.__eng"))
        check("webcam is off and no frames are analysed while unlocked", len(seen) <= n + 1 and pg.evaluate("[...document.querySelectorAll('video')].every(v => !v.srcObject)"))
        pg.screenshot(path=str(SHOTS / "b_unlocked.png"))
        pg.evaluate("window.__avsim.resetTraffic && 0"); js_cmd("resume"); pg.keyboard.press("KeyF"); pg.keyboard.down("KeyW"); pg.wait_for_timeout(2500)
        v = speed(); check("drives after unlock", v > 5, f"{v} km/h")
        pg.get_by_role("button", name="Lock car").click(); pg.keyboard.up("KeyW")
        check("lock refused while moving", not api.PE.auth.locked and status()["ignition"])
        pg.keyboard.down("KeyS"); pg.wait_for_function("window.__avsim.status().speed_kmh < 0.5", timeout=15000); pg.keyboard.up("KeyS")
        stub.faces = []; pg.get_by_role("button", name="Lock car").click(); pg.locator(".pe-lock").wait_for(timeout=5000)
        check("lock at standstill: ignition off, gear P", status()["ignition"] is False and status()["gear"] == "P" and api.PE.auth.locked)
        stub.faces = face(me, 0.7); pg.locator(".pe-panel").wait_for(timeout=10000); pg.wait_for_timeout(300)
        check("second unlock gives one more start", pg.evaluate("window.__eng").count("start") == 2)
        stub.faces = []; pg.reload(); pg.wait_for_function("window.__avsim !== undefined", timeout=90000); pg.wait_for_timeout(1500)
        check("page reload locks again", api.PE.auth.locked and status()["ignition"] is False)
        check("no page errors", not errors, errors[:3])
        b.close()
    real.stop()
    server.should_exit = True
    print(json.dumps({"passed": sum(results), "total": len(results)}))
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
