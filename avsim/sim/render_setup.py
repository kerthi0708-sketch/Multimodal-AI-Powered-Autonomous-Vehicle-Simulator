"""Rendering performance settings for MetaDrive on Pascal-class GPUs.

MetaDrive 0.4.3 hard-codes 16x MSAA in its simplepbr pipeline and 8x window
multisampling. Both are very expensive on a Quadro P4000 (measured 9.8 -> 15.9
steps/s when disabled). Call `configure_rendering()` once in the simulation
process BEFORE the first MetaDrive env is created.
"""
from __future__ import annotations

_configured_msaa: int | None = None


def configure_rendering(msaa: int = 4) -> None:
    global _configured_msaa
    if _configured_msaa is not None:
        _configured_msaa = msaa
        return
    import metadrive.engine.core.engine_core as ec
    from panda3d.core import loadPrcFileData

    _configured_msaa = msaa
    orig_pbr_init = ec.init

    def pbr_init(*args, **kwargs):
        kwargs["msaa_samples"] = _configured_msaa
        return orig_pbr_init(*args, **kwargs)

    ec.init = pbr_init

    orig_engine_init = ec.EngineCore.__init__

    def engine_init(self, *args, **kwargs):
        loadPrcFileData("", f"multisamples {min(_configured_msaa, 8)}")
        loadPrcFileData("", "framebuffer-multisample " + ("1" if _configured_msaa else "0"))
        loadPrcFileData("", "sync-video false")
        orig_engine_init(self, *args, **kwargs)

    ec.EngineCore.__init__ = engine_init
