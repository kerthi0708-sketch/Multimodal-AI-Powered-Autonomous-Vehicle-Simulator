from ultralytics import YOLO; import cv2
m = YOLO(r'C:/Users/Admin/Downloads/best.pt')
for f in ['frame_offscreen.png', 'frame_offscreen_end.png']:
    r = m.predict(f, imgsz=640, conf=0.25, device=0, verbose=False)[0]
    print(f, [(m.names[int(c)], round(float(s), 2)) for c, s in zip(r.boxes.cls, r.boxes.conf)])
    cv2.imwrite('det_' + f, r.plot())
