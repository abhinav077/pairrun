import { describe, expect, it } from 'vitest';

import { parseDismissalsArgs, repoFromOrigin, runDismissals } from './dismissals-command.js';

describe('pairrun dismissals (§13 G7c)', () => {
  it('takes the user a custom token comments as (§13 I1b)', () => {
    expect(parseDismissalsArgs(['--bot-login', 'my-app[bot]'])).toMatchObject({
      botLogin: 'my-app[bot]',
    });
    expect(() => parseDismissalsArgs(['--bot-login', 'not a name'])).toThrow(
      /--bot-login must be a GitHub user name/,
    );
  });

  it('reads its options', () => {
    expect(parseDismissalsArgs([])).toEqual({ prs: 100, json: false });
    expect(parseDismissalsArgs(['--repo', 'o/r', '--prs', '20', '--json'])).toEqual({
      repo: 'o/r',
      prs: 20,
      json: true,
    });
    expect(parseDismissalsArgs(['-h'])).toBe('help');
    expect(() => parseDismissalsArgs(['--prs', '0'])).toThrow(/--prs/);
    expect(() => parseDismissalsArgs(['--repo', 'nope'])).toThrow(/owner\/name/);
  });

  it("finds the repository from origin's GitHub URL", () => {
    for (const url of [
      'https://github.com/octo/shop.git',
      'git@github.com:octo/shop.git',
      'https://github.com/octo/shop',
    ]) {
      expect(repoFromOrigin(() => `${url}\n`)).toBe('octo/shop');
    }
    expect(repoFromOrigin(() => 'https://gitlab.com/octo/shop.git')).toBeUndefined();
    expect(
      repoFromOrigin(() => {
        throw new Error('no origin');
      }),
    ).toBeUndefined();
  });

  it('needs a token, and uses the GitHub CLI login when there is no variable', async () => {
    const out: string[] = [];
    const noToken = runDismissals(
      { repo: 'octo/shop', prs: 1, json: true },
      {
        stdout: (t) => out.push(t),
        stderr: () => undefined,
        env: {},
        exec: () => {
          throw new Error('no gh');
        },
      },
    );
    await expect(noToken).rejects.toThrow(/GITHUB_TOKEN/);

    const seen: string[] = [];
    const fakeFetch = (url: string, init?: RequestInit): Promise<Response> => {
      seen.push(new Headers(init?.headers).get('authorization') ?? '');
      return Promise.resolve(new Response(url.includes('/pulls?') ? '[]' : '[]'));
    };
    const code = await runDismissals(
      { repo: 'octo/shop', prs: 5, json: true },
      {
        stdout: (t) => out.push(t),
        stderr: () => undefined,
        env: {},
        exec: (file) => (file === 'gh' ? 'gho_from_cli\n' : ''),
        fetch: fakeFetch as typeof fetch,
      },
    );
    expect(code).toBe(0);
    expect(seen).toEqual(['Bearer gho_from_cli']);
    expect(JSON.parse(out.join(''))).toMatchObject({ repo: 'octo/shop', prs: 0, withData: 0 });
  });
});
