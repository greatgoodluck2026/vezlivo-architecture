import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import tls from "node:tls";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createSafeStore } from "./safeStore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const OWNER_EMAIL = String(process.env.OWNER_EMAIL || "greatgoodluckp@gmail.com").trim().toLowerCase();
const MAX_VIDEO_SIZE_BYTES = 500 * 1024 * 1024;
const MAX_VIDEO_SIZE_MESSAGE = "This video is more than 500 MB. Please choose a video up to 500 MB.";
const MAX_AVATAR_SIZE_BYTES = 100 * 1024 * 1024;
const MAX_AVATAR_SIZE_MESSAGE = "This profile picture is more than 100 MB. Please choose an image up to 100 MB.";
const MAX_JSON_BODY_BYTES = 120 * 1024 * 1024;
const MAX_VIDEO_DURATION_SECONDS = 30 * 60;
const MAX_VIDEO_DURATION_MESSAGE = "This video is longer than 30 minutes. Please choose a video up to 30 minutes long.";
const DATA_DIR = path.resolve(__dirname, "./data");
const UPLOADS_DIR = path.resolve(__dirname, "./uploads");
const AVATARS_DIR = path.join(UPLOADS_DIR, "avatars");
const POSTS_FILE = path.join(DATA_DIR, "posts.json");
const VIDEOS_FILE = path.join(DATA_DIR, "videos.json");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const INBOX_FILE = path.join(DATA_DIR, "inbox.json");
const OTP_STATE_FILE = path.join(DATA_DIR, "otp_state.json");

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_DAILY_OTP_REQUESTS = 5;

let postsStore;
let videosStore;
let usersStore;
let inboxStore;
let otpStore;

function ensureStorageReady() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs.mkdirSync(AVATARS_DIR, { recursive: true });
  if (!postsStore) {
    postsStore = createSafeStore(POSTS_FILE, []);
  }
  if (!videosStore) {
    videosStore = createSafeStore(VIDEOS_FILE, []);
  }
  if (!usersStore) {
    usersStore = createSafeStore(USERS_FILE, []);
  }
  if (!inboxStore) {
    inboxStore = createSafeStore(INBOX_FILE, []);
  }
  if (!otpStore) {
    otpStore = createSafeStore(OTP_STATE_FILE, { codes: {}, dailyUsage: {} });
  }
}

ensureStorageReady();

function readArray(store) {
  const data = store.getState();
  return Array.isArray(data) ? data : [];
}

function isOwner(email) {
  if (!OWNER_EMAIL) return false;
  return String(email || "").trim().toLowerCase() === OWNER_EMAIL;
}

function normalizeHandle(handle) {
  const raw = String(handle || "").trim();
  if (!raw) return "";
  return raw.startsWith("@") ? raw : `@${raw}`;
}

function normalizePhone(phone) {
  const raw = String(phone || "").trim();
  if (!raw) return "";
  return raw.replace(/[^\d+]/g, "");
}

function buildTargetKey({ email = "", phone = "" }) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanPhone = normalizePhone(phone);
  return cleanEmail || cleanPhone || "";
}

function hasVerifiedCode({ email = "", phone = "" }) {
  const targetKey = buildTargetKey({ email, phone });
  if (!targetKey) return false;
  const state = otpStore.getState() || { codes: {}, dailyUsage: {} };
  const entry = state.codes?.[targetKey];
  if (!entry || Date.now() > Number(entry.expiresAt || 0)) {
    if (entry) {
      otpStore.mutate((s) => {
        if (s?.codes) delete s.codes[targetKey];
      });
    }
    return false;
  }
  return Boolean(entry.verified);
}

async function consumeVerifiedCode({ email = "", phone = "" }) {
  const targetKey = buildTargetKey({ email, phone });
  if (!targetKey) return;
  const { flush } = otpStore.mutate((s) => {
    if (s?.codes) delete s.codes[targetKey];
  });
  await flush();
}

function hashSecret(secret, salt = null) {
  const usedSalt = salt || crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(secret), usedSalt, 64).toString("hex");
  return `${usedSalt}:${derived}`;
}

function verifySecret(secret, storedHash) {
  if (!secret || !storedHash || !String(storedHash).includes(":")) return false;
  const [salt, expectedHex] = String(storedHash).split(":");
  const actualBuf = crypto.scryptSync(String(secret), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function getUtcDayKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

async function consumeDailyOtpQuota(targetKey) {
  const today = getUtcDayKey();
  const { result, flush } = otpStore.mutate((s) => {
    const state = s && typeof s === "object" ? s : { codes: {}, dailyUsage: {} };
    state.codes = state.codes && typeof state.codes === "object" ? state.codes : {};
    state.dailyUsage = state.dailyUsage && typeof state.dailyUsage === "object" ? state.dailyUsage : {};

    const current = state.dailyUsage[targetKey];
    if (!current || current.day !== today) {
      state.dailyUsage[targetKey] = { day: today, count: 1 };
      return { allowed: true, used: 1, remaining: MAX_DAILY_OTP_REQUESTS - 1 };
    }

    if (current.count >= MAX_DAILY_OTP_REQUESTS) {
      return {
        allowed: false,
        used: current.count,
        remaining: 0,
        message: "You have reached today's limit of 5 verification codes. You can continue tomorrow."
      };
    }

    current.count += 1;
    state.dailyUsage[targetKey] = current;
    return {
      allowed: true,
      used: current.count,
      remaining: MAX_DAILY_OTP_REQUESTS - current.count
    };
  });
  await flush();
  return result;
}

function sanitizeHeaderValue(value) {
  return String(value || "").replace(/[\r\n]/g, "").trim();
}

function sendGmailSmtp({ user, appPassword, toEmail, subject, text }) {
  return new Promise((resolve) => {
    const cleanUser = sanitizeHeaderValue(user);
    const cleanPass = String(appPassword || "").replace(/\s+/g, "").trim();
    const cleanTo = sanitizeHeaderValue(toEmail);
    const cleanSubject = sanitizeHeaderValue(subject);
    const normalizedBody = String(text || "")
      .replace(/\r?\n/g, "\r\n")
      .replace(/(^|\r\n)\./g, "$1..");

    const socket = tls.connect(465, "smtp.gmail.com", { servername: "smtp.gmail.com" }, () => {
      let step = 0;
      let buffer = "";

      const sendCmd = (line) => {
        socket.write(`${line}\r\n`);
      };

      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\r\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line) continue;
          if (/^\d{3}-/.test(line)) continue;
          const code = Number(line.slice(0, 3));

          if (step === 0 && code === 220) {
            step = 1;
            sendCmd("EHLO vezlivo.local");
          } else if (step === 1 && code === 250) {
            step = 2;
            sendCmd("AUTH LOGIN");
          } else if (step === 2 && code === 334) {
            step = 3;
            sendCmd(Buffer.from(cleanUser, "utf8").toString("base64"));
          } else if (step === 3 && code === 334) {
            step = 4;
            sendCmd(Buffer.from(cleanPass, "utf8").toString("base64"));
          } else if (step === 4 && code === 235) {
            step = 5;
            sendCmd(`MAIL FROM:<${cleanUser}>`);
          } else if (step === 5 && code === 250) {
            step = 6;
            sendCmd(`RCPT TO:<${cleanTo}>`);
          } else if (step === 6 && (code === 250 || code === 251)) {
            step = 7;
            sendCmd("DATA");
          } else if (step === 7 && code === 354) {
            step = 8;
            const message = [
              `From: Vezlivo <${cleanUser}>`,
              `To: <${cleanTo}>`,
              `Subject: ${cleanSubject}`,
              "MIME-Version: 1.0",
              "Content-Type: text/plain; charset=utf-8",
              "",
              normalizedBody,
              "."
            ].join("\r\n");
            sendCmd(message);
          } else if (step === 8 && code === 250) {
            step = 9;
            sendCmd("QUIT");
            resolve({ ok: true });
          } else if (code >= 400) {
            socket.destroy();
            resolve({ ok: false, error: line || "Gmail SMTP rejected the message." });
          }
        }
      });
    });

    socket.setTimeout(15000, () => {
      socket.destroy();
      resolve({ ok: false, error: "Gmail SMTP connection timed out." });
    });

    socket.on("error", (err) => {
      resolve({ ok: false, error: err?.message || "Gmail SMTP connection failed." });
    });
  });
}

async function sendGlobalSmsTwilio(phoneE164, code) {
  const sid = String(process.env.TWILIO_ACCOUNT_SID || "").trim();
  const token = String(process.env.TWILIO_AUTH_TOKEN || "").trim();
  const from = String(process.env.TWILIO_FROM_NUMBER || "").trim();
  const serviceSid = String(process.env.TWILIO_MESSAGING_SERVICE_SID || "").trim();

  if (!sid || !token || (!from && !serviceSid)) {
    return { ok: false, configured: false, error: "Twilio SMS is not configured." };
  }

  const params = new URLSearchParams({
    To: phoneE164,
    Body: `Your Vezlivo verification code is ${code}. Expires in 10 minutes.`
  });
  if (serviceSid) {
    params.set("MessagingServiceSid", serviceSid);
  } else {
    params.set("From", from);
  }

  const auth = Buffer.from(`${sid}:${token}`).toString("base64");
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: params.toString()
    }
  );
  const data = await res.json().catch(() => ({}));
  return res.ok
    ? { ok: true, configured: true }
    : { ok: false, configured: true, error: data?.message || "SMS delivery failed." };
}

async function sendGlobalSmsVonage(phoneE164, code) {
  const apiKey = String(process.env.VONAGE_API_KEY || "").trim();
  const apiSecret = String(process.env.VONAGE_API_SECRET || "").trim();
  const fromName = String(process.env.VONAGE_FROM_NAME || "Vezlivo").trim();

  if (!apiKey || !apiSecret) {
    return { ok: false, configured: false, error: "Vonage SMS is not configured." };
  }

  const toDigits = String(phoneE164 || "").replace(/\D/g, "");
  const params = new URLSearchParams({
    api_key: apiKey,
    api_secret: apiSecret,
    to: toDigits,
    from: fromName,
    text: `Your Vezlivo verification code is ${code}. Expires in 10 minutes.`
  });

  const res = await fetch("https://rest.nexmo.com/sms/json", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString()
  });
  const data = await res.json().catch(() => ({}));
  const firstMsg = Array.isArray(data?.messages) ? data.messages[0] : null;
  if (res.ok && firstMsg && String(firstMsg.status) === "0") {
    return { ok: true, configured: true };
  }
  return {
    ok: false,
    configured: true,
    error: firstMsg?.["error-text"] || "Backup SMS delivery failed."
  };
}

