"""Alpha-beta object tracks in the world frame (ego pose = localisation input).

Gives smoothed position and velocity per object id, hence relative velocity,
closing speed and time-to-collision.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np


@dataclass
class Track:
    pos: np.ndarray
    vel: np.ndarray = field(default_factory=lambda: np.zeros(2))
    last_t: float = 0.0
    hits: int = 1
    source: str | None = None

    def update(self, meas: np.ndarray, t: float, alpha: float, beta: float) -> None:
        dt = max(t - self.last_t, 1e-3)
        pred = self.pos + self.vel * dt
        r = meas - pred
        self.pos = pred + alpha * r
        self.vel = self.vel + (beta / dt) * r
        # Physical sanity: road users here move < 60 m/s
        sp = np.linalg.norm(self.vel)
        if sp > 60:
            self.vel *= 60 / sp
        self.last_t = t
        self.hits += 1


class TrackBank:
    def __init__(self, alpha: float = 0.5, beta: float = 0.15, timeout_s: float = 1.0):
        self.alpha, self.beta, self.timeout = alpha, beta, timeout_s
        self.tracks: dict[str, Track] = {}
        self._next_lidar = 1

    def reset(self) -> None:
        self.tracks.clear()
        self._next_lidar = 1

    def update(self, key: str, world_xy, t: float, source: str | None = None) -> Track:
        """A change of measurement source (monocular <-> LiDAR range) shifts the measured point by
        metres; the velocity estimate is restarted instead of absorbing that jump."""
        m = np.asarray(world_xy, dtype=float)
        tr = self.tracks.get(key)
        if tr is None or (source is not None and tr.source is not None and source != tr.source):
            tr = self.tracks[key] = Track(pos=m.copy(), last_t=t, source=source)
        else:
            tr.update(m, t, self.alpha, self.beta)
            tr.source = source
        return tr

    def match_lidar(self, world_xy, t: float, claimed: set, gate_m: float = 2.5) -> str:
        """Nearest-neighbour association for LiDAR-only clusters; returns a stable 'L<n>' key."""
        m = np.asarray(world_xy, dtype=float)
        best = None
        keys = [k for k in self.tracks if k.startswith("L") and k not in claimed]
        if keys:                                    # vectorised nearest predicted position (first on ties)
            trs = [self.tracks[k] for k in keys]
            pred = np.array([tr.pos for tr in trs]) + np.array([tr.vel for tr in trs]) * \
                np.array([t - tr.last_t for tr in trs])[:, None]
            d = np.hypot(pred[:, 0] - m[0], pred[:, 1] - m[1])
            i = int(np.argmin(d))
            if d[i] < gate_m:
                best = keys[i]
        if best is None:
            best = f"L{self._next_lidar}"
            self._next_lidar += 1
        return best

    def prune(self, t: float) -> None:
        for k in [k for k, tr in self.tracks.items() if t - tr.last_t > self.timeout]:
            del self.tracks[k]
