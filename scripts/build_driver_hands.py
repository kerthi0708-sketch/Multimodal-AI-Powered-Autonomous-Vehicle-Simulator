"""Builds web/public/assets/cockpit/driver_hands.glb from the CC0 MakeHuman base mesh, rig and skin textures.

  python scripts/build_driver_hands.py <mh_dir> <skin_light.png> <skin_dark.png>

mh_dir holds base.obj, default.mhskel, default_weights.mhw and caucasian-male-young.target.
Steps: adult male target -> left arm + hand -> one Catmull-Clark level -> shirt sleeve from the same surface ->
anatomical joint frames (local +Y along the bone, +X = flexion towards the palm) -> finger poses solved against the
steering-wheel rim (contact without penetration) -> mirrored right arm -> GLB with the poses in asset.extras.
"""
import io, json, os, struct, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter
from scipy.optimize import least_squares

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "web/public/assets/cockpit/driver_hands.glb"
MH = Path(sys.argv[1])
RIM_R, TUBE = 0.178, 0.0172                       # steering wheel: ring radius, rim section radius (cabin/wheel.ts)
KNOB = 0.026                                      # shifter knob radius

# ---------------------------------------------------------------- source mesh
V, VT, FV, FT, grp = [], [], [], [], None
for l in open(MH / "base.obj"):
    p = l.split()
    if not p: continue
    if p[0] == "g": grp = p[1]
    elif p[0] == "v": V.append([float(q) for q in p[1:4]])
    elif p[0] == "vt": VT.append([float(q) for q in p[1:3]])
    elif p[0] == "f" and grp == "body":
        a = [q.split("/") for q in p[1:]]; FV.append([int(q[0]) - 1 for q in a]); FT.append([int(q[1]) - 1 for q in a])
V, VT, FV, FT = np.array(V), np.array(VT), np.array(FV), np.array(FT)
for l in open(MH / "caucasian-male-young.target"):
    p = l.split()
    if len(p) == 4 and not l.startswith("#"): V[int(p[0])] += [float(q) for q in p[1:]]
V *= 0.1                                          # decimetres -> metres
skel = json.load(open(MH / "default.mhskel")); wts = json.load(open(MH / "default_weights.mhw"))["weights"]
jpos = lambda n: V[skel["joints"][n]].mean(0)
head = lambda b: jpos(skel["bones"][b + ".L"]["head"]); tail = lambda b: jpos(skel["bones"][b + ".L"]["tail"])

# ---------------------------------------------------------------- joints (left arm)
FING = [f"finger{i}-{k}" for i in range(1, 6) for k in (1, 2, 3)]
J = ["upperarm", "lowerarm01", "lowerarm02", "wrist"] + [f"metacarpal{i}" for i in range(1, 5)] + FING
PAR = {"upperarm": None, "lowerarm01": "upperarm", "lowerarm02": "lowerarm01", "wrist": "lowerarm02"}
for i in range(1, 5): PAR[f"metacarpal{i}"] = "wrist"
for i in range(1, 6):
    PAR[f"finger{i}-1"] = "wrist" if i == 1 else f"metacarpal{i-1}"
    PAR[f"finger{i}-2"] = f"finger{i}-1"; PAR[f"finger{i}-3"] = f"finger{i}-2"
ji = {n: i for i, n in enumerate(J)}
HEAD = {n: head("upperarm01" if n == "upperarm" else n) for n in J}; TAIL = {n: tail("upperarm02" if n == "upperarm" else n) for n in J}
nrm = lambda a: a / np.linalg.norm(a)
mcp = np.array([HEAD[f"finger{i}-1"] for i in range(2, 6)])
across = nrm(mcp[0] - mcp[3])                                  # little -> index
fdir = nrm(mcp.mean(0) - HEAD["wrist"])
tips = np.array([TAIL[f"finger{i}-3"] for i in range(2, 6)])
palm = nrm(np.cross(across, fdir)); palm *= np.sign(np.dot(palm, (tips - mcp).mean(0) - fdir * np.dot((tips - mcp).mean(0), fdir)))
def frame(n):
    y = nrm(TAIL[n] - HEAD[n])
    if n.startswith("finger1"):                                # thumb flexes across the palm, about 45 deg to it
        want = nrm(palm * 0.62 - across * 0.78)
    else: want = palm
    x = np.cross(y, want); x = nrm(x)                          # +X rotation carries +Y towards `want`
    return np.stack([x, y, np.cross(x, y)], 1)
