// Vezlivo Identity - Accounts, login, sessions, permissions, ban, and reset
import fs from 'fs';
import path from 'path';

const DB_FILE = path.resolve('velox_storage.json');

function ensureLedger() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify({ users: [] }, null, 2));
  }
  const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (!Array.isArray(parsed.users)) parsed.users = [];
  return parsed;
}

function saveLedger(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeHandle(handle) {
  const raw = String(handle || '').trim().toLowerCase();
  if (!raw) return '';
  return raw.startsWith('@') ? raw : `@${raw}`;
}

function sanitizePublicUser(user) {
  if (!user || typeof user !== 'object') return null;
  const { password, passwordHash, ...safeUser } = user;
  return safeUser;
}

function findUserIndex(users, { uid, email, handle }) {
  const cleanEmail = normalizeEmail(email);
  const cleanHandle = normalizeHandle(handle);

  return users.findIndex(
    (u) =>
      (uid && u.uid === uid) ||
      (cleanEmail && normalizeEmail(u.email) === cleanEmail) ||
      (cleanHandle && normalizeHandle(u.handle) === cleanHandle)
  );
}

export function listIdentityUsers() {
  return ensureLedger().users.map(sanitizePublicUser);
}

export function setUserModerationStatus({ uid, email, status, reason = '' }) {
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
    banReason: status === 'banned' ? reason || 'Banned by admin' : '',
    updated_at: new Date().toISOString(),
  };

  saveLedger(db);
  return sanitizePublicUser(db.users[index]);
}

export function resetIdentityUser({ uid, email }) {
  const db = ensureLedger();
  const cleanEmail = normalizeEmail(email);
  const beforeCount = db.users.length;

  db.users = db.users.filter(
    (u) => !((uid && u.uid === uid) || (cleanEmail && normalizeEmail(u.email) === cleanEmail))
  );

  saveLedger(db);
  return {
    removed: beforeCount - db.users.length,
    users: db.users.map(sanitizePublicUser),
  };
}

export async function handleIdentity(request) {
  const url = new URL(request.url);

  if (url.pathname === '/identity/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Identity',
      status: 'active',
    });
  }

  if (url.pathname === '/identity/users' && request.method === 'GET') {
    const db = ensureLedger();
    return jsonResponse({ success: true, users: db.users.map(sanitizePublicUser) });
  }

  if (url.pathname === '/identity/user' && request.method === 'GET') {
    const email = url.searchParams.get('email') || '';
    const handle = url.searchParams.get('handle') || '';
    const uid = url.searchParams.get('uid') || '';

    if (!email && !handle && !uid) {
      return jsonResponse({ success: false, error: 'Provide email, handle, or uid' }, 400);
    }

    const db = ensureLedger();
    const index = findUserIndex(db.users, { uid, email, handle });
    if (index < 0) {
      return jsonResponse({ success: false, error: 'User not found' }, 404);
    }

    return jsonResponse({ success: true, user: sanitizePublicUser(db.users[index]) });
  }

  if (url.pathname === '/identity/login' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const cleanEmail = normalizeEmail(body.email);
    const password = String(body.password ?? '');

    if (!cleanEmail || !password) {
      return jsonResponse(
        { success: false, error: 'Email and password are required' },
        400
      );
    }

    const db = ensureLedger();
    const index = findUserIndex(db.users, { email: cleanEmail });
    if (index < 0) {
      return jsonResponse({ success: false, error: 'Invalid email or password' }, 401);
    }

    const existing = db.users[index];
    if (existing.status === 'banned') {
      return jsonResponse(
        {
          success: false,
          banned: true,
          error: 'This email/account is banned.',
          user: sanitizePublicUser(existing),
        },
        403
      );
    }

    if (!existing.password || String(existing.password) !== password) {
      return jsonResponse(
        { success: false, error: 'Invalid email or password' },
        401
      );
    }

    return jsonResponse({ success: true, user: sanitizePublicUser(existing) });
  }

  if (url.pathname === '/identity/status' && request.method === 'POST') {
    const { uid, email, status, reason } = await request.json();
    const updated = setUserModerationStatus({ uid, email, status, reason });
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
    const uid = body.uid || (cleanEmail ? `email_${cleanEmail}` : '');

    if (!uid && !cleanEmail) {
      return jsonResponse({ success: false, error: 'Missing email or identity UID' }, 400);
    }

    const db = ensureLedger();
    const index = db.users.findIndex(
      (u) => (uid && u.uid === uid) || (cleanEmail && normalizeEmail(u.email) === cleanEmail)
    );
    const existing = index >= 0 ? db.users[index] : {};

    if (existing.status === 'banned') {
      return jsonResponse(
        {
          success: false,
          banned: true,
          error: 'This email/account is banned.',
          user: sanitizePublicUser(existing),
        },
        403
      );
    }

    // Preserve existing password if none is explicitly passed in sync payload
    const nextPassword =
      typeof body.password === 'string' && body.password.length > 0
        ? body.password
        : existing.password;

    // Preserve existing avatar if body sends empty/undefined avatar
    const nextAvatar =
      typeof body.avatar === 'string' && body.avatar.trim().length > 0
        ? body.avatar
        : existing.avatar || '';

    const userRecord = {
      ...existing,
      ...body,
      ...(nextPassword ? { password: nextPassword } : {}),
      avatar: nextAvatar,
      uid: existing.uid || uid,
      email: cleanEmail || existing.email || '',
      handle: normalizeHandle(body.handle || existing.handle || ''),
      status: existing.status || body.status || 'active',
      updated_at: new Date().toISOString(),
    };

    if (index >= 0) {
      db.users[index] = userRecord;
    } else {
      db.users.push({ ...userRecord, created_at: new Date().toISOString() });
    }

    saveLedger(db);
    return jsonResponse({ success: true, user: sanitizePublicUser(userRecord) });
  }

  return jsonResponse({ success: false, error: 'Identity route not found' }, 404);
}