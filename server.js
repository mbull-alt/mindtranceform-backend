const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const axios = require("axios");
const stripe = require("stripe");
const { createClient } = require("@supabase/supabase-js");
const { exec } = require("child_process");
const { randomUUID } = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const rateLimit = require("express-rate-limit");
dotenv.config();

const { runDailyContentGeneration, runDailyOutreach, runWeeklyContentGeneration } = require("./contentEngine");
const { queueContentPost, approveContentPost, rejectContentPost, runScheduledPostsSweep, describeResult, renderResultPage } = require("./contentPosting");
const { handleInstagramCallback, handleDeauthorize, handleDataDeletionInstructions } = require("./instagramAuth");
const { handleFacebookCallback } = require("./facebookAuth");
const { handleTikTokStart, handleTikTokCallback, handleTikTokStatus } = require("./tiktokAuth");
const { classifyPrompt } = require("./safety/topicClassifier");
const { llmIntentCheck } = require("./safety/intentClassifier");
const { parseCookies, buildCreatorGrant, buildPlanStatus, PLAN_STATUS_COLUMNS, appendAuditLog } = require("./creatorAccess");
const deviceLimit = require("./lib/deviceLimit");
const { goalLabelForProgram, assessmentTypeForProgram, questionsForType } = require("./lib/goalLabels");
const { computeStreaks, buildHeatmap, shouldOfferReassessment } = require("./lib/streaks");
const { STEM, ANSWER_SCALE, ATTRIBUTION, itemsForInstrument, scoreAssessment, severityBand } = require("./lib/clinicalAssessments");
const { MIN_COHORT, suppressBucket, computeOutcomeStats, groupScoresByUser, computePilotEngagement } = require("./lib/reportingMetrics");
const { normalizePilotCode, evaluatePilotRedemption } = require("./lib/pilotCohorts");
const { renderPilotReport } = require("./lib/pilotReport");
const { buildSessionAudioPaths } = require("./lib/accountDeletion");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function getResendClient() {
  if (!process.env.RESEND_API_KEY) return null;
  const { Resend } = require("resend");
  return new Resend(process.env.RESEND_API_KEY);
}

const FROM = "Mind Tranceform <noreply@mindtranceformapp.com>";
const APP_URL = process.env.APP_URL || "https://app.mindtranceformapp.com";

const app = express();

// Render's proxy appends the visitor's IP as the last X-Forwarded-For entry and
// does not strip entries the client sent. Trust exactly that one hop, so req.ip
// is the visitor (what the IP-keyed rate limiters see) and a forged
// X-Forwarded-For can't pick its own rate-limit bucket. `true` would trust the
// left-most, client-controlled entry. Override with TRUST_PROXY_HOPS if the hop
// count turns out different; check with GET /admin/client-ip.
const TRUST_PROXY_HOPS = Number.parseInt(process.env.TRUST_PROXY_HOPS ?? "1", 10);
app.set("trust proxy", Number.isInteger(TRUST_PROXY_HOPS) && TRUST_PROXY_HOPS >= 0 ? TRUST_PROXY_HOPS : 1);

const PORT = process.env.PORT || 8080;
const stripeClient = stripe(process.env.STRIPE_SECRET_KEY);

// Annual subscription prices — "limited time" pricing decided 2026-06-19, Stripe
// Price objects created 2026-07-09 (see Discussions/code-prompts/annual-pricing-
// stripe-live.md). Prefer env vars (matches STRIPE_PRICE_PREMIUM/PRO convention
// below) but fall back to the known literal IDs so this works without a Render
// env var change — Price IDs aren't secrets, they're sent to the client-visible
// Checkout Session either way.
const STRIPE_PRICE_PREMIUM_ANNUAL = process.env.STRIPE_PRICE_PREMIUM_ANNUAL || "price_1Trjhu20DZybuAfdynOedTqC";
const STRIPE_PRICE_PRO_ANNUAL     = process.env.STRIPE_PRICE_PRO_ANNUAL     || "price_1Trji020DZybuAfd9zBo0xk1";

// CORS. Credentials (the device_id cookie, the fallback device identity) are
// allowed only for an allowlist of known app origins. Every other origin,
// white-label custom domains included, gets the original "*" with no
// credentials: it keeps working, it just never sees the cookie.
// Add origins with CORS_CREDENTIAL_ORIGINS (comma-separated, exact origins,
// e.g. http://localhost:5173 for local dev against this backend).
// Any new custom header a browser client sends must be added to allowedHeaders.
const CORS_ALLOWED_HEADERS = ["Authorization", "Content-Type", "X-Device-Id", "Range", "X-Admin-Key", "sentry-trace", "baggage"];
const CREDENTIAL_ORIGINS = new Set(
  ["https://app.mindtranceformapp.com", APP_URL, ...(process.env.CORS_CREDENTIAL_ORIGINS || "").split(",")]
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean)
);
app.use(cors((req, cb) => {
  const origin = req.headers.origin;
  cb(null, origin && CREDENTIAL_ORIGINS.has(origin)
    ? { origin, credentials: true, allowedHeaders: CORS_ALLOWED_HEADERS }
    : { origin: "*", credentials: false, allowedHeaders: CORS_ALLOWED_HEADERS });
}));
// Raw-body parsing for Stripe must run BEFORE the global JSON parser.
// body-parser skips re-parsing once req._body is set, so registering
// express.raw() here for the webhook path guarantees constructEvent()
// receives a Buffer even though express.json() also runs afterwards.
app.use("/webhook/stripe", express.raw({ type: "application/json" }));
app.use(express.json({ limit: "10mb" }));

// ─── AUTH MIDDLEWARE ──────────────────────────────────────────────────────────
async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace("Bearer ", "");
  if (!token) return res.status(401).json({ success: false, error: "Unauthorized" });
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return res.status(401).json({ success: false, error: "Unauthorized" });
  req.user = user;
  next();
}

// ─── DEVICE LIMIT ─────────────────────────────────────────────────────────────
// See lib/deviceLimit.js. DEVICE_LIMIT_ENFORCE=true blocks; anything else is
// log-only: devices register, and would-be blocks are written to audit_log as
// events with details.enforced=false, but nobody is refused.
function deviceLimitEnforced() {
  return process.env.DEVICE_LIMIT_ENFORCE === "true";
}

// Guests (anonymous Supabase users, no email) are out of scope. The admin is
// skipped because the app never calls /auth/verify for the admin account, so
// the admin would never have a registered device.
function deviceLimitApplies(user) {
  if (!user?.email) return false;
  if (process.env.ADMIN_EMAIL && user.email === process.env.ADMIN_EMAIL) return false;
  return true;
}

function auditDevice(event, user, details) {
  appendAuditLog(supabase, event, user.email, user.id, user.email, details)
    .catch((e) => console.error(`[device] audit_log ${event}:`, e.message));
}

// Mount after requireAuth on routes that cost money. A valid JWT keeps working
// after a device is removed, so without this, removing a device is cosmetic.
// Fails open on database errors (logged): a lockout is worse than a missed check.
async function requireDevice(req, res, next) {
  if (!deviceLimitApplies(req.user)) return next();
  const { deviceId } = deviceLimit.resolveDeviceId(req, parseCookies(req.headers.cookie));
  let verdict;
  try {
    const row = deviceId ? await deviceLimit.findDevice(supabase, req.user.id, deviceId) : null;
    verdict = deviceLimit.decideDeviceAccess(row);
    if (verdict === "ok") {
      deviceLimit.touchDevice(supabase, req.user.id, deviceId, req.headers["user-agent"])
        .catch((e) => console.error("[device] touch:", e.message));
      return next();
    }
  } catch (err) {
    console.error("[device] requireDevice failed open:", err.message);
    return next();
  }
  const enforced = deviceLimitEnforced();
  auditDevice("device.revoked_request_blocked", req.user, {
    enforced, reason: verdict, path: req.path, device_id: deviceId,
  });
  if (!enforced) return next();
  if (verdict === "revoked") {
    return res.status(401).json({
      success: false, error: "device_revoked", code: "device_revoked",
      message: "This device was removed from your account.",
    });
  }
  return res.status(401).json({
    success: false, error: "device_unregistered", code: "device_unregistered",
    message: "This device needs to be confirmed before you continue.",
  });
}

async function requireAdmin(req, res, next) {
  // Legacy x-admin-key support (cron jobs, CLI)
  const adminKey = process.env.ADMIN_KEY;
  if (adminKey && req.headers["x-admin-key"] === adminKey) return next();

  // JWT-based: accept any logged-in user whose email matches ADMIN_EMAIL
  const adminEmail = process.env.ADMIN_EMAIL;
  const token = req.headers.authorization?.replace("Bearer ", "");
  if (adminEmail && token) {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (!error && user?.email === adminEmail) return next();
  }

  return res.status(401).json({ error: "Unauthorized" });
}

// ─── VOICE MAP ───────────────────────────────────────────────────────────────
// Default IDs are well-known ElevenLabs library voices.
// Override any slot via the corresponding environment variable in Render.
const VOICE_MAP = {
  "Female Calm":        process.env.ELEVENLABS_VOICE_FEMALE_CALM    || "XrExE9yKIg1WjnnlVkGX", // Matilda — naturally slow and warm
  "Female Warm":        process.env.ELEVENLABS_VOICE_FEMALE_WARM    || "EXAVITQu4vr4xnSDxMaL", // Bella
  "Female Whisper":     process.env.ELEVENLABS_VOICE_FEMALE_WHISPER || "ThT5KcBeYPX3keUQqHPh", // Dorothy
  "Female British":     process.env.ELEVENLABS_VOICE_FEMALE_BRITISH || "XB0fDUnXU5powFXDhCwa", // Charlotte
  "Male Calm":          process.env.ELEVENLABS_VOICE_MALE_CALM      || "onwK4e9ZLuTAKqWW03F9", // Daniel — calm British
  "Male Deep Hypnosis": process.env.ELEVENLABS_VOICE_MALE_DEEP      || "N2lVS1w4EtoT3dr4eOWO", // Callum — slow and measured
  "Male Warm":          process.env.ELEVENLABS_VOICE_MALE_WARM      || "pNInz6obpgDQGcFmaJgB", // Adam
  "Male British":       process.env.ELEVENLABS_VOICE_MALE_BRITISH   || "N2lVS1w4EtoT3dr4eOWO", // Callum
};

// ─── EMAIL HELPERS ────────────────────────────────────────────────────────────
function emailWrap(body) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#07091a;font-family:system-ui,sans-serif;color:#e8e6f0;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#07091a;padding:40px 0;">
<tr><td align="center"><table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
<tr><td style="padding:0 24px;">
  <div style="text-align:center;padding:32px 0 24px;">
    <h1 style="font-size:26px;font-weight:300;letter-spacing:0.12em;color:#e8e6f0;margin:0;">
      Mind <em style="color:#d4b896;font-style:italic;">Tranceform</em>
    </h1>
    <p style="font-size:11px;letter-spacing:0.22em;text-transform:uppercase;color:#8a879e;margin:6px 0 0;">Personalized Meditation &amp; Hypnosis</p>
  </div>
  <div style="background:rgba(255,255,255,0.04);border:0.5px solid rgba(255,255,255,0.1);border-radius:16px;padding:32px;">
    ${body}
  </div>
  <div style="text-align:center;padding:24px 0 0;font-size:11px;color:#8a879e;line-height:1.8;">
    <a href="${APP_URL}" style="color:#a8d8c8;text-decoration:none;">Open App</a> &nbsp;·&nbsp;
    You're receiving this because you signed up for Mind Tranceform.
    &nbsp;·&nbsp; <a href="${APP_URL}/unsubscribe" style="color:#8a879e;text-decoration:none;">Unsubscribe</a>
  </div>
</td></tr>
</table></td></tr>
</table></body></html>`;
}

function cta(text, url) {
  return `<a href="${url}" style="display:block;text-align:center;background:linear-gradient(135deg,rgba(168,216,200,0.2),rgba(201,168,216,0.2));border:0.5px solid #a8d8c8;border-radius:10px;padding:14px 24px;color:#a8d8c8;text-decoration:none;font-size:15px;letter-spacing:0.04em;margin-top:24px;">${text}</a>`;
}

function p(text) {
  return `<p style="color:#c8c5d8;font-size:15px;line-height:1.75;margin:0 0 16px;">${text}</p>`;
}

function h(text) {
  return `<h2 style="color:#e8e6f0;font-size:20px;font-weight:300;margin:0 0 20px;">${text}</h2>`;
}

async function logEmail(userId, email, type) {
  await supabase.from("email_log").insert({ user_id: userId, email, type });
}

async function hasEmailBeenSent(userId, type) {
  const { data } = await supabase
    .from("email_log")
    .select("id")
    .eq("user_id", userId)
    .eq("type", type)
    .limit(1);
  return data?.length > 0;
}

// In-memory lock: prevents duplicate sends when /user/register fires concurrently
const _emailInProgress = new Set();

// ─── EMAIL SENDERS ────────────────────────────────────────────────────────────
async function sendWelcomeEmail(userId, email) {
  const lockKey = `${userId}:seq_day0`;
  if (_emailInProgress.has(lockKey)) {
    console.log(`[email] welcome send already in progress for ${email} — skipping`);
    return;
  }
  _emailInProgress.add(lockKey);
  try {
    console.log(`[email] sendWelcomeEmail → userId=${userId} to=${email} from=${FROM}`);
    if (await hasEmailBeenSent(userId, "seq_day0")) {
      console.log(`[email] welcome already logged for ${email} — skipping`);
      return;
    }
    const resend = getResendClient();
    if (!resend) {
      console.warn("[email] RESEND_API_KEY not set — skipping welcome email");
      return;
    }
    // Log BEFORE sending — prevents a second concurrent call from passing the DB check
    await logEmail(userId, email, "seq_day0");
    const welcomeBody = [
      "Welcome to Mind Tranceform",
      "",
      "Your personalized meditation and hypnosis session is ready to create — it takes less than 2 minutes.",
      "",
      "Tell us your name and goal. We'll write a script just for you, voice it with AI, and layer it with healing frequencies. It's entirely yours.",
      "",
      `Create your session: ${APP_URL}`,
      "",
      "You're receiving this because you signed up for Mind Tranceform.",
      `Unsubscribe: ${APP_URL}/unsubscribe`,
    ].join("\n");
    const result = await resend.emails.send({
      from: FROM,
      reply_to: "support@mindtranceformapp.com",
      to: email,
      subject: "Your free session is ready — create it now",
      text: welcomeBody,
      html: emailWrap(
        h("Welcome to Mind Tranceform") +
        p("Your personalized meditation and hypnosis session is ready to create — it takes less than 2 minutes.") +
        p("Tell us your name and goal. We'll write a script just for you, voice it with AI, and layer it with healing frequencies. It's entirely yours.") +
        cta("Create My Session ✦", APP_URL)
      ),
    });
    console.log(`[email] welcome sent ✓ to=${email} id=${result?.data?.id ?? JSON.stringify(result)}`);
  } catch (err) {
    console.error(`[email] welcome FAILED to=${email} — ${err?.message}`, err?.response?.data ?? err);
  } finally {
    _emailInProgress.delete(lockKey);
  }
}

async function sendSessionDeliveryEmail(email, { name, program, voice, script }) {
  if (!email) {
    console.warn("[email] sendSessionDeliveryEmail — no email address (guest user?), skipping");
    return;
  }
  console.log(`[email] sendSessionDeliveryEmail → to=${email} program=${program} from=${FROM}`);
  const resend = getResendClient();
  if (!resend) {
    console.warn("[email] RESEND_API_KEY not set — skipping session delivery email");
    return;
  }
  const previewScript = script.slice(0, 600) + (script.length > 600 ? "..." : "");
  const deliveryText = [
    `Your session is ready, ${name}`,
    "",
    `Your personalized ${program} session has been created with a ${voice} voice.`,
    "Open the app to listen, or read your script below.",
    "",
    previewScript,
    "",
    `Listen in the app: ${APP_URL}`,
    "",
    "You're receiving this because you signed up for Mind Tranceform.",
    `Unsubscribe: ${APP_URL}/unsubscribe`,
  ].join("\n");
  try {
    const result = await resend.emails.send({
      from: FROM,
      reply_to: "support@mindtranceformapp.com",
      to: email,
      subject: `Your ${program} session is ready, ${name}`,
      text: deliveryText,
      html: emailWrap(
        h(`Your session is ready, ${name}`) +
        p(`Your personalized <strong style="color:#e8e6f0;">${program}</strong> session has been created with a <strong style="color:#e8e6f0;">${voice}</strong> voice. Open the app to listen, or read your script below.`) +
        `<div style="background:rgba(255,255,255,0.06);border:0.5px solid rgba(255,255,255,0.1);border-radius:10px;padding:20px;font-size:14px;line-height:1.8;color:#c8c5d8;white-space:pre-wrap;margin-bottom:8px;">${previewScript}</div>` +
        cta("Listen in App ✦", APP_URL)
      ),
    });
    console.log(`[email] session delivery sent ✓ to=${email} id=${result?.data?.id ?? JSON.stringify(result)}`);
  } catch (err) {
    console.error(`[email] session delivery FAILED to=${email} — ${err?.message}`, err?.response?.data ?? err);
  }
}

async function sendSequenceEmail(userId, email, day, name = "") {
  const type = `seq_day${day}`;
  if (await hasEmailBeenSent(userId, type)) return false;

  const hi   = name ? `, ${name}` : "";
  const hey  = name ? `${name}, ` : "";

  const emails = {
    1: {
      subject: `How did your session feel${hi}?`,
      html: emailWrap(
        h("How does it actually feel?") +
        p("People describe their first Mind Tranceform session as something they didn't expect:") +
        `<div style="border-left:2px solid #a8d8c8;padding:12px 20px;margin:0 0 16px;color:#c8c5d8;font-size:14px;font-style:italic;line-height:1.75;">
          "Like someone finally wrote something just for me. Not a generic script — my name, my goal, my voice. I listened twice."
        </div>` +
        p("It's not a generic guided meditation. It uses your name, your specific goal, and the voice tone you choose. The AI writes it, speaks it, and saves it so you can come back anytime.") +
        cta("Open My Session ✦", APP_URL)
      ),
    },
    3: {
      subject: `${hey}your mind responds to what is personal`,
      html: emailWrap(
        h("Generic advice doesn't reach you. Personal does.") +
        p("There's a reason most meditation apps don't stick. They speak to everyone — which means they speak to no one.") +
        p("Mind Tranceform is different. Here's exactly what happens when you click Generate:") +
        `<ul style="color:#c8c5d8;font-size:15px;line-height:2;padding-left:20px;margin:0 0 16px;">
          <li>AI writes a script using <em>your</em> name and <em>your</em> exact goal</li>
          <li>ElevenLabs voices it in the tone you chose</li>
          <li>Your session is ready in under 60 seconds</li>
          <li>It's saved — listen anytime, anywhere</li>
        </ul>` +
        p("Two minutes. Your name. Your goal. Your voice.") +
        cta("Generate My Session ✦", APP_URL)
      ),
    },
    7: {
      subject: `One week ago you started something${hi}`,
      html: emailWrap(
        h("Seven days ago, you took a step.") +
        p("You signed up because something in you knew you needed a change — more sleep, less anxiety, a clearer mind, or something you're working toward.") +
        p("That goal is still there. And so is your free session.") +
        `<div style="background:rgba(168,216,200,0.06);border:0.5px solid rgba(168,216,200,0.2);border-radius:10px;padding:16px 20px;margin:0 0 16px;font-size:13px;color:#8a879e;line-height:1.7;">
          People who listen to their personalized session consistently report results within 7–14 days. Not from one listen — from returning to something that was made for them.
        </div>` +
        p("Upgrade to Premium and unlock unlimited sessions, every program, and longer session lengths. Your first month is the hardest. After that, it becomes a habit.") +
        cta("Unlock Premium ✦", `${APP_URL}?upgrade=1`)
      ),
    },
    14: {
      subject: `We made something new for you${hi}`,
      html: emailWrap(
        h("Something worth coming back for") +
        p("Since you signed up, we've deepened the personalization engine — sessions now respond to more of what makes you, you.") +
        p("New programs. Better voice quality. Richer audio layering. Deeper hypnotic suggestion patterns.") +
        p("This isn't a reminder. It's a new version of something we think you'll genuinely want to experience.") +
        cta("Try the New Sessions ✦", APP_URL)
      ),
    },
    30: {
      subject: `Still thinking about you${hi}`,
      html: emailWrap(
        h("We don't do many of these.") +
        p("This is the last email we'll send for a while. Not because we're giving up on you — but because we respect that timing is personal.") +
        p("If life got busy, we get it. If the moment didn't feel right, we get that too.") +
        p("Whenever you're ready — your free session is still there. It takes two minutes. It uses your name, your goal, your voice. Nothing has changed except the day.") +
        `<div style="background:rgba(168,216,200,0.06);border:0.5px solid rgba(168,216,200,0.2);border-radius:10px;padding:16px 20px;margin:0 0 16px;text-align:center;font-size:14px;color:#c8c5d8;line-height:1.8;">
          ✦ &nbsp;Your session is personalized to you.<br>No one else has one like it.
        </div>` +
        cta("Create My Session ✦", APP_URL)
      ),
    },
  };

  const emailData = emails[day];
  if (!emailData) return false;

  const resend = getResendClient();
  if (!resend) { console.warn(`[email] RESEND_API_KEY not set — skipping sequence day ${day}`); return false; }
  console.log(`[email] sendSequenceEmail day=${day} → to=${email} from=${FROM}`);
  try {
    const result = await resend.emails.send({ from: FROM, to: email, ...emailData });
    const resendId = result?.data?.id || null;
    console.log(`[email] sequence day=${day} sent ✓ to=${email} id=${resendId}`);
    await logEmail(userId, email, type);
    // Track in email_events for webhook matching
    (async () => {
      const { error } = await supabase.from("email_events").insert({ user_id: userId, email, email_type: type, event_type: "sent", resend_email_id: resendId });
      if (error) console.error("[email_events] insert:", error.message);
    })();
    return true;
  } catch (err) {
    console.error(`[email] sequence day=${day} FAILED to=${email} — ${err?.message}`, err?.response?.data ?? err);
    return false;
  }
}

// ─── SCRIPT CLEANING ─────────────────────────────────────────────────────────
// Strip stage directions and fix formatting before sending to ElevenLabs.
// SSML <break time="Xs"/> tags are intentional and must be preserved — they
// are the only reliable pause mechanism with eleven_multilingual_v2.
function cleanScriptForTTS(script) {
  return script
    // Remove parenthetical stage directions — ElevenLabs reads them aloud
    .replace(/\(pause\)/gi, " ")
    .replace(/\(breathe\)/gi, " ")
    .replace(/\(slow breath\)/gi, " ")
    .replace(/\(exhale\)/gi, " ")
    .replace(/\(inhale\)/gi, " ")
    .replace(/\([^)]{1,60}\)/g, " ")
    // Convert any stray dot-sequences (4+ dots) the AI may still generate into
    // a 1.5s break tag so pauses are never lost even if the prompt is ignored
    .replace(/\.{4,}/g, ' <break time="1.5s"/> ')
    // Collapse runs of 3+ spaces to a single space
    .replace(/ {3,}/g, " ")
    // Tidy up blank lines
    .replace(/^\s*[\r\n]/gm, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}


// ─── FAST-ENTRY PROGRAM INFERENCE ────────────────────────────────────────────
function inferProgramFromFreeText(text) {
  const t = text.toLowerCase();
  if (/injur|surgery|surgical|post.?op|recover|rehab|physical therapy|\btear\b|torn|sprain|strain|fracture|\bacl\b|\bmcl\b|\bknee\b|shoulder|\bhip\b|joint pain|chronic pain|back pain|neck pain|in pain|the pain|nerve pain|muscle pain/.test(t)) return "Pain & Recovery";
  if (/sleep|insomnia|can't rest|lie awake|awake at night|tired.*sleep|fall asleep/.test(t)) return "Sleep";
  if (/smok|cigarette|tobacco/.test(t)) return "Quit Smoking";
  if (/weight|overeat|binge.*food|diet|body.*fat|eating habit/.test(t)) return "Weight Loss Mindset";
  if (/confident|confidence|self.esteem|believe in myself|imposter|not good enough/.test(t)) return "Confidence";
  if (/focus|concentrate|productiv|procrastinat|distract|adhd|can't focus/.test(t)) return "Focus & Productivity";
  if (/money|wealth|financial|afford|debt|broke|rich|abundance.*wealth/.test(t)) return "Abundance & Wealth";
  if (/relationship|heartbreak|breakup|loneli|partner|marriage|love/.test(t)) return "Relationship Healing";
  if (/abundance|success|manifest|attract|opportu|prosperity/.test(t)) return "Abundance";
  return "Stress & Anxiety";
}

// ─── MP3 RE-MUX ──────────────────────────────────────────────────────────────
// Re-encode a concatenated MP3 buffer into a single clean CBR stream with a
// proper Xing/Info header so the browser reports the correct total duration.
// Rejects with code REMUX_FAILED on ffmpeg error so the caller can distinguish
// infrastructure failures from ElevenLabs failures.
function remuxMp3(inputBuffer) {
  return new Promise((resolve, reject) => {
    const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const inputPath  = path.join(os.tmpdir(), `mt_concat_in_${tag}.mp3`);
    const outputPath = path.join(os.tmpdir(), `mt_remux_out_${tag}.mp3`);
    const cleanup = () => {
      try { fs.unlinkSync(inputPath);  } catch {}
      try { fs.unlinkSync(outputPath); } catch {}
    };
    try { fs.writeFileSync(inputPath, inputBuffer); } catch (err) {
      const e = Object.assign(new Error(`ffmpeg write failed: ${err.message}`), { code: "REMUX_FAILED" });
      return reject(e);
    }
    exec(
      `ffmpeg -y -i "${inputPath}" -af "loudnorm=I=-16:LRA=11:TP=-1.5" -ac 1 -ar 44100 -c:a libmp3lame -b:a 128k -f mp3 "${outputPath}"`,
      { timeout: 120000 },
      (err, _stdout, stderr) => {
        if (err) {
          console.error("[remux] ffmpeg failed:", err.message);
          if (stderr) console.error("[remux] ffmpeg stderr:", stderr.slice(-2000));
          cleanup();
          const e = Object.assign(new Error(`ffmpeg re-mux failed: ${err.message}`), { code: "REMUX_FAILED", stderr });
          return reject(e);
        }
        // A successful exit can still hide dropped frames: mismatched MP3
        // frames make the decoder skip data while ffmpeg exits 0.
        const dropLines = (stderr || "").split("\n").filter(l => /Header missing|Error submitting packet/.test(l));
        if (dropLines.length) {
          console.warn(`[remux] WARNING: ${dropLines.length} decoder error lines (audio dropped). First: ${dropLines[0].trim()}`);
        }
        try {
          const remuxed = fs.readFileSync(outputPath);
          cleanup();
          console.log(`[remux] complete: ${inputBuffer.length} → ${remuxed.length} bytes`);
          resolve(remuxed);
        } catch (readErr) {
          cleanup();
          const e = Object.assign(new Error(`ffmpeg output unreadable: ${readErr.message}`), { code: "REMUX_FAILED" });
          reject(e);
        }
      }
    );
  });
}

// Run ffprobe on a buffer and return the duration in seconds, or null if
// ffprobe is unavailable or the file is unreadable.
function probeDuration(inputBuffer) {
  return new Promise((resolve) => {
    const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const inputPath = path.join(os.tmpdir(), `mt_probe_${tag}.mp3`);
    try { fs.writeFileSync(inputPath, inputBuffer); } catch { return resolve(null); }
    exec(
      `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${inputPath}"`,
      { timeout: 30000 },
      (err, stdout) => {
        try { fs.unlinkSync(inputPath); } catch {}
        if (err || !stdout?.trim()) return resolve(null);
        const d = parseFloat(stdout.trim());
        resolve(isFinite(d) ? d : null);
      }
    );
  });
}

