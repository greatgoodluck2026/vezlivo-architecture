// Vezlivo Database - Users, posts, comments and relationships
import crypto from 'crypto';
import path from 'path';
import { createSafeStore } from './safeStore.js';

const DB_FILE = path.resolve('velox_db.json');

const dbStore = createSafeStore(DB_FILE, {
  users: [],
  posts: [],
  comments: [],
  relationships: [],
});

function createId(prefix) {
  const rand = crypto.randomBytes(3).toString('hex');
  return `${prefix}_${Date.now()}_${rand}`;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleDatabase(request) {
  const url = new URL(request.url);
  const db = dbStore.getState();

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
      const { result: post, flush } = dbStore.mutate((state) => {
        if (!Array.isArray(state.posts)) state.posts = [];
        const created = {
          id: body.id || createId('post'),
          authorId: body.authorId || null,
          content: body.content || '',
          mediaUrl: body.mediaUrl || null,
          createdAt: new Date().toISOString(),
        };
        state.posts.push(created);
        return created;
      });
      await flush();
      return jsonResponse({ success: true, post }, 201);
    }
  }

  // Comments: list or create
  if (url.pathname === '/database/comments') {
    if (request.method === 'GET') {
      const postId = url.searchParams.get('postId');
      const comments = Array.isArray(db.comments)
        ? postId
          ? db.comments.filter((c) => c.postId === postId)
          : db.comments
        : [];
      return jsonResponse({ success: true, comments });
    }
    if (request.method === 'POST') {
      const body = await request.json();
      const { result: comment, flush } = dbStore.mutate((state) => {
        if (!Array.isArray(state.comments)) state.comments = [];
        const created = {
          id: body.id || createId('comment'),
          postId: body.postId,
          authorId: body.authorId || null,
          text: body.text || '',
          createdAt: new Date().toISOString(),
        };
        state.comments.push(created);
        return created;
      });
      await flush();
      return jsonResponse({ success: true, comment }, 201);
    }
  }

  // Relationships: follow / unfollow / list
  if (url.pathname === '/database/relationships') {
    if (request.method === 'GET') {
      return jsonResponse({
        success: true,
        relationships: Array.isArray(db.relationships) ? db.relationships : [],
      });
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
      const { flush } = dbStore.mutate((state) => {
        if (!Array.isArray(state.relationships)) state.relationships = [];
        state.relationships = state.relationships.filter(
          (r) => !(r.followerId === followerId && r.followingId === followingId)
        );
        if (action === 'follow') {
          state.relationships.push({
            followerId,
            followingId,
            createdAt: new Date().toISOString(),
          });
        }
      });
      await flush();
      return jsonResponse({ success: true, action, followerId, followingId });
    }
  }

  return jsonResponse({ success: false, error: 'Database route not found' }, 404);
}