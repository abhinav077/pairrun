import { describe, expect, it } from 'vitest';

import { guessDetails, guessLines, missingLines, setupHelpLines } from './setup.js';

const guess = {
  path: 'pairrun.yml',
  text: 'version: 1\napp:\n  start: npm start\n',
  framework: 'Next.js',
  pages: ['/', '/about'],
  newPages: ['/new'],
};

describe('a guessed setup in the comment (§13 A7)', () => {
  it('says there was no file, what was opened, and shows the file to commit', () => {
    expect(guessLines(guess).join('\n')).toBe(
      '🔎 **No `pairrun.yml` yet, so pairrun worked out a setup for this Next.js app** and opened `/`, `/about` on both sides. Only the PR has `/new`, so there was nothing to compare it with. Until the file exists, runs count requests, errors and queries only, and never block.',
    );
    const details = guessDetails({ ...guess, file: 'docker-compose.pairrun-db.yml' }).join('\n');
    expect(details).toContain('```yaml\nversion: 1\napp:\n  start: npm start\n```');
    expect(details).toContain('It also needs `docker-compose.pairrun-db.yml`');
  });

  it("keeps a PR's text inside its code block", () => {
    const details = guessDetails({
      ...guess,
      text: 'a: |\n  ```\n  ````\n  <!-- pairrun -->\n',
    });
    expect(details.filter((line) => line === '`````')).toHaveLength(1);
    expect(details.join('\n')).not.toContain('<!--');
  });
});

describe('missing variables in the comment (§13 A7b)', () => {
  it('without a file, asks for a PAIRRUN_ENV_ secret', () => {
    expect(missingLines({ missing: ['APP_SECRET'], guessed: true })).toEqual([
      "🔑 **The app says `APP_SECRET` isn't set.** Add an Actions secret with a test value, named `PAIRRUN_ENV_APP_SECRET`, and re-run. pairrun passes a secret on only with that prefix, so the app never gets your production secrets by accident. PRs from forks get no secrets.",
    ]);
  });

  it('with a file, asks for app.secrets', () => {
    expect(missingLines({ missing: ['A_KEY', 'B_KEY'], guessed: false })).toEqual([
      "🔑 **The app says `A_KEY`, `B_KEY` aren't set.** Add Actions secrets with those names and a test value, and list them under `app.secrets` in `pairrun.yml`. PRs from forks get no secrets.",
    ]);
  });

  it("lists the example environment's names only when the log names none and there's no file", () => {
    const example = ['APP_SECRET'];
    expect(missingLines({ missing: [], guessed: true, example })[0]).toContain(
      "The app's example environment lists `APP_SECRET`",
    );
    expect(missingLines({ missing: [], guessed: false, example })).toEqual([]);
    expect(setupHelpLines({ missing: [], guessed: true })).toEqual([]);
  });
});
