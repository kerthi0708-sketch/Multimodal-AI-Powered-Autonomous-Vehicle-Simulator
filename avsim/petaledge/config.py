"""config/petaledge.json (shared settings) + config/petaledge.local.json (this machine: who may drive; never in git)."""
from __future__ import annotations

import json
import os
from pathlib import Path

from avsim.paths import ROOT

SHARED, LOCAL = ROOT / "config" / "petaledge.json", ROOT / "config" / "petaledge.local.json"
MODES = ("enforce", "test", "off")


def load() -> dict:
    cfg = json.loads(SHARED.read_text("utf-8"))
    local = json.loads(LOCAL.read_text("utf-8")) if LOCAL.exists() else {}
    for part in ("runtime", "models", "auth", "mappings", "gesture", "voice"):
        cfg[part] = {**cfg.get(part, {}), **local.get(part, {})}
    cfg["models"] = {k: str(ROOT / v) if v else v for k, v in cfg["models"].items()}   # relative = inside the project
    forced = os.environ.get("AVSIM_PETALEDGE_AUTH")
    cfg["auth"]["mode"] = forced or cfg["auth"].get("mode", "enforce")
    # face unlock is optional: the face model is private and not in Git, so without one the car starts unlocked
    if not forced and cfg["auth"]["mode"] == "enforce" and not Path(cfg["models"].get("face") or "").is_file():
        cfg["auth"]["mode"] = "off"
    if cfg["auth"]["mode"] not in MODES:
        raise ValueError(f"petaledge auth mode must be one of {MODES}")
    cfg["auth"]["authorized"] = [str(x) for x in cfg["auth"].get("authorized") or []]
    return cfg


def save_authorized(labels: list[str]) -> None:
    local = json.loads(LOCAL.read_text("utf-8")) if LOCAL.exists() else {}
    local.setdefault("auth", {})["authorized"] = labels
    tmp = LOCAL.with_suffix(".tmp")
    tmp.write_text(json.dumps(local, indent=2, ensure_ascii=False), "utf-8")
    tmp.replace(LOCAL)
