// Vezlivo Local Runner - Starts HTTP server and forwards requests to gateway.js
import http from 'http';
import { handleGateway } from './gateway.js';

const PORT = Number(process.env.PORT) || 3000;
const MAX_BUFFERED_BODY_BYTES =
  Number(process.env.MAX_BUFFERED_BODY_BYTES) || 500 * 1024 * 1024; // 500 MB cap

function applyErrorCorsHeaders(res) {
  if (typeof res.setHeader === 'function') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const fullUrl = `http://${req.headers.host || `localhost:${PORT}`}${req.url}`;

    let body;
    let totalBytes = 0;

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const chunks = [];
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BUFFERED_BODY_BYTES) {
          res.statusCode = 413;
          applyErrorCorsHeaders(res);
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              success: false,
              error: 'This video is more than 500 MB. Please choose a video up to 500 MB.',
            })
          );
          req.destroy();
          return;
        }
        chunks.push(chunk);
      }
      if (chunks.length > 0) {
        body = Buffer.concat(chunks);
      }
    }

    const requestInit = {
      method: req.method,
      headers: req.headers,
    };

    if (body !== undefined) {
      requestInit.body = body;
      requestInit.duplex = 'half';
    }

    const webRequest = new Request(fullUrl, requestInit);
    const webResponse = await handleGateway(webRequest, process.env);

    // If handleGateway already wrote directly to a Node res and returned undefined/null
    if (!webResponse) {
      if (!res.writableEnded) res.end();
      return;
    }

    res.statusCode = webResponse.status || 200;
    if (webResponse.headers && typeof webResponse.headers.forEach === 'function') {
      webResponse.headers.forEach((value, key) => {
        if (typeof res.setHeader === 'function') {
          res.setHeader(key, value);
        }
      });
    }

    if (typeof webResponse.arrayBuffer === 'function') {
      const buffer = Buffer.from(await webResponse.arrayBuffer());
      res.end(buffer);
    } else {
      res.end(JSON.stringify(webResponse));
    }
  } catch (err) {
    if (!res.headersSent) {
      res.statusCode = 500;
      applyErrorCorsHeaders(res);
      if (typeof res.setHeader === 'function') {
        res.setHeader('Content-Type', 'application/json');
      }
    }
    if (!res.writableEnded) {
      res.end(
        JSON.stringify({
          success: false,
          error: err?.message || 'Gateway error',
        })
      );
    }
  }
});

// Allow enough time for larger video uploads (up to 500 MB) without hanging stalled sockets
server.requestTimeout = 300000; // 5 minutes
server.headersTimeout = 30000;  // 30 seconds

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Vezlivo API Gateway running on http://localhost:${PORT}`);
});