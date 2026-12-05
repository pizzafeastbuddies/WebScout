import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pathOf, resolveInside, serveStatic } from './staticFiles.ts';

/**
 * A folder with a page in it, and a file named secret.txt NEXT TO that folder. Nothing
 * a browser asks for may ever return the secret.
 */
let outer = '';
let root = '';
let server: Server;
let port = 0;

beforeAll(async () => {
  outer = mkdtempSync(join(tmpdir(), 'webscout-static-'));
  root = join(outer, 'dist');
  mkdirSync(join(root, 'assets'), { recursive: true });
  mkdirSync(join(root, 'empty'));
  writeFileSync(join(outer, 'secret.txt'), 'TOP-SECRET');
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>page</title>');
  writeFileSync(join(root, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(root, 'assets', 'app.css'), 'body{}');
  writeFileSync(join(root, 'logo.svg'), '<svg/>');
  writeFileSync(join(root, 'data.bin'), 'x');

  server = createServer(async (request, response) => {
    if (!(await serveStatic(root, request, response))) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(outer, { recursive: true, force: true });
});

/** Sends the request line exactly as given, so encoded and odd paths are not tidied up by a client. */
function send(path: string, method = 'GET'): Promise<{ status: number; type: string; body: string; length: string }> {
  return new Promise((done, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () =>
        done({
          status: res.statusCode ?? 0,
          type: String(res.headers['content-type'] ?? ''),
          body,
          length: String(res.headers['content-length'] ?? ''),
        }),
      );
    });
    req.on('error', fail);
    req.end();
  });
}

describe('pathOf', () => {
  it('drops the query and the fragment', () => {
    expect(pathOf('/a/b.js?v=1')).toBe('/a/b.js');
    expect(pathOf('/a#top')).toBe('/a');
    expect(pathOf('/plain')).toBe('/plain');
  });
});

describe('resolveInside', () => {
  it('maps a path to a file inside the folder', () => {
    expect(resolveInside(root, '/assets/app.js')).toBe(join(root, 'assets', 'app.js'));
    expect(resolveInside(root, '/')).toBe(root);
  });

  it('refuses every way out of the folder', () => {
    for (const path of [
      '/../secret.txt',
      '/assets/../../secret.txt',
      '/%2e%2e/secret.txt',
      '/%2E%2E%2Fsecret.txt',
      '/..%2fsecret.txt',
      '/..\\secret.txt',
      '/assets/..%5c..%5csecret.txt',
      '/assets/%2e%2e/%2e%2e/secret.txt',
      '//../secret.txt',
      '/\\..\\secret.txt',
    ]) {
      expect(resolveInside(root, path), path).toBeNull();
    }
  });

  it('refuses a null byte and broken encoding', () => {
    expect(resolveInside(root, '/index.html%00.png')).toBeNull();
    expect(resolveInside(root, '/%E0%A4%A')).toBeNull();
  });

  it('refuses an absolute or drive path', () => {
    expect(resolveInside(root, join(outer, 'secret.txt'))).toBeNull();
    expect(resolveInside(root, '/C:/Windows/win.ini')).toBeNull();
  });
});

describe('serveStatic over HTTP', () => {
  it('serves the page at / and at /index.html', async () => {
    for (const path of ['/', '/index.html', '/?x=1']) {
      const result = await send(path);
      expect(result.status, path).toBe(200);
      expect(result.type).toBe('text/html; charset=utf-8');
      expect(result.body).toContain('<title>page</title>');
    }
  });

  it('serves assets with the right content type', async () => {
    expect((await send('/assets/app.js')).type).toBe('text/javascript; charset=utf-8');
    expect((await send('/assets/app.css')).type).toBe('text/css; charset=utf-8');
    expect((await send('/logo.svg')).type).toBe('image/svg+xml');
    expect((await send('/data.bin')).type).toBe('application/octet-stream');
  });

  it('answers HEAD with the headers and no body', async () => {
    const result = await send('/assets/app.js', 'HEAD');
    expect(result.status).toBe(200);
    expect(result.length).toBe('14');
    expect(result.body).toBe('');
  });

  it('does not serve anything but GET and HEAD', async () => {
    expect((await send('/', 'POST')).status).toBe(404);
    expect((await send('/', 'DELETE')).status).toBe(404);
  });

  it('says not found for a missing file, an empty folder, and a folder with no index', async () => {
    expect((await send('/nope.js')).status).toBe(404);
    expect((await send('/empty')).status).toBe(404);
    expect((await send('/empty/')).status).toBe(404);
    expect((await send('/assets')).status).toBe(404);
  });

  it('never returns the secret file next to the folder', async () => {
    for (const path of [
      '/../secret.txt',
      '/%2e%2e/secret.txt',
      '/..%2fsecret.txt',
      '/..%5csecret.txt',
      '/assets/../../secret.txt',
      '/assets/%2e%2e%2f%2e%2e%2fsecret.txt',
      '/%252e%252e/secret.txt',
      '/secret.txt',
    ]) {
      const result = await send(path);
      expect(result.body, path).not.toContain('TOP-SECRET');
      expect(result.status, path).toBe(404);
    }
  });

  it('treats a Windows device name as not found', async () => {
    expect((await send('/NUL')).status).toBe(404);
    expect((await send('/CON')).status).toBe(404);
  });
});
