// JPEG encoder worker for the AI camera. Chrome runs a main-thread OffscreenCanvas.convertToBlob in idle time,
// so a busy render loop (many animated pedestrians) delayed every encode to 150-700 ms. Here the flip,
// putImageData and encode run on their own thread.
let canvas: OffscreenCanvas | null = null, ctx: OffscreenCanvasRenderingContext2D | null = null, img: ImageData | null = null;

self.onmessage = async (e: MessageEvent<{ id: number; px: ArrayBuffer; w: number; h: number; q: number }>) => {
  const { id, px, w, h, q } = e.data;
  if (!canvas || canvas.width !== w || canvas.height !== h) {
    canvas = new OffscreenCanvas(w, h); ctx = canvas.getContext("2d", { willReadFrequently: true })!; img = new ImageData(w, h);
  }
  const src = new Uint8Array(px), row = w * 4, d = img!.data;
  for (let y = 0; y < h; y++) d.set(src.subarray((h - 1 - y) * row, (h - y) * row), y * row);   // GL rows are bottom-up
  ctx!.putImageData(img!, 0, 0);
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: q });
  (self as unknown as Worker).postMessage({ id, blob });
};
