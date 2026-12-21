import { describe, expect, it } from 'vitest';

import { prefixedSecrets, SECRETS_VARIABLE, takeSecrets, withSecrets } from './secrets.js';

describe('app secrets (I5)', () => {
  it('takes the JSON out of the environment and keeps only string values', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/bin',
      [SECRETS_VARIABLE]: JSON.stringify({ STRIPE_KEY: 'sk', github_token: 't', n: 1 }),
    };
    expect(takeSecrets(env)).toEqual({ STRIPE_KEY: 'sk', github_token: 't' });
    expect(env).toEqual({ PATH: '/bin' });
    expect(takeSecrets({ [SECRETS_VARIABLE]: 'not json' })).toEqual({});
    expect(takeSecrets({ [SECRETS_VARIABLE]: '["a"]' })).toEqual({});
    expect(takeSecrets({})).toEqual({});
  });

  it('gives the apps only the names pairrun.yml lists', () => {
    const secrets = { STRIPE_KEY: 'sk', OTHER: 'no' };
    const { env, missing } = withSecrets(
      { PATH: '/bin', LOCAL: 'x' },
      ['STRIPE_KEY', 'LOCAL', 'GONE'],
      secrets,
    );
    expect(env).toEqual({ PATH: '/bin', LOCAL: 'x', STRIPE_KEY: 'sk' });
    expect(missing).toEqual(['GONE']);
  });

  it('without a pairrun.yml, keeps only the secrets marked for pairrun, without the prefix (I5b)', () => {
    expect(
      prefixedSecrets({
        DATABASE_URL: 'postgres://production',
        PAIRRUN_ENV_APP_SECRET: 'test',
        PAIRRUN_ENV_: 'no name',
      }),
    ).toEqual({ APP_SECRET: 'test' });
  });
});
