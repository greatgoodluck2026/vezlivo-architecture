// Vezlivo Storage - Photos, files and original media
import fs from 'fs';
import path from 'path';
import { createSafeStore } from './safeStore.js';

const MEDIA_DIR = path.resolve('velox_media');
const META_FILE = path.resolve('velox_storage_meta.json');

fs.mkdirSync(MEDIA_DIR, { recursive: true });

const metaStore = createSafeStore(META_FILE, { files: [] });

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleStorage(request) {
  const url = new URL(request.url);
  const meta = metaStore.getState();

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

    await fs.promises.writeFile(filePath, buffer);

    const { result: record, flush } = metaStore.mutate((state) => {
      if (!Array.isArray(state.files)) state.files = [];
      const created = {
        id: `file_${Date.now()}`,
        originalName: filename,
        storedName: safeName,
        mimeType,
        ownerId,
        sizeBytes: buffer.length,
        createdAt: new Date().toISOString(),
      };
      state.files.push(created);
      return created;
    });

    await flush();

    return jsonResponse({ success: true, file: record }, 201);
  }

  return jsonResponse({ success: false, error: 'Storage route not found' }, 404);
}