BIND = np.zeros((len(J), 4, 4))
for n in J: BIND[ji[n]] = np.eye(4); BIND[ji[n], :3, :3] = frame(n); BIND[ji[n], :3, 3] = HEAD[n]
IBIND = np.linalg.inv(BIND)
LOCAL = np.stack([BIND[i] if PAR[n] is None else IBIND[ji[PAR[n]]] @ BIND[i] for i, n in enumerate(J)])

# ---------------------------------------------------------------- arm surface + weights
W = np.zeros((len(V), len(J)))
src = {"upperarm": ["upperarm01", "upperarm02"]}
for n in J:
    for s in src.get(n, [n]):
        for vi, w in wts.get(s + ".L", []): W[vi, ji[n]] += w
keep = (W.sum(1) > 0.5)[FV].all(1)
FV, FT = FV[keep], FT[keep]
used, inv = np.unique(FV, return_inverse=True); FV = inv.reshape(-1, 4); V0, W0 = V[used], W[used]
W0 /= W0.sum(1, keepdims=True)
usedt, inv = np.unique(FT, return_inverse=True); FT = inv.reshape(-1, 4); UV = VT[usedt]

def subdivide(P, F, uv, Ft):
    """one Catmull-Clark level; P may carry any per-vertex channels (position + weights), uv is interpolated linearly"""
    n, m = len(P), len(F); fp = P[F].mean(1)
    e = np.sort(np.stack([F, np.roll(F, -1, 1)], 2).reshape(-1, 2), 1)
    ue, ei, cnt = np.unique(e, axis=0, return_inverse=True, return_counts=True); ei = ei.reshape(-1)
    ep = P[ue].mean(1); acc = np.zeros_like(ep); np.add.at(acc, ei, np.repeat(fp, 4, 0))
    inner = cnt == 2; ep2 = ep.copy(); ep2[inner] = (P[ue[inner]].sum(1) + acc[inner]) / 4
    Q = np.zeros_like(P); R = np.zeros_like(P); k = np.zeros(n); b = np.zeros(n, bool); b[ue[~inner].ravel()] = True
    np.add.at(Q, F.ravel(), np.repeat(fp, 4, 0)); kf = np.bincount(F.ravel(), minlength=n)
    for c in (0, 1): np.add.at(R, ue[:, c], ep); np.add.at(k, ue[:, c], 1)
    k = np.maximum(k, 1); np_ = (Q / np.maximum(kf, 1)[:, None] + 2 * R / k[:, None] + (k[:, None] - 3) * P) / k[:, None]
    np_[b] = P[b]
    ei = ei.reshape(m, 4); I = np.arange(m)
    nf = np.concatenate([np.stack([F[:, c], n + ei[:, c], n + len(ue) + I, n + ei[:, (c + 3) % 4]], 1) for c in range(4)])
    fu = uv[Ft]; eu = (fu + np.roll(fu, -1, 1)) / 2; cu = fu.mean(1)
    nuv = np.concatenate([np.stack([fu[:, c], eu[:, c], cu, eu[:, (c + 3) % 4]], 1) for c in range(4)]).reshape(-1, 2)
    return np.concatenate([np_, ep2, fp]), nf, nuv, np.arange(len(nuv)).reshape(-1, 4)

P, F, uv, Ft = subdivide(np.concatenate([V0, W0], 1), FV, UV, FT)
P0, W1 = P[:, :3], P[:, 3:]

