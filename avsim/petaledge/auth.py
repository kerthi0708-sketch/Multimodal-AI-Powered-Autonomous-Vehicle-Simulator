"""Driver authentication: turns face results into LOCKED / UNLOCKED. Pure logic (the caller passes the time).

Unlock needs `frames_needed` of the last `frames_window` frames, all within `window_s`, to show the SAME authorized
person as the largest face, each above `min_similarity`, with `min_margin` over the second-best identity."""
from __future__ import annotations

from collections import deque

# Commands that stay available while locked: everything that stops the car or hands control back, and views.
SAFE_COMMANDS = {"stop", "manual", "cancel_turn", "status", "camera"}
TEXT = {"no_face": "No face in view", "too_far": "Move closer to the camera", "unknown": "Face not recognized",
        "low_confidence": "Not sure who this is. Face the camera in better light", "not_authorized": "This person may not drive this car",
        "match": "Authorized driver. Hold still", "setup": "Choose who may drive this car"}


class DriverAuth:
    def __init__(self, cfg: dict):
        self.cfg, self.mode, self.authorized = cfg, cfg["mode"], list(cfg["authorized"])
        self.page: str | None = None
        self.lock("Vehicle locked")

    # ---- state
    @property
    def locked(self) -> bool:
        return self.mode == "enforce" and self.driver is None

    def lock(self, reason: str) -> None:
        self.driver: str | None = None
        self.similarity: float | None = None
        self.status, self.reason = ("setup", TEXT["setup"]) if not self.authorized else ("locked", reason)
        self.hits: deque = deque(maxlen=int(self.cfg["frames_window"]))

    def open_page(self, page: str) -> None:
        """A new page load always starts locked; the same page reconnecting keeps its state."""
        if page != self.page:
            self.page = page
            self.lock("Vehicle locked")

    def may_set_authorized(self) -> bool:
        return not self.locked or not self.authorized            # first-time setup, or an authenticated driver

    def set_authorized(self, labels: list[str], known: list[str]) -> str | None:
        """Returns an error text, or None when the new list is in force."""
        if not self.may_set_authorized():
            return "Unlock the car first to change who may drive it"
        labels = list(dict.fromkeys(str(x) for x in labels))
        if not labels:
            return "Choose at least one person"
        if [x for x in labels if x not in known]:
            return "That person is not enrolled in the face model"
        self.authorized = labels
        if self.driver is None or self.driver not in labels:
            self.lock("Vehicle locked")
        return None

    def refuses(self, command: str, args: dict | None = None) -> bool:
        if command == "ignition" and (args or {}).get("on") is False:
            return False
        return self.locked and command not in SAFE_COMMANDS

    # ---- evidence
    def classify(self, faces: list[dict]) -> tuple[str, dict | None]:
        if not faces:
            return "no_face", None
        f, c = faces[0], self.cfg                                # largest face
        if f["eye_px"] < c["min_eye_px"]:
            return "too_far", f
        if f["label"] is None:
            return "unknown", f
        if f["similarity"] < c["min_similarity"] or f["margin"] < c["min_margin"]:
            return "low_confidence", f
        return ("match" if f["label"] in self.authorized else "not_authorized"), f

    def observe(self, faces: list[dict], now: float) -> bool:
        """Add one frame's result. True exactly once, on the frame that unlocks the car."""
        if not self.locked or not self.authorized:
            return False
        kind, f = self.classify(faces)
        self.status, self.reason = kind, TEXT[kind]
        self.similarity = f["similarity"] if f else None
        self.hits.append((now, f["label"] if kind == "match" else None, self.similarity))
        if kind != "match":
            return False
        same = [s for t, label, s in self.hits if label == f["label"] and now - t <= self.cfg["window_s"]]
        if len(same) < self.cfg["frames_needed"]:
            return False
        self.driver, self.similarity = f["label"], round(sum(same) / len(same), 4)
        self.status, self.reason = "authenticated", "Driver authenticated"
        return True

    def progress(self, now: float) -> int:
        labels = [label for t, label, _ in self.hits if label and now - t <= self.cfg["window_s"]]
        return min(int(self.cfg["frames_needed"]), max((labels.count(x) for x in set(labels)), default=0))

    def snapshot(self, now: float) -> dict:
        return {"mode": self.mode, "locked": self.locked, "status": self.status, "reason": self.reason, "driver": self.driver,
                "similarity": self.similarity, "progress": self.progress(now), "needed": self.cfg["frames_needed"],
                "min_similarity": self.cfg["min_similarity"], "authorized": self.authorized, "can_edit": self.may_set_authorized()}
