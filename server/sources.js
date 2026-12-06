// "Find sources" for one verifiable claim (POST /api/sources).
// Re-exports pure helpers from shared/sources.js plus sha256 cache keying for Node.
import crypto from 'node:crypto';

export * from '../shared/sources.js';

export function sourcesCacheKey({ claim, context, article }) {
  return crypto
    .createHash('sha256')
    .update(`${claim.toLowerCase()}\n${context}\n${article.url}`)
    .digest('hex');
}