def normals(P, F):
    n = np.cross(P[F[:, 2]] - P[F[:, 0]], P[F[:, 3]] - P[F[:, 1]]); out = np.zeros_like(P)
    for c in range(4): np.add.at(out, F[:, c], n)
    return out / np.maximum(np.linalg.norm(out, axis=1, keepdims=True), 1e-12)

# ---------------------------------------------------------------- posing
def rot(ax, a):
    c, s = np.cos(a), np.sin(a); m = np.eye(4)
    if ax == 0: m[1:3, 1:3] = [[c, -s], [s, c]]
    elif ax == 1: m[0, 0], m[0, 2], m[2, 0], m[2, 2] = c, s, -s, c
    else: m[:2, :2] = [[c, -s], [s, c]]
    return m
def fk(pose, root="wrist"):
    """pose: joint -> (flex, spread, twist); world matrices with `root` held at its bind transform"""
    G = [None] * len(J)
    for i, n in enumerate(J):
        if i <= ji[root]: G[i] = BIND[i]; continue
        f, s, t = pose.get(n, (0, 0, 0)); G[i] = G[ji[PAR[n]]] @ LOCAL[i] @ rot(2, s) @ rot(1, t) @ rot(0, f)
    return np.stack(G)
def skin(P, W, G):
    M = np.einsum("jab,jbc->jac", G, IBIND); T = np.einsum("vj,jab->vab", W, M)
    return np.einsum("vab,vb->va", T[:, :3, :3], P) + T[:, :3, 3]

hand = W1[:, ji["wrist"]:].sum(1) > 0.6
W4 = np.where(W1 >= np.sort(W1, 1)[:, -4:-3], W1, 0); W4 /= W4.sum(1, keepdims=True)      # glTF keeps four influences: solve with exactly what is drawn
HP, HW = P0[hand], W4[hand]; dom = HW.argmax(1)
PHAL = {n: np.where((dom == ji[n]) & (HW[:, ji[n]] > 0.7))[0] for n in J if n.startswith("finger")}
PALMV = np.where(np.isin(dom, [ji["wrist"]] + [ji[f"metacarpal{i}"] for i in range(1, 5)]))[0]

def torus_sd(Q, M):
    """signed distance to the rim; M columns = tangent T, inward N, forward F, origin on the section centre"""
    q = (Q - M[:3, 3]) @ M[:3, :3]; rad = np.hypot(q[:, 0], RIM_R - q[:, 1])
    return np.hypot(rad - RIM_R, q[:, 2]) - TUBE
def sphere_sd(Q, M): return np.linalg.norm(Q - M[:3, 3], axis=1) - KNOB
def place(M, sdf, curl, gap=-0.0006):
    """push the object out of the palm until a hand with half-bent knuckles just holds it in the crook of the fingers"""
    Q = skin(HP, HW, fk({f"finger{i}-1": (curl, 0, 0) for i in range(2, 6)})); idx = np.concatenate([PALMV] + [PHAL[f"finger{i}-1"] for i in range(2, 6)]); lo, hi = -0.03, 0.06
    for _ in range(30):
        m = (lo + hi) / 2; N = M.copy(); N[:3, 3] += palm * m; lo, hi = (lo, m) if np.sort(sdf(Q[idx], N))[6] >= gap else (m, hi)
    M = M.copy(); M[:3, 3] += palm * hi; return M
