// API key loading. The key is read once at startup and is never logged or returned.
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './config.js';

/** Minimal KEY=VALUE parser: ignores blank lines and comments, strips `export ` and quotes. */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const q = value[0];
      const end = value.indexOf(q, 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else {
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[m[1]] = value;
  }
  return out;
}

/** process.env.OPENROUTER_API_KEY wins; otherwise the repo-root .env. Returns '' if absent. */
export function loadApiKey({ env = process.env, envFile = path.join(REPO_ROOT, '.env') } = {}) {
  if (env.OPENROUTER_API_KEY && env.OPENROUTER_API_KEY.trim()) return env.OPENROUTER_API_KEY.trim();
  try {
    const parsed = parseEnvFile(fs.readFileSync(envFile, 'utf8'));
    return (parsed.OPENROUTER_API_KEY || '').trim();
  } catch {
    return '';
  }
}
