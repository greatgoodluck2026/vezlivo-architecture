// Vezlivo Storage - Photos, files and original media
import fs from 'fs';
import path from 'path';

const MEDIA_DIR = path.resolve('velox_media');
const META_FILE = path.resolve('velox_storage_meta.json');

function ensureStorage() {
  if (!fs.existsSync(MEDIA_DIR)) {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
  }
  if (!fs.existsSync(META_FILE)) {
    fs.writeFileSync(META_FILE, JSON.stringify({ files: [] }, null, 2));
  }
  return JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
}

function saveMeta(data) {
  fs.writeFileSync(META_FILE, JSON.stringify(data, null, 2));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleStorage(request) {
  const url = new URL(request.url);
  const meta = ensureStorage();

  if (url.pathname === '/storage/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Storage',
      status: 'active',
      mediaDir: MEDIA_DIR,
    });
  }

  if (url.pathname === '/storage/files' && request.method === 'GET') {
    return jsonResponse({ success: true, files: meta.files });
  }

  if (url.pathname === '/storage/upload' && request.method === 'POST') {
    const body = await request.json();
    const {
      filename = `media_${Date.now()}.bin`,
      mimeType = 'application/octet-stream',
      ownerId = null,
      base64Data = '',
    } = body;

    const safeName = `${Date.now()}_${path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const filePath = path.join(MEDIA_DIR, safeName);
    const buffer = base64Data
      ? Buffer.from(base64Data, 'base64')
      : Buffer.from('');

    fs.writeFileSync(filePath, buffer);

    const record = {
      id: `file_${Date.now()}`,
      originalName: filename,
      storedName: safeName,
      mimeType,
      ownerId,
      sizeBytes: buffer.length,
      createdAt: new Date().toISOString(),
    };

    meta.files.push(record);
    saveMeta(meta);

    return jsonResponse({ success: true, file: record }, 201);
  }

  return jsonResponse({ success: false, error: 'Storage route not found' }, 404);
}