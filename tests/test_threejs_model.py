"""The final Three.js simulator runs on pretrained YOLO26s and must not depend on the legacy best.pt."""
from avsim.server import threejs_bridge as bridge


def test_default_model_is_pretrained_yolo26s():
    assert bridge.select_model(None) == bridge.select_model("anything") == "coco"
    assert bridge.MODELS["coco"].name == "yolo26s_coco.pt" and bridge.MODELS["coco"].is_file()


def test_missing_legacy_model_falls_back(monkeypatch, tmp_path):
    monkeypatch.setitem(bridge.MODELS, "best", tmp_path / "best.pt")
    assert bridge.select_model("best") == "coco"
