import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

/**
 * Serves the built web page (the `dist/` folder) to a browser on this computer.
 *
 * The engine server uses it only when it is started with WEBSCOUT_STATIC_DIR, which
 * `npm run web` does. It is read-only: GET and HEAD, regular files inside that one
 * folder, and nothing else.
 */

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/** The path part of a request address, without the query or the fragment. */
export function pathOf(address: string): string {
  const end = address.search(/[?#]/);
  return end === -1 ? address : address.slice(0, end);
}

/**
 * Maps a request path to a file path inside `root`. Returns null when the path cannot
 * be read as text or would leave the folder, for example `/../secret`, `/%2e%2e/secret`
 * or `/..\secret`.
 */
export function resolveInside(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) {
    return null;
  }
  const base = resolve(root);
  // Leading slashes are dropped so the path is always read as relative to `root`.
  const target = resolve(base, decoded.replace(/^[/\\]+/, ''));
  return target === base || target.startsWith(base + sep) ? target : null;
}

/**
 * Sends the file for this request and returns true. Returns false, having sent
 * nothing, when there is no such file or the request is not a GET or HEAD, so the
 * caller can answer 404.
 */
export async function serveStatic(root: string, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return false;
  }
  const urlPath = pathOf(request.url ?? '/');
  let file = resolveInside(root, urlPath === '/' ? '/index.html' : urlPath);
  if (!file) {
    return false;
  }

  try {
    let info = await stat(file);
    if (info.isDirectory()) {
      file = join(file, 'index.html');
      info = await stat(file);
    }
    // Only regular files. A device name such as NUL on Windows is not one.
    if (!info.isFile()) {
      return false;
    }
    response.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': info.size,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    if (request.method === 'HEAD') {
      response.end();
      return true;
    }
    createReadStream(file)
      .on('error', () => response.destroy())
      .pipe(response);
    return true;
  } catch {
    return false;
  }
}
