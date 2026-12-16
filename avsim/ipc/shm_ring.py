"""Shared-memory ring buffer for camera frames (single writer, many readers).

Frames are written into slot `frame_id % n_slots`. A per-slot sequence number
implements a seqlock so readers detect a concurrent overwrite and retry.
Avoids pickling ~1.5 MB frames through multiprocessing queues.
"""
from __future__ import annotations

import time
from dataclasses import dataclass
from multiprocessing import shared_memory

import numpy as np

# meta layout (float64): [latest_frame_id, then per slot: seq, frame_id, sim_time, wall_time]
_META_HEAD = 1
_META_PER_SLOT = 4


@dataclass(frozen=True)
class RingSpec:
    name: str
    height: int
    width: int
    n_slots: int = 4

    @property
    def frame_bytes(self) -> int:
        return self.height * self.width * 3


class FrameRing:
    def __init__(self, spec: RingSpec, create: bool):
        self.spec = spec
        self._owner = create
        size = spec.frame_bytes * spec.n_slots
        meta_size = 8 * (_META_HEAD + _META_PER_SLOT * spec.n_slots)
        if create:
            self._shm = shared_memory.SharedMemory(name=spec.name, create=True, size=size)
            self._meta_shm = shared_memory.SharedMemory(name=spec.name + "_m", create=True, size=meta_size)
        else:
            self._shm = shared_memory.SharedMemory(name=spec.name)
            self._meta_shm = shared_memory.SharedMemory(name=spec.name + "_m")
        self.frames = np.ndarray((spec.n_slots, spec.height, spec.width, 3), dtype=np.uint8, buffer=self._shm.buf)
        self.meta = np.ndarray((_META_HEAD + _META_PER_SLOT * spec.n_slots,), dtype=np.float64,
                               buffer=self._meta_shm.buf)
        if create:
            self.meta[:] = 0
            self.meta[0] = -1

    @classmethod
    def create(cls, spec: RingSpec) -> "FrameRing":
        return cls(spec, create=True)

    @classmethod
    def attach(cls, spec: RingSpec) -> "FrameRing":
        return cls(spec, create=False)

    def _slot_meta(self, slot: int) -> int:
        return _META_HEAD + _META_PER_SLOT * slot

    # ---------- writer ----------
    def write(self, frame: np.ndarray, frame_id: int, sim_time: float) -> None:
        slot = frame_id % self.spec.n_slots
        m = self._slot_meta(slot)
        self.meta[m] += 1  # odd -> writing
        h, w = frame.shape[:2]
        self.frames[slot, :h, :w] = frame[..., :3]
        self.meta[m + 1] = frame_id
        self.meta[m + 2] = sim_time
        self.meta[m + 3] = time.time()
        self.meta[m] += 1  # even -> stable
        self.meta[0] = frame_id

    # ---------- reader ----------
    @property
    def latest_id(self) -> int:
        return int(self.meta[0])

    def read(self, frame_id: int | None = None, out: np.ndarray | None = None):
        """Copy a frame out. Returns (frame, frame_id, sim_time, wall_time) or None if overwritten."""
        if frame_id is None:
            frame_id = self.latest_id
        if frame_id < 0:
            return None
        slot = frame_id % self.spec.n_slots
        m = self._slot_meta(slot)
        for _ in range(3):
            seq0 = self.meta[m]
            if int(seq0) % 2 == 1 or int(self.meta[m + 1]) != frame_id:
                time.sleep(0.0005)
                continue
            if out is None:
                out = np.empty((self.spec.height, self.spec.width, 3), dtype=np.uint8)
            np.copyto(out, self.frames[slot])
            sim_time, wall = float(self.meta[m + 2]), float(self.meta[m + 3])
            if self.meta[m] == seq0 and int(self.meta[m + 1]) == frame_id:
                return out, frame_id, sim_time, wall
        return None

    def close(self) -> None:
        # Drop numpy views before closing the mapping.
        self.frames = None
        self.meta = None
        self._shm.close()
        self._meta_shm.close()
        if self._owner:
            for s in (self._shm, self._meta_shm):
                try:
                    s.unlink()
                except FileNotFoundError:
                    pass
