import { PACKAGE_NAME as analysis } from '@pairrun/analysis';
import { PACKAGE_NAME as config } from '@pairrun/config';
import { PACKAGE_NAME as probes } from '@pairrun/probes';
import { PACKAGE_NAME as report } from '@pairrun/report';
import { PACKAGE_NAME as runner } from '@pairrun/runner';
import { PACKAGE_NAME as stats } from '@pairrun/stats';
import { describe, expect, it } from 'vitest';

import { PACKAGE_NAME } from './index.js';

describe('workspace wiring', () => {
  it('names the CLI package', () => {
    expect(PACKAGE_NAME).toBe('pairrun');
  });

  it('can import every package the CLI depends on', () => {
    expect([analysis, config, probes, report, runner, stats]).toEqual([
      '@pairrun/analysis',
      '@pairrun/config',
      '@pairrun/probes',
      '@pairrun/report',
      '@pairrun/runner',
      '@pairrun/stats',
    ]);
  });
});
