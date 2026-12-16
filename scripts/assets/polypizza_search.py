"""Find free, no-login vehicle GLBs on Poly Pizza (CC0 / CC-BY only). Writes a candidate list (JSON).
Usage: .venv\\Scripts\\python scripts\\assets\\polypizza_search.py out.json
"""
import json, re, sys, time, urllib.request

TERMS = ["car", "sedan", "hatchback", "suv", "jeep", "taxi", "bus", "truck", "lorry", "van", "motorcycle",
         "motorbike", "scooter", "tuk tuk", "rickshaw", "auto rickshaw", "pickup"]
UA = {"User-Agent": "Mozilla/5.0 (asset survey)"}

def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30).read().decode("utf-8", "replace")

def field(html, name):
    m = re.search(r'"%s":("?)([^",}]*)\1' % name, html)
    return m.group(2) if m else None

def main(out):
    ids = {}
    for t in TERMS:
        html = get("https://poly.pizza/search/" + urllib.parse.quote(t))
        for mid in re.findall(r'href="/m/([A-Za-z0-9_\-]+)"', html):
            ids.setdefault(mid, set()).add(t)
        time.sleep(0.4)
    rows = []
    for mid, terms in ids.items():
        try:
            h = get("https://poly.pizza/m/" + mid)
        except Exception as e:
            print("skip", mid, e); continue
        lic = field(h, "Licence"); rid = field(h, "ResourceID")
        title = field(h, "Title"); creator = re.search(r'"Creator":\{[^}]*"Username":"([^"]+)"', h)
        tris = field(h, "Tris")
        if not rid or not lic or not (lic.startswith("CC0") or lic.startswith("CC-BY")):
            continue
        rows.append({"id": mid, "title": title, "author": creator.group(1) if creator else None, "license": lic,
                     "tris": int(tris) if tris and tris.isdigit() else None, "terms": sorted(terms),
                     "page": "https://poly.pizza/m/" + mid, "glb": f"https://static.poly.pizza/{rid}.glb"})
        time.sleep(0.3)
    json.dump(rows, open(out, "w"), indent=1)
    print(len(rows), "candidates")
    for r in sorted(rows, key=lambda r: r["terms"][0]):
        print(f"{r['terms'][0]:12s} {r['license']:9s} {str(r['tris']):>7s}  {r['title'][:40]:40s} {r['author']}")

if __name__ == "__main__":
    import urllib.parse
    main(sys.argv[1])
