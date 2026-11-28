// Vezlivo Cache - Feeds, counters and queues
import fs from 'fs';
import path from 'path';

const CACHE_FILE = path.resolve('velox_cache.json');

function loadCache() {
  if (!fs.existsSync(CACHE_FILE)) {
    const initial = {
      feeds: {},
      counters: {},
      queue: [],
    };
    fs.writeFileSync(CACHE_FILE, JSON.stringify(initial, null, 2));
  }
  return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
}

function saveCache(data) {
  fs.writeFileSync(CACHE_FILE, JSON.stringify(data, null, 2));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleCache(request) {
  const url = new URL(request.url);
  const cache = loadCache();

  if (url.pathname === '/cache/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Cache',
      status: 'active',
    });
  }

  // Feed cache: get or set feed items by key (e.g. "home" or userId)
  if (url.pathname === '/cache/feed') {
    const key = url.searchParams.get('key') || 'home';
    if (request.method === 'GET') {
      return jsonResponse({
        success: true,
        key,
        items: cache.feeds[key] || [],
      });
    }
    if (request.method === 'POST') {
      const body = await request.json();
      cache.feeds[key] = Array.isArray(body.items) ? body.items : [];
      saveCache(cache);
      return jsonResponse({ success: true, key, count: cache.feeds[key].length });
    }
  }

  // Counters: increment or read counter by key
  if (url.pathname === '/cache/counter') {
    const key = url.searchParams.get('key');
    if (request.method === 'GET') {
      return jsonResponse({
        success: true,
        key,
        value: key ? (cache.counters[key] || 0) : cache.counters,
      });
    }
    if (request.method === 'POST') {
      const body = await request.json();
      const counterKey = body.key || key;
      const delta = Number(body.delta ?? 1);
      if (!counterKey) {
        return jsonResponse({ success: false, error: 'Counter key required' }, 400);
      }
      cache.counters[counterKey] = (cache.counters[counterKey] || 0) + delta;
      saveCache(cache);
      return jsonResponse({
        success: true,
        key: counterKey,
        value: cache.counters[counterKey],
      });
    }
  }

  // Queue: enqueue job or pop next job
  if (url.pathname === '/cache/queue') {
    if (request.method === 'GET') {
      return jsonResponse({
        success: true,
        length: cache.queue.length,
        queue: cache.queue,
      });
    }
    if (request.method === 'POST') {
      const body = await request.json();
      if (body.action === 'pop') {
        const job = cache.queue.shift() || null;
        saveCache(cache);
        return jsonResponse({ success: true, job, remaining: cache.queue.length });
      }
      const job = {
        id: `job_${Date.now()}`,
        type: body.type || 'general',
        payload: body.payload || {},
        enqueuedAt: new Date().toISOString(),
      };
      cache.queue.push(job);
      saveCache(cache);
      return jsonResponse({ success: true, job, length: cache.queue.length }, 201);
    }
  }

  return jsonResponse({ success: false, error: 'Cache route not found' }, 404);
}