import { describe, expect, it } from 'vitest';

import { MAX_MISSING, missingVariables } from './missing-variables.js';

describe('missingVariables (§13 A7b)', () => {
  it.each([
    ['Error: APP_SECRET is not set', ['APP_SECRET']],
    ['Error: process.env.APP_SECRET is undefined', ['APP_SECRET']],
    ['The `APP_SECRET` environment variable is missing', ['APP_SECRET']],
    ['Error: $APP_SECRET must be set', ['APP_SECRET']],
    ['Missing required environment variable: APP_SECRET', ['APP_SECRET']],
    ['Missing env var "STRIPE_KEY"', ['STRIPE_KEY']],
    ['Please define the MONGODB_URI environment variable inside .env.local', ['MONGODB_URI']],
    ['error: Environment variable not found: DATABASE_URL.', ['DATABASE_URL']],
    ["KeyError: 'DJANGO_SECRET_KEY'", ['DJANGO_SECRET_KEY']],
    ['Could not resolve placeholder \'MAIL_TOKEN\' in value "${MAIL_TOKEN}"', ['MAIL_TOKEN']],
    ['start.sh: line 3: APP_SECRET: unbound variable', ['APP_SECRET']],
    ["  APP_SECRET: [ 'Required' ],", ['APP_SECRET']],
    ['{"AUTH_URL":["Required"],"AUTH_SECRET":["Required"]}', ['AUTH_URL', 'AUTH_SECRET']],
    [
      'level=warning msg="The \\"APP_SECRET\\" variable is not set. Defaulting to a blank string."',
      ['APP_SECRET'],
    ],
    ['  → at APP_SECRET', ['APP_SECRET']],
    ['MissingAppKeyException: No application encryption key has been specified.', ['APP_KEY']],
    ["Missing `secret_key_base` for 'production' environment, set this", ['SECRET_KEY_BASE']],
    [
      'Missing encryption key to decrypt file with. Ask your team for your master key and write it to config/master.key',
      ['RAILS_MASTER_KEY'],
    ],
    ['KeyError: key not found: "APP_SECRET"', ['APP_SECRET']],
    ['ImproperlyConfigured: Set the SECRET_KEY environment variable', ['SECRET_KEY']],
    ['ZodError: [{ "path": ["APP_SECRET"], "message": "Required" }]', ['APP_SECRET']],
    ['\u001b[31mAPP_SECRET is required\u001b[0m', ['APP_SECRET']],
  ])('reads %s', (line, names) => {
    expect(missingVariables([line])).toEqual(names);
  });

  it('reads a list under a heading, and stops at the next sentence', () => {
    expect(
      missingVariables([
        'The following environment variables are not defined:',
        ' - DATABASE_URL',
        ' - APP_SECRET',
        'Exiting',
        ' - NOT_THIS',
      ]),
    ).toEqual(['DATABASE_URL', 'APP_SECRET']);
  });

  it.each([
    'ERROR is not defined',
    'PORT is not set',
    'NODE_ENV is not set',
    'ReferenceError: window is not defined',
    'Error: connect ECONNREFUSED 127.0.0.1:5432',
    'ENOENT is missing',
    'APP_SECRET=hunter2',
    'Listening on http://localhost:3000',
    'the file CONTRIBUTING was read',
    "TypeError: Cannot read properties of undefined (reading 'API_KEY')",
    'license key not found: AKIAIOSFODNN7EXAMPLE',
    'You must provide a valid key, got ABCD1234EFGH5678',
  ])('finds nothing in %s', (line) => {
    expect(missingVariables([line])).toEqual([]);
  });

  it('reads an issue list printed over several lines', () => {
    const lines = ['    "path": [', '      "APP_SECRET"', '    ],', '    "message": "Required"'];
    expect(missingVariables(lines)).toEqual(['APP_SECRET']);
  });

  it("drops anything that is a secret's value", () => {
    const isValue = (text: string): boolean => 'postgres://TOP_SECRET@db'.includes(text);
    const lines = ['Missing variable: TOP_SECRET', 'APP_KEY is not set'];
    expect(missingVariables(lines, isValue)).toEqual(['APP_KEY']);
  });

  it('never returns a value, keeps order, drops repeats and stops at the cap', () => {
    const lines = Array.from({ length: 9 }, (_, i) => `VAR_${String(i)} is not set (was hunter2)`);
    const names = missingVariables(['VAR_3 is not set', ...lines]);
    expect(names).toHaveLength(MAX_MISSING);
    expect(names[0]).toBe('VAR_3');
    expect(names.join()).not.toContain('hunter');
  });
});
