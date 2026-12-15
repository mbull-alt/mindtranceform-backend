#!/usr/bin/env node
// Usage: node scripts/grant-creator-access.js <email> [tier=pro] [cap=5] [days=90] [notes...]
//
// RETIRED 2026-12-15: the cap argument is stored for the record but nothing
// enforces it. Every signed-in account gets 3 devices, or user_profiles.
// device_limit_override; set that with scripts/set-device-limit.js.
//
// cap accepts the literal string "none" to store NULL (uncapped) — that's
// the right value for org/clinic/pilot/partner grants (Atlanta Rehab, NGHS,
// Cohen, Headstrong, Boulder Crest, the AL/Young pilot): there's no support
// desk behind the device-cap 403, so a locked-out partner is a worse outcome
// than a comped partner sharing a login. Getting "none" requires typing it —
// omitting the argument defaults to a CAPPED grant of 5 (phone, tablet,
// laptop, replacement phone), reserved for influencer/creator accounts where
// sharing credentials is the actual risk. Uncapped is a deliberate choice,
// not the default you get by forgetting the argument.
//
// Examples:
//   node scripts/grant-creator-access.js someone@example.com pro none 365 "Atlanta Rehab pilot — uncapped"
//   node scripts/grant-creator-access.js creator@example.com pro 5 90 "influencer — capped"

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const { createClient } = require("@supabase/supabase-js");
const { buildCreatorGrant } = require("../creatorAccess");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

async function main() {
  const [,, email, tierArg, capArg, daysArg, ...notesArr] = process.argv;

  if (!email) {
    console.error("Usage: node scripts/grant-creator-access.js <email> [tier=pro] [cap=5] [days=90] [notes...]");
    process.exit(1);
  }

  const tier = tierArg || "pro";
  // "none" (case-insensitive) -> null, uncapped. Omitted -> 5, capped (see
  // header comment for why the safe-by-default direction is capped, not
  // uncapped). Anything else parses as the cap value; garbage falls back to 5.
  let deviceCap;
  if (capArg && capArg.toLowerCase() === "none") {
    deviceCap = null;
  } else if (capArg) {
    const parsedCap = parseInt(capArg, 10);
    deviceCap = (!Number.isNaN(parsedCap) && parsedCap > 0) ? parsedCap : 5;
  } else {
    deviceCap = 5;
  }
  const days = parseInt(daysArg || "90", 10);
  const notes = notesArr.join(" ") || null;
  const grant = buildCreatorGrant({ tier, days, deviceCap, notes });
  const expiresAt = grant.creator_access_expires_at;

  const { data: profile, error: lookupErr } = await supabase
    .from("user_profiles")
    .select("user_id, email")
    .eq("email", email)
    .single();

  if (lookupErr || !profile) {
    console.error(`No user profile found for ${email}. Has the user signed up?`);
    process.exit(1);
  }

  const { error: updateErr } = await supabase
    .from("user_profiles")
    .update(grant)
    .eq("email", email);

  if (updateErr) {
    console.error("Failed to grant access:", updateErr.message);
    process.exit(1);
  }

  await supabase.from("audit_log").insert({
    event:          "creator_access_granted",
    actor_email:    process.env.ADMIN_EMAIL || "cli",
    target_user_id: profile.user_id,
    target_email:   email,
    details:        { tier, deviceCap, expiresAt, days, notes },
  });

  console.log(`✓ Granted ${tier} creator access to ${email}`);
  console.log(`  Devices    : the account-wide limit applies (3 unless overridden). The cap`);
  console.log(`               argument is no longer enforced; to change the limit, run`);
  console.log(`               node scripts/set-device-limit.js ${email} <n|none>`);
  console.log(`  Expires    : ${expiresAt}`);
  if (notes) console.log(`  Notes      : ${notes}`);
}

main().catch(err => { console.error(err); process.exit(1); });
