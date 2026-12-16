import time, torch, numpy as np, cv2
from ultralytics import YOLO
m = YOLO(r'C:/Users/Admin/Downloads/best.pt')
img = cv2.resize(cv2.imread('train/results.png'), (800, 450))
for dev, half, sz in [(0, False, 640), (0, True, 640), (0, False, 480), ('cpu', False, 640), ('cpu', False, 480)]:
    for _ in range(5): m.predict(img, imgsz=sz, device=dev, half=half, verbose=False)
    sp = []; wall = []
    for _ in range(30 if dev == 0 else 10):
        t = time.perf_counter(); r = m.track(img, persist=True, tracker='bytetrack.yaml', imgsz=sz, device=dev, half=half, verbose=False)[0]
        wall.append((time.perf_counter() - t) * 1000); sp.append([r.speed['preprocess'], r.speed['inference'], r.speed['postprocess']])
    sp = np.median(sp, 0); w = np.median(wall)
    print(f'{str(dev):>3} half={half!s:5} imgsz={sz}: pre {sp[0]:.1f} inf {sp[1]:.1f} post {sp[2]:.1f} | wall median {w:.1f} ms ({1000/w:.1f} FPS)')
