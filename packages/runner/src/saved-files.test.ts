/**
 * Nothing secret is ever saved (spec I6, I6b, I6c): a real run in a real
 * browser, with network files and traces saved, against an app that puts a
 * secret everywhere it can (the saved login's cookie, `Set-Cookie`,
 * `Authorization`, a token in a query, in a path, in a nested encoded URL, in a
 * JWT, in a redirect, in a JSON body, in a typed and posted password). Every
 * saved file is read back, zip entries included, and no secret may survive.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readZip } from '@pairrun/probes';
import type { Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { launchBrowser } from './browser.js';
import { createTestFunction, finishFlows, type Flow, type FlowTarget } from './flow-api.js';
import { runComparison, type ComparisonResult } from './run-loop.js';

const SECRETS = {
  loginCookie: 'ckLoginSecret0001',
  localStorage: 'lsSecret0002',
  setCookie: 'setCookieSecret0003',
  authorization: 'authHeaderSecret0004',
  query: 'querySecret0005',
  path: 'Pq7xZ2mK9wR4tY6uB1',
  nestedPath: 'Hn3vC8bL5qW1eR7tY2',
  nestedQuery: 'nestedSecret0006',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJqd3RTZWNyZXQifQ.c2lnbmF0dXJlMDAwNw',
  body: 'bodySecret0007',
  typed: 'typedPassword0008',
  redirect: 'locSecret0009',
  referer: 'Rf4kD9sL2mN6pQ8vX3',
};

const nested = encodeURIComponent(
  `https://id.test/cb/${SECRETS.nestedPath}?code=${SECRETS.nestedQuery}&x=1`,
);

const html = `<!doctype html><title>Login</title>
<form method="post" action="/login"><input type="password" name="password" id="pw"><button id="go">Go</button></form>
<a href="/reset/${SECRETS.referer}" id="link">reset</a>
<script>
  fetch('/api/reset/${SECRETS.path}?token=${SECRETS.query}&page=2', {
    headers: { Authorization: 'Bearer ${SECRETS.authorization}' },
  });
  fetch('/api/next?next=${nested}');
  fetch('/api/auth/${SECRETS.jwt}');
  fetch('/api/session').then((r) => r.json());
</script>`;

function app(): Server {
  return createServer((request, response) => {
    const url = request.url ?? '/';
    if (url === '/') {
      response.setHeader('content-type', 'text/html');
      response.setHeader('set-cookie', `sess=${SECRETS.setCookie}; Path=/`);
      response.end(html);
    } else if (url === '/login') {
      request.resume();
      response.statusCode = 303;
      response.setHeader('location', `/done?session=${SECRETS.redirect}`);
      response.end();
    } else if (url === '/api/session') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ accessToken: SECRETS.body }));
    } else if (url.startsWith('/done') || url.startsWith('/reset/')) {
      response.setHeader('content-type', 'text/html');
      response.end('<!doctype html><title>Done</title><p>done</p>');
    } else {
      response.setHeader('content-type', 'application/json');
      response.end('{"ok":true}');
    }
  });
}

function declare(): Flow[] {
  const target: FlowTarget = { file: '/app/login.spec.ts', flows: [], problems: [], notes: [] };
  let loading: FlowTarget | undefined = target;
  const test = createTestFunction(() => loading);
  test('log in', async ({ page }: { page: Page }) => {
    await test.step('open', async () => {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
    });
    await test.step('reset link', async () => {
      await page.click('#link');
      await page.waitForURL('**/reset/**');
      await page.goBack();
    });
    await test.step('post', async () => {
      await page.fill('#pw', SECRETS.typed);
      await page.click('#go');
      await page.waitForURL('**/done**');
    });
  });
  loading = undefined;
  return finishFlows(target);
}

let server: Server;
let out: string;
let result: ComparisonResult;

beforeAll(async () => {
  server = app();
  const url = await new Promise<string>((done) => {
    server.listen(0, '127.0.0.1', () => {
      done(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });
  const storageState = {
    cookies: [
      {
        name: 'login',
        value: SECRETS.loginCookie,
        domain: '127.0.0.1',
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: 'Lax' as const,
      },
    ],
    origins: [{ origin: url, localStorage: [{ name: 'jwt', value: SECRETS.localStorage }] }],
  };
  out = mkdtempSync(join(tmpdir(), 'pairrun-saved-'));
  const { browser } = await launchBrowser({});
  try {
    result = await runComparison({
      browser,
      flows: declare(),
      sides: { base: { url, storageState }, pr: { url, storageState } },
      pairs: 2,
      diagnosticRuns: 1,
      outDir: out,
    });
  } finally {
    await browser.close();
  }
}, 120_000);

afterAll(() => {
  server.close();
  if (process.env['KEEP_SAVED'] !== undefined) console.log('kept', out);
  else rmSync(out, { recursive: true, force: true });
});

/** Every saved file's text, zip entries one by one. */
function savedTexts(dir: string): { name: string; text: string }[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return savedTexts(path);
    const data = readFileSync(path);
    if (name.endsWith('.zip')) {
      return readZip(data).map((entry) => ({
        name: `${path}!${entry.name}`,
        text: entry.data.toString('latin1'),
      }));
    }
    return [{ name: path, text: data.toString('latin1') }];
  });
}

describe('saved files (I6)', () => {
  it('ran, and saved network files and traces', () => {
    const failures = result.runs.flatMap((r) => (r.failure === undefined ? [] : [r.failure]));
    expect(failures).toEqual([]);
    const names = savedTexts(out).map((file) => file.name);
    expect(names.some((name) => name.endsWith('.har'))).toBe(true);
    expect(names.some((name) => name.endsWith('!trace.network'))).toBe(true);
    // The trace still holds the requests, so it is still worth opening.
    const network = savedTexts(out).find((file) => file.name.endsWith('!trace.network'));
    expect(network?.text).toContain('/api/session');
    expect(network?.text).toContain('/api/reset/:secret');
  });

  it('keeps no secret in any of them', () => {
    // The secrets are letters and digits only (and a JWT's dots), so an encoded copy reads the same.
    const leaks: string[] = [];
    for (const file of savedTexts(out)) {
      for (const [what, secret] of Object.entries(SECRETS)) {
        if (file.text.includes(secret)) leaks.push(`${what} in ${file.name}`);
      }
    }
    expect(leaks).toEqual([]);
  });
});
