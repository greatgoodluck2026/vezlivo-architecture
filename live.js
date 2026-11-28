// Vezlivo Live - Live broadcasting and distribution
import fs from 'fs';
import path from 'path';

const LIVE_FILE = path.resolve('velox_live.json');

function loadStreams() {
  if (!fs.existsSync(LIVE_FILE)) {
    fs.writeFileSync(LIVE_FILE, JSON.stringify({ streams: [] }, null, 2));
  }
  return JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8'));
}

function saveStreams(data) {
  fs.writeFileSync(LIVE_FILE, JSON.stringify(data, null, 2));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleLive(request) {
  const url = new URL(request.url);
  const store = loadStreams();

  if (url.pathname === '/live/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Live',
      status: 'active',
    });
  }

  if (url.pathname === '/live/streams' && request.method === 'GET') {
    return jsonResponse({ success: true, streams: store.streams });
  }

  // Start a new live broadcast
  if (url.pathname === '/live/start' && request.method === 'POST') {
    const body = await request.json();
    const stream = {
      id: body.id || `live_${Date.now()}`,
      hostId: body.hostId || null,
      title: body.title || 'Live Broadcast',
      status: 'live',
      viewers: 0,
      ingestUrl: body.ingestUrl || `rtmp://localhost/live/${Date.now()}`,
      startedAt: new Date().toISOString(),
      endedAt: null,
    };
    store.streams.push(stream);
    saveStreams(store);
    return jsonResponse({ success: true, stream }, 201);
  }

  // Update viewer count or distribution status
  if (url.pathname === '/live/update' && request.method === 'POST') {
    const body = await request.json();
    const { id, viewers, status } = body;
    const index = store.streams.findIndex((s) => s.id === id);
    if (index < 0) {
      return jsonResponse({ success: false, error: 'Stream not found' }, 404);
    }
    if (typeof viewers === 'number') {
      store.streams[index].viewers = viewers;
    }
    if (status) {
      store.streams[index].status = status;
    }
    store.streams[index].updatedAt = new Date().toISOString();
    saveStreams(store);
    return jsonResponse({ success: true, stream: store.streams[index] });
  }

  // End an active live broadcast
  if (url.pathname === '/live/stop' && request.method === 'POST') {
    const body = await request.json();
    const index = store.streams.findIndex((s) => s.id === body.id);
    if (index < 0) {
      return jsonResponse({ success: false, error: 'Stream not found' }, 404);
    }
    store.streams[index].status = 'ended';
    store.streams[index].endedAt = new Date().toISOString();
    saveStreams(store);
    return jsonResponse({ success: true, stream: store.streams[index] });
  }

  return jsonResponse({ success: false, error: 'Live route not found' }, 404);
}