// ─── AUDIO PADDING ───────────────────────────────────────────────────────────
// Pad the audio buffer with silence at the end to reach targetSeconds duration.
// This is free — no API calls, no tokens. Used to fill remaining time after
// slowing when the generated script is still shorter than requested.
function padAudioToTarget(inputBuffer, targetSeconds) {
  return new Promise((resolve) => {
    const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const inputPath  = path.join(os.tmpdir(), `tts_pad_in_${tag}.mp3`);
    const outputPath = path.join(os.tmpdir(), `tts_pad_out_${tag}.mp3`);

    const cleanup = () => {
      try { fs.unlinkSync(inputPath);  } catch {}
      try { fs.unlinkSync(outputPath); } catch {}
    };

    try {
      fs.writeFileSync(inputPath, inputBuffer);
    } catch (err) {
      console.warn("[audio] pad: could not write temp file:", err.message);
      return resolve(inputBuffer);
    }

    // Get the actual duration first
    exec(
      `ffprobe -i "${inputPath}" -show_entries format=duration -v quiet -of csv=p=0`,
      (probeErr, stdout) => {
        const actualDuration = parseFloat((stdout || "").trim());
        if (probeErr || isNaN(actualDuration)) {
          console.warn("[audio] pad: ffprobe failed, skipping padding");
          cleanup();
          return resolve(inputBuffer);
        }

        console.log(`[audio] pad: actual=${actualDuration.toFixed(1)}s target=${targetSeconds}s`);

        if (actualDuration >= targetSeconds) {
          // Already long enough — no padding needed
          console.log("[audio] pad: already at or above target, skipping");
          cleanup();
          return resolve(inputBuffer);
        }

        const padSeconds = Math.ceil(targetSeconds - actualDuration);
        console.log(`[audio] pad: adding ${padSeconds}s of silence`);

        exec(
          `ffmpeg -i "${inputPath}" -af "apad=pad_dur=${padSeconds}" -t ${targetSeconds} -y "${outputPath}"`,
          { timeout: 60000 },
          (padErr) => {
            if (padErr) {
              console.warn("[audio] pad: ffmpeg apad failed:", padErr.message);
              cleanup();
              return resolve(inputBuffer);
            }
            try {
              const padded = fs.readFileSync(outputPath);
              cleanup();
              console.log(`[audio] pad complete — ${inputBuffer.length} → ${padded.length} bytes`);
              resolve(padded);
            } catch (readErr) {
              console.warn("[audio] pad: could not read output:", readErr.message);
              cleanup();
              resolve(inputBuffer);
            }
          }
        );
      }
    );
  });
}

// Reads the channel mode from the first MPEG audio frame header (skipping any
// ID3v2 tag). Used only for a diagnostic log line.
function mp3ChannelMode(buf) {
  let i = 0;
  if (buf.length > 10 && buf.slice(0, 3).toString() === "ID3") {
    i = 10 + (((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f));
  }
  for (; i + 4 <= buf.length; i++) {
    if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0 && (buf[i + 2] >> 4) !== 0 && (buf[i + 2] >> 4) !== 15) {
      return ["stereo", "joint-stereo", "dual-channel", "mono"][buf[i + 3] >> 6];
    }
  }
  return "unknown";
}

// ─── SILENT AUDIO BUFFER ─────────────────────────────────────────────────────
// Generates N seconds of silent MP3 audio via ffmpeg's anullsrc, matching the
// mono 44.1kHz/128kbps CBR format ElevenLabs returns (mp3_44100_128), so the
// buffer concatenates cleanly with real speech chunks before remuxMp3()
// re-encodes everything into one clean stream. It MUST be mono: stereo silence
// frames mixed into a mono stream make ffmpeg's decoder drop data ("Header
// missing"), which shrank a 5-minute session to ~2 minutes and erased the
// countdown pauses.
function generateSilenceBuffer(seconds) {
  return new Promise((resolve, reject) => {
    const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const outputPath = path.join(os.tmpdir(), `mt_silence_${tag}.mp3`);
    exec(
      `ffmpeg -y -f lavfi -i anullsrc=r=44100:cl=mono -t ${seconds} -c:a libmp3lame -b:a 128k "${outputPath}"`,
      { timeout: 30000 },
      (err) => {
        if (err) {
          try { fs.unlinkSync(outputPath); } catch {}
          const e = Object.assign(new Error(`ffmpeg silence generation failed: ${err.message}`), { code: "REMUX_FAILED" });
          return reject(e);
        }
        try {
          const buf = fs.readFileSync(outputPath);
          try { fs.unlinkSync(outputPath); } catch {}
          resolve(buf);
        } catch (readErr) {
          const e = Object.assign(new Error(`ffmpeg silence output unreadable: ${readErr.message}`), { code: "REMUX_FAILED" });
          reject(e);
        }
      }
    );
  });
}


// ─── RATE LIMITERS ───────────────────────────────────────────────────────────
// In-memory store — sufficient for single-instance deployments. Swap for a Redis
// store (rate-limit-redis) if you go multi-instance.

// Auth endpoints: cap credential-stuffing attempts
const authLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Too many attempts. Please try again in an hour." },
});

// Generation: 10 per hour per authenticated user — applied after requireAuth so
// req.user is populated. Admins bypass the limit.
const generateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || req.ip,
  skip: (req) => !!req.user?.is_admin,
  handler: (_req, res) => {
    res.status(429).json({ success: false, error: "You've generated a lot of sessions recently. Please try again in an hour." });
  },
});

// Pilot codes are short and guessable. Per-IP before auth (cheap accounts
// can't multiply attempts from one machine), then per-account after.
const pilotRedeemIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "rate_limited", message: "Too many attempts. Please try again in an hour." },
});
const pilotRedeemLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user.id, // mounted after requireAuth
  message: { success: false, error: "rate_limited", message: "Too many attempts. Please try again in an hour." },
});

// ─── ROUTES ───────────────────────────────────────────────────────────────────
app.get("/", (_req, res) => {
  res.json({ message: "Mind Tranceform backend is running", status: "ok" });
});

// Keep-alive target for UptimeRobot — prevents Render free-tier sleep.
// commit: Render sets RENDER_GIT_COMMIT automatically on every deploy — lets
// us confirm which commit is actually live instead of assuming a successful
// `git push` means the new code is running (this project has a documented
// history of that assumption being wrong).
app.get("/healthz", (_req, res) => {
  res.json({ status: "ok", commit: process.env.RENDER_GIT_COMMIT || null });
});

