import { Worker } from "node:worker_threads";
import sharp, { type Sharp } from "sharp";
import { AppError } from "./errors.js";
import { sniffImageType, type ImageMime } from "./image-sniff.js";
import type { ImageKind } from "./storage/types.js";

const MAX_INPUT_PIXELS = 32_000_000;
const MAX_INPUT_EDGE = 12_000;
const MAX_PROCESSING = 2;
const PROCESSING_SECONDS = 10;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const MAX_EDGE: Record<ImageKind, number> = {
  avatar: 512,
  "team-logo": 512,
  "recruiter-logo": 512,
  "player-photo": 1600,
  "player-cover": 1800,
  "verification-doc": 2400,
};

let processing = 0;

function resizeHeic(buffer: Buffer, edge: number): Promise<{ data: Buffer; info: { width: number; height: number } }> {
  const worker = new Worker(new URL("./resize-heic.cjs", import.meta.url), {
    execArgv: [],
    workerData: { buffer, edge, maxPixels: MAX_INPUT_PIXELS, maxInputEdge: MAX_INPUT_EDGE },
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new AppError("MEDIA_INVALID_UPLOAD", 422, "Image processing timed out"));
    }, PROCESSING_SECONDS * 1000);
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("HEIC decoder exited without returning an image"));
    });
    worker.once("message", (result: { data: Uint8Array; width: number; height: number } | null) => {
      if (!result) return reject(new Error("Invalid HEIC image"));
      const { data, width, height } = result;
      resolve({ data: Buffer.from(data.buffer, data.byteOffset, data.byteLength), info: { width, height } });
    });
  });
}

async function openImage(buffer: Buffer, edge: number): Promise<Sharp> {
  const image = sharp(buffer, { failOn: "warning", limitInputPixels: MAX_INPUT_PIXELS }).timeout({ seconds: PROCESSING_SECONDS });
  const meta = await image.metadata();
  if (!meta.width || !meta.height || meta.width > MAX_INPUT_EDGE || meta.height > MAX_INPUT_EDGE || (meta.pages ?? 1) > 1) {
    throw new Error("Unsupported image dimensions or frame count");
  }
  return image.autoOrient().resize(edge, edge, { fit: "inside", withoutEnlargement: true });
}

/** Decode and re-encode client images before they reach either the public or private store. */
export async function prepareImage(buffer: Buffer, kind: ImageKind) {
  if (buffer.length > MAX_IMAGE_BYTES) throw new AppError("MEDIA_TOO_LARGE", 413, "Image must be at most 5 MB");
  const inputMime = sniffImageType(buffer);
  const document = kind === "verification-doc";
  if (!inputMime || (document && inputMime === "image/heic")) {
    throw new AppError("MEDIA_UNSUPPORTED_TYPE", 415, document
      ? "Documents must be JPEG, PNG or WebP images"
      : "Image must be JPEG, PNG, WebP or HEIC");
  }
  if (processing >= MAX_PROCESSING) {
    throw new AppError("SERVICE_UNAVAILABLE", 503, "Image processing is busy. Please try again shortly");
  }

  processing++;
  try {
    const mime: ImageMime = document ? inputMime : "image/webp";
    const edge = MAX_EDGE[kind];
    let output: Awaited<ReturnType<typeof resizeHeic>>;
    if (inputMime === "image/heic") {
      output = await resizeHeic(buffer, edge);
    } else {
      const image = await openImage(buffer, edge);
      if (mime === "image/png") image.png({ compressionLevel: 8 });
      else if (mime === "image/jpeg") image.jpeg({ quality: 92, chromaSubsampling: "4:4:4" });
      else image.webp({ quality: document ? 92 : 82, effort: 3 });
      output = await image.toBuffer({ resolveWithObject: true });
    }
    const { data, info } = output;
    if (data.length > MAX_IMAGE_BYTES) {
      throw new AppError("MEDIA_TOO_LARGE", 413, "Processed image must be at most 5 MB");
    }
    return { buffer: data, mime, width: info.width, height: info.height, bytes: data.length };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError("MEDIA_INVALID_UPLOAD", 422, "Image is corrupt or exceeds the supported dimensions");
  } finally {
    processing--;
  }
}
