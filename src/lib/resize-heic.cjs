const { parentPort, workerData } = require("node:worker_threads");
const sharp = require("sharp");
const libheif = require("libheif-js/wasm-bundle.js");

// HEVC is unavailable in Sharp's portable binaries. Decode it off the API event loop.
async function resize() {
  const { buffer, edge, maxPixels, maxInputEdge } = workerData;
  const decoder = new libheif.HeifDecoder();
  const images = decoder.decode(buffer);
  if (images.length !== 1) throw new Error("Expected a single HEIC image");
  const [image] = images;
  const width = image.get_width();
  const height = image.get_height();
  if (!width || !height || width > maxInputEdge || height > maxInputEdge || width * height > maxPixels) {
    throw new Error("Unsupported HEIC dimensions");
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  await new Promise((resolve, reject) => {
    image.display({ data: rgba, width, height }, (display) => {
      if (display) resolve();
      else reject(new Error("Could not decode HEIC pixels"));
    });
  });
  const { data, info } = await sharp(rgba, { raw: { width, height, channels: 4 } })
    .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 82, effort: 3 })
    .toBuffer({ resolveWithObject: true });
  parentPort.postMessage({ data, width: info.width, height: info.height });
}

resize().catch(() => parentPort.postMessage(null));
