import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { World } from './support/harness.js';

let w: World;
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'solven-web-'));
  await mkdir(join(dir, 'web', 'assets'), { recursive: true });
  await writeFile(join(dir, 'web', 'index.html'), '<!doctype html><title>SOLVEN</title>');
  await writeFile(join(dir, 'web', 'assets', 'app-1.js'), 'export {}');
  await writeFile(join(dir, 'web', 'notes.txt'), 'not for the public');
  await writeFile(join(dir, 'secret.html'), 'outside the folder');
  w = await World.start({ webRoot: join(dir, 'web') });
});
afterAll(async () => {
  await w.stop();
  await rm(dir, { recursive: true });
});

const get = (url: string) => w.app.inject({ method: 'GET', url });

it('serves the interface with a strict policy and no inline code allowed', async () => {
  const page = await get('/');
  expect([page.statusCode, page.headers['content-type']]).toEqual([200, 'text/html; charset=utf-8']);
  const policy = String(page.headers['content-security-policy']);
  expect(policy).toContain("script-src 'self'");
  expect(policy).not.toMatch(/unsafe|https?:/);
  expect((await get('/assets/app-1.js')).headers['cache-control']).toContain('immutable');
});

it.each(['/secret.html', '/../secret.html', '/..%2fsecret.html', '/assets/../../secret.html', '/assets/..%2f..%2fsecret.html', '/notes.txt', '/.env'])(
  'does not serve %s',
  async (url) => {
    expect((await get(url)).statusCode).toBe(404);
  },
);
