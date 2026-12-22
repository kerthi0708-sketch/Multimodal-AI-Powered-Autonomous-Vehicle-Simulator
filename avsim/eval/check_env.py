"""Environment / hardware verification. Writes reports/phase0_env_check.json.

Usage: .venv\\Scripts\\python -m avsim.eval.check_env
Exit code 0 when every required check passes.
"""
from __future__ import annotations

import hashlib
import json
import platform
import subprocess
import sys
from importlib import metadata

from avsim.paths import MODEL_PATH, MODELS_DIR, REPORTS_DIR

PINNED = {
    "torch": "2.7.1+cu118", "torchvision": "0.22.1+cu118", "ultralytics": "8.4.239", "lap": "0.5.14",
    "metadrive-simulator": "0.4.3", "panda3d": "1.10.13", "numpy": "2.4.6", "opencv-python": "5.1.0.95",
    "fastapi": "0.128.1", "uvicorn": "0.40.0",
}


def _nvidia_smi() -> dict:
    try:
        q = "name,driver_version,memory.total,memory.used,compute_cap"
        out = subprocess.run(["nvidia-smi", f"--query-gpu={q}", "--format=csv,noheader"],
                             capture_output=True, text=True, timeout=15).stdout.strip()
        name, drv, total, used, cc = [x.strip() for x in out.splitlines()[0].split(",")]
        return {"name": name, "driver": drv, "memory_total": total, "memory_used": used, "compute_cap": cc}
    except Exception as e:  # noqa: BLE001
        return {"error": str(e)}


def main() -> int:
    import psutil
    checks: dict[str, dict] = {}

    def check(name, ok, **detail):
        checks[name] = {"ok": bool(ok), **detail}

    check("python_3_11", sys.version_info[:2] == (3, 11), version=platform.python_version(),
          executable=sys.executable)
    versions = {}
    for pkg, want in PINNED.items():
        try:
            versions[pkg] = metadata.version(pkg)
        except metadata.PackageNotFoundError:
            versions[pkg] = None
    check("pinned_versions", all(versions[p] == w for p, w in PINNED.items()), installed=versions, expected=PINNED)

    import torch
    cuda = torch.cuda.is_available()
    check("torch_cuda", cuda, torch=torch.__version__, cuda_build=torch.version.cuda,
          device=torch.cuda.get_device_name(0) if cuda else None,
          capability=list(torch.cuda.get_device_capability(0)) if cuda else None,
          arch_list=torch.cuda.get_arch_list() if cuda else None)
    if cuda:
        cap = "sm_%d%d" % torch.cuda.get_device_capability(0)
        check("gpu_arch_supported_by_torch_build", cap in torch.cuda.get_arch_list(), arch=cap)
        x = torch.randn(256, 256, device="cuda", dtype=torch.float16)
        check("cuda_fp16_matmul", bool(torch.isfinite(x @ x).all().item()))

    from ultralytics import YOLO
    coco = MODELS_DIR / "yolo26s_coco.pt"                      # the Three.js simulator's model
    check("model_loads", coco.is_file() and len(YOLO(str(coco)).names) == 80, model=coco.name)
    if MODEL_PATH.is_file():                                   # optional: legacy MetaDrive view
        card = json.loads((MODELS_DIR / "model_card.json").read_text())
        md5 = hashlib.md5(MODEL_PATH.read_bytes()).hexdigest()
        check("legacy_model_hash", md5 == card["md5"], md5=md5, expected=card["md5"])
        names = YOLO(str(MODEL_PATH)).names
        check("legacy_model_classes", [names[i] for i in sorted(names)] == [card["classes"][str(i)] for i in range(10)],
              classes=names)

    # MetaDrive offscreen rendering + GL renderer
    from avsim.sim.env import SimConfig, SimEnv
    sim = SimEnv(SimConfig(chase_camera=False, traffic_density=0.0))
    try:
        sim.reset()
        sim.step([0.0, 0.0])
        frame = sim.fpv_frame()
        gsg = sim.engine.win.getGsg()
        renderer = gsg.getDriverRenderer()
        check("metadrive_offscreen_render", frame.shape == (540, 960, 3) and frame.std() > 5,
              shape=list(frame.shape), pixel_std=round(float(frame.std()), 2))
        check("opengl_on_nvidia", "NVIDIA" in gsg.getDriverVendor() or "Quadro" in renderer,
              renderer=renderer, vendor=gsg.getDriverVendor(), gl=gsg.getDriverVersion())
        check("camera_fov", True, fov_deg=sim.fpv_fov_deg())
    finally:
        sim.close()

    vm = psutil.virtual_memory()
    report = {
        "ok": all(c["ok"] for c in checks.values()),
        "checks": checks,
        "hardware": {"gpu": _nvidia_smi(), "cpu": platform.processor(), "logical_cpus": psutil.cpu_count(),
                     "physical_cpus": psutil.cpu_count(logical=False), "ram_gb": round(vm.total / 2**30, 1),
                     "os": platform.platform()},
    }
    REPORTS_DIR.mkdir(exist_ok=True)
    (REPORTS_DIR / "phase0_env_check.json").write_text(json.dumps(report, indent=2))
    for name, c in checks.items():
        print(f"[{'PASS' if c['ok'] else 'FAIL'}] {name}")
    print("ALL CHECKS PASSED" if report["ok"] else "SOME CHECKS FAILED")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
