const {
  DEFAULT_DEVICE_LIMIT, REMOVAL_LIMIT,
  effectiveDeviceLimit, describeLimit, resolveDeviceId, isActive,
  decideRegistration, decideDeviceAccess, canRemoveDevice, describeUserAgent, publicDevice,
} = require("../lib/deviceLimit");
const { parseLimitArg } = require("../scripts/set-device-limit");

const NOW = new Date("2026-12-15T12:00:00Z");
const daysAgo = (d) => new Date(NOW.getTime() - d * 86400000).toISOString();
const ID_A = "5f0c3a8e-1d2b-4c6a-9e7f-0a1b2c3d4e5f";
const ID_B = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

describe("effectiveDeviceLimit", () => {
  test("default is 3", () => {
    expect(DEFAULT_DEVICE_LIMIT).toBe(3);
    expect(effectiveDeviceLimit(null)).toBe(3);
    expect(effectiveDeviceLimit({})).toBe(3);
    expect(effectiveDeviceLimit({ device_limit_override: null })).toBe(3);
  });
  test("a positive integer override wins, above or below the default", () => {
    expect(effectiveDeviceLimit({ device_limit_override: 50 })).toBe(50);
    expect(effectiveDeviceLimit({ device_limit_override: 5 })).toBe(5);
    expect(effectiveDeviceLimit({ device_limit_override: 1 })).toBe(1);
  });
  test("zero, negative, fractional or non-numeric overrides fall back to 3", () => {
    for (const o of [0, -2, 2.5, "10", NaN]) expect(effectiveDeviceLimit({ device_limit_override: o })).toBe(3);
  });
  test("the retired creator_access_device_cap is ignored", () => {
    expect(effectiveDeviceLimit({ creator_access_device_cap: 5 })).toBe(3);
    expect(effectiveDeviceLimit({ creator_access_device_cap: null })).toBe(3);
  });
  test("describeLimit says it in words", () => {
    expect(describeLimit(1)).toBe("1 device");
    expect(describeLimit(3)).toBe("3 devices");
  });
});

describe("removal rate limit", () => {
  test("5 removals per window: the 5th is allowed, the 6th is not", () => {
    expect(REMOVAL_LIMIT).toBe(5);
    expect(canRemoveDevice(0)).toBe(true);
    expect(canRemoveDevice(4)).toBe(true);
    expect(canRemoveDevice(5)).toBe(false);
    expect(canRemoveDevice(9)).toBe(false);
  });
});

describe("resolveDeviceId", () => {
  test("header first, cookie as fallback", () => {
    expect(resolveDeviceId({ headers: { "x-device-id": ID_A } }, { device_id: ID_B })).toEqual({ deviceId: ID_A, source: "header" });
    expect(resolveDeviceId({ headers: {} }, { device_id: ID_B })).toEqual({ deviceId: ID_B, source: "cookie" });
    expect(resolveDeviceId({ headers: {} }, {})).toEqual({ deviceId: null, source: null });
  });
  test("malformed values are ignored, not stored", () => {
    expect(resolveDeviceId({ headers: { "x-device-id": "<script>" } }, { device_id: ID_B }).source).toBe("cookie");
    expect(resolveDeviceId({ headers: { "x-device-id": "short" } }, {}).deviceId).toBeNull();
    expect(resolveDeviceId({ headers: { "x-device-id": "a".repeat(65) } }, {}).deviceId).toBeNull();
  });
  test("identity does not depend on IP or user agent", () => {
    const wifi = { headers: { "x-device-id": ID_A, "x-forwarded-for": "203.0.113.7", "user-agent": "UA/1" }, ip: "203.0.113.7" };
    const cell = { headers: { "x-device-id": ID_A, "x-forwarded-for": "198.51.100.42", "user-agent": "UA/2" }, ip: "198.51.100.42" };
    expect(resolveDeviceId(wifi, {}).deviceId).toBe(resolveDeviceId(cell, {}).deviceId);
  });
});

describe("decideRegistration", () => {
  const active = { last_seen_at: daysAgo(2), revoked_at: null };
  test("known active device is refreshed even at the limit", () => {
    expect(decideRegistration({ existing: active, activeCount: 3, limit: 3, now: NOW })).toBe("known");
  });
  test("new device under the limit registers", () => {
    expect(decideRegistration({ existing: null, activeCount: 2, limit: 3, now: NOW })).toBe("register");
  });
  test("new device at the limit is refused", () => {
    expect(decideRegistration({ existing: null, activeCount: 3, limit: 3, now: NOW })).toBe("limit_reached");
  });
  test("a removed device counts as new", () => {
    const revoked = { last_seen_at: daysAgo(1), revoked_at: daysAgo(0) };
    expect(decideRegistration({ existing: revoked, activeCount: 3, limit: 3, now: NOW })).toBe("limit_reached");
    expect(decideRegistration({ existing: revoked, activeCount: 2, limit: 3, now: NOW })).toBe("register");
  });
  test("a device unseen for over 30 days has aged out and counts as new", () => {
    const stale = { last_seen_at: daysAgo(31), revoked_at: null };
    expect(isActive(stale, NOW)).toBe(false);
    expect(decideRegistration({ existing: stale, activeCount: 3, limit: 3, now: NOW })).toBe("limit_reached");
    expect(decideRegistration({ existing: stale, activeCount: 2, limit: 3, now: NOW })).toBe("register");
  });
});

describe("decideDeviceAccess", () => {
  test("registered and active -> ok", () => {
    expect(decideDeviceAccess({ last_seen_at: daysAgo(1), revoked_at: null }, NOW)).toBe("ok");
  });
  test("removed -> revoked", () => {
    expect(decideDeviceAccess({ last_seen_at: daysAgo(1), revoked_at: daysAgo(0) }, NOW)).toBe("revoked");
  });
  test("never registered or aged out -> unregistered", () => {
    expect(decideDeviceAccess(null, NOW)).toBe("unregistered");
    expect(decideDeviceAccess({ last_seen_at: daysAgo(40), revoked_at: null }, NOW)).toBe("unregistered");
  });
});

describe("describeUserAgent", () => {
  const cases = [
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1", "iPhone, Safari"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", "iPhone, App"],
    ["Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36", "Android phone, Chrome"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0", "Windows, Edge"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15", "Mac, Safari"],
    ["", "Unknown device"],
  ];
  test.each(cases)("%s", (ua, label) => expect(describeUserAgent(ua).label).toBe(label));
});

describe("publicDevice", () => {
  test("flags the current device and never exposes the raw device_id", () => {
    const row = { id: "r1", device_id: ID_A, device_label: "Mac, Safari", platform: "Mac", last_seen_at: daysAgo(1) };
    expect(publicDevice(row, ID_A)).toEqual({ id: "r1", label: "Mac, Safari", platform: "Mac", last_seen_at: daysAgo(1), approx_country: null, is_current: true });
    expect(publicDevice(row, ID_B).is_current).toBe(false);
    expect(publicDevice(row, null).is_current).toBe(false);
  });
});

describe("set-device-limit argument", () => {
  test("accepts 1..1000 and none", () => {
    expect(parseLimitArg("50")).toEqual({ ok: true, value: 50 });
    expect(parseLimitArg("none")).toEqual({ ok: true, value: null });
    expect(parseLimitArg("NONE")).toEqual({ ok: true, value: null });
  });
  test("rejects junk", () => {
    for (const a of [undefined, "", "0", "-1", "2.5", "abc", "1001"]) expect(parseLimitArg(a).ok).toBe(false);
  });
});
