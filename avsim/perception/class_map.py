"""Map raw YOLO classes to functional categories used by the driving logic.

The raw class and confidence are always shown to the user unchanged; only the
decision engine uses these categories. This absorbs the sim-to-real domain gap
(e.g. MetaDrive sedans detected as 'auto_rickshaw' are still VEHICLEs).
"""
VEHICLE = "VEHICLE"
VRU = "VRU"  # vulnerable road user
TRAFFIC_CONTROL = "TRAFFIC_CONTROL"
UNCLASSIFIED = "UNCLASSIFIED"  # LiDAR-only obstacle with no camera match

CLASS_TO_CATEGORY = {
    "car": VEHICLE,
    "truck": VEHICLE,
    "auto_rickshaw": VEHICLE,
    "tempo": VEHICLE,
    # Two-wheelers and animals get the more conservative VRU margins.
    "motorcycle": VRU,
    "bicycle": VRU,
    "pedestrian": VRU,
    "animal": VRU,
    "traffic_signal": TRAFFIC_CONTROL,
    "traffic_sign": TRAFFIC_CONTROL,
    # pretrained COCO model (Three.js adapter default)
    "bus": VEHICLE,
    "train": VEHICLE,
    "person": VRU,
    "cow": VRU,
    "dog": VRU,
    "horse": VRU,
    "sheep": VRU,
    "cat": VRU,
    "traffic light": TRAFFIC_CONTROL,
    "stop sign": TRAFFIC_CONTROL,
}


def category_of(raw_class: str) -> str:
    return CLASS_TO_CATEGORY.get(raw_class, UNCLASSIFIED)