async function sendGlobalSmsWithFallback(phoneE164, code) {
  const primary = await sendGlobalSmsTwilio(phoneE164, code);
  if (primary.ok) return primary;
  const backup = await sendGlobalSmsVonage(phoneE164, code);
  if (backup.ok) return backup;

  if (!primary.configured && !backup.configured) {
    return {
      ok: false,
      notConfigured: true,
      error: "SMS verification is not configured on the server yet. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER (or VONAGE_API_KEY and VONAGE_API_SECRET)."
    };
  }
  return { ok: false, error: backup.error || primary.error || "SMS delivery failed." };
}

async function sendGlobalEmailResend(toEmail, code) {
  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  const fromEmail = String(process.env.MAIL_FROM || "Vezlivo <onboarding@resend.dev>").trim();

  if (!apiKey) {
    return { ok: false, configured: false, error: "Resend API key is not configured." };
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [toEmail],
      subject: "Your Vezlivo verification code",
      text: `Your Vezlivo verification code is ${code}. It expires in 10 minutes.`
    })
  });
  const data = await res.json().catch(() => ({}));
  return res.ok
    ? { ok: true, configured: true }
    : { ok: false, configured: true, error: data?.message || "Resend email delivery failed." };
}

async function sendGlobalEmailSendGrid(toEmail, code) {
  const apiKey = String(process.env.SENDGRID_API_KEY || "").trim();
  let fromEmail = String(process.env.MAIL_FROM || "").trim();
  if (fromEmail.includes("<") && fromEmail.includes(">")) {
    fromEmail = fromEmail.split("<")[1].split(">")[0].trim();
  }

  if (!apiKey || !fromEmail) {
    return { ok: false, configured: false, error: "SendGrid is not configured." };
  }

  const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: toEmail }] }],
      from: { email: fromEmail, name: "Vezlivo" },
      subject: "Your Vezlivo verification code",
      content: [
        {
          type: "text/plain",
          value: `Your Vezlivo verification code is ${code}. It expires in 10 minutes.`
        }
      ]
    })
  });
  if (res.ok) return { ok: true, configured: true };
  const data = await res.json().catch(() => ({}));
  return {
    ok: false,
    configured: true,
    error: data?.errors?.[0]?.message || "SendGrid email delivery failed."
  };
}

async function sendGlobalEmailGmail(toEmail, code) {
  const gmailUser = String(process.env.GMAIL_USER || "").trim();
  const gmailAppPassword = String(process.env.GMAIL_APP_PASSWORD || "").trim();

  if (!gmailUser || !gmailAppPassword) {
    return { ok: false, configured: false, error: "Gmail SMTP is not configured." };
  }

  const result = await sendGmailSmtp({
    user: gmailUser,
    appPassword: gmailAppPassword,
    toEmail,
    subject: "Your Vezlivo verification code",
    text: `Your Vezlivo verification code is ${code}. It expires in 10 minutes.`
  });
  return { ...result, configured: true };
}

async function sendGlobalEmailWithFallback(toEmail, code) {
  const resendResult = await sendGlobalEmailResend(toEmail, code);
  if (resendResult.ok) {
    console.log(`[OTP] Email sent via Resend to ${toEmail}`);
    return resendResult;
  }

  const sendGridResult = await sendGlobalEmailSendGrid(toEmail, code);
  if (sendGridResult.ok) {
    console.log(`[OTP] Email sent via SendGrid to ${toEmail}`);
    return sendGridResult;
  }

  const gmailResult = await sendGlobalEmailGmail(toEmail, code);
  if (gmailResult.ok) {
    console.log(`[OTP] Email sent via Gmail SMTP to ${toEmail}`);
    return gmailResult;
  }

  if (!resendResult.configured && !sendGridResult.configured && !gmailResult.configured) {
    const msg =
      "Email delivery is not configured on the gateway. Set GMAIL_USER + GMAIL_APP_PASSWORD (or RESEND_API_KEY) and restart the server.";
    console.error(`[OTP] ${msg}`);
    return { ok: false, notConfigured: true, error: msg };
  }

  const finalError =
    (gmailResult.configured ? gmailResult.error : null) ||
    (sendGridResult.configured ? sendGridResult.error : null) ||
    (resendResult.configured ? resendResult.error : null) ||
    "Email delivery failed.";
  console.error(`[OTP] Failed sending email to ${toEmail}: ${finalError}`);
  return { ok: false, error: finalError };
}

function normalizeMediaSrc(src) {
  const raw = String(src || "").trim();
  if (!raw) return "";
  if (raw.startsWith("blob:")) return "";
  if (raw.startsWith("/uploads/")) return raw;
  try {
    const parsed = new URL(raw);
    if (parsed.pathname.startsWith("/uploads/")) {
      return `${parsed.pathname}${parsed.search}`;
    }
  } catch {
    // Not a full URL
  }
  if (!raw.includes("://") && !raw.startsWith("/")) {
    return `/uploads/${path.basename(raw)}`;
  }
  return raw;
}

function isAvatarFileName(fileName) {
  return /^avatar-/i.test(String(fileName || "").trim());
}

function resolveUploadedFilePath(fileName, categoryHint = "") {
  const safeName = path.basename(String(fileName || "").trim());
  if (!safeName || safeName === "." || safeName === "..") return null;

  const avatarPath = path.join(AVATARS_DIR, safeName);
  const rootUploadPath = path.join(UPLOADS_DIR, safeName);

  if (categoryHint === "avatar" || isAvatarFileName(safeName)) {
    if (fs.existsSync(avatarPath)) {
      return { filePath: avatarPath, category: "avatar", dirLabel: "./uploads/avatars" };
    }
    if (fs.existsSync(rootUploadPath)) {
      return { filePath: rootUploadPath, category: "avatar", dirLabel: "./uploads" };
    }
    return null;
  }

  if (fs.existsSync(rootUploadPath)) {
    return { filePath: rootUploadPath, category: "video", dirLabel: "./uploads" };
  }
  if (fs.existsSync(avatarPath)) {
    return { filePath: avatarPath, category: "avatar", dirLabel: "./uploads/avatars" };
  }
  return null;
}

function sanitizePublicUser(user) {
  if (!user || typeof user !== "object") return null;
  const { password, passwordHash, ...safeUser } = user;
  const resolvedAvatar = normalizeMediaSrc(safeUser.avatar || "") || String(safeUser.avatar || "").trim();
  return {
    ...safeUser,
    email: String(safeUser.email || "").trim().toLowerCase(),
    phone: normalizePhone(safeUser.phone || ""),
    handle: normalizeHandle(safeUser.handle || "") || "@member",
    avatar: resolvedAvatar,
    likedIds: Array.isArray(safeUser.likedIds) ? safeUser.likedIds : [],
    favoritedIds: Array.isArray(safeUser.favoritedIds) ? safeUser.favoritedIds : [],
    settings: safeUser.settings && typeof safeUser.settings === "object" ? safeUser.settings : {}
  };
}