def fingers(M, sdf, spread, want):
    """every finger on its own: middle and end segment touch, nothing sinks in, joints bend in their natural proportion"""
    pose, cost = {}, 0.0
    for i in range(2, 6):
        N = [f"finger{i}-{k}" for k in (1, 2, 3)]; ids = np.concatenate([PHAL[n] for n in N]); cut_ = np.cumsum([len(PHAL[n]) for n in N])
        def pz(x): return {N[0]: (x[0], spread[i - 2], 0), N[1]: (x[1], 0, 0), N[2]: (x[2], 0, 0)}
        def f(x):
            d = sdf(skin(HP[ids], HW[ids], fk(pz(x))), M); a, b, c = np.split(d, cut_[:2])
            return np.r_[np.minimum(d + 0.0006, 0) * 250, np.sort(a)[:8] * 12, np.sort(b)[:10] * 35, np.sort(c)[:14] * 60, (x - want) * [0.30, 0.24, 0.20]]
        r = min((least_squares(f, q, bounds=([0, 0.1, 0.1], [1.25, 1.7, 1.0]), max_nfev=60) for q in ([0.5, 0.9, 0.5], [0.9, 1.3, 0.7], want)), key=lambda r: r.cost)
        pose.update(pz(r.x)); cost += r.cost
    return pose, cost
def thumb(M, sdf, pose, goal, starts):
    """thumb: pad on the goal point of the surface, no penetration, close to its relaxed pose"""
    ids = np.concatenate([PHAL[f"finger1-{k}"] for k in (1, 2, 3)]); tip = np.arange(len(ids)) >= len(ids) - len(PHAL["finger1-3"]); R0 = np.array([0.15, 0, 0, 0.2, 0.15])
    def pz(x): return {**pose, "finger1-1": tuple(x[:3]), "finger1-2": (x[3], 0, 0), "finger1-3": (x[4], 0, 0)}
    def f(x):
        Q = skin(HP[ids], HW[ids], fk(pz(x))); d = sdf(Q, M); g = (Q[tip].mean(0) - M[:3, 3]) @ M[:3, :3]
        return np.r_[np.minimum(d + 0.0004, 0) * 300, np.sort(d[tip])[:12] * 60, (g - goal) * 20, (x - R0) * [0.12, 0.12, 0.2, 0.2, 0.2]]
    r = min((least_squares(f, q, bounds=([-0.8, -0.8, -0.9, -0.1, -0.1], [1.1, 0.9, 0.9, 0.5, 0.45]), max_nfev=80) for q in starts), key=lambda r: r.cost)
    print("   thumb", r.x.round(2).tolist(), "cost", round(float(r.cost), 4)); return pz(r.x), r.cost
def report(tag, M, sdf, pose):
    d = sdf(skin(HP, HW, fk(pose)), M); print("%s: deepest %.1f mm, %d of %d hand vertices within 2 mm" % (tag, -d.min() * 1000, (d < 0.002).sum(), len(d)))
    for i in range(1, 6): print("   finger", i, [round(float(pose[f"finger{i}-{k}"][0]), 2) for k in (1, 2, 3)], "gap mm", [round(float(d[PHAL[f"finger{i}-{k}"]].min() * 1000), 1) for k in (1, 2, 3)])
# the rim lies across the base of the fingers, slightly diagonal (towards the heel of the hand on the little-finger side)
def frame(diag, off):
    T = nrm(across + fdir * diag); Ff = nrm(fdir - T * np.dot(fdir, T)); Nn = np.cross(T, Ff); Nn *= np.sign(np.dot(Nn, palm))
    M = np.eye(4); M[:3, :3] = np.stack([T, Nn, Ff], 1); M[:3, 3] = mcp.mean(0) + fdir * off + palm * 0.03; return M
X0 = [[0.29, -0.14, -0.48, 0.07, 0.0], [0.15, 0, 0, 0.2, 0.15], [0.4, 0.3, 0.3, 0.2, 0.2], [0.2, -0.4, 0.2, 0.2, 0.2]]
ROLL = 0.30                                       # the hands settle this far round the rim, following the forearm (cabin/hands.ts, Arm.roll)
def grasp(sdf, spread, want, curl, offs, diags, goal):
    res = []
    for diag in diags:
        for off in offs:
            M = place(frame(diag, off), sdf, curl); pose, c = fingers(M @ rot(0, -ROLL), sdf, spread, want); pg = np.sort(sdf(HP[PALMV], M))[:40].mean(); c += max(pg - 0.001, 0) * 60
            res.append((c, off, diag, M, pose)); print("   off %.3f diag %.2f palm gap %.1f mm cost %.4f  " % (off, diag, pg * 1000, c), [[round(float(pose[f"finger{i}-{k}"][0]), 2) for k in (1, 2, 3)] for i in range(2, 6)])
    c, off, diag, M, pose = min(res, key=lambda r: r[0]); return M, thumb(M @ rot(0, -ROLL), sdf, pose, goal, X0)[0]
