// Vezlivo Video - Uploads, processing, live and playback
import path from 'path';
import { createSafeStore } from './safeStore.js';

const VIDEO_FILE = path.resolve('velox_video.json');
const MAX_CONCURRENT_JOBS = Number(process.env.VIDEO_WORKER_CONCURRENCY) || 2;

const videoStore = createSafeStore(VIDEO_FILE, { videos: [] });

// Bounded background worker queue so heavy jobs never freeze the laptop
const jobQueue = [];
let activeJobs = 0;

function enqueueProcessingJob(jobFn) {
  jobQueue.push(jobFn);
  drainQueue();
}

function drainQueue() {
  while (activeJobs < MAX_CONCURRENT_JOBS && jobQueue.length > 0) {
    const nextJob = jobQueue.shift();
    activeJobs += 1;
    Promise.resolve()
      .then(() => nextJob())
      .catch((err) => {
        console.error('Video worker job error:', err?.message || err);
      })
      .finally(() => {
        activeJobs -= 1;
        drainQueue();
      });
  }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleVideo(request) {
  const url = new URL(request.url);
  const store = videoStore.getState();

  if (url.pathname === '/video/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Video',
      status: 'active',
      queue: {
        queued: jobQueue.length,
        active: activeJobs,
        maxConcurrency: MAX_CONCURRENT_JOBS,
      },
    });
  }

  if (url.pathname === '/video/list' && request.method === 'GET') {
    return jsonResponse({ success: true, videos: store.videos });
  }

  // Register a video upload & queue processing
  if (url.pathname === '/video/upload' && request.method === 'POST') {
    const body = await request.json();
    const { result: video, flush } = videoStore.mutate((state) => {
      if (!Array.isArray(state.videos)) state.videos = [];
      const created = {
        id: body.id || `vid_${Date.now()}`,
        title: body.title || 'Untitled Video',
        ownerId: body.ownerId || null,
        sourceUrl: body.sourceUrl || null,
        status: 'queued',
        renditions: ['1080p', '720p', '480p'],
        playbackUrl: null,
        createdAt: new Date().toISOString(),
      };
      state.videos.push(created);
      return created;
    });

    await flush();

    // Queue background worker slot without blocking the upload response
    enqueueProcessingJob(async () => {
      const { flush: flushProcessing } = videoStore.mutate((state) => {
        const target = state.videos.find((v) => v.id === video.id);
        if (target && target.status === 'queued') {
          target.status = 'processing';
          target.updatedAt = new Date().toISOString();
        }
      });
      await flushProcessing();
    });

    return jsonResponse({ success: true, video }, 201);
  }

  // Update processing status or attach playback manifest URL
  if (url.pathname === '/video/process' && request.method === 'POST') {
    const body = await request.json();
    const { id, status = 'ready', playbackUrl } = body;

    const { result: updatedVideo, flush } = videoStore.mutate((state) => {
      if (!Array.isArray(state.videos)) state.videos = [];
      const index = state.videos.findIndex((v) => v.id === id);
      if (index < 0) return null;

      state.videos[index].status = status;
      state.videos[index].playbackUrl =
        playbackUrl || state.videos[index].playbackUrl || `/video/playback/${id}`;
      state.videos[index].updatedAt = new Date().toISOString();
      return state.videos[index];
    });

    if (!updatedVideo) {
      return jsonResponse({ success: false, error: 'Video not found' }, 404);
    }

    await flush();
    return jsonResponse({ success: true, video: updatedVideo });
  }

  // Lookup playback info by id
  if (url.pathname.startsWith('/video/playback/') && request.method === 'GET') {
    const id = url.pathname.replace('/video/playback/', '');
    const videos = Array.isArray(store.videos) ? store.videos : [];
    const video = videos.find((v) => v.id === id);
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