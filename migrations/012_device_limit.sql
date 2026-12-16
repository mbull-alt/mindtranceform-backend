-- 012: per-account device limit (decision 2026-12-15). See lib/deviceLimit.js.
-- Run by hand in the Supabase SQL editor. Not auto-applied.
--
-- Run STEP 1 on its own first and read the results, then run STEP 2.
-- The backend tolerates this migration being absent (device checks fail open
-- and log), but nothing is registered until it has run.

-- ─── STEP 1: preview (read-only) ─────────────────────────────────────────────

-- Accounts the backfill will give an override (active grants, cap above 3).
select user_id, email, creator_access_device_cap, creator_access_notes, creator_access_expires_at
from user_profiles
where creator_access_active = true
  and creator_access_device_cap > 3
order by email;

-- The two App Review accounts that get an override of 50. Expect 2 rows.
select user_id, email
from user_profiles
where email in ('ios-screenshots-test@mindtranceformapp.com', 'mbull+entitlement@mindtranceformapp.com');

-- Existing user_devices rows (fingerprint-only, from the creator cap). These
-- can't be matched to a device ID, so the new code ignores them.
select count(*) as legacy_rows, count(distinct user_id) as users from user_devices;


-- ─── STEP 2: apply ───────────────────────────────────────────────────────────
begin;

alter table user_profiles add column if not exists device_limit_override int;
do $$ begin
  alter table user_profiles add constraint user_profiles_device_limit_override_range
    check (device_limit_override is null or device_limit_override between 1 and 1000);
exception when duplicate_object then null; end $$;

alter table user_devices add column if not exists device_id    text;
alter table user_devices add column if not exists device_label text;
alter table user_devices add column if not exists platform     text;
-- New rows are keyed by device_id and carry no fingerprint.
alter table user_devices alter column fingerprint drop not null;

-- One row per device per account; also the ON CONFLICT target for registration.
create unique index if not exists user_devices_user_device_uidx on user_devices(user_id, device_id);
-- Active-device listing filters on user_id + revoked_at.
create index if not exists user_devices_user_revoked_idx on user_devices(user_id, revoked_at);
-- Removal rate limit counts device.removed per user over 30 days.
create index if not exists audit_log_target_event_created_idx on audit_log(target_user_id, event, created_at desc);

-- Backfill: keep explicit caps above 3 on active grants. Everyone else, pilots
-- included, gets the default of 3. creator_access_device_cap is not enforced
-- from here on.
update user_profiles
set device_limit_override = creator_access_device_cap
where creator_access_active = true
  and creator_access_device_cap > 3
  and device_limit_override is null;

-- App Review signs in from several devices. Must be set before
-- DEVICE_LIMIT_ENFORCE=true.
update user_profiles
set device_limit_override = 50
where email in ('ios-screenshots-test@mindtranceformapp.com', 'mbull+entitlement@mindtranceformapp.com');

commit;

-- Check: every override now set.
select email, device_limit_override from user_profiles
where device_limit_override is not null
order by device_limit_override desc, email;
