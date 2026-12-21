// Encodes webcam frames for face recognition off the main thread (same reason as three/jpegworker.ts).
export {};                                           // a module, so its names stay its own
let canvas: OffscreenCanvas | null = null;

self.onmessage = async (e: MessageEvent<ImageBitmap>) => {
  const bmp = e.data;
  if (!canvas || canvas.width !== bmp.width || canvas.height !== bmp.height) canvas = new OffscreenCanvas(bmp.width, bmp.height);
  canvas.getContext("2d")!.drawImage(bmp, 0, 0); bmp.close();
  const jpeg = await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.88 })).arrayBuffer();
  const out = new Uint8Array(4 + jpeg.byteLength); out.set([70, 65, 67, 69]); out.set(new Uint8Array(jpeg), 4);    // "FACE" + JPEG
  (self as unknown as Worker).postMessage(out.buffer, [out.buffer]);
};
