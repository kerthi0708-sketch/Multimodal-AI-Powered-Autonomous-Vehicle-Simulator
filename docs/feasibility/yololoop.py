import time, cv2, numpy as np
from ultralytics import YOLO
m = YOLO(r'C:/Users/Admin/Downloads/best.pt')
img = cv2.imread('fast2_fpv.png')
for _ in range(10): m.predict(img, imgsz=640, device=0, half=True, verbose=False)
t = time.perf_counter(); n = 0
while time.perf_counter() - t < 9:
    m.track(img, persist=True, tracker='bytetrack.yaml', imgsz=640, device=0, half=True, verbose=False); n += 1
print(f'YOLO26s FP16 + ByteTrack concurrently with sim: {n/(time.perf_counter()-t):.1f} FPS')
