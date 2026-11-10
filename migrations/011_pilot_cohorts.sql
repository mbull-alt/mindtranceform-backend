-- Pilot cohorts: sponsor-funded pilots (e.g. a Guard unit) where participants
-- redeem a shared code for comped Pro access and are tagged to the cohort so
-- GET /admin/reporting/metrics?cohort=<code> can report on that group alone.
-- See Discussions/code-prompts/Spec-Pilot-Cohort-Reporting-2026-11-10.md.
--
-- No personal data lives in pilot_cohorts — no sponsor staff names/emails.
-- sponsor_label is an organisation label only ("AL Army National Guard").
--
-- Run in Supabase SQL editor. Idempotent.

CREATE TABLE IF NOT EXISTS pilot_cohorts (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  code          TEXT        NOT NULL UNIQUE CHECK (code = upper(code)),
  name          TEXT        NOT NULL,
  sponsor_label TEXT,
  seat_limit    INTEGER     NOT NULL CHECK (seat_limit > 0),
  access_days   INTEGER     NOT NULL DEFAULT 90 CHECK (access_days > 0),
  device_cap    INTEGER     CHECK (device_cap IS NULL OR device_cap > 0), -- NULL = uncapped
  starts_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at       TIMESTAMPTZ,                                              -- NULL = open-ended
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Service role only (the backend). No anon/authenticated access — codes are
-- looked up server-side in POST /pilot/redeem.
ALTER TABLE pilot_cohorts ENABLE ROW LEVEL SECURITY;

ALTER TABLE user_profiles
  ADD COLUMN IF NOT EXISTS pilot_cohort_id UUID REFERENCES pilot_cohorts(id);

CREATE INDEX IF NOT EXISTS user_profiles_pilot_cohort_id_idx ON user_profiles(pilot_cohort_id);
