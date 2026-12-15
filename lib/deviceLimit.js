// Per-account device limit (decision 2026-12-15, supersedes 2026-09-03).
//
// Every signed-in account may be active on DEFAULT_DEVICE_LIMIT devices, or
// user_profiles.device_limit_override if set. Guests are out of scope.
// Over the limit, /auth/verify returns 409 device_limit_reached with the active
// devices, and the user removes one themselves (DELETE /account/devices/:id).
// There is deliberately no "contact support" dead end.
//
// Device identity: a random ID the app keeps in localStorage and sends as
// X-Device-Id, with the server's device_id cookie as fallback (cookies are
// cleared or isolated in some webviews, and the app and API are cross-site).
// No IP, no user agent in the identity: wifi -> cellular, or a browser update,
// must stay the same device.
//
// Limits of this: web has no hardware ID. Clearing site data looks like a new
// device (the user removes the stale one), and two people sharing one browser
// profile look like one device. It deters casual login sharing; it does not
// prove one person per account.

const DEFAULT_DEVICE_LIMIT = 3;
const ACTIVE_WINDOW_DAYS   = 30;
const REMOVAL_LIMIT        = 5;
const REMOVAL_WINDOW_DAYS  = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// Random UUIDs from the app or the server; anything else is ignored rather
// than stored, so the header can't be used to write arbitrary text.
const DEVICE_ID_RE = /^[A-Za-z0-9-]{16,64}$/;

function isValidDeviceId(id) {
  return typeof id === "string" && DEVICE_ID_RE.test(id);
}

// Effective limit: the override if it's a positive integer, else the default.
function effectiveDeviceLimit(profile) {
  const o = profile?.device_limit_override;
  return Number.isInteger(o) && o > 0 ? o : DEFAULT_DEVICE_LIMIT;
}

function describeLimit(n) {
  return n === 1 ? "1 device" : `${n} devices`;
}

// X-Device-Id header first, then the cookie. Returns { deviceId, source }.
function resolveDeviceId(req, cookies) {
  const header = req.headers["x-device-id"];
  if (isValidDeviceId(header)) return { deviceId: header, source: "header" };
  const cookie = cookies?.device_id;
  if (isValidDeviceId(cookie)) return { deviceId: cookie, source: "cookie" };
  return { deviceId: null, source: null };
}

function activeSince(now = new Date()) {
  return new Date(now.getTime() - ACTIVE_WINDOW_DAYS * DAY_MS).toISOString();
}

function isActive(row, now = new Date()) {
  return !!row && !row.revoked_at && !!row.last_seen_at && row.last_seen_at >= activeSince(now);
}

// What /auth/verify should do with this device.
//   existing:    this device's user_devices row, or null
//   activeCount: active devices on the account (this one included if active)
function decideRegistration({ existing, activeCount, limit, now = new Date() }) {
  if (isActive(existing, now)) return "known";
  return activeCount < limit ? "register" : "limit_reached";
}

// What requireDevice should do with a request on a paid route.
function decideDeviceAccess(row, now = new Date()) {
  if (!row) return "unregistered";
  if (row.revoked_at) return "revoked";
  if (!isActive(row, now)) return "unregistered";
  return "ok";
}

function canRemoveDevice(recentRemovals) {
  return recentRemovals < REMOVAL_LIMIT;
}

