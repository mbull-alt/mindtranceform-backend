// Pure rules for redeeming a pilot cohort code (POST /pilot/redeem) — no I/O,
// so every rejection path is unit-testable. Codes are stored uppercase
// (migrations/011_pilot_cohorts.sql enforces it), so matching is
// case-insensitive by normalising input the same way.

const CODE_PATTERN = /^[A-Z0-9_-]{3,40}$/;

// Returns the canonical code, or null if the input can't be a valid code.
function normalizePilotCode(input) {
  if (typeof input !== "string") return null;
  const code = input.trim().toUpperCase();
  return CODE_PATTERN.test(code) ? code : null;
}

// cohort: pilot_cohorts row or null (code not found)
// seatsUsed: number of user_profiles already tagged to this cohort
// profile: the redeeming user's user_profiles row (needs pilot_cohort_id)
// Returns { ok: true } or { ok: false, status, error, message }.
function evaluatePilotRedemption({ cohort, seatsUsed, profile, now = new Date() }) {
  if (!cohort) {
    return { ok: false, status: 404, error: "invalid_code", message: "That code isn't valid. Check it and try again." };
  }
  if (profile?.pilot_cohort_id) {
    return {
      ok: false,
      status: 409,
      error: "already_in_cohort",
      message: profile.pilot_cohort_id === cohort.id
        ? "You've already redeemed this code."
        : "Your account is already part of a pilot program.",
    };
  }
  if (cohort.starts_at && now < new Date(cohort.starts_at)) {
    return { ok: false, status: 403, error: "not_started", message: "This pilot hasn't started yet." };
  }
  if (cohort.ends_at && now >= new Date(cohort.ends_at)) {
    return { ok: false, status: 403, error: "ended", message: "This pilot has ended." };
  }
  if (seatsUsed >= cohort.seat_limit) {
    return { ok: false, status: 409, error: "full", message: "All seats for this pilot have been claimed." };
  }
  return { ok: true };
}

module.exports = { normalizePilotCode, evaluatePilotRedemption };
