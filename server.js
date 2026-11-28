// Vezlivo Local Runner - Starts HTTP server and forwards requests to gateway.js
import http from 'http';
import { handleGateway } from './gateway.js';

const PORT = process.env.PORT || 3000;

const server = http.createServer(async (req, res) => {
  try {
    const fullUrl = `http://${req.headers.host || `localhost:${PORT}`}${req.url}`;

    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }

    const body =
      req.method === 'GET' || req.method === 'HEAD' || chunks.length === 0
        ? undefined
        : Buffer.concat(chunks);

    const webRequest = new Request(fullUrl, {
      method: req.method,
      headers: req.headers,
      body,
    });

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
    if (!res.headersSent && typeof res.setHeader === 'function') {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
    }
    if (!res.writableEnded) {
      res.end(JSON.stringify({ success: false, error: err?.message || 'Gateway error' }));
    }
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Vezlivo API Gateway running on http://localhost:${PORT}`);
});