// "iPhone, Safari"-style label from the user agent. Display only; never part
// of the identity.
function describeUserAgent(ua = "") {
  let platform = "Unknown device";
  if (/iPad/.test(ua)) platform = "iPad";
  else if (/iPhone|iPod/.test(ua)) platform = "iPhone";
  else if (/Android/.test(ua)) platform = /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  else if (/CrOS/.test(ua)) platform = "Chromebook";
  else if (/Windows/.test(ua)) platform = "Windows";
  else if (/Macintosh|Mac OS X/.test(ua)) platform = "Mac";
  else if (/Linux/.test(ua)) platform = "Linux";

  let browser = null;
  if (/Edg(e|A|iOS)?\//.test(ua)) browser = "Edge";
  else if (/FxiOS|Firefox\//.test(ua)) browser = "Firefox";
  else if (/SamsungBrowser\//.test(ua)) browser = "Samsung Internet";
  else if (/CriOS|Chrome\//.test(ua)) browser = "Chrome";
  else if (/Safari\//.test(ua)) browser = "Safari";
  else if (/iPhone|iPad|iPod/.test(ua)) browser = "App"; // WKWebView: no "Safari/" token

  return { platform, label: browser ? `${platform}, ${browser}` : platform };
}

function publicDevice(row, currentDeviceId) {
  return {
    id:             row.id,
    label:          row.device_label || "Unknown device",
    platform:       row.platform || null,
    last_seen_at:   row.last_seen_at,
    // Not collected: Render gives us no geo header, and we don't do IP lookups.
    approx_country: null,
    is_current:     !!currentDeviceId && row.device_id === currentDeviceId,
  };
}

// ── Database helpers (supabase passed in, so tests can use a fake) ──────────

const DEVICE_COLUMNS = "id, device_id, device_label, platform, last_seen_at, created_at, revoked_at";

// Rows from before device_id existed (fingerprint-only) are ignored: they
// can't be matched to a device, so every device simply registers again.
async function listActiveDevices(supabase, userId, now = new Date()) {
  const { data, error } = await supabase
    .from("user_devices")
    .select(DEVICE_COLUMNS)
    .eq("user_id", userId)
    .not("device_id", "is", null)
    .is("revoked_at", null)
    .gte("last_seen_at", activeSince(now))
    .order("last_seen_at", { ascending: false });
  if (error) throw new Error(`user_devices: ${error.message}`);
  return data || [];
}

async function findDevice(supabase, userId, deviceId) {
  const { data, error } = await supabase
    .from("user_devices")
    .select(DEVICE_COLUMNS)
    .eq("user_id", userId)
    .eq("device_id", deviceId)
    .maybeSingle();
  if (error) throw new Error(`user_devices: ${error.message}`);
  return data;
}

// Insert, or bring back a revoked/aged-out row for the same device.
async function registerDevice(supabase, userId, deviceId, ua, now = new Date()) {
  const { label, platform } = describeUserAgent(ua);
  const { error } = await supabase
    .from("user_devices")
    .upsert({
      user_id:      userId,
      device_id:    deviceId,
      device_label: label,
      platform,
      last_seen_at: now.toISOString(),
      revoked_at:   null,
    }, { onConflict: "user_id,device_id" });
  if (error) throw new Error(`user_devices: ${error.message}`);
}

async function touchDevice(supabase, userId, deviceId, ua, now = new Date()) {
  const { label, platform } = describeUserAgent(ua);
  const { error } = await supabase
    .from("user_devices")
    .update({ last_seen_at: now.toISOString(), device_label: label, platform })
    .eq("user_id", userId)
    .eq("device_id", deviceId);
  if (error) throw new Error(`user_devices: ${error.message}`);
}

async function countRecentRemovals(supabase, userId, now = new Date()) {
  const since = new Date(now.getTime() - REMOVAL_WINDOW_DAYS * DAY_MS).toISOString();
  const { count, error } = await supabase
    .from("audit_log")
    .select("id", { count: "exact", head: true })
    .eq("event", "device.removed")
    .eq("target_user_id", userId)
    .gte("created_at", since);
  if (error) throw new Error(`audit_log: ${error.message}`);
  return count || 0;
}

module.exports = {
  DEFAULT_DEVICE_LIMIT,
  ACTIVE_WINDOW_DAYS,
  REMOVAL_LIMIT,
  REMOVAL_WINDOW_DAYS,
  isValidDeviceId,
  effectiveDeviceLimit,
  describeLimit,
  resolveDeviceId,
  activeSince,
  isActive,
  decideRegistration,
  decideDeviceAccess,
  canRemoveDevice,
  describeUserAgent,
  publicDevice,
  listActiveDevices,
  findDevice,
  registerDevice,
  touchDevice,
  countRecentRemovals,
};