MG, grip = grasp(torus_sd, (0.03, 0.0, -0.03, -0.06), np.array([0.85, 1.3, 0.65]), 0.85, (-0.025, -0.021, -0.017), (0.0, 0.06), np.array([0.066, 0.010, -0.020])); report("rim grip", MG @ rot(0, -ROLL), torus_sd, grip)
MK, knob = grasp(sphere_sd, (-0.04, 0, 0, 0.04), np.array([0.5, 0.75, 0.4]), 0.45, (-0.016, -0.004), (0.0,), np.array([0.030, 0.012, -0.004])); report("selector grip", MK, sphere_sd, knob)

POSES = {"grip": grip, "knob": knob,
  "open": {**{f"finger{i}-1": (0.16, [0.10, 0.02, -0.05, -0.13][i - 2], 0) for i in range(2, 6)}, **{f"finger{i}-{k}": (0.34 if k == 2 else 0.2, 0, 0) for i in range(2, 6) for k in (2, 3)},
           "finger1-1": (-0.12, 0.05, 0), "finger1-2": (0.1, 0, 0), "finger1-3": (0.12, 0, 0)},
  "press": {"finger2-1": (0.22, 0.02, 0), "finger2-2": (0.22, 0, 0), "finger2-3": (0.12, 0, 0),
            **{f"finger{i}-{k}": ([0.85, 1.25, 0.75][k - 1] + (i - 3) * 0.06, 0, 0) for i in range(3, 6) for k in (1, 2, 3)},
            "finger1-1": (0.3, 0.1, 0), "finger1-2": (0.35, 0, 0), "finger1-3": (0.35, 0, 0)}}
Wb = BIND[ji["wrist"]]
def q_of(m):
    t = np.trace(m)
    w = np.sqrt(max(0, 1 + t)) / 2; x = np.sqrt(max(0, 1 + m[0, 0] - m[1, 1] - m[2, 2])) / 2; y = np.sqrt(max(0, 1 - m[0, 0] + m[1, 1] - m[2, 2])) / 2; z = np.sqrt(max(0, 1 - m[0, 0] - m[1, 1] + m[2, 2])) / 2
    return np.array([np.copysign(x, m[2, 1] - m[1, 2]), np.copysign(y, m[0, 2] - m[2, 0]), np.copysign(z, m[1, 0] - m[0, 1]), w])
tip_local = IBIND[ji["wrist"]] @ np.r_[skin(HP, HW, fk(POSES["press"]))[PHAL["finger2-3"]][np.argmax((skin(HP, HW, fk(POSES["press"]))[PHAL["finger2-3"]] - Wb[:3, 3]) @ fdir)], 1]
extras = {"poses": {k: {n: [round(float(a), 4) for a in v] for n, v in p.items()} for k, p in POSES.items()},
  # wrist joint frame expressed in the grip frame (columns T, N, F) and the palm frame, left hand; row-major 4x4
  "wristInGrip": (np.linalg.inv(MG) @ Wb).round(5).ravel().tolist(),
  "knobInWrist": (IBIND[ji["wrist"]] @ MK[:, 3]).round(5).tolist()[:3], "indexTipInWrist": tip_local.round(5).tolist()[:3],
  "palmInWrist": (Wb[:3, :3].T @ palm).round(5).tolist(), "fingersInWrist": (Wb[:3, :3].T @ fdir).round(5).tolist(), "acrossInWrist": (Wb[:3, :3].T @ across).round(5).tolist(),
  "source": "MakeHuman base mesh, rig and skins (CC0 1.0), makehumancommunity.org"}

