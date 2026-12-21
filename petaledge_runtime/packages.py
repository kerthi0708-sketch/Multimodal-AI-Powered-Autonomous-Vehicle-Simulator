"""Read PetalEdge export packages as DATA. Nothing inside a package is ever executed: the bundled inference.py is
skipped, and only the model bytes, manifest, DSP configuration and labels are used. Standard library only."""
from __future__ import annotations

import hashlib
import io
import json
import struct
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

MAX_BYTES = 512 * 2 ** 20
PEM1 = struct.Struct("<4s6I")            # magic, version, sizes: model, dsp_config, labels, manifest, inference.py
AUDIO_BLOCKS = {"mfe"}                   # blocks audio.py implements


class PackageError(ValueError):
    """The file is not a package this runtime can run (message is shown to the user)."""


@dataclass
class Package:
    path: str
    sha256: str
    size: int
    container: str                       # "PEM1" or "ZIP"
    modality: str                        # "face", "gesture" or "audio"
    labels: list[str]
    manifest: dict
    dsp: dict = field(default_factory=dict)
    models: dict[str, bytes] = field(default_factory=dict)

    def summary(self) -> dict:
        m = self.manifest
        return {"file": Path(self.path).name, "sha256": self.sha256, "size": self.size, "container": self.container,
                "modality": self.modality, "labels": self.labels, "project": m.get("project_name") or m.get("package_name"),
                "architecture": m.get("architecture"), "precision": m.get("precision") or ("float32" if self.modality == "face" else None),
                "input_shape": m.get("input_shape") or m.get("input_shapes"), "dsp": [b.get("type") for b in self.dsp.get("dsp_blocks") or []]}


def _json(raw: bytes, what: str) -> dict:
    try:
        out = json.loads(raw.decode("utf-8"))
    except ValueError as e:
        raise PackageError(f"{what} is not valid JSON") from e
    if not isinstance(out, dict):
        raise PackageError(f"{what} is not a JSON object")
    return out


def _labels(raw) -> list[str]:
    labels = [str(x) for x in raw or []]
    if not labels or len(set(labels)) != len(labels):
        raise PackageError("package labels are missing or repeated")
    return labels


def _read_zip(data: bytes) -> tuple[str, list[str], dict, dict, dict]:
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            names = {i.filename: i.file_size for i in z.infolist()}
            if sum(names.values()) > MAX_BYTES:
                raise PackageError("package content is too large")
            missing = {"manifest.json", "detector.onnx", "recognizer.onnx"} - names.keys()
            if missing:
                raise PackageError(f"face package has no {', '.join(sorted(missing))}")
            man = _json(z.read("manifest.json"), "manifest.json")
            models = {n: z.read(n + ".onnx") for n in ("detector", "recognizer")}        # CRC-checked by zipfile
    except zipfile.BadZipFile as e:
        raise PackageError(f"damaged ZIP package: {e}") from e
    if "buffalo" not in str(man.get("package_name", "")).lower() and "buffalo" not in str(man.get("architecture", "")).lower():
        raise PackageError("ZIP package is not a PetalEdge face system")
    return "face", _labels(man.get("labels") or man.get("label_names")), man, {}, models


def _read_pem1(data: bytes) -> tuple[str, list[str], dict, dict, dict]:
    if len(data) < PEM1.size:
        raise PackageError("package is shorter than its header")
    _, version, *sizes = PEM1.unpack_from(data)
    if version != 2:
        raise PackageError(f"unsupported PEM1 version {version}")
    if PEM1.size + sum(sizes) != len(data):
        raise PackageError("package is truncated or damaged (section sizes do not add up)")
    parts, off = [], PEM1.size
    for n in sizes:
        parts.append(data[off:off + n])
        off += n
    model, dsp_raw, labels_raw, man_raw, _inference_py_not_used = parts
    if model[4:8] != b"TFL3":
        raise PackageError("package holds no TensorFlow Lite model")
    dsp, man = _json(dsp_raw, "dsp_config.json"), _json(man_raw, "manifest.json")
    labels = _labels(man.get("label_names") or labels_raw.decode("utf-8").splitlines())
    declared = str(man.get("model_hash") or "")
    if declared.startswith("sha256:") and declared[7:] != hashlib.sha256(model).hexdigest():
        raise PackageError("model bytes do not match the manifest's model_hash")
    blocks = {b.get("type") for b in dsp.get("dsp_blocks") or []}
    if "landmarks" in blocks or man.get("landmark_contract"):
        modality = "gesture"
    elif blocks and blocks <= AUDIO_BLOCKS:
        modality = "audio"
    else:
        raise PackageError(f"no runtime support for DSP blocks {sorted(map(str, blocks))}")
    return modality, labels, man, dsp, {"tflite": model}


def read_package(path: str | Path) -> Package:
    p = Path(path)
    if not p.is_file():
        raise PackageError(f"package not found: {p}")
    if p.stat().st_size > MAX_BYTES:
        raise PackageError("package is too large")
    data = p.read_bytes()
    if data[:4] == b"PK\x03\x04":
        container, parts = "ZIP", _read_zip(data)
    elif data[:4] == b"PEM1":
        container, parts = "PEM1", _read_pem1(data)
    else:
        raise PackageError("not a PetalEdge .pe package")
    return Package(str(p), hashlib.sha256(data).hexdigest(), len(data), container, *parts)
