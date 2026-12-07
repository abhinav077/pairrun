// Demo 3 of M2: run many A/A comparisons (two identical copies of the test
// page) and count false alarms. Build first (`pnpm build`), then:
//
//   node examples/test-page/aa-check.js [comparisons=50] [pairs=20]
//
// Every comparison should pass. A "regression" is a false alarm; the
// statistics aim for about 5% or fewer.

import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

const comparisons = Number(process.argv[2] ?? 50);
const pairs = Number(process.argv[3] ?? 20);
const here = (path) => fileURLToPath(import.meta.resolve(path));
const server = here('./server.js');
const flow = here('./flow.ts');
const bin = here('../../packages/cli/dist/bin.js');

const servers = [3201, 3202].map((port) =>
  spawn(process.execPath, [server], {
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
  }),
);
await sleep(500);

const outcomes = { 0: 'pass', 1: 'regression', 2: 'inconclusive', 3: 'error', 4: 'config error' };
const counts = { pass: 0, regression: 0, inconclusive: 0, error: 0, 'config error': 0 };
try {
  for (let i = 1; i <= comparisons; i++) {
    const run = spawnSync(
      process.execPath,
      [
        bin,
        'compare',
        '--base-url',
        'http://localhost:3201',
        '--pr-url',
        'http://localhost:3202',
        '--flow',
        flow,
        '--pairs',
        String(pairs),
        '--out',
        '.pairrun/aa-check',
      ],
      { encoding: 'utf8' },
    );
    const outcome = outcomes[run.status] ?? 'error';
    counts[outcome]++;
    const last = run.stdout.trim().split('\n').pop() ?? run.stderr.trim().split('\n').pop();
    process.stdout.write(`${String(i).padStart(3)}/${comparisons} ${outcome.padEnd(12)} ${last}\n`);
  }
} finally {
  for (const s of servers) s.kill();
}

const rate = (n) => `${n} (${((100 * n) / comparisons).toFixed(1)}%)`;
process.stdout.write(
  `\nA/A comparisons: ${comparisons}, ${pairs} pairs each\n` +
    `  pass:          ${rate(counts.pass)}\n` +
    `  false alarms:  ${rate(counts.regression)}\n` +
    `  inconclusive:  ${rate(counts.inconclusive)}\n` +
    `  errors:        ${rate(counts.error + counts['config error'])}\n`,
);
process.exitCode = counts.error + counts['config error'] > 0 ? 1 : 0;
