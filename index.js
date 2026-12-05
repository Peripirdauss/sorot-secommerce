const http = require('http');
const fs = require('fs');
const path = require('path');
const apiHandler = require('./api');

const PUBLIC_DIR = path.resolve(__dirname, 'public');
const CANONICAL_HOST = (process.env.CANONICAL_HOST || 'sorot.secommercs.com').trim().toLowerCase();

function getRequestHost(req) {
  const forwarded = req.headers['x-forwarded-host'];
  const rawHost = (Array.isArray(forwarded) ? forwarded[0] : forwarded) || req.headers.host || '';
  return String(rawHost).split(',')[0].trim().split(':')[0].toLowerCase();
}

function isCanonicalHost(host) {
  return host === CANONICAL_HOST;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

const server = http.createServer((req, res) => {
  const rawUrl = req.url || '/';
  const cleanUrl = rawUrl.split('?')[0];
  const host = getRequestHost(req);
  const canonicalMatch = isCanonicalHost(host);

  // Baseline security headers
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // Optional strict 301 redirect from *.onrender.com to https://sorot.secommercs.com
  // Preserves /api/health and localhost so Render health checks & local dev never break
  const enforceRedirect = String(process.env.ENFORCE_CANONICAL_HOST || 'false').trim().toLowerCase() === 'true';
  const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '';
  if (enforceRedirect && !canonicalMatch && !isLocalHost && cleanUrl !== '/api/health' && cleanUrl !== '/robots.txt') {
    res.writeHead(301, {
      Location: `https://${CANONICAL_HOST}${rawUrl}`,
      'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet'
    });
    res.end();
    return;
  }

  // Dynamic robots.txt: never reveal private admin paths and prevent non-canonical hosts from being indexed
  if (cleanUrl === '/robots.txt') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    if (canonicalMatch) {
      res.writeHead(200);
      res.end([
        'User-agent: *',
        'Allow: /$',
        'Allow: /app.css$',
        'Allow: /tokens.css$',
        'Allow: /base.css$',
        'Allow: /brand/',
        'Allow: /favicon.png$',
        'Disallow: /'
      ].join('\n') + '\n');
    } else {
      res.writeHead(200, { 'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet' });
      res.end('User-agent: *\nDisallow: /\n');
    }
    return;
  }

  if (cleanUrl === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Block common scanner probes for direct admin HTML filename or hidden files
  if (cleanUrl === '/sipalingganteng.html' || cleanUrl.startsWith('/.') || cleanUrl.includes('..')) {
    res.writeHead(404, { 'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet' });
    res.end('File not found');
    return;
  }

  if (cleanUrl.startsWith('/api')) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
    res.setHeader('Cache-Control', 'no-store');

    if (!res.status) {
      res.status = function(code) {
        this.statusCode = code;
        return this;
      };
    }
    if (!res.json) {
      res.json = function(data) {
        this.setHeader('Content-Type', 'application/json; charset=utf-8');
        this.end(JSON.stringify(data));
        return this;
      };
    }

    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const MAX_BODY_BYTES = 1024 * 1024; // 1 MB cap to prevent OOM
      let bodyData = '';
      let bodyBytes = 0;
      let aborted = false;

      req.on('data', chunk => {
        if (aborted) return;
        bodyBytes += chunk.length;
        if (bodyBytes > MAX_BODY_BYTES) {
          aborted = true;
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Payload terlalu besar (maksimal 1 MB)' }));
          req.destroy();
          return;
        }
        bodyData += chunk;
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          req.body = bodyData ? JSON.parse(bodyData) : {};
        } catch (e) {
          req.body = bodyData;
        }
        apiHandler(req, res);
      });
    } else {
      apiHandler(req, res);
    }
    return;
  }

  const isAdminRoute = cleanUrl === '/sipalingganteng' || cleanUrl === '/sipalingganteng/';
  let resolvedPath;
  if (cleanUrl === '/' || cleanUrl === '') {
    resolvedPath = path.join(PUBLIC_DIR, 'index.html');
  } else if (isAdminRoute) {
    resolvedPath = path.join(PUBLIC_DIR, 'sipalingganteng.html');
  } else {
    const safeRel = path.normalize(cleanUrl).replace(/^([/\\])+/, '');
    resolvedPath = path.resolve(PUBLIC_DIR, safeRel);
  }

  if (resolvedPath !== PUBLIC_DIR && !resolvedPath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet' });
    res.end('Forbidden');
    return;
  }

  fs.readFile(resolvedPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet' });
      res.end('File not found');
      return;
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    if (isAdminRoute) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');
    } else if (!canonicalMatch) {
      // Any non-canonical host (like *.onrender.com) must never be indexed
      res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
    } else if (cleanUrl === '/' || cleanUrl === '') {
      res.setHeader('X-Robots-Tag', 'index, follow');
    } else {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }

    res.writeHead(200, { 'Content-Type': contentType });
    res.end(content);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT} (Canonical Host: ${CANONICAL_HOST})`);
});