# ---------------------------------------------------------------- sleeve (same surface, pushed out, with folds and a cuff)
elbow, wr = HEAD["lowerarm01"], HEAD["wrist"]; ax = nrm(wr - elbow); FL = np.linalg.norm(wr - elbow)
s_along = (P0 - elbow) @ ax                                    # distance from the elbow towards the wrist
CUFF = FL - 0.045
def tri(F): return np.concatenate([F[:, [0, 1, 2]], F[:, [0, 2, 3]]])
sl = (s_along[F] < CUFF).all(1); SF = F[sl]
us, inv = np.unique(SF, return_inverse=True); SF = inv.reshape(-1, 4); SP, SW = P0[us].copy(), W1[us]
e = np.unique(np.sort(np.stack([SF, np.roll(SF, -1, 1)], 2).reshape(-1, 2), 1), axis=0)
for _ in range(14):                                            # cloth does not follow muscle detail
    a = np.zeros_like(SP); k = np.zeros(len(SP))
    for c in (0, 1): np.add.at(a, e[:, c], SP[e[:, 1 - c]]); np.add.at(k, e[:, c], 1)
    SP = SP * 0.5 + a / k[:, None] * 0.5
SW = np.concatenate([SP, SW], 1); SP, SF, _, _ = subdivide(SW, SF, np.zeros((1, 2)), np.zeros_like(SF)); SP, SW = SP[:, :3], SP[:, 3:]
NS = normals(SP, SF); s = (SP - elbow) @ ax
r0 = SP - elbow - s[:, None] * ax; b1 = nrm(np.cross(ax, palm)); b2 = np.cross(ax, b1); ang = np.arctan2(r0 @ b2, r0 @ b1)
fold = 0.0022 * np.sin(s * 120 + 2.2 * np.sin(ang + 0.6) + 1.3 * np.sin(2 * ang)) * np.exp(-((s - 0.02) / 0.09) ** 2) \
     + 0.0016 * np.sin(s * 75 + 3 * np.sin(ang * 1 + 2)) + 0.0010 * np.sin(ang * 5 + s * 40)
cuff = np.clip((s - (CUFF - 0.052)) / 0.004, 0, 1); hem = np.clip((s - (CUFF - 0.012)) / 0.008, 0, 1)
SP = SP + NS * (0.0075 + fold * (1 - cuff) + 0.0022 * cuff - 0.0012 * hem)[:, None]
SUV = np.stack([ang / (2 * np.pi) * 0.27, s], 1)               # metres
vis = (s_along[F] > CUFF - 0.045).any(1)                       # skin hidden under the sleeve is dropped
HF, HFt = F[vis], Ft[vis]

# ---------------------------------------------------------------- skin texture atlas: hand island + wrist, medium brown
light, dark = (np.asarray(Image.open(p).convert("RGB")).astype(np.float32) / 255 for p in sys.argv[2:4])
mix = light * 0.40 + dark * 0.60
u = uv[HFt].reshape(-1, 2); size = light.shape[0]
cen = uv[HFt].mean(1); isl = cen[:, 1] < 0.25                  # hand island near the bottom of the sheet, arm island above
def box(sel): q = uv[HFt[sel]].reshape(-1, 2); return q.min(0) - 0.006, q.max(0) + 0.006
TEX = 1024; img = np.zeros((TEX, TEX, 3), np.float32); nuv = uv.copy(); rects = [(0, 0, 1024, 832), (0, 848, 1024, 176)]
for sel, (rx, ry, rw, rh) in zip((isl, ~isl), rects):
    if not sel.any(): continue
    a, b = box(sel); x0p, x1p, y0p, y1p = a[0] * size, b[0] * size, (1 - b[1]) * size, (1 - a[1]) * size
    crop = Image.fromarray((np.clip(mix, 0, 1) * 255).astype(np.uint8)).crop((round(x0p), round(y0p), round(x1p), round(y1p))).resize((rw, rh), Image.LANCZOS)
    img[ry:ry + rh, rx:rx + rw] = np.asarray(crop).astype(np.float32) / 255
    ids = np.unique(HFt[sel]); q = (uv[ids] - a) / (b - a); nuv[ids] = np.stack([(rx + q[:, 0] * rw) / TEX, (ry + (1 - q[:, 1]) * rh) / TEX], 1)
