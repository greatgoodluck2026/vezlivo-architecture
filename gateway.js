import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT) || 3000;
const OWNER_EMAIL = "greatgoodluckp@gmail.com";
const DATA_DIR = path.resolve("./data");
const UPLOADS_DIR = path.resolve("./uploads");
const POSTS_FILE = path.join(DATA_DIR, "posts.json");
const VIDEOS_FILE = path.join(DATA_DIR, "videos.json");
const USERS_FILE = path.join(DATA_DIR, "users.json");

function ensureStorageReady() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  if (!fs.existsSync(POSTS_FILE)) fs.writeFileSync(POSTS_FILE, "[]", "utf8");
  if (!fs.existsSync(VIDEOS_FILE)) fs.writeFileSync(VIDEOS_FILE, "[]", "utf8");
  if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, "[]", "utf8");
}

ensureStorageReady();

function readJson(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function isOwner(email) {
  return String(email || "").trim().toLowerCase() === OWNER_EMAIL.toLowerCase();
}

function normalizeHandle(handle) {
  const raw = String(handle || "").trim();
  if (!raw) return "";
  return raw.startsWith("@") ? raw : `@${raw}`;
}

function sanitizePublicUser(user) {
  if (!user || typeof user !== "object") return null;
  const { password, passwordHash, ...safeUser } = user;
  return safeUser;
}

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range",
    ...extra
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders({ "Content-Type": "application/json; charset=utf-8" })
  });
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
    .file-cell { display: flex; align-items: center; gap: 10px; }
    .thumb-link { display: inline-block; flex-shrink: 0; line-height: 0; }
    .thumb { width: 76px; height: 46px; object-fit: cover; border-radius: 6px; background: #111827; border: 1px solid #d1d5db; }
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
          <div class="muted">Self-hosted media files • Newest first • Stored locally in <code>./uploads</code></div>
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
      <h3 id="modal-title" class="modal-title">Delete stored video?</h3>
      <p id="modal-desc" class="modal-text">This will remove the file from local storage.</p>
      <div id="modal-error" class="notice"></div>
      <div class="modal-actions">
        <button id="modal-cancel-btn" type="button" class="btn-secondary">Cancel</button>
        <button id="modal-confirm-btn" type="button" class="btn-danger">Delete Video</button>
      </div>
    </div>
  </div>

  <script>
    const searchInput = document.getElementById("search-input");
    const tbody = document.getElementById("storage-tbody");
    const summaryLine = document.getElementById("summary-line");

    const modal = document.getElementById("delete-modal");
    const modalDesc = document.getElementById("modal-desc");
    const modalError = document.getElementById("modal-error");
    const modalCancelBtn = document.getElementById("modal-cancel-btn");
    const modalConfirmBtn = document.getElementById("modal-confirm-btn");

    let allItems = [];
    let pendingDeleteFile = null;

    function fmtSize(bytes) {
      const n = Number(bytes) || 0;
      if (n < 1024) return n + " B";
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
      return (n / (1024 * 1024)).toFixed(2) + " MB";
    }

    function openDeleteModal(fileName) {
      pendingDeleteFile = fileName;
      modalError.textContent = "";
      modalConfirmBtn.disabled = false;
      modalDesc.textContent = 'Remove "' + fileName + '" from ./uploads and its clip entry?';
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
          body: JSON.stringify({ fileName: pendingDeleteFile })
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

    function renderRows() {
      const q = searchInput.value.trim().toLowerCase();
      const filtered = allItems.filter((item) => {
        if (!q) return true;
        return (
          String(item.fileName || "").toLowerCase().includes(q) ||
          String(item.title || "").toLowerCase().includes(q) ||
          String(item.ownerHandle || "").toLowerCase().includes(q)
        );
      });

      summaryLine.textContent = "Showing " + filtered.length + " of " + allItems.length + " stored file(s)";

      if (!filtered.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="muted">No files found in ./uploads yet.</td></tr>';
        return;
      }

      tbody.innerHTML = filtered.map((item) => {
        const modified = item.updatedAt ? new Date(item.updatedAt).toLocaleString() : "-";
        const safeFile = String(item.fileName || "");
        const safeUrl = String(item.url || "#");
        return "<tr>" +
          "<td>" +
            "<div class='file-cell'>" +
              "<a class='thumb-link' href='" + safeUrl + "' target='_blank' rel='noopener' title='Open video'>" +
                "<video class='thumb' src='" + safeUrl + "#t=0.5' preload='metadata' muted playsinline></video>" +
              "</a>" +
              "<a class='open-link' href='" + safeUrl + "' target='_blank' rel='noopener'>" + safeFile + "</a>" +
            "</div>" +
          "</td>" +
          "<td>" + (item.title || "-") + "</td>" +
          "<td class='muted'>" + (item.ownerHandle || "-") + "</td>" +
          "<td>" + fmtSize(item.sizeBytes) + "</td>" +
          "<td class='muted'>" + modified + "</td>" +
          "<td>" +
            "<div class='actions'>" +
              "<a class='open-link' href='" + safeUrl + "' target='_blank' rel='noopener'>Open</a>" +
              "<button type='button' class='btn-danger delete-file-btn' data-file='" + safeFile.replace(/'/g, "&#39;") + "'>Delete</button>" +
            "</div>" +
          "</td>" +
        "</tr>";
      }).join("");

      tbody.querySelectorAll(".delete-file-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const fileName = btn.getAttribute("data-file");
          if (fileName) openDeleteModal(fileName);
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
  ".ogg": "video/ogg"
};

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

    const files = fs.existsSync(UPLOADS_DIR)
      ? fs.readdirSync(UPLOADS_DIR, { withFileTypes: true }).filter((e) => e.isFile())
      : [];
    const storageBytes = files.reduce((sum, entry) => {
      try {
        return sum + fs.statSync(path.join(UPLOADS_DIR, entry.name)).size;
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
        fileCount: files.length,
        usedMb: Number((storageBytes / (1024 * 1024)).toFixed(2))
      },
      records: {
        users: readJson(USERS_FILE).length,
        posts: readJson(POSTS_FILE).length,
        clips: readJson(VIDEOS_FILE).length
      }
    }, 200);
  }

  if (req.method === "GET" && url.pathname === "/api/storage") {
    try {
      const diskFiles = fs.existsSync(UPLOADS_DIR)
        ? fs.readdirSync(UPLOADS_DIR, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => {
              const fullPath = path.join(UPLOADS_DIR, entry.name);
              const stat = fs.statSync(fullPath);
              return {
                fileName: entry.name,
                url: `/uploads/${encodeURIComponent(entry.name)}`,
                sizeBytes: stat.size,
                updatedAt: stat.mtime.toISOString()
              };
            })
        : [];

      const clips = readJson(VIDEOS_FILE);
      const metaByFile = new Map();
      for (const clip of clips) {
        const clipUrl = String(clip?.src || "");
        const base = path.basename(clipUrl.split("?")[0]);
        if (base) metaByFile.set(base, clip);
      }

      const items = diskFiles.map((f) => {
        const meta = metaByFile.get(f.fileName) || {};
        return {
          ...f,
          title: meta.title || meta.name || f.fileName,
          ownerHandle: meta.handle || meta.author || "-",
          clipId: meta.id || null
        };
      });

      items.sort((a, b) => {
        const timeA = Date.parse(a.updatedAt || 0) || 0;
        const timeB = Date.parse(b.updatedAt || 0) || 0;
        return timeB - timeA;
      });

      return jsonResponse({ ok: true, uploadsDir: "./uploads", items }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  if (req.method === "POST" && url.pathname === "/api/storage/delete") {
    try {
      const body = await req.json().catch(() => ({}));
      if (body.ownerEmail && !isOwner(body.ownerEmail)) {
        return jsonResponse({ error: "Owner access required" }, 403);
      }

      const safeName = path.basename(String(body.fileName || "").trim());
      if (!safeName || safeName === "." || safeName === "..") {
        return jsonResponse({ error: "Invalid file name" }, 400);
      }

      const filePath = path.join(UPLOADS_DIR, safeName);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }

      const clips = readJson(VIDEOS_FILE);
      const remainingClips = clips.filter((clip) => {
        const clipUrl = String(clip?.src || "");
        const base = path.basename(clipUrl.split("?")[0]);
        return base !== safeName;
      });
      writeJson(VIDEOS_FILE, remainingClips);

      return jsonResponse({ ok: true, deleted: safeName }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // GET /identity/profile — fetch latest profile (name, handle, bio, avatar) by email or handle
  if (req.method === "GET" && url.pathname === "/identity/profile") {
    const queryEmail = String(url.searchParams.get("email") || "").trim().toLowerCase();
    const queryHandle = normalizeHandle(url.searchParams.get("handle") || "").toLowerCase();

    if (!queryEmail && !queryHandle) {
      return jsonResponse({ error: "email or handle is required" }, 400);
    }

    const users = readJson(USERS_FILE);
    const match = users.find((u) => {
      const uEmail = String(u.email || "").trim().toLowerCase();
      const uHandle = normalizeHandle(u.handle || "").toLowerCase();
      return (queryEmail && uEmail === queryEmail) || (queryHandle && uHandle === queryHandle);
    });

    if (!match) {
      return jsonResponse({ ok: false, error: "Profile not found" }, 404);
    }

    if (match.banned) {
      return jsonResponse({ ok: false, banned: true, error: "This account is banned." }, 403);
    }

    return jsonResponse({ ok: true, user: sanitizePublicUser(match) }, 200);
  }

  // POST /identity/login — verify email & password when password is set on the account
  if (req.method === "POST" && url.pathname === "/identity/login") {
    try {
      const body = await req.json().catch(() => ({}));
      const cleanEmail = String(body.email || "").trim().toLowerCase();
      const password = String(body.password ?? "");

      if (!cleanEmail || !password) {
        return jsonResponse({ ok: false, error: "Email and password are required" }, 400);
      }

      const users = readJson(USERS_FILE);
      const idx = users.findIndex((u) => String(u.email || "").trim().toLowerCase() === cleanEmail);
      if (idx === -1) {
        return jsonResponse({ ok: false, error: "Invalid email or password" }, 401);
      }

      const existing = users[idx];
      if (existing.banned) {
        return jsonResponse({ ok: false, banned: true, error: "This account is banned." }, 403);
      }

      if (existing.password && String(existing.password) !== password) {
        return jsonResponse({ ok: false, error: "Invalid email or password" }, 401);
      }

      const updated = {
        ...existing,
        lastSeenAt: new Date().toISOString()
      };
      users[idx] = updated;
      writeJson(USERS_FILE, users);

      return jsonResponse({ ok: true, user: sanitizePublicUser(updated) }, 200);
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message }, 500);
    }
  }

  // POST /identity/sync — save/update user (including avatar & password) & check ban status
  if (req.method === "POST" && url.pathname === "/identity/sync") {
    try {
      const body = await req.json().catch(() => ({}));
      const cleanEmail = String(body.email || "").trim().toLowerCase();
      const cleanPhone = String(body.phone || "").trim();
      const cleanHandle = normalizeHandle(body.handle || existingHandleFallback(body));

      if (!cleanEmail && !cleanPhone) {
        return jsonResponse({ error: "Email or phone is required" }, 400);
      }

      const users = readJson(USERS_FILE);
      const idx = users.findIndex((u) => {
        const uEmail = String(u.email || "").trim().toLowerCase();
        const uPhone = String(u.phone || "").trim();
        return (cleanEmail && uEmail === cleanEmail) || (cleanPhone && uPhone === cleanPhone);
      });
      const existing = idx !== -1 ? users[idx] : null;

      if (existing?.banned) {
        return jsonResponse({ banned: true, error: "This account is banned." }, 403);
      }

      const nextAvatar =
        typeof body.avatar === "string" && body.avatar.trim().length > 0
          ? body.avatar.trim()
          : existing?.avatar || "";

      const nextPassword =
        typeof body.password === "string" && body.password.length > 0
          ? body.password
          : existing?.password;

      const record = {
        uid: body.uid || existing?.uid || `id_${cleanEmail || cleanPhone}`,
        name: String(body.name || existing?.name || "Member").trim(),
        email: cleanEmail || existing?.email || "",
        phone: cleanPhone || existing?.phone || "",
        provider: body.provider || existing?.provider || "email",
        handle: normalizeHandle(body.handle || existing?.handle || "@member"),
        age: Number(body.age ?? existing?.age ?? 0) || null,
        bio:
          typeof body.bio === "string"
            ? body.bio
            : existing?.bio || "Member of Vezlivo • Create • Share • Connect",
        avatar: nextAvatar,
        ...(nextPassword ? { password: nextPassword } : {}),
        banned: false,
        createdAt: existing?.createdAt || new Date().toISOString(),
        lastSeenAt: new Date().toISOString()
      };

      if (idx === -1) {
        users.unshift(record);
      } else {
        users[idx] = { ...existing, ...record };
      }

      writeJson(USERS_FILE, users);
      return jsonResponse({ ok: true, banned: false, user: sanitizePublicUser(record) }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  if (req.method === "GET" && url.pathname === "/identity/users") {
    const requesterEmail = url.searchParams.get("ownerEmail") || "";
    if (!isOwner(requesterEmail)) {
      return jsonResponse({ error: "Owner access required" }, 403);
    }
    return jsonResponse({ users: readJson(USERS_FILE).map(sanitizePublicUser) }, 200);
  }

  if (req.method === "POST" && url.pathname === "/identity/ban") {
    try {
      const body = await req.json().catch(() => ({}));
      if (!isOwner(body.ownerEmail)) {
        return jsonResponse({ error: "Owner access required" }, 403);
      }

      const targetEmail = String(body.email || "").trim().toLowerCase();
      if (!targetEmail || isOwner(targetEmail)) {
        return jsonResponse({ error: "Invalid target email" }, 400);
      }

      const nextBanned = Boolean(body.banned);
      const users = readJson(USERS_FILE);
      const idx = users.findIndex((u) => String(u.email || "").toLowerCase() === targetEmail);

      if (idx === -1) {
        users.unshift({
          uid: `email_${targetEmail}`,
          name: "Member",
          email: targetEmail,
          handle: "@member",
          banned: nextBanned,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });
      } else {
        users[idx] = {
          ...users[idx],
          banned: nextBanned,
          updatedAt: new Date().toISOString()
        };
      }

      writeJson(USERS_FILE, users);
      return jsonResponse({ ok: true, email: targetEmail, banned: nextBanned }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  if (req.method === "GET" && url.pathname.startsWith("/uploads/")) {
    const safeName = path.basename(url.pathname);
    const filePath = path.join(UPLOADS_DIR, safeName);
    if (!fs.existsSync(filePath)) {
      return jsonResponse({ error: "Video not found" }, 404);
    }

    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const ext = path.extname(safeName).toLowerCase();
    const contentType = MIME_MAP[ext] || "application/octet-stream";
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
    return jsonResponse({ posts: readJson(POSTS_FILE) }, 200);
  }

  if (req.method === "POST" && url.pathname === "/database") {
    try {
      const body = await req.json().catch(() => ({}));
      if (body.action === "create_post" && body.post) {
        const posts = readJson(POSTS_FILE);
        const exists = posts.some((p) => String(p.id) === String(body.post.id));
        if (!exists) {
          posts.unshift(body.post);
          writeJson(POSTS_FILE, posts);
        }
        return jsonResponse({ ok: true, post: body.post }, 200);
      }
      return jsonResponse({ error: "Invalid post payload" }, 400);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  if (req.method === "GET" && url.pathname === "/video") {
    return jsonResponse({ clips: readJson(VIDEOS_FILE) }, 200);
  }

  if (req.method === "POST" && url.pathname === "/video") {
    try {
      const contentType = req.headers.get("content-type") || "";
      const rawBuf = Buffer.from(await req.arrayBuffer());

      let clipMeta = null;
      let savedVideoUrl = "";

      if (contentType.includes("multipart/form-data")) {
        const parsed = parseMultipartBuffer(rawBuf, contentType);
        if (parsed.fields.clip) {
          clipMeta = JSON.parse(parsed.fields.clip);
        }
        if (parsed.file && parsed.file.data.length > 0) {
          const ext = path.extname(parsed.file.originalName) || ".mp4";
          const storedName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
          fs.writeFileSync(path.join(UPLOADS_DIR, storedName), parsed.file.data);
          savedVideoUrl = `${url.protocol}//${url.host}/uploads/${storedName}`;
        }
      } else {
        const body = JSON.parse(rawBuf.toString("utf8") || "{}");
        if (body.action === "create_clip" && body.clip) {
          clipMeta = body.clip;
          savedVideoUrl = body.clip.src || "";
        }
      }

      if (!clipMeta) {
        return jsonResponse({ error: "Missing clip data" }, 400);
      }

      const finalClip = {
        ...clipMeta,
        src: savedVideoUrl || clipMeta.src || ""
      };

      const clips = readJson(VIDEOS_FILE);
      const idx = clips.findIndex((c) => String(c.id) === String(finalClip.id));
      if (idx === -1) {
        clips.unshift(finalClip);
      } else if (finalClip.src) {
        clips[idx] = { ...clips[idx], ...finalClip };
      }
      writeJson(VIDEOS_FILE, clips);

      return jsonResponse({ ok: true, clip: finalClip }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  return jsonResponse({ error: "Not found" }, 404);
}

function existingHandleFallback(body) {
  return body?.handle || "";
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
      if (webRes.body && typeof webRes.body.getReader === "function") {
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