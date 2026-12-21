// Isolated compatibility path for an older Chrome extension that can only
// capture a native viewport. The bridge bounds dimensions and worker count.
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

if (parentPort && workerData?.base64) {
  const { PNG } = createRequire(import.meta.url)("pngjs");
  const src = PNG.sync.read(Buffer.from(workerData.base64, "base64"));
  const { width: w, height: h } = src;
  if (w !== workerData.width || h !== workerData.height || w * h > 34_000_000)
    throw new Error("Unexpected screenshot size");
  const ratio = Math.min(1, 1920 / w, 1080 / h);
  const width = Math.max(1, Math.round(w * ratio));
  const height = Math.max(1, Math.round(h * ratio));
  const out = new PNG({ width, height });
  // Average source pixels by coverage. The bins partition the entire image,
  // including the far edge when a dimension is odd.
  for (let y = 0; y < height; y++) {
    const top = y * h / height, bottom = (y + 1) * h / height;
    for (let x = 0; x < width; x++) {
      const left = x * w / width, right = (x + 1) * w / width;
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = Math.floor(top); j < bottom; j++) {
        const dy = Math.min(j + 1, bottom) - Math.max(j, top);
        for (let i = Math.floor(left); i < right; i++) {
          const area = dy * (Math.min(i + 1, right) - Math.max(i, left));
          const k = 4 * (j * w + i), weight = area * src.data[k + 3];
          r += src.data[k] * weight;
          g += src.data[k + 1] * weight;
          b += src.data[k + 2] * weight;
          a += weight;
        }
      }
      const dst = 4 * (y * width + x);
      out.data[dst] = Math.round(r / (a || 1));
      out.data[dst + 1] = Math.round(g / (a || 1));
      out.data[dst + 2] = Math.round(b / (a || 1));
      out.data[dst + 3] = Math.round(a / ((right - left) * (bottom - top)));
    }
  }
  parentPort.postMessage(PNG.sync.write(out, { deflateLevel: 3 }).toString("base64"));
}
