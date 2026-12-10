export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, bucket: "vezlivo-media" }), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname.startsWith("/upload/")) {
      const key = decodeURIComponent(url.pathname.slice("/upload/".length));
      if (!key) {
        return new Response("Missing object key", { status: 400 });
      }
      if (request.method !== "PUT" && request.method !== "POST") {
        return new Response("Use PUT or POST to upload", { status: 405 });
      }
      if (!request.body) {
        return new Response("Missing file body", { status: 400 });
      }

      const contentType = request.headers.get("Content-Type") || "application/octet-stream";
      await env.VEZLIVO_MEDIA.put(key, request.body, {
        httpMetadata: { contentType }
      });

      return new Response(JSON.stringify({ uploaded: true, key }), {
        status: 201,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname.startsWith("/media/")) {
      const key = decodeURIComponent(url.pathname.slice("/media/".length));
      if (!key) {
        return new Response("Missing object key", { status: 400 });
      }

      if (request.method === "GET" || request.method === "HEAD") {
        const obj = await env.VEZLIVO_MEDIA.get(key);
        if (!obj) {
          return new Response("Not found", { status: 404 });
        }
        const headers = new Headers();
        obj.writeHttpMetadata(headers);
        headers.set("etag", obj.httpEtag);
        return new Response(request.method === "HEAD" ? null : obj.body, { headers });
      }
    }

    return new Response("Vezlivo gateway active", { status: 200 });
  }
};