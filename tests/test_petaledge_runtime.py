"""The provided PetalEdge packages (read-only) and the model process. Skipped where the packages are not on this machine."""
import hashlib
import struct
from pathlib import Path

import pytest

from avsim.petaledge import config
from avsim.petaledge.sidecar import RuntimeUnavailable, Sidecar
from petaledge_runtime.packages import PackageError, read_package

CFG = config.load()
PKG = {k: Path(v) for k, v in CFG["models"].items()}
pytestmark = pytest.mark.skipif(not all(p.exists() for p in PKG.values()), reason="PetalEdge packages not on this machine")


def test_small_packages_parse():
    g, a = read_package(PKG["gesture"]), read_package(PKG["audio"])
    assert (g.modality, g.labels) == ("gesture", ["ON", "OFF"])
    assert a.modality == "audio" and set(a.labels) == {"backward", "on", "noise", "left", "off", "forward", "stop", "right", "happy"}


@pytest.mark.parametrize("damage,text", [
    (lambda b: b[:-100], "truncated"), (lambda b: b"NOPE" + b[4:], "not a PetalEdge"), (lambda b: b[:10], "shorter"),
    (lambda b: b[:5000] + bytes([b[5000] ^ 255]) + b[5001:], "model_hash"), (lambda b: b"PEM1" + struct.pack("<I", 9) + b[8:], "version")])
def test_damaged_package_is_refused(tmp_path, damage, text):
    p = tmp_path / "x.pe"
    p.write_bytes(damage(PKG["gesture"].read_bytes()))
    with pytest.raises(PackageError, match=text):
        read_package(p)


def test_truncated_face_package_is_refused(tmp_path):
    p = tmp_path / "face.pe"
    with open(PKG["face"], "rb") as f:
        p.write_bytes(f.read(2_000_000))
    with pytest.raises(PackageError, match="damaged"):
        read_package(p)


def test_model_process_loads_runs_and_recovers_from_a_crash():
    before = {p: hashlib.sha256(p.read_bytes()).hexdigest() for p in (PKG["gesture"], PKG["audio"])}
    s = Sidecar(CFG["runtime"])
    try:
        info = s.ensure("gesture", str(PKG["gesture"]))
        assert info["check"]["ok"] and sum("pass" in c for c in info["check"]["checks"]) == 2
        with pytest.raises(ValueError, match="landmark window"):
            s.call("gesture", slot="gesture", window=[[0.0] * 3])
        with pytest.raises(ValueError, match="no face model"):
            s.call("face", slot="gesture", jpeg="")
        s.proc.kill()
        s.proc.wait(10)
        with pytest.raises(RuntimeUnavailable):
            s.call("ping")
        assert s.ensure("gesture", str(PKG["gesture"]))["check"]["ok"]
    finally:
        p = s.proc
        s.stop()
    assert p.wait(10) is not None
    assert before == {p: hashlib.sha256(p.read_bytes()).hexdigest() for p in before}
