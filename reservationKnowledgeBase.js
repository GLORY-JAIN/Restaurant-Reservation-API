const { TOTAL_TABLES, CANCELLATION_CUTOFF_HOURS } = require("./reservationRules");
const { MAX_UPLOAD_BYTES } = require("./attachmentStorage");

/**
 * Source policy documents grounded in the Restaurant Reservation API domain rules.
 * Kept aligned with reservationRules.js, attachmentStorage.js, and server.js.
 */
function buildPolicyDocuments() {
  const maxUploadMiB = Math.round(MAX_UPLOAD_BYTES / (1024 * 1024));

  return [
    {
      docId: "policy-party-size",
      title: "Party Size Limits & Table Allocation",
      category: "party_size",
      sourceType: "policy",
      endpoint: "POST /api/reservations",
      statusCodes: [201, 400],
      metadata: {
        minPartySize: 1,
        maxPartySize: 10,
        seatsPerTable: 4,
      },
      content: [
        "## Party Size Limits",
        "Reservations accept integer party sizes between 1 and 10 guests.",
        "Groups larger than 10 diners, zero guests, negative counts, or fractional numbers such as 4.5 are rejected with HTTP 400 Bad Request ('Party size must be between 1 and 10.').",
        "Large dining parties exceeding 10 guests must split into separate bookings or contact restaurant management directly for private dining arrangements.",
        "",
        "## Table Allocation Math",
        "Each restaurant table seats up to 4 guests. The reservation engine computes required tables using ceiling division: Math.ceil(partySize / 4).",
        "A party of 1 to 4 guests requires 1 table, a party of 5 to 8 guests requires 2 tables, and a party of 9 to 10 guests requires 3 tables.",
      ].join("\n"),
    },
    {
      docId: "policy-availability",
      title: "Operating Hours, Slot Availability & Freed Capacity",
      category: "availability",
      sourceType: "policy",
      endpoint: "GET /api/availability",
      statusCodes: [200, 400, 409],
      metadata: {
        totalTables: TOTAL_TABLES,
        openHour: 10,
        closeHour: 22,
      },
      content: [
        "## Operating Hours & Future Dates",
        "The restaurant operates daily between 10:00 and 22:00 (10 AM to 10 PM). Bookings require a valid future YYYY-MM-DD date and 24-hour HH:MM time.",
        "Slots starting at 10:00 are accepted, while times at 22:00 or later, past timestamps, or malformed date formats fail with HTTP 400 Bad Request.",
        "",
        "## Slot Capacity & Freed Tables from Cancellations",
        `Every date and time slot has a shared pool of ${TOTAL_TABLES} tables. Availability adds up tables occupied by CONFIRMED reservations in that exact slot.`,
        "CANCELLED reservations consume 0 tables and immediately release their tables back into the slot pool so other diners can book them.",
        "If remaining tables are fewer than required tables for the requested party size, POST /api/reservations rejects the booking with HTTP 409 TABLE_NOT_AVAILABLE.",
      ].join("\n"),
    },
    {
      docId: "policy-cancellation",
      title: "Cancellation Cutoff & Double-Cancel Rules",
      category: "cancellation",
      sourceType: "policy",
      endpoint: "PATCH /api/reservations/:reservationId/cancel",
      statusCodes: [200, 404, 409],
      metadata: {
        cutoffHours: CANCELLATION_CUTOFF_HOURS,
      },
      content: [
        "## Two-Hour Cancellation Cutoff",
        `Confirmed bookings can only be cancelled at least ${CANCELLATION_CUTOFF_HOURS} hours before the scheduled dining date and time (hoursRemaining >= ${CANCELLATION_CUTOFF_HOURS}).`,
        "Cancelling at the exact 2.0-hour mark is permitted and returns HTTP 200 OK. Attempting to drop or cancel a booking less than 2 hours before arrival is blocked with HTTP 409 Conflict.",
        "",
        "## Double-Cancellation & Missing Booking Guards",
        "A reservation whose status is already CANCELLED cannot be cancelled a second time and returns HTTP 409 Conflict ('Reservation has already been cancelled.') even when cancelled days in advance.",
        "Attempting to cancel an unknown reservationId returns HTTP 404 Not Found.",
      ].join("\n"),
    },
    {
      docId: "policy-attachments",
      title: "Dietary Attachments, Access Control & Storage Rules",
      category: "attachments",
      sourceType: "policy",
      endpoint: "POST /api/reservations/:reservationId/attachments",
      statusCodes: [200, 201, 401, 403, 409, 413, 415],
      metadata: {
        maxUploadBytes: MAX_UPLOAD_BYTES,
        allowedTypes: ["image/png", "image/jpeg", "application/pdf"],
      },
      content: [
        "## Dietary & Seating Attachments",
        `Guests or staff can attach allergy sheets, dietary notes, or seating floorplans (PNG, JPEG, or PDF up to ${maxUploadMiB} MiB) to a confirmed booking.`,
        "Access requires either matching x-customer-phone or a valid x-staff-key header; missing credentials return HTTP 401 and unauthorized callers receive HTTP 403.",
        "",
        "## Upload Restrictions & Isolated Storage",
        "Uploads to CANCELLED reservations are rejected with HTTP 409 Conflict. Spoofed extensions failing magic-byte verification return HTTP 415, and oversized payloads abort with HTTP 413.",
        "Stored files use server-generated UUID filenames inside an isolated directory with no public static hosting.",
      ].join("\n"),
    },
  ];
}

