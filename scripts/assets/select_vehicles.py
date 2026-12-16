"""Copy the selected vehicle GLBs into web/public/assets/vehicles with a manifest and licence/attribution file.
Selection basis: reports/vehicle_assets (contact sheet = visual realism, asset_detection.json = detection)."""
import json, shutil
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "web/public/assets/vehicle_candidates"; DST = ROOT / "web/public/assets/vehicles"
SEL = [  # id, type, target L, W, H (m), tintable body paint, rider
 ("unqqkULtRU", "sedan", 4.30, 1.76, 1.50, True, False),
 ("Cz6yDaUcM9", "sedan", 4.50, 1.77, 1.45, True, False),
 ("x43lOScTpN", "sedan", 4.45, 1.75, 1.50, False, False),   # taxi livery kept
 ("DobtD8JyoW", "hatchback", 4.00, 1.75, 1.45, True, False),
 ("BG0KAhmGDt", "hatchback", 3.80, 1.68, 1.55, True, False),
 ("xsMtZhBkxL", "suv", 4.60, 1.85, 1.75, True, False),
 ("8zk4o6nALW", "suv", 4.70, 1.90, 1.85, False, False),
 ("8-0nFArehjd", "pickup", 5.20, 1.80, 1.80, True, False),
 ("4qjS9tFhsJg", "pickup", 5.30, 1.80, 1.80, True, False),
 ("cXw6oiFtZ8", "truck", 7.20, 2.40, 3.20, True, False),
 ("41Rsh7ds1om", "truck", 6.80, 2.30, 3.00, True, False),
 ("Fy3WI3uXNQ", "truck", 9.50, 2.50, 3.40, True, False),
 ("4CPpvEmrMoF", "bus", 11.0, 2.55, 3.20, True, False),
 ("0lBe-ApqJs4", "motorcycle", 2.00, 0.75, 1.15, True, True),
 ("dse64pqMKAR", "motorcycle", 2.05, 0.75, 1.10, True, True),
 ("blGLclvvdEM", "motorcycle", 1.80, 0.70, 1.15, True, True),
]
def main():
    cands = {c["id"]: c for c in json.loads((SRC / "candidates.json").read_text())}
    DST.mkdir(parents=True, exist_ok=True); man = []; lic = ["# Vehicle model licences", "",
        "All models downloaded from Poly Pizza (https://poly.pizza) without login. CC-BY models require attribution (below).", "",
        "| File | Model | Author | Licence | Source |", "|---|---|---|---|---|"]
    for mid, t, L, W, H, tint, rider in SEL:
        c = cands[mid]; f = f"{t}_{mid}.glb"
        shutil.copyfile(SRC / c["file"], DST / f)
        man.append({"id": mid, "type": t, "file": f, "dims": [L, W, H], "tint": tint, "rider": rider, "yaw": 0,
                    "title": c["title"], "author": c["author"], "license": c["license"], "source": c["page"]})
        lic.append(f"| {f} | {c['title']} | {c['author']} | {c['license']} | {c['page']} |")
    lic += ["", "CC-BY 3.0: https://creativecommons.org/licenses/by/3.0/ · CC0 1.0: https://creativecommons.org/publicdomain/zero/1.0/",
            "Models are rescaled per axis to realistic dimensions and merged for instancing (a modification under CC-BY)."]
    (DST / "manifest.json").write_text(json.dumps(man, indent=1)); (DST / "LICENSES.md").write_text("\n".join(lic) + "\n", encoding="utf-8")
    print(len(man), "models,", sum((DST / m["file"]).stat().st_size for m in man) / 2**20, "MB")
main()
