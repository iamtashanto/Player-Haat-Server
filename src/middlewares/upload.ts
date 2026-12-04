import type { RequestHandler } from "express";
import multer, { MulterError } from "multer";
import { AppError } from "../lib/errors.js";
import { sniffImageType } from "../lib/image-sniff.js";
import { MAX_IMAGE_BYTES } from "../lib/prepare-image.js";

const GENERIC_MIME = "application/octet-stream"; // Existing mobile clients use this for multipart files.
const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", GENERIC_MIME]);
const MAX_UPLOADS = 8;
const MAX_MULTIPART_BYTES = MAX_IMAGE_BYTES + 64 * 1024;
let activeUploads = 0;

const parser = multer({
  storage: multer.memoryStorage(),
  // Busboy reports its limit when reached, so allow the advertised 5 MiB exactly.
  limits: { fileSize: MAX_IMAGE_BYTES + 1, files: 1, fields: 1, parts: 3, fieldSize: 64, fieldNameSize: 32 },
  fileFilter: (_req, file, cb) =>
    ALLOWED_MIME.has(file.mimetype)
      ? cb(null, true)
      : cb(new AppError("MEDIA_UNSUPPORTED_TYPE", 415, "Only JPEG, PNG, WebP and HEIC images are allowed")),
}).single("file");

/** Parse one bounded multipart image before the service decodes and stores it. */
export const imageUpload = (allowedField?: "type"): RequestHandler => (req, res, next) => {
  if (Number(req.headers["content-length"]) > MAX_MULTIPART_BYTES) {
    return next(new AppError("MEDIA_TOO_LARGE", 413, "Image must be at most 5 MB"));
  }
  if (activeUploads >= MAX_UPLOADS) {
    return next(new AppError("SERVICE_UNAVAILABLE", 503, "Uploads are busy. Please try again shortly"));
  }

  activeUploads++;
  res.once("close", () => { activeUploads--; });
  parser(req, res, (err: unknown) => {
    if (err instanceof AppError) return next(err);
    if (err instanceof MulterError && err.code === "LIMIT_FILE_SIZE") {
      return next(new AppError("MEDIA_TOO_LARGE", 413, "Image must be at most 5 MB"));
    }
    if (err) return next(new AppError("MEDIA_INVALID_UPLOAD", 422, "Send one image in a valid multipart upload"));
    if (!req.file) return next(new AppError("MEDIA_FILE_REQUIRED", 422, "Send an image in the file field"));

    if (Object.keys(req.body ?? {}).some((name) => name !== allowedField)) {
      return next(new AppError("MEDIA_INVALID_UPLOAD", 422, "Unexpected upload field"));
    }
    const actual = sniffImageType(req.file.buffer);
    const declared = req.file.mimetype === "image/heif" ? "image/heic" : req.file.mimetype;
    if (!actual || (declared !== GENERIC_MIME && declared !== actual)) {
      return next(new AppError("MEDIA_UNSUPPORTED_TYPE", 415, "File content does not match a supported image type"));
    }
    next();
  });
};
