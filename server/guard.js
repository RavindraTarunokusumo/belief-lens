// Request guard (CONTRACT section 2): origin, host, content-type, body size.

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const MAX_BODY_BYTES = 2 * 1024 * 1024;

const EXT_ORIGIN = /^chrome-extension:\/\/([^/\s]+)$/;

/** True if the (present) Origin header is allowed. An absent Origin is handled by the caller. */
export function isAllowedOrigin(origin, { port, allowedExtensionIds = [] }) {
  const ext = EXT_ORIGIN.exec(origin);
  if (ext) return allowedExtensionIds.length === 0 || allowedExtensionIds.includes(ext[1]);
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

/** Defends against DNS rebinding: Host must be a loopback name (or the configured host). */
export function isAllowedHost(hostHeader, { port, host }) {
  if (!hostHeader) return true; // HTTP/1.0 clients; nothing to rebind
  const allowed = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `${host}:${port}`]);
  return allowed.has(hostHeader.toLowerCase());
}

export function isJsonContentType(value) {
  if (!value) return false;
  return value.split(';')[0].trim().toLowerCase() === 'application/json';
}

/** Reads and parses a JSON object body with a hard size limit (excess bytes are drained, not stored). */
export function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    let size = 0;
    let tooLarge = Number.isFinite(declared) && declared > limit;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => reject(new HttpError(400, 'bad_request', 'Request stream error.')));
    req.on('end', () => {
      if (tooLarge) return reject(new HttpError(413, 'bad_request', 'Request body exceeds the 2 MB limit.'));
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'bad_request', 'Body must be a JSON object.'));
      }
    });
  });
}
