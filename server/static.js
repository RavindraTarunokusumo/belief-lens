// Static serving for the dev harness (/dev/* from dev/, /dist/* from dist/), traversal-safe.
import fs from 'node:fs';
import path from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export function contentTypeFor(file) {
  return TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

/**
 * Resolve a URL path (already stripped of the mount prefix) under `root`.
 * Returns an absolute file path inside root, or null if it escapes / is malformed.
 */
export function resolveInside(root, rel) {
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const base = path.resolve(root);
  const target = path.resolve(base, `.${decoded.startsWith('/') ? '' : '/'}${decoded.replace(/\\/g, '/')}`);
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

/** Serves GET/HEAD for a mount. Returns true if it handled the request (including 404/403). */
export function serveStatic(req, res, { root, rel, headers = {} }) {
  const send = (status, type, body) => {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
  let file = resolveInside(root, rel);
  if (!file) return send(403, 'text/plain; charset=utf-8', 'Forbidden');
  let stat;
  let realFile;
  try {
    stat = fs.statSync(file);
    if (stat.isDirectory()) {
      file = path.join(file, 'index.html');
      stat = fs.statSync(file);
    }
    if (!stat.isFile()) throw new Error('not a file');
    const realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(file);
    if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
      return send(403, 'text/plain; charset=utf-8', 'Forbidden');
    }
  } catch {
    return send(404, 'text/plain; charset=utf-8', 'Not found');
  }
  res.writeHead(200, {
    'Content-Type': contentTypeFor(realFile),
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(realFile)
    .on('error', () => res.destroy())
    .pipe(res);
}