print("islands", isl.sum(), (~isl).sum())
rng = np.random.default_rng(4); lum = img.mean(2)
blur = lambda a, r: np.asarray(Image.fromarray(a.astype(np.float32), "F").filter(ImageFilter.GaussianBlur(r)))
def gb(a, r):
    from scipy.ndimage import gaussian_filter; return gaussian_filter(a, r)
fine = lum - gb(lum, 10); pores = gb(rng.standard_normal((TEX, TEX)), 1.1); pores /= pores.std()
lines = gb(rng.standard_normal((TEX, TEX)), (0.8, 5)) ; lines /= lines.std()
h = fine * 15 + pores * 0.085 + lines * 0.05; gy, gx = np.gradient(gb(h, 0.7))
nm = np.stack([-gx, gy, np.ones_like(gx) * 1.0], 2); nm /= np.linalg.norm(nm, axis=2, keepdims=True)
base = np.clip(img * 1.06 + pores[..., None] * 0.006, 0, 1)
rough = np.clip(0.50 - fine * 0.9 + pores * 0.02, 0.36, 0.8); orm = np.stack([np.ones_like(rough), rough, np.zeros_like(rough)], 2)
def png(a, q=90):
    b = io.BytesIO(); Image.fromarray((np.clip(a, 0, 1) * 255).astype(np.uint8)).save(b, "JPEG", quality=q, subsampling=0); return b.getvalue()
IMGS = [png(base), png(nm * 0.5 + 0.5), png(orm[::2, ::2])]

# ---------------------------------------------------------------- GLB
def weld(P, N, W, F, uvs, Ft):
    """split vertices on uv seams only"""
    key = np.stack([F.ravel(), np.zeros(F.size, int)], 1); uq = np.round(uvs[Ft.ravel()] * 1e5).astype(int)
    k = np.concatenate([key[:, :1], uq], 1); _, first, inv = np.unique(k, axis=0, return_index=True, return_inverse=True)
    fi = F.ravel()[first]; return P[fi], N[fi], W[fi], uvs[Ft.ravel()[first]], inv.reshape(-1, 4)
NH = normals(P0, F)
meshes = {"skin": weld(P0, NH, W1, HF, nuv, HFt), "sleeve": weld(SP, normals(SP, SF), SW, SF, SUV, SF)}
bufs, views, accs = [], [], []
def push(data, target=None):
    off = sum(len(b) for b in bufs); bufs.append(data + b"\0" * (-len(data) % 4)); v = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
    if target: v["target"] = target
    views.append(v); return len(views) - 1
def acc(a, typ, comp, target=None, mm=False, norm=False):
    d = {"bufferView": push(a.tobytes(), target), "componentType": comp, "count": len(a), "type": typ}
    if mm: d["min"], d["max"] = a.min(0).tolist(), a.max(0).tolist()
    if norm: d["normalized"] = True
    accs.append(d); return len(accs) - 1
