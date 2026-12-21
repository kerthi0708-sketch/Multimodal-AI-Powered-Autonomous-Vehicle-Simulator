"""Face parity: this repo's runtime against the libraries PetalEdge runs (insightface SCRFD + norm_crop), same package, same photos.

  <PetalEdge venv python> -B scripts/petaledge_parity.py reference <package.pe> <out.json> <photo>...
  .venv-petaledge python  -m scripts.petaledge_parity compare <package.pe> <out.json>"""
import io, json, sys, zipfile
import cv2
import numpy as np


def reference(pkg, out, photos):
    import onnxruntime as ort
    from insightface.model_zoo.scrfd import SCRFD
    from insightface.utils import face_align
    z = zipfile.ZipFile(pkg)
    mk = lambda n: ort.InferenceSession(z.read(n), providers=["CPUExecutionProvider"])
    det, rec = SCRFD(session=mk("detector.onnx")), mk("recognizer.onnx")
    det.prepare(-1, input_size=(640, 640))
    res = {}
    for p in photos:
        img = cv2.imread(p)
        boxes, kps = det.detect(img, input_size=(640, 640))
        res[p] = [{"box": b[:4].tolist(), "sims": rec.run(None, {rec.get_inputs()[0].name: cv2.dnn.blobFromImage(
            face_align.norm_crop(img, k, image_size=112), 1 / 127.5, (112, 112), (127.5,) * 3, swapRB=True)})[0].reshape(-1).tolist()}
            for b, k in zip(boxes, kps) if b[4] >= 0.4]
    json.dump(res, open(out, "w"))


def compare(pkg, out):
    from petaledge_runtime.face import ARC_DST, FaceModel, similarity_matrix
    from petaledge_runtime.packages import read_package
    m, worst_box, worst_sim, n = FaceModel(read_package(pkg)), 0.0, 0.0, 0
    for p, ref in json.load(open(out)).items():
        img = cv2.imread(p)
        boxes, kps = m.detect(img)
        assert len(boxes) == len(ref), f"{p}: {len(boxes)} faces here, {len(ref)} in PetalEdge"
        for b, k, r in zip(boxes, kps, ref):
            s = m.embed_scores(cv2.warpAffine(img, similarity_matrix(k, ARC_DST), (112, 112), borderValue=0.0))
            worst_box, worst_sim, n = max(worst_box, np.abs(b[:4] - r["box"]).max()), max(worst_sim, np.abs(s - r["sims"]).max()), n + 1
    ok = worst_box < 0.05 and worst_sim < 1e-3
    print(f"{'PASS' if ok else 'FAIL'}: {n} faces, largest box difference {worst_box:.4f} px, largest similarity difference {worst_sim:.2e}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(reference(sys.argv[2], sys.argv[3], sys.argv[4:]) if sys.argv[1] == "reference" else compare(sys.argv[2], sys.argv[3]))
