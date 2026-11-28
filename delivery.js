// Vezlivo Delivery - Global media delivery and caching
import fs from 'fs';
import path from 'path';

const DELIVERY_FILE = path.resolve('velox_delivery.json');

function loadDelivery() {
  if (!fs.existsSync(DELIVERY_FILE)) {
    const initial = {
      edges: ['local-node-1', 'edge-af-south', 'edge-eu-west', 'edge-us-east'],
      cachedAssets: {},
    };
    fs.writeFileSync(DELIVERY_FILE, JSON.stringify(initial, null, 2));
  }
  return JSON.parse(fs.readFileSync(DELIVERY_FILE, 'utf8'));
}

function saveDelivery(data) {
  fs.writeFileSync(DELIVERY_FILE, JSON.stringify(data, null, 2));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function handleDelivery(request) {
  const url = new URL(request.url);
  const store = loadDelivery();

  if (url.pathname === '/delivery/health') {
    return jsonResponse({
      success: true,
      module: 'Vezlivo Delivery',
      status: 'active',
      edges: store.edges,
    });
  }

  // Register or cache a media asset at the edge
  if (url.pathname === '/delivery/cache' && request.method === 'POST') {
    const body = await request.json();
    const { assetId, sourceUrl, ttlSeconds = 3600 } = body;
    if (!assetId) {
      return jsonResponse({ success: false, error: 'assetId is required' }, 400);
    }
    store.cachedAssets[assetId] = {
      assetId,
      sourceUrl: sourceUrl || null,
      ttlSeconds,
      edge: store.edges[0],
      cachedAt: new Date().toISOString(),
    };
    saveDelivery(store);
    return jsonResponse(
      { success: true, entry: store.cachedAssets[assetId] },
      201
    );
  }

  // Resolve edge delivery status (HIT or MISS) for an asset
  if (url.pathname === '/delivery/resolve' && request.method === 'GET') {
    const assetId = url.searchParams.get('assetId');
    if (!assetId) {
      return jsonResponse({ success: false, error: 'assetId is required' }, 400);
    }
    const entry = store.cachedAssets[assetId];
    return jsonResponse({
      success: true,
      assetId,
      cacheStatus: entry ? 'HIT' : 'MISS',
      entry: entry || null,
      deliveryPath: `/delivery/asset/${encodeURIComponent(assetId)}`,
    });
  }

  return jsonResponse({ success: false, error: 'Delivery route not found' }, 404);
}