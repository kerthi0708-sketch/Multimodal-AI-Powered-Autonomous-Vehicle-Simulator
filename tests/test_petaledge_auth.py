"""Driver authentication rules. Face results here are constructed to test the decision logic only; the running
simulator only ever gets them from the face model."""
import pytest

from avsim.petaledge.auth import DriverAuth

CFG = {"mode": "enforce", "authorized": ["ann"], "min_similarity": 0.45, "min_margin": 0.08, "min_eye_px": 36, "frames_needed": 3,
       "frames_window": 5, "window_s": 4.0}


def face(label="ann", sim=0.6, margin=0.4, eye=60):
    return {"label": label, "best": label or "ann", "similarity": sim, "margin": margin, "eye_px": eye, "det": 0.9, "box": [0, 0, 1, 1]}


def auth(**kw):
    a = DriverAuth({**CFG, **kw})
    a.open_page("p1")
    return a


def feed(a, frames, t0=0.0, dt=0.3):
    return [a.observe(f, t0 + i * dt) for i, f in enumerate(frames)]


def test_starts_locked_and_unlocks_once_after_three_matching_frames():
    a = auth()
    assert a.locked
    assert feed(a, [[face()]] * 6) == [False, False, True, False, False, False]
    assert not a.locked and a.driver == "ann" and a.similarity == 0.6


@pytest.mark.parametrize("frame,status", [
    ([], "no_face"), ([face(None, 0.1)], "unknown"), ([face(sim=0.35)], "low_confidence"), ([face(margin=0.02)], "low_confidence"),
    ([face("bob", 0.9)], "not_authorized"), ([face(eye=20)], "too_far"), ([face("bob", 0.9), face()], "not_authorized")])
def test_never_unlocks_on(frame, status):
    a = auth()
    assert not any(feed(a, [frame] * 40)) and a.locked and a.status == status


def test_mixed_or_slow_evidence_does_not_unlock():
    a = auth(authorized=["ann", "bob"])
    assert not any(feed(a, [[face("ann")], [face("bob")], [face("ann")], [face("bob")]]))          # two people, two frames each
    a = auth()
    assert not any(feed(a, [[face()], [], [], [], [face()], [], []]))                              # 1 of any 5 frames
    assert not any(feed(auth(), [[face()]] * 4, dt=2.5))                                           # spread over too long


def test_empty_driver_list_never_unlocks_and_allows_first_setup_only():
    a = auth(authorized=[])
    assert not any(feed(a, [[face()]] * 10)) and a.status == "setup"
    assert a.set_authorized(["nobody"], ["ann", "bob"]) and a.set_authorized([], ["ann"])
    assert a.set_authorized(["ann"], ["ann", "bob"]) is None
    assert a.set_authorized(["bob"], ["ann", "bob"]) and a.authorized == ["ann"]                   # locked: list is closed
    assert feed(a, [[face()]] * 3)[-1]
    assert a.set_authorized(["bob"], ["ann", "bob"]) is None and a.locked                          # driver removed: locks


def test_reload_locks_but_reconnect_keeps_state():
    a = auth()
    feed(a, [[face()]] * 3)
    a.open_page("p1")
    assert not a.locked
    a.open_page("p2")
    assert a.locked


def test_commands_while_locked():
    a = auth()
    for c in ("ignition", "autopilot", "resume", "gear", "set_speed", "turn_left", "turn_right", "headlights", "horn", "record"):
        assert a.refuses(c), c
    for c in ("stop", "manual", "cancel_turn", "status", "camera"):
        assert not a.refuses(c), c
    assert not a.refuses("ignition", {"on": False}) and a.refuses("ignition", {"on": True})
    feed(a, [[face()]] * 3)
    assert not a.refuses("ignition")
    for mode in ("off", "test"):
        assert not auth(mode=mode).refuses("ignition")


def test_server_withholds_autopilot_from_a_locked_car_with_a_running_engine(monkeypatch):
    from avsim.petaledge import api
    monkeypatch.setattr(api.PE, "auth", auth())
    reply = lambda: {"type": "ai", "action": {"steer": 0.1}, "can_engage": True}
    on, off = {"vehicle": {"ignition": True}}, {"vehicle": {"ignition": False}}
    assert api.guard_reply(on, reply()) == {"type": "ai", "action": None, "can_engage": False}
    assert api.guard_reply(off, reply()) == reply()
    assert api.refuses("autopilot", {}) and not api.refuses("stop", {})
    feed(api.PE.auth, [[face()]] * 3)
    assert api.guard_reply(on, reply()) == reply()
