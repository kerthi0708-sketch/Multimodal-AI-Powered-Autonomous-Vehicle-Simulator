"""Native debug viewer (development tool; the product UI is the browser app).

Drive the live MetaDrive simulation with the keyboard in a pygame window.

  W/Up throttle   S/Down brake   A/D or Left/Right steer   Space full brake
  Tab autopilot   C camera       R restart                 P pause   Esc quit

Run: .venv\\Scripts\\python scripts\\debug_viewer.py [--map SCrCX] [--seed 7] [--density 0.2]
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import numpy as np  # noqa: E402
import pygame  # noqa: E402

from avsim.sim.env import SimConfig  # noqa: E402
from avsim.sim.loop import AUTOPILOT, SimLoop  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--map", default="SCrCX")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--density", type=float, default=0.15)
    ap.add_argument("--quality", default="default")
    ap.add_argument("--autopilot", action="store_true", help="engage autopilot at start")
    ap.add_argument("--frames", type=int, default=0, help="exit after N frames (smoke test)")
    a = ap.parse_args()

    loop = SimLoop(SimConfig(map=a.map, seed=a.seed, traffic_density=a.density, quality=a.quality))
    loop.reset()
    if a.autopilot:
        loop.set_mode(AUTOPILOT)
    w, h = loop.cfg.resolution
    pygame.init()
    screen = pygame.display.set_mode((w, h))
    pygame.display.set_caption("AV Sim - debug viewer (virtual simulation)")
    font = pygame.font.SysFont("consolas", 18)
    paused = False
    running = True
    while running:
        for ev in pygame.event.get():
            if ev.type == pygame.QUIT:
                running = False
            elif ev.type == pygame.KEYDOWN:
                if ev.key == pygame.K_ESCAPE:
                    running = False
                elif ev.key == pygame.K_TAB:
                    loop.toggle_autopilot()
                elif ev.key == pygame.K_c:
                    loop.set_view("chase" if loop.view == "fpv" else "fpv")
                elif ev.key == pygame.K_r:
                    loop.reset()
                elif ev.key == pygame.K_p:
                    paused = not paused
                    if not paused:
                        loop.pacer.resync()
        keys = pygame.key.get_pressed()
        loop.driver.state.update(
            throttle=keys[pygame.K_w] or keys[pygame.K_UP], brake=keys[pygame.K_s] or keys[pygame.K_DOWN],
            left=keys[pygame.K_a] or keys[pygame.K_LEFT], right=keys[pygame.K_d] or keys[pygame.K_RIGHT],
            handbrake=keys[pygame.K_SPACE])
        if paused:
            pygame.time.wait(30)
            continue
        t = loop.tick()
        frame = loop.frame()
        surf = pygame.surfarray.make_surface(np.ascontiguousarray(frame[..., ::-1].swapaxes(0, 1)))
        screen.blit(surf, (0, 0))
        e = t["ego"]
        lines = [
            f"{'AUTOPILOT' if t['mode'] == AUTOPILOT else 'MANUAL'}   {t['fps'] or 0:5.1f} FPS   RTF {t['real_time_factor'] or 0:.2f}",
            f"speed {e['speed_kmh']:6.1f} km/h   steer {e['steer_deg']:+6.1f} deg",
            f"throttle {e['throttle']:.2f}   brake {e['brake']:.2f}   front LiDAR {t['lidar']['front_m']} m",
            f"lane {t['lane']['lane_index']}/{t['lane']['lane_count']}  offset {t['lane']['lateral_offset_m']:+.2f} m",
        ]
        if t["status"] == "ended":
            lines.append(f"ENDED: {t['end_reason']}  (R to restart)")
        for i, line in enumerate(lines):
            screen.blit(font.render(line, True, (255, 255, 255), (0, 0, 0)), (10, 10 + 22 * i))
        pygame.display.flip()
        if a.frames and t["frame_id"] >= a.frames:
            pygame.image.save(screen, str(Path(__file__).resolve().parent.parent / "reports" / "phase1_debug_viewer.png"))
            print(f"smoke test ok: {t['frame_id']} frames, {t['fps']} FPS, speed {e['speed_kmh']} km/h, "
                  f"mode {t['mode']}, status {t['status']}")
            running = False
    loop.close()
    pygame.quit()


if __name__ == "__main__":
    main()
