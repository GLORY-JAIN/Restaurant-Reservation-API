# Testing Strategy — Restaurant Reservation API (Day-10)

Test suite (`tests/reservations.test.js`) covering **3 business-rule unit tests** (party size, availability, cancellation) and **1 HTTP integration test** (`POST /api/reservations`), using Node's built-in `node:test`, `node:assert/strict`, and `fetch`.

## 1. Test Setup & Isolation

- **Pure domain rules (`reservationRules.js`)**: Extracted `validatePartySize`, `calculateRequiredTables`, `validateDateTime`, `getSlotAvailability`, and `validateCancellation` so business rules can be unit-tested without starting Express or sockets.
- **Deterministic clock & isolated state (`createApp({ initialReservations, totalTables, now })` in `server.js`)**: Each test injects a fresh reservation array and a deterministic `now()` function so time-boundary checks (like the 2-hour cancellation cutoff) never flake due to wall-clock drift.
- **Ephemeral port HTTP server**: The integration test binds `app.listen(0, "127.0.0.1")` and closes the server in `t.after(...)` so tests never collide with a running dev server on port `3000`.

## 2. Test Coverage, Assertions & Bugs Prevented

| Test | Key Assertions | Bugs Prevented |
|---|---|---|
| **Unit 1: Party size edge cases** (`validatePartySize`, `calculateRequiredTables`) | `1` -> `1` table, `4` -> `1` table, `5` -> `2` tables, `10` -> `3` tables; `0`, `-2`, `11`, `4.5`, `"abc"` -> `400` | Off-by-one boundary (`> 9` rejecting parties of 10), `Math.floor` under-allocating tables for 5 guests, or accepting fractional/non-integer guest counts |
| **Unit 2: Availability edge cases** (`getSlotAvailability`) | With 9/10 tables `CONFIRMED` and an 8-guest `CANCELLED` booking in the same slot: party of `4` (`1` table) fits (`available: true`), party of `5` (`2` tables) is blocked (`available: false`) | Over-selling the 10-table capacity, or leaking ghost capacity by counting `CANCELLED` bookings as still occupying tables |
| **Unit 3: Cancellation edge cases** (`validateCancellation`) | Exact `2.0` hours remaining -> `ok: true`; `1s` past cutoff (`17:00:01` for `19:00`) -> `409`; already `CANCELLED` -> `409` even `7h` ahead | Using `<= 2` instead of `< 2` (blocking exact 2-hour cancellations), permitting late `< 2h` cancellations, or corrupting state via double cancellation |
| **Integration: `POST /api/reservations`** | Seeded at 8/10 tables -> `POST` party of `5` returns `201` (`RES4`); next `POST` returns `409 TABLE_NOT_AVAILABLE`; `PATCH .../cancel` (`200`) restores `availableTables: 2` on `GET /api/availability` | Express JSON parsing/status-code regressions, stale in-memory state after cancellation, or route wiring drift from domain rules |

## 3. Request Flow Diagram & API Example

```text
POST /api/reservations
  │
  ├─► validatePartySize(partySize) ──[invalid]──► 400 Bad Request
  │
  ├─► validateDateTime(date, time) ──[past/closed]─► 400 Bad Request
  │
  └─► getSlotAvailability(reservations, slot)
        ├──[booked + required > 10]──► 409 Conflict (TABLE_NOT_AVAILABLE)
        └──[fits capacity]───────────► 201 Created (CONFIRMED)
```

Example `POST /api/reservations` request & `409` capacity conflict response:

```http
POST /api/reservations HTTP/1.1
Content-Type: application/json

{
  "customerName": "Priya Nair",
  "phone": "9876543211",
  "date": "2026-12-25",
  "time": "19:00",
  "partySize": 2
}
```

```json
HTTP/1.1 409 Conflict
{
  "success": false,
  "error": {
    "code": "TABLE_NOT_AVAILABLE",
    "message": "No tables are available for the selected date and time."
  }
}
```

## 4. Verification Evidence

Run `npm test` from the repository root:

```text
> restaurant-reservation-api@1.0.0 test
> node --test tests/*.test.js

TAP version 13
ok 1 - Unit 1 (Party size edge cases): enforces 1..10 integer bounds and ceiling table count
ok 2 - Unit 2 (Availability edge cases): excludes CANCELLED bookings and blocks over-capacity parties
ok 3 - Unit 3 (Cancellation edge cases): allows exact 2h boundary, rejects <2h and already CANCELLED
ok 4 - Integration (POST /api/reservations): creates booking, enforces 409 capacity, and frees tables on cancel
1..4
# tests 4
# pass 4
# fail 0
```
