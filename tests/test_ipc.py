import multiprocessing as mp
import os

import numpy as np

from avsim.ipc.shm_ring import FrameRing, RingSpec


def _reader(spec, frame_id, q):
    ring = FrameRing.attach(spec)
    got = ring.read(frame_id)
    q.put(None if got is None else (int(got[0].sum()), got[1], got[2]))
    ring.close()


def test_ring_roundtrip_across_processes():
    spec = RingSpec(name=f"avsim_test_{os.getpid()}", height=54, width=96, n_slots=4)
    ring = FrameRing.create(spec)
    try:
        frame = np.random.default_rng(0).integers(0, 255, (54, 96, 3), dtype=np.uint8)
        ring.write(frame, frame_id=7, sim_time=1.25)
        assert ring.latest_id == 7
        ctx = mp.get_context("spawn")
        q = ctx.Queue()
        p = ctx.Process(target=_reader, args=(spec, 7, q))
        p.start()
        res = q.get(timeout=60)
        p.join(timeout=30)
        assert res == (int(frame.sum()), 7, 1.25)
    finally:
        ring.close()


def test_overwritten_slot_is_detected():
    spec = RingSpec(name=f"avsim_test2_{os.getpid()}", height=4, width=4, n_slots=2)
    ring = FrameRing.create(spec)
    try:
        f = np.zeros((4, 4, 3), np.uint8)
        ring.write(f, 1, 0.0)
        ring.write(f, 3, 0.0)  # same slot as id 1
        assert ring.read(1) is None
        assert ring.read(3) is not None
    finally:
        ring.close()
