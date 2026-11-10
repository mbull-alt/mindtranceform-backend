// Renders the one-page sponsor report for GET /admin/reporting/pilot/:code/report.html
// from the buildReportingMetrics() object. Pure: aggregate numbers in, HTML
// out. The input never contains per-person rows or emails, so neither can the
// page. Wording follows eap-reporting-metrics-definitions.md: "self-guided
// session engagement", never "counseling".

const { escapeHtml } = require("../contentPosting");
const { MIN_COHORT } = require("./reportingMetrics");

const SUPPRESSED = `<span class="sup">&lt;${MIN_COHORT}</span>`;

function num(v) {
  return v === null || v === undefined ? SUPPRESSED : escapeHtml(String(v));
}

function pct(v) {
  return v === null || v === undefined ? SUPPRESSED : `${Math.round(v * 100)}%`;
}

function signed(v) {
  if (v === null || v === undefined) return SUPPRESSED;
  return v > 0 ? `+${v}` : escapeHtml(String(v));
}

function row(label, value, note = "") {
  return `<tr><th>${escapeHtml(label)}</th><td>${value}</td><td class="note">${escapeHtml(note)}</td></tr>`;
}

function outcomeRows(label, o) {
  return [
    row(`${label} — members with a follow-up`, num(o.cohort_size < MIN_COHORT ? null : o.cohort_size), "Two or more screenings in the period"),
    row(`${label} — average score change`, signed(o.avg_score_change), "Negative = symptoms reduced"),
    row(`${label} — average severity, first → latest`,
      o.avg_baseline_severity ? `${escapeHtml(o.avg_baseline_severity)} → ${escapeHtml(o.avg_latest_severity)}` : SUPPRESSED),
  ].join("");
}

function renderPilotReport(report) {
  const { cohort, pilot, period, outcomes } = report;
  const programs = Object.entries(report.engagement_by_program || {})
    .sort((a, b) => (b[1] ?? -1) - (a[1] ?? -1))
    .map(([program, count]) => row(program, num(count)))
    .join("");
  const generated = new Date().toISOString().slice(0, 10);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(cohort.name)} — Pilot Report</title>
<style>
  body { font: 14px/1.45 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; color: #1f2430; max-width: 760px; margin: 2rem auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; margin: 0 0 .2rem; }
  h2 { font-size: 1rem; margin: 1.4rem 0 .4rem; border-bottom: 1px solid #d6d9e0; padding-bottom: .2rem; }
  .meta { color: #5b6170; margin: 0 0 1rem; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: .3rem .4rem; vertical-align: top; }
  th { font-weight: 500; width: 46%; }
  td { font-variant-numeric: tabular-nums; white-space: nowrap; }
  td.note { color: #5b6170; font-size: .85em; white-space: normal; }
  tr + tr th, tr + tr td { border-top: 1px solid #eef0f3; }
  .sup { color: #8a8f9c; }
  .foot { margin-top: 1.6rem; font-size: .8em; color: #5b6170; }
  @media print { body { margin: 0; } h2 { break-after: avoid; } }
</style>
</head>
<body>
<h1>${escapeHtml(cohort.name)}</h1>
<p class="meta">${cohort.sponsor_label ? `${escapeHtml(cohort.sponsor_label)} · ` : ""}Pilot code ${escapeHtml(cohort.code)} · Reporting period ${escapeHtml(period.start)} to ${escapeHtml(period.end)}</p>

<h2>Enrollment</h2>
<table>
${row("Seats offered", num(pilot.invited_seats))}
${row("Seats redeemed", num(pilot.redeemed_seats))}
${row("Redemption rate", pct(pilot.activation_rate), "Redeemed ÷ offered")}
</table>

<h2>Self-guided session engagement</h2>
<table>
${row("Members who started at least one session", num(pilot.active_users))}
${row("Members who did not start a session", num(report.declined_participation))}
${row("Sessions per active member", num(pilot.sessions_per_active_user))}
${row("Returned within 7 days", pct(pilot.return_7d.rate), "Another session on a later day, within 7 days of the first")}
${row("Returned within 30 days", pct(pilot.return_30d.rate), "Same, within 30 days")}
</table>

${programs ? `<h2>Sessions by program</h2>\n<table>\n${programs}\n</table>` : ""}

<h2>Wellbeing screening (PHQ-8, GAD-7)</h2>
<table>
${row("Completed at least one screening", pct(pilot.assessment_completion.at_least_one_rate), "÷ seats redeemed")}
${row("Completed a follow-up screening", pct(pilot.assessment_completion.follow_up_rate), "÷ seats redeemed")}
${outcomeRows("PHQ-8", outcomes.phq8)}
${outcomeRows("GAD-7", outcomes.gad7)}
</table>

<p class="foot">
All figures are aggregate and de-identified. No individual member's data is included.
Any figure describing fewer than ${MIN_COHORT} people is shown as "&lt;${MIN_COHORT}" and withheld.
Screenings are optional and self-administered; Mind Tranceform is a self-guided wellness app, not counseling or clinical treatment.
Generated ${generated}.
</p>
</body>
</html>
`;
}

module.exports = { renderPilotReport };
