const test = require("node:test");
const assert = require("node:assert/strict");
const {
  calculateRequiredTables,
  validatePartySize,
  getSlotAvailability,
  validateCancellation,
} = require("../reservationRules");
const { createApp } = require("../server");

// Unit Test 1: Party size boundaries and table allocation
test("Unit 1 (Party size edge cases): enforces 1..10 integer bounds and ceiling table count", () => {
  // Valid boundary and multi-table inflection points
  assert.deepEqual(validatePartySize(1), { ok: true, guests: 1 });
  assert.equal(calculateRequiredTables(1), 1);
  assert.equal(calculateRequiredTables(4), 1);
  assert.equal(calculateRequiredTables(5), 2);
  assert.deepEqual(validatePartySize(10), { ok: true, guests: 10 });
  assert.equal(calculateRequiredTables(10), 3);

  // Invalid boundaries: 0, >10, fractional, non-numeric
  for (const invalidSize of [0, -2, 11, 4.5, "abc"]) {
    const result = validatePartySize(invalidSize);
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(result.message, "Party size must be between 1 and 10.");
  }
});

// Unit Test 2: Availability capacity boundary & cancelled reservations
test("Unit 2 (Availability edge cases): excludes CANCELLED bookings and blocks over-capacity parties", () => {
  const reservations = [
    { date: "2026-12-25", time: "19:00", partySize: 10, status: "CONFIRMED" }, // 3 tables
    { date: "2026-12-25", time: "19:00", partySize: 10, status: "CONFIRMED" }, // 3 tables
    { date: "2026-12-25", time: "19:00", partySize: 10, status: "CONFIRMED" }, // 3 tables (9 used)
    { date: "2026-12-25", time: "19:00", partySize: 8, status: "CANCELLED" },  // 0 tables (must be ignored)
    { date: "2026-12-25", time: "20:00", partySize: 10, status: "CONFIRMED" }, // different time slot
  ];

  // 1 table remains: party of 4 (1 table) fits, party of 5 (2 tables) does not
  const fourGuests = getSlotAvailability(reservations, {
    date: "2026-12-25",
    time: "19:00",
    partySize: 4,
  });
  assert.equal(fourGuests.bookedTables, 9);
  assert.equal(fourGuests.availableTables, 1);
  assert.equal(fourGuests.available, true);

  const fiveGuests = getSlotAvailability(reservations, {
    date: "2026-12-25",
    time: "19:00",
    partySize: 5,
  });
  assert.equal(fiveGuests.requiredTables, 2);
  assert.equal(fiveGuests.available, false);
});

// Unit Test 3: Cancellation 2-hour cutoff & double-cancel guard
test("Unit 3 (Cancellation edge cases): allows exact 2h boundary, rejects <2h and already CANCELLED", () => {
  const confirmedBooking = {
    reservationId: "RES1",
    date: "2026-12-25",
    time: "19:00",
    status: "CONFIRMED",
  };

  // Exact 2 hours remaining (17:00:00 vs 19:00:00) -> allowed
  const atExactCutoff = validateCancellation(
    confirmedBooking,
    () => new Date("2026-12-25T17:00:00")
  );
  assert.equal(atExactCutoff.ok, true);
  assert.equal(atExactCutoff.hoursRemaining, 2);

  // 1 second past cutoff (17:00:01) -> rejected with 409
  const pastCutoff = validateCancellation(
    confirmedBooking,
    () => new Date("2026-12-25T17:00:01")
  );
  assert.equal(pastCutoff.ok, false);
  assert.equal(pastCutoff.status, 409);

  // Already cancelled reservation -> rejected with 409 even >2h ahead
  const alreadyCancelled = validateCancellation(
    { ...confirmedBooking, status: "CANCELLED" },
    () => new Date("2026-12-25T12:00:00")
  );
  assert.equal(alreadyCancelled.ok, false);
  assert.equal(alreadyCancelled.status, 409);
  assert.equal(alreadyCancelled.message, "Reservation has already been cancelled.");
});

// Integration Test: POST /api/reservations route lifecycle
test("Integration (POST /api/reservations): creates booking, enforces 409 capacity, and frees tables on cancel", async (t) => {
  // Seed 8 tables already booked at 2026-12-25 19:00 (only 2 tables left out of 10)
  const app = createApp({
    now: () => new Date("2026-12-25T12:00:00"),
    initialReservations: [
      { reservationId: "RES1", customerName: "Seed 1", phone: "9999999991", date: "2026-12-25", time: "19:00", partySize: 10, status: "CONFIRMED" }, // 3 tables
      { reservationId: "RES2", customerName: "Seed 2", phone: "9999999992", date: "2026-12-25", time: "19:00", partySize: 10, status: "CONFIRMED" }, // 3 tables
      { reservationId: "RES3", customerName: "Seed 3", phone: "9999999993", date: "2026-12-25", time: "19:00", partySize: 5, status: "CONFIRMED" },  // 2 tables
    ],
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1. Valid POST /api/reservations for party of 5 (requires 2 tables -> fills 10/10)
  const createRes = await fetch(`${baseUrl}/api/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      customerName: "Aarav Mehta",
      phone: "9876543210",
      date: "2026-12-25",
      time: "19:00",
      partySize: 5,
    }),
  });
  assert.equal(createRes.status, 201);
  const createdBody = await createRes.json();
  assert.equal(createdBody.success, true);
  assert.equal(createdBody.reservation.reservationId, "RES4");
  assert.equal(createdBody.reservation.status, "CONFIRMED");

  // 2. Subsequent POST /api/reservations for 1 guest fails with 409 TABLE_NOT_AVAILABLE
  const fullRes = await fetch(`${baseUrl}/api/reservations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      customerName: "Priya Nair",
      phone: "9876543211",
      date: "2026-12-25",
      time: "19:00",
      partySize: 2,
    }),
  });
  assert.equal(fullRes.status, 409);
  const fullBody = await fullRes.json();
  assert.equal(fullBody.error.code, "TABLE_NOT_AVAILABLE");

  // 3. Cancel RES4 (>2 hours ahead), then verify newly freed tables allow booking again
  const cancelRes = await fetch(`${baseUrl}/api/reservations/RES4/cancel`, {
    method: "PATCH",
  });
  assert.equal(cancelRes.status, 200);

  const availRes = await fetch(
    `${baseUrl}/api/availability?date=2026-12-25&time=19:00&partySize=5`
  );
  assert.equal(availRes.status, 200);
  const availBody = await availRes.json();
  assert.equal(availBody.available, true);
  assert.equal(availBody.availableTables, 2);
});
