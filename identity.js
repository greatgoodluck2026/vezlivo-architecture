// Vezlivo Identity - Accounts, login, sessions, permissions, ban, and reset
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import tls from 'tls';

const DB_FILE = path.resolve('velox_storage.json');
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_DAILY_OTP_REQUESTS = 5;

// targetKey -> { codeHash, expiresAt, purpose, verified }
const verificationCodes = new Map();
// targetKey -> { day: "YYYY-MM-DD", count }
const otpDailyUsage = new Map();
// token -> { uid, expiresAt, createdAt }
const activeSessions = new Map();

let writeQueue = Promise.resolve();

function ensureLedger() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify({ users: [] }, null, 2));
  }
  const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (!Array.isArray(parsed.users)) parsed.users = [];
  return parsed;
}

function saveLedger(data) {
  const payload = JSON.stringify(data, null, 2);
  writeQueue = writeQueue.then(() => {
    const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, payload);
    fs.renameSync(tmpFile, DB_FILE);
  });
  return writeQueue;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, Range',
    },
  });
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizePhone(phone) {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  return raw.replace(/[^\d+]/g, '');
}

function normalizeHandle(handle) {
  const raw = String(handle || '').trim().toLowerCase();
  if (!raw) return '';
  return raw.startsWith('@') ? raw : `@${raw}`;
}

function buildTargetKey({ email = '', phone = '' }) {
  return normalizeEmail(email) || normalizePhone(phone) || '';
}

function hashSecret(secret, salt = null) {
  const usedSalt = salt || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(secret), usedSalt, 64).toString('hex');
  return `${usedSalt}:${derived}`;
}

function isHashedSecret(value) {
  return typeof value === 'string' && /^[0-9a-f]+:[0-9a-f]+$/i.test(value);
}

function verifySecret(secret, storedHash) {
  if (!secret || !storedHash) return false;
  if (!isHashedSecret(storedHash)) {
    // Legacy plain-text fallback
    const a = Buffer.from(String(secret));
    const b = Buffer.from(String(storedHash));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const [salt, expectedHex] = String(storedHash).split(':');
  const actualBuf = crypto.scryptSync(String(secret), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function issueSession(uid) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  activeSessions.set(token, { uid, createdAt: now, expiresAt });
  return { token, expiresAt };
}

export function resolveSessionUser(request) {
  const authHeader = String(request?.headers?.get?.('authorization') || '').trim();
  const token = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  if (!token) return null;

  const session = activeSessions.get(token);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    activeSessions.delete(token);
    return null;
  }

  const db = ensureLedger();
  const user = db.users.find((u) => u.uid === session.uid) || null;
  if (!user || user.status === 'banned' || user.banned) return null;
  return sanitizePublicUser(user);
}

function getUtcDayKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function consumeDailyOtpQuota(targetKey) {
  const today = getUtcDayKey();
  const current = otpDailyUsage.get(targetKey);

  if (!current || current.day !== today) {
    otpDailyUsage.set(targetKey, { day: today, count: 1 });
    return { allowed: true, used: 1, remaining: MAX_DAILY_OTP_REQUESTS - 1 };
  }

  if (current.count >= MAX_DAILY_OTP_REQUESTS) {
    return {
      allowed: false,
      used: current.count,
      remaining: 0,
      message: "You have reached today's limit of 5 verification codes. You can continue tomorrow.",
    };
  }

  current.count += 1;
  otpDailyUsage.set(targetKey, current);
  return {
    allowed: true,
    used: current.count,
    remaining: MAX_DAILY_OTP_REQUESTS - current.count,
  };
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]/g, '').trim();
}