nodes, gm, skins, roots = [], [], [], []
MX = np.diag([-1.0, 1, 1]); FX = np.diag([-1.0, 1, 1, 1])
for side in "LR":
    mir = side == "R"
    B = BIND.copy()
    if mir: B[:, :3, :3] = MX @ BIND[:, :3, :3] @ MX; B[:, :3, 3] = BIND[:, :3, 3] @ MX
    base_i = len(nodes)
    for i, n in enumerate(J):
        L = B[i] if PAR[n] is None else np.linalg.inv(B[ji[PAR[n]]]) @ B[i]
        nodes.append({"name": f"{n}_{side}", "translation": L[:3, 3].tolist(), "rotation": q_of(L[:3, :3]).tolist()})
    for i, n in enumerate(J):
        if PAR[n]: nodes[base_i + ji[PAR[n]]].setdefault("children", []).append(base_i + i)
    ib = np.linalg.inv(B).transpose(0, 2, 1).astype(np.float32)
    skins.append({"joints": list(range(base_i, base_i + len(J))), "skeleton": base_i, "inverseBindMatrices": acc(ib.reshape(-1, 16), "MAT4", 5126)})
    kids = [base_i]
    for mi, (mn, (P_, N_, W_, U_, F_)) in enumerate(meshes.items()):
        P_, N_ = (P_ @ MX, N_ @ MX) if mir else (P_, N_)
        t = tri(F_); t = t[:, ::-1] if mir else t
        o = np.argsort(-W_, 1)[:, :4]; w4 = np.take_along_axis(W_, o, 1); w4 /= w4.sum(1, keepdims=True)
        prim = {"attributes": {"POSITION": acc(P_.astype(np.float32), "VEC3", 5126, 34962, True), "NORMAL": acc(N_.astype(np.float32), "VEC3", 5126, 34962),
                "TEXCOORD_0": acc(U_.astype(np.float32), "VEC2", 5126, 34962), "JOINTS_0": acc(o.astype(np.uint8), "VEC4", 5121, 34962), "WEIGHTS_0": acc(w4.astype(np.float32), "VEC4", 5126, 34962)},
                "indices": acc(t.astype(np.uint32).reshape(-1), "SCALAR", 5125, 34963), "material": mi}
        gm.append({"name": f"{mn}_{side}", "primitives": [prim]}); nodes.append({"name": f"{mn}_{side}", "mesh": len(gm) - 1, "skin": len(skins) - 1}); kids.append(len(nodes) - 1)
        print(side, mn, len(P_), "verts", len(t), "tris")
    nodes.append({"name": f"arm_{side}", "children": kids}); roots.append(len(nodes) - 1)
iv = [push(b) for b in IMGS]
g = {"asset": {"version": "2.0", "generator": "scripts/build_driver_hands.py", "copyright": "CC0 1.0 (MakeHuman)"}, "scene": 0, "scenes": [{"nodes": roots, "extras": extras}], "nodes": nodes, "meshes": gm, "skins": skins,
  "materials": [{"name": "skin", "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "metallicRoughnessTexture": {"index": 2}, "metallicFactor": 0}, "normalTexture": {"index": 1, "scale": 0.7}},
                {"name": "sleeve", "pbrMetallicRoughness": {"baseColorFactor": [0.03, 0.036, 0.05, 1], "metallicFactor": 0, "roughnessFactor": 0.92}}],
  "textures": [{"source": i, "sampler": 0} for i in range(3)], "samplers": [{"magFilter": 9729, "minFilter": 9987}], "images": [{"bufferView": v, "mimeType": "image/jpeg"} for v in iv],
  "accessors": accs, "bufferViews": views, "buffers": [{"byteLength": sum(len(b) for b in bufs)}]}
js = json.dumps(g, separators=(",", ":")).encode(); js += b" " * (-len(js) % 4); bb = b"".join(bufs)
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_bytes(struct.pack("<III", 0x46546C67, 2, 28 + len(js) + len(bb)) + struct.pack("<II", len(js), 0x4E4F534A) + js + struct.pack("<II", len(bb), 0x004E4942) + bb)
print(OUT, OUT.stat().st_size // 1024, "KB; upper arm %.3f forearm %.3f m" % (np.linalg.norm(HEAD["lowerarm01"] - HEAD["upperarm"]), FL)); print(json.dumps(extras)[:900])
Image.open(io.BytesIO(IMGS[0])).save(Path(sys.argv[1]) / "atlas.png")
