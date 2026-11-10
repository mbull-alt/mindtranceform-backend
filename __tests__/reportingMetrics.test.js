const { MIN_COHORT, suppressBucket, computeOutcomeStats, groupScoresByUser, computePilotEngagement } = require("../lib/reportingMetrics");
const { renderPilotReport } = require("../lib/pilotReport");

function usersWithScores(count, scoresPerUser) {
  return Array.from({ length: count }, () => [...scoresPerUser]);
}

describe("suppressBucket", () => {
  test("count below MIN_COHORT (9) returns null", () => {
    expect(suppressBucket(9)).toBeNull();
  });

  test("count at exactly MIN_COHORT (10) returns the real count", () => {
    expect(suppressBucket(10)).toBe(10);
  });

  test("count above MIN_COHORT returns the real count", () => {
    expect(suppressBucket(50)).toBe(50);
  });

  test("count of 0 is suppressed", () => {
    expect(suppressBucket(0)).toBeNull();
  });
});

describe("computeOutcomeStats — cohort size gating", () => {
  test("9 eligible users (below MIN_COHORT) → null outcome numbers, real cohort_size", () => {
    const scoresByUser = usersWithScores(9, [15, 5]); // baseline 15, latest 5 — big improvement
    const result = computeOutcomeStats("phq8", scoresByUser);
    expect(result).toEqual({
      cohort_size: 9,
      avg_score_change: null,
      avg_baseline_severity: null,
      avg_latest_severity: null,
    });
  });

  test("exactly 10 eligible users (at MIN_COHORT) → real outcome numbers", () => {
    const scoresByUser = usersWithScores(10, [15, 5]);
    const result = computeOutcomeStats("phq8", scoresByUser);
    expect(result.cohort_size).toBe(10);
    expect(result.avg_score_change).toBe(-10);
    expect(result.avg_baseline_severity).toBe("moderately severe");
    expect(result.avg_latest_severity).toBe("mild");
  });

  test("users with only 1 assessment are excluded from the cohort", () => {
    const eligible = usersWithScores(10, [15, 5]);
    const ineligible = usersWithScores(20, [10]); // only baseline, no follow-up
    const result = computeOutcomeStats("phq8", [...eligible, ...ineligible]);
    expect(result.cohort_size).toBe(10);
  });

  test("uses first and last score, not just first two, for users with >2 assessments", () => {
    const scoresByUser = usersWithScores(10, [20, 12, 4]);
    const result = computeOutcomeStats("phq8", scoresByUser);
    expect(result.avg_score_change).toBe(-16);
  });

  test("gad7 severity bands computed correctly", () => {
    const scoresByUser = usersWithScores(10, [12, 2]);
    const result = computeOutcomeStats("gad7", scoresByUser);
    expect(result.avg_baseline_severity).toBe("moderate");
    expect(result.avg_latest_severity).toBe("minimal");
  });

  test("empty input → cohort_size 0, nulls", () => {
    expect(computeOutcomeStats("phq8", [])).toEqual({
      cohort_size: 0,
      avg_score_change: null,
      avg_baseline_severity: null,
      avg_latest_severity: null,
    });
  });
});

test("MIN_COHORT is 10", () => {
  expect(MIN_COHORT).toBe(10);
});

// ── Pilot-cohort scoping ─────────────────────────────────────────────────────

const END = "2026-11-30T23:59:59Z";