function splitSections(markdownText) {
  const lines = String(markdownText || "").split(/\r?\n/);
  const sections = [];
  let currentHeading = "Overview";
  let buffer = [];

  for (const line of lines) {
    const headingMatch = line.match(/^##\s+(.+)$/);
    if (headingMatch) {
      if (buffer.join(" ").trim()) {
        sections.push({ sectionTitle: currentHeading, body: buffer.join("\n").trim() });
      }
      currentHeading = headingMatch[1].trim();
      buffer = [];
    } else {
      buffer.push(line);
    }
  }

  if (buffer.join(" ").trim()) {
    sections.push({ sectionTitle: currentHeading, body: buffer.join("\n").trim() });
  }

  return sections;
}

/**
 * Splits a source document into section-aware chunks with sliding-window word overlap
 * whenever a section exceeds maxWords.
 */
function chunkDocument(doc, { maxWords = 90, overlapWords = 18 } = {}) {
  const sections = splitSections(doc.content);
  const chunks = [];
  let chunkIndex = 0;

  for (const section of sections) {
    const words = section.body.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      continue;
    }

    if (words.length <= maxWords) {
      chunks.push(buildChunkRecord(doc, section.sectionTitle, section.body, words.length, chunkIndex++));
      continue;
    }

    const step = Math.max(1, maxWords - overlapWords);
    for (let start = 0; start < words.length; start += step) {
      const slice = words.slice(start, start + maxWords);
      const text = slice.join(" ");
      chunks.push(buildChunkRecord(doc, section.sectionTitle, text, slice.length, chunkIndex++));
      if (start + maxWords >= words.length) {
        break;
      }
    }
  }

  return chunks;
}

function buildChunkRecord(doc, sectionTitle, body, wordCount, chunkIndex) {
  const chunkId = `${doc.docId}#chunk-${chunkIndex}`;
  return {
    chunkId,
    docId: doc.docId,
    title: doc.title,
    sectionTitle,
    text: `${doc.title} — ${sectionTitle}: ${body}`,
    metadata: {
      docId: doc.docId,
      chunkIndex,
      title: doc.title,
      sectionTitle,
      category: doc.category,
      sourceType: doc.sourceType,
      endpoint: doc.endpoint,
      statusCodes: [...(doc.statusCodes || [])],
      wordCount,
      ...(doc.metadata || {}),
    },
  };
}

function buildKnowledgeChunks(documents = buildPolicyDocuments(), options = {}) {
  return documents.flatMap((doc) => chunkDocument(doc, options));
}

/**
 * Three domain evaluation queries testing paraphrased retrieval across
 * party size, availability, and cancellation rules.
 */
const EVALUATION_QUERIES = [
  {
    id: "eval-party-size-tables",
    query: "How many booths are needed for a group of 6 diners?",
    expectedChunkId: "policy-party-size#chunk-1",
    expectedCategory: "party_size",
    rationale: "Paraphrases 'tables' as 'booths' and 'partySize' as 'group of 6 diners'.",
  },
  {
    id: "eval-availability-cancelled-release",
    query: "If someone calls off their evening booking, do those seats reopen for other guests?",
    expectedChunkId: "policy-availability#chunk-1",
    expectedCategory: "availability",
    rationale: "Checks whether cancelled bookings free capacity in the shared 10-table slot pool.",
  },
  {
    id: "eval-cancellation-cutoff",
    query: "Is it too late to drop a 7 PM reservation at 5:30 PM?",
    expectedChunkId: "policy-cancellation#chunk-0",
    expectedCategory: "cancellation",
    rationale: "Paraphrases cancellation inside the 2-hour cutoff window without using 'cutoff' or '409'.",
  },
];

module.exports = {
  buildPolicyDocuments,
  chunkDocument,
  buildKnowledgeChunks,
  EVALUATION_QUERIES,
};
