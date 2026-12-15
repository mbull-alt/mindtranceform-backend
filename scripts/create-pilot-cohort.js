#!/usr/bin/env node
// Usage: node scripts/create-pilot-cohort.js <code> <name> <seats> [days=90] [cap|none=none]
//          [--sponsor <label>] [--starts YYYY-MM-DD] [--ends YYYY-MM-DD]
//          [--stripe-coupon <coupon id> [--test]]
//
// Inserts a pilot_cohorts row (migrations/011_pilot_cohorts.sql). Participants
// then redeem <code> in the app (POST /pilot/redeem) for <days> of comped Pro.
//
// RETIRED 2026-12-15: the cap argument is stored on the cohort for the record
// but nothing enforces it. Every signed-in account, pilots included, gets 3
// devices unless user_profiles.device_limit_override is set
// (scripts/set-device-limit.js).
//
// --sponsor is an organisation label only. Never put sponsor staff names or
// contact details here — pilot_cohorts holds no personal data.
//
// --stripe-coupon attaches a customer-facing Stripe promotion code, also named
// <code>, to an EXISTING coupon, for participants who convert to self-pay. It
// never creates a coupon, and nothing Stripe-side happens unless it's passed.
// The key mode must match --test, as in create-partner-coupons.js.
//
// Examples:
//   node scripts/create-pilot-cohort.js ALGUARD "AL Guard pilot" 200 90 none --sponsor "Alabama National Guard"
//   node scripts/create-pilot-cohort.js TESTPILOT "Test pilot" 3 7 --stripe-coupon alguard25 --test

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const { createClient } = require("@supabase/supabase-js");
const { normalizePilotCode } = require("../lib/pilotCohorts");

const USAGE = "Usage: node scripts/create-pilot-cohort.js <code> <name> <seats> [days=90] [cap|none] [--sponsor <label>] [--starts YYYY-MM-DD] [--ends YYYY-MM-DD] [--stripe-coupon <id> [--test]]";

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--test") flags.test = true;
    else if (a.startsWith("--")) {
      if (argv[i + 1] === undefined) fail(`${a} needs a value.\n${USAGE}`);
      flags[a.slice(2)] = argv[++i];
    } else positional.push(a);
  }
  return { positional, flags };
}

function parseDate(label, value) {
  if (value === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(`--${label} must be YYYY-MM-DD.`);
  return value + "T00:00:00Z";
}

async function attachStripePromotionCode(couponId, code, isTest) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) fail("STRIPE_SECRET_KEY is not set — cohort was created, Stripe promotion code was not.");
  const keyMode = key.startsWith("sk_live") ? "LIVE" : key.startsWith("sk_test") ? "TEST" : "UNKNOWN";
  if (keyMode === "LIVE" && isTest) fail("Key is sk_live_ but --test was passed — cohort created, no promotion code.");
  if (keyMode === "TEST" && !isTest) fail("Key is sk_test_ but --test was not passed — cohort created, no promotion code.");

  const stripeClient = require("stripe")(key);
  const coupon = await stripeClient.coupons.retrieve(couponId); // throws if it doesn't exist
  const existing = await stripeClient.promotionCodes.list({ code, limit: 1 });
  if (existing.data.length) {
    console.log(`  Stripe     : promotion code ${code} already exists (${existing.data[0].id}) — left as is`);
    return;
  }
  const promo = await stripeClient.promotionCodes.create({
    coupon: coupon.id,
    code,
    metadata: { pilot_code: code, created_by_script: "scripts/create-pilot-cohort.js" },
  });
  console.log(`  Stripe     : promotion code ${promo.code} → coupon ${coupon.id} (${keyMode})`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [codeArg, name, seatsArg, daysArg, capArg] = positional;
  if (!codeArg || !name || !seatsArg) fail(USAGE);

  const code = normalizePilotCode(codeArg);
  if (!code) fail("Code must be 3-40 characters: letters, digits, - or _.");
  const seatLimit = parseInt(seatsArg, 10);
  if (!(seatLimit > 0)) fail("Seats must be a positive integer.");
  const accessDays = parseInt(daysArg || "90", 10);
  if (!(accessDays > 0)) fail("Days must be a positive integer.");
  let deviceCap = null;
  if (capArg && capArg.toLowerCase() !== "none") {
    deviceCap = parseInt(capArg, 10);
    if (!(deviceCap > 0)) fail('Cap must be a positive integer or "none".');
  }
  const startsAt = parseDate("starts", flags.starts);
  const endsAt   = parseDate("ends", flags.ends);
  if (startsAt && endsAt && endsAt <= startsAt) fail("--ends must be after --starts.");

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const { data: cohort, error } = await supabase
    .from("pilot_cohorts")
    .insert({
      code,
      name,
      sponsor_label: flags.sponsor || null,
      seat_limit:    seatLimit,
      access_days:   accessDays,
      device_cap:    deviceCap,
      ...(startsAt ? { starts_at: startsAt } : {}),
      ...(endsAt ? { ends_at: endsAt } : {}),
    })
    .select()
    .single();
  if (error) fail(error.code === "23505" ? `A pilot cohort with code ${code} already exists.` : `Insert failed: ${error.message}`);

  await supabase.from("audit_log").insert({
    event:       "pilot_cohort_created",
    actor_email: process.env.ADMIN_EMAIL || "cli",
    details:     { code, name, seat_limit: seatLimit, access_days: accessDays, device_cap: deviceCap },
  });

  console.log(`✓ Created pilot cohort ${cohort.code} (${cohort.id})`);
  console.log(`  Name       : ${cohort.name}${cohort.sponsor_label ? ` — ${cohort.sponsor_label}` : ""}`);
  console.log(`  Seats      : ${cohort.seat_limit}`);
  console.log(`  Access     : ${cohort.access_days} days of Pro from redemption`);
  console.log(`  Devices    : account-wide limit of 3 per participant (cap argument not enforced)`);
  console.log(`  Window     : ${cohort.starts_at} → ${cohort.ends_at || "open-ended"}`);
  console.log(`  Report     : GET /admin/reporting/pilot/${cohort.code}/report.html`);

  if (flags["stripe-coupon"]) await attachStripePromotionCode(flags["stripe-coupon"], code, !!flags.test);
}

main().catch((err) => { console.error(err.message || err); process.exit(1); });
