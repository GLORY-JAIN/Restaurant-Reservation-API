const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB

const ALLOWED_TYPES = {
  "image/png": { ext: "png" },
  "image/jpeg": { ext: "jpg" },
  "application/pdf": { ext: "pdf" },
};

function detectMagicMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return null;
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // PDF: %PDF-
  if (buffer.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "application/pdf";
  }
  return null;
}

function readStreamWithLimit(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new Error(`File exceeds maximum size of ${maxBytes} bytes.`);
      err.statusCode = 413;
      req.resume();
      reject(err);
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error(`File exceeds maximum size of ${maxBytes} bytes.`);
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function resolveSafeStoragePath(storageDir, storageKey) {
  const root = path.resolve(storageDir);
  const candidate = path.resolve(root, storageKey);
  if (!candidate.startsWith(`${root}${path.sep}`)) {
    throw new Error("Resolved storage path escapes isolated storage root.");
  }
  return candidate;
}

function createAttachmentStorage({
  storageDir = path.join(os.tmpdir(), "restaurant-reservation-uploads"),
  fsOps = fs,
} = {}) {
  return {
    storageDir: path.resolve(storageDir),

    async saveBuffer({ buffer, ext }) {
      await fsOps.mkdir(this.storageDir, { recursive: true, mode: 0o750 });

      const attachmentId = `ATT_${crypto.randomUUID()}`;
      const storageKey = `${attachmentId}.${ext}`;
      const finalPath = resolveSafeStoragePath(this.storageDir, storageKey);
      const tempPath = resolveSafeStoragePath(
        this.storageDir,
        `.tmp-${storageKey}`
      );

      try {
        await fsOps.writeFile(tempPath, buffer, { mode: 0o640 });
        await fsOps.rename(tempPath, finalPath);
        return { attachmentId, storageKey };
      } catch (err) {
        await fsOps.rm(tempPath, { force: true }).catch(() => {});
        throw err;
      }
    },

    async readBuffer(storageKey) {
      const targetPath = resolveSafeStoragePath(this.storageDir, storageKey);
      return fsOps.readFile(targetPath);
    },
  };
}

module.exports = {
  MAX_UPLOAD_BYTES,
  ALLOWED_TYPES,
  detectMagicMime,
  readStreamWithLimit,
  resolveSafeStoragePath,
  createAttachmentStorage,
};
