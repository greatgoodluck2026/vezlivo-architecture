// Vezlivo Database - Users, posts, comments and relationships
import fs from 'fs';
import path from 'path';

const DB_FILE = path.resolve('velox_db.json');

function loadDatabase() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = {
      users: [],
      posts: [],
      comments: [],
      relationships: [],
    };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function saveDatabase(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleDatabase(request) {
  const url = new URL(request.url);
  const db = loadDatabase();

  if (url.pathname === '/database/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Database',
      status: 'active',
    });
  }

  // Posts: list or create
  if (url.pathname === '/database/posts') {
    if (request.method === 'GET') {
      return jsonResponse({ success: true, posts: db.posts });
    }
    if (request.method === 'POST') {
      const body = await request.json();
      const post = {
        id: body.id || `post_${Date.now()}`,
        authorId: body.authorId || null,
        content: body.content || '',
        mediaUrl: body.mediaUrl || null,
        createdAt: new Date().toISOString(),
      };
      db.posts.push(post);
      saveDatabase(db);
      return jsonResponse({ success: true, post }, 201);
    }
  }

  // Comments: list or create
  if (url.pathname === '/database/comments') {
    if (request.method === 'GET') {
      const postId = url.searchParams.get('postId');
      const comments = postId
        ? db.comments.filter((c) => c.postId === postId)
        : db.comments;
      return jsonResponse({ success: true, comments });
    }
    if (request.method === 'POST') {
      const body = await request.json();
      const comment = {
        id: body.id || `comment_${Date.now()}`,
        postId: body.postId,
        authorId: body.authorId || null,
        text: body.text || '',
        createdAt: new Date().toISOString(),
      };
      db.comments.push(comment);
      saveDatabase(db);
      return jsonResponse({ success: true, comment }, 201);
    }
  }

  // Relationships: follow / unfollow / list
  if (url.pathname === '/database/relationships') {
    if (request.method === 'GET') {
      return jsonResponse({ success: true, relationships: db.relationships });
    }
    if (request.method === 'POST') {
      const body = await request.json();
      const { followerId, followingId, action = 'follow' } = body;
      if (!followerId || !followingId) {
        return jsonResponse(
          { success: false, error: 'followerId and followingId are required' },
          400
        );
      }
      db.relationships = db.relationships.filter(
        (r) => !(r.followerId === followerId && r.followingId === followingId)
      );
      if (action === 'follow') {
        db.relationships.push({
          followerId,
          followingId,
          createdAt: new Date().toISOString(),
        });
      }
      saveDatabase(db);
      return jsonResponse({ success: true, action, followerId, followingId });
    }
  }

  return jsonResponse({ success: false, error: 'Database route not found' }, 404);
}