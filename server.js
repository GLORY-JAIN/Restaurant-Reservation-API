const express = require("express");
const {
  TOTAL_TABLES,
  validatePartySize,
  validateDateTime,
  getSlotAvailability,
  validateCancellation,
} = require("./reservationRules");
const {
  MAX_UPLOAD_BYTES,
  ALLOWED_TYPES,
  detectMagicMime,
  readStreamWithLimit,
  createAttachmentStorage,
} = require("./attachmentStorage");
const { buildKnowledgeChunks } = require("./reservationKnowledgeBase");
const {
  createLocalSemanticEmbedder,
  createSemanticSearchService,
} = require("./semanticSearch");

const PORT = 3000;

function authorizeAttachmentAccess(req, reservation, staffApiKey) {
  const customerPhone = req.headers["x-customer-phone"];
  const staffKey = req.headers["x-staff-key"];

  if (!customerPhone && !staffKey) {
    return {
      ok: false,
      status: 401,
      message: "Authentication header (x-customer-phone or x-staff-key) is required.",
    };
  }

  if (
    (staffKey && staffKey === staffApiKey) ||
    (customerPhone && String(customerPhone) === reservation.phone)
  ) {
    return { ok: true };
  }

  return {
    ok: false,
    status: 403,
    message: "Forbidden: caller does not have access to this reservation.",
  };
}

