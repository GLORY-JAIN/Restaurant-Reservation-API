# Semantic Search & Embeddings — Restaurant Reservation API (Day-18)

Semantic rule-and-policy search (`reservationKnowledgeBase.js` + `semanticSearch.js` + `POST /api/search/semantic`) enabling guests, support staff, and booking assistants to query **party size limits, table allocation math, slot availability, cancellation cutoffs, and attachment rules** using natural-language phrasing instead of exact keyword matching.

## 1. Architecture & Request Flow Diagram

```text
Source Policy Docs (reservationKnowledgeBase.js, synced with reservationRules.js & attachmentStorage.js)
  │
  ▼ chunkDocument() [section-aware "##" split + 90-word window / 18-word overlap]
  │   └─► 8 Chunks + Metadata (chunkId, category, endpoint, statusCodes, cutoffHours, maxPartySize)
  │
  ▼ embedder.embedBatch() [256-dim L2-normalized local-semantic-hash-v1 | pluggable text-embedding-3-small]
  │
  ▼ InMemoryVectorStore.upsert()

Client / Assistant
  │
  ▼ POST /api/search/semantic { "query": "...", "topK": 3, "category": "..." }
  │
  ├──► 1. Validate query & topK (1..20) ──[Invalid]──► 400 Bad Request
  ├──► 2. embedder.embedText(query) ────────────────► 256-dim unit query vector
  ├──► 3. Metadata pre-filter (category/endpoint/statusCode)
  ├──► 4. Cosine similarity ranking + topK slice
  └──► 5. 200 OK { model, dimensions, indexedChunks, results[] }
```

## 2. Design Decisions Applied to This Context

### Source Text (`reservationKnowledgeBase.js`)
Four domain policy documents derived directly from `TOTAL_TABLES`, `CANCELLATION_CUTOFF_HOURS` (`reservationRules.js`), and `MAX_UPLOAD_BYTES` (`attachmentStorage.js`) so documentation never drifts from live enforcement:
1. `policy-party-size`: `1..10` guest integer limits (`400`) and ceiling table math (`Math.ceil(partySize / 4)` -> 1–4 guests = 1 table, 5–8 = 2 tables, 9–10 = 3 tables).
2. `policy-availability`: `10:00–22:00` operating hours, future `YYYY-MM-DD`/`HH:MM` checks, 10-table slot pool, `CANCELLED` bookings releasing tables back to the pool, and `409 TABLE_NOT_AVAILABLE`.
3. `policy-cancellation`: `>= 2` hours cancellation cutoff (`200` at exact `2.0h`, `409` at `< 2h`), double-cancellation guard (`409`), and unknown `reservationId` (`404`).
4. `policy-attachments`: `PNG`/`JPEG`/`PDF` up to `2 MiB`, `x-customer-phone`/`x-staff-key` auth (`401`/`403`), blocked on `CANCELLED` bookings (`409`), magic-byte checks (`415`), and isolated UUID storage.

### Chunking Strategy (`chunkDocument`)
- **Structure-first split**: Splits each document on `##` headings so distinct rules (e.g., *Two-Hour Cancellation Cutoff* vs *Double-Cancellation & Missing Booking Guards*) stay in separate chunks instead of blending unrelated status codes.
- **Sliding-window guard**: Sections exceeding `maxWords = 90` automatically split with `overlapWords = 18` so rule boundaries are preserved without truncation.
- **Output**: Produces **8 deterministic chunks** (`<docId>#chunk-<index>`).

### Metadata Schema
Every chunk carries structured metadata used for **pre-filtering before cosine ranking** and downstream UI/API linking:
```json
{
  "docId": "policy-cancellation",
  "chunkIndex": 0,
  "title": "Cancellation Cutoff & Double-Cancel Rules",
  "sectionTitle": "Two-Hour Cancellation Cutoff",
  "category": "cancellation",
  "sourceType": "policy",
  "endpoint": "PATCH /api/reservations/:reservationId/cancel",
  "statusCodes": [200, 404, 409],
  "wordCount": 52,
  "cutoffHours": 2
}
```
Supported query filters: `category`, `sourceType`, `docId`, `endpoint`, and `statusCode`.

### Embedding Model (`semanticSearch.js`)
- **Production adapter (`createOpenAIEmbedder`)**: Targets `text-embedding-3-small` (`1536` dimensions) via `OPENAI_API_KEY` for broad out-of-vocabulary neural semantics, injected into `createApp({ semanticEmbedder })`.
- **Verified offline default (`createLocalSemanticEmbedder`)**: `local-semantic-hash-v1` (`256` dimensions, L2-normalized dense vectors combining stemmed word unigrams/bigrams, character 3-grams, and domain concept projections) so `npm test` and local development run deterministically with zero external network calls or API keys.