// Register user profile + send welcome email
app.post("/user/register", authLimiter, requireAuth, async (req, res) => {
  const { id: userId, email } = req.user;
  // Anonymous/guest users have no email — skip profile creation
  if (!email) return res.json({ success: true, guest: true });
  try {
    const { data: existing } = await supabase
      .from("user_profiles")
      .select("user_id")
      .eq("user_id", userId)
      .single();

    if (!existing) {
      const { terms_accepted_at } = req.body || {};
      await supabase.from("user_profiles").insert({
        user_id: userId,
        email,
        ...(terms_accepted_at ? { terms_accepted_at } : {}),
      });
      // Fire-and-forget — don't block the response
      sendWelcomeEmail(userId, email).catch(console.error);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Mark user as subscriber (called after successful Stripe payment)
app.post("/user/subscribe", requireAuth, async (req, res) => {
  await supabase.from("user_profiles").upsert({ user_id: req.user.id, email: req.user.email, is_subscriber: true });
  res.json({ success: true });
});

app.post("/create-checkout", async (req, res) => {
  const { plan, email } = req.body;
  // Single-session removed 2026-09-10 (code-prompts/pricing-page-annual-wiring-
  // 2026-09-10.md) — reject explicitly rather than silently falling through, so a
  // stale client or a bookmarked link fails cleanly instead of creating a charge.
  // The Stripe Price itself is untouched (Mark archives it in the dashboard
  // separately) — this only stops new checkout sessions from being created against it.
  if (plan === "single") {
    return res.status(400).json({ success: false, error: "Single-session purchases are no longer available. Choose Premium or Pro." });
  }
  const billing = req.body.billing === "annual" ? "annual" : "monthly";
  const priceMap = {
    "premium_monthly": process.env.STRIPE_PRICE_PREMIUM,
    "premium_annual":  STRIPE_PRICE_PREMIUM_ANNUAL,
    "pro_monthly":     process.env.STRIPE_PRICE_PRO,
    "pro_annual":      STRIPE_PRICE_PRO_ANNUAL,
  };
  const priceId = priceMap[`${plan}_${billing}`];
  if (!priceId) return res.status(400).json({ success: false, error: "Invalid plan." });
  try {
    const session = await stripeClient.checkout.sessions.create({
      payment_method_types: ["card"],
      mode: "subscription",
      customer_email: email || undefined,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${APP_URL}?payment=success&plan=${plan}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `${APP_URL}?payment=cancelled`,
      metadata: { plan, email: email || "", billing },
    });
    res.json({ success: true, checkoutUrl: session.url, sessionId: session.id });
  } catch (err) {
    console.error("Stripe error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/verify-payment", async (req, res) => {
  const { sessionId } = req.body;
  if (!sessionId) return res.status(400).json({ success: false, error: "Session ID required." });
  try {
    const session = await stripeClient.checkout.sessions.retrieve(sessionId);
    const paid = session.payment_status === "paid" || session.status === "complete";
    res.json({ success: true, paid, plan: session.metadata?.plan || "single", email: session.customer_email || session.metadata?.email || "" });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/generate-session", requireAuth, requireDevice, generateLimiter, async (req, res) => {
  const { name: rawName, goal: rawGoal, program: rawProgram, voice, background, length, style, personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4, affirmationStyle, backgroundIntensity, pace, delivery, free_text_intent } = req.body;
  const isFastEntry = !!free_text_intent;
  const name = (rawName || "").trim() || (isFastEntry ? "there" : rawName);
  const program = isFastEntry ? inferProgramFromFreeText(free_text_intent) : rawProgram;
  const goal = isFastEntry ? free_text_intent : rawGoal;
  const inferredProgram = isFastEntry ? program : null;
  console.log(`[generate] Received: name=${name}, program=${program}, length=${length}, style=${style}, personalization=${personalization}, pace=${pace}, delivery=${delivery}, fastEntry=${isFastEntry}`);
  if (!name || !goal || !program) return res.status(400).json({ success: false, error: "Name, goal, and program are required." });

  // ─── GUEST SESSION LIMIT ──────────────────────────────────────────────────
  // Anonymous users are limited to 1 session lifetime. guest_id is a UUID
  // stored in the client's localStorage and sent with each generate request.
  // A determined user can bypass this by clearing their browser, but that's
  // a far higher friction bar than localStorage alone.
  if (!req.user.email) {
    const guestId = req.body.guestId;
    if (!guestId) {
      return res.status(403).json({ error: "guest_limit", message: "Guest access requires a valid guest ID. Please refresh and try again." });
    }
    const { data: guestRow } = await supabase.from("guest_sessions").select("session_count").eq("guest_id", guestId).single();
    if (guestRow && guestRow.session_count >= 1) {
      return res.status(403).json({ error: "guest_limit", message: "You've used your free guest session. Create an account to continue." });
    }
  }
  // ─────────────────────────────────────────────────────────────────────────────

  // ─── SAFETY CLASSIFICATION ─────────────────────────────────────────────────
  const BLOCKED_MESSAGE = "We're not able to generate a session for this topic. Mind Tranceform is designed for relaxation and personal growth — for support with this topic, please reach out to a licensed therapist or counselor.";
  const notes = [personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4].filter(Boolean).join(" ");

  // Layer 1: synchronous keyword classifier (~0ms)
  const layer1 = classifyPrompt(goal, notes);

  function logSafetyEvent({ action, layer, originalGoal, resolvedGoal, reason }) {
    supabase.from("safety_events").insert({
      user_id: req.user.id,
      action,
      layer,
      original_goal: originalGoal,
      resolved_goal: resolvedGoal || null,
      reason,
    }).then(({ error }) => { if (error) console.error("[safety] log error:", error.message); });
  }

  if (layer1.action === "block") {
    logSafetyEvent({ action: "block", layer: "keyword", originalGoal: goal, reason: layer1.reason });
    return res.status(422).json({ error: "topic_blocked", message: BLOCKED_MESSAGE, suggestProfessional: true });
  }

  let resolvedGoal = goal;
  let steered = false;

  if (layer1.action === "steer") {
    resolvedGoal = layer1.steerTo;
    steered = true;
    logSafetyEvent({ action: "steer", layer: "keyword", originalGoal: goal, resolvedGoal, reason: "keyword match" });
  } else {
    // Layer 2: LLM intent classifier (only when keyword layer allows)
    const layer2 = await llmIntentCheck(goal, notes);
    console.log(`[safety/llm] category=${layer2.category} reason="${layer2.reason}"`);

    if (layer2.category === "block") {
      logSafetyEvent({ action: "block", layer: "llm", originalGoal: goal, reason: layer2.reason });
      return res.status(422).json({ error: "topic_blocked", message: BLOCKED_MESSAGE, suggestProfessional: true });
    }

    if (layer2.category === "steer") {
      resolvedGoal = layer2.steerTo || goal;
      steered = true;
      logSafetyEvent({ action: "steer", layer: "llm", originalGoal: goal, resolvedGoal, reason: layer2.reason });
    }
  }

  if (steered) {
    console.log(`[safety] steered goal: "${goal}" → "${resolvedGoal}"`);
  }
  // ─────────────────────────────────────────────────────────────────────────────

  const mins = Math.min(parseInt(length) || 5, 60);
  if (parseInt(length) > 60) {
    console.warn(`[generate] Requested ${length} min — capped at 60`);
  }
  const WPM_BY_PACE  = { slow: 100, medium: 110, fast: 120 };
  const SPEED_BY_PACE = { slow: 0.75, medium: 0.82, fast: 0.90 };
  const normalizedPace = (pace || "slow").toLowerCase();
  const pacedWpm   = WPM_BY_PACE[normalizedPace]  ?? 100;
  const pacedSpeed = SPEED_BY_PACE[normalizedPace] ?? 0.75;
  // Voice delivery (Task 4) — separate from pace: pace drives word-count/speed
  // math above, delivery only affects ElevenLabs stability (expressiveness).
  const STABILITY_BY_DELIVERY = { flowing: 0.25, even: 0.75 };
  const normalizedDelivery = (delivery || "flowing").toLowerCase();
  const deliveryStability = STABILITY_BY_DELIVERY[normalizedDelivery] ?? 0.40;
  const wordTarget = Math.round(mins * pacedWpm);
  // maxTokens: scale with session length; minimum 2000 to prevent cut-off on short sessions.
  // At ~1.3 tokens/word plus SSML overhead, a 1890-word script needs ~3500 tokens minimum.
  // Using mins*300 gives comfortable headroom: 20 min → 6000, 5 min → 2000.
  const maxTokens = Math.max(mins * 300, 2000);
  console.log(`[generate] mins=${mins}, maxTokens=${maxTokens}`);

  // SSE mode: stream progress events as the pipeline advances.
  // Fallback: if the client doesn't send Accept: text/event-stream, return JSON as before.
  const useSSE = req.headers.accept?.includes("text/event-stream");
  let kaTick;
  if (useSSE) {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    kaTick = setInterval(() => { if (!res.writableEnded) res.write(": keepalive\n\n"); }, 30000);
    res.on("close", () => clearInterval(kaTick));
  }
  function emit(data) {
    if (useSSE && !res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  try {
    let rawScript;
    let currentWordCount;
    let sessionTechnique = null;

    if (process.env.USE_SECTION_GENERATION === "true") {
      emit({ stage: "script_generating", message: "Writing your session..." });
      rawScript = await generateSessionSections({ name, goal: resolvedGoal, program, voice, background, style, personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4, affirmationStyle, wordTarget, maxTokens, mins, pacedWpm });
      currentWordCount = countSpokenWords(rawScript);
      console.log(`[generate] Section-generated spoken words: ${currentWordCount}, Target: ${wordTarget}`);
      // No per-path trim-for-duration here anymore — content is generated
      // once from the item-count floors/ceilings in generateSessionSections()
      // and accepted as-is. Duration is reconciled by weighted silence
      // distribution in the shared pacing step below, not by re-asking the
      // LLM to hit a word count. The shared last-resort trim (below, after
      // this if/else) is the only remaining trim path, and fires only on a
      // genuine floor-level failure.
    } else {
      const prompt = buildPrompt({ name, goal: resolvedGoal, program, voice, background, style, personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4, affirmationStyle, backgroundIntensity, wordTarget, mins });
      emit({ stage: "script_generating", message: "Writing your session..." });
      const aiResponse = await axios.post(
        "https://api.openai.com/v1/chat/completions",
        { model: "gpt-4o-mini", messages: [{ role: "user", content: prompt }], max_tokens: maxTokens, temperature: 0.85 },
        { headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" } }
      );
      rawScript = aiResponse.data.choices[0]?.message?.content?.trim();
      if (!rawScript) throw new Error("No script returned from AI.");

    // ── Extract technique tag (must come before word-count checks) ────────────
    {
      const techMatch = rawScript.match(/^<!--\s*technique:\s*(.+?)\s*-->/i);
      if (techMatch) {
        sessionTechnique = techMatch[1].trim();
        rawScript = rawScript.slice(techMatch[0].length).trimStart();
        console.log(`[technique] Extracted: "${sessionTechnique}"`);
      } else {
        console.warn("[technique] No technique tag found in LLM response");
      }
    }

    // ── Diagnostic: log raw LLM output before any processing ─────────────────
    {
      const rawStripped = countSpokenWords(rawScript);
      console.log(`[LLM RAW] char_count=${rawScript.length} stripped_word_count=${rawStripped} first_200_chars="${rawScript.slice(0, 200).replace(/\n/g, "\\n")}" last_200_chars="${rawScript.slice(-200).replace(/\n/g, "\\n")}"`);
    }

    // Validate word count — SSML tags stripped before counting (never count raw script).
    currentWordCount = countSpokenWords(rawScript);
    console.log(`[generate] Initial spoken words: ${currentWordCount}, Target: ${wordTarget}`);

    // Expansion loop: ask LLM to return the full expanded script (not just a continuation).
    // Max 2 retries to avoid runaway API costs; logs a warning if still short after retries.
    for (let attempt = 0; attempt < 2 && currentWordCount < wordTarget; attempt++) {
      const shortfall = wordTarget - currentWordCount;
      console.log(`[generate] Expansion attempt ${attempt + 1}: ${currentWordCount} spoken words, need ${wordTarget} (shortfall ${shortfall})`);
      emit({ stage: "script_expanding", attempt: attempt + 1, wordCount: currentWordCount, target: wordTarget, message: "Expanding script..." });
      const expandResponse = await axios.post(
        "https://api.openai.com/v1/chat/completions",
        {
          model: "gpt-4o-mini",
          messages: [{
            role: "user",
            content: `Your previous script was ${currentWordCount} spoken words but needs a minimum of ${wordTarget} spoken words. SSML tags like <break time="3s"/> do NOT count as words — count only actual spoken words. Expand the therapeutic content and reinforcement sections with additional imagery, repetition of suggestions in varied wording, and deeper sensory detail. Return the FULL expanded script — do not shorten any existing content. Do not add titles, labels, or commentary.\n\nScript to expand:\n${rawScript}`,
          }],
          max_tokens: maxTokens,
          temperature: 0.85,
        },
        { headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" } }
      );
      const expanded = expandResponse.data.choices[0]?.message?.content?.trim();
      if (expanded) {
        console.log(`[LLM EXPAND ${attempt + 1}] char_count=${expanded.length} stripped_word_count=${countSpokenWords(expanded)} first_200_chars="${expanded.slice(0, 200).replace(/\n/g, "\\n")}" last_200_chars="${expanded.slice(-200).replace(/\n/g, "\\n")}"`);
        rawScript = expanded;
        currentWordCount = countSpokenWords(rawScript);
      }
      console.log(`[generate] After expansion ${attempt + 1}: ${currentWordCount} spoken words`);
    }
    if (currentWordCount < wordTarget) {
      console.warn(`[generate] Script still under target after expansions: ${currentWordCount}/${wordTarget} — proceeding anyway`);
    }
    console.log(`[generate] Final spoken words: ${currentWordCount}, Target: ${wordTarget}`);

    // Validate that awakening language does not appear before the final 10% of paragraphs.
    // Awakening language in the last 10% is correct placement — do not flag it.
    const validationParagraphs = rawScript.split(/\n\n+/).filter(Boolean);
    const awakeningPhrases = [
      "open your eyes", "coming back", "returning to the room",
      "wiggle your fingers", "count from 1 to 5", "count to five", "wide awake",
    ];
    const safeZoneStart = Math.floor(validationParagraphs.length * 0.9);
    const earlyAwakeningIndex = validationParagraphs
      .slice(0, safeZoneStart)
      .findIndex(p => awakeningPhrases.some(phrase => p.toLowerCase().includes(phrase)));
    if (earlyAwakeningIndex !== -1) {
      console.warn(`[SCRIPT VALIDATION] Awakening language found in paragraph ${earlyAwakeningIndex + 1}/${validationParagraphs.length} (safe zone starts at ${safeZoneStart}) — regenerating`);
      const correctionPrompt = buildPrompt({ name, goal: resolvedGoal, program, voice, background, style, personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4, affirmationStyle, backgroundIntensity, wordTarget, mins })
        + `\n\nIMPORTANT: Your previous attempt contained awakening language mid-session. Do not repeat this. Also, you MUST write the full ${wordTarget} words — do not write a shorter script.`;
      const regenResponse = await axios.post(
        "https://api.openai.com/v1/chat/completions",
        { model: "gpt-4o-mini", messages: [{ role: "user", content: correctionPrompt }], max_tokens: maxTokens, temperature: 0.85 },
        { headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" } }
      );
      const regenScript = regenResponse.data.choices[0]?.message?.content?.trim();
      if (regenScript) {
        rawScript = regenScript;
        currentWordCount = countSpokenWords(rawScript);
        console.log(`[SCRIPT VALIDATION] Regenerated spoken word count: ${currentWordCount}`);
        if (currentWordCount < wordTarget * 0.85) {
          throw new Error(`Regenerated script too short: ${currentWordCount} words (target: ${wordTarget})`);
        }
      }
    }

    // Ceiling + trim pass: the expansion loop above is one-way (it can only
    // grow the script), so any overshoot on expansion or awakening-language
    // regeneration is otherwise permanent.
    //
    // The gate is on ESTIMATED TOTAL DURATION (spoken words at pacedWpm, plus
    // SSML break seconds) — not raw word count. A script that lands exactly on
    // its word target can still run far over the user's requested length
    // purely from break time: measured on a real 10-minute/slow session, 911
    // of 1000 target words (91%, well inside the old word-count ceiling) but
    // 436s of <break> time pushed total runtime to 983s — 16.4 minutes for a
    // session the user asked to be 10. Word count alone never catches that,
    // because break seconds were tracked for logging only and never fed back
    // into the ceiling check.
    const DURATION_OVERSHOOT_CEILING = 1.10;
    const targetSeconds = mins * 60;
    let estimatedSeconds = measureTotalSeconds(rawScript, pacedWpm);
    console.log(`[generate] Estimated total duration: ${Math.round(estimatedSeconds)}s vs target ${targetSeconds}s (${Math.round(100 * estimatedSeconds / targetSeconds)}%)`);
    // Bounded retry, same 2-attempt budget as the expansion loop above. A
    // single pass under-corrects in practice: the LLM doesn't shrink break
    // time in proportion to word count even when told to keep breaks
    // "proportional" — measured on a real over-target script, one trim pass
    // took 983s/600s (164%) to 708s (118%), a second pass took it to 667s
    // (111%). Each pass re-measures actual break seconds from the real
    // output and recomputes the ratio, so this converges on what the script
    // actually did rather than compounding one guess.
    const MAX_DURATION_TRIM_ATTEMPTS = 2;
    for (let trimAttempt = 0; trimAttempt < MAX_DURATION_TRIM_ATTEMPTS && estimatedSeconds > targetSeconds * DURATION_OVERSHOOT_CEILING; trimAttempt++) {
      // Scale word count down by the same ratio the estimated total duration
      // exceeds target — not "subtract the excess seconds converted to
      // words," which implicitly assumes break time stays fixed while only
      // speech time shrinks. It doesn't: break tags are roughly proportional
      // to sentence count, so cutting words cuts break time too. Scaling both
      // together keeps the correction self-consistent instead of overshooting
      // the trim (verified against a real over-target script: the fixed-break
      // version of this formula would have cut 911 words to 273 — a 70% cut —
      // where the proportional version below asks for ~556, a 39% cut, which
      // is closer to what actually lands on target once its breaks shrink
      // with it).
      const overshootSeconds = estimatedSeconds - targetSeconds;
      const wordBudget = Math.max(50, Math.round(currentWordCount * (targetSeconds / estimatedSeconds)));
      console.log(`[generate] Duration trim attempt ${trimAttempt + 1}/${MAX_DURATION_TRIM_ATTEMPTS}: over target by ${Math.round(overshootSeconds)}s (${Math.round(estimatedSeconds)}/${targetSeconds}s) — requesting a version trimmed to ~${wordBudget} spoken words`);
      const trimPrompt = `The following meditation/hypnosis script has ${currentWordCount} spoken words but needs to be reduced to approximately ${wordBudget} spoken words so the finished audio (spoken words plus its SSML pause tags) lands close to the requested ${mins}-minute length (SSML tags like <break time="3s"/> do not count as words). Return a shortened version at approximately ${wordBudget} spoken words. Preserve the induction, deepening, core therapeutic content, and emergence — tighten phrasing and reduce repetition rather than cutting whole sections. Keep the existing SSML break tags proportionally, in the same style. Do not add titles, labels, or commentary — output only the shortened script.\n\nScript to shorten:\n${rawScript}`;
      const trimResponse = await axios.post(
        "https://api.openai.com/v1/chat/completions",
        { model: "gpt-4o-mini", messages: [{ role: "user", content: trimPrompt }], max_tokens: maxTokens, temperature: 0.85 },
        { headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" } }
      );
      const trimmed = trimResponse.data.choices[0]?.message?.content?.trim();
      if (!trimmed) break;
      const trimmedWordCount = countSpokenWords(trimmed);
      const trimmedSeconds = measureTotalSeconds(trimmed, pacedWpm);
      // Only accept the trim if it actually reduced estimated duration
      // without falling well below the new (break-aware) word budget — an
      // LLM asked to shorten can ignore the instruction, overcorrect, or add
      // breaks back in while cutting words. The floor is relative to
      // wordBudget, not the original wordTarget: wordBudget is deliberately
      // much lower than wordTarget once break time is priced in, so
      // wordTarget is the wrong yardstick here (see comment above).
      if (trimmedSeconds < estimatedSeconds && trimmedWordCount >= wordBudget * 0.85) {
        rawScript = trimmed;
        currentWordCount = trimmedWordCount;
        estimatedSeconds = trimmedSeconds;
        console.log(`[generate] After trim attempt ${trimAttempt + 1}: ${currentWordCount} spoken words, estimated duration ${Math.round(estimatedSeconds)}s (${Math.round(100 * estimatedSeconds / targetSeconds)}% of target)`);
      } else {
        console.warn(`[generate] Trim attempt ${trimAttempt + 1} rejected (before=${Math.round(estimatedSeconds)}s after=${Math.round(trimmedSeconds)}s, words after=${trimmedWordCount}, target=${wordTarget}) — keeping previous script, stopping retries`);
        break;
      }
    }
    if (estimatedSeconds > targetSeconds * DURATION_OVERSHOOT_CEILING) {
      console.warn(`[generate] Still over target after ${MAX_DURATION_TRIM_ATTEMPTS} duration trim attempt(s): ${Math.round(estimatedSeconds)}s/${targetSeconds}s (${Math.round(100 * estimatedSeconds / targetSeconds)}%) — proceeding anyway`);
    }
    } // end else (single-call path)

    // Normalize malformed SSML break tags from LLM output before TTS.
    // The LLM frequently produces <break time="3s/> (missing closing quote) or
    // <break time='3s'/> — ElevenLabs silently ignores these, killing all pauses.
    {
      const breaksBefore = (rawScript.match(/<break/gi) || []).length;
      rawScript = rawScript.replace(/<break\s+time=["']?([\d.]+)s["']?\s*\/?>/gi, '<break time="$1s"/>');
      const breaksAfter = (rawScript.match(/<break\s+time="[\d.]+s"\s*\/>/g) || []).length;
      console.log(`[SSML FIX] normalized break tags: ${breaksAfter} valid out of ${breaksBefore} found`);
    }

    // ssmlScript — retains <break> tags for ElevenLabs audio generation.
    // let, not const: the last-resort pacing trim below can replace it.
    let ssmlScript = cleanScriptForTTS(rawScript);
    let preTTSWordCount = countSpokenWords(ssmlScript);
    console.log(`[generate] Pre-TTS stripped word count: ${preTTSWordCount} words (target: ${wordTarget}, ${Math.round(preTTSWordCount / wordTarget * 100)}% of target)`);

    console.log(`wordTarget: ${wordTarget}`);

    const voiceId = VOICE_MAP[voice] || VOICE_MAP["Female Calm"];
    let audioBase64 = null;
    let audioUnavailable = false;
    let finalAudio = null;
    let storageAudioUrl = null;

    // ── Diagnostic: state of script entering TTS pipeline ────────────────────
    console.log(`[PRE-CHUNK] char_count=${ssmlScript.length} stripped_word_count=${preTTSWordCount}`);

    const modelId = "eleven_multilingual_v2";
    const voiceSettings = { stability: deliveryStability, similarity_boost: 0.80, style: 0.20, use_speaker_boost: true, speed: pacedSpeed };
    console.log(`[generate] pace=${normalizedPace} speed=${pacedSpeed} wpm=${pacedWpm} wordTarget=${wordTarget} delivery=${normalizedDelivery} stability=${deliveryStability}`);

    // Every <break> becomes a position marker only. Its own authored duration
    // is discarded; real silence is assembled afterward at whatever duration
    // this session actually needs. See PAUSE_WEIGHTS for classification.
    let pauseSegments = splitIntoPausePoints(ssmlScript);
    const pacingTargetSeconds = mins * 60;
    const PAUSE_DURATION_OVERSHOOT_CEILING = 1.10;

    // Last-resort content trim: fires only if even the minimum-possible pause
    // length (PAUSE_MIN_SECONDS at every point) still overshoots target by
    // more than the tolerance. Not the primary mechanism — the item-count
    // floors upstream (inductionCounts/therapeuticCounts/etc.) are what's
    // supposed to keep this rare. One bounded attempt, same shape as the
    // single-call path's own trim.
    {
      const pausePointCountPreTrim = pauseSegments.filter(s => s.pauseType).length;
      const spokenSecondsPreTrim = (preTTSWordCount / pacedWpm) * 60;
      const minPossibleTotal = spokenSecondsPreTrim + pausePointCountPreTrim * PAUSE_MIN_SECONDS;
      if (minPossibleTotal > pacingTargetSeconds * PAUSE_DURATION_OVERSHOOT_CEILING) {
        const wordBudget = Math.max(50, Math.round(preTTSWordCount * (pacingTargetSeconds / minPossibleTotal)));
        console.log(`[pacing] Last-resort trim: minimum-possible duration ${Math.round(minPossibleTotal)}s (spoken ${Math.round(spokenSecondsPreTrim)}s + ${pausePointCountPreTrim} pauses at the ${PAUSE_MIN_SECONDS}s floor) exceeds target ${pacingTargetSeconds}s — requesting a version trimmed to ~${wordBudget} spoken words`);
        try {
          const trimPrompt = `The following meditation/hypnosis script has ${preTTSWordCount} spoken words but needs to be reduced to approximately ${wordBudget} spoken words so the finished audio lands close to the requested ${mins}-minute length (SSML tags do not count as words). Return a shortened version at approximately ${wordBudget} spoken words. Preserve the induction, deepening, core therapeutic content, and emergence — tighten phrasing and reduce repetition rather than cutting whole sections. Keep the existing SSML break tags proportionally, in the same style. Do not add titles, labels, or commentary — output only the shortened script.\n\nScript to shorten:\n${ssmlScript}`;
          const trimResponse = await axios.post(
            "https://api.openai.com/v1/chat/completions",
            { model: "gpt-4o-mini", messages: [{ role: "user", content: trimPrompt }], max_tokens: maxTokens, temperature: 0.85 },
            { headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" } }
          );
          const trimmed = trimResponse.data.choices[0]?.message?.content?.trim();
          if (trimmed) {
            const trimmedClean = cleanScriptForTTS(trimmed.replace(/<break\s+time=["']?([\d.]+)s["']?\s*\/?>/gi, '<break time="$1s"/>'));
            const trimmedWordCount = countSpokenWords(trimmedClean);
            const trimmedSegments = splitIntoPausePoints(trimmedClean);
            const trimmedPausePoints = trimmedSegments.filter(s => s.pauseType).length;
            const trimmedMinPossible = (trimmedWordCount / pacedWpm) * 60 + trimmedPausePoints * PAUSE_MIN_SECONDS;
            if (trimmedMinPossible < minPossibleTotal && trimmedWordCount >= wordBudget * 0.85) {
              ssmlScript = trimmedClean;
              preTTSWordCount = trimmedWordCount;
              pauseSegments = trimmedSegments;
              console.log(`[pacing] After last-resort trim: ${trimmedWordCount} spoken words, minimum-possible duration ${Math.round(trimmedMinPossible)}s`);
            } else {
              console.warn(`[pacing] Last-resort trim rejected (before=${Math.round(minPossibleTotal)}s after=${Math.round(trimmedMinPossible)}s) — keeping untrimmed script; pauses will clamp to the floor and target will still be missed`);
            }
          }
        } catch (trimErr) {
          console.warn(`[pacing] Last-resort trim request failed: ${trimErr.message} — keeping untrimmed script`);
        }
      }
    }

    // cleanScript — all XML/SSML tags stripped; used for display, storage,
    // email. Computed here, after the last-resort trim above has had its
    // chance to replace ssmlScript — building it earlier would let a trim
    // silently desync the stored/emailed text from the audio actually
    // generated from the trimmed script.
    // IMPORTANT: convert <break> tags to newlines FIRST so pause points become
    // paragraph breaks in the displayed text instead of collapsing into one long paragraph.
    const cleanScript = ssmlScript
      .replace(/<break[^>]*\/>/g, "\n\n")  // convert SSML break tags → paragraph breaks
      .replace(/<[^>]*>/g, "")             // strip any remaining XML/SSML tags
      .replace(/[ \t]{2,}/g, " ")          // collapse horizontal whitespace only
      .replace(/\n[ \t]+/g, "\n")          // remove leading spaces on new lines
      .replace(/\n{3,}/g, "\n\n")          // normalise to at most double newlines
      .trim();

    const spokenSeconds = (preTTSWordCount / pacedWpm) * 60;
    const remainingSeconds = pacingTargetSeconds - spokenSeconds;
    const pauseDurations = computePauseDurations(pauseSegments, remainingSeconds);
    const pausePointCount = pauseSegments.filter(s => s.pauseType).length;
    const totalPauseSeconds = pauseDurations.reduce((sum, d) => sum + (d || 0), 0);
    const estimatedTotalDuration = Math.round(spokenSeconds + totalPauseSeconds);
    const pauseTypeCounts = pauseSegments.reduce((acc, s) => { if (s.pauseType) acc[s.pauseType] = (acc[s.pauseType] || 0) + 1; return acc; }, {});
    console.log(`[SCRIPT STATS] target_minutes=${mins} word_target=${wordTarget} stripped_word_count=${preTTSWordCount}`);
    console.log(`[SCRIPT STATS] pause_points=${pausePointCount} pause_types=${JSON.stringify(pauseTypeCounts)} spoken_seconds=${Math.round(spokenSeconds)} pause_seconds=${Math.round(totalPauseSeconds)} estimated_total_duration_seconds=${estimatedTotalDuration}`);
    console.log(`[AUDIO STATS] Segments: ${pauseSegments.length}, model: ${modelId}`);

    // Set on success (probed real duration if ffprobe is available, else the
    // byte-count estimate); stays null if generation fails entirely, so the
    // unconditional [duration] line after the try/catch below can still log
    // "final=unknown" instead of silently not firing.
    let finalSeconds = null;

    try {
      const audioBuffers = [];
      // Fixed priming silence before the first spoken word so the model
      // initialises before speaking — same role the old leading <break
      // time="2s"/> played, just carried as assembled silence now that every
      // pause is.
      audioBuffers.push(await generateSilenceBuffer(2.0));
      for (let i = 0; i < pauseSegments.length; i++) {
        const seg = pauseSegments[i];
        console.log(`[SEGMENT ${i + 1}/${pauseSegments.length}${seg.pauseType ? ` pause=${seg.pauseType}(${pauseDurations[i].toFixed(1)}s)` : ""}] char_count=${seg.text.length} first_80_chars="${seg.text.slice(0, 80).replace(/\n/g, "\\n")}"`);
        emit({ stage: "synthesizing", chunk: i + 1, totalChunks: pauseSegments.length, message: `Generating voice, ${i + 1} of ${pauseSegments.length}...` });
        const segBuf = await synthesizeChunkWithRetry(voiceId, seg.text, modelId, voiceSettings);
        if (i === 0) console.log(`[AUDIO STATS] ElevenLabs channel mode: ${mp3ChannelMode(segBuf)} (silence is mono; must match)`);
        audioBuffers.push(segBuf);
        if (seg.pauseType) {
          audioBuffers.push(await generateSilenceBuffer(pauseDurations[i]));
        }
      }

      const rawConcatenated = Buffer.concat(audioBuffers);
      console.log(`[AUDIO STATS] Audio bytes per segment: [${audioBuffers.map(b => b.length).join(", ")}]`);
      console.log(`[AUDIO STATS] Total raw concat bytes: ${rawConcatenated.length}`);

      // Re-mux concatenated chunks into a single clean CBR MP3 with a proper
      // Xing/Info header — without this the browser reads only the first chunk's
      // metadata and reports the wrong total duration.
      emit({ stage: "remuxing", message: "Finalizing audio..." });
      finalAudio = await remuxMp3(rawConcatenated);
      audioBase64 = finalAudio.toString("base64");

      // ── Post-TTS duration assertion ────────────────────────────────────────
      // This is a REMUX INTEGRITY check — does the finished file's probed
      // duration match what its own byte count predicts? It catches a corrupt
      // re-mux. It says nothing about whether the session is the length the
      // user asked for, and comparing "duration" to "expected" here (both
      // derived from the same finished file) reads like a success indicator
      // even when the file is the wrong length entirely — see the
      // unconditional [duration] line below, which is the actual answer to
      // "did we deliver what was requested."
      const byteEstimatedSecs = Math.round(finalAudio.length / 16000);
      const probedSecs = await probeDuration(finalAudio);
      finalSeconds = probedSecs !== null ? probedSecs : byteEstimatedSecs;
      if (probedSecs !== null) {
        const delta = Math.abs(probedSecs - byteEstimatedSecs);
        const probedMins = Math.floor(probedSecs / 60);
        const probedSecPart = Math.round(probedSecs % 60);
        console.log(`[FINAL AUDIO] duration=${Math.round(probedSecs)}s (${probedMins}:${String(probedSecPart).padStart(2, "0")}) expected=${byteEstimatedSecs}s delta=${Math.round(delta)}s`);
        if (delta > 5) {
          console.error(`[FINAL AUDIO] ASSERTION FAILED — re-mux produced mismatched metadata (delta=${Math.round(delta)}s). Marking audio unavailable.`);
          audioUnavailable = true;
          audioBase64 = null;
        }
      } else {
        const estMins = Math.floor(byteEstimatedSecs / 60);
        const estSecPart = byteEstimatedSecs % 60;
        console.log(`[FINAL AUDIO] ffprobe unavailable — byte-estimate: ${byteEstimatedSecs}s (${estMins}:${String(estSecPart).padStart(2, "0")})`);
      }
      console.log(`[elevenlabs] All ${pauseSegments.length} segment(s) synthesised`);
    } catch (audioErr) {
      if (audioErr.code === "REMUX_FAILED") {
        console.error(`[remux] Fatal remux error — propagating to outer catch:`, audioErr.message);
        throw audioErr;
      }
      console.error(`[elevenlabs] Audio generation failed: ${audioErr.message}`);
      audioUnavailable = true;
    }

    // ── [duration] — requested vs. delivered, unconditional, every generation ──
    // The one line this task exists to add. Logged whether the audio
    // succeeded, was marked unavailable, or failed outright (final=unknown in
    // that last case) — on both generation paths, since this sits in shared
    // code after the branch merges.
    {
      const requestedSeconds = mins * 60;
      if (finalSeconds !== null) {
        const deltaSeconds = Math.round(finalSeconds - requestedSeconds);
        const pctOver = Math.round(100 * deltaSeconds / requestedSeconds);
        console.log(`[duration] requested=${requestedSeconds}s estimated=${Math.round(estimatedTotalDuration)}s final=${Math.round(finalSeconds)}s delta=${deltaSeconds >= 0 ? "+" : ""}${deltaSeconds}s (${pctOver >= 0 ? "+" : ""}${pctOver}%)`);
      } else {
        console.log(`[duration] requested=${requestedSeconds}s estimated=${Math.round(estimatedTotalDuration)}s final=unknown (audio generation failed)`);
      }
    }

    // Persist user's first name for personalised emails (fire-and-forget)
    if (req.user.id && name) {
      (async () => {
        const { error } = await supabase.from("user_profiles").update({ name }).eq("user_id", req.user.id);
        if (error) console.error("[user_profiles] update name:", error.message);
      })();
    }

    console.log(`[session] Audio size: ${audioBase64?.length || 0} chars, unavailable: ${audioUnavailable}`);
    const tentativeId = randomUUID();
    if (finalAudio && !audioUnavailable) {
      const storagePath = `sessions/${tentativeId}/voice.mp3`;
      const { error: uploadErr } = await supabase.storage
        .from("session-audio")
        .upload(storagePath, finalAudio, { contentType: "audio/mpeg", upsert: true });
      if (uploadErr) {
        console.error("[storage] Audio upload failed:", uploadErr.message);
      } else {
        storageAudioUrl = supabase.storage.from("session-audio").getPublicUrl(storagePath).data.publicUrl;
        console.log("[storage] Audio stored:", storagePath);
        audioBase64 = null;
      }
    }
    console.log(`[session] Saving session for user ${req.user.id} (${req.user.email})`);
    emit({ stage: "saving", message: "Almost done..." });
    const { data: insertData, error: insertError } = await supabase.from("sessions").insert({
      id: tentativeId,
      user_id: req.user.id,
      email: req.user.email || null,
      title: `${program} — ${style || "Gentle Meditation"} — ${mins} min`,
      program, voice, background,
      script: cleanScript,
      technique: sessionTechnique,
      pace: normalizedPace,
      delivery: normalizedDelivery,
      audio_base64: audioBase64,
      audio_url: storageAudioUrl,
      created_at: new Date().toISOString(),
    }).select("id").single();
    if (insertError) {
      console.error("[session] Insert failed:", insertError.message, "code:", insertError.code, "details:", insertError.details);
    } else {
      console.log("[session] Session saved successfully — id:", insertData?.id || tentativeId);
    }
    // Use the id returned by Supabase (handles auto-generated IDs) or fall back to tentativeId
    const sessionId = insertData?.id || tentativeId;

    const { data: old } = await supabase
      .from("sessions").select("id")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false })
      .range(10, 1000);
    if (old?.length) await supabase.from("sessions").delete().in("id", old.map((s) => s.id));

    // Increment guest session count (fire-and-forget)
    if (!req.user.email && req.body.guestId) {
      (async () => {
        const gid = req.body.guestId;
        const { data: existing } = await supabase.from("guest_sessions").select("session_count").eq("guest_id", gid).single();
        if (existing) {
          await supabase.from("guest_sessions").update({ session_count: existing.session_count + 1, last_session_at: new Date().toISOString() }).eq("guest_id", gid);
        } else {
          await supabase.from("guest_sessions").insert({ guest_id: gid, session_count: 1, last_session_at: new Date().toISOString() });
        }
      })().catch(e => console.error("[guest_sessions] increment failed:", e.message));
    }

    // Auto-set primary_goal_label from program if the user has none yet (fire-and-forget).
    // Skips guest sessions (no email) and unknown programs silently.
    if (req.user.email && req.user.id && program) {
      (async () => {
        const label = goalLabelForProgram(program);
        if (!label) return;
        const { data: existing } = await supabase
          .from("user_profiles")
          .select("primary_goal_label")
          .eq("user_id", req.user.id)
          .single();
        if (!existing?.primary_goal_label) {
          await supabase.from("user_profiles")
            .update({ primary_goal_label: label })
            .eq("user_id", req.user.id);
        }
      })().catch(e => console.error("[user_profiles] goal_label set failed:", e.message));
    }

    // Send session delivery email (fire-and-forget) — clean script only
    sendSessionDeliveryEmail(req.user.email, { name, program, voice, script: cleanScript }).catch(console.error);

    // Return sessionId so the frontend can stream audio from /sessions/:id/audio
    // Do NOT return audioBase64 in the JSON — 5-10MB base64 inside JSON is too large
    // to parse reliably in the browser and causes the result screen to show unavailable.
    const wordCount = currentWordCount;
    const estimatedMinutes = Math.round((wordCount / 95) * 10) / 10;
    if (useSSE) {
      emit({ stage: "complete", sessionId, script: cleanScript, audioUnavailable, audioUrl: storageAudioUrl, inferred_program: inferredProgram, technique: sessionTechnique });
      clearInterval(kaTick);
      res.end();
    } else {
      return res.json({ success: true, script: cleanScript, sessionId, audioUnavailable, audioUrl: storageAudioUrl, word_count: wordCount, estimated_minutes: estimatedMinutes, inferred_program: inferredProgram, technique: sessionTechnique });
    }
  } catch (err) {
    const message = err?.response?.data?.error?.message || err.message || "Generation failed.";
    console.error("Generation error:", message);
    if (err?.stack) console.error("Generation error stack:", err.stack);
    const userMessage = err?.code === "REMUX_FAILED"
      ? "Audio processing failed. Please try again or contact support."
      : "Generation failed. Please try again.";
    if (useSSE) {
      emit({ stage: "error", message: userMessage });
      clearInterval(kaTick);
      res.end();
    } else {
      return res.status(500).json({ success: false, error: message });
    }
  }
});

// Test endpoint — generates script only, no TTS, no Supabase write. Used to verify
// script length and structure before spending ElevenLabs credits.
app.post("/sessions/test-script", requireAuth, requireDevice, async (req, res) => {
  const { name, goal, program, voice, background, length, style, personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4, affirmationStyle, backgroundIntensity } = req.body;
  if (!name || !goal || !program) return res.status(400).json({ success: false, error: "Name, goal, and program are required." });
  const mins = parseInt(length) || 5;
  const wordTarget = mins * 95;
  const maxTokens = Math.ceil(wordTarget * 2.5);
  console.log(`[test-script] mins=${mins}, wordTarget=${wordTarget}`);
  try {
    const prompt = buildPrompt({ name, goal, program, voice, background, style, personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4, affirmationStyle, backgroundIntensity, wordTarget, mins });
    const aiResponse = await axios.post(
      "https://api.openai.com/v1/chat/completions",
      { model: "gpt-4o-mini", messages: [{ role: "user", content: prompt }], max_tokens: maxTokens, temperature: 0.85 },
      { headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" } }
    );
    let rawScript = aiResponse.data.choices[0]?.message?.content?.trim();
    if (!rawScript) throw new Error("No script returned from AI.");

    let currentWordCount = rawScript.replace(/<[^>]*>/g, "").trim().split(/\s+/).filter(Boolean).length;
    console.log(`[test-script] Initial word count: ${currentWordCount}, target: ${wordTarget}`);

    for (let attempt = 0; attempt < 5 && currentWordCount < wordTarget * 0.85; attempt++) {
      const shortfall = wordTarget - currentWordCount;
      console.log(`[test-script] Expansion ${attempt + 1}: ${currentWordCount} words, shortfall ${shortfall}`);
      const expandResponse = await axios.post(
        "https://api.openai.com/v1/chat/completions",
        {
          model: "gpt-4o-mini",
          messages: [{
            role: "user",
            content: `The following meditation script has ${currentWordCount} words but needs to be ${wordTarget} words. Continue the script from where it ends, adding approximately ${shortfall} more words of deep relaxation content: extended visualizations with sensory detail, longer affirmation passages, additional breathing exercises, deeper body scan sections, and more guided imagery. Keep the same calm tone and include SSML <break time="Xs"/> pause tags between sections. Do not add any labels or commentary — output only the continuation of the script.\n\nCurrent script:\n${rawScript}`,
          }],
          max_tokens: Math.ceil(shortfall * 2.2),
          temperature: 0.85,
        },
        { headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" } }
      );
      const addition = expandResponse.data.choices[0]?.message?.content?.trim();
      if (addition) rawScript = rawScript + "\n\n" + addition;
      currentWordCount = rawScript.replace(/<[^>]*>/g, "").trim().split(/\s+/).filter(Boolean).length;
      console.log(`[test-script] After expansion ${attempt + 1}: ${currentWordCount} words`);
    }

    const ssmlScript = cleanScriptForTTS(rawScript);
    const cleanScript = ssmlScript
      .replace(/<break[^>]*\/>/g, "\n\n")
      .replace(/<[^>]*>/g, "")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    const wordCount = currentWordCount;
    const estimatedMinutes = Math.round((wordCount / 95) * 10) / 10;
    console.log(`[test-script] Done — word_count=${wordCount}, estimated_minutes=${estimatedMinutes}`);
    return res.json({ script: cleanScript, word_count: wordCount, estimated_minutes: estimatedMinutes });
  } catch (err) {
    const message = err?.response?.data?.error?.message || err.message || "Generation failed.";
    console.error("[test-script] Error:", message);
    return res.status(500).json({ success: false, error: message });
  }
});

// Daily cron — process sequence emails for non-subscribers
// Secure with CRON_SECRET env var. Call daily from cron-job.org or similar.
app.post("/cron/email-sequences", async (req, res) => {
  if (req.headers["x-cron-secret"] !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const { data: profiles } = await supabase
      .from("user_profiles")
      .select("user_id, email, name, created_at")
      .eq("is_subscriber", false);

    if (!profiles?.length) return res.json({ success: true, processed: 0 });

    const now = Date.now();
    let sent = 0;
    const SEQUENCE = [
      { day: 1,  ms:  1 * 24 * 60 * 60 * 1000 },
      { day: 3,  ms:  3 * 24 * 60 * 60 * 1000 },
      { day: 7,  ms:  7 * 24 * 60 * 60 * 1000 },
      { day: 14, ms: 14 * 24 * 60 * 60 * 1000 },
      { day: 30, ms: 30 * 24 * 60 * 60 * 1000 },
    ];

    for (const profile of profiles) {
      const signedUpAt = new Date(profile.created_at).getTime();
      const elapsed = now - signedUpAt;
      for (const { day, ms } of SEQUENCE) {
        if (elapsed >= ms) {
          const didSend = await sendSequenceEmail(profile.user_id, profile.email, day, profile.name || "");
          if (didSend) sent++;
        }
      }
    }

    res.json({ success: true, processed: profiles.length, sent });
  } catch (err) {
    console.error("Cron error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

const PREVIEW_TEXT = "Take a slow, deep breath in............... and breathe out, slowly............... allow yourself to relax..........";
const PREVIEW_SETTINGS = {
  model_id: "eleven_multilingual_v2",
  voice_settings: { stability: 0.40, similarity_boost: 0.80, style: 0.20, use_speaker_boost: true, speed: 0.82 },
};

// The preview text and settings are fixed, so each voice's preview is the same
// audio every time. Cache it per voice ID for the life of the process: at most
// one ElevenLabs call per voice per deploy, however many people press preview.
const previewAudioCache = new Map(); // voiceId -> Buffer
const previewInFlight = new Map();   // voiceId -> Promise<Buffer>

async function getPreviewAudio(voiceId) {
  if (previewAudioCache.has(voiceId)) return previewAudioCache.get(voiceId);
  if (previewInFlight.has(voiceId)) return previewInFlight.get(voiceId);
  const p = axios.post(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
    { text: PREVIEW_TEXT, ...PREVIEW_SETTINGS },
    { headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY, "Content-Type": "application/json" }, responseType: "arraybuffer" }
  ).then((r) => {
    const buf = Buffer.from(r.data);
    previewAudioCache.set(voiceId, buf);
    return buf;
  }).finally(() => previewInFlight.delete(voiceId));
  previewInFlight.set(voiceId, p);
  return p;
}

// Unauthenticated, so bound it per IP. Generous: a user auditioning every voice
// a few times stays well under it. Keyed on req.ip, which is the visitor's IP
// because of the trust proxy setting near the top of this file. The cache above
// is what actually bounds ElevenLabs spend.
const previewVoiceLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "rate_limited", message: "Too many previews. Please try again in a few minutes." },
});

// GET /preview-voice/:voiceName — returns audio/mpeg stream (used by the app)
app.get("/preview-voice/:voiceName", previewVoiceLimiter, async (req, res) => {
  const voiceId = VOICE_MAP[req.params.voiceName];
  if (!voiceId) return res.status(400).json({ error: "Unknown voice" });
  try {
    const buf = await getPreviewAudio(voiceId);
    res.set("Content-Type", "audio/mpeg");
    res.set("Cache-Control", "public, max-age=86400");
    res.send(buf);
  } catch (err) {
    const status = err?.response?.status || 500;
    res.status(status).json({ error: "Preview unavailable" });
  }
});

// POST /preview-voice — takes { voice } in body, returns { audioBase64 }
app.post("/preview-voice", previewVoiceLimiter, async (req, res) => {
  const { voice } = req.body || {};
  const voiceId = VOICE_MAP[voice];
  if (!voiceId) return res.status(400).json({ success: false, error: "Unknown voice" });
  try {
    const buf = await getPreviewAudio(voiceId);
    res.json({ success: true, audioBase64: buf.toString("base64") });
  } catch (err) {
    const status = err?.response?.status || 500;
    res.status(status).json({ success: false, error: "Preview unavailable" });
  }
});

app.get("/sessions", requireAuth, async (req, res) => {
  console.log(`[sessions] Fetching sessions for user_id=${req.user.id} email=${req.user.email}`);

  // Primary query: by user_id
  let { data, error } = await supabase
    .from("sessions")
    .select("id, title, program, voice, background, created_at")
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false })
    .limit(20);

  if (error) {
    console.error("[sessions] user_id query failed:", error.message);
    return res.status(500).json({ success: false, error: error.message });
  }

  // Fallback: if nothing found by user_id, try email (covers sessions saved before auth was stable)
  if ((!data || data.length === 0) && req.user.email) {
    console.log("[sessions] No results by user_id — trying email fallback");
    const fallback = await supabase
      .from("sessions")
      .select("id, title, program, voice, background, created_at")
      .eq("email", req.user.email)
      .order("created_at", { ascending: false })
      .limit(20);
    if (!fallback.error && fallback.data?.length) {
      data = fallback.data;
      console.log(`[sessions] Email fallback returned ${data.length} sessions`);
    }
  }

  console.log(`[sessions] Returning ${data?.length || 0} sessions`);
  res.json({ success: true, sessions: data || [] });
});

app.get("/sessions/:id", requireAuth, async (req, res) => {
  // Excludes audio_base64 — audio is served separately via /sessions/:id/audio
  let { data, error } = await supabase
    .from("sessions")
    .select("id, title, program, voice, background, script, created_at")
    .eq("user_id", req.user.id)
    .eq("id", req.params.id)
    .single();

  // Email fallback for sessions saved before user_id was reliable
  if ((error || !data) && req.user.email) {
    const fb = await supabase
      .from("sessions")
      .select("id, title, program, voice, background, script, created_at")
      .eq("email", req.user.email)
      .eq("id", req.params.id)
      .single();
    if (!fb.error && fb.data) { data = fb.data; error = null; }
  }

  if (error || !data) {
    console.error("[session/:id] Not found:", error?.message, "id:", req.params.id);
    return res.status(404).json({ success: false, error: "Session not found." });
  }
  res.json({ success: true, session: data });
});

// Streams audio for a session as binary audio/mpeg.
// Accepts JWT via Authorization header OR ?token= query param so the
// <audio> element can use it directly as a src URL.
app.get("/sessions/:id/audio", async (req, res) => {
  const token = req.headers.authorization?.replace("Bearer ", "") || req.query.token;
  if (!token) return res.status(401).send("Unauthorized");
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) return res.status(401).send("Unauthorized");

  let { data, error } = await supabase
    .from("sessions")
    .select("audio_base64, audio_url")
    .eq("user_id", user.id)
    .eq("id", req.params.id)
    .single();

  // Email fallback
  if ((error || !data) && user.email) {
    const fb = await supabase
      .from("sessions")
      .select("audio_base64, audio_url")
      .eq("email", user.email)
      .eq("id", req.params.id)
      .single();
    if (!fb.error && fb.data) { data = fb.data; error = null; }
  }

  if (error || !data) return res.status(404).send("Session not found");
  if (data.audio_url) return res.redirect(302, data.audio_url);
  if (!data.audio_base64) return res.status(404).send("No audio for this session");

  const buf = Buffer.from(data.audio_base64, "base64");
  const total = buf.length;
  const rangeHeader = req.headers.range;

  res.set("Content-Type", "audio/mpeg");
  res.set("Accept-Ranges", "bytes");
  res.set("Cache-Control", "private, max-age=3600");

  if (rangeHeader) {
    // Parse "bytes=start-end" — end is optional, defaults to last byte.
    const [, startStr, endStr] = rangeHeader.match(/bytes=(\d+)-(\d*)/) || [];
    const start = parseInt(startStr, 10);
    const end   = endStr ? parseInt(endStr, 10) : total - 1;
    if (isNaN(start) || start >= total || end >= total || start > end) {
      res.set("Content-Range", `bytes */${total}`);
      return res.status(416).send("Range Not Satisfiable");
    }
    const chunkLen = end - start + 1;
    console.log(`[session/:id/audio] Range ${start}-${end}/${total} for ${req.params.id}`);
    res.set("Content-Range", `bytes ${start}-${end}/${total}`);
    res.set("Content-Length", chunkLen);
    res.status(206).end(buf.slice(start, end + 1));
  } else {
    console.log(`[session/:id/audio] Full ${total} bytes for ${req.params.id}`);
    res.set("Content-Length", total);
    res.status(200).end(buf);
  }
});

app.delete("/sessions/:id", requireAuth, async (req, res) => {
  console.log(`[sessions] Deleting session_id=${req.params.id} for user_id=${req.user.id}`);
  const { error } = await supabase
    .from("sessions")
    .delete()
    .eq("user_id", req.user.id)
    .eq("id", req.params.id);
  if (error) {
    console.error("[sessions] Delete failed:", error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
  res.json({ success: true });
});

// ─── ACCOUNT DELETION ────────────────────────────────────────────────────────
// Required by App Store Guideline 5.1.1(v): an app that supports account creation
// must let the user delete the account from inside the app. The frontend button
// (mindtranceform-app, src/App.jsx handleDeleteAccount) has always called this route.
//
// Order matters. Storage objects do NOT cascade, so audio is removed first, while
// the session rows that name it still exist. `sessions` and `user_profiles` predate
// the migrations that added ON DELETE CASCADE, so they are cleared explicitly —
// harmless if a cascade also exists. Everything created by 003/004/creator-access
// (session_checkins, self_assessments, clinical_assessments, safety_response_events,
// user_devices) declares ON DELETE CASCADE on auth.users(id) and clears itself when
// the auth user goes.
app.delete("/account", requireAuth, async (req, res) => {
  const userId = req.user.id;
  console.log(`[account] Deletion requested for user_id=${userId}`);

  try {
    const { data: sessionRows, error: listErr } = await supabase
      .from("sessions")
      .select("id")
      .eq("user_id", userId);
    if (listErr) throw new Error(`session lookup failed: ${listErr.message}`);

    const audioPaths = buildSessionAudioPaths(sessionRows);
    if (audioPaths.length > 0) {
      const { error: rmErr } = await supabase.storage
        .from("session-audio")
        .remove(audioPaths);
      // Non-fatal: an orphaned object must not block the user's deletion request.
      if (rmErr) console.error("[account] Storage cleanup failed:", rmErr.message);
    }

    for (const table of ["sessions", "user_profiles"]) {
      const { error } = await supabase.from(table).delete().eq("user_id", userId);
      if (error) throw new Error(`${table} delete failed: ${error.message}`);
    }

    const { error: authErr } = await supabase.auth.admin.deleteUser(userId);
    if (authErr) throw new Error(`auth delete failed: ${authErr.message}`);

    console.log(
      `[account] Deleted user_id=${userId}, ${audioPaths.length} audio file(s) removed`
    );
    res.json({ success: true });
  } catch (err) {
    console.error("[account] Deletion failed:", err.message);
    res.status(500).json({
      success: false,
      error: "Account deletion failed. Please email support@mindtranceformapp.com.",
    });
  }
});

// ─── TTS HELPERS ─────────────────────────────────────────────────────────────
// ─── PROMPT ───────────────────────────────────────────────────────────────────
// ─── SHARED HELPERS ──────────────────────────────────────────────────────────

function countSpokenWords(text) {
  return text.replace(/<[^>]+>/g, "").trim().split(/\s+/).filter(Boolean).length;
}

// Estimated total spoken duration of a script: spoken words at the session's
// pace, plus every SSML break's seconds. Normalizes malformed break tags
// first (same shape the LLM produces, same regex as the pre-TTS fix-up) so an
// early estimate isn't undercounted by tags that haven't been repaired yet.
// Shared by both generation paths — used to decide whether a script needs
// trimming and, later, to log the pre-TTS duration estimate.
function measureTotalSeconds(script, wpm) {
  const normalized = script.replace(/<break\s+time=["']?([\d.]+)s["']?\s*\/?>/gi, '<break time="$1s"/>');
  const breakSeconds = [...normalized.matchAll(/<break\s+time="([\d.]+)s"\s*\/>/g)]
    .reduce((sum, m) => sum + parseFloat(m[1]), 0);
  return (countSpokenWords(normalized) / wpm) * 60 + breakSeconds;
}

// ─── PAUSE CLASSIFICATION & WEIGHTED SILENCE DISTRIBUTION ────────────────────
// Every <break> tag is a position marker only — its own authored duration is
// discarded, and real silence is assembled afterward at whatever duration
// this session actually needs (spoken time is measured, not guessed; silence
// is exactly controllable, LLM output is not). Four pause types, weights
// taken from what the script already authors at each kind of position, not
// invented:
//   boundary  — the fixed section-join break this file inserts itself,
//               always exactly 3s (server.js's own generateSessionSections)
//   countdown — inside a countdown line (its paragraph starts with a number
//               word, Ten..One); SSML_RULES authors 6-8s here
//   breathing — inside a breathing-cycle line (its paragraph contains both
//               "breathe in" and "breathe out"); the BREATHING FORMAT
//               template authors 5s/3s/6s/3s across its four breaks — 5.5 is
//               the midpoint of the 5-6s band SSML_RULES assigns the type
//   ordinary  — everything else; SSML_RULES' ordinary-sentence band is
//               1.5-2.5s, the dominant sub-case folded into this catch-all
const PAUSE_MIN_SECONDS = 1.0;
const PAUSE_MAX_SECONDS = 10.0;
const PAUSE_WEIGHTS = { boundary: 3, countdown: 7, breathing: 5.5, ordinary: 2 };
const PAUSE_COUNTDOWN_NUMBER_RE = /^\s*(Ten|Nine|Eight|Seven|Six|Five|Four|Three|Two|One)\b/i;
const PAUSE_BOUNDARY_MARKER = 'data-pause="boundary"';

// Splits a script into an ordered {text, pauseType}[] — pauseType is the
// classification of the pause that FOLLOWS this text segment, or null for
// the script's final segment (nothing follows it). Classification looks at
// the paragraph a break sits inside, not the break's own stated duration.
function splitIntoPausePoints(script) {
  const parts = script.split(/(\n\n+)/);
  let stamped = "";
  for (const part of parts) {
    if (!part || /^\n\n+$/.test(part)) { stamped += part; continue; }
    const type = part.includes(PAUSE_BOUNDARY_MARKER) ? "boundary"
      : PAUSE_COUNTDOWN_NUMBER_RE.test(part) ? "countdown"
      : (/breathe in/i.test(part) && /breathe out/i.test(part)) ? "breathing"
      : "ordinary";
    stamped += part.replace(/<break[^>]*\/>/gi, `<PAUSE t="${type}"/>`);
  }
  const raw = stamped.split(/<PAUSE t="(\w+)"\/>/);
  const segments = [];
  for (let i = 0; i < raw.length; i += 2) {
    const text = raw[i].trim();
    const pauseType = raw[i + 1] || null;
    if (text) segments.push({ text, pauseType });
  }
  return segments;
}

// Weighted-proportional split of remainingSeconds across every pause point
// in segments, clamped to [PAUSE_MIN_SECONDS, PAUSE_MAX_SECONDS]. Returns an
// array parallel to segments — durations[i] is the silence after segments[i]
// (undefined where segments[i].pauseType is null). Single-pass: clamping can
// make the assigned total drift slightly from remainingSeconds when it binds
// (logged, not corrected — the clamps exist precisely to cap how far a single
// pause is allowed to drift from the target feel, so re-inflating other
// pauses to compensate would undermine them).
function computePauseDurations(segments, remainingSeconds) {
  const totalWeight = segments.reduce((sum, s) => sum + (s.pauseType ? PAUSE_WEIGHTS[s.pauseType] : 0), 0);
  return segments.map(s => {
    if (!s.pauseType) return undefined;
    if (totalWeight <= 0) return PAUSE_MIN_SECONDS;
    const raw = remainingSeconds * (PAUSE_WEIGHTS[s.pauseType] / totalWeight);
    return Math.max(PAUSE_MIN_SECONDS, Math.min(PAUSE_MAX_SECONDS, raw));
  });
}

// ElevenLabs TTS with exponential-backoff retry (immediate → 1 s → 3 s).
// Throws with a user-friendly message after all attempts fail.
async function synthesizeChunkWithRetry(voiceId, chunkText, modelId, voiceSettings) {
  const DELAYS_MS = [0, 1000, 3000];
  for (let attempt = 0; attempt < DELAYS_MS.length; attempt++) {
    if (DELAYS_MS[attempt] > 0) await new Promise(r => setTimeout(r, DELAYS_MS[attempt]));
    let elevenRes;
    try {
      elevenRes = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
        {
          method: "POST",
          headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({ text: chunkText, model_id: modelId, voice_settings: voiceSettings, output_format: "mp3_44100_128" }),
        }
      );
    } catch (fetchErr) {
      // Log on every attempt, including the last — previously the final
      // attempt's error was discarded entirely (no warn, since that only
      // fired on the "retrying" branch), so a consistent failure (e.g. bad
      // credentials) never left a trace of its real cause in the logs, only
      // the generic user-facing message below.
      console.warn(`[elevenlabs] Network error attempt ${attempt + 1}: ${fetchErr.message}` +
        (attempt === DELAYS_MS.length - 1 ? " — final attempt, giving up" : ` — retrying in ${DELAYS_MS[attempt + 1]}ms`));
      if (attempt === DELAYS_MS.length - 1)
        throw new Error("Voice synthesis is temporarily unavailable. Please try again shortly.");
      continue;
    }
    if (!elevenRes.ok) {
      const errBody = await elevenRes.text();
      console.warn(`[elevenlabs] HTTP ${elevenRes.status} attempt ${attempt + 1}: ${errBody.slice(0, 200)}` +
        (attempt === DELAYS_MS.length - 1 ? " — final attempt, giving up" : ` — retrying in ${DELAYS_MS[attempt + 1]}ms`));
      if (attempt === DELAYS_MS.length - 1)
        throw new Error("Voice synthesis is temporarily unavailable. Please try again shortly.");
      continue;
    }
    const buf = Buffer.from(await elevenRes.arrayBuffer());
    if (!buf.length) {
      console.warn(`[elevenlabs] Empty audio attempt ${attempt + 1}` +
        (attempt === DELAYS_MS.length - 1 ? " — final attempt, giving up" : ` — retrying in ${DELAYS_MS[attempt + 1]}ms`));
      if (attempt === DELAYS_MS.length - 1)
        throw new Error("Voice synthesis is temporarily unavailable. Please try again shortly.");
      continue;
    }
    return buf;
  }
}

// ─── SECTION-BY-SECTION SCRIPT GENERATION ────────────────────────────────────
// Enabled via USE_SECTION_GENERATION=true env var.
// Runs five focused LLM calls in parallel — one per session section — then
// concatenates them. Retries any section that is >20 % under its word budget.

const SSML_RULES = `PAUSE NOTATION — use SSML break tags only, never dots or ellipses. Vary pause lengths intentionally — shorter pauses create forward motion, longer ones create space for absorption. The rhythm should feel like a skilled human guide, not a timed recording. Never stack more than one break tag back-to-back.

Pause guidelines:
- After an ordinary sentence: choose from <break time="1.5s"/> to <break time="2.5s"/> — vary across the session
- After a key affirmation or central insight: <break time="3s"/> to <break time="4s"/>
- After a breathing instruction (e.g. "breathe in… hold… breathe out"): <break time="5s"/> to <break time="6s"/>
- After a visualisation prompt (e.g. "picture a place where you feel safe"): <break time="4s"/> to <break time="5s"/>
- Countdown numbers (10 to 1): <break time="6s"/> to <break time="8s"/> between each number
- Deep meditative silence (once or twice per long session at a natural peak): <break time="10s"/> to <break time="12s"/>

BREATHING FORMAT (write exactly like this):
Breathe in, slowly, through your nose <break time="5s"/> and hold it gently <break time="3s"/> now breathe out, slowly, through your mouth <break time="6s"/> feel your body sink deeper into relaxation <break time="3s"/>

COUNTDOWN FORMAT (write each number like this):
Ten <break time="7s"/> allow yourself to sink deeper <break time="2s"/>
Nine <break time="7s"/> deeper still <break time="2s"/>

RULES: No stage directions. No parenthetical marks like (pause) or (breathe). No dots or ellipses. Output ONLY spoken words and <break> tags. No section headers or labels. Write in second person, slow flowing sentences with long vowels and natural breath points.`;

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

// Item counts inside a section scale continuously with that section's own
// word budget instead of being fixed per tier — a fixed checklist ("1 scene
// + 3 affirmations", "3 scenes + 6 affirmations") produces roughly constant
// output regardless of the stated budget, confirmed empirically: the same
// "1 scene + 3 affirmations" instruction produced 184 words against a
// 120-word budget and 240 words against a 240-word budget. The model
// responds to item counts, not the word target in the prompt — so the counts
// themselves are now a function of budget.
//
// Induction: welcome + eye-fixation + closing overhead is small and fixed
// (~35 words); breathing cycles and body-scan depth split the remainder in
// the same ratio the original full spec used between them (3 cycles x 24
// words = 72, vs. a 12-region x 2-sentence scan at ~10 words/sentence = 240;
// 72:240). Breathing-cycle cost (24 words) is counted directly from the
// BREATHING FORMAT template below with its break tags stripped.
function inductionCounts(budget) {
  const OVERHEAD = 35;
  const remaining = Math.max(0, budget - OVERHEAD);
  const breathingWords = remaining * (72 / 312);
  const scanWords = remaining * (240 / 312);
  const cycles = clamp(Math.round(breathingWords / 24), 0, 3);
  // A body scan under 2 sentence-units isn't a body scan, it's one stray
  // sentence — at that point a 5-minute session is better served skipping it
  // entirely (this is the ~5-minute case: 5-minute sessions should have no
  // body scan at all, only a settle-in).
  const scanUnitsRaw = scanWords / 10;
  const scanUnits = scanUnitsRaw < 2 ? 0 : clamp(Math.round(scanUnitsRaw), 2, 24);
  let regions = 0, sentencesPerRegion = 0;
  if (scanUnits >= 1) {
    if (scanUnits <= 12) { regions = scanUnits; sentencesPerRegion = 1; }
    else { regions = clamp(Math.round(scanUnits / 2), 1, 12); sentencesPerRegion = 2; }
  }
  return { cycles, regions, sentencesPerRegion };
}

// Deepener: the countdown itself (10 numbers) is fixed scaffolding — it
// always happens, at every length. Only how much is said after each number
// scales, and that one elastic item floors at 1 rather than dropping to 0:
// a countdown number with nothing after it isn't a countdown, it's silence
// with a label. Cost: ~6 words per added line, across 10 numbers = 60
// words per step up.
function deepenerLinesPerNumber(budget) {
  const OVERHEAD = 20; // 1 transition sentence + 1 closing sentence
  const remaining = Math.max(0, budget - OVERHEAD - 10); // 10 = the bare number words themselves, 1 each
  return clamp(Math.round(remaining / 60), 1, 4);
}

// Therapeutic: visualization scenes and affirmations split the remainder in
// the original full spec's own ratio (3 scenes : 6 affirmations = 3:1 by
// item, 360:120 by the words below). Per-item costs are back-calculated from
// two real measurements, not assumed — "1 scene + 3 affirmations x2" (spoken
// twice) averaged ~212 words; "3 scenes + 6 affirmations x2" averaged ~542
// words. Solving those two data points for scene cost and per-utterance
// affirmation cost gives ~130 words/scene and ~10 words/affirmation-utterance
// (2 utterances per affirmation when spoken twice).
// Ceiling raised from 3/6 to 4/8 so 30-min has headroom (its raw formula
// value before clamping is 4.04 scenes / 8.75 affirmations — it was
// genuinely ceiling-bound at the old 3/6, unlike 20-min, whose raw values
// (2.65 scenes / 5.75 affirmations) round to 3/6 on their own and are NOT
// clamped — confirmed by checking the unclamped arithmetic before raising
// this, and re-verified by re-running 20-min after the change, not assumed.
function therapeuticCounts(budget) {
  const OVERHEAD = 20;
  const remaining = Math.max(0, budget - OVERHEAD);
  const sceneWords = remaining * 0.75;
  const affWords = remaining * 0.25;
  // Under 1 full scene's worth of budget, a visualization scene isn't
  // affordable at all — this is the 5-minute case ("...one suggestion, no
  // visualization scene"); a 5-min session delivers its one core suggestion
  // without a full staged scene.
  const sceneRatio = sceneWords / 130;
  const scenes = sceneRatio < 1.0 ? 0 : clamp(Math.round(sceneRatio), 1, 4);
  // Below 30 affirmation-words there isn't room to repeat even one
  // affirmation, so it's spoken once — this is what "minimal affirmations"
  // at 5 minutes resolves to: 1-2 affirmations, spoken once each, instead of
  // fewer affirmations each spoken twice.
  const repeatTwice = affWords >= 30;
  const perAffirmationCost = repeatTwice ? 20 : 10;
  const affirmations = clamp(Math.round(affWords / perAffirmationCost), 0, repeatTwice ? 8 : 3);
  return { scenes, affirmations, repeatTwice };
}

// Emergence is the one section with a safety function: bringing someone out
// of trance needs reorientation content at every count, not a bare number —
// unlike the other elastic items, this floor is not allowed to reach 0.
// EMERGENCE_WORD_FLOOR (60 words = intro ~10 + 5 counts x 1 short sentence
// ~8 words each = 40 + closing ~10) is a hard minimum computed from what a
// safe emergence needs, independent of the session's word budget — if the
// weighted budget would give emergence less than this, generateSessionSections()
// takes the difference out of the other four sections' budgets instead of
// letting emergence fall short or inflating total session length.
const EMERGENCE_WORD_FLOOR = 60;
function emergenceSentencesPerNumber(budget) {
  return 1 + clamp(Math.round((budget - EMERGENCE_WORD_FLOOR) / 40), 0, 2);
}

// Reinforcement has no safety role — it scales freely, all the way to 0
// middle items at the tightest budgets (closing alone still happens).
function reinforcementMiddleCount(budget) {
  const CLOSING_COST = 15;
  const remaining = Math.max(0, budget - CLOSING_COST);
  return clamp(Math.round(remaining / 40), 0, 3);
}

function buildSectionPrompt(section, budget, ctx) {
  const { name, goal, program, style, personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4, affirmationStyle } = ctx;

  const hasDeepQ  = personalization === "deep" && (deepQ1 || deepQ2 || deepQ3 || deepQ4);
  const hasLegacy = personalization === "deep" && (fears || idealLife);
  const deepCtx = hasDeepQ
    ? [deepQ1, deepQ2, deepQ3, deepQ4].filter(Boolean).map(q => `- ${q}`).join("\n")
    : hasLegacy
    ? [fears && `What weighs on them: ${fears}`, idealLife && `What change looks like: ${idealLife}`].filter(Boolean).join("\n")
    : "";

  const affirmGuide = {
    "I am":          'Use "I am…" affirmations.',
    "You are":       'Use "You are…" affirmations.',
    "Present tense": "Write affirmations as present-tense truths.",
    "Future tense":  "Write affirmations as future certainties.",
  }[affirmationStyle] || 'Use "I am…" affirmations.';

  const footer = `MINIMUM: ${budget} spoken words (SSML tags do not count).

${SSML_RULES}

User: ${name} | Goal: "${goal}" | Program: ${program} | Style: ${style || "Gentle Meditation"}${deepCtx ? `\nDeep personalization:\n${deepCtx}` : ""}`;

  const endings = {
    "Sleep":                "End this section with gentle drifting-toward-sleep suggestions.",
    "Stress & Anxiety":     "End with a calming positive anchor for the rest of the day.",
    "Abundance":            "End with vivid visualization of receiving abundance.",
    "Confidence":           "End with a surge of inner certainty and unstoppable self-belief.",
    "Focus & Productivity": "End with a sharp, energized state of clear mental focus.",
    "Quit Smoking":         "End with vivid freedom, clean lungs, and deep pride.",
    "Weight Loss Mindset":  "End with a positive body image and vibrant health visualization.",
    "Relationship Healing": "End with an open heart and readiness for love.",
    "Abundance & Wealth":   "End with a vivid felt sense of financial freedom and certainty.",
    "Pain & Recovery":      "End with the body settled and at ease, steady and patient with the healing already underway. Never promise pain relief, never reference medication, treatment or diagnosis.",
  };

  switch (section) {
    case "induction": {
      const { cycles, regions, sentencesPerRegion } = inductionCounts(budget);
      const steps = [`Welcome ${name} warmly and invite them to settle in`];
      if (cycles >= 1) steps.push(`Lead exactly ${cycles} complete breathing cycle${cycles > 1 ? "s" : ""} using the breathing format below`);
      if (regions >= 1) steps.push(`Guide a body scan covering ${regions} body area${regions > 1 ? "s" : ""}, ${sentencesPerRegion} sentence${sentencesPerRegion > 1 ? "s" : ""} each`);
      steps.push(`Use an eye-fixation or downward-gaze suggestion to begin inducing trance`);
      steps.push(`End with ${name} feeling heavy, warm, and ready to go further`);
      const numbered = steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
      return `Write the INDUCTION section of a personalized hypnosis session for ${name}.

This is the first thing the listener hears. Your job:
${numbered}

Do NOT include any countdown, therapeutic suggestions, or awakening language — those come later.
The next section will count ${name} down from 10 to 1.

${footer}`;
    }

    case "deepener": {
      const linesPerNumber = deepenerLinesPerNumber(budget);
      return `Write the DEEPENER section of a personalized hypnosis session for ${name}.

${name} just completed a relaxation induction and is already calm but not yet in deep trance.
Your job: deepen their trance state using a countdown.

1. Open with 1 short transition sentence ("And as you go deeper now…")
2. Count DOWN from 10 to 1 using the countdown format below — after each number write exactly ${linesPerNumber} line${linesPerNumber > 1 ? "s" : ""} of deepening suggestions
3. End with ${name} in profound, receptive stillness

Do NOT repeat the body scan or breathing exercises from the previous section.
Do NOT include therapeutic suggestions — those come next.

${footer}`;
    }

    case "therapeutic": {
      const { scenes, affirmations, repeatTwice } = therapeuticCounts(budget);
      const steps = [`Open with 1 sentence acknowledging how deeply relaxed ${name} is`];
      steps.push(`Deliver core program suggestions tied to "${goal}"`);
      if (scenes >= 1) steps.push(`Create exactly ${scenes} visualization scene${scenes > 1 ? "s" : ""} with sensory detail${scenes < 3 ? " (pick 2 senses, not all 5)" : " (sight, sound, smell, touch, feeling)"}`);
      if (affirmations >= 1) steps.push(`Include exactly ${affirmations} affirmation${affirmations > 1 ? "s" : ""} tied to "${goal}"${repeatTwice ? ", each spoken twice with a pause between" : ", spoken once"}. ${affirmGuide}`);
      steps.push(`Weave "${goal}" throughout — every suggestion should feel personally written for ${name}`);
      if (endings[program]) steps.push(endings[program]);
      const numbered = steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
      return `Write the THERAPEUTIC CONTENT section of a personalized hypnosis session for ${name}.

${name} is in deep trance and maximally receptive. This is the core section.
Your job: deliver deeply personalized therapeutic suggestions for the program "${program}".

${numbered}

CRITICAL: Do NOT include any awakening language. Never say "open your eyes", "returning to the room", "wiggle your fingers", or "wide awake". These are forbidden here.

${footer}`;
    }

    case "reinforcement": {
      const middleCount = reinforcementMiddleCount(budget);
      const middleItems = [
        `Create a post-hypnotic anchor: a word or sensation that recalls these feelings ("Every time you take a deep breath and say to yourself…"), in 1 sentence`,
        `Future-pace how ${name} will feel and act in the coming days, in 1 sentence`,
        `Reinforce that the changes are real and already taking root, in 1 sentence`,
      ];
      const steps = middleItems.slice(0, middleCount);
      steps.push(`End with 1 sentence of profound completion and quiet confidence`);
      const numbered = steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
      return `Write the REINFORCEMENT section of a personalized hypnosis session for ${name}.

The therapeutic suggestions have just been delivered. ${name} is still in deep trance.
Your job: anchor the suggestions as permanent, automatic changes.

${numbered}

Do NOT include awakening language — that comes in the very next and final section.

${footer}`;
    }

    case "emergence": {
      const sentencesPerNumber = emergenceSentencesPerNumber(budget);
      return `Write the EMERGENCE section of a personalized hypnosis session for ${name}.

All suggestions have been delivered. Your job: gently return ${name} to full waking awareness. This step is a safety step, not optional — ${name} must be brought back to full alertness properly, do not rush or skip counts.

1. Begin: "In a moment, I'll count from 1 to 5…"
2. Count 1 to 5 — each number brings more alertness (1 = deeply relaxed, 5 = fully alert and refreshed)
3. After each number, write exactly ${sentencesPerNumber} sentence${sentencesPerNumber > 1 ? "s" : ""} of returning awareness and positive reinforcement — never zero, every count needs reorientation content
4. At 5, ${name} opens their eyes feeling refreshed, energized, and deeply well
5. End with a warm, grounding close

This is the ONLY section where awakening language is permitted.
Do NOT add more therapeutic suggestions — that work is complete.

${footer}`;
    }

    default:
      throw new Error(`Unknown section: ${section}`);
  }
}

// Time share of each section, not word share — deepener gets the same 15% of
// the session's SECONDS whether that time comes out mostly as words or mostly
// as silence.
const SECTION_TIME_WEIGHTS = { induction: 0.20, deepener: 0.15, therapeutic: 0.40, reinforcement: 0.15, emergence: 0.10 };

// Break-seconds-per-spoken-word, applied uniformly to every section — used to
// convert each section's time budget into a word budget up front, before
// generating anything (the single-call path measures actual breaks after
// generation and trims in up to 2 passes to converge; the section path knows
// its section list in advance, so it should budget correctly the first time
// instead).
//
// Not measured on section-path output — there was none to measure yet.
// Derived from a real single-call session (2026-09-11): the rest of that
// script (everything but its countdown) measured 346s of break time over 862
// spoken words, ~0.40s/word.
//
// The countdown itself measured a much denser ~1.84s/word (90s over 49
// words) in that same session — but that ratio does NOT transfer to this
// path's "deepener" section. The single-call countdown template is terse,
// one short phrase per number; buildSectionPrompt's deepener case instead
// asks for "3–4 lines of deepening suggestions" after each number — 5-10x
// more prose per number than the template that produced 1.84s/word. Giving
// deepener that ratio was tried first and produced a 37-word budget for 10
// numbers plus transition and imagery, which is not enough to satisfy its
// own prompt's "3-4 lines per number" instruction — checked against the
// prompt text directly, not assumed. Using the uniform prose ratio instead.
//
// Recalibrate once real section-path measurements exist — the [section]
// logging below reports actual vs. budgeted every run, specifically so this
// can be checked against reality instead of re-guessed.
const BREAK_SECONDS_PER_WORD = 0.40;

async function generateSessionSections({ name, goal, program, voice, background, style, personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4, affirmationStyle, wordTarget, maxTokens, mins, pacedWpm }) {
  const targetSeconds = mins * 60;
  const secondsPerWordSpeech = 60 / pacedWpm;
  const budgets = {};
  for (const [section, weight] of Object.entries(SECTION_TIME_WEIGHTS)) {
    const secTargetSeconds = targetSeconds * weight;
    budgets[section] = Math.max(20, Math.round(secTargetSeconds / (secondsPerWordSpeech + BREAK_SECONDS_PER_WORD)));
  }
  // Emergence's weighted share can fall below what a safe emergence needs at
  // short lengths (e.g. 30 words at 5 min) — its budget isn't overshootable
  // content shrinking to fit, its budget is unrealistic. Floor it at
  // EMERGENCE_WORD_FLOOR and take the difference out of the other four
  // sections' budgets, proportionally, rather than inflating total length.
  const emergenceDeficit = Math.max(0, EMERGENCE_WORD_FLOOR - budgets.emergence);
  if (emergenceDeficit > 0) {
    const others = ["induction", "deepener", "therapeutic", "reinforcement"];
    const othersSum = others.reduce((sum, k) => sum + budgets[k], 0);
    for (const k of others) {
      budgets[k] = Math.max(20, budgets[k] - Math.round(emergenceDeficit * (budgets[k] / othersSum)));
    }
    budgets.emergence = EMERGENCE_WORD_FLOOR;
    console.log(`[section] Emergence floor (${EMERGENCE_WORD_FLOOR} words) exceeded its weighted budget — reallocated ${emergenceDeficit} words from the other four sections.`);
  }
  console.log(`[section] Duration-aware budgets (targetSeconds=${Math.round(targetSeconds)}, pacedWpm=${pacedWpm}): ${JSON.stringify(budgets)} (word-target-only budgets would have been ${JSON.stringify(Object.fromEntries(Object.entries(SECTION_TIME_WEIGHTS).map(([k, w]) => [k, Math.round(wordTarget * w)])))})`);
  const ctx = { name, goal, program, style, personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4, affirmationStyle };
  const headers = { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" };

  async function callSection(section, budget, isRetry = false) {
    const prompt = buildSectionPrompt(section, budget, ctx);
    let text;
    try {
      const res = await axios.post(
        "https://api.openai.com/v1/chat/completions",
        { model: "gpt-4o-mini", messages: [{ role: "user", content: prompt }], max_tokens: Math.max(Math.ceil(budget * 2.5), 1000), temperature: 0.85 },
        { headers }
      );
      text = res.data.choices[0]?.message?.content?.trim();
    } catch (err) {
      if (!isRetry) { console.warn(`[section/${section}] LLM error, retrying: ${err.message}`); return callSection(section, budget, true); }
      throw new Error("We couldn't write your script right now. Please try again in a minute.");
    }
    if (!text) {
      if (!isRetry) { console.warn(`[section/${section}] Empty response, retrying`); return callSection(section, budget, true); }
      throw new Error("We couldn't write your script right now. Please try again in a minute.");
    }
    return text;
  }

  const [induction, deepener, therapeutic, reinforcement, emergence] = await Promise.all([
    callSection("induction",     budgets.induction),
    callSection("deepener",      budgets.deepener),
    callSection("therapeutic",   budgets.therapeutic),
    callSection("reinforcement", budgets.reinforcement),
    callSection("emergence",     budgets.emergence),
  ]);

  const sections = { induction, deepener, therapeutic, reinforcement, emergence };

  // Retry sections that are >20 % under their word budget (in parallel).
  const retryKeys = Object.entries(budgets)
    .filter(([k, b]) => { const wc = countSpokenWords(sections[k]); console.log(`[section/${k}] ${wc} words (target ${b}, ${Math.round(wc/b*100)}%)`); return wc / b < 0.80; })
    .map(([k]) => k);

  if (retryKeys.length > 0) {
    console.warn(`[section] Retrying under-target sections: ${retryKeys.join(", ")}`);
    const retried = await Promise.all(retryKeys.map(k => callSection(k, budgets[k], true)));
    retryKeys.forEach((k, i) => { sections[k] = retried[i]; console.log(`[section/${k}] After retry: ${countSpokenWords(sections[k])} words`); });
  }

  const total = Object.values(sections).reduce((s, t) => s + countSpokenWords(t), 0);
  console.log(`[section] Total spoken words: ${total} (target ${wordTarget}, ${Math.round(total/wordTarget*100)}%)`);

  const joined = ["induction", "deepener", "therapeutic", "reinforcement", "emergence"]
    .map(k => sections[k])
    .join(`\n\n<break time="3s" ${PAUSE_BOUNDARY_MARKER}/>\n\n`);

  // Whole-session measurement — the up-front per-section budgets above are the
  // primary mechanism; this is visibility into how well they actually landed,
  // plus the input to the single bounded safety-net trim in the caller.
  const joinedEstimatedSeconds = measureTotalSeconds(joined, pacedWpm);
  console.log(`[section] Estimated total duration: ${Math.round(joinedEstimatedSeconds)}s vs target ${Math.round(targetSeconds)}s (${Math.round(100 * joinedEstimatedSeconds / targetSeconds)}%)`);

  return joined;
}

// ─── PROMPT (single-call fallback) ───────────────────────────────────────────
function buildPrompt({ name, goal, program, voice, background, style, personalization, fears, motivation, idealLife, deepQ1, deepQ2, deepQ3, deepQ4, affirmationStyle, backgroundIntensity, wordTarget = 400, mins = 5 }) {
  const endings = {
    "Sleep":                "End with suggestions to drift into deep restful sleep. Do NOT include a wake-up.",
    "Stress & Anxiety":     "End with a calming positive anchor for the rest of the day.",
    "Abundance":            "End with vivid visualization of success and receiving.",
    "Confidence":           "End with a powerful surge of inner certainty — the felt sense that they are capable, worthy, and unstoppable.",
    "Focus & Productivity": "End with a clear, energized mental anchor state of sharp focus they can return to instantly at any time.",
    "Quit Smoking":         "End with a vivid feeling of freedom, clean lungs, and deep pride in choosing to be free. No mention of cravings.",
    "Weight Loss Mindset":  "End with a positive body image visualization and the full feeling of living energetically in a healthy body.",
    "Relationship Healing": "End with an open heart, inner peace, and genuine readiness to give and receive love freely.",
    "Abundance & Wealth":   "End with a vivid felt experience of financial freedom and deep certainty that wealth flows naturally to them.",
    "Pain & Recovery":      "End with the body settled and at ease, the person steady and patient with their own healing, and quietly confident in the work they're doing. Never promise pain relief, never reference medication, treatment or diagnosis.",
  };
  const styleGuides = {
    "Gentle Meditation": "Use a soft, nurturing tone. Keep pacing gentle and reassuring throughout.",
    "Deep Hypnosis":     "Use a slow, authoritative hypnotic tone. Include progressive deepening language and trance-induction techniques.",
    "Affirmations Only": "Structure the session primarily around powerful affirmations, repeated and varied for emphasis. Minimize narrative.",
    "Visualization":     "Lead through a detailed, vivid mental journey. Engage all five senses in every scene.",
    "Sleep Induction":   "Use an extremely slow, drowsy pace. Progressively increase suggestions of heaviness, warmth, and sleep.",
    "Confidence Boost":  "Use an empowering, uplifting tone. Build momentum and inner strength throughout the session.",
  };
  const affirmGuides = {
    "I am":          'Write affirmations in first person: "I am..." format.',
    "You are":       'Write affirmations in second person: "You are..." format.',
    "Present tense": "Write affirmations as present-tense truths, as if already fully achieved.",
    "Future tense":  "Write affirmations as future certainties, planting seeds of what is coming.",
  };
  const intensityGuides = {
    "Subtle":    "Mention the background sound lightly at the start only. Keep the focus entirely on the voice.",
    "Balanced":  "Reference the background sound occasionally throughout to anchor the listener.",
    "Immersive": "Weave the background sound throughout as an integral, living part of the experience.",
  };

  // Deep personalization: prefer program-specific deepQ fields, fall back to fears/idealLife (two-field form)
  const hasDeepQ = personalization === "deep" && (deepQ1 || deepQ2 || deepQ3 || deepQ4);
  const hasLegacy = personalization === "deep" && (fears || idealLife);
  const deepContext = hasDeepQ
    ? `\nDeep personalization:\n${deepQ1 ? `- ${deepQ1}` : ""}${deepQ2 ? `\n- ${deepQ2}` : ""}${deepQ3 ? `\n- ${deepQ3}` : ""}${deepQ4 ? `\n- ${deepQ4}` : ""}`.trim()
    : hasLegacy
    ? `\nDeep personalization:\n${fears ? `- What weighs on them: ${fears}` : ""}${idealLife ? `\n- What change looks like: ${idealLife}` : ""}`.trim()
    : "";

  return `SAFETY INSTRUCTION: You are generating guided meditation and hypnosis scripts for relaxation and personal growth only. If the session goal touches on clinical mental health treatment, self-harm, substance dependency treatment, or medical therapy, gently reframe the session toward relaxation, self-compassion, and general wellbeing instead. Never position the session as a substitute for professional care.

Write a personalized guided ${program} meditation/hypnosis session.
Name: ${name}
Goal: ${goal}
Program: ${program}
Voice style: ${voice || "Female Calm"}
Background sound: ${background || "432 Hz"}
Session style: ${style || "Gentle Meditation"}${deepContext}

DELIVERY STYLE — read this carefully, it controls how the audio will sound:
Write as if speaking to someone who is already half asleep. Every word should be slow, soft, and unhurried. Use long vowel sounds and flowing sentences. Never use sharp or abrupt language.
Use these slow speech patterns throughout: "slowly, and gently", "allow yourself to", "feel yourself", "notice how", "with every breath", "deeper and deeper"
Write in long, flowing sentences with multiple commas creating natural breath points — not short clipped sentences.
Add a blank line between every single sentence.
Your script MUST meet these minimum word counts per section. Word counts exclude SSML tags like <break time="3s"/> — count only actual spoken words. Do not end any section early. If you finish a section before its minimum, expand with additional imagery, repetition in varied wording, or deeper sensory detail. Do NOT summarize or skip to the next section.

- Section 1 — Induction (eye fixation, progressive relaxation): minimum ${Math.round(wordTarget * 0.20)} words
- Section 2 — Deepener (staircase, counting down): minimum ${Math.round(wordTarget * 0.15)} words
- Section 3 — Therapeutic content (core suggestions, imagery, metaphor): minimum ${Math.round(wordTarget * 0.42)} words
- Section 4 — Reinforcement (post-hypnotic suggestions, anchoring): minimum ${Math.round(wordTarget * 0.15)} words
- Section 5 — Emergence (gradual return, counting up 1–5): minimum ${Math.round(wordTarget * 0.08)} words

TOTAL MINIMUM: ${wordTarget} spoken words (not counting SSML tags). This is a hard floor, not a target.

You are writing a single continuous hypnosis session script.
Follow this structure strictly — do not deviate:

SECTION 1 — INDUCTION (minimum ${Math.round(wordTarget * 0.20)} spoken words):
Welcome and progressive relaxation. Guide them into trance.
One induction only. Never repeat this.

SECTION 2 — DEEPENING (minimum ${Math.round(wordTarget * 0.15)} spoken words):
Deepen the relaxed state. Stairs, elevator, counting down, or floating imagery.

SECTION 3 — THERAPEUTIC CONTENT (minimum ${Math.round(wordTarget * 0.42)} spoken words):
Therapeutic suggestions, visualizations, affirmations.
This is the core of the session. Spend the most words here.
Do NOT include any awakening language in this section.
Do NOT count upward. Do NOT say "returning to the room".
Do NOT say "open your eyes". Do NOT say "wiggle your fingers".
These phrases are forbidden until Section 5.

SECTION 4 — REINFORCEMENT (minimum ${Math.round(wordTarget * 0.15)} spoken words):
Anchor the suggestions. Future pacing. Still in trance.

SECTION 5 — EMERGENCE (minimum ${Math.round(wordTarget * 0.08)} spoken words):
This is the ONLY place awakening language is permitted.
Gently count from 1 to 5. Bring them back to full awareness.
End with something positive and grounding.

CRITICAL RULES:
- There is exactly ONE induction and ONE emergence in the entire script
- The emergence is always the final paragraphs — never before
- Never break trance before Section 5
- The script must feel like one continuous flowing experience

Write EVERY section in full, unhurried detail:
- Opening: 3 full breathing cycles with 4+ lines each
- Deepening countdown: 10 to 1 — after each number write 3–4 lines of deepening suggestions
- Body scan: cover every part of the body in sequence, head to toe, at least 2 sentences per region
- Visualization: at least 3 distinct scenes with full sensory detail (sight, sound, smell, touch, feeling)
- Affirmations: minimum 6 affirmations, each spoken twice with a pause between repetitions
- Closing: a full gentle return, at least 8 lines
If you reach the closing section before ${wordTarget} spoken words, expand sections 3 and 4. Do not stop writing early under any circumstances.

PAUSE NOTATION — use SSML break tags for every pause. Do NOT use dots or ellipses — they will be read aloud or ignored. Vary pause lengths intentionally to sound like a skilled human guide, not a timed recording. Never stack more than one break tag back-to-back.

Pause guidelines:
- After an ordinary sentence: choose from <break time="1.5s"/> to <break time="2.5s"/> — vary across the session
- After a key affirmation or central insight: <break time="3s"/> to <break time="4s"/>
- After a breathing instruction (e.g. "breathe in… hold… breathe out"): <break time="5s"/> to <break time="6s"/>
- After a visualisation prompt (e.g. "picture a place where you feel safe"): <break time="4s"/> to <break time="5s"/>
- Countdown numbers (10 to 1): <break time="6s"/> to <break time="8s"/> between each number
- Deep meditative silence (once or twice per long session at a natural peak): <break time="10s"/> to <break time="12s"/>

BREATHING INSTRUCTION FORMAT — write the opening breathing section exactly like this:
Breathe in, slowly, through your nose <break time="5s"/> and hold it gently <break time="3s"/> now breathe out, slowly, through your mouth <break time="6s"/> feel your body sink deeper into relaxation <break time="3s"/>

COUNTDOWN FORMAT — write the countdown exactly like this:
Ten <break time="7s"/> allow yourself to sink deeper <break time="2s"/>
Nine <break time="7s"/> deeper still <break time="2s"/>
Eight <break time="7s"/> more relaxed with every number <break time="2s"/>
Seven <break time="7s"/> letting go of everything now <break time="2s"/>
Six <break time="6s"/> peaceful and still <break time="2s"/>
Five <break time="6s"/> halfway there, sinking beautifully <break time="2s"/>
Four <break time="6s"/> deeper with every word <break time="2s"/>
Three <break time="8s"/> almost completely at rest <break time="2s"/>
Two <break time="8s"/> so deeply relaxed now <break time="2s"/>
One <break time="8s"/> completely, beautifully still <break time="2s"/>

Do NOT use any stage directions, labels, or parenthetical instructions like (pause), (breathe), (inhale), (exhale) — these will be read aloud verbatim.
Do NOT use dots or ellipses (...) anywhere — they are not parsed as pauses by the voice engine. Use only the <break> tags above.

Content rules:
1. Use ${name}'s name at least 4 times throughout.
2. Write in second person.
3. Begin with 3 slow breathing instructions using the breathing format above.
4. Include a body scan relaxation from head to toe.
5. Countdown from 10 to 1 using the countdown format above.
6. Weave "${goal}" into vivid positive suggestions and visualization.${deepContext ? "\n7. Incorporate the deep personalization details naturally into the script." : ""}
${deepContext ? "8" : "7"}. Include 3 personalized affirmations tied directly to their goal. ${affirmGuides[affirmationStyle] || affirmGuides["I am"]}
${deepContext ? "9" : "8"}. ${endings[program] || "End positively."}
${deepContext ? "10" : "9"}. Style: ${styleGuides[style] || styleGuides["Gentle Meditation"]}
${deepContext ? "11" : "10"}. Background: ${background === "None" ? "No background sound was chosen — do not reference any ambient sound, tone, or frequency; the voice is the only audio." : (intensityGuides[backgroundIntensity] || intensityGuides["Balanced"])}
${deepContext ? "12" : "11"}. Output ONLY the script. No titles, labels, or commentary.

TECHNIQUE TAG — you MUST begin your entire response with exactly this format, then immediately write the session script with no blank line between:
<!-- technique: [one of: Progressive muscle relaxation / Body scan / Guided visualization / Breath-anchored awareness / Hypnotic countdown induction / Positive suggestion loop / EMDR-inspired bilateral / Loving-kindness (metta) / Cognitive defusion / Somatic release] -->

Pick the technique most suited to the program (${program}), style (${style || "Gentle Meditation"}), and user goal. Write the full script directly after this tag.`;
}

// ─── AUTH VERIFY ─────────────────────────────────────────────────────────────
// Verifies a Supabase JWT and returns the user's plan + subscription status.
// For creator accounts: enforces device cap via httpOnly cookie fingerprint.
// Registers or refreshes this device. Returns true if it sent the 409.
// Known device: refresh. New device under the limit: register. New device at
// the limit: don't register; 409 with the active devices when enforcing, else
// log only. Database errors fail open (logged), as in requireDevice.
async function checkDeviceOnVerify(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  let { deviceId } = deviceLimit.resolveDeviceId(req, cookies);
  if (!deviceId) deviceId = randomUUID();
  res.locals.deviceId = deviceId; // returned so the app can keep it in localStorage
  res.cookie("device_id", deviceId, {
    httpOnly: true,
    secure:   true,
    sameSite: "None",
    maxAge:   365 * 24 * 60 * 60 * 1000,
  });

  const ua = req.headers["user-agent"];
  try {
    // Read separately from the plan-status select, so plan status still works
    // if this column (migration 012) hasn't been added yet.
    const { data: limitRow, error: limitErr } = await supabase
      .from("user_profiles")
      .select("device_limit_override")
      .eq("user_id", req.user.id)
      .maybeSingle();
    if (limitErr) throw new Error(`user_profiles: ${limitErr.message}`);
    const limit = deviceLimit.effectiveDeviceLimit(limitRow);
    const [existing, active] = await Promise.all([
      deviceLimit.findDevice(supabase, req.user.id, deviceId),
      deviceLimit.listActiveDevices(supabase, req.user.id),
    ]);
    const decision = deviceLimit.decideRegistration({ existing, activeCount: active.length, limit });

    if (decision === "known") {
      await deviceLimit.touchDevice(supabase, req.user.id, deviceId, ua);
      return false;
    }
    if (decision === "register") {
      await deviceLimit.registerDevice(supabase, req.user.id, deviceId, ua);
      auditDevice("device.added", req.user, {
        device_id: deviceId, label: deviceLimit.describeUserAgent(ua).label, active_before: active.length, limit,
      });
      return false;
    }

    const enforced = deviceLimitEnforced();
    auditDevice("device.limit_hit", req.user, { enforced, device_id: deviceId, active: active.length, limit });
    if (!enforced) return false;
    res.status(409).json({
      success: false,
      error:   "device_limit_reached",
      code:    "device_limit_reached",
      limit,
      message: `Your account is signed in on ${deviceLimit.describeLimit(limit)}. Remove one to use this device.`,
      devices: active.map((row) => deviceLimit.publicDevice(row, deviceId)),
      // So the app keeps this ID; after a removal its retry registers this same device.
      device_id: deviceId,
    });
    return true;
  } catch (err) {
    console.error("[device] verify check failed open:", err.message);
    return false;
  }
}

app.post("/auth/verify", requireAuth, async (req, res) => {
  try {
    const { data: profile } = await supabase
      .from("user_profiles")
      .select(PLAN_STATUS_COLUMNS)
      .eq("user_id", req.user.id)
      .single();

    // Device limit (lib/deviceLimit.js): every signed-in account, not guests.
    let deviceId = null;
    if (deviceLimitApplies(req.user)) {
      const blocked = await checkDeviceOnVerify(req, res);
      if (blocked) return; // 409 already sent
      deviceId = res.locals.deviceId;
    }

    res.json({ ...buildPlanStatus(req.user, profile), device_id: deviceId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── ACCOUNT DEVICES ──────────────────────────────────────────────────────────
// Deliberately requireAuth only, not requireDevice: a device turned away at the
// limit must be able to list devices and remove one.
const SUPPORT_EMAIL = "support@mindtranceformapp.com";

// GET /account/devices — the account's active devices, current one flagged.
app.get("/account/devices", requireAuth, async (req, res) => {
  if (!req.user.email) return res.status(403).json({ success: false, error: "account_required" });
  try {
    const { deviceId } = deviceLimit.resolveDeviceId(req, parseCookies(req.headers.cookie));
    const [{ data: limitRow }, rows, removals] = await Promise.all([
      supabase.from("user_profiles").select("device_limit_override").eq("user_id", req.user.id).maybeSingle(),
      deviceLimit.listActiveDevices(supabase, req.user.id),
      deviceLimit.countRecentRemovals(supabase, req.user.id),
    ]);
    res.json({
      success: true,
      limit: deviceLimit.effectiveDeviceLimit(limitRow),
      removals_remaining: Math.max(0, deviceLimit.REMOVAL_LIMIT - removals),
      devices: rows.map((row) => deviceLimit.publicDevice(row, deviceId)),
    });
  } catch (err) {
    console.error("[account/devices] list:", err.message);
    res.status(500).json({ success: false, error: "server_error", message: "Couldn't load your devices. Please try again." });
  }
});

// DELETE /account/devices/:id — revoke one device (user_devices.id).
// At most REMOVAL_LIMIT per REMOVAL_WINDOW_DAYS, so two people can't keep
// swapping one slot.
app.delete("/account/devices/:id", requireAuth, async (req, res) => {
  if (!req.user.email) return res.status(403).json({ success: false, error: "account_required" });
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) {
    return res.status(404).json({ success: false, error: "not_found", message: "That device isn't on your account." });
  }
  try {
    const removals = await deviceLimit.countRecentRemovals(supabase, req.user.id);
    if (!deviceLimit.canRemoveDevice(removals)) {
      return res.status(429).json({
        success: false,
        error:   "device_removal_limit",
        code:    "device_removal_limit",
        message: `You've removed ${deviceLimit.REMOVAL_LIMIT} devices in the last ${deviceLimit.REMOVAL_WINDOW_DAYS} days, which is the most we allow. Email ${SUPPORT_EMAIL} and we'll sort it out.`,
        support_email: SUPPORT_EMAIL,
      });
    }
    const { data: removed, error } = await supabase
      .from("user_devices")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .is("revoked_at", null)
      .select("id, device_id, device_label");
    if (error) throw new Error(error.message);
    if (!removed?.length) {
      return res.status(404).json({ success: false, error: "not_found", message: "That device isn't on your account." });
    }
    const { deviceId } = deviceLimit.resolveDeviceId(req, parseCookies(req.headers.cookie));
    // Awaited, not fire-and-forget: this row is what the removal limit counts.
    await appendAuditLog(supabase, "device.removed", req.user.email, req.user.id, req.user.email, {
      device_row_id: removed[0].id,
      device_id:     removed[0].device_id,
      label:         removed[0].device_label,
      removed_from:  deviceId,
    });
    res.json({ success: true, removals_remaining: Math.max(0, deviceLimit.REMOVAL_LIMIT - removals - 1) });
  } catch (err) {
    console.error("[account/devices] delete:", err.message);
    res.status(500).json({ success: false, error: "server_error", message: "Couldn't remove that device. Please try again." });
  }
});

// ─── SESSIONS BY USER ID ──────────────────────────────────────────────────────
app.get("/sessions/user/:user_id", requireAuth, async (req, res) => {
  // Enforce that users can only access their own sessions
  if (req.params.user_id !== req.user.id) {
    return res.status(403).json({ success: false, error: "Forbidden" });
  }
  const { data, error } = await supabase
    .from("sessions")
    .select("id, title, program, voice, background, created_at")
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false })
    .limit(10);
  if (error) return res.status(500).json({ success: false, error: error.message });
  res.json({ success: true, sessions: data || [] });
});

// ─── STRIPE WEBHOOK ──────────────────────────────────────────────────────────
app.post("/webhook/stripe", async (req, res) => {
  const sig = req.headers["stripe-signature"];
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return res.status(500).json({ error: "Webhook secret not configured" });

  let event;
  try {
    event = stripeClient.webhooks.constructEvent(req.body, sig, secret);
  } catch (err) {
    console.error(`[stripe-webhook] signature error: ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Respond to Stripe immediately — their timeout is 30s and Render cold starts
  // can exceed that. All processing happens asynchronously after the 200 is sent.
  console.log(`[stripe-webhook] received id=${event.id} type=${event.type}`);
  res.json({ received: true });

  setImmediate(async () => {
  const _webhookStart = Date.now();
  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object;
        const email = session.customer_email || session.metadata?.email;
        const plan  = session.metadata?.plan;

        // White label checkout
        if (session.metadata?.type === "whitelabel" && session.metadata?.wl_id) {
          await supabase.from("white_label_accounts").update({
            active: true,
            stripe_customer_id:     session.customer     || null,
            stripe_subscription_id: session.subscription || null,
          }).eq("id", session.metadata.wl_id);
          break;
        }

        // Regular user subscription
        if (email && plan) {
          await supabase.from("user_profiles").upsert({
            email,
            is_subscriber: true,
            plan,
            stripe_customer_id:      session.customer      || null,
            stripe_subscription_id:  session.subscription  || null,
            subscription_status:     "active",
          }, { onConflict: "email" });
        }

        // Process referral reward for this new subscriber
        if (email) {
          try {
            const { data: prof } = await supabase.from("user_profiles")
              .select("user_id").eq("email", email).single();
            if (prof?.user_id) {
              const { data: ref } = await supabase.from("referrals")
                .select("*").eq("referred_user_id", prof.user_id).eq("status", "pending").single();
              if (ref) await processReferralReward(ref);
            }
          } catch {}
        }

        // PostHog: track trial-to-paid conversion server-side
        try {
          const { trackEvent } = require("./posthog");
          const userId = session.client_reference_id || session.customer_email || "unknown";
          await trackEvent(userId, "upgrade_completed", {
            plan:     plan || "unknown",
            price:    (session.amount_total || 0) / 100,
            currency: session.currency,
            source:   "stripe_webhook",
          });
        } catch {}

        break;
      }

      case "customer.subscription.deleted": {
        const sub = event.data.object;
        await supabase.from("user_profiles")
          .update({ plan: null, is_subscriber: false, subscription_status: "cancelled", stripe_subscription_id: null })
          .eq("stripe_customer_id", sub.customer);
        break;
      }

      case "customer.subscription.updated": {
        const sub = event.data.object;
        const priceId = sub.items?.data[0]?.price?.id;
        // Both billing intervals map to the same entitlement tier — annual vs monthly
        // only changes cadence/amount, not what the subscriber is entitled to. Must
        // include the annual IDs here or an annual subscriber's plan silently fails to
        // update on every subscription.updated event (renewal, tier change, etc.) since
        // this map previously only recognized the three monthly price IDs.
        const priceMap = {
          [process.env.STRIPE_PRICE_PREMIUM]: "premium",
          [process.env.STRIPE_PRICE_PRO]:     "pro",
          [STRIPE_PRICE_PREMIUM_ANNUAL]:      "premium",
          [STRIPE_PRICE_PRO_ANNUAL]:          "pro",
        };
        const newPlan = priceMap[priceId];
        const periodEnd = sub.current_period_end
          ? new Date(sub.current_period_end * 1000).toISOString()
          : null;
        await supabase.from("user_profiles")
          .update({
            ...(newPlan ? { plan: newPlan } : {}),
            subscription_status: sub.status,
            current_period_end:  periodEnd,
          })
          .eq("stripe_subscription_id", sub.id);
        break;
      }

      case "invoice.payment_failed": {
        const invoice = event.data.object;
        const { data: profile } = await supabase.from("user_profiles")
          .select("email")
          .eq("stripe_customer_id", invoice.customer)
          .single();
        if (profile?.email) {
          await supabase.from("user_profiles")
            .update({ subscription_status: "past_due" })
            .eq("stripe_customer_id", invoice.customer);
          const resend = getResendClient();
          if (resend) {
            resend.emails.send({
              from: FROM,
              to: profile.email,
              subject: "Your Mind Tranceform payment failed",
              html: emailWrap(
                h("Payment failed") +
                p("We weren't able to process your Mind Tranceform payment. Please update your payment method to keep access to your sessions.") +
                cta("Update Payment Method →", APP_URL)
              ),
            }).catch(console.error);
          }
        }
        break;
      }
    }
  } catch (err) {
    console.error(`[stripe-webhook] handler error type=${event.type}: ${err.message}`);
  }
  console.log(`[stripe-webhook] processed type=${event.type} in ${Date.now() - _webhookStart}ms`);
  }); // end setImmediate
});

// ─── CANCEL SUBSCRIPTION ─────────────────────────────────────────────────────
app.post("/cancel-subscription", requireAuth, async (req, res) => {
  try {
    const { data: profile } = await supabase.from("user_profiles")
      .select("stripe_subscription_id")
      .eq("user_id", req.user.id)
      .single();
    if (!profile?.stripe_subscription_id) {
      return res.status(400).json({ success: false, error: "No active subscription found." });
    }
    await stripeClient.subscriptions.update(profile.stripe_subscription_id, {
      cancel_at_period_end: true,
    });
    await supabase.from("user_profiles")
      .update({ subscription_status: "cancelling" })
      .eq("user_id", req.user.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── SUBSCRIPTION STATUS ──────────────────────────────────────────────────────
app.get("/subscription-status", requireAuth, async (req, res) => {
  try {
    const { data: profile } = await supabase.from("user_profiles")
      .select("plan, subscription_status, current_period_end, stripe_subscription_id, email")
      .eq("user_id", req.user.id)
      .single();
    if (!profile) return res.json({ success: true, plan: null, status: "free", nextBillingDate: null });

    let nextBillingDate = profile.current_period_end || null;
    let resolvedStatus  = profile.subscription_status || "active";

    if (profile.stripe_subscription_id) {
      try {
        const sub = await stripeClient.subscriptions.retrieve(profile.stripe_subscription_id);
        nextBillingDate = new Date(sub.current_period_end * 1000).toISOString();
        // cancel_at_period_end means the sub is still "active" in Stripe but
        // will not renew — we surface this as "cancelling" so the UI shows correctly
        resolvedStatus = sub.cancel_at_period_end ? "cancelling" : sub.status;
        await supabase.from("user_profiles")
          .update({ subscription_status: resolvedStatus, current_period_end: nextBillingDate })
          .eq("user_id", req.user.id);
      } catch {}
    }

    res.json({
      success: true,
      plan:           profile.plan || null,
      status:         resolvedStatus,
      nextBillingDate,
      email:          profile.email || req.user.email,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── PILOT COHORTS ───────────────────────────────────────────────────────────
// Sponsor pilots (migrations/011_pilot_cohorts.sql). Redeeming a code tags the
// account to the cohort — which is what scopes GET /admin/reporting/metrics?cohort=
// — and writes a comped Pro grant from the cohort's access_days/device_cap.

async function countPilotSeatsUsed(cohortId) {
  const { count, error } = await supabase
    .from("user_profiles")
    .select("user_id", { count: "exact", head: true })
    .eq("pilot_cohort_id", cohortId);
  if (error) throw error;
  return count || 0;
}

// POST /pilot/redeem { code } — returns the same plan status as /auth/verify.
app.post("/pilot/redeem", pilotRedeemIpLimiter, requireAuth, pilotRedeemLimiter, async (req, res) => {
  if (!req.user.email) {
    return res.status(403).json({ success: false, error: "account_required", message: "Create an account to redeem a pilot code." });
  }
  const code = normalizePilotCode(req.body?.code);
  try {
    const { data: profile, error: profErr } = await supabase
      .from("user_profiles")
      .select(`user_id, pilot_cohort_id, creator_access_notes, ${PLAN_STATUS_COLUMNS}`)
      .eq("user_id", req.user.id)
      .maybeSingle();
    if (profErr) throw profErr;
    if (!profile) return res.status(404).json({ success: false, error: "no_profile", message: "Account not found." });

    let cohort = null;
    if (code) {
      const { data, error } = await supabase.from("pilot_cohorts").select("*").eq("code", code).maybeSingle();
      if (error) throw error;
      cohort = data;
    }
    const seatsUsed = cohort ? await countPilotSeatsUsed(cohort.id) : 0;
    const verdict = evaluatePilotRedemption({ cohort, seatsUsed, profile });
    if (!verdict.ok) {
      return res.status(verdict.status).json({ success: false, error: verdict.error, message: verdict.message });
    }

    const grant = buildCreatorGrant({
      tier: "pro",
      days: cohort.access_days,
      deviceCap: cohort.device_cap,
      notes: `pilot:${cohort.code}`,
    });
    // .is(null) guard: a double-submit can't tag the same account twice.
    const { data: updated, error: updErr } = await supabase
      .from("user_profiles")
      .update({ pilot_cohort_id: cohort.id, ...grant })
      .eq("user_id", req.user.id)
      .is("pilot_cohort_id", null)
      .select(PLAN_STATUS_COLUMNS)
      .maybeSingle();
    if (updErr) throw updErr;
    if (!updated) {
      return res.status(409).json({ success: false, error: "already_in_cohort", message: "Your account is already part of a pilot program." });
    }

    // The seat check above isn't atomic. If concurrent redemptions raced past
    // the last seat, back this one out (restoring the prior grant exactly).
    if (await countPilotSeatsUsed(cohort.id) > cohort.seat_limit) {
      await supabase.from("user_profiles").update({
        pilot_cohort_id:           null,
        creator_access_tier:       profile.creator_access_tier,
        creator_access_active:     profile.creator_access_active,
        creator_access_granted_at: profile.creator_access_granted_at,
        creator_access_expires_at: profile.creator_access_expires_at,
        creator_access_device_cap: profile.creator_access_device_cap,
        creator_access_notes:      profile.creator_access_notes,
      }).eq("user_id", req.user.id);
      return res.status(409).json({ success: false, error: "full", message: "All seats for this pilot have been claimed." });
    }

    await appendAuditLog(supabase, "pilot_code_redeemed", req.user.email, req.user.id, req.user.email, {
      cohort_code: cohort.code,
      expires_at:  grant.creator_access_expires_at,
      device_cap:  grant.creator_access_device_cap,
    }).catch((e) => console.error("[pilot/redeem] audit_log:", e.message));

    res.json({ ...buildPlanStatus(req.user, updated), pilot: { code: cohort.code, name: cohort.name } });
  } catch (err) {
    console.error("[pilot/redeem] error:", err.message);
    res.status(500).json({ success: false, error: "server_error", message: "Something went wrong. Please try again." });
  }
});

// ─── REFERRALS ───────────────────────────────────────────────────────────────

async function processReferralReward(referral) {
  await supabase.from("referrals").update({
    status: "rewarded",
    reward_type: "free_month",
    completed_at: new Date().toISOString(),
  }).eq("id", referral.id);

  const { data: referrerProfile } = await supabase.from("user_profiles")
    .select("referral_months_earned, email")
    .eq("user_id", referral.referrer_user_id)
    .single();

  if (!referrerProfile) return;

  await supabase.from("user_profiles")
    .update({ referral_months_earned: (referrerProfile.referral_months_earned || 0) + 1 })
    .eq("user_id", referral.referrer_user_id);

  const resend = getResendClient();
  if (!resend) return;

  if (referrerProfile.email) {
    resend.emails.send({
      from: FROM,
      to: referrerProfile.email,
      subject: "Your friend just joined Mind Tranceform — you earned 1 free month",
      html: emailWrap(
        h("You earned 1 free month of Premium ✦") +
        p("Your referral just subscribed to Mind Tranceform. As a thank you, you've earned 1 free month of Premium added to your account.") +
        p("We'll apply it to your next billing cycle. Keep sharing — every friend who joins earns you another free month.") +
        cta("View Your Account →", APP_URL)
      ),
    }).catch(console.error);
  }

  if (referral.referred_email) {
    resend.emails.send({
      from: FROM,
      to: referral.referred_email,
      subject: "Welcome to Mind Tranceform — your first month is 10% off",
      html: emailWrap(
        h("You've got a special offer") +
        p("A friend referred you to Mind Tranceform. As a thank you, your first month is 10% off — we'll apply the discount automatically.") +
        p("Enjoy your personalized sessions.") +
        cta("Start My Session ✦", APP_URL)
      ),
    }).catch(console.error);
  }
}

// GET /referral/code/:user_id — get or generate referral code + stats
app.get("/referral/code/:user_id", requireAuth, async (req, res) => {
  if (req.params.user_id !== req.user.id) return res.status(403).json({ success: false, error: "Forbidden" });
  try {
    const { data: profile } = await supabase.from("user_profiles")
      .select("referral_code, email").eq("user_id", req.user.id).single();

    if (!profile) return res.status(404).json({ success: false, error: "Profile not found." });

    let code = profile.referral_code;
    if (!code) {
      code = req.user.id.replace(/-/g, "").slice(0, 10).toUpperCase();
      await supabase.from("user_profiles").update({ referral_code: code }).eq("user_id", req.user.id);
    }

    const { data: referrals } = await supabase.from("referrals")
      .select("status").eq("referrer_user_id", req.user.id);

    const total       = referrals?.length || 0;
    const joined      = referrals?.filter(r => r.status === "completed" || r.status === "rewarded").length || 0;
    const monthsEarned = referrals?.filter(r => r.status === "rewarded").length || 0;

    res.json({ success: true, code, total, joined, monthsEarned });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /referral/track — record a referral when someone signs up via a ref link
app.post("/referral/track", requireAuth, async (req, res) => {
  const { referral_code } = req.body;
  const referred_user_id  = req.user.id;
  const referred_email    = req.user.email || null;

  if (!referral_code) return res.status(400).json({ success: false, error: "referral_code required." });
  try {
    const { data: referrer } = await supabase.from("user_profiles")
      .select("user_id, email").eq("referral_code", referral_code).single();

    if (!referrer) return res.status(404).json({ success: false, error: "Invalid referral code." });
    if (referrer.user_id === referred_user_id) return res.status(400).json({ success: false, error: "Cannot refer yourself." });

    const { data: existing } = await supabase.from("referrals")
      .select("id").eq("referred_user_id", referred_user_id).limit(1);
    if (existing?.length) return res.json({ success: true, already_tracked: true });

    await supabase.from("referrals").insert({
      referrer_email:   referrer.email,
      referrer_user_id: referrer.user_id,
      referred_email,
      referred_user_id,
      status: "pending",
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /referral/reward — manually trigger referral reward (backup to webhook)
app.post("/referral/reward", requireAuth, async (req, res) => {
  try {
    const { data: referral } = await supabase.from("referrals")
      .select("*").eq("referred_user_id", req.user.id).eq("status", "pending").single();
    if (!referral) return res.json({ success: true, no_referral: true });
    await processReferralReward(referral);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── WHITE LABEL ─────────────────────────────────────────────────────────────

// GET /whitelabel/admin — must be before /:id or Express matches "admin" as an id
app.get("/whitelabel/admin", requireAuth, async (req, res) => {
  const email = req.user.email;
  if (!email) return res.status(400).json({ success: false, error: "Authenticated email required." });
  try {
    const { data: account, error } = await supabase.from("white_label_accounts")
      .select("*")
      .eq("owner_email", email)
      .single();
    if (error || !account) return res.status(404).json({ success: false, error: "No white label account found." });

    res.json({ success: true, account, session_count: 0 });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /whitelabel/domain/:domain — must be before /:id
app.get("/whitelabel/domain/:domain", async (req, res) => {
  try {
    const { data, error } = await supabase.from("white_label_accounts")
      .select("id, brand_name, brand_color, brand_logo_url, plan, active")
      .eq("custom_domain", req.params.domain)
      .eq("active", true)
      .single();
    if (error || !data) return res.status(404).json({ success: false, error: "Not found." });
    res.json({ success: true, account: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/whitelabel/:id", async (req, res) => {
  try {
    const { data, error } = await supabase.from("white_label_accounts")
      .select("id, brand_name, brand_color, brand_logo_url, custom_domain, plan, active")
      .eq("id", req.params.id)
      .single();
    if (error || !data) return res.status(404).json({ success: false, error: "White label account not found." });
    res.json({ success: true, account: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put("/whitelabel/:id", requireAuth, async (req, res) => {
  const email = req.user.email;
  const { brand_name, brand_color, brand_logo_url, custom_domain } = req.body;
  try {
    const { data: existing } = await supabase.from("white_label_accounts")
      .select("id")
      .eq("id", req.params.id)
      .eq("owner_email", email)
      .single();
    if (!existing) return res.status(403).json({ success: false, error: "Not authorized." });

    const updates = {};
    if (brand_name     !== undefined) updates.brand_name     = brand_name;
    if (brand_color    !== undefined) updates.brand_color    = brand_color;
    if (brand_logo_url !== undefined) updates.brand_logo_url = brand_logo_url;
    if (custom_domain  !== undefined) updates.custom_domain  = custom_domain;

    const { data, error } = await supabase.from("white_label_accounts")
      .update(updates).eq("id", req.params.id).select().single();
    if (error) throw new Error(error.message);
    res.json({ success: true, account: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/whitelabel/register", async (req, res) => {
  const { brand_name, brand_color, brand_logo_url, custom_domain, plan, email } = req.body;
  if (!brand_name || !plan || !email) {
    return res.status(400).json({ success: false, error: "brand_name, plan, and email are required." });
  }
  const priceMap = {
    basic:        process.env.WL_PRICE_BASIC,
    professional: process.env.WL_PRICE_PROFESSIONAL,
    enterprise:   process.env.WL_PRICE_ENTERPRISE,
  };
  const priceId = priceMap[plan];
  if (!priceId) return res.status(400).json({ success: false, error: "Invalid plan or pricing not configured." });

  try {
    const { data: account, error } = await supabase.from("white_label_accounts").insert({
      owner_email:    email,
      brand_name,
      brand_color:    brand_color    || "#a8d8c8",
      brand_logo_url: brand_logo_url || null,
      custom_domain:  custom_domain  || null,
      plan,
      active: false,
    }).select().single();
    if (error) throw new Error(error.message);

    const session = await stripeClient.checkout.sessions.create({
      payment_method_types: ["card"],
      mode: "subscription",
      customer_email: email,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${APP_URL}/whitelabel?registered=true&wl_id=${account.id}`,
      cancel_url:  `${APP_URL}/whitelabel`,
      metadata: { type: "whitelabel", wl_id: account.id, plan },
    });

    res.json({ success: true, checkoutUrl: session.url, wl_id: account.id });
  } catch (err) {
    console.error("WL register error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/corporate-inquiry", async (req, res) => {
  const { name, email, company, role, teamSize, useCase, timeline, message } = req.body;
  if (!name || !email || !company) {
    return res.status(400).json({ success: false, error: "Name, email, and company are required." });
  }
  const resend = getResendClient();
  if (!resend) return res.status(500).json({ success: false, error: "Email service unavailable." });
  try {
    await resend.emails.send({
      from: FROM,
      to: "support@mindtranceformapp.com",
      subject: `Corporate inquiry — ${company} (${name})`,
      html: emailWrap(
        h(`Corporate Inquiry: ${company}`) +
        p(`<strong style="color:#e8e6f0;">Name:</strong> ${name}`) +
        p(`<strong style="color:#e8e6f0;">Email:</strong> ${email}`) +
        p(`<strong style="color:#e8e6f0;">Company:</strong> ${company}`) +
        (role     ? p(`<strong style="color:#e8e6f0;">Role:</strong> ${role}`)                    : "") +
        (teamSize ? p(`<strong style="color:#e8e6f0;">Team size:</strong> ${teamSize}`)            : "") +
        (useCase  ? p(`<strong style="color:#e8e6f0;">Use case:</strong> ${useCase}`)             : "") +
        (timeline ? p(`<strong style="color:#e8e6f0;">Timeline:</strong> ${timeline}`)            : "") +
        (message  ? p(`<strong style="color:#e8e6f0;">Message:</strong><br>${message}`)           : "")
      ),
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── TESTIMONIALS (removed — table never created; re-add when real data exists) ──

// Shows what the server takes as the caller's IP, to confirm TRUST_PROXY_HOPS
// on Render: `ip` should be your own public IP, not a Render/Cloudflare address.
app.get("/admin/client-ip", requireAdmin, (req, res) => {
  res.json({ ip: req.ip, ips: req.ips, trust_proxy_hops: app.get("trust proxy") });
});

app.post("/admin/grant-access", requireAdmin, async (req, res) => {
  const { email, plan } = req.body;
  if (!email || !plan) {
    return res.status(400).json({ success: false, error: "email and plan are required" });
  }
  const { error } = await supabase.from("user_profiles").update({
    plan,
    is_subscriber: true,
    subscription_status: "active",
  }).eq("email", email);
  if (error) return res.status(500).json({ success: false, error: error.message });
  res.json({ success: true, message: `Granted ${plan} access to ${email}` });
});

// ─── CONTENT CALENDAR ADMIN ──────────────────────────────────────────────────
app.get("/admin/content", requireAdmin, async (req, res) => {
  const { type, status, limit = 100 } = req.query;
  console.log(`[admin/content] GET type=${type||"all"} status=${status||"all"} limit=${limit}`);
  let q = supabase.from("content_calendar").select("*").order("generated_at", { ascending: false }).limit(Number(limit));
  if (type)   q = q.eq("type", type);
  if (status) q = q.eq("status", status);
  const { data, error } = await q;
  if (error) {
    console.error("[admin/content] Supabase query error:", error.message, error.code);
    return res.status(500).json({ success: false, error: error.message });
  }
  console.log(`[admin/content] returning ${(data||[]).length} items`);
  res.json({ success: true, items: data || [] });
});

app.put("/admin/content/:id/status", requireAdmin, async (req, res) => {
  const { status } = req.body;
  const validStatuses = ["draft", "approved", "posted"];
  if (!validStatuses.includes(status)) return res.status(400).json({ success: false, error: "Invalid status" });
  const update = { status };
  if (status === "posted") update.posted_at = new Date().toISOString();
  const { error } = await supabase.from("content_calendar").update(update).eq("id", req.params.id);
  if (error) return res.status(500).json({ success: false, error: error.message });
  res.json({ success: true });
});

// ─── BLOG ────────────────────────────────────────────────────────────────────
app.get("/blog/posts", async (req, res) => {
  const { data, error } = await supabase
    .from("blog_posts")
    .select("id, title, slug, excerpt, topic, published_at, created_at")
    .eq("status", "published")
    .order("published_at", { ascending: false })
    .limit(20);
  if (error) return res.status(500).json({ success: false, error: error.message });
  res.json({ success: true, posts: data || [] });
});

app.get("/blog/posts/:slug", async (req, res) => {
  const { data, error } = await supabase
    .from("blog_posts")
    .select("*")
    .eq("slug", req.params.slug)
    .eq("status", "published")
    .single();
  if (error || !data) return res.status(404).json({ success: false, error: "Post not found" });
  res.json({ success: true, post: data });
});

// One-time cleanup: delete AI-generated drafts that were produced by the
// now-disabled content cron jobs. Also backfills source='auto' if the column
// has been added via migrations/add-source-column.sql.
app.post("/admin/cleanup-drafts", requireAdmin, async (req, res) => {
  const counts = {};
  const errors = [];

  async function del(label, filters) {
    try {
      let countQ = supabase.from("content_calendar").select("id", { count: "exact", head: true });
      for (const [k, v] of Object.entries(filters)) countQ = countQ.eq(k, v);
      const { count } = await countQ;
      if (!count) { counts[label] = 0; return; }
      let delQ = supabase.from("content_calendar").delete();
      for (const [k, v] of Object.entries(filters)) delQ = delQ.eq(k, v);
      const { error } = await delQ;
      if (error) { errors.push(`${label}: ${error.message}`); return; }
      counts[label] = count;
    } catch (e) { errors.push(`${label}: ${e.message}`); }
  }

  await del("reddit",         { type: "reddit" });
  await del("reddit_reply",   { type: "reddit_reply", status: "draft" });
  await del("twitter_draft",  { type: "twitter",       status: "draft" });
  await del("twitter_reply",  { type: "twitter_reply", status: "draft" });
  await del("tiktok_draft",   { type: "tiktok",        status: "draft" });

  // Verify zeros
  const { count: redditLeft }  = await supabase.from("content_calendar").select("id", { count: "exact", head: true }).eq("type", "reddit");
  const { count: twitterLeft } = await supabase.from("content_calendar").select("id", { count: "exact", head: true }).eq("type", "twitter").eq("status", "draft");
  const { count: tiktokLeft }  = await supabase.from("content_calendar").select("id", { count: "exact", head: true }).eq("type", "tiktok").eq("status", "draft");
  const { count: totalLeft }   = await supabase.from("content_calendar").select("id", { count: "exact", head: true });

  // Backfill source column if it exists
  let backfill = "skipped — source column not yet added (apply migrations/add-source-column.sql first)";
  try {
    const { error: bErr } = await supabase.from("content_calendar").update({ source: "auto" }).is("source", null);
    if (!bErr) backfill = "complete";
    else if (bErr.message.includes("source")) backfill = "skipped — column not yet added";
    else backfill = `error: ${bErr.message}`;
  } catch {}

  const totalDeleted = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log("[admin/cleanup-drafts] deleted:", counts, "remaining:", { redditLeft, twitterLeft, tiktokLeft, totalLeft });

  res.json({
    success: errors.length === 0,
    deleted: { ...counts, total: totalDeleted },
    remaining: { reddit: redditLeft, twitter_draft: twitterLeft, tiktok_draft: tiktokLeft, total: totalLeft },
    verification: { reddit_zero: redditLeft === 0, twitter_draft_zero: twitterLeft === 0, tiktok_draft_zero: tiktokLeft === 0 },
    source_backfill: backfill,
    errors,
  });
});

// Send a test drip email (bypasses dedup log — admin pipeline verification only)
app.post("/admin/test-email", requireAdmin, async (req, res) => {
  const { to, day = 0 } = req.body || {};
  if (!to) return res.status(400).json({ success: false, error: "to is required" });
  const resendClient = getResendClient();
  if (!resendClient) return res.status(500).json({ success: false, error: "RESEND_API_KEY not set" });
  try {
    let subject, html;
    if (Number(day) === 0) {
      subject = "[TEST] Your free session is ready — create it now";
      html = emailWrap(
        h("Welcome to Mind Tranceform") +
        p("This is a test of the Day 0 welcome email. The email pipeline is working correctly.") +
        cta("Create My Session ✦", APP_URL)
      );
    } else {
      subject = `[TEST] Day ${day} drip email`;
      html = emailWrap(
        h(`Day ${day} Drip — Pipeline Test`) +
        p(`This is a test of the Day ${day} sequence email. The email pipeline is working correctly.`)
      );
    }
    const result = await resendClient.emails.send({ from: FROM, to, subject, html });
    console.log(`[admin/test-email] sent day=${day} to=${to} id=${result?.data?.id}`);
    res.json({ success: true, to, day, id: result?.data?.id });
  } catch (err) {
    console.error("[admin/test-email] failed:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/admin/blog/generate", requireAdmin, async (req, res) => {
  try {
    const result = await require("./contentEngine").generateBlogPost();
    if (!result) return res.status(500).json({ success: false, error: "Generation failed" });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put("/admin/blog/:id/publish", requireAdmin, async (req, res) => {
  const { error } = await supabase
    .from("blog_posts")
    .update({ status: "published", published_at: new Date().toISOString() })
    .eq("id", req.params.id);
  if (error) return res.status(500).json({ success: false, error: error.message });
  res.json({ success: true });
});

app.get("/admin/blog", requireAdmin, async (_req, res) => {
  const { data, error } = await supabase
    .from("blog_posts")
    .select("id, title, slug, topic, status, created_at, published_at")
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message });
  res.json({ success: true, posts: data || [] });
});

// ─── CONTENT CRON ENDPOINTS ──────────────────────────────────────────────────
function verifyCron(req, res) {
  if (req.headers["x-cron-secret"] !== process.env.CRON_SECRET) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

// DISABLED 2026-04-27 — Reddit post generator, TikTok scripts, Twitter posts,
// and email subject line generation were producing brand-damaging AI-shill
// content. Functions remain in contentEngine.js for potential future reuse.
app.post("/cron/daily-content", (req, res) => {
  if (!verifyCron(req, res)) return;
  console.warn("[cron/daily-content] DISABLED — auto-content generation is off");
  res.status(410).json({ success: false, disabled: true, reason: "auto-content generation disabled" });
});

// DISABLED 2026-04-27 — Reddit outreach bot and Twitter engagement reply
// finder. Functions remain in contentEngine.js for potential future reuse.
app.post("/cron/daily-outreach", (req, res) => {
  if (!verifyCron(req, res)) return;
  console.warn("[cron/daily-outreach] DISABLED — outreach bots are off");
  res.status(410).json({ success: false, disabled: true, reason: "outreach bots disabled" });
});

// DISABLED 2026-04-27 — SEO blog post auto-generator.
// Function remains in contentEngine.js for potential future reuse.
app.post("/cron/weekly-content", (req, res) => {
  if (!verifyCron(req, res)) return;
  console.warn("[cron/weekly-content] DISABLED — blog auto-generation is off");
  res.status(410).json({ success: false, disabled: true, reason: "blog auto-generation disabled" });
});

// ─── CONTENT POSTS: approval-gated auto-posting (trance-ads/ pipeline) ───────
// See migrations/005_content_posts.sql and contentPosting.js. /content/queue
// reuses the same x-cron-secret trust model as the /cron/* endpoints above —
// it's called by the trance-ads pipeline (a trusted internal caller), not by
// a browser. The two GET endpoints below have no login: the token in the URL
// (clicked from the approval email) is the auth, and is effectively
// single-use since status moves off "pending" on first successful click.

app.post("/content/queue", async (req, res) => {
  if (!verifyCron(req, res)) return;
  try {
    const result = await queueContentPost(req.body || {});
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[content/queue]", err.message);
    res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

// Picks up rows approved with a future scheduled_for once that time has
// actually arrived (non-native-schedule platforms only — YouTube posts
// immediately at approval time via its own native publishAt, see
// contentPosting.js). Same trust model as /content/queue and the other
// /cron/* endpoints — reuses verifyCron/CRON_SECRET rather than inventing a
// separate auth mechanism for this one.
app.post("/cron/run-scheduled-posts", async (req, res) => {
  if (!verifyCron(req, res)) return;
  try {
    const outcomes = await runScheduledPostsSweep();
    res.json({ success: true, checked: outcomes.length, outcomes });
  } catch (err) {
    console.error("[cron/run-scheduled-posts]", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/content/approve/:token", async (req, res) => {
  const outcome = await approveContentPost(req.params.token);
  if (!outcome.ok) {
    const title = outcome.reason === "not_found" ? "Link not found"
                : outcome.reason === "expired"   ? "Link expired"
                : "Already actioned";
    const line = outcome.reason === "already_actioned"
      ? `This video was already marked "${outcome.row.status}" — no change made.`
      : "This link is no longer valid. No video was posted.";
    return res.status(outcome.reason === "not_found" ? 404 : 410)
      .send(renderResultPage({ title, lines: [line], color: "#b91c1c" }));
  }
  const lines = Object.entries(outcome.result.results).map(([p, r]) => describeResult(p, r));
  if (!lines.length) lines.push("Approved. No platforms attempted yet (row left at \"approved\").");
  res.send(renderResultPage({ title: `Approved — ${outcome.row.script_slot}`, lines, color: "#15803d" }));
});

app.get("/content/reject/:token", async (req, res) => {
  const outcome = await rejectContentPost(req.params.token);
  if (!outcome.ok) {
    const title = outcome.reason === "not_found" ? "Link not found"
                : outcome.reason === "expired"   ? "Link expired"
                : "Already actioned";
    const line = outcome.reason === "already_actioned"
      ? `This video was already marked "${outcome.row.status}" — no change made.`
      : "This link is no longer valid.";
    return res.status(outcome.reason === "not_found" ? 404 : 410)
      .send(renderResultPage({ title, lines: [line], color: "#b91c1c" }));
  }
  res.send(renderResultPage({ title: `Rejected — ${outcome.row.script_slot}`, lines: ["Nothing was posted."], color: "#374151" }));
});

// ─── INSTAGRAM OAUTH SETUP (one-time, not part of the posting pipeline) ──────
// Meta redirects here after Mark authorizes via Instagram Business Login.
// See instagramAuth.js.
app.get("/auth/instagram/callback", handleInstagramCallback);
app.post("/auth/instagram/deauthorize", express.urlencoded({ extended: false }), handleDeauthorize);
app.get("/auth/instagram/data-deletion", handleDataDeletionInstructions);
app.get("/auth/facebook/callback", handleFacebookCallback);
// Not requireAdmin-gated — see the comment on handleTikTokStart in
// tiktokAuth.js for why header-based admin auth can't wrap a browser
// redirect flow, and what actually limits exposure here.
app.get("/auth/tiktok/start", handleTikTokStart);
app.get("/auth/tiktok/callback", handleTikTokCallback);
app.get("/content/tiktok-status", requireAdmin, handleTikTokStatus);

// Meta's webhook verification handshake: GET with hub.mode/hub.challenge/
// hub.verify_token — must echo back hub.challenge as plain text, and only
// if the token matches META_WEBHOOK_VERIFY_TOKEN (Render env var, value
// chosen by Mark, entered into the same field in the Meta app dashboard).
// Not used for any actual event processing yet — this app only publishes to
// Instagram/Facebook, it doesn't currently consume webhook events. The POST
// handler below just acknowledges so Meta's setup wizard doesn't error.
app.get("/webhook/instagram", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === process.env.META_WEBHOOK_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});
app.post("/webhook/instagram", express.json(), (_req, res) => {
  res.sendStatus(200);
});

// ─── RESEND WEBHOOK (email open/click tracking) ───────────────────────────────
app.post("/webhook/resend", express.json(), async (req, res) => {
  try {
    const { type, data } = req.body || {};
    if (!type || !data) return res.json({ received: true });

    // type examples: "email.opened", "email.clicked", "email.bounced", "email.complained"
    const eventType = type.replace("email.", ""); // "opened", "clicked", etc.
    const resendId  = data.email_id || null;

    if (resendId) {
      await supabase.from("email_events").insert({
        event_type: eventType,
        resend_email_id: resendId,
        metadata: data,
      });
    }
    res.json({ received: true });
  } catch (err) {
    console.error("[webhook/resend]", err.message);
    res.json({ received: true }); // always 200 to Resend
  }
});

// ─── EAP AGGREGATE REPORT ────────────────────────────────────────────────────
// GET /admin/eap-report?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// Quarterly anonymised usage summary for EAP / veteran-org partners.
// No PII is returned — all output is aggregate counts and averages.
// Requires admin auth (x-admin-key header or admin JWT).
//
// Response shape:
//   period: { from, to }
//   activeUsers: number          — distinct users with ≥1 session in period
//   totalSessions: number
//   avgSessionsPerUser: number
//   sessionCheckinRate: number   — % of sessions that received a check-in
//   avgMoodRating: number|null   — mean check-in rating (1–5) across period
//   moodByWeek: [{ week, avgRating, checkinCount }]
//   streakBuckets: {             — % of active users whose current streak falls into each bucket
//     none: number,              — 0 days
//     short: number,             — 1–6 days
//     week: number,              — 7–13 days
//     fortnight: number,         — 14–29 days
//     month: number              — 30+ days
//   }
//   assessmentTrend: {           — users with ≥2 assessments in period
//     usersWithTwoOrMore: number,
//     avgFirstScore: number|null,
//     avgLastScore: number|null,
//     avgScoreDelta: number|null  — positive = improvement
//   }
app.get("/admin/eap-report", requireAdmin, async (req, res) => {
  const from = req.query.from || new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  const to   = req.query.to   || new Date().toISOString().slice(0, 10);
  const fromISO = from + "T00:00:00Z";
  const toISO   = to   + "T23:59:59Z";

  try {
    // ── Sessions in period ────────────────────────────────────────────────────
    const { data: sessions, error: sessErr } = await supabase
      .from("sessions")
      .select("id, user_id, created_at")
      .gte("created_at", fromISO)
      .lte("created_at", toISO);

    if (sessErr) throw sessErr;

    const sessionIds   = (sessions || []).map((s) => s.id);
    const userIds      = [...new Set((sessions || []).map((s) => s.user_id).filter(Boolean))];
    const totalSessions = sessions?.length || 0;
    const activeUsers   = userIds.length;

    // ── Check-ins for those sessions ─────────────────────────────────────────
    let checkins = [];
    if (sessionIds.length > 0) {
      const { data: ci } = await supabase
        .from("session_checkins")
        .select("session_id, rating, created_at")
        .in("session_id", sessionIds);
      checkins = ci || [];
    }

    const sessionCheckinRate = totalSessions > 0
      ? Math.round((checkins.length / totalSessions) * 1000) / 10   // one decimal %
      : 0;

    const avgMoodRating = checkins.length > 0
      ? Math.round((checkins.reduce((s, c) => s + c.rating, 0) / checkins.length) * 100) / 100
      : null;

    // Weekly mood buckets (ISO week start = Monday)
    const weekMap = new Map();
    for (const c of checkins) {
      const d = new Date(c.created_at);
      const day = d.getUTCDay(); // 0=Sun
      const mondayOffset = (day === 0 ? -6 : 1 - day);
      const monday = new Date(d);
      monday.setUTCDate(d.getUTCDate() + mondayOffset);
      const week = monday.toISOString().slice(0, 10);
      if (!weekMap.has(week)) weekMap.set(week, { sum: 0, count: 0 });
      weekMap.get(week).sum   += c.rating;
      weekMap.get(week).count += 1;
    }
    const moodByWeek = Array.from(weekMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([week, { sum, count }]) => ({
        week,
        avgRating: Math.round((sum / count) * 100) / 100,
        checkinCount: count,
      }));

    // ── Current-streak buckets for active users ───────────────────────────────
    // Fetch all historical sessions for each active user to compute current streak.
    // Done in one query to avoid N+1.
    let allUserSessions = [];
    if (userIds.length > 0) {
      const { data: aus } = await supabase
        .from("sessions")
        .select("user_id, created_at")
        .in("user_id", userIds);
      allUserSessions = aus || [];
    }

    const sessionsByUser = new Map();
    for (const s of allUserSessions) {
      if (!s.user_id) continue;
      if (!sessionsByUser.has(s.user_id)) sessionsByUser.set(s.user_id, []);
      sessionsByUser.get(s.user_id).push(s.created_at);
    }

    const streakBuckets = { none: 0, short: 0, week: 0, fortnight: 0, month: 0 };
    for (const uid of userIds) {
      const ts = sessionsByUser.get(uid) || [];
      const { currentStreak } = computeStreaks(ts, "UTC");
      if (currentStreak === 0)      streakBuckets.none++;
      else if (currentStreak < 7)   streakBuckets.short++;
      else if (currentStreak < 14)  streakBuckets.week++;
      else if (currentStreak < 30)  streakBuckets.fortnight++;
      else                          streakBuckets.month++;
    }
    // Convert to percentages (one decimal)
    const streakPct = {};
    for (const [k, v] of Object.entries(streakBuckets)) {
      streakPct[k] = activeUsers > 0 ? Math.round((v / activeUsers) * 1000) / 10 : 0;
    }

    // ── Self-assessment score delta ───────────────────────────────────────────
    let assessmentTrend = { usersWithTwoOrMore: 0, avgFirstScore: null, avgLastScore: null, avgScoreDelta: null };
    if (userIds.length > 0) {
      const { data: assmts } = await supabase
        .from("self_assessments")
        .select("user_id, score, taken_at")
        .in("user_id", userIds)
        .gte("taken_at", fromISO)
        .lte("taken_at", toISO)
        .order("taken_at", { ascending: true });

      if (assmts?.length) {
        const byUser = new Map();
        for (const a of assmts) {
          if (!byUser.has(a.user_id)) byUser.set(a.user_id, []);
          byUser.get(a.user_id).push(a.score);
        }
        const eligible = [...byUser.values()].filter((scores) => scores.length >= 2);
        if (eligible.length > 0) {
          const firstScores = eligible.map((s) => s[0]);
          const lastScores  = eligible.map((s) => s[s.length - 1]);
          const avgFirst = firstScores.reduce((s, v) => s + v, 0) / eligible.length;
          const avgLast  = lastScores.reduce((s, v) => s + v, 0)  / eligible.length;
          assessmentTrend = {
            usersWithTwoOrMore: eligible.length,
            avgFirstScore: Math.round(avgFirst * 100) / 100,
            avgLastScore:  Math.round(avgLast  * 100) / 100,
            avgScoreDelta: Math.round((avgLast - avgFirst) * 100) / 100,
          };
        }
      }
    }

    res.json({
      success: true,
      period: { from, to },
      activeUsers,
      totalSessions,
      avgSessionsPerUser: activeUsers > 0 ? Math.round((totalSessions / activeUsers) * 100) / 100 : 0,
      sessionCheckinRate,
      avgMoodRating,
      moodByWeek,
      streakBuckets: streakPct,
      assessmentTrend,
    });
  } catch (err) {
    console.error("[eap-report] error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── TRACKING, GOALS & SELF-ASSESSMENT ───────────────────────────────────────
// All endpoints here are:
//   - requireAuth — no anonymous access
//   - guest-blocked — !req.user.email returns 403 immediately
//   - additive only — do not touch onboarding, paywall, or tier gating

// POST /sessions/:id/checkin
// Optional 1-tap mood rating (1–5) immediately after a session.
// Skipping means the client simply does not call this endpoint.
// Upserts on session_id so a double-tap doesn't create duplicate rows.
app.post("/sessions/:id/checkin", requireAuth, async (req, res) => {
  if (!req.user.email) {
    return res.status(403).json({ error: "not_available", message: "Progress tracking is not available for guest sessions." });
  }

  const rating = Number(req.body?.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "invalid_rating", message: "rating must be an integer between 1 and 5." });
  }

  const sessionId = req.params.id;

  // Confirm the session belongs to this user before writing
  const { data: session, error: sessErr } = await supabase
    .from("sessions")
    .select("id")
    .eq("id", sessionId)
    .eq("user_id", req.user.id)
    .single();

  if (sessErr || !session) {
    return res.status(404).json({ error: "session_not_found", message: "Session not found." });
  }

  const { error } = await supabase.from("session_checkins").upsert(
    { session_id: sessionId, user_id: req.user.id, rating },
    { onConflict: "session_id" }
  );

  if (error) {
    console.error("[checkin] upsert error:", error.message);
    return res.status(500).json({ error: "insert_failed", message: error.message });
  }
  res.json({ success: true });
});

// GET /progress
// Returns streak stats, heatmap, mood trend, and self-assessment trend.
// Read-only — built entirely from existing sessions + new session_checkins/self_assessments.
// Accepts optional ?tz=America/Chicago query param for local-timezone streak calculation.
app.get("/progress", requireAuth, async (req, res) => {
  if (!req.user.email) {
    return res.status(403).json({ error: "not_available", message: "Progress tracking is not available for guest sessions." });
  }

  const tz = req.query.tz || "UTC";

  const { data: sessions, error: sessErr } = await supabase
    .from("sessions")
    .select("id, created_at, program")
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false });

  if (sessErr) {
    console.error("[progress] sessions fetch:", sessErr.message);
    return res.status(500).json({ error: "fetch_failed", message: sessErr.message });
  }

  if (!sessions || sessions.length === 0) {
    return res.json({
      success: true,
      totalSessions: 0,
      currentStreak: 0,
      longestStreak: 0,
      heatmap: buildHeatmap([], tz, 90),
      moodTrend: [],
      selfAssessmentTrend: [],
      clinicalAssessmentTrend: { phq8: [], gad7: [] },
      goalLabel: null,
    });
  }

  const timestamps = sessions.map((s) => s.created_at);
  const { currentStreak, longestStreak } = computeStreaks(timestamps, tz);
  const heatmap = buildHeatmap(timestamps, tz, 90);

  const [{ data: checkins }, { data: assessments }, { data: profile }, { data: clinicalAssessments }] = await Promise.all([
    supabase
      .from("session_checkins")
      .select("rating, created_at")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: true }),
    supabase
      .from("self_assessments")
      .select("score, taken_at, assessment_type")
      .eq("user_id", req.user.id)
      .order("taken_at", { ascending: true }),
    supabase
      .from("user_profiles")
      .select("primary_goal_label")
      .eq("user_id", req.user.id)
      .single(),
    supabase
      .from("clinical_assessments")
      .select("instrument, total_score, severity_band, phq8_equivalent_score, taken_at")
      .eq("user_id", req.user.id)
      .order("taken_at", { ascending: true }),
  ]);

  // phq8 merges historical phq9 rows and new phq8 rows, scored on the
  // comparable phq8_equivalent_score (backfilled for phq9 rows in
  // migrations/008_phq8_conversion.sql) rather than raw total_score — a
  // trend chart spanning the 2026-08-21 switch date would otherwise show a
  // phantom step change purely from the instrument's max score shrinking
  // 27 -> 24. Severity band is recomputed fresh on the phq8 scale for the
  // same reason; the originally-stored severity_band (phq9-scale, for
  // historical rows) is left untouched in the DB.
  const clinicalAssessmentTrend = { phq8: [], gad7: [] };
  for (const a of clinicalAssessments || []) {
    if (a.instrument === "gad7") {
      clinicalAssessmentTrend.gad7.push({ date: a.taken_at, totalScore: a.total_score, severityBand: a.severity_band });
    } else if (a.instrument === "phq9" || a.instrument === "phq8") {
      const score = a.phq8_equivalent_score;
      clinicalAssessmentTrend.phq8.push({ date: a.taken_at, totalScore: score, severityBand: severityBand("phq8", score) });
    }
  }

  res.json({
    success: true,
    totalSessions: sessions.length,
    currentStreak,
    longestStreak,
    heatmap,
    moodTrend: (checkins || []).map((c) => ({ date: c.created_at, rating: c.rating })),
    selfAssessmentTrend: (assessments || []).map((a) => ({
      date: a.taken_at,
      score: a.score,
      type: a.assessment_type,
    })),
    clinicalAssessmentTrend,
    goalLabel: profile?.primary_goal_label || null,
  });
});

// POST /assessments
// Submit a non-clinical wellness check-in.
// responses: { q1: 0–3, q2: 0–3, q3: 0–3, q4: 0–3 }
// score is computed server-side as sum of q1–q4 (range 0–12, higher = better).
app.post("/assessments", requireAuth, async (req, res) => {
  if (!req.user.email) {
    return res.status(403).json({ error: "not_available", message: "Self-assessments are not available for guest sessions." });
  }

  const { responses } = req.body || {};
  if (!responses || typeof responses !== "object" || Array.isArray(responses)) {
    return res.status(400).json({ error: "invalid_payload", message: "responses must be an object with keys q1–q4." });
  }

  const answers = ["q1", "q2", "q3", "q4"].map((k) => {
    const v = Number(responses[k]);
    return Number.isInteger(v) && v >= 0 && v <= 3 ? v : null;
  });

  if (answers.some((a) => a === null)) {
    return res.status(400).json({ error: "invalid_payload", message: "Each of q1–q4 must be an integer 0–3." });
  }

  const score = answers.reduce((sum, v) => sum + v, 0);

  const { data: lastSession } = await supabase
    .from("sessions")
    .select("program")
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false })
    .limit(1)
    .single();

  const assessmentType = assessmentTypeForProgram(lastSession?.program || "");

  const { error } = await supabase.from("self_assessments").insert({
    user_id: req.user.id,
    assessment_type: assessmentType,
    responses,
    score,
  });

  if (error) {
    console.error("[assessments] insert error:", error.message);
    return res.status(500).json({ error: "insert_failed", message: error.message });
  }

  res.json({ success: true, score, assessment_type: assessmentType });
});

// GET /assessments/status
// Returns whether the 14-day re-offer banner should be shown, plus the questions
// the client should render. First-timers get shouldOffer: true.
app.get("/assessments/status", requireAuth, async (req, res) => {
  if (!req.user.email) {
    return res.json({ success: true, hasTaken: false, shouldOffer: false, lastTakenAt: null, questions: [], assessmentType: null });
  }

  const { data: lastAssessment } = await supabase
    .from("self_assessments")
    .select("taken_at, assessment_type")
    .eq("user_id", req.user.id)
    .order("taken_at", { ascending: false })
    .limit(1)
    .single();

  const { data: lastSession } = await supabase
    .from("sessions")
    .select("program")
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false })
    .limit(1)
    .single();

  const assessmentType = assessmentTypeForProgram(lastSession?.program || "");
  const questions = questionsForType(assessmentType);

  if (!lastAssessment) {
    return res.json({
      success: true,
      hasTaken: false,
      shouldOffer: true,
      lastTakenAt: null,
      questions,
      assessmentType,
    });
  }

  res.json({
    success: true,
    hasTaken: true,
    shouldOffer: shouldOfferReassessment(lastAssessment.taken_at),
    lastTakenAt: lastAssessment.taken_at,
    questions,
    assessmentType,
  });
});

// PUT /user/goal
// Update the user's primary_goal_label from the dashboard or settings screen.
// This is the only non-onboarding place a user can change their goal label.
app.put("/user/goal", requireAuth, async (req, res) => {
  if (!req.user.email) {
    return res.status(403).json({ error: "not_available", message: "Goal tracking is not available for guest sessions." });
  }

  const label = typeof req.body?.label === "string" ? req.body.label.trim() : "";
  if (!label) {
    return res.status(400).json({ error: "invalid_label", message: "label must be a non-empty string." });
  }
  if (label.length > 120) {
    return res.status(400).json({ error: "invalid_label", message: "label must be 120 characters or fewer." });
  }

  const { error } = await supabase
    .from("user_profiles")
    .update({ primary_goal_label: label })
    .eq("user_id", req.user.id);

  if (error) {
    console.error("[user/goal] update error:", error.message);
    return res.status(500).json({ error: "update_failed", message: error.message });
  }
  res.json({ success: true, label });
});

// ─── PHQ-8 / GAD-7 CLINICAL ASSESSMENTS ──────────────────────────────────────
// Validated screening instruments, additive alongside the non-clinical
// self_assessments track above — do not merge the two. Authenticated users
// only.
//
// PHQ-8, not PHQ-9: item 9 (the suicidal-ideation item) was removed from the
// app entirely 2026-08-21 — see
// Discussions/code-prompts/phq8-conversion-crisis-card-item9-purge.md and
// migrations/008_phq8_conversion.sql. There is no per-answer safety trigger
// here anymore; crisis resources are a persistent, always-reachable page in
// the frontend (not gated behind any assessment response) instead. The
// safety_response_events table from the old triggered-card era is
// deliberately left in place as an audit trail of when that card fired
// historically — nothing here writes to it anymore. Do NOT resurrect an
// item-9-triggered write path here; see the migration comment for why.

// POST /clinical-assessments
// body: { instrument: "phq8"|"gad7", responses: { q1: 0-3, ..., qN: 0-3 } }
app.post("/clinical-assessments", requireAuth, async (req, res) => {
  if (!req.user.email) {
    return res.status(403).json({ error: "not_available", message: "Clinical assessments are not available for guest sessions." });
  }

  const { instrument, responses } = req.body || {};
  const scored = scoreAssessment(instrument, responses);
  if (!scored) {
    return res.status(400).json({ error: "invalid_payload", message: "instrument must be 'phq8' or 'gad7' and responses must contain a valid 0-3 answer for every item." });
  }

  const { data: inserted, error } = await supabase
    .from("clinical_assessments")
    .insert({
      user_id: req.user.id,
      instrument,
      responses,
      total_score: scored.totalScore,
      severity_band: scored.severityBand,
      // item9_flag intentionally omitted — the column still exists for now
      // (drop is migrations/009_drop_item9_flag_column.sql, run once nothing
      // reads it), but nothing writes to it anymore; Postgres defaults new
      // rows' item9_flag to null on its own.
      phq8_equivalent_score: instrument === "phq8" ? scored.totalScore : null,
    })
    .select("id, taken_at")
    .single();

  if (error) {
    console.error("[clinical-assessments] insert error:", error.message);
    return res.status(500).json({ error: "insert_failed", message: error.message });
  }

  res.json({
    success: true,
    id: inserted.id,
    instrument,
    totalScore: scored.totalScore,
    severityBand: scored.severityBand,
  });
});

// GET /clinical-assessments/status
// Per-instrument baseline/re-offer status (mirrors GET /assessments/status),
// plus static content the client needs to render the assessment screen.
// The "phq8" status merges historical phq9 rows and new phq8 rows when
// finding "last taken" — a user who took PHQ-9 before the 2026-08-21
// conversion must not be treated as never having taken the depression
// track at all, or the 14-day re-offer cadence resets incorrectly.
app.get("/clinical-assessments/status", requireAuth, async (req, res) => {
  const content = {
    stem: STEM,
    answerScale: ANSWER_SCALE,
    attribution: ATTRIBUTION,
    phq8Items: itemsForInstrument("phq8"),
    gad7Items: itemsForInstrument("gad7"),
  };

  if (!req.user.email) {
    return res.json({
      success: true,
      phq8: { hasTaken: false, shouldOffer: false, lastTakenAt: null },
      gad7: { hasTaken: false, shouldOffer: false, lastTakenAt: null },
      ...content,
    });
  }

  const { data: lastAssessments } = await supabase
    .from("clinical_assessments")
    .select("instrument, taken_at")
    .eq("user_id", req.user.id)
    .order("taken_at", { ascending: false });

  const statusFor = (matchInstruments) => {
    const last = (lastAssessments || []).find((a) => matchInstruments.includes(a.instrument));
    if (!last) return { hasTaken: false, shouldOffer: true, lastTakenAt: null };
    return { hasTaken: true, shouldOffer: shouldOfferReassessment(last.taken_at), lastTakenAt: last.taken_at };
  };

  res.json({
    success: true,
    phq8: statusFor(["phq9", "phq8"]),
    gad7: statusFor(["gad7"]),
    ...content,
  });
});

// GET /admin/reporting/metrics?start=&end=[&cohort=<pilot code>]
// Aggregate outcomes/engagement report for EAP RFI responses and sponsor
// pilots (see Discussions/code-prompts/eap-reporting-metrics-definitions.md).
// Distinct from GET /admin/eap-report above — that endpoint predates the
// clinical instruments and is left untouched.
// Cohort sizes under 10 are suppressed (null/omitted) to avoid re-identifying
// an individual's score change — see lib/reportingMetrics.js.

const REPORT_PAGE_SIZE = 1000; // PostgREST's default max rows per request
const REPORT_IN_CHUNK  = 150;  // user ids per .in() — keeps request URLs short

// Every row for a reporting query, paging past the 1000-row cap. makeQuery
// returns a fresh query builder. With scopeUserIds (a pilot cohort) the query
// is restricted to those users, in chunks; null means platform-wide.
async function fetchReportingRows(makeQuery, scopeUserIds) {
  const idChunks = [];
  if (scopeUserIds) {
    const ids = [...scopeUserIds];
    for (let i = 0; i < ids.length; i += REPORT_IN_CHUNK) idChunks.push(ids.slice(i, i + REPORT_IN_CHUNK));
  } else {
    idChunks.push(null);
  }
  const rows = [];
  for (const ids of idChunks) {
    for (let from = 0; ; from += REPORT_PAGE_SIZE) {
      let q = makeQuery();
      if (ids) q = q.in("user_id", ids);
      const { data, error } = await q.range(from, from + REPORT_PAGE_SIZE - 1);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < REPORT_PAGE_SIZE) break;
    }
  }
  return rows;
}

// Returns null when cohortCode is given but matches no pilot cohort.
// Scoped to a cohort, "identified" is every account tagged to it (whenever
// they signed up) and the window defaults to the pilot's start → today (or
// its end). Unscoped, behaviour is the original platform-wide report.
async function buildReportingMetrics({ start, end, cohortCode }) {
  let cohort = null;
  let scopeUserIds = null;
  if (cohortCode !== undefined) {
    const code = normalizePilotCode(cohortCode);
    if (!code) return null;
    const { data, error } = await supabase.from("pilot_cohorts").select("*").eq("code", code).maybeSingle();
    if (error) throw error;
    if (!data) return null;
    cohort = data;
    const members = await fetchReportingRows(
      () => supabase.from("user_profiles").select("user_id").eq("pilot_cohort_id", cohort.id),
      null
    );
    scopeUserIds = new Set(members.map((m) => m.user_id));
  }

  const today = new Date().toISOString().slice(0, 10);
  if (!start) {
    start = cohort ? cohort.starts_at.slice(0, 10) : new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  }
  if (!end) {
    end = cohort?.ends_at && cohort.ends_at.slice(0, 10) < today ? cohort.ends_at.slice(0, 10) : today;
  }
  const startISO = start + "T00:00:00Z";
  const endISO   = end   + "T23:59:59Z";

  // ── Identified / participation / declined ─────────────────────────────────
  let identifiedUserIds;
  if (scopeUserIds) {
    identifiedUserIds = [...scopeUserIds];
  } else {
    const identified = await fetchReportingRows(
      () => supabase.from("user_profiles").select("user_id").gte("created_at", startISO).lte("created_at", endISO),
      null
    );
    identifiedUserIds = identified.map((u) => u.user_id);
  }
  const totalIdentified = identifiedUserIds.length;

  const windowSessions = await fetchReportingRows(
    () => supabase.from("sessions").select("user_id, program, created_at").gte("created_at", startISO).lte("created_at", endISO),
    scopeUserIds
  );

  const participatingUserIds = new Set(windowSessions.map((s) => s.user_id).filter(Boolean));
  let totalParticipation = identifiedUserIds.filter((uid) => participatingUserIds.has(uid)).length;
  let declinedParticipation = totalIdentified - totalParticipation;
  // A pilot is a known, small group: "2 of 6 never opened it" is about people.
  if (scopeUserIds && totalIdentified < MIN_COHORT) {
    totalParticipation = null;
    declinedParticipation = null;
  }

  // ── Engagement by program (presenting-issue proxy) ────────────────────────
  const programCounts = new Map();
  for (const s of windowSessions) {
    const key = s.program || "unspecified";
    programCounts.set(key, (programCounts.get(key) || 0) + 1);
  }
  const engagementByProgram = {};
  for (const [program, count] of programCounts.entries()) {
    engagementByProgram[program] = suppressBucket(count);
  }

  // ── Outcomes: PHQ-8 / GAD-7 score change ───────────────────────────────────
  // phq8 merges historical phq9 rows with new phq8 rows, scored on the
  // comparable phq8_equivalent_score rather than raw total_score — see the
  // same reasoning in GET /progress above. A window spanning the
  // 2026-08-21 conversion date would otherwise show a phantom outcome
  // shift purely from the instrument's max score shrinking 27 -> 24.
  const assessmentRows = await fetchReportingRows(
    () => supabase
      .from("clinical_assessments")
      .select("user_id, instrument, total_score, phq8_equivalent_score, taken_at")
      .in("instrument", ["phq9", "phq8", "gad7"])
      .gte("taken_at", startISO)
      .lte("taken_at", endISO)
      .order("taken_at", { ascending: true }),
    scopeUserIds
  );
  const phqRows = assessmentRows.filter((r) => r.instrument === "phq9" || r.instrument === "phq8");
  const gadRows = assessmentRows.filter((r) => r.instrument === "gad7");
  const outcomes = {
    phq8: computeOutcomeStats("phq8", groupScoresByUser(phqRows, "phq8_equivalent_score", scopeUserIds)),
    gad7: computeOutcomeStats("gad7", groupScoresByUser(gadRows, "total_score", scopeUserIds)),
  };

  const report = {
    period: { start, end },
    total_identified: totalIdentified,
    total_participation: totalParticipation,
    declined_participation: declinedParticipation,
    engagement_by_program: engagementByProgram,
    outcomes,
  };
  if (cohort) {
    report.cohort = { code: cohort.code, name: cohort.name, sponsor_label: cohort.sponsor_label || null };
    report.pilot = computePilotEngagement({
      cohortUserIds: identifiedUserIds,
      seatLimit: cohort.seat_limit,
      sessions: windowSessions,
      assessments: assessmentRows,
      end: endISO,
    });
  }
  return report;
}

app.get("/admin/reporting/metrics", requireAdmin, async (req, res) => {
  try {
    const report = await buildReportingMetrics({ start: req.query.start, end: req.query.end, cohortCode: req.query.cohort });
    if (!report) return res.status(404).json({ success: false, error: "Unknown pilot cohort code." });
    res.json(report);
  } catch (err) {
    console.error("[admin/reporting/metrics] error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /admin/reporting/pilot/:code/report.html?start=&end=
// One-page printable aggregate report to hand to a pilot's sponsor. Same
// numbers and suppression as the JSON above; no per-person rows, no emails.
app.get("/admin/reporting/pilot/:code/report.html", requireAdmin, async (req, res) => {
  try {
    const report = await buildReportingMetrics({ start: req.query.start, end: req.query.end, cohortCode: req.params.code });
    if (!report) return res.status(404).type("text/plain").send("Unknown pilot cohort code.");
    res.type("html").send(renderPilotReport(report));
  } catch (err) {
    console.error("[admin/reporting/pilot/report] error:", err.message);
    res.status(500).type("text/plain").send("Report failed: " + err.message);
  }
});

// ─────────────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Mind Tranceform backend running on port ${PORT}`);
  console.log(`ElevenLabs key loaded: ${process.env.ELEVENLABS_API_KEY ? "YES" : "MISSING"}`);
  console.log(`Resend key loaded:     ${process.env.RESEND_API_KEY ? "YES" : "MISSING"}`);
  console.log(`Email FROM address:    ${FROM}`);
  console.log(`App URL:               ${APP_URL}`);
  console.log(`Stripe key mode:       ${(process.env.STRIPE_SECRET_KEY || "").startsWith("sk_live") ? "LIVE" : (process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test") ? "TEST" : "MISSING"}`);
});