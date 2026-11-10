// Pure aggregation/suppression logic for the admin reporting endpoint —
// no I/O, fully unit-testable. Kept separate from server.js so the
// small-cohort suppression rule (the privacy-critical part) can be tested
// in isolation from Supabase.

const { severityBand } = require("./clinicalAssessments");

const MIN_COHORT = 10;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function average(nums) {
  return nums.reduce((sum, v) => sum + v, 0) / nums.length;
}

// Suppresses any count under MIN_COHORT, returning null instead of the real
// (re-identifiable) number. Used for engagement_by_program buckets.
function suppressBucket(count, minSize = MIN_COHORT) {
  return count < minSize ? null : count;
}

// scoresByUser: array of arrays, one per user, each the user's total_score
// values for one instrument within the window, ordered oldest → newest.
// Cohort = users with >=2 assessments in the window. Returns null outcome
// numbers (but a real cohort_size) when the cohort is under MIN_COHORT —
// small-cohort averages can effectively re-identify an individual's score
// change, so this suppression is not optional.
function computeOutcomeStats(instrument, scoresByUser) {
  const eligible = (scoresByUser || []).filter((scores) => scores.length >= 2);
  const cohortSize = eligible.length;

  if (cohortSize < MIN_COHORT) {
    return {
      cohort_size: cohortSize,
      avg_score_change: null,
      avg_baseline_severity: null,
      avg_latest_severity: null,
    };
  }

  const baselineScores = eligible.map((s) => s[0]);
  const latestScores = eligible.map((s) => s[s.length - 1]);
  const avgBaseline = average(baselineScores);
  const avgLatest = average(latestScores);

  return {
    cohort_size: cohortSize,
    avg_score_change: round2(avgLatest - avgBaseline),
    avg_baseline_severity: severityBand(instrument, Math.round(avgBaseline)),
    avg_latest_severity: severityBand(instrument, Math.round(avgLatest)),
  };
}

// rows: clinical_assessments rows ordered oldest → newest. Returns the
// scoresByUser shape computeOutcomeStats takes. scopeUserIds (a Set) limits
// it to one pilot cohort; null means platform-wide. The query is already
// scoped for cohort reports — filtering again here means a query mistake can
// never leak an outside user into a sponsor's numbers.
function groupScoresByUser(rows, scoreField, scopeUserIds = null) {
  const byUser = new Map();
  for (const r of rows || []) {
    if (scopeUserIds && !scopeUserIds.has(r.user_id)) continue;
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id).push(r[scoreField]);
  }
  return [...byUser.values()];
}

// null when the denominator is under MIN_COHORT — a rate over 3 people is a
// statement about individuals.
function suppressedRate(numerator, denominator) {
  if (denominator < MIN_COHORT) return null;
  return round2(numerator / denominator);
}

const DAY_MS = 86400000;

// Of users whose first in-window session is at least `days` before the window
// end (so they had the full chance to return), the share with another session
// on a later UTC day, no more than `days` after that first session.
function returnRate(firstSessionAt, sessionsByUser, days, endMs) {
  let eligible = 0;
  let returned = 0;
  for (const [uid, first] of firstSessionAt) {
    if (endMs - first < days * DAY_MS) continue;
    eligible++;
    const firstDay = new Date(first).toISOString().slice(0, 10);
    const cameBack = sessionsByUser.get(uid).some((t) =>
      t <= first + days * DAY_MS && new Date(t).toISOString().slice(0, 10) !== firstDay
    );
    if (cameBack) returned++;
  }
  return { eligible, rate: suppressedRate(returned, eligible) };
}

// Pilot engagement block for GET /admin/reporting/metrics?cohort=. Definitions
// follow Discussions/code-prompts/eap-reporting-metrics-definitions.md:
//   redeemed_seats       — accounts tagged to the cohort (the pilot's "identified")
//   active_users         — redeemed accounts with >=1 session in the window ("participation")
//   sessions_per_active_user — window sessions ÷ active_users
//   return_7d / _30d     — see returnRate
//   assessment_completion — redeemed accounts with >=1 assessment, and with a
//                          follow-up (>=2 of the same instrument, i.e. enough
//                          for a score change), each ÷ redeemed_seats
// invited_seats/redeemed_seats are seat counts, not health data, so they're
// always shown. Everything else is null while redeemed_seats < MIN_COHORT.
function computePilotEngagement({ cohortUserIds, seatLimit, sessions, assessments, end }) {
  const ids = new Set(cohortUserIds);
  const redeemed = ids.size;
  const base = {
    invited_seats: seatLimit,
    redeemed_seats: redeemed,
    activation_rate: seatLimit > 0 ? round2(redeemed / seatLimit) : null,
  };

  if (redeemed < MIN_COHORT) {
    return {
      ...base,
      suppressed: true,
      active_users: null,
      sessions_per_active_user: null,
      return_7d: { eligible: null, rate: null },
      return_30d: { eligible: null, rate: null },
      assessment_completion: { at_least_one_rate: null, follow_up_rate: null },
    };
  }

  const sessionsByUser = new Map();
  for (const s of sessions || []) {
    if (!ids.has(s.user_id)) continue;
    if (!sessionsByUser.has(s.user_id)) sessionsByUser.set(s.user_id, []);
    sessionsByUser.get(s.user_id).push(new Date(s.created_at).getTime());
  }
  const firstSessionAt = new Map();
  let totalSessions = 0;
  for (const [uid, times] of sessionsByUser) {
    firstSessionAt.set(uid, Math.min(...times));
    totalSessions += times.length;
  }
  const activeUsers = sessionsByUser.size;
  const endMs = new Date(end).getTime();

  const instrumentCounts = new Map(); // user_id -> Map(instrument -> count)
  for (const a of assessments || []) {
    if (!ids.has(a.user_id)) continue;
    // phq9 rows predate the 2026-08-21 PHQ-8 conversion — same instrument line.
    const instrument = a.instrument === "phq9" ? "phq8" : a.instrument;
    if (!instrumentCounts.has(a.user_id)) instrumentCounts.set(a.user_id, new Map());
    const counts = instrumentCounts.get(a.user_id);
    counts.set(instrument, (counts.get(instrument) || 0) + 1);
  }
  const withAny = instrumentCounts.size;
  const withFollowUp = [...instrumentCounts.values()].filter((counts) =>
    [...counts.values()].some((n) => n >= 2)
  ).length;

  return {
    ...base,
    suppressed: false,
    active_users: activeUsers,
    sessions_per_active_user: activeUsers ? round2(totalSessions / activeUsers) : null,
    return_7d: returnRate(firstSessionAt, sessionsByUser, 7, endMs),
    return_30d: returnRate(firstSessionAt, sessionsByUser, 30, endMs),
    assessment_completion: {
      at_least_one_rate: suppressedRate(withAny, redeemed),
      follow_up_rate: suppressedRate(withFollowUp, redeemed),
    },
  };
}

module.exports = {
  MIN_COHORT,
  suppressBucket,
  computeOutcomeStats,
  groupScoresByUser,
  computePilotEngagement,
};