### Vector Retrieval (`InMemoryVectorStore`)
- Stores L2-normalized vectors in memory (ideal for a low-latency policy/FAQ corpus of ~10–1,000 chunks without external infra).
- Applies metadata pre-filtering first (`matchesMetadataFilter`), computes exact cosine similarity (`cosineSimilarity`), filters by `minScore`, and returns top-`K` results sorted by descending score with deterministic `chunkId` tie-breaking.

## 3. API Example (`POST /api/search/semantic`)

```http
POST /api/search/semantic HTTP/1.1
Content-Type: application/json

{
  "query": "Is it too late to drop a 7 PM reservation at 5:30 PM?",
  "topK": 2
}
```

```json
HTTP/1.1 200 OK
{
  "success": true,
  "query": "Is it too late to drop a 7 PM reservation at 5:30 PM?",
  "model": "local-semantic-hash-v1",
  "dimensions": 256,
  "indexedChunks": 8,
  "filter": {},
  "results": [
    {
      "chunkId": "policy-cancellation#chunk-0",
      "docId": "policy-cancellation",
      "title": "Cancellation Cutoff & Double-Cancel Rules",
      "sectionTitle": "Two-Hour Cancellation Cutoff",
      "score": 0.5062,
      "text": "Cancellation Cutoff & Double-Cancel Rules — Two-Hour Cancellation Cutoff: ...",
      "metadata": {
        "category": "cancellation",
        "endpoint": "PATCH /api/reservations/:reservationId/cancel",
        "cutoffHours": 2
      }
    },
    {
      "chunkId": "policy-cancellation#chunk-1",
      "docId": "policy-cancellation",
      "title": "Cancellation Cutoff & Double-Cancel Rules",
      "sectionTitle": "Double-Cancellation & Missing Booking Guards",
      "score": 0.369,
      "metadata": {
        "category": "cancellation"
      }
    }
  ]
}
```

## 4. Three Evaluation Queries & Verification Evidence

| Eval ID | Query (Paraphrased) | Expected Match | Observed Top-1 Match | Observed Score |
|---|---|---|---|---|
| `eval-party-size-tables` | `"How many booths are needed for a group of 6 diners?"` | `policy-party-size#chunk-1` (`Table Allocation Math`) | `policy-party-size#chunk-1` | `0.4808` |
| `eval-availability-cancelled-release` | `"If someone calls off their evening booking, do those seats reopen for other guests?"` | `policy-availability#chunk-1` (`Slot Capacity & Freed Tables from Cancellations`) | `policy-availability#chunk-1` | `0.5494` |
| `eval-cancellation-cutoff` | `"Is it too late to drop a 7 PM reservation at 5:30 PM?"` | `policy-cancellation#chunk-0` (`Two-Hour Cancellation Cutoff`) | `policy-cancellation#chunk-0` | `0.5062` |

Top-1 accuracy on the 3-query evaluation suite (`local-semantic-hash-v1`, 256 dims): **3 / 3 (100%)**.

Run `npm test` from the repository root:

```text
> restaurant-reservation-api@1.0.0 test
> node --test tests/*.test.js

TAP version 13
ok 1 - Upload stores PDF under server-generated UUID inside isolated dir and enforces access checks
ok 2 - Rejects spoofed magic bytes (415), unsupported MIME (415), oversize (413), and cancelled bookings (409)
ok 3 - Storage failure cleans up temp file and leaves reservation attachments unchanged (500)
ok 4 - Unit 1 (Party size edge cases): enforces 1..10 integer bounds and ceiling table count
ok 5 - Unit 2 (Availability edge cases): excludes CANCELLED bookings and blocks over-capacity parties
ok 6 - Unit 3 (Cancellation edge cases): allows exact 2h boundary, rejects <2h and already CANCELLED
ok 7 - Integration (POST /api/reservations): creates booking, enforces 409 capacity, and frees tables on cancel
ok 8 - Chunking & metadata: splits policy docs by section with overlap and domain metadata
ok 9 - Vector retrieval & metadata filtering: ranks relevant chunks and respects category/statusCode filters
ok 10 - Evaluation suite: all 3 paraphrased reservation queries match expected rule chunks at Top-1
ok 11 - Integration (POST /api/search/semantic): returns ranked semantic matches and validates input
1..11
# tests 11
# pass 11
# fail 0
```
