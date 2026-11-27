// In-memory triage cache: lets /api/module escalate using server-side Stage 1 scores.
import crypto from 'node:crypto';

export function sourceKey(source) {
  const h = crypto.createHash('sha256');
  h.update(String(source.url));
  h.update('\n');
  h.update(String(source.text));
  h.update('\n');
  h.update(JSON.stringify(source.segments));
  return h.digest('hex');
}

export class TriageCache {
  constructor(max = 200) {
    this.max = max;
    this.map = new Map();
  }

  get(source) {
    return this.map.get(sourceKey(source)) ?? null;
  }

  set(source, triage) {
    const key = sourceKey(source);
    this.map.delete(key);
    this.map.set(key, triage);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
}
