# Safe File Upload & Storage — Restaurant Reservation API (Day-14)

Safe attachment flow (`attachmentStorage.js` + `server.js`) allowing confirmed reservation owners or staff to upload **dietary/allergy sheets, seating layouts, or private-dining confirmations** (`PNG`, `JPEG`, `PDF`) and retrieve them securely.

## 1. Upload & Download Flow Diagram

```text
Client (Owner / Staff)
  │
  ▼ POST /api/reservations/:reservationId/attachments
  │ [Headers: x-customer-phone or x-staff-key, Content-Type, binary body]
  │
  ├──► 1. Reservation exists? ────[No]────────► 404 Not Found
  ├──► 2. Access check (phone/staff) ─[Fail]──► 401 Unauthorized / 403 Forbidden
  ├──► 3. Status != CANCELLED? ───[Cancelled]─► 409 Conflict
  ├──► 4. Content-Type allowlist? ─[Other]────► 415 Unsupported Media Type
  ├──► 5. Stream size <= 2 MiB? ──[> 2 MiB]───► 413 Payload Too Large (stream aborted)
  ├──► 6. Magic-byte check matches? ─[Spoofed]► 415 Unsupported Media Type
  │
  ▼ 7. Write to isolated storageDir/.tmp-ATT_<uuid>.<ext> -> atomic rename to ATT_<uuid>.<ext>
  │    └──[Disk/I/O error]──► cleanup .tmp-* file -> 500 Internal Server Error (no metadata saved)
  │
  ▼ 8. Commit metadata on reservation.attachments -> 201 Created

GET /api/reservations/:reservationId/attachments/:attachmentId
  └──► Access check (401/403) ─► resolveSafeStoragePath ─► 200 OK
       [Content-Disposition: attachment; X-Content-Type-Options: nosniff; Cache-Control: private, no-store]
```

## 2. Security Controls Applied to This Context

- **Type & Size Validation (`attachmentStorage.js`)**:
  - Enforces a `2 MiB` (`MAX_UPLOAD_BYTES`) cap via `readStreamWithLimit` (aborts oversized streams early with `413` and rejects empty `0`-byte payloads with `400`).
  - Validates both `Content-Type` (`image/png`, `image/jpeg`, `application/pdf`) and actual **magic bytes** (`detectMagicMime`: PNG `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`, PDF `%PDF-`), blocking spoofed HTML/scripts (`415`).
- **Non-User-Controlled Filenames**:
  - Any user-supplied `x-file-name` (e.g., `../../server.js`) is ignored for storage paths. Every file is stored as `ATT_<crypto.randomUUID()>.<ext>` and checked via `resolveSafeStoragePath` to guarantee containment inside `storageDir`.
- **Storage Separation**:
  - Files reside in an isolated directory (`os.tmpdir()/restaurant-reservation-uploads` by default), completely outside any static web root (`express.static` is never mounted). Downloads are served exclusively through the authenticated API with `X-Content-Type-Options: nosniff` and `Content-Disposition: attachment`.
- **Access & Business-Rule Checks**:
  - `authorizeAttachmentAccess` runs **before** reading upload streams (`401` if unauthenticated, `403` if caller's `x-customer-phone` does not match `reservation.phone` and `x-staff-key` is absent/invalid).
  - Uploads to `CANCELLED` reservations are blocked with `409 Conflict`.
- **Failure Handling**:
  - Writes go to `.tmp-<storageKey>` (`0o640`) then atomically `rename` to the final key; if `writeFile` fails (e.g. `ENOSPC`), `.tmp-*` is removed and `reservation.attachments` remains untouched (`500`).

## 3. API Example

Upload a dietary PDF for reservation `RES1`:

```http
POST /api/reservations/RES1/attachments HTTP/1.1
Content-Type: application/pdf
x-customer-phone: 9876543210

%PDF-1.4 ...
```

```json
HTTP/1.1 201 Created
{
  "success": true,
  "message": "Attachment uploaded safely.",
  "attachment": {
    "attachmentId": "ATT_8c4e...",
    "storageKey": "ATT_8c4e....pdf",
    "mimeType": "application/pdf",
    "sizeBytes": 34,
    "uploadedAt": "2026-12-25T12:00:00.000Z"
  }
}
```

## 4. Verification Evidence (`npm test`)

```text
> restaurant-reservation-api@1.0.0 test
> node --test tests/*.test.js

ok 1 - Upload stores PDF under server-generated UUID inside isolated dir and enforces access checks
ok 2 - Rejects spoofed magic bytes (415), unsupported MIME (415), oversize (413), and cancelled bookings (409)
ok 3 - Storage failure cleans up temp file and leaves reservation attachments unchanged (500)
ok 4 - Unit 1 (Party size edge cases): enforces 1..10 integer bounds and ceiling table count
ok 5 - Unit 2 (Availability edge cases): excludes CANCELLED bookings and blocks over-capacity parties
ok 6 - Unit 3 (Cancellation edge cases): allows exact 2h boundary, rejects <2h and already CANCELLED
ok 7 - Integration (POST /api/reservations): creates booking, enforces 409 capacity, and frees tables on cancel
1..7
# tests 7
# pass 7
# fail 0
```
