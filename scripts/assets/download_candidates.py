"""Download shortlisted Poly Pizza GLBs (no login) with their licence metadata into an isolated folder."""
import json, sys, urllib.request
from pathlib import Path
SHORT = {  # type: [poly.pizza ids]
 "sedan": ["5zUWP5UsLg-", "4b80hRVxqvv", "unqqkULtRU", "Cz6yDaUcM9", "HQ0hvRM2XR", "75h3mi6uHuC"],
 "hatchback": ["BG0KAhmGDt", "7h-gfgCLPVO", "e9mZ3KfkO6l"],
 "suv": ["8zk4o6nALW", "xsMtZhBkxL", "AcSdGGrgYP"],
 "taxi": ["cgbyoqkeKFC", "x43lOScTpN", "0E4xSZb9kgj"],
 "truck": ["5MkVP7YFca", "fbDxapxkwY9", "qn4grQgHm8", "8-0nFArehjd"],
 "bus": ["6DwWBry79EW", "9Rj7a89ypPQ", "fFCCghvRImG", "4CPpvEmrMoF"],
 "motorcycle": ["eHdEFPwUfCt", "9RqkkBOPNtd", "fPLXByG4Vx5", "3vLV1QtLFP"],
 "auto_rickshaw": ["6jsXF2JOqfp", "dKcQfM_1RJw"],
}
def main(cands, out):
    rows = {r["id"]: r for r in json.load(open(cands))}
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    manifest = []
    for t, ids in SHORT.items():
        for i in ids:
            r = rows.get(i)
            if not r: print("missing", i); continue
            f = out / f"{t}__{i}.glb"
            if not f.exists():
                data = urllib.request.urlopen(urllib.request.Request(r["glb"], headers={"User-Agent": "Mozilla/5.0"}), timeout=60).read()
                if data[:4] != b"glTF": print("not glb", i); continue
                f.write_bytes(data)
            manifest.append({**r, "type": t, "file": f.name, "bytes": f.stat().st_size})
            print(f"{t:13s} {r['license']:9s} {r['tris']:>6} {f.stat().st_size/1024:7.0f} KB  {r['title'][:30]:30s} {r['author']}")
    (out / "candidates.json").write_text(json.dumps(manifest, indent=1))
if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
