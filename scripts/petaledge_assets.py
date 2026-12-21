"""Copies PetalEdge's self-hosted MediaPipe 0.10.35 files (Apache-2.0) into web/public/mediapipe/0.10.35, checking each
against PetalEdge's SHA256SUMS. Nothing is downloaded: the hand package names this exact version and hand_landmarker.task.

  python scripts/petaledge_assets.py [path to PetalEdge's app/public/mediapipe/0.10.35]"""
from __future__ import annotations

import hashlib
import shutil
import sys
from pathlib import Path

DEFAULT = Path(r"C:/Users/Admin/Documents/Projects/edge.petalsautomation-dev/app/public/mediapipe/0.10.35")
NEEDED = ["vision_bundle.mjs", "wasm/vision_wasm_internal.js", "wasm/vision_wasm_internal.wasm",
          "wasm/vision_wasm_nosimd_internal.js", "wasm/vision_wasm_nosimd_internal.wasm", "models/hand_landmarker.task"]
DEST = Path(__file__).resolve().parents[1] / "web" / "public" / "mediapipe" / "0.10.35"


def sha256(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def main() -> int:
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT
    sums = {line.split()[1].lstrip("*"): line.split()[0] for line in (src / "SHA256SUMS").read_text().splitlines() if line.strip()}
    for rel in NEEDED:
        want = sums.get(rel)
        if want is None or sha256(src / rel) != want:
            print(f"FAIL: {rel} is missing from SHA256SUMS or does not match it")
            return 1
        out = DEST / rel
        if out.exists() and sha256(out) == want:
            continue
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src / rel, out)
        if sha256(out) != want:
            print(f"FAIL: copy of {rel} does not match")
            return 1
    (DEST / "SHA256SUMS").write_text("".join(f"{sums[r]} *{r}\n" for r in NEEDED))
    (DEST / "README.txt").write_text(
        "MediaPipe Tasks Vision 0.10.35 (npm @mediapipe/tasks-vision, Apache-2.0) and hand_landmarker.task (float16/1),\n"
        "copied unmodified from PetalEdge app/public/mediapipe/0.10.35 by scripts/petaledge_assets.py (checked against\n"
        "PetalEdge's SHA256SUMS). Licence: https://www.apache.org/licenses/LICENSE-2.0\n")
    print(f"MediaPipe files ready in {DEST} ({len(NEEDED)} files, all checksums match)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
