// Loads config/models.json (single source of truth) and resolves repo paths.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_DATA_DIR = path.join(REPO_ROOT, 'server', 'data');
export const DEFAULT_UPSTREAM_BASE = 'https://openrouter.ai/api/v1';

export function loadConfig(file = path.join(REPO_ROOT, 'config', 'models.json')) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
