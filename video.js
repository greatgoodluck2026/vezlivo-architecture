// Vezlivo Video - Uploads, processing, live and playback
import fs from 'fs';
import path from 'path';

const VIDEO_FILE = path.resolve('velox_video.json');

function loadVideos() {
  if (!fs.existsSync(VIDEO_FILE)) {
    fs.writeFileSync(VIDEO_FILE, JSON.stringify({ videos: [] }, null, 2));
  }
  return JSON.parse(fs.readFileSync(VIDEO_FILE, 'utf8'));
}

function saveVideos(data) {
  fs.writeFileSync(VIDEO_FILE, JSON.stringify(data, null, 2));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleVideo(request) {
  const url = new URL(request.url);
  const store = loadVideos();

  if (url.pathname === '/video/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Video',
      status: 'active',
    });
  }

  if (url.pathname === '/video/list' && request.method === 'GET') {
    return jsonResponse({ success: true, videos: store.videos });
  }

  // Register a video upload & queue processing
  if (url.pathname === '/video/upload' && request.method === 'POST') {
    const body = await request.json();
    const video = {
      id: body.id || `vid_${Date.now()}`,
      title: body.title || 'Untitled Video',
      ownerId: body.ownerId || null,
      sourceUrl: body.sourceUrl || null,
      status: 'queued',
      renditions: ['1080p', '720p', '480p'],
      playbackUrl: null,
      createdAt: new Date().toISOString(),
    };
    store.videos.push(video);
    saveVideos(store);
    return jsonResponse({ success: true, video }, 201);
  }

  // Update processing status or attach playback manifest URL
  if (url.pathname === '/video/process' && request.method === 'POST') {
    const body = await request.json();
    const { id, status = 'ready', playbackUrl } = body;
    const index = store.videos.findIndex((v) => v.id === id);
    if (index < 0) {
      return jsonResponse({ success: false, error: 'Video not found' }, 404);
    }
    store.videos[index].status = status;
    store.videos[index].playbackUrl =
      playbackUrl || store.videos[index].playbackUrl || `/video/playback/${id}`;
    store.videos[index].updatedAt = new Date().toISOString();
    saveVideos(store);
    return jsonResponse({ success: true, video: store.videos[index] });
  }

  // Lookup playback info by id
  if (url.pathname.startsWith('/video/playback/') && request.method === 'GET') {
    const id = url.pathname.replace('/video/playback/', '');
    const video = store.videos.find((v) => v.id === id);
    if (!video) {
      return jsonResponse({ success: false, error: 'Video not found' }, 404);
    }
    return jsonResponse({
      success: true,
      id: video.id,
      status: video.status,
      renditions: video.renditions,
      playbackUrl: video.playbackUrl || `/video/playback/${video.id}`,
    });
  }

  return jsonResponse({ success: false, error: 'Video route not found' }, 404);
}