const TOTAL_TABLES = 10;
const MIN_PARTY_SIZE = 1;
const MAX_PARTY_SIZE = 10;
const OPEN_HOUR = 10;
const CLOSE_HOUR = 22;
const CANCELLATION_CUTOFF_HOURS = 2;

function calculateRequiredTables(partySize) {
  return Math.ceil(partySize / 4);
}

function validatePartySize(partySize) {
  const guests = Number(partySize);
  if (!Number.isInteger(guests) || guests < MIN_PARTY_SIZE || guests > MAX_PARTY_SIZE) {
    return {
      ok: false,
      status: 400,
      message: "Party size must be between 1 and 10.",
    };
  }
  return { ok: true, guests };
}

function validateDateTime(date, time, now = () => new Date()) {
  if (
    typeof date !== "string" ||
    typeof time !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)
  ) {
    return {
      ok: false,
      status: 400,
      message: "Please provide a valid future date and time.",
    };
  }

  const bookingDate = new Date(`${date}T${time}:00`);
  if (
    Number.isNaN(bookingDate.getTime()) ||
    bookingDate.toISOString().slice(0, 10) !== date ||
    bookingDate <= now()
  ) {
    return {
      ok: false,
      status: 400,
      message: "Please provide a valid future date and time.",
    };
  }

  const hour = Number(time.split(":")[0]);
  if (hour < OPEN_HOUR || hour >= CLOSE_HOUR) {
    return {
      ok: false,
      status: 400,
      message: "Restaurant operates between 10:00 and 22:00.",
    };
  }

  return { ok: true, bookingDate };
}

function getSlotAvailability(reservations, { date, time, partySize, totalTables = TOTAL_TABLES }) {
  const bookedTables = reservations
    .filter((r) => r.date === date && r.time === time && r.status === "CONFIRMED")
    .reduce((total, r) => total + calculateRequiredTables(r.partySize), 0);

  const availableTables = totalTables - bookedTables;
  const requiredTables = calculateRequiredTables(partySize);

  return {
    bookedTables,
    requiredTables,
    availableTables: Math.max(0, availableTables),
    available: availableTables >= requiredTables,
  };
}

function validateCancellation(reservation, now = () => new Date()) {
  if (!reservation) {
    return { ok: false, status: 404, message: "Reservation not found." };
  }

  if (reservation.status === "CANCELLED") {
    return {
      ok: false,
      status: 409,
      message: "Reservation has already been cancelled.",
    };
  }

  const reservationDateTime = new Date(`${reservation.date}T${reservation.time}:00`);
  const hoursRemaining = (reservationDateTime - now()) / (1000 * 60 * 60);

  if (hoursRemaining < CANCELLATION_CUTOFF_HOURS) {
    return {
      ok: false,
      status: 409,
      message: "Reservations can only be cancelled at least 2 hours before booking.",
    };
  }

  return { ok: true, hoursRemaining };
}

module.exports = {
  TOTAL_TABLES,
  CANCELLATION_CUTOFF_HOURS,
  calculateRequiredTables,
  validatePartySize,
  validateDateTime,
  getSlotAvailability,
  validateCancellation,
};