function sendGmailSmtp({ user, appPassword, toEmail, subject, text }) {
  return new Promise((resolve) => {
    const cleanUser = sanitizeHeaderValue(user);
    const cleanPass = String(appPassword || '').replace(/\s+/g, '').trim();
    const cleanTo = sanitizeHeaderValue(toEmail);
    const cleanSubject = sanitizeHeaderValue(subject);
    const normalizedBody = String(text || '')
      .replace(/\r?\n/g, '\r\n')
      .replace(/(^|\r\n)\./g, '$1..');

    const socket = tls.connect(465, 'smtp.gmail.com', { servername: 'smtp.gmail.com' }, () => {
      let step = 0;
      let buffer = '';

      const sendCmd = (line) => {
        socket.write(`${line}\r\n`);
      };

      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split('\r\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line) continue;
          if (/^\d{3}-/.test(line)) continue;
          const code = Number(line.slice(0, 3));

          if (step === 0 && code === 220) {
            step = 1;
            sendCmd('EHLO vezlivo.local');
          } else if (step === 1 && code === 250) {
            step = 2;
            sendCmd('AUTH LOGIN');
          } else if (step === 2 && code === 334) {
            step = 3;
            sendCmd(Buffer.from(cleanUser, 'utf8').toString('base64'));
          } else if (step === 3 && code === 334) {
            step = 4;
            sendCmd(Buffer.from(cleanPass, 'utf8').toString('base64'));
          } else if (step === 4 && code === 235) {
            step = 5;
            sendCmd(`MAIL FROM:<${cleanUser}>`);
          } else if (step === 5 && code === 250) {
            step = 6;
            sendCmd(`RCPT TO:<${cleanTo}>`);
          } else if (step === 6 && (code === 250 || code === 251)) {
            step = 7;
            sendCmd('DATA');
          } else if (step === 7 && code === 354) {
            step = 8;
            const message = [
              `From: Vezlivo <${cleanUser}>`,
              `To: <${cleanTo}>`,
              `Subject: ${cleanSubject}`,
              'MIME-Version: 1.0',
              'Content-Type: text/plain; charset=utf-8',
              '',
              normalizedBody,
              '.',
            ].join('\r\n');
            sendCmd(message);
          } else if (step === 8 && code === 250) {
            step = 9;
            sendCmd('QUIT');
            resolve({ ok: true });
          } else if (code >= 400) {
            socket.destroy();
            resolve({ ok: false, error: line || 'Gmail SMTP rejected the message.' });
          }
        }
      });
    });

    socket.setTimeout(15000, () => {
      socket.destroy();
      resolve({ ok: false, error: 'Gmail SMTP connection timed out.' });
    });

    socket.on('error', (err) => {
      resolve({ ok: false, error: err?.message || 'Gmail SMTP connection failed.' });
    });
  });
}

async function sendGlobalEmailResend(toEmail, code) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  const fromEmail = String(process.env.MAIL_FROM || 'Vezlivo <onboarding@resend.dev>').trim();
  if (!apiKey) return { ok: false, configured: false, error: 'Resend API key not set.' };

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [toEmail],
      subject: 'Your Vezlivo verification code',
      text: `Your Vezlivo verification code is ${code}. It expires in 10 minutes.`,
    }),
  });
  const data = await res.json().catch(() => ({}));
  return res.ok
    ? { ok: true, configured: true }
    : { ok: false, configured: true, error: data?.message || 'Resend delivery failed.' };
}

async function sendGlobalEmailSendGrid(toEmail, code) {
  const apiKey = String(process.env.SENDGRID_API_KEY || '').trim();
  let fromEmail = String(process.env.MAIL_FROM || '').trim();
  if (fromEmail.includes('<') && fromEmail.includes('>')) {
    fromEmail = fromEmail.split('<')[1].split('>')[0].trim();
  }
  if (!apiKey || !fromEmail) {
    return { ok: false, configured: false, error: 'SendGrid not configured.' };
  }

  const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: toEmail }] }],
      from: { email: fromEmail, name: 'Vezlivo' },
      subject: 'Your Vezlivo verification code',
      content: [
        {
          type: 'text/plain',
          value: `Your Vezlivo verification code is ${code}. It expires in 10 minutes.`,
        },
      ],
    }),
  });
  if (res.ok) return { ok: true, configured: true };
  const data = await res.json().catch(() => ({}));
  return {
    ok: false,
    configured: true,
    error: data?.errors?.[0]?.message || 'SendGrid delivery failed.',
  };
}

async function sendGlobalEmailGmail(toEmail, code) {
  const gmailUser = String(process.env.GMAIL_USER || '').trim();
  const gmailAppPassword = String(process.env.GMAIL_APP_PASSWORD || '').trim();
  if (!gmailUser || !gmailAppPassword) {
    return { ok: false, configured: false, error: 'Gmail SMTP not configured.' };
  }

  const result = await sendGmailSmtp({
    user: gmailUser,
    appPassword: gmailAppPassword,
    toEmail,
    subject: 'Your Vezlivo verification code',
    text: `Your Vezlivo verification code is ${code}. It expires in 10 minutes.`,
  });
  return { ...result, configured: true };
}