function extractDurationSeconds(meta = {}, fields = {}) {
  const raw =
    meta?.durationSeconds ??
    meta?.duration ??
    fields?.durationSeconds ??
    fields?.duration ??
    null;
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

function matchesUserIdentifier(user, { uid = "", email = "", phone = "", handle = "" }) {
  const cleanUid = String(uid || "").trim();
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanPhone = normalizePhone(phone);
  const cleanHandle = normalizeHandle(handle).toLowerCase();

  const uUid = String(user?.uid || "").trim();
  const uEmail = String(user?.email || "").trim().toLowerCase();
  const uPhone = normalizePhone(user?.phone || "");
  const uHandle = normalizeHandle(user?.handle || "").toLowerCase();

  if (cleanUid && uUid && cleanUid === uUid) return true;
  if (cleanEmail && uEmail && cleanEmail === uEmail) return true;
  if (cleanPhone && uPhone && cleanPhone === uPhone) return true;
  if (cleanHandle && uHandle && cleanHandle === uHandle) return true;
  return false;
}

function normalizeCommentRecord(rawComment) {
  if (!rawComment || typeof rawComment !== "object") return null;
  const text = String(rawComment.text || "").trim();
  if (!text) return null;
  return {
    id: String(rawComment.id || `cmt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
    author: String(rawComment.author || "Member").trim() || "Member",
    authorHandle: normalizeHandle(rawComment.authorHandle || rawComment.handle || "") || "@member",
    authorEmail: String(rawComment.authorEmail || rawComment.email || "").trim().toLowerCase(),
    text,
    time: String(rawComment.time || "Just now").trim() || "Just now",
    createdAt: String(rawComment.createdAt || new Date().toISOString())
  };
}

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Range",
    ...extra
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders({ "Content-Type": "application/json; charset=utf-8" })
  });
}

async function readRequestBufferWithLimit(req, maxBytes) {
  const contentLength = Number(req.headers.get("content-length") || 0);
  if (contentLength > 0 && contentLength > maxBytes) {
    throw new Error(`Request body exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  if (!req.body) {
    return Buffer.alloc(0);
  }
  const reader = req.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Request body exceeds maximum allowed size (${maxBytes} bytes).`);
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks);
}

function escapeHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderAdminDashboardHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Vezlivo — Users & Emails Dashboard</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; background: #f5f7fa; color: #111827; }
    .wrap { max-width: 980px; margin: 24px auto; padding: 0 16px; }
    .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px; margin-bottom: 16px; }
    .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
    input { padding: 10px 12px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 14px; min-width: 220px; }
    button { padding: 9px 14px; border: none; border-radius: 8px; font-size: 14px; cursor: pointer; font-weight: 600; }
    .btn-primary { background: #2563eb; color: #fff; }
    .btn-secondary { background: #e5e7eb; color: #111827; }
    .btn-danger { background: #dc2626; color: #fff; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 14px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #e5e7eb; }
    .badge-ok { background: #dcfce7; color: #166534; padding: 3px 8px; border-radius: 999px; font-size: 12px; }
    .badge-ban { background: #fee2e2; color: #991b1b; padding: 3px 8px; border-radius: 999px; font-size: 12px; }
    .muted { color: #6b7280; font-size: 13px; }
    a { color: #2563eb; text-decoration: none; font-weight: 600; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="row">
        <div>
          <h2 style="margin: 0 0 4px;">Vezlivo Users &amp; Emails</h2>
          <div class="muted">Self-hosted owner dashboard • Stored locally on your server (<code>./data/users.json</code>)</div>
        </div>
        <div class="row" style="gap: 8px;">
          <a href="/storage" class="muted">Storage</a>
          <button id="refresh-btn" class="btn-secondary">Refresh</button>
        </div>
      </div>
      <div class="row" style="margin-top: 14px; justify-content: flex-start;">
        <input id="owner-email-input" type="email" value="${escapeHtml(OWNER_EMAIL)}" placeholder="Owner email" />
        <input id="search-input" type="search" placeholder="Search email, name, phone..." />
        <button id="load-btn" class="btn-primary">Load Users</button>
      </div>
    </div>

    <div class="card">
      <div id="summary-line" class="muted">Loading users...</div>
      <div style="overflow-x: auto;">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Method</th>
              <th>Status</th>
              <th>Last Seen</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="users-tbody"></tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    const ownerInput = document.getElementById("owner-email-input");
    const searchInput = document.getElementById("search-input");
    const tbody = document.getElementById("users-tbody");
    const summaryLine = document.getElementById("summary-line");
    let allUsers = [];

    function renderRows() {
      const q = searchInput.value.trim().toLowerCase();
      const filtered = allUsers.filter((u) => {
        if (!q) return true;
        return (
          String(u.name || "").toLowerCase().includes(q) ||
          String(u.email || "").toLowerCase().includes(q) ||
          String(u.phone || "").toLowerCase().includes(q) ||
          String(u.handle || "").toLowerCase().includes(q)
        );
      });

      summaryLine.textContent = "Showing " + filtered.length + " of " + allUsers.length + " registered user(s)";

      if (!filtered.length) {
        tbody.innerHTML = '<tr><td colspan="7" class="muted">No matching users found.</td></tr>';
        return;
      }

      tbody.innerHTML = filtered.map((u) => {
        const banned = Boolean(u.banned);
        const isSelf = String(u.email || "").toLowerCase() === ownerInput.value.trim().toLowerCase();
        const seen = u.lastSeenAt ? new Date(u.lastSeenAt).toLocaleString() : "-";
        return "<tr>" +
          "<td><strong>" + (u.name || "Member") + "</strong><div class='muted'>" + (u.handle || "") + "</div></td>" +
          "<td>" + (u.email || "-") + "</td>" +
          "<td>" + (u.phone || "-") + "</td>" +
          "<td>" + (u.provider || "email") + "</td>" +
          "<td><span class='" + (banned ? "badge-ban" : "badge-ok") + "'>" + (banned ? "BANNED" : "Active") + "</span></td>" +
          "<td class='muted'>" + seen + "</td>" +
          "<td>" + (isSelf
            ? "<span class='muted'>Owner</span>"
            : "<button class='" + (banned ? "btn-primary" : "btn-danger") + " ban-toggle' data-email='" + (u.email || "") + "' data-banned='" + (!banned) + "'>" + (banned ? "Unban" : "Ban") + "</button>") +
          "</td>" +
        "</tr>";
      }).join("");

      tbody.querySelectorAll(".ban-toggle").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const email = btn.getAttribute("data-email");
          const nextBanned = btn.getAttribute("data-banned") === "true";
          btn.disabled = true;
          await fetch("/identity/ban", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ownerEmail: ownerInput.value.trim(),
              email,
              banned: nextBanned
            })
          });
          await loadUsers();
        });
      });
    }

    async function loadUsers() {
      const ownerEmail = encodeURIComponent(ownerInput.value.trim());
      summaryLine.textContent = "Loading users...";
      try {
        const res = await fetch("/identity/users?ownerEmail=" + ownerEmail);
        const data = await res.json();
        if (!res.ok) {
          summaryLine.textContent = data.error || "Could not load users.";
          tbody.innerHTML = "";
          return;
        }
        allUsers = Array.isArray(data.users) ? data.users : [];
        renderRows();
      } catch (err) {
        summaryLine.textContent = "Error: " + err.message;
      }
    }

    document.getElementById("load-btn").addEventListener("click", loadUsers);
    document.getElementById("refresh-btn").addEventListener("click", loadUsers);
    searchInput.addEventListener("input", renderRows);
    loadUsers();
  </script>
</body>
</html>`;
}

function renderStorageDashboardHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Vezlivo — Storage Dashboard</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; background: #f5f7fa; color: #111827; }
    .wrap { max-width: 1040px; margin: 24px auto; padding: 0 16px; }
    .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px; margin-bottom: 16px; }
    .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
    .tabs { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
    .tab-btn { padding: 7px 14px; border-radius: 999px; border: 1px solid #d1d5db; background: #f9fafb; color: #111827; font-size: 13px; font-weight: 600; cursor: pointer; }
    .tab-btn.active { background: #2563eb; color: #fff; border-color: #2563eb; }
    .file-cell { display: flex; align-items: center; gap: 10px; }
    .thumb-link { display: inline-block; flex-shrink: 0; line-height: 0; }
    .thumb { width: 76px; height: 46px; object-fit: cover; border-radius: 6px; background: #111827; border: 1px solid #d1d5db; }
    .thumb-avatar { width: 48px; height: 48px; border-radius: 999px; object-fit: cover; background: #111827; border: 1px solid #d1d5db; }
    .kind-badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; margin-left: 6px; }
    .kind-avatar { background: #dbeafe; color: #1d4ed8; }
    .kind-video { background: #f3e8ff; color: #6b21a8; }
    input { padding: 10px 12px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 14px; min-width: 240px; }
    button { padding: 8px 13px; border: none; border-radius: 8px; font-size: 13px; cursor: pointer; font-weight: 600; }
    .btn-primary { background: #2563eb; color: #fff; }
    .btn-secondary { background: #e5e7eb; color: #111827; }
    .btn-danger { background: #dc2626; color: #fff; }
    .btn-danger:disabled { opacity: 0.5; cursor: not-allowed; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 14px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #e5e7eb; vertical-align: middle; }
    .muted { color: #6b7280; font-size: 13px; }
    a.open-link { color: #2563eb; text-decoration: none; font-weight: 600; }
    a.open-link:hover { text-decoration: underline; }
    .actions { display: flex; gap: 8px; align-items: center; }

    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(17, 24, 39, 0.45);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 50;
    }
    .modal-backdrop.open { display: flex; }
    .modal-box {
      width: 100%;
      max-width: 420px;
      background: #fff;
      border: 1px solid #e5e7eb;
      border-radius: 14px;
      padding: 20px;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.14);
    }
    .modal-title { margin: 0 0 6px; font-size: 17px; font-weight: 700; color: #111827; }
    .modal-text { margin: 0 0 16px; font-size: 14px; color: #4b5563; line-height: 1.45; word-break: break-word; }
    .modal-actions { display: flex; justify-content: flex-end; gap: 10px; }
    .notice { margin-top: 8px; font-size: 13px; color: #b91c1c; min-height: 18px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="row">
        <div>
          <h2 style="margin: 0 0 4px;">Vezlivo Storage</h2>
          <div class="muted">Self-hosted media files • Newest first • Videos in <code>./uploads</code> &amp; Avatars in <code>./uploads/avatars</code></div>
        </div>
        <div class="row" style="gap: 8px;">
          <a href="/admin" class="open-link">Users &amp; Emails</a>
          <button id="refresh-btn" class="btn-secondary">Refresh</button>
        </div>
      </div>
      <div class="row" style="margin-top: 14px; justify-content: flex-start;">
        <input id="search-input" type="search" placeholder="Search file name, title, owner..." />
        <button id="load-btn" class="btn-primary">Load Files</button>
      </div>
      <div class="tabs" role="tablist" aria-label="Storage categories">
        <button type="button" class="tab-btn active" data-category="video">Videos</button>
        <button type="button" class="tab-btn" data-category="avatar">Avatars</button>
      </div>
    </div>

    <div class="card">
      <div id="summary-line" class="muted">Loading storage files...</div>
      <div style="overflow-x: auto;">
        <table>
          <thead>
            <tr>
              <th>Preview &amp; File</th>
              <th>Title / Clip</th>
              <th>Owner</th>
              <th>Size</th>
              <th>Modified</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="storage-tbody"></tbody>
        </table>
      </div>
    </div>
  </div>

  <div id="delete-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="modal-title">
    <div class="modal-box">
      <h3 id="modal-title" class="modal-title">Delete stored file?</h3>
      <p id="modal-desc" class="modal-text">This will remove the file from local storage.</p>
      <div id="modal-error" class="notice"></div>
      <div class="modal-actions">
        <button id="modal-cancel-btn" type="button" class="btn-secondary">Cancel</button>
        <button id="modal-confirm-btn" type="button" class="btn-danger">Delete</button>
      </div>
    </div>
  </div>

  <script>
    const searchInput = document.getElementById("search-input");
    const tbody = document.getElementById("storage-tbody");
    const summaryLine = document.getElementById("summary-line");
    const tabBtns = Array.from(document.querySelectorAll(".tab-btn"));

    const modal = document.getElementById("delete-modal");
    const modalDesc = document.getElementById("modal-desc");
    const modalError = document.getElementById("modal-error");
    const modalCancelBtn = document.getElementById("modal-cancel-btn");
    const modalConfirmBtn = document.getElementById("modal-confirm-btn");

    let allItems = [];
    let activeCategory = "video";
    let pendingDeleteFile = null;

    function fmtSize(bytes) {
      const n = Number(bytes) || 0;
      if (n < 1024) return n + " B";
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
      return (n / (1024 * 1024)).toFixed(2) + " MB";
    }

    function openDeleteModal(item) {
      pendingDeleteFile = item;
      modalError.textContent = "";
      modalConfirmBtn.disabled = false;
      const loc = item.category === "avatar" ? "./uploads/avatars" : "./uploads";
      modalDesc.textContent = 'Remove "' + item.fileName + '" from ' + loc + '?';
      modal.classList.add("open");
    }

    function closeDeleteModal() {
      pendingDeleteFile = null;
      modalError.textContent = "";
      modalConfirmBtn.disabled = false;
      modal.classList.remove("open");
    }

    modalCancelBtn.addEventListener("click", closeDeleteModal);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeDeleteModal();
    });

    modalConfirmBtn.addEventListener("click", async () => {
      if (!pendingDeleteFile) return;
      modalConfirmBtn.disabled = true;
      modalError.textContent = "";
      try {
        const res = await fetch("/api/storage/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileName: pendingDeleteFile.fileName,
            category: pendingDeleteFile.category
          })
        });
        const data = await res.json();
        if (!res.ok) {
          modalError.textContent = data.error || "Could not delete file.";
          modalConfirmBtn.disabled = false;
          return;
        }
        closeDeleteModal();
        await loadStorage();
      } catch (err) {
        modalError.textContent = err.message || "Network error";
        modalConfirmBtn.disabled = false;
      }
    });

    tabBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        activeCategory = btn.getAttribute("data-category") || "video";
        tabBtns.forEach((b) => b.classList.toggle("active", b === btn));
        renderRows();
      });
    });

    function renderRows() {
      const q = searchInput.value.trim().toLowerCase();
      const filtered = allItems.filter((item) => {
        if (item.category !== activeCategory) return false;
        if (!q) return true;
        return (
          String(item.fileName || "").toLowerCase().includes(q) ||
          String(item.title || "").toLowerCase().includes(q) ||
          String(item.ownerHandle || "").toLowerCase().includes(q)
        );
      });

      const label = activeCategory === "avatar" ? "avatar file(s)" : "video file(s)";
      summaryLine.textContent = "Showing " + filtered.length + " " + label;

      if (!filtered.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="muted">No matching files found.</td></tr>';
        return;
      }

      tbody.innerHTML = filtered.map((item) => {
        const modified = item.updatedAt ? new Date(item.updatedAt).toLocaleString() : "-";
        const safeFile = String(item.fileName || "");
        const safeUrl = String(item.url || "#");
        const isAvatar = item.category === "avatar";
        const previewHtml = isAvatar
          ? "<img class='thumb-avatar' src='" + safeUrl + "' alt='" + safeFile + "' loading='lazy' />"
          : "<video class='thumb' src='" + safeUrl + "#t=0.5' preload='metadata' muted playsinline></video>";
        const badgeHtml = isAvatar
          ? "<span class='kind-badge kind-avatar'>Avatar</span>"
          : "<span class='kind-badge kind-video'>Video</span>";

        return "<tr>" +
          "<td>" +
            "<div class='file-cell'>" +
              "<a class='thumb-link' href='" + safeUrl + "' target='_blank' rel='noopener' title='Open file'>" +
                previewHtml +
              "</a>" +
              "<div>" +
                "<a class='open-link' href='" + safeUrl + "' target='_blank' rel='noopener'>" + safeFile + "</a>" +
                badgeHtml +
              "</div>" +
            "</div>" +
          "</td>" +
          "<td>" + (item.title || "-") + "</td>" +
          "<td class='muted'>" + (item.ownerHandle || "-") + "</td>" +
          "<td>" + fmtSize(item.sizeBytes) + "</td>" +
          "<td class='muted'>" + modified + "</td>" +
          "<td>" +
            "<div class='actions'>" +
              "<a class='open-link' href='" + safeUrl + "' target='_blank' rel='noopener'>Open</a>" +
              "<button type='button' class='btn-danger delete-file-btn' data-file='" + safeFile.replace(/'/g, "&#39;") + "' data-category='" + (item.category || "video") + "'>Delete</button>" +
            "</div>" +
          "</td>" +
        "</tr>";
      }).join("");

      tbody.querySelectorAll(".delete-file-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const fileName = btn.getAttribute("data-file");
          const category = btn.getAttribute("data-category") || "video";
          const found = allItems.find((i) => i.fileName === fileName && i.category === category) || {
            fileName,
            category
          };
          openDeleteModal(found);
        });
      });
    }

    async function loadStorage() {
      summaryLine.textContent = "Loading storage files...";
      try {
        const res = await fetch("/api/storage");
        const data = await res.json();
        if (!res.ok) {
          summaryLine.textContent = data.error || "Could not load storage.";
          tbody.innerHTML = "";
          return;
        }
        allItems = Array.isArray(data.items) ? data.items : [];
        renderRows();
      } catch (err) {
        summaryLine.textContent = "Error: " + err.message;
      }
    }

    document.getElementById("load-btn").addEventListener("click", loadStorage);
    document.getElementById("refresh-btn").addEventListener("click", loadStorage);
    searchInput.addEventListener("input", renderRows);
    loadStorage();
  </script>
</body>
</html>`;
}

function parseMultipartBuffer(buffer, contentType) {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!match) return { fields: {}, file: null };
  const boundary = match[1] || match[2];
  const boundaryBuf = Buffer.from(`--${boundary}`);

  const fields = {};
  let file = null;

  let start = buffer.indexOf(boundaryBuf);
  while (start !== -1) {
    start += boundaryBuf.length;
    if (buffer.slice(start, start + 2).equals(Buffer.from("--"))) break;
    if (buffer.slice(start, start + 2).equals(Buffer.from("\r\n"))) start += 2;

    const nextBoundary = buffer.indexOf(boundaryBuf, start);
    if (nextBoundary === -1) break;

    let part = buffer.slice(start, nextBoundary);
    if (part.slice(part.length - 2).equals(Buffer.from("\r\n"))) {
      part = part.slice(0, part.length - 2);
    }

    const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
    if (headerEnd === -1) {
      start = nextBoundary;
      continue;
    }

    const headersText = part.slice(0, headerEnd).toString("utf8");
    const bodyBuf = part.slice(headerEnd + 4);

    const nameMatch = headersText.match(/name="([^"]+)"/i);
    const filenameMatch = headersText.match(/filename="([^"]*)"/i);
    const mimeMatch = headersText.match(/Content-Type:\s*([^\r\n]+)/i);

    const fieldName = nameMatch ? nameMatch[1] : "";
    if (filenameMatch && filenameMatch[1]) {
      file = {
        fieldName,
        originalName: filenameMatch[1],
        mimeType: mimeMatch ? mimeMatch[1].trim() : "video/mp4",
        data: bodyBuf
      };
    } else if (fieldName) {
      fields[fieldName] = bodyBuf.toString("utf8");
    }

    start = nextBoundary;
  }

  return { fields, file };
}

const MIME_MAP = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".ogg": "video/ogg",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

function buildUserBundle(user) {
  const safeUser = sanitizePublicUser(user);
  if (!safeUser) return null;

  const uEmail = String(safeUser.email || "").trim().toLowerCase();
  const uHandle = normalizeHandle(safeUser.handle || "").toLowerCase();

  const belongsToUser = (item) => {
    const itemEmail = String(item?.email || item?.ownerEmail || "").trim().toLowerCase();
    const itemHandle = normalizeHandle(item?.handle || "").toLowerCase();
    return Boolean((uEmail && itemEmail === uEmail) || (uHandle && itemHandle === uHandle));
  };

  const posts = readArray(postsStore)
    .filter(belongsToUser)
    .map((post) => ({
      ...post,
      email: String(post?.email || post?.ownerEmail || "").trim().toLowerCase(),
      handle: normalizeHandle(post?.handle || ""),
      avatar: normalizeMediaSrc(post?.avatar || "") || String(post?.avatar || "").trim(),
      src: normalizeMediaSrc(post?.src || "")
    }));

  const clips = readArray(videosStore)
    .filter(belongsToUser)
    .map((clip) => ({
      ...clip,
      email: String(clip?.email || clip?.ownerEmail || "").trim().toLowerCase(),
      handle: normalizeHandle(clip?.handle || ""),
      avatar: normalizeMediaSrc(clip?.avatar || "") || String(clip?.avatar || "").trim(),
      src: normalizeMediaSrc(clip?.src)
    }));

  const messages = readArray(inboxStore).filter((msg) => {
    const senderEmail = String(msg?.senderEmail || "").trim().toLowerCase();
    const recipientEmail = String(msg?.recipientEmail || "").trim().toLowerCase();
    const senderHandle = normalizeHandle(msg?.sender || "").toLowerCase();
    const recipientHandle = normalizeHandle(msg?.recipient || "").toLowerCase();
    return Boolean(
      (uEmail && (senderEmail === uEmail || recipientEmail === uEmail)) ||
      (uHandle && (senderHandle === uHandle || recipientHandle === uHandle))
    );
  });

  return {
    user: safeUser,
    posts,
    clips,
    messages
  };
}

async function handleWebRequest(req) {
  ensureStorageReady();

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const url = new URL(req.url);

  if (req.method === "GET" && url.pathname === "/admin") {
    return new Response(renderAdminDashboardHtml(), {
      status: 200,
      headers: corsHeaders({ "Content-Type": "text/html; charset=utf-8" })
    });
  }

  if (req.method === "GET" && url.pathname === "/storage") {
    return new Response(renderStorageDashboardHtml(), {
      status: 200,
      headers: corsHeaders({ "Content-Type": "text/html; charset=utf-8" })
    });
  }

  if (req.method === "GET" && url.pathname === "/health") {
    const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
    const freeMemMb = Math.round(os.freemem() / (1024 * 1024));
    const usedMemMb = totalMemMb - freeMemMb;
    const processRssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));

    const videoFiles = fs.existsSync(UPLOADS_DIR)
      ? fs.readdirSync(UPLOADS_DIR, { withFileTypes: true }).filter((e) => e.isFile())
      : [];
    const avatarFiles = fs.existsSync(AVATARS_DIR)
      ? fs.readdirSync(AVATARS_DIR, { withFileTypes: true }).filter((e) => e.isFile())
      : [];
    const allFiles = [...videoFiles, ...avatarFiles];
    const storageBytes =
      videoFiles.reduce((sum, entry) => {
        try {
          return sum + fs.statSync(path.join(UPLOADS_DIR, entry.name)).size;
        } catch {
          return sum;
        }
      }, 0) +
      avatarFiles.reduce((sum, entry) => {
        try {
          return sum + fs.statSync(path.join(AVATARS_DIR, entry.name)).size;
        } catch {
          return sum;
        }
      }, 0);

    return jsonResponse({
      status: "OPTIMAL",
      uptimeSeconds: Math.floor(process.uptime()),
      memory: {
        gatewayRssMb: processRssMb,
        systemUsedMb: usedMemMb,
        systemTotalMb: totalMemMb
      },
      storage: {
        fileCount: allFiles.length,
        videoCount: videoFiles.length,
        avatarCount: avatarFiles.length,
        usedMb: Number((storageBytes / (1024 * 1024)).toFixed(2))
      },
      records: {
        users: readArray(usersStore).length,
        posts: readArray(postsStore).length,
        clips: readArray(videosStore).length,
        messages: readArray(inboxStore).length
      }
    }, 200);
  }

  if (req.method === "GET" && url.pathname === "/api/storage") {
    try {
      const categoryFilter = String(url.searchParams.get("category") || "all").toLowerCase();
      const clips = readArray(videosStore);
      const users = readArray(usersStore);

      const metaByFile = new Map();
      for (const clip of clips) {
        const clipUrl = String(clip?.src || "");
        const base = path.basename(clipUrl.split("?")[0]);
        if (base) metaByFile.set(base, clip);
      }

      const avatarUserByFile = new Map();
      for (const u of users) {
        const avUrl = String(u?.avatar || "");
        const base = path.basename(avUrl.split("?")[0]);
        if (base) avatarUserByFile.set(base, u);
      }

      const items = [];

      if (fs.existsSync(UPLOADS_DIR)) {
        for (const entry of fs.readdirSync(UPLOADS_DIR, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const fullPath = path.join(UPLOADS_DIR, entry.name);
          const stat = fs.statSync(fullPath);
          const isAv = isAvatarFileName(entry.name);
          const category = isAv ? "avatar" : "video";
          const clipMeta = metaByFile.get(entry.name) || {};
          const avUser = avatarUserByFile.get(entry.name) || {};

          items.push({
            fileName: entry.name,
            category,
            url: isAv
              ? `/uploads/avatars/${encodeURIComponent(entry.name)}`
              : `/uploads/${encodeURIComponent(entry.name)}`,
            sizeBytes: stat.size,
            updatedAt: stat.mtime.toISOString(),
            title: isAv
              ? `Avatar — ${avUser.name || avUser.handle || entry.name}`
              : clipMeta.title || clipMeta.name || entry.name,
            ownerHandle: isAv
              ? avUser.handle || avUser.name || "-"
              : clipMeta.handle || clipMeta.author || "-",
            clipId: clipMeta.id || null
          });
        }
      }

      if (fs.existsSync(AVATARS_DIR)) {
        for (const entry of fs.readdirSync(AVATARS_DIR, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const fullPath = path.join(AVATARS_DIR, entry.name);
          const stat = fs.statSync(fullPath);
          const avUser = avatarUserByFile.get(entry.name) || {};

          items.push({
            fileName: entry.name,
            category: "avatar",
            url: `/uploads/avatars/${encodeURIComponent(entry.name)}`,
            sizeBytes: stat.size,
            updatedAt: stat.mtime.toISOString(),
            title: `Avatar — ${avUser.name || avUser.handle || entry.name}`,
            ownerHandle: avUser.handle || avUser.name || "-",
            clipId: null
          });
        }
      }

      const filteredItems =
        categoryFilter === "avatar" || categoryFilter === "video"
          ? items.filter((it) => it.category === categoryFilter)
          : items;

      filteredItems.sort((a, b) => {
        const timeA = Date.parse(a.updatedAt || 0) || 0;
        const timeB = Date.parse(b.updatedAt || 0) || 0;
        return timeB - timeA;
      });

      return jsonResponse(
        {
          ok: true,
          uploadsDir: "./uploads",
          avatarsDir: "./uploads/avatars",
          items: filteredItems
        },
        200
      );
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  if (req.method === "POST" && url.pathname === "/api/storage/delete") {
    try {
      const rawBuf = await readRequestBufferWithLimit(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(rawBuf.toString("utf8") || "{}");
      if (!isOwner(body.ownerEmail)) {
        return jsonResponse({ error: "Owner access required" }, 403);
      }

      const safeName = path.basename(String(body.fileName || "").trim());
      if (!safeName || safeName === "." || safeName === "..") {
        return jsonResponse({ error: "Invalid file name" }, 400);
      }

      const resolved = resolveUploadedFilePath(safeName, body.category || "");
      if (resolved && fs.existsSync(resolved.filePath)) {
        await fs.promises.unlink(resolved.filePath);
      }

      if (resolved?.category === "avatar" || isAvatarFileName(safeName)) {
        const { flush: flushUsers } = usersStore.mutate((state) => {
          if (!Array.isArray(state)) return;
          for (const u of state) {
            const avBase = path.basename(String(u?.avatar || "").split("?")[0]);
            if (avBase === safeName) {
              u.avatar = "";
            }
          }
        });
        await flushUsers();
      } else {
        const { flush } = videosStore.mutate((state) => {
          const currentClips = Array.isArray(state) ? state : [];
          const remainingClips = currentClips.filter((clip) => {
            const clipUrl = String(clip?.src || "");
            const base = path.basename(clipUrl.split("?")[0]);
            return base !== safeName;
          });
          state.length = 0;
          state.push(...remainingClips);
        });
        await flush();
      }

      return jsonResponse({ ok: true, deleted: safeName }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  if (req.method === "GET" && url.pathname === "/inbox") {
    const viewerEmail = String(url.searchParams.get("email") || "").trim().toLowerCase();
    const viewerHandle = normalizeHandle(url.searchParams.get("handle") || "").toLowerCase();
    const allMessages = readArray(inboxStore);

    if (!viewerEmail && !viewerHandle) {
      return jsonResponse({ messages: allMessages }, 200);
    }

    const scoped = allMessages.filter((msg) => {
      const senderEmail = String(msg?.senderEmail || "").trim().toLowerCase();
      const senderHandle = normalizeHandle(msg?.sender || "").toLowerCase();
      const recipientHandle = normalizeHandle(msg?.recipient || "").toLowerCase();
      const recipientEmail = String(msg?.recipientEmail || "").trim().toLowerCase();

      return (
        (viewerEmail && (senderEmail === viewerEmail || recipientEmail === viewerEmail)) ||
        (viewerHandle && (senderHandle === viewerHandle || recipientHandle === viewerHandle))
      );
    });

    return jsonResponse({ messages: scoped }, 200);
  }

  if (req.method === "POST" && url.pathname === "/inbox") {
    try {
      const rawBuf = await readRequestBufferWithLimit(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(rawBuf.toString("utf8") || "{}");
      const text = String(body.text || "").trim();
      if (!text) {
        return jsonResponse({ error: "Message text is required" }, 400);
      }

      const message = {
        id: String(body.id || `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
        sender: String(body.sender || "Member").trim() || "Member",
        senderEmail: String(body.senderEmail || "").trim().toLowerCase(),
        recipient: normalizeHandle(body.recipient || "") || String(body.recipient || "@member").trim(),
        recipientEmail: String(body.recipientEmail || "").trim().toLowerCase(),
        text,
        time: String(body.time || new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })),
        createdAt: new Date().toISOString()
      };

      const { flush } = inboxStore.mutate((state) => {
        if (!Array.isArray(state)) return;
        const idx = state.findIndex((m) => String(m.id) === String(message.id));
        if (idx === -1) {
          state.unshift(message);
        } else {
          state[idx] = { ...state[idx], ...message };
        }
      });
      await flush();

      return jsonResponse({ ok: true, message }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  if (req.method === "POST" && url.pathname === "/identity/send-code") {
    try {
      const rawBuf = await readRequestBufferWithLimit(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(rawBuf.toString("utf8") || "{}");
      const cleanEmail = String(body.email || "").trim().toLowerCase();
      const cleanPhone = normalizePhone(body.phone || "");
      const purpose = String(body.purpose || "auth").trim().toLowerCase();
      const targetKey = buildTargetKey({ email: cleanEmail, phone: cleanPhone });

      if (!targetKey) {
        return jsonResponse({ ok: false, error: "Valid email or phone number is required." }, 400);
      }

      const users = readArray(usersStore);
      const existing = users.find((u) =>
        matchesUserIdentifier(u, { email: cleanEmail, phone: cleanPhone })
      );

      if (existing?.banned) {
        return jsonResponse({ ok: false, banned: true, error: "This account is banned." }, 403);
      }

      if (purpose === "signup" && existing) {
        return jsonResponse(
          {
            ok: false,
            error: "An account with this email or phone already exists. Please log in instead."
          },
          409
        );
      }

      const quota = await consumeDailyOtpQuota(targetKey);
      if (!quota.allowed) {
        return jsonResponse(
          { ok: false, limitReached: true, error: quota.message },
          429
        );
      }

      const code = String(crypto.randomInt(100000, 1000000));
      const delivery = cleanPhone
        ? await sendGlobalSmsWithFallback(cleanPhone, code)
        : await sendGlobalEmailWithFallback(cleanEmail, code);

      if (!delivery.ok) {
        return jsonResponse(
          { ok: false, error: delivery.error || "Delivery failed." },
          delivery.notConfigured ? 503 : 502
        );
      }

      const { flush } = otpStore.mutate((s) => {
        const state = s && typeof s === "object" ? s : { codes: {}, dailyUsage: {} };
        state.codes = state.codes && typeof state.codes === "object" ? state.codes : {};
        state.codes[targetKey] = {
          codeHash: hashSecret(code),
          expiresAt: Date.now() + OTP_TTL_MS,
          purpose,
          verified: false
        };
      });
      await flush();

      return jsonResponse(
        {
          ok: true,
          remainingCodesToday: quota.remaining,
          expiresInSeconds: Math.floor(OTP_TTL_MS / 1000)
        },
        200
      );
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message }, 500);
    }
  }

  if (req.method === "POST" && url.pathname === "/identity/verify-code") {
    try {
      const rawBuf = await readRequestBufferWithLimit(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(rawBuf.toString("utf8") || "{}");
      const cleanEmail = String(body.email || "").trim().toLowerCase();
      const cleanPhone = normalizePhone(body.phone || "");
      const code = String(body.code || "").trim();
      const targetKey = buildTargetKey({ email: cleanEmail, phone: cleanPhone });

      if (!targetKey || !code) {
        return jsonResponse(
          { ok: false, error: "Email/phone and verification code are required." },
          400
        );
      }

      const state = otpStore.getState() || { codes: {}, dailyUsage: {} };
      const entry = state.codes?.[targetKey];
      if (!entry || Date.now() > Number(entry.expiresAt || 0)) {
        const { flush } = otpStore.mutate((s) => {
          if (s?.codes) delete s.codes[targetKey];
        });
        await flush();
        return jsonResponse(
          { ok: false, error: "Verification code expired. Request a new code." },
          400
        );
      }

      if (!verifySecret(code, entry.codeHash)) {
        return jsonResponse({ ok: false, error: "Invalid verification code." }, 400);
      }

      const { flush } = otpStore.mutate((s) => {
        if (s?.codes?.[targetKey]) {
          s.codes[targetKey] = { ...s.codes[targetKey], verified: true };
        }
      });
      await flush();
      return jsonResponse({ ok: true, verified: true }, 200);
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message }, 500);
    }
  }

  if (req.method === "GET" && url.pathname === "/identity/avatars") {
    const users = readArray(usersStore);
    const avatars = users
      .filter((u) => u && !u.banned && String(u.avatar || "").trim())
      .map((u) => ({
        uid: u.uid || "",
        name: u.name || "",
        handle: normalizeHandle(u.handle || ""),
        email: String(u.email || "").trim().toLowerCase(),
        avatar: normalizeMediaSrc(u.avatar || "") || String(u.avatar || "").trim(),
        updatedAt: u.lastSeenAt || u.updatedAt || ""
      }));
    return jsonResponse({ ok: true, avatars }, 200);
  }

  if (req.method === "POST" && url.pathname === "/identity/avatar") {
    try {
      const contentType = req.headers.get("content-type") || "";
      const rawBuf = await readRequestBufferWithLimit(req, MAX_AVATAR_SIZE_BYTES + 1024 * 1024);

      let uid = "";
      let email = "";
      let phone = "";
      let handle = "";
      let fileBuf = null;
      let ext = ".jpg";

      if (contentType.includes("multipart/form-data")) {
        const parsed = parseMultipartBuffer(rawBuf, contentType);
        uid = String(parsed.fields.uid || "").trim();
        email = String(parsed.fields.email || "").trim().toLowerCase();
        phone = normalizePhone(parsed.fields.phone || "");
        handle = normalizeHandle(parsed.fields.handle || "");
        if (parsed.file && parsed.file.data.length > 0) {
          fileBuf = parsed.file.data;
          const mimeExtMap = {
            "image/jpeg": ".jpg",
            "image/png": ".png",
            "image/webp": ".webp",
            "image/gif": ".gif"
          };
          ext =
            path.extname(parsed.file.originalName || "").toLowerCase() ||
            mimeExtMap[String(parsed.file.mimeType || "").toLowerCase()] ||
            ".jpg";
        }
      } else {
        const body = JSON.parse(rawBuf.toString("utf8") || "{}");
        uid = String(body.uid || "").trim();
        email = String(body.email || "").trim().toLowerCase();
        phone = normalizePhone(body.phone || "");
        handle = normalizeHandle(body.handle || "");
        const dataUrl = String(body.dataUrl || body.avatar || "").trim();
        const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (match) {
          const mime = match[1].toLowerCase();
          const mimeToExt = {
            "image/jpeg": ".jpg",
            "image/jpg": ".jpg",
            "image/png": ".png",
            "image/webp": ".webp",
            "image/gif": ".gif"
          };
          ext = mimeToExt[mime] || ".jpg";
          fileBuf = Buffer.from(match[2], "base64");
        }
      }

      if (!fileBuf || fileBuf.length === 0) {
        return jsonResponse({ ok: false, error: "Valid image file or dataUrl is required." }, 400);
      }

      if (fileBuf.length > MAX_AVATAR_SIZE_BYTES) {
        return jsonResponse({ ok: false, error: MAX_AVATAR_SIZE_MESSAGE }, 413);
      }

      if (!uid && !email && !phone && !handle) {
        return jsonResponse({ ok: false, error: "User uid, email, phone, or handle is required." }, 400);
      }

      const storedName = `avatar-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext}`;
      await fs.promises.writeFile(path.join(AVATARS_DIR, storedName), fileBuf);
      const avatarUrl = `/uploads/avatars/${storedName}`;

      const { result: updatedUser, flush } = usersStore.mutate((state) => {
        const list = Array.isArray(state) ? state : [];
        const idx = list.findIndex((u) => matchesUserIdentifier(u, { uid, email, phone, handle }));
        const nowIso = new Date().toISOString();
        if (idx === -1) {
          const fallbackName =
            email ? email.split("@")[0].replace(/[._-]+/g, " ") : handle.replace(/^@/, "") || "Member";
          const createdRec = {
            uid: uid || `id_${email || phone || handle.replace(/^@/, "")}`,
            name: fallbackName,
            email: email || "",
            phone: phone || "",
            provider: email ? "email" : phone ? "phone" : "handle",
            handle: handle || "@member",
            bio: "Member of Vezlivo • Create • Share • Connect",
            avatar: avatarUrl,
            banned: false,
            createdAt: nowIso,
            lastSeenAt: nowIso,
            updatedAt: nowIso
          };
          list.unshift(createdRec);
          return createdRec;
        }
        const nextRec = {
          ...list[idx],
          email: list[idx].email || email || "",
          phone: list[idx].phone || phone || "",
          handle: normalizeHandle(list[idx].handle || handle || "@member"),
          avatar: avatarUrl,
          lastSeenAt: nowIso,
          updatedAt: nowIso
        };
        list[idx] = nextRec;
        return nextRec;
      });
      await flush();

      return jsonResponse(
        {
          ok: true,
          avatar: avatarUrl,
          url: avatarUrl,
          user: updatedUser ? sanitizePublicUser(updatedUser) : null
        },
        200
      );
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message }, 500);
    }
  }

  if (req.method === "GET" && url.pathname === "/identity/profile") {
    const queryUid = url.searchParams.get("uid") || "";
    const queryEmail = String(url.searchParams.get("email") || "").trim().toLowerCase();
    const queryPhone = normalizePhone(url.searchParams.get("phone") || "");
    const queryHandle = normalizeHandle(url.searchParams.get("handle") || "").toLowerCase();

    if (!queryUid && !queryEmail && !queryPhone && !queryHandle) {
      return jsonResponse({ error: "uid, email, phone, or handle is required" }, 400);
    }

    const users = readArray(usersStore);
    const match = users.find((u) =>
      matchesUserIdentifier(u, { uid: queryUid, email: queryEmail, phone: queryPhone, handle: queryHandle })
    );

    if (!match) {
      return jsonResponse({ ok: false, error: "Profile not found" }, 404);
    }

    if (match.banned) {
      return jsonResponse({ ok: false, banned: true, error: "This account is banned." }, 403);
    }

    return jsonResponse({ ok: true, user: sanitizePublicUser(match) }, 200);
  }

  // Cross-device full hydration endpoint: returns user profile + user's posts, clips, and messages
  if (req.method === "GET" && url.pathname === "/identity/me") {
    const queryUid = url.searchParams.get("uid") || "";
    const queryEmail = String(url.searchParams.get("email") || "").trim().toLowerCase();
    const queryPhone = normalizePhone(url.searchParams.get("phone") || "");
    const queryHandle = normalizeHandle(url.searchParams.get("handle") || "").toLowerCase();

    if (!queryUid && !queryEmail && !queryPhone && !queryHandle) {
      return jsonResponse({ ok: false, error: "uid, email, phone, or handle is required" }, 400);
    }

    const users = readArray(usersStore);
    const match = users.find((u) =>
      matchesUserIdentifier(u, { uid: queryUid, email: queryEmail, phone: queryPhone, handle: queryHandle })
    );

    if (!match) {
      return jsonResponse({ ok: false, error: "Account not found" }, 404);
    }

    if (match.banned) {
      return jsonResponse({ ok: false, banned: true, error: "This account is banned." }, 403);
    }

    const bundle = buildUserBundle(match);
    return jsonResponse({ ok: true, ...bundle }, 200);
  }

  if (req.method === "POST" && url.pathname === "/identity/login") {
    try {
      const rawBuf = await readRequestBufferWithLimit(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(rawBuf.toString("utf8") || "{}");
      const rawIdentifier = String(body.identifier || body.email || body.phone || "").trim();
      const cleanEmail = rawIdentifier.includes("@")
        ? rawIdentifier.toLowerCase()
        : String(body.email || "").trim().toLowerCase();
      const cleanPhone = !rawIdentifier.includes("@")
        ? normalizePhone(rawIdentifier)
        : normalizePhone(body.phone || "");
      const password = String(body.password ?? "");

      if ((!cleanEmail && !cleanPhone) || !password) {
        return jsonResponse({ ok: false, error: "Email or phone and password are required" }, 400);
      }

      const users = readArray(usersStore);
      const idx = users.findIndex((u) =>
        matchesUserIdentifier(u, { email: cleanEmail, phone: cleanPhone })
      );
      if (idx === -1) {
        return jsonResponse({ ok: false, error: "Account not found. Please sign up first." }, 401);
      }

      const existing = users[idx];
      if (existing.banned) {
        return jsonResponse({ ok: false, banned: true, error: "This account is banned." }, 403);
      }

      const storedHash = existing.passwordHash || existing.password || "";
      const pwOk = storedHash ? verifySecret(password, storedHash) : false;

      if (!pwOk) {
        return jsonResponse({ ok: false, error: "Incorrect password." }, 401);
      }

      const { result: updated, flush } = usersStore.mutate((state) => {
        const list = Array.isArray(state) ? state : [];
        const targetIdx = list.findIndex((u) =>
          matchesUserIdentifier(u, { email: cleanEmail, phone: cleanPhone })
        );
        if (targetIdx === -1) return null;
        const nextUser = {
          ...list[targetIdx],
          lastSeenAt: new Date().toISOString()
        };
        list[targetIdx] = nextUser;
        return nextUser;
      });
      await flush();

      const bundle = buildUserBundle(updated || existing);
      return jsonResponse({ ok: true, ...bundle }, 200);
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message }, 500);
    }
  }

  if (req.method === "POST" && url.pathname === "/identity/sync") {
    try {
      const rawBuf = await readRequestBufferWithLimit(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(rawBuf.toString("utf8") || "{}");
      const cleanUid = String(body.uid || "").trim();
      const cleanEmail = String(body.email || "").trim().toLowerCase();
      const cleanPhone = normalizePhone(body.phone || "");
      const previousEmail = String(body.previousEmail || "").trim().toLowerCase();
      const cleanHandle = normalizeHandle(body.handle || "");

      if (!cleanUid && !cleanEmail && !cleanPhone && !previousEmail && !cleanHandle) {
        return jsonResponse({ error: "uid, email, phone, or handle is required" }, 400);
      }

      const users = readArray(usersStore);
      const existingCheck = users.find(
        (u) =>
          matchesUserIdentifier(u, { uid: cleanUid, email: cleanEmail, phone: cleanPhone }) ||
          (previousEmail && String(u?.email || "").trim().toLowerCase() === previousEmail)
      );

      if (existingCheck?.banned) {
        return jsonResponse({ banned: true, error: "This account is banned." }, 403);
      }

      const providedPassword = typeof body.password === "string" ? body.password : "";
      if (existingCheck && providedPassword) {
        const storedCred = existingCheck.passwordHash || existingCheck.password || "";
        const matchesExisting = storedCred ? verifySecret(providedPassword, storedCred) : false;
        if (!matchesExisting) {
          return jsonResponse({ ok: false, error: "Incorrect password for existing account." }, 401);
        }
      }

      const prevEmail = String(existingCheck?.email || "").trim().toLowerCase();
      const prevPhone = normalizePhone(existingCheck?.phone || "");
      const isChangingEmail = Boolean(cleanEmail && prevEmail && cleanEmail !== prevEmail);
      const isChangingOrAddingPhone = Boolean(cleanPhone && cleanPhone !== prevPhone);

      if (isChangingEmail) {
        if (!hasVerifiedCode({ email: cleanEmail })) {
          return jsonResponse(
            {
              ok: false,
              requiresVerification: true,
              error: "Verify your new email address with a code before changing email."
            },
            403
          );
        }
        const emailOwnerConflict = users.find(
          (u) =>
            u !== existingCheck &&
            String(u?.email || "").trim().toLowerCase() === cleanEmail
        );
        if (emailOwnerConflict) {
          return jsonResponse(
            { ok: false, error: "That email address is already linked to another account." },
            409
          );
        }
      }

      if (isChangingOrAddingPhone) {
        if (!hasVerifiedCode({ phone: cleanPhone })) {
          return jsonResponse(
            {
              ok: false,
              requiresVerification: true,
              error: "Verify your phone number with a code before saving it."
            },
            403
          );
        }
        const phoneOwnerConflict = users.find(
          (u) =>
            u !== existingCheck &&
            normalizePhone(u?.phone || "") === cleanPhone
        );
        if (phoneOwnerConflict) {
          return jsonResponse(
            { ok: false, error: "That phone number is already linked to another account." },
            409
          );
        }
      }

      const { result: record, flush } = usersStore.mutate((state) => {
        const list = Array.isArray(state) ? state : [];
        const idx = list.findIndex(
          (u) =>
            matchesUserIdentifier(u, { uid: cleanUid, email: cleanEmail, phone: cleanPhone }) ||
            (previousEmail && String(u?.email || "").trim().toLowerCase() === previousEmail)
        );
        const existing = idx !== -1 ? list[idx] : null;
        const hasExplicitAvatarField = Object.prototype.hasOwnProperty.call(body, "avatar");
        const requestedAvatar = hasExplicitAvatarField
          ? normalizeMediaSrc(body.avatar || "") || String(body.avatar || "").trim()
          : "";
        const existingAvatar = normalizeMediaSrc(existing?.avatar || "") || String(existing?.avatar || "").trim();
        const nextAvatar =
          requestedAvatar && !requestedAvatar.startsWith("data:")
            ? requestedAvatar
            : existingAvatar || requestedAvatar || "";

        const nextPasswordHash =
          typeof body.password === "string" && body.password.length >= 4
            ? hashSecret(body.password)
            : existing?.passwordHash || (existing?.password ? hashSecret(existing.password) : undefined);

        const nextLikedIds = Array.isArray(body.likedIds)
          ? body.likedIds
          : Array.isArray(existing?.likedIds)
          ? existing.likedIds
          : [];

        const nextFavoritedIds = Array.isArray(body.favoritedIds)
          ? body.favoritedIds
          : Array.isArray(existing?.favoritedIds)
          ? existing.favoritedIds
          : [];

        const nextSettings =
          body.settings && typeof body.settings === "object"
            ? { ...(existing?.settings || {}), ...body.settings }
            : existing?.settings;

        const { password: _ignoredPlainPw, ...existingSafe } = existing || {};

        const nextRecord = {
          ...existingSafe,
          uid: existing?.uid || cleanUid || `id_${cleanEmail || cleanPhone || cleanHandle.replace(/^@/, "")}`,
          name: String(body.name || existing?.name || "Member").trim(),
          email: cleanEmail || existing?.email || "",
          phone: cleanPhone || existing?.phone || "",
          provider: body.provider || existing?.provider || "email",
          handle: normalizeHandle(cleanHandle || existing?.handle || "@member"),
          age: Number(body.age ?? existing?.age ?? 0) || null,
          bio:
            typeof body.bio === "string" && body.bio.trim()
              ? body.bio
              : existing?.bio || body.bio || "Member of Vezlivo • Create • Share • Connect",
          avatar: nextAvatar,
          likedIds: nextLikedIds,
          favoritedIds: nextFavoritedIds,
          ...(nextSettings ? { settings: nextSettings } : {}),
          ...(nextPasswordHash ? { passwordHash: nextPasswordHash } : {}),
          banned: false,
          createdAt: existing?.createdAt || new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };

        if (idx === -1) {
          list.unshift(nextRecord);
        } else {
          list[idx] = { ...existingSafe, ...nextRecord };
        }
        return nextRecord;
      });

      await flush();

      if (isChangingEmail) {
        await consumeVerifiedCode({ email: cleanEmail });
      }
      if (isChangingOrAddingPhone) {
        await consumeVerifiedCode({ phone: cleanPhone });
      }

      const bundle = buildUserBundle(record);
      return jsonResponse({ ok: true, banned: false, ...bundle }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  if (req.method === "GET" && url.pathname === "/identity/users") {
    const requesterEmail = url.searchParams.get("ownerEmail") || "";
    if (!isOwner(requesterEmail)) {
      return jsonResponse({ error: "Owner access required" }, 403);
    }
    return jsonResponse({ users: readArray(usersStore).map(sanitizePublicUser) }, 200);
  }

  if (req.method === "POST" && url.pathname === "/identity/ban") {
    try {
      const rawBuf = await readRequestBufferWithLimit(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(rawBuf.toString("utf8") || "{}");
      if (!isOwner(body.ownerEmail)) {
        return jsonResponse({ error: "Owner access required" }, 403);
      }

      const targetEmail = String(body.email || "").trim().toLowerCase();
      if (!targetEmail || isOwner(targetEmail)) {
        return jsonResponse({ error: "Invalid target email" }, 400);
      }

      const nextBanned = Boolean(body.banned);
      const { flush } = usersStore.mutate((state) => {
        const list = Array.isArray(state) ? state : [];
        const idx = list.findIndex((u) => String(u.email || "").toLowerCase() === targetEmail);

        if (idx === -1) {
          list.unshift({
            uid: `email_${targetEmail}`,
            name: "Member",
            email: targetEmail,
            handle: "@member",
            banned: nextBanned,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          });
        } else {
          list[idx] = {
            ...list[idx],
            banned: nextBanned,
            updatedAt: new Date().toISOString()
          };
        }
      });

      await flush();
      return jsonResponse({ ok: true, email: targetEmail, banned: nextBanned }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  if ((req.method === "GET" || req.method === "HEAD") && url.pathname.startsWith("/uploads/")) {
    const isAvRoute = url.pathname.startsWith("/uploads/avatars/");
    const rawRel = url.pathname.replace(isAvRoute ? /^\/uploads\/avatars\// : /^\/uploads\//, "");
    let decodedName = "";
    try {
      decodedName = decodeURIComponent(rawRel);
    } catch {
      decodedName = path.basename(rawRel);
    }
    const resolved = resolveUploadedFilePath(decodedName, isAvRoute ? "avatar" : "");
    if (!resolved || !fs.existsSync(resolved.filePath)) {
      return jsonResponse({ error: "File not found" }, 404);
    }

    const filePath = resolved.filePath;
    const safeName = path.basename(filePath);
    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const ext = path.extname(safeName).toLowerCase();
    const contentType = MIME_MAP[ext] || "application/octet-stream";

    if (req.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": contentType,
          "Content-Length": String(fileSize),
          "Accept-Ranges": "bytes",
          "Cache-Control": "public, max-age=3600"
        })
      });
    }

    const rangeHeader = req.headers.get("range");

    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d*)-(\d*)/i);
      const start = match && match[1] ? Number(match[1]) : 0;
      const end = match && match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;

      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
        return new Response(null, {
          status: 416,
          headers: corsHeaders({
            "Content-Range": `bytes */${fileSize}`,
            "Accept-Ranges": "bytes"
          })
        });
      }

      const chunkSize = end - start + 1;
      const nodeStream = fs.createReadStream(filePath, { start, end });

      return new Response(Readable.toWeb(nodeStream), {
        status: 206,
        headers: corsHeaders({
          "Content-Type": contentType,
          "Content-Length": String(chunkSize),
          "Content-Range": `bytes ${start}-${end}/${fileSize}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "public, max-age=3600"
        })
      });
    }

    const nodeStream = fs.createReadStream(filePath);
    return new Response(Readable.toWeb(nodeStream), {
      status: 200,
      headers: corsHeaders({
        "Content-Type": contentType,
        "Content-Length": String(fileSize),
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=3600"
      })
    });
  }

  if (req.method === "GET" && url.pathname === "/database") {
    const posts = readArray(postsStore).map((post) => ({
      ...post,
      email: String(post?.email || post?.ownerEmail || "").trim().toLowerCase(),
      handle: normalizeHandle(post?.handle || ""),
      avatar: normalizeMediaSrc(post?.avatar || "") || String(post?.avatar || "").trim(),
      src: normalizeMediaSrc(post?.src || ""),
      comments: Array.isArray(post?.comments) ? post.comments : []
    }));
    return jsonResponse({ posts }, 200);
  }

  if (req.method === "POST" && url.pathname === "/database") {
    try {
      const rawBuf = await readRequestBufferWithLimit(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(rawBuf.toString("utf8") || "{}");

      if (body.action === "create_post" && body.post) {
        const normalizedPost = {
          ...body.post,
          email: String(body.post?.email || body.post?.ownerEmail || "").trim().toLowerCase(),
          handle: normalizeHandle(body.post?.handle || ""),
          avatar: normalizeMediaSrc(body.post?.avatar || "") || String(body.post?.avatar || "").trim(),
          src: normalizeMediaSrc(body.post?.src || ""),
          comments: Array.isArray(body.post?.comments) ? body.post.comments : []
        };
        const { flush } = postsStore.mutate((state) => {
          if (!Array.isArray(state)) return;
          const idx = state.findIndex((p) => String(p.id) === String(normalizedPost.id));
          if (idx === -1) {
            state.unshift(normalizedPost);
          } else {
            state[idx] = { ...state[idx], ...normalizedPost };
          }
        });
        await flush();
        return jsonResponse({ ok: true, post: normalizedPost }, 200);
      }

      if (body.action === "add_comment") {
        const postId = String(body.postId || body.id || body.targetId || "").trim();
        const comment = normalizeCommentRecord(body.comment || body);
        if (!postId || !comment) {
          return jsonResponse({ error: "postId and comment text are required" }, 400);
        }

        let updatedPost = null;
        const { flush } = postsStore.mutate((state) => {
          if (!Array.isArray(state)) return;
          const idx = state.findIndex((p) => String(p.id) === postId);
          if (idx === -1) return;
          const existingComments = Array.isArray(state[idx].comments) ? state[idx].comments : [];
          const nextComments = [...existingComments, comment];
          updatedPost = {
            ...state[idx],
            comments: nextComments,
            commentsCount: nextComments.length
          };
          state[idx] = updatedPost;
        });
        await flush();

        if (!updatedPost) {
          return jsonResponse({ error: "Post not found" }, 404);
        }
        return jsonResponse({ ok: true, comment, post: updatedPost }, 200);
      }

      return jsonResponse({ error: "Invalid post payload" }, 400);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  if (req.method === "GET" && url.pathname === "/video") {
    const clips = readArray(videosStore).map((clip) => ({
      ...clip,
      email: String(clip?.email || clip?.ownerEmail || "").trim().toLowerCase(),
      handle: normalizeHandle(clip?.handle || ""),
      avatar: normalizeMediaSrc(clip?.avatar || "") || String(clip?.avatar || "").trim(),
      src: normalizeMediaSrc(clip?.src),
      comments: Array.isArray(clip?.comments) ? clip.comments : []
    }));
    return jsonResponse({ clips }, 200);
  }

  if (req.method === "POST" && url.pathname === "/video") {
    try {
      const contentType = req.headers.get("content-type") || "";
      const rawBuf = await readRequestBufferWithLimit(req, MAX_VIDEO_SIZE_BYTES + 2 * 1024 * 1024);

      if (!contentType.includes("multipart/form-data")) {
        const body = JSON.parse(rawBuf.toString("utf8") || "{}");

        if (body.action === "add_comment") {
          const clipId = String(body.clipId || body.videoId || body.id || body.targetId || "").trim();
          const comment = normalizeCommentRecord(body.comment || body);
          if (!clipId || !comment) {
            return jsonResponse({ error: "clipId and comment text are required" }, 400);
          }

          let updatedClip = null;
          const { flush } = videosStore.mutate((state) => {
            if (!Array.isArray(state)) return;
            const idx = state.findIndex((c) => String(c.id) === clipId);
            if (idx === -1) return;
            const existingComments = Array.isArray(state[idx].comments) ? state[idx].comments : [];
            const nextComments = [...existingComments, comment];
            updatedClip = {
              ...state[idx],
              comments: nextComments,
              commentsCount: nextComments.length
            };
            state[idx] = updatedClip;
          });
          await flush();

          if (!updatedClip) {
            return jsonResponse({ error: "Clip not found" }, 404);
          }
          return jsonResponse({ ok: true, comment, clip: updatedClip }, 200);
        }

        if (body.action === "create_clip" && body.clip) {
          const durationSec = extractDurationSeconds(body.clip, body);
          if (durationSec !== null && durationSec > MAX_VIDEO_DURATION_SECONDS) {
            return jsonResponse({ error: MAX_VIDEO_DURATION_MESSAGE }, 400);
          }
          const clipMeta = body.clip;
          const savedVideoUrl = normalizeMediaSrc(clipMeta.src || "");
          const users = readArray(usersStore);
          const resolvedEmail = String(clipMeta.email || clipMeta.ownerEmail || "").trim().toLowerCase();
          const matchedOwner = users.find((u) =>
            matchesUserIdentifier(u, { email: resolvedEmail, handle: clipMeta.handle || "" })
          );

          const finalClip = {
            ...clipMeta,
            email: resolvedEmail || String(matchedOwner?.email || "").trim().toLowerCase(),
            handle: normalizeHandle(matchedOwner?.handle || clipMeta.handle || "@member"),
            avatar:
              normalizeMediaSrc(matchedOwner?.avatar || "") ||
              normalizeMediaSrc(clipMeta.avatar || "") ||
              String(clipMeta.avatar || "").trim(),
            src: savedVideoUrl,
            comments: Array.isArray(clipMeta.comments) ? clipMeta.comments : []
          };

          const { flush } = videosStore.mutate((state) => {
            if (!Array.isArray(state)) return;
            const idx = state.findIndex((c) => String(c.id) === String(finalClip.id));
            if (idx === -1) {
              state.unshift(finalClip);
            } else {
              state[idx] = { ...state[idx], ...finalClip };
            }
          });
          await flush();
          return jsonResponse({ ok: true, clip: finalClip }, 200);
        }

        return jsonResponse({ error: "Invalid video payload" }, 400);
      }

      const parsed = parseMultipartBuffer(rawBuf, contentType);
      const ownerEmailFromForm = String(parsed.fields.ownerEmail || "").trim().toLowerCase();
      let clipMeta = null;
      if (parsed.fields.clip) {
        clipMeta = JSON.parse(parsed.fields.clip);
      }
      const durationSec = extractDurationSeconds(clipMeta || {}, parsed.fields || {});
      if (durationSec !== null && durationSec > MAX_VIDEO_DURATION_SECONDS) {
        return jsonResponse({ error: MAX_VIDEO_DURATION_MESSAGE }, 400);
      }

      if (!parsed.file || parsed.file.data.length === 0) {
        return jsonResponse({ error: "No video file received in multipart upload" }, 400);
      }

      if (parsed.file.data.length > MAX_VIDEO_SIZE_BYTES) {
        return jsonResponse({ error: MAX_VIDEO_SIZE_MESSAGE }, 413);
      }

      const ext = path.extname(parsed.file.originalName) || ".mp4";
      const storedName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
      await fs.promises.writeFile(path.join(UPLOADS_DIR, storedName), parsed.file.data);
      const savedVideoUrl = `/uploads/${storedName}`;

      if (!clipMeta) {
        return jsonResponse({ error: "Missing clip data" }, 400);
      }

      const users = readArray(usersStore);
      const resolvedEmail = String(
        clipMeta.email || clipMeta.ownerEmail || ownerEmailFromForm || ""
      ).trim().toLowerCase();
      const matchedOwner = users.find((u) =>
        matchesUserIdentifier(u, { email: resolvedEmail, handle: clipMeta.handle || "" })
      );

      const finalClip = {
        ...clipMeta,
        email: resolvedEmail || String(matchedOwner?.email || "").trim().toLowerCase(),
        handle: normalizeHandle(matchedOwner?.handle || clipMeta.handle || "@member"),
        avatar:
          normalizeMediaSrc(matchedOwner?.avatar || "") ||
          normalizeMediaSrc(clipMeta.avatar || "") ||
          String(clipMeta.avatar || "").trim(),
        src: normalizeMediaSrc(savedVideoUrl || clipMeta.src || ""),
        comments: Array.isArray(clipMeta.comments) ? clipMeta.comments : []
      };

      const { flush } = videosStore.mutate((state) => {
        if (!Array.isArray(state)) return;
        const idx = state.findIndex((c) => String(c.id) === String(finalClip.id));
        if (idx === -1) {
          state.unshift(finalClip);
        } else {
          state[idx] = { ...state[idx], ...finalClip };
        }
      });

      await flush();
      return jsonResponse({ ok: true, clip: finalClip }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  return jsonResponse({ error: "Not found" }, 404);
}

export async function handleGateway(req, resOrEnv) {
  if (req && typeof req.url === "string" && typeof req.headers?.get === "function") {
    return handleWebRequest(req);
  }

  const res = resOrEnv;
  try {
    const fullUrl = `http://${req.headers?.host || `localhost:${PORT}`}${req.url || "/"}`;
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body =
      req.method === "GET" || req.method === "HEAD" || chunks.length === 0
        ? undefined
        : Buffer.concat(chunks);
    const webReq = new Request(fullUrl, {
      method: req.method,
      headers: req.headers,
      body
    });
    const webRes = await handleWebRequest(webReq);
    if (res && typeof res.writeHead === "function") {
      const headersObj = {};
      webRes.headers.forEach((v, k) => {
        headersObj[k] = v;
      });
      res.writeHead(webRes.status, headersObj);
      if (req.method === "HEAD") {
        res.end();
      } else if (webRes.body && typeof webRes.body.getReader === "function") {
        Readable.fromWeb(webRes.body).pipe(res);
      } else {
        res.end(Buffer.from(await webRes.arrayBuffer()));
      }
    }
    return webRes;
  } catch (err) {
    if (res && typeof res.writeHead === "function") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const server = http.createServer(async (req, res) => {
    await handleGateway(req, res);
  });
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Vezlivo gateway running on http://0.0.0.0:${PORT}`);
  });
}