
import cv2
import torch
from ultralytics import YOLO


class OptimizedPerception:

    def __init__(self, model_path):

        self.model = YOLO(model_path)
        self.device = 0 if torch.cuda.is_available() else "cpu"
        self.half = torch.cuda.is_available()

    def process_frame(self, frame, visualize=False):

        height, width = frame.shape[:2]

        result = self.model.track(
            frame,
            persist=True,
            tracker="bytetrack.yaml",
            imgsz=640,
            half=self.half,
            conf=0.25,
            device=self.device,
            verbose=False
        )[0]

        objects = []

        if result.boxes is not None:

            boxes = result.boxes.cpu()

            coordinates = boxes.xyxy.numpy()
            classes = boxes.cls.numpy()
            scores = boxes.conf.numpy()

            ids = (
                boxes.id.numpy()
                if boxes.id is not None
                else [None] * len(boxes)
            )

            for bbox, cls, score, track_id in zip(
                coordinates, classes, scores, ids
            ):

                x1, y1, x2, y2 = map(int, bbox)

                center_x = ((x1 + x2) / 2) / width

                position = (
                    "LEFT" if center_x < 0.35
                    else "RIGHT" if center_x > 0.65
                    else "CENTER"
                )

                objects.append({
                    "class": self.model.names[int(cls)],
                    "track_id": int(track_id)
                    if track_id is not None else None,
                    "confidence": round(float(score), 3),
                    "bbox": [x1, y1, x2, y2],
                    "position": position,
                    "area_ratio": round(
                        ((x2-x1)*(y2-y1))/(width*height), 4
                    )
                })

        annotated = result.plot() if visualize else None

        return annotated, objects