function ids(prefix, n) {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}`);
}

// Two PHQ-8 screenings per user, 15 → 5.
function phqRows(userIds) {
  return userIds.flatMap((user_id) => [
    { user_id, instrument: "phq8", phq8_equivalent_score: 15, taken_at: "2026-11-01T00:00:00Z" },
    { user_id, instrument: "phq8", phq8_equivalent_score: 5, taken_at: "2026-11-15T00:00:00Z" },
  ]);
}

// One session on Nov 1, another on Nov 3.
function sessionRows(userIds) {
  return userIds.flatMap((user_id) => [
    { user_id, program: "Sleep", created_at: "2026-11-01T20:00:00Z" },
    { user_id, program: "Sleep", created_at: "2026-11-03T20:00:00Z" },
  ]);
}

describe("groupScoresByUser — cohort scoping", () => {
  test("users outside the cohort are never counted, even if a query leaks their rows", () => {
    const cohort = ids("c", 10);
    const outsiders = ids("x", 50);
    const rows = [...phqRows(cohort), ...phqRows(outsiders).map((r) => ({ ...r, phq8_equivalent_score: 27 }))];
    const result = computeOutcomeStats("phq8", groupScoresByUser(rows, "phq8_equivalent_score", new Set(cohort)));
    expect(result.cohort_size).toBe(10);
    expect(result.avg_score_change).toBe(-10);
  });

  test("no scope (null) groups everyone — the platform-wide report is unchanged", () => {
    const rows = phqRows([...ids("c", 10), ...ids("x", 5)]);
    expect(groupScoresByUser(rows, "phq8_equivalent_score", null)).toHaveLength(15);
  });

  test("scoped cohort of 9 → null outcomes", () => {
    const cohort = ids("c", 9);
    const rows = [...phqRows(cohort), ...phqRows(ids("x", 30))];
    const result = computeOutcomeStats("phq8", groupScoresByUser(rows, "phq8_equivalent_score", new Set(cohort)));
    expect(result).toEqual({ cohort_size: 9, avg_score_change: null, avg_baseline_severity: null, avg_latest_severity: null });
  });
});

describe("computePilotEngagement", () => {
  test("cohort of 9 → seat counts shown, every engagement figure null", () => {
    const cohort = ids("c", 9);
    const result = computePilotEngagement({
      cohortUserIds: cohort, seatLimit: 200, sessions: sessionRows(cohort), assessments: phqRows(cohort), end: END,
    });
    expect(result).toEqual({
      invited_seats: 200,
      redeemed_seats: 9,
      activation_rate: 0.05,
      suppressed: true,
      active_users: null,
      sessions_per_active_user: null,
      return_7d: { eligible: null, rate: null },
      return_30d: { eligible: null, rate: null },
      assessment_completion: { at_least_one_rate: null, follow_up_rate: null },
    });
  });

  test("cohort of 10+ → numbers", () => {
    const cohort = ids("c", 12);
    const active = cohort.slice(0, 10);
    const result = computePilotEngagement({
      cohortUserIds: cohort, seatLimit: 20, sessions: sessionRows(active), assessments: phqRows(active), end: END,
    });
    expect(result).toMatchObject({
      invited_seats: 20,
      redeemed_seats: 12,
      activation_rate: 0.6,
      suppressed: false,
      active_users: 10,
      sessions_per_active_user: 2,
      return_7d: { eligible: 10, rate: 1 },
      return_30d: { eligible: 0, rate: null }, // Nov 1 + 30d is past END: nobody has had the full 30 days yet
      assessment_completion: { at_least_one_rate: 0.83, follow_up_rate: 0.83 },
    });
  });

  test("users outside the cohort never count toward any figure", () => {
    const cohort = ids("c", 10);
    const outsiders = ids("x", 40);
    const result = computePilotEngagement({
      cohortUserIds: cohort,
      seatLimit: 10,
      sessions: [...sessionRows(cohort.slice(0, 5)), ...sessionRows(outsiders)],
      assessments: phqRows(outsiders),
      end: END,
    });
    expect(result.active_users).toBe(5);
    expect(result.return_7d.eligible).toBe(5);
    expect(result.return_7d.rate).toBeNull(); // 5 eligible < MIN_COHORT
    expect(result.assessment_completion).toEqual({ at_least_one_rate: 0, follow_up_rate: 0 });
  });

  test("same-day repeat sessions are not a return", () => {
    const cohort = ids("c", 10);
    const sameDay = cohort.flatMap((user_id) => [
      { user_id, created_at: "2026-11-01T08:00:00Z" },
      { user_id, created_at: "2026-11-01T21:00:00Z" },
    ]);
    const result = computePilotEngagement({ cohortUserIds: cohort, seatLimit: 10, sessions: sameDay, assessments: [], end: END });
    expect(result.return_7d).toEqual({ eligible: 10, rate: 0 });
  });

  test("a gad7 + phq8 pair from one sitting is not a follow-up; phq9 → phq8 is", () => {
    const cohort = ids("c", 10);
    const oneSitting = cohort.flatMap((user_id) => [
      { user_id, instrument: "phq8" }, { user_id, instrument: "gad7" },
    ]);
    const acrossConversion = cohort.flatMap((user_id) => [
      { user_id, instrument: "phq9" }, { user_id, instrument: "phq8" },
    ]);
    const base = { cohortUserIds: cohort, seatLimit: 10, sessions: [], end: END };
    expect(computePilotEngagement({ ...base, assessments: oneSitting }).assessment_completion)
      .toEqual({ at_least_one_rate: 1, follow_up_rate: 0 });
    expect(computePilotEngagement({ ...base, assessments: acrossConversion }).assessment_completion.follow_up_rate).toBe(1);
  });
});

describe("renderPilotReport", () => {
  const cohort = ids("c", 3);
  const report = {
    period: { start: "2026-11-01", end: "2026-11-30" },
    total_identified: 3,
    total_participation: null,
    declined_participation: null,
    engagement_by_program: { Sleep: null },
    outcomes: {
      phq8: computeOutcomeStats("phq8", groupScoresByUser(phqRows(cohort), "phq8_equivalent_score", new Set(cohort))),
      gad7: computeOutcomeStats("gad7", []),
    },
    cohort: { code: "TESTPILOT", name: "Test <pilot>", sponsor_label: null },
    pilot: computePilotEngagement({ cohortUserIds: cohort, seatLimit: 3, sessions: sessionRows(cohort), assessments: [], end: END }),
  };

  test("small cohort renders suppressed markers, escapes names, contains no user ids", () => {
    const html = renderPilotReport(report);
    expect(html).toContain("Test &lt;pilot&gt;");
    expect(html).toContain("&lt;10");
    // Seat counts are shown; the 3-person follow-up count is withheld.
    expect(html).toContain("<tr><th>Seats redeemed</th><td>3</td>");
    expect(html).toMatch(/PHQ-8 — members with a follow-up<\/th><td><span class="sup">&lt;10/);
    expect(html).not.toMatch(/\bc[0-2]\b/);
    expect(html).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/); // no email addresses
  });
});
