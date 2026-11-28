// Vezlivo Search - People, videos and hashtags
import fs from 'fs';
import path from 'path';

const SEARCH_FILE = path.resolve('velox_search.json');

function loadIndex() {
  if (!fs.existsSync(SEARCH_FILE)) {
    const initial = {
      people: [],
      videos: [],
      hashtags: [],
    };
    fs.writeFileSync(SEARCH_FILE, JSON.stringify(initial, null, 2));
  }
  return JSON.parse(fs.readFileSync(SEARCH_FILE, 'utf8'));
}

function saveIndex(data) {
  fs.writeFileSync(SEARCH_FILE, JSON.stringify(data, null, 2));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleSearch(request) {
  const url = new URL(request.url);
  const index = loadIndex();

  if (url.pathname === '/search/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Search',
      status: 'active',
    });
  }

  // Index a person, video, or hashtag
  if (url.pathname === '/search/index' && request.method === 'POST') {
    const body = await request.json();
    const { category, item } = body;

    if (!['people', 'videos', 'hashtags'].includes(category) || !item) {
      return jsonResponse(
        {
          success: false,
          error: 'Valid category ("people", "videos", "hashtags") and item are required',
        },
        400
      );
    }

    index[category].push({
      ...item,
      id: item.id || `${category}_${Date.now()}`,
      indexedAt: new Date().toISOString(),
    });
    saveIndex(index);

    return jsonResponse(
      { success: true, category, count: index[category].length },
      201
    );
  }

  // Query across people, videos, and hashtags
  if (url.pathname === '/search/query' && request.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const type = url.searchParams.get('type'); // optional: people | videos | hashtags

    const matchItem = (obj) => {
      if (!q) return true;
      return JSON.stringify(obj).toLowerCase().includes(q);
    };

    const results = {
      people: !type || type === 'people' ? index.people.filter(matchItem) : [],
      videos: !type || type === 'videos' ? index.videos.filter(matchItem) : [],
      hashtags: !type || type === 'hashtags' ? index.hashtags.filter(matchItem) : [],
    };

    return jsonResponse({ success: true, query: q, results });
  }

  return jsonResponse({ success: false, error: 'Search route not found' }, 404);
}