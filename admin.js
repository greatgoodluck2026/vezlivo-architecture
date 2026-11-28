// Vezlivo Administration - Control panel, moderation (ban/reset), monitoring, and reporting
import fs from 'fs';
import path from 'path';
import {
  listIdentityUsers,
  setUserModerationStatus,
  resetIdentityUser,
} from './identity.js';

const ADMIN_FILE = path.resolve('velox_admin.json');

const MODULES = [
  'gateway',
  'identity',
  'database',
  'storage',
  'video',
  'cache',
  'search',
  'live',
  'delivery',
  'admin',
];

function loadAdmin() {
  if (!fs.existsSync(ADMIN_FILE)) {
    const initial = {
      auditLogs: [],
      reports: [],
    };
    fs.writeFileSync(ADMIN_FILE, JSON.stringify(initial, null, 2));
  }
  return JSON.parse(fs.readFileSync(ADMIN_FILE, 'utf8'));
}

function saveAdmin(data) {
  fs.writeFileSync(ADMIN_FILE, JSON.stringify(data, null, 2));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function countJsonArray(filename, key) {
  const fullPath = path.resolve(filename);
  if (!fs.existsSync(fullPath)) return 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    return Array.isArray(parsed[key]) ? parsed[key].length : 0;
  } catch {
    return 0;
  }
}

function appendAudit(store, actor, action, details) {
  const entry = {
    id: `audit_${Date.now()}`,
    actor: actor || 'admin',
    action,
    details: details || {},
    timestamp: new Date().toISOString(),
  };
  store.auditLogs.push(entry);
  saveAdmin(store);
  return entry;
}

export async function handleAdmin(request) {
  const url = new URL(request.url);
  const store = loadAdmin();

  if (url.pathname === '/admin/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Administration',
      status: 'active',
    });
  }

  // View all registered users and emails
  if (url.pathname === '/admin/users' && request.method === 'GET') {
    const users = listIdentityUsers();
    return jsonResponse({
      success: true,
      count: users.length,
      users,
    });
  }

  // Ban a user by email or uid
  if (url.pathname === '/admin/ban' && request.method === 'POST') {
    const body = await request.json();
    const updated = setUserModerationStatus({
      uid: body.uid,
      email: body.email,
      status: 'banned',
      reason: body.reason || 'Banned by admin',
    });

    if (!updated) {
      return jsonResponse({ success: false, error: 'User/email not found' }, 404);
    }

    appendAudit(store, body.actor || 'admin', 'ban_user', {
      uid: updated.uid,
      email: updated.email,
      reason: updated.banReason,
    });

    return jsonResponse({
      success: true,
      message: `Banned ${updated.email || updated.uid}`,
      user: updated,
    });
  }

  // Reset a user/email (removes record so they can register/start fresh)
  if (url.pathname === '/admin/reset' && request.method === 'POST') {
    const body = await request.json();
    const result = resetIdentityUser({
      uid: body.uid,
      email: body.email,
    });

    if (!result.removed) {
      return jsonResponse({ success: false, error: 'User/email not found' }, 404);
    }

    appendAudit(store, body.actor || 'admin', 'reset_user', {
      uid: body.uid || '',
      email: body.email || '',
    });

    return jsonResponse({
      success: true,
      message: `Reset ${body.email || body.uid}`,
      removed: result.removed,
    });
  }

  // Infrastructure & module status monitoring
  if (url.pathname === '/admin/status' && request.method === 'GET') {
    const moduleFiles = MODULES.map((name) => {
      const filePath = path.resolve(`${name}.js`);
      return {
        module: name,
        file: `${name}.js`,
        present: fs.existsSync(filePath),
      };
    });

    return jsonResponse({
      success: true,
      system: 'Vezlivo',
      uptimeSeconds: Math.floor(process.uptime()),
      modules: moduleFiles,
      metrics: {
        users: countJsonArray('velox_storage.json', 'users'),
        posts: countJsonArray('velox_db.json', 'posts'),
        videos: countJsonArray('velox_video.json', 'videos'),
        liveStreams: countJsonArray('velox_live.json', 'streams'),
      },
    });
  }

  // Record an admin action / audit event
  if (url.pathname === '/admin/audit' && request.method === 'POST') {
    const body = await request.json();
    const entry = appendAudit(store, body.actor, body.action || 'note', body.details);
    return jsonResponse({ success: true, entry }, 201);
  }

  // Business reporting snapshot
  if (url.pathname === '/admin/report' && request.method === 'GET') {
    const snapshot = {
      generatedAt: new Date().toISOString(),
      totals: {
        users: countJsonArray('velox_storage.json', 'users'),
        posts: countJsonArray('velox_db.json', 'posts'),
        comments: countJsonArray('velox_db.json', 'comments'),
        videos: countJsonArray('velox_video.json', 'videos'),
        liveStreams: countJsonArray('velox_live.json', 'streams'),
        auditEvents: store.auditLogs.length,
      },
    };
    return jsonResponse({ success: true, report: snapshot });
  }

  return jsonResponse({ success: false, error: 'Admin route not found' }, 404);
}