async function sendGlobalEmailWithFallback(toEmail, code) {
  const resendRes = await sendGlobalEmailResend(toEmail, code);
  if (resendRes.ok) {
    console.log(`[OTP] Email sent via Resend to ${toEmail}`);
    return resendRes;
  }

  const sendGridRes = await sendGlobalEmailSendGrid(toEmail, code);
  if (sendGridRes.ok) {
    console.log(`[OTP] Email sent via SendGrid to ${toEmail}`);
    return sendGridRes;
  }

  const gmailRes = await sendGlobalEmailGmail(toEmail, code);
  if (gmailRes.ok) {
    console.log(`[OTP] Email sent via Gmail SMTP to ${toEmail}`);
    return gmailRes;
  }

  if (!resendRes.configured && !sendGridRes.configured && !gmailRes.configured) {
    const msg =
      'Email provider is not configured on the server. Set GMAIL_USER + GMAIL_APP_PASSWORD or RESEND_API_KEY and restart server.js.';
    console.error(`[OTP] ${msg}`);
    return { ok: false, notConfigured: true, error: msg };
  }

  const errMsg =
    (gmailRes.configured ? gmailRes.error : null) ||
    (sendGridRes.configured ? sendGridRes.error : null) ||
    (resendRes.configured ? resendRes.error : null) ||
    'Email delivery failed.';
  console.error(`[OTP] Failed sending to ${toEmail}: ${errMsg}`);
  return { ok: false, error: errMsg };
}

async function sendGlobalSmsWithFallback(phoneE164, code) {
  const sid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
  const from = String(process.env.TWILIO_FROM_NUMBER || '').trim();
  const serviceSid = String(process.env.TWILIO_MESSAGING_SERVICE_SID || '').trim();

  if (sid && token && (from || serviceSid)) {
    const params = new URLSearchParams({
      To: phoneE164,
      Body: `Your Vezlivo verification code is ${code}. Expires in 10 minutes.`,
    });
    if (serviceSid) params.set('MessagingServiceSid', serviceSid);
    else params.set('From', from);

    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      }
    );
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      console.log(`[OTP] SMS sent via Twilio to ${phoneE164}`);
      return { ok: true };
    }
    return { ok: false, error: data?.message || 'SMS delivery failed.' };
  }

  const apiKey = String(process.env.VONAGE_API_KEY || '').trim();
  const apiSecret = String(process.env.VONAGE_API_SECRET || '').trim();
  const fromName = String(process.env.VONAGE_FROM_NAME || 'Vezlivo').trim();
  if (apiKey && apiSecret) {
    const toDigits = String(phoneE164 || '').replace(/\D/g, '');
    const params = new URLSearchParams({
      api_key: apiKey,
      api_secret: apiSecret,
      to: toDigits,
      from: fromName,
      text: `Your Vezlivo verification code is ${code}. Expires in 10 minutes.`,
    });
    const res = await fetch('https://rest.nexmo.com/sms/json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const data = await res.json().catch(() => ({}));
    const firstMsg = Array.isArray(data?.messages) ? data.messages[0] : null;
    if (res.ok && firstMsg && String(firstMsg.status) === '0') {
      console.log(`[OTP] SMS sent via Vonage to ${phoneE164}`);
      return { ok: true };
    }
    return { ok: false, error: firstMsg?.['error-text'] || 'SMS delivery failed.' };
  }

  return {
    ok: false,
    notConfigured: true,
    error: 'SMS provider is not configured on the server.',
  };
}

function sanitizePublicUser(user) {
  if (!user || typeof user !== 'object') return null;
  const { password, passwordHash, ...safeUser } = user;
  return safeUser;
}

function findUserIndex(users, { uid, email, phone, handle }) {
  const cleanEmail = normalizeEmail(email);
  const cleanPhone = normalizePhone(phone);
  const cleanHandle = normalizeHandle(handle);

  return users.findIndex(
    (u) =>
      (uid && u.uid === uid) ||
      (cleanEmail && normalizeEmail(u.email) === cleanEmail) ||
      (cleanPhone && normalizePhone(u.phone) === cleanPhone) ||
      (cleanHandle && normalizeHandle(u.handle) === cleanHandle)
  );
}

export function listIdentityUsers() {
  return ensureLedger().users.map(sanitizePublicUser);
}

export async function setUserModerationStatus({ uid, email, status, reason = '' }) {
  const db = ensureLedger();
  const cleanEmail = normalizeEmail(email);
  const index = db.users.findIndex(
    (u) => (uid && u.uid === uid) || (cleanEmail && normalizeEmail(u.email) === cleanEmail)
  );

  if (index < 0) {
    return null;
  }

  db.users[index] = {
    ...db.users[index],
    status,
    banned: status === 'banned',
    banReason: status === 'banned' ? reason || 'Banned by admin' : '',
    updated_at: new Date().toISOString(),
  };

  await saveLedger(db);
  return sanitizePublicUser(db.users[index]);
}

