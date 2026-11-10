const { normalizePilotCode, evaluatePilotRedemption } = require("../lib/pilotCohorts");
const { buildCreatorGrant, buildPlanStatus } = require("../creatorAccess");

const NOW = new Date("2026-11-10T12:00:00Z");

function cohort(overrides = {}) {
  return {
    id: "c1",
    code: "ALGUARD",
    seat_limit: 3,
    access_days: 90,
    device_cap: null,
    starts_at: "2026-11-01T00:00:00Z",
    ends_at: "2027-02-01T00:00:00Z",
    ...overrides,
  };
}

describe("normalizePilotCode", () => {
  test("case-insensitive: trims and uppercases", () => {
    expect(normalizePilotCode("  alGuard ")).toBe("ALGUARD");
  });

  test("rejects non-strings, too-short codes and odd characters", () => {
    expect(normalizePilotCode(undefined)).toBeNull();
    expect(normalizePilotCode(42)).toBeNull();
    expect(normalizePilotCode("ab")).toBeNull();
    expect(normalizePilotCode("AL GUARD")).toBeNull();
    expect(normalizePilotCode("ALG'--")).toBeNull();
  });
});

describe("evaluatePilotRedemption", () => {
  test("valid: open cohort with a free seat, user not yet in a cohort", () => {
    expect(evaluatePilotRedemption({ cohort: cohort(), seatsUsed: 2, profile: { pilot_cohort_id: null }, now: NOW }))
      .toEqual({ ok: true });
  });

  test("wrong code (no cohort found) → 404 invalid_code", () => {
    const v = evaluatePilotRedemption({ cohort: null, seatsUsed: 0, profile: {}, now: NOW });
    expect(v).toMatchObject({ ok: false, status: 404, error: "invalid_code" });
  });

  test("expired: now at or after ends_at → ended", () => {
    const v = evaluatePilotRedemption({ cohort: cohort({ ends_at: "2026-11-10T12:00:00Z" }), seatsUsed: 0, profile: {}, now: NOW });
    expect(v).toMatchObject({ ok: false, status: 403, error: "ended" });
  });

  test("not started yet → not_started", () => {
    const v = evaluatePilotRedemption({ cohort: cohort({ starts_at: "2026-12-01T00:00:00Z" }), seatsUsed: 0, profile: {}, now: NOW });
    expect(v).toMatchObject({ ok: false, status: 403, error: "not_started" });
  });

  test("open-ended cohort (ends_at null) stays redeemable", () => {
    expect(evaluatePilotRedemption({ cohort: cohort({ ends_at: null }), seatsUsed: 0, profile: {}, now: NOW }).ok).toBe(true);
  });

  test("full: seats used == seat_limit → full", () => {
    const v = evaluatePilotRedemption({ cohort: cohort(), seatsUsed: 3, profile: {}, now: NOW });
    expect(v).toMatchObject({ ok: false, status: 409, error: "full" });
  });

  test("duplicate: user already in this cohort", () => {
    const v = evaluatePilotRedemption({ cohort: cohort(), seatsUsed: 1, profile: { pilot_cohort_id: "c1" }, now: NOW });
    expect(v).toMatchObject({ ok: false, status: 409, error: "already_in_cohort", message: "You've already redeemed this code." });
  });

  test("duplicate: user already in a different cohort", () => {
    const v = evaluatePilotRedemption({ cohort: cohort(), seatsUsed: 1, profile: { pilot_cohort_id: "other" }, now: NOW });
    expect(v).toMatchObject({ ok: false, error: "already_in_cohort" });
  });

  test("duplicate is reported before full — a member re-entering a full pilot's code isn't told it's full", () => {
    const v = evaluatePilotRedemption({ cohort: cohort(), seatsUsed: 3, profile: { pilot_cohort_id: "c1" }, now: NOW });
    expect(v.error).toBe("already_in_cohort");
  });
});

describe("pilot grant → plan status", () => {
  test("grant uses the cohort's access_days and device_cap, notes pilot:<code>", () => {
    const grant = buildCreatorGrant({ tier: "pro", days: 90, deviceCap: null, notes: "pilot:ALGUARD", now: NOW });
    expect(grant).toEqual({
      creator_access_tier: "pro",
      creator_access_active: true,
      creator_access_granted_at: "2026-11-10T12:00:00.000Z",
      creator_access_expires_at: "2027-02-08T12:00:00.000Z",
      creator_access_device_cap: null,
      creator_access_notes: "pilot:ALGUARD",
    });
  });

  test("a freshly granted free user is entitled to Pro, in /auth/verify's shape", () => {
    const grant = buildCreatorGrant({ days: 90, deviceCap: null, notes: "pilot:ALGUARD" });
    const status = buildPlanStatus({ id: "u1", email: "a@example.com" }, { plan: null, is_subscriber: false, ...grant });
    expect(status).toMatchObject({
      success: true,
      user_id: "u1",
      plan: null,
      effective_plan: "pro",
      is_entitled_to_pro: true,
      creator_access: { tier: "pro" },
    });
  });
});
