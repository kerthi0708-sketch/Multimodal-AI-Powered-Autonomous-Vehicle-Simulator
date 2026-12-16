"""The driving stack must not use simulator ground truth about other road users.

Allowed: ego state and map/lane geometry (HD-map + localisation assumption).
Forbidden outside avsim/eval: the evaluation GT projection module and direct
access to traffic/object managers or LiDAR's detected-object list.
"""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent / "avsim"
# Render-only exception: hides far traffic models to save draw calls; returns nothing to the stack.
ALLOWED = {"sim/render_culling.py"}
FORBIDDEN = [
    r"gt_projection",
    r"traffic_manager",
    r"object_manager",
    r"\.vehicles\b",
    r"get_objects\(",
    r"detected_objects",
    r"get_surrounding",
]


def test_driving_stack_has_no_ground_truth_access():
    offenders = []
    for path in ROOT.rglob("*.py"):
        rel = path.relative_to(ROOT).as_posix()
        if rel.startswith("eval/") or rel in ALLOWED:
            continue
        text = path.read_text(encoding="utf-8")
        code = "\n".join(line.split("#", 1)[0] for line in text.splitlines())
        code = re.sub(r'"""[\s\S]*?"""', "", code)       # ignore docstrings
        for pat in FORBIDDEN:
            if re.search(pat, code):
                offenders.append(f"{rel}: {pat}")
    assert not offenders, offenders


def test_render_culling_returns_no_object_data():
    """The render-only exception may return just a count of drawn vehicles."""
    import ast
    import inspect
    from avsim.sim import render_culling
    tree = ast.parse(inspect.getsource(render_culling))
    returns = [n for n in ast.walk(tree) if isinstance(n, ast.Return)]
    assert len(returns) == 1 and isinstance(returns[0].value, ast.Name) and returns[0].value.id == "drawn"
