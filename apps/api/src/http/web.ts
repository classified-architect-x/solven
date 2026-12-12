import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import type { App } from './context.js';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

// No inline scripts or styles, nothing from other sites, and no framing.
const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Serve the built interface. Files are read once at start-up and each gets its
 * own route, so a request can never name a path on disk.
 */
export async function webRoutes(app: App, root: string): Promise<void> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    const type = TYPES[extname(entry.name)];
    if (!entry.isFile() || !type) continue;
    const file = join(entry.parentPath, entry.name);
    const body = await readFile(file);
    const path = `/${relative(root, file).split(sep).join('/')}`;
    const hashed = path.startsWith('/assets/');
    app.get(path === '/index.html' ? '/' : path, { config: { access: 'public' }, schema: { hide: true } }, async (_req, reply) =>
      reply
        .header('content-type', type)
        .header('content-security-policy', PAGE_POLICY)
        .header('cache-control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache')
        .send(body),
    );
  }
}
