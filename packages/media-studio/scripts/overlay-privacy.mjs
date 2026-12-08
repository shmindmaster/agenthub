// Optional private-overlay lookup shared by the media-studio Node scripts.
// Public defaults live beside the code. When AGENTHUB_OVERLAY names an overlay root that holds privacy/<name>,
// that file replaces the public default; with no overlay the default is used.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function overlayPath(name, defaultPath) {
  const root = process.env.AGENTHUB_OVERLAY;
  if (root) {
    const candidate = join(root, 'privacy', name);
    if (existsSync(candidate)) return candidate;
  }
  return defaultPath instanceof URL ? fileURLToPath(defaultPath) : defaultPath;
}

export function overlayJson(name, defaultPath) {
  return JSON.parse(readFileSync(overlayPath(name, defaultPath), 'utf8').replace(/^\uFEFF/, ''));
}
