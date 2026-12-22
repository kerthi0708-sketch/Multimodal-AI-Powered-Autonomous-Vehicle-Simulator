"""Checks the model and asset files. Fails only when one the simulator cannot start without is missing or damaged."""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from avsim.petaledge import config  # noqa: E402

MEDIAPIPE = ROOT / "web" / "public" / "mediapipe" / "0.10.35"


def mediapipe_ok() -> bool:
    try:
        lines = (MEDIAPIPE / "SHA256SUMS").read_text().split("\n")
        sums = [line.split() for line in lines if line.strip()]
        return bool(sums) and all(hashlib.sha256((MEDIAPIPE / n.lstrip("*")).read_bytes()).hexdigest() == h for h, n in sums)
    except (OSError, ValueError):
        return False


def main() -> int:
    bad = []
    if not (ROOT / "models" / "yolo26s_coco.pt").is_file():
        bad.append("models/yolo26s_coco.pt")
    if not mediapipe_ok():
        bad.append("web/public/mediapipe/")
    if bad:
        print("Missing or damaged files (restore them with: git restore " + " ".join(bad) + ")")
        return 1
    optional = {"models/best.pt (MetaDrive view and ?model=best)": ROOT / "models" / "best.pt",
                **{f"PetalEdge {k} model": Path(v) for k, v in config.load()["models"].items()}}
    for name, path in optional.items():
        if not path.is_file():
            print(f"  not installed (optional): {name}")
    if config.load()["auth"]["mode"] == "off":
        print("  Face lock is off: the car starts unlocked.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
