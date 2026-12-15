// Returns true if the user profile entitles access to Pro features.
// Checks paying subscriber first, then active creator grant with expiry.
function isEntitledToPro(profile) {
  if (!profile) return false;
  if (profile.is_subscriber) return true;
  if (!profile.creator_access_active) return false;
  if (profile.creator_access_expires_at) {
    return new Date(profile.creator_access_expires_at) > new Date();
  }
  return true;
}

const PLAN_RANK = { single: 1, premium: 2, pro: 3 };

// Highest tier the user is entitled to right now: the greater of what they pay
// for and what they have been comped. Returns null for no entitlement.
// Creator grants expire via isEntitledToPro(); `plan` never does — keep them separate.
function effectivePlan(profile) {
  if (!profile) return null;
  const paid = PLAN_RANK[profile.plan] ? profile.plan : null;
  const comped = isEntitledToPro(profile) && !profile.is_subscriber
    ? (PLAN_RANK[profile.creator_access_tier] ? profile.creator_access_tier : "pro")
    : null;
  if (!paid) return comped;
  if (!comped) return paid;
  return PLAN_RANK[comped] > PLAN_RANK[paid] ? comped : paid;
}

// The user_profiles columns for a creator grant. Single source for every grant
// path — scripts/grant-creator-access.js and POST /pilot/redeem.
// creator_access_device_cap is retired (2026-12-15): nothing enforces it. The
// device limit is user_profiles.device_limit_override, else 3 (see
// lib/deviceLimit.js and scripts/set-device-limit.js). It is still written so
// grant history keeps the requested value.
function buildCreatorGrant({ tier = "pro", days, deviceCap, notes = null, now = new Date() }) {
  return {
    creator_access_tier:       tier,
    creator_access_active:     true,
    creator_access_granted_at: now.toISOString(),
    creator_access_expires_at: new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString(),
    creator_access_device_cap: deviceCap,
    creator_access_notes:      notes,
  };
}

// Columns buildPlanStatus reads — select these whenever you return plan status.
const PLAN_STATUS_COLUMNS = "plan, subscription_status, current_period_end, is_subscriber, creator_access_tier, creator_access_active, creator_access_expires_at, creator_access_device_cap, creator_access_granted_at";

// Plan-status response body shared by /auth/verify and /pilot/redeem, so the
// app can apply either with the same code.
function buildPlanStatus(user, profile) {
  return {
    success:            true,
    user_id:            user.id,
    email:              user.email || null,
    guest:              !user.email,
    plan:               profile?.plan || null,
    effective_plan:     effectivePlan(profile),
    status:             profile?.subscription_status || "free",
    is_subscriber:      profile?.is_subscriber || false,
    is_entitled_to_pro: isEntitledToPro(profile),
    current_period_end: profile?.current_period_end || null,
    creator_access:     profile?.creator_access_tier ? {
      tier:       profile.creator_access_tier,
      expires_at: profile.creator_access_expires_at || null,
      granted_at: profile.creator_access_granted_at || null,
    } : null,
  };
}

// Minimal cookie parser — avoids adding cookie-parser dependency.
function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const pair of cookieHeader.split(";")) {
    const idx = pair.indexOf("=");
    if (idx < 0) continue;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (k) cookies[k] = v;
  }
  return cookies;
}

async function appendAuditLog(supabase, event, actorEmail, targetUserId, targetEmail, details) {
  await supabase.from("audit_log").insert({
    event,
    actor_email:    actorEmail    || null,
    target_user_id: targetUserId  || null,
    target_email:   targetEmail   || null,
    details:        details       || {},
  });
}

module.exports = {
  isEntitledToPro,
  parseCookies,
  appendAuditLog,
  effectivePlan,
  buildCreatorGrant,
  buildPlanStatus,
  PLAN_STATUS_COLUMNS,
  PLAN_RANK,
};
