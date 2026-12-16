
import cv2
import argparse
from pathlib import Path
from perception.perception_engine import OptimizedPerception

parser = argparse.ArgumentParser()
parser.add_argument("--video", required=True)
args = parser.parse_args()

root = Path(__file__).resolve().parent

engine = OptimizedPerception(
    str(root / "models/best.pt")
)

cap = cv2.VideoCapture(args.video)

if not cap.isOpened():
    raise RuntimeError("Unable to open video")

try:
    while True:
        ret, frame = cap.read()

        if not ret:
            break

        frame = cv2.resize(frame, (1280, 720))

        annotated, objects = engine.process_frame(
            frame, visualize=True
        )

        cv2.imshow("Vehicle Perception", annotated)

        if cv2.waitKey(1) & 0xFF == ord("q"):
            break

finally:
    cap.release()
    cv2.destroyAllWindows()