function createApp({
  initialReservations = [],
  totalTables = TOTAL_TABLES,
  now = () => new Date(),
  attachmentStorage = createAttachmentStorage(),
  maxUploadBytes = MAX_UPLOAD_BYTES,
  staffApiKey = process.env.STAFF_API_KEY || "staff-local-key",
  semanticEmbedder = createLocalSemanticEmbedder(),
  semanticSearch = createSemanticSearchService({
    chunks: buildKnowledgeChunks(),
    embedder: semanticEmbedder,
  }),
} = {}) {
  const app = express();
  app.use(express.json());

  // Isolated per-app-instance in-memory storage for clean test isolation
  const reservations = initialReservations.map((r) => ({
    ...r,
    attachments: Array.isArray(r.attachments) ? [...r.attachments] : [],
  }));
  let nextId = reservations.length + 1;

  app.get("/", (req, res) => {
    res.json({
      success: true,
      message: "Restaurant Reservation API is running!",
    });
  });

  // API 1: Check Table Availability
  app.get("/api/availability", (req, res) => {
    const { date, time, partySize } = req.query;

    if (!date || !time || !partySize) {
      return res.status(400).json({
        success: false,
        message: "Date, time and party size are required.",
      });
    }

    const partyCheck = validatePartySize(partySize);
    if (!partyCheck.ok) {
      return res.status(partyCheck.status).json({
        success: false,
        message: partyCheck.message,
      });
    }

    const dateCheck = validateDateTime(date, time, now);
    if (!dateCheck.ok) {
      return res.status(dateCheck.status).json({
        success: false,
        message: dateCheck.message,
      });
    }

    const slot = getSlotAvailability(reservations, {
      date,
      time,
      partySize: partyCheck.guests,
      totalTables,
    });

    res.status(200).json({
      success: true,
      date,
      time,
      partySize: partyCheck.guests,
      available: slot.available,
      availableTables: slot.availableTables,
    });
  });

  // API 2: Create Reservation
  app.post("/api/reservations", (req, res) => {
    const { customerName, phone, date, time, partySize } = req.body;

    if (!customerName || !phone || !date || !time || partySize === undefined) {
      return res.status(400).json({
        success: false,
        message: "All reservation fields are required.",
      });
    }

    if (typeof customerName !== "string" || !customerName.trim()) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid customer name.",
      });
    }

    if (!/^\d{10}$/.test(String(phone))) {
      return res.status(400).json({
        success: false,
        message: "Phone number must contain exactly 10 digits.",
      });
    }

    const partyCheck = validatePartySize(partySize);
    if (!partyCheck.ok) {
      return res.status(partyCheck.status).json({
        success: false,
        message: partyCheck.message,
      });
    }

    const dateCheck = validateDateTime(date, time, now);
    if (!dateCheck.ok) {
      return res.status(dateCheck.status).json({
        success: false,
        message: dateCheck.message,
      });
    }

    const slot = getSlotAvailability(reservations, {
      date,
      time,
      partySize: partyCheck.guests,
      totalTables,
    });

    if (!slot.available) {
      return res.status(409).json({
        success: false,
        error: {
          code: "TABLE_NOT_AVAILABLE",
          message: "No tables are available for the selected date and time.",
        },
      });
    }

    const reservation = {
      reservationId: `RES${nextId++}`,
      customerName: customerName.trim(),
      phone: String(phone),
      date,
      time,
      partySize: partyCheck.guests,
      status: "CONFIRMED",
      attachments: [],
    };

    reservations.push(reservation);

    res.status(201).json({
      success: true,
      message: "Reservation created successfully.",
      reservation,
    });
  });

  // API 3: Get Reservation Details
  app.get("/api/reservations/:reservationId", (req, res) => {
    const reservation = reservations.find(
      (r) => r.reservationId === req.params.reservationId
    );

    if (!reservation) {
      return res.status(404).json({
        success: false,
        message: "Reservation not found.",
      });
    }

    res.status(200).json({
      success: true,
      reservation,
    });
  });

  // API 4: Cancel Reservation
  app.patch("/api/reservations/:reservationId/cancel", (req, res) => {
    const reservation = reservations.find(
      (r) => r.reservationId === req.params.reservationId
    );

    const cancelCheck = validateCancellation(reservation, now);
    if (!cancelCheck.ok) {
      return res.status(cancelCheck.status).json({
        success: false,
        message: cancelCheck.message,
      });
    }

    reservation.status = "CANCELLED";

    res.status(200).json({
      success: true,
      message: "Reservation cancelled successfully.",
      reservation: {
        reservationId: reservation.reservationId,
        status: reservation.status,
      },
    });
  });

  // API 5: Upload Dietary/Seating Attachment for a Reservation
  app.post("/api/reservations/:reservationId/attachments", async (req, res) => {
    const reservation = reservations.find(
      (r) => r.reservationId === req.params.reservationId
    );
    if (!reservation) {
      return res.status(404).json({
        success: false,
        message: "Reservation not found.",
      });
    }

    const access = authorizeAttachmentAccess(req, reservation, staffApiKey);
    if (!access.ok) {
      return res.status(access.status).json({
        success: false,
        message: access.message,
      });
    }

    if (reservation.status === "CANCELLED") {
      return res.status(409).json({
        success: false,
        message: "Cannot upload attachments to a cancelled reservation.",
      });
    }

    const declaredMime = String(req.headers["content-type"] || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const typeRule = ALLOWED_TYPES[declaredMime];
    if (!typeRule) {
      return res.status(415).json({
        success: false,
        message: "Unsupported file type. Allowed: image/png, image/jpeg, application/pdf.",
      });
    }

    let buffer;
    try {
      buffer = await readStreamWithLimit(req, maxUploadBytes);
    } catch (err) {
      return res.status(err.statusCode || 400).json({
        success: false,
        message: err.message,
      });
    }

    if (buffer.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Uploaded file cannot be empty.",
      });
    }

    const detectedMime = detectMagicMime(buffer);
    if (detectedMime !== declaredMime) {
      return res.status(415).json({
        success: false,
        message: "File content signature does not match declared Content-Type.",
      });
    }

    try {
      const saved = await attachmentStorage.saveBuffer({
        buffer,
        ext: typeRule.ext,
      });
      const attachment = {
        attachmentId: saved.attachmentId,
        storageKey: saved.storageKey,
        mimeType: declaredMime,
        sizeBytes: buffer.length,
        uploadedAt: now().toISOString(),
      };
      reservation.attachments.push(attachment);

      return res.status(201).json({
        success: true,
        message: "Attachment uploaded safely.",
        attachment,
      });
    } catch {
      return res.status(500).json({
        success: false,
        message: "Failed to persist attachment to isolated storage.",
      });
    }
  });

  // API 6: Download Reservation Attachment (no static public exposure)
  app.get("/api/reservations/:reservationId/attachments/:attachmentId", async (req, res) => {
    const reservation = reservations.find(
      (r) => r.reservationId === req.params.reservationId
    );
    if (!reservation) {
      return res.status(404).json({
        success: false,
        message: "Reservation not found.",
      });
    }

    const access = authorizeAttachmentAccess(req, reservation, staffApiKey);
    if (!access.ok) {
      return res.status(access.status).json({
        success: false,
        message: access.message,
      });
    }

    const attachment = reservation.attachments.find(
      (a) => a.attachmentId === req.params.attachmentId
    );
    if (!attachment) {
      return res.status(404).json({
        success: false,
        message: "Attachment not found.",
      });
    }

    try {
      const data = await attachmentStorage.readBuffer(attachment.storageKey);
      res.setHeader("Content-Type", attachment.mimeType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${attachment.storageKey}"`
      );
      return res.status(200).send(data);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return res.status(404).json({
          success: false,
          message: "Attachment file missing from storage.",
        });
      }
      return res.status(500).json({
        success: false,
        message: "Failed to read attachment from isolated storage.",
      });
    }
  });

  // API 7: Semantic Search across Reservation Rules & Policies
  app.post("/api/search/semantic", async (req, res) => {
    const {
      query,
      topK = 3,
      minScore = 0,
      category,
      endpoint,
      statusCode,
    } = req.body || {};

    if (typeof query !== "string" || !query.trim()) {
      return res.status(400).json({
        success: false,
        message: "Search query is required and must be a non-empty string.",
      });
    }

    const parsedTopK = Number(topK);
    if (!Number.isInteger(parsedTopK) || parsedTopK < 1 || parsedTopK > 20) {
      return res.status(400).json({
        success: false,
        message: "topK must be an integer between 1 and 20.",
      });
    }

    const filter = {};
    if (typeof category === "string" && category.trim()) {
      filter.category = category.trim();
    }
    if (typeof endpoint === "string" && endpoint.trim()) {
      filter.endpoint = endpoint.trim();
    }
    if (statusCode !== undefined) {
      filter.statusCode = Number(statusCode);
    }

    try {
      const searchResult = await semanticSearch.search(query, {
        topK: parsedTopK,
        minScore,
        filter,
      });

      return res.status(200).json({
        success: true,
        ...searchResult,
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({
        success: false,
        message: err.message || "Semantic search failed.",
      });
    }
  });

  // Handle invalid routes
  app.use((req, res) => {
    res.status(404).json({
      success: false,
      message: "API endpoint not found.",
    });
  });

  // Handle invalid JSON and other errors
  app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
      return res.status(400).json({
        success: false,
        message: "Invalid JSON request body.",
      });
    }

    res.status(500).json({
      success: false,
      message: "Internal server error.",
    });
  });

  return app;
}

if (require.main === module) {
  const app = createApp();
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

module.exports = { createApp };
