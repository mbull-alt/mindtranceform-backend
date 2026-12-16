#!/usr/bin/env node
// Usage: node scripts/set-device-limit.js <email> <n|none>
//
// Sets user_profiles.device_limit_override for one account. "none" clears it,
// so the account falls back to the default (3). See lib/deviceLimit.js.
//
// Set this BEFORE DEVICE_LIMIT_ENFORCE=true for accounts that legitimately use
// many devices, App Review above all (the 2026-09-01 App Review 403 came from
// a device cap):
//   node scripts/set-device-limit.js ios-screenshots-test@mindtranceformapp.com 50
//   node scripts/set-device-limit.js mbull+entitlement@mindtranceformapp.com 50

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const { createClient } = require("@supabase/supabase-js");
const { DEFAULT_DEVICE_LIMIT, effectiveDeviceLimit, describeLimit } = require("../lib/deviceLimit");

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function parseLimitArg(arg) {
  if (typeof arg !== "string") return { ok: false };
  if (arg.toLowerCase() === "none") return { ok: true, value: null };
  if (!/^\d+$/.test(arg)) return { ok: false };
  const n = parseInt(arg, 10);
  return n >= 1 && n <= 1000 ? { ok: true, value: n } : { ok: false };
}

async function main() {
  const [,, email, limitArg] = process.argv;
  const parsed = parseLimitArg(limitArg);
  if (!email || !parsed.ok) {
    fail("Usage: node scripts/set-device-limit.js <email> <n|none>   (n is 1 to 1000; none = default of 3)");
  }
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    fail("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (in .env or the environment).");
  }
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

  const { data: before, error: lookupErr } = await supabase
    .from("user_profiles")
    .select("user_id, email, device_limit_override")
    .eq("email", email)
    .maybeSingle();
  if (lookupErr) fail(`Lookup failed: ${lookupErr.message}`);
  if (!before) fail(`No user profile found for ${email}. Has the user signed up?`);

  const { data: after, error: updErr } = await supabase
    .from("user_profiles")
    .update({ device_limit_override: parsed.value })
    .eq("user_id", before.user_id)
    .select("device_limit_override")
    .single();
  if (updErr) fail(`Update failed: ${updErr.message}`);

  await supabase.from("audit_log").insert({
    event:          "device.limit_override_set",
    actor_email:    process.env.ADMIN_EMAIL || "cli",
    target_user_id: before.user_id,
    target_email:   email,
    details:        { from: before.device_limit_override, to: after.device_limit_override },
  });

  const limit = effectiveDeviceLimit(after);
  const how = after.device_limit_override == null
    ? `the default (no override set)`
    : `an override (the default is ${DEFAULT_DEVICE_LIMIT})`;
  console.log(`✓ ${email} can now be signed in on up to ${describeLimit(limit)} at once. This is ${how}.`);
  console.log(`  Before: ${before.device_limit_override == null ? "no override" : `override of ${before.device_limit_override}`}`);
}

if (require.main === module) {
  main().catch((err) => fail(err.message));
}

module.exports = { parseLimitArg };
