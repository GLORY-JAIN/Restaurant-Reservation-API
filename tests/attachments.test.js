const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  resolveSafeStoragePath,
  createAttachmentStorage,
} = require("../attachmentStorage");
const { createApp } = require("../server");

const VALID_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF");
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

async function startAttachmentTestApp(t, extra = {}) {
  const storageDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "restaurant-upload-test-")
  );
  const attachmentStorage =
    extra.attachmentStorage || createAttachmentStorage({ storageDir });

  const app = createApp({
    now: () => new Date("2026-12-25T12:00:00Z"),
    attachmentStorage,
    maxUploadBytes: extra.maxUploadBytes ?? 1024,
    staffApiKey: "staff-test-secret",
    initialReservations: extra.initialReservations || [
      {
        reservationId: "RES1",
        customerName: "Aarav Mehta",
        phone: "9876543210",
        date: "2026-12-25",
        time: "19:00",
        partySize: 8,
        status: "CONFIRMED",
      },
      {
        reservationId: "RES2",
        customerName: "Riya Verma",
        phone: "9876543299",
        date: "2026-12-25",
        time: "20:00",
        partySize: 4,
        status: "CANCELLED",
      },
    ],
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(storageDir, { recursive: true, force: true });
  });

  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, storageDir };
}

test("Upload stores PDF under server-generated UUID inside isolated dir and enforces access checks", async (t) => {
  const { baseUrl, storageDir } = await startAttachmentTestApp(t);

  // 1. Valid upload with untrusted x-file-name traversal header (must be ignored)
  const uploadRes = await fetch(`${baseUrl}/api/reservations/RES1/attachments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "x-customer-phone": "9876543210",
      "x-file-name": "../../server.js",
    },
    body: VALID_PDF,
  });
  assert.equal(uploadRes.status, 201);
  const uploadBody = await uploadRes.json();
  assert.match(uploadBody.attachment.storageKey, /^ATT_[0-9a-f-]+\.pdf$/i);

  const storedFiles = await fs.readdir(storageDir);
  assert.deepEqual(storedFiles, [uploadBody.attachment.storageKey]);

  // 2. Unauthenticated (401) and wrong-customer (403) downloads are blocked
  const unauthGet = await fetch(
    `${baseUrl}/api/reservations/RES1/attachments/${uploadBody.attachment.attachmentId}`
  );
  assert.equal(unauthGet.status, 401);

  const wrongUserGet = await fetch(
    `${baseUrl}/api/reservations/RES1/attachments/${uploadBody.attachment.attachmentId}`,
    { headers: { "x-customer-phone": "1111111111" } }
  );
  assert.equal(wrongUserGet.status, 403);

  // 3. Owner download returns nosniff + attachment disposition + exact bytes
  const ownerGet = await fetch(
    `${baseUrl}/api/reservations/RES1/attachments/${uploadBody.attachment.attachmentId}`,
    { headers: { "x-customer-phone": "9876543210" } }
  );
  assert.equal(ownerGet.status, 200);
  assert.equal(ownerGet.headers.get("x-content-type-options"), "nosniff");
  assert.match(
    ownerGet.headers.get("content-disposition") || "",
    /^attachment; filename="ATT_.*\.pdf"$/
  );
  const downloaded = Buffer.from(await ownerGet.arrayBuffer());
  assert.deepEqual(downloaded, VALID_PDF);

  // 4. Path escape helper rejects traversal
  assert.throws(
    () => resolveSafeStoragePath(storageDir, "../../server.js"),
    /escapes isolated storage root/
  );
});

test("Rejects spoofed magic bytes (415), unsupported MIME (415), oversize (413), and cancelled bookings (409)", async (t) => {
  const { baseUrl } = await startAttachmentTestApp(t, { maxUploadBytes: 64 });

  // Spoofed script claiming image/png -> rejected by magic-byte check
  const spoofedRes = await fetch(`${baseUrl}/api/reservations/RES1/attachments`, {
    method: "POST",
    headers: {
      "Content-Type": "image/png",
      "x-customer-phone": "9876543210",
    },
    body: Buffer.from("<script>alert(1)</script>"),
  });
  assert.equal(spoofedRes.status, 415);

  // Unsupported Content-Type -> 415
  const htmlRes = await fetch(`${baseUrl}/api/reservations/RES1/attachments`, {
    method: "POST",
    headers: {
      "Content-Type": "text/html",
      "x-customer-phone": "9876543210",
    },
    body: Buffer.from("<html>hi</html>"),
  });
  assert.equal(htmlRes.status, 415);

  // Oversized file (> 64 bytes) -> 413
  const bigPng = Buffer.concat([VALID_PNG, Buffer.alloc(100, 0x41)]);
  const bigRes = await fetch(`${baseUrl}/api/reservations/RES1/attachments`, {
    method: "POST",
    headers: {
      "Content-Type": "image/png",
      "x-customer-phone": "9876543210",
    },
    body: bigPng,
  });
  assert.equal(bigRes.status, 413);

  // Upload to CANCELLED reservation -> 409
  const cancelledRes = await fetch(`${baseUrl}/api/reservations/RES2/attachments`, {
    method: "POST",
    headers: {
      "Content-Type": "image/png",
      "x-customer-phone": "9876543299",
    },
    body: VALID_PNG,
  });
  assert.equal(cancelledRes.status, 409);
});

test("Storage failure cleans up temp file and leaves reservation attachments unchanged (500)", async (t) => {
  const storageDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "restaurant-upload-fail-")
  );
  let rmCalled = false;

  const failingStorage = createAttachmentStorage({
    storageDir,
    fsOps: {
      mkdir: fs.mkdir,
      writeFile: async () => {
        throw new Error("ENOSPC: no space left on device");
      },
      rename: fs.rename,
      rm: async (...args) => {
        rmCalled = true;
        return fs.rm(...args);
      },
      readFile: fs.readFile,
    },
  });

  const { baseUrl } = await startAttachmentTestApp(t, {
    attachmentStorage: failingStorage,
  });
  t.after(() => fs.rm(storageDir, { recursive: true, force: true }));

  const failRes = await fetch(`${baseUrl}/api/reservations/RES1/attachments`, {
    method: "POST",
    headers: {
      "Content-Type": "image/png",
      "x-customer-phone": "9876543210",
    },
    body: VALID_PNG,
  });
  assert.equal(failRes.status, 500);
  assert.equal(rmCalled, true);

  // Confirm no broken attachment metadata was committed to RES1
  const detailsRes = await fetch(`${baseUrl}/api/reservations/RES1`);
  const details = await detailsRes.json();
  assert.equal(details.reservation.attachments.length, 0);
});
