"""Pinhole model of the FPV camera (calibration = ego-only information).

Ego frame: origin at the vehicle origin projected to the ground, x forward, y left, z up.
Camera: mounted `forward_m` ahead of the origin at `height_m` above the road. Pitch is
the live camera pitch (ego body pitch from suspension, like an IMU reading: measured
-0.37 deg mean, up to -0.75 deg under acceleration; ignoring it costs ~5 px / metres at range).
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np


@dataclass(frozen=True)
class CameraModel:
    width: int
    height: int
    hfov_deg: float
    vfov_deg: float
    height_m: float      # optical centre above the road surface
    forward_m: float     # optical centre ahead of the vehicle origin
    lateral_m: float = 0.0
    pitch_deg: float = 0.0  # + = nose up

    @property
    def fx(self) -> float:
        return (self.width / 2) / math.tan(math.radians(self.hfov_deg) / 2)

    @property
    def fy(self) -> float:
        return (self.height / 2) / math.tan(math.radians(self.vfov_deg) / 2)

    @property
    def cx(self) -> float:
        return self.width / 2

    @property
    def cy(self) -> float:
        return self.height / 2

    @classmethod
    def from_sim(cls, sim) -> "CameraModel":
        """Calibrate from the mounted MetaDrive camera (ego vehicle + lens only).
        The road surface is the world z = 0 plane on MetaDrive PG maps."""
        agent = sim.agent
        cam = sim.fpv.cam
        fov = sim.fpv.get_lens().getFov()
        rel = cam.getPos(agent.origin)              # Panda vehicle frame: x right, y forward, z up
        w, h = sim.cfg.resolution
        return cls(width=w, height=h, hfov_deg=float(fov[0]), vfov_deg=float(fov[1]),
                   height_m=float(cam.getZ(sim.engine.render)), forward_m=float(rel.y),
                   lateral_m=float(-rel.x), pitch_deg=float(cam.getP(sim.engine.render)))

    # ---------------------------------------------------------------- geometry
    def column_bearing(self, u) -> np.ndarray:
        """Bearing (rad, + = left) of image column(s) as seen from the camera."""
        return np.arctan((self.cx - np.asarray(u, dtype=float)) / self.fx)

    def ground_point(self, u: float, v: float):
        """Back-project a pixel onto the road plane. Returns ego (x, y), or None at/above the horizon."""
        th = math.radians(self.pitch_deg)
        xn, yn = (u - self.cx) / self.fx, (v - self.cy) / self.fy
        down = yn * math.cos(th) - math.sin(th)                # downward component of the ray per unit Zc
        if down <= 1.0 / self.fy:
            return None
        t = self.height_m / down
        fwd = t * (math.cos(th) + yn * math.sin(th))
        return float(fwd + self.forward_m), float(-xn * t + self.lateral_m)

    def project_ego(self, pts) -> np.ndarray:
        """Ego (x, y[, z]) points -> pixel (u, v); NaN for points behind the camera."""
        p = np.atleast_2d(np.asarray(pts, dtype=float))
        if p.shape[1] == 2:
            p = np.column_stack([p, np.zeros(len(p))])
        th = math.radians(self.pitch_deg)
        dx, dz = p[:, 0] - self.forward_m, p[:, 2] - self.height_m
        zc = dx * math.cos(th) + dz * math.sin(th)
        yc = -(-dx * math.sin(th) + dz * math.cos(th))      # image y points down
        xc = -(p[:, 1] - self.lateral_m)
        with np.errstate(divide="ignore", invalid="ignore"):
            u = self.cx + self.fx * xc / zc
            v = self.cy + self.fy * yc / zc
        bad = zc <= 0.5
        u[bad] = np.nan
        v[bad] = np.nan
        return np.column_stack([u, v])

    def bearing_from_camera(self, ego_xy) -> np.ndarray:
        p = np.atleast_2d(np.asarray(ego_xy, dtype=float))
        return np.arctan2(p[:, 1] - self.lateral_m, p[:, 0] - self.forward_m)

    def as_dict(self) -> dict:
        return {"width": self.width, "height": self.height, "hfov_deg": self.hfov_deg, "vfov_deg": self.vfov_deg,
                "height_m": round(self.height_m, 3), "forward_m": round(self.forward_m, 3),
                "pitch_deg": round(self.pitch_deg, 3),
                "fx": round(self.fx, 2), "fy": round(self.fy, 2)}