export async function resetIdentityUser({ uid, email }) {
  const db = ensureLedger();
  const cleanEmail = normalizeEmail(email);
  const beforeCount = db.users.length;

  db.users = db.users.filter(
    (u) => !((uid && u.uid === uid) || (cleanEmail && normalizeEmail(u.email) === cleanEmail))
  );

  await saveLedger(db);
  return {
    removed: beforeCount - db.users.length,
    users: db.users.map(sanitizePublicUser),
  };
}

export async function handleIdentity(request) {
  if (request.method === 'OPTIONS') {
    return jsonResponse({}, 204);
  }

  const url = new URL(request.url);

  if (url.pathname === '/identity/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Identity',
      status: 'active',
    });
  }

  if (url.pathname === '/identity/session' && request.method === 'GET') {
    const user = resolveSessionUser(request);
    if (!user) {
      return jsonResponse({ success: false, authenticated: false, error: 'Invalid or expired session' }, 401);
    }
    return jsonResponse({ success: true, authenticated: true, user });
  }

  if (url.pathname === '/identity/logout' && request.method === 'POST') {
    const authHeader = String(request.headers.get('authorization') || '').trim();
    const token = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    if (token) activeSessions.delete(token);
    return jsonResponse({ success: true });
  }

  if (url.pathname === '/identity/send-code' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const cleanEmail = normalizeEmail(body.email);
    const cleanPhone = normalizePhone(body.phone);
    const purpose = String(body.purpose || 'auth').trim().toLowerCase();
    const targetKey = buildTargetKey({ email: cleanEmail, phone: cleanPhone });

    if (!targetKey) {
      return jsonResponse({ ok: false, error: 'Valid email or phone number is required.' }, 400);
    }

    const db = ensureLedger();
    const existing = db.users.find(
      (u) =>
        (cleanEmail && normalizeEmail(u.email) === cleanEmail) ||
        (cleanPhone && normalizePhone(u.phone) === cleanPhone)
    );

    if (existing?.status === 'banned' || existing?.banned) {
      return jsonResponse({ ok: false, banned: true, error: 'This account is banned.' }, 403);
    }

    if (purpose === 'signup' && existing) {
      return jsonResponse(
        {
          ok: false,
          error: 'An account with this email or phone already exists. Please log in instead.',
        },
        409
      );
    }

    const quota = consumeDailyOtpQuota(targetKey);
    if (!quota.allowed) {
      return jsonResponse({ ok: false, limitReached: true, error: quota.message }, 429);
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const delivery = cleanPhone
      ? await sendGlobalSmsWithFallback(cleanPhone, code)
      : await sendGlobalEmailWithFallback(cleanEmail, code);

    if (!delivery.ok) {
      return jsonResponse(
        { ok: false, error: delivery.error || 'Delivery failed.' },
        delivery.notConfigured ? 503 : 502
      );
    }

    verificationCodes.set(targetKey, {
      codeHash: hashSecret(code),
      expiresAt: Date.now() + OTP_TTL_MS,
      purpose,
      verified: false,
    });

    return jsonResponse({
      ok: true,
      remainingCodesToday: quota.remaining,
      expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
    });
  }

  if (url.pathname === '/identity/verify-code' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const cleanEmail = normalizeEmail(body.email);
    const cleanPhone = normalizePhone(body.phone);
    const code = String(body.code || '').trim();
    const targetKey = buildTargetKey({ email: cleanEmail, phone: cleanPhone });

    if (!targetKey || !code) {
      return jsonResponse(
        { ok: false, error: 'Email/phone and verification code are required.' },
        400
      );
    }

    const entry = verificationCodes.get(targetKey);
    if (!entry || Date.now() > entry.expiresAt) {
      verificationCodes.delete(targetKey);
      return jsonResponse(
        { ok: false, error: 'Verification code expired. Request a new code.' },
        400
      );
    }

    if (!verifySecret(code, entry.codeHash)) {
      return jsonResponse({ ok: false, error: 'Invalid verification code.' }, 400);
    }

    entry.verified = true;
    verificationCodes.set(targetKey, entry);
    return jsonResponse({ ok: true, verified: true });
  }

  if (url.pathname === '/identity/users' && request.method === 'GET') {
    const db = ensureLedger();
    return jsonResponse({ success: true, users: db.users.map(sanitizePublicUser) });
  }

  if (url.pathname === '/identity/user' && request.method === 'GET') {
    const email = url.searchParams.get('email') || '';
    const phone = url.searchParams.get('phone') || '';
    const handle = url.searchParams.get('handle') || '';
    const uid = url.searchParams.get('uid') || '';

    if (!email && !phone && !handle && !uid) {
      return jsonResponse({ success: false, error: 'Provide email, phone, handle, or uid' }, 400);
    }

    const db = ensureLedger();
    const index = findUserIndex(db.users, { uid, email, phone, handle });
    if (index < 0) {
      return jsonResponse({ success: false, error: 'User not found' }, 404);
    }

    return jsonResponse({ success: true, user: sanitizePublicUser(db.users[index]) });
  }

  if (url.pathname === '/identity/login' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const cleanEmail = normalizeEmail(body.email || body.identifier);
    const cleanPhone = normalizePhone(body.phone || body.identifier);
    const password = String(body.password ?? '');

    if ((!cleanEmail && !cleanPhone) || !password) {
      return jsonResponse(
        { success: false, error: 'Email or phone and password are required' },
        400
      );
    }

    const db = ensureLedger();
    const index = findUserIndex(db.users, {
      email: cleanEmail,
      phone: cleanEmail ? '' : cleanPhone,
    });
    if (index < 0) {
      return jsonResponse({ success: false, error: 'Invalid credentials' }, 401);
    }

    const existing = db.users[index];
    if (existing.status === 'banned' || existing.banned) {
      return jsonResponse(
        {
          success: false,
          banned: true,
          error: 'This account is banned.',
          user: sanitizePublicUser(existing),
        },
        403
      );
    }

    const storedCredential = existing.passwordHash || existing.password;
    if (!verifySecret(password, storedCredential)) {
      return jsonResponse({ success: false, error: 'Invalid credentials' }, 401);
    }

    // Upgrade legacy plain-text password to scrypt hash on successful login
    if (!isHashedSecret(existing.passwordHash) && existing.password) {
      db.users[index] = {
        ...existing,
        passwordHash: hashSecret(password),
        password: undefined,
        updated_at: new Date().toISOString(),
      };
      await saveLedger(db);
    }

    const session = issueSession(existing.uid);
    return jsonResponse({
      success: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: sanitizePublicUser(db.users[index]),
    });
  }

  if (url.pathname === '/identity/status' && request.method === 'POST') {
    const { uid, email, status, reason } = await request.json();
    const updated = await setUserModerationStatus({ uid, email, status, reason });
    if (!updated) {
      return jsonResponse({ success: false, error: 'User not found' }, 404);
    }
    return jsonResponse({
      success: true,
      message: `User ${updated.email || updated.uid} status updated to ${status}`,
      user: updated,
    });
  }

  if (url.pathname === '/identity/sync' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const cleanEmail = normalizeEmail(body.email);
    const cleanPhone = normalizePhone(body.phone);
    const uid =
      body.uid ||
      (cleanEmail ? `email_${cleanEmail}` : cleanPhone ? `phone_${cleanPhone}` : '');

    if (!uid && !cleanEmail && !cleanPhone) {
      return jsonResponse({ success: false, error: 'Missing email, phone, or identity UID' }, 400);
    }

    const db = ensureLedger();
    const index = findUserIndex(db.users, {
      uid,
      email: cleanEmail,
      phone: cleanPhone,
    });
    const existing = index >= 0 ? db.users[index] : {};

    if (existing.status === 'banned' || existing.banned) {
      return jsonResponse(
        {
          success: false,
          banned: true,
          error: 'This account is banned.',
          user: sanitizePublicUser(existing),
        },
        403
      );
    }

    const rawPassword =
      typeof body.password === 'string' && body.password.length > 0 ? body.password : '';
    const nextPasswordHash = rawPassword
      ? hashSecret(rawPassword)
      : existing.passwordHash || (existing.password ? hashSecret(existing.password) : undefined);

    const nextAvatar =
      typeof body.avatar === 'string' && body.avatar.trim().length > 0
        ? body.avatar
        : existing.avatar || '';

    const resolvedUid = existing.uid || uid;
    const userRecord = {
      ...existing,
      ...body,
      password: undefined,
      ...(nextPasswordHash ? { passwordHash: nextPasswordHash } : {}),
      avatar: nextAvatar,
      uid: resolvedUid,
      email: cleanEmail || existing.email || '',
      phone: cleanPhone || existing.phone || '',
      handle: normalizeHandle(body.handle || existing.handle || ''),
      status: existing.status || body.status || 'active',
      updated_at: new Date().toISOString(),
    };

    if (index >= 0) {
      db.users[index] = userRecord;
    } else {
      db.users.push({ ...userRecord, created_at: new Date().toISOString() });
    }

    await saveLedger(db);
    const session = issueSession(resolvedUid);
    return jsonResponse({
      success: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: sanitizePublicUser(userRecord),
    });
  }

  return jsonResponse({ success: false, error: 'Identity route not found' }, 404);
}