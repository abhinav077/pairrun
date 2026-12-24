/**
 * Every problem `pairrun doctor` can report (spec A6), with a stable code, a
 * fix hint and a link to its entry in guide/errors.md. Codes never change
 * meaning; a retired code is never reused.
 */

export type Severity = 'error' | 'warning' | 'info';

export interface Code {
  readonly severity: Severity;
  /** A short title, as in guide/errors.md. */
  readonly title: string;
  /** How to fix it, in one or two sentences. */
  readonly fix: string;
}

export const CODES = {
  PR001: {
    severity: 'error',
    title: "pairrun.yml can't be read",
    fix: 'Fix each line listed above, or run `npx pairrun init` to write a new one.',
  },
  PR002: {
    severity: 'error',
    title: 'Not in a git repository',
    fix: 'pairrun compares commits: run it inside the repository.',
  },
  PR010: {
    severity: 'warning',
    title: 'app.start runs a dev server',
    fix: 'Start the production build instead (next start, vite preview, node server.js…). A dev server is slower and noisier than what your users get.',
  },
  PR011: {
    severity: 'error',
    title: 'A flow file is missing',
    fix: 'Check the path under flows: it is relative to pairrun.yml, and the file must be committed.',
  },
  PR012: {
    severity: 'error',
    title: 'The auth.setup file is missing',
    fix: 'Check the path under auth.setup: it is relative to pairrun.yml.',
  },
  PR013: {
    severity: 'error',
    title: 'A Compose file is missing',
    fix: 'Check app.compose or app.services: the path is relative to pairrun.yml.',
  },
  PR014: {
    severity: 'error',
    title: "A service isn't in the Compose file",
    fix: "Use the service's name exactly as the Compose file spells it under services:.",
  },
  PR015: {
    severity: 'error',
    title: 'Postgres is older than 15',
    fix: 'pairrun resets the database between runs with a feature of Postgres 15. Use postgres:15 or newer.',
  },
  PR016: {
    severity: 'warning',
    title: "A stateful service isn't reset between runs",
    fix: 'Only the app’s database (app.database, app.sqlite) is reset between runs unless pairrun.yml says otherwise. If the app keeps state in this service (a cache, a queue), runs can affect each other: give it a reset command in app.reset (like redis: redis-cli FLUSHALL), or leave it out.',
  },
  PR020: {
    severity: 'error',
    title: "Docker isn't running",
    fix: 'The app (or its database) runs in Docker Compose. Start Docker, then run doctor again.',
  },
  PR021: {
    severity: 'warning',
    title: 'The workflow files are missing',
    fix: 'Without .github/workflows/pairrun-measure.yml and pairrun-report.yml nothing runs on pull requests. `npx pairrun init` writes them.',
  },
  PR030: {
    severity: 'error',
    title: "The app doesn't build",
    fix: 'Run app.build yourself in a fresh clone to see why: pairrun builds in a clean checkout of the commit, without your local files that git ignores (.env, say).',
  },
  PR031: {
    severity: 'error',
    title: "The app doesn't start",
    fix: "app.start must make the app listen on the port in $PORT, and app.ready (default /) must answer 200 within 120 s. Check the start command's log above.",
  },
  PR032: {
    severity: 'error',
    title: 'The seed fails',
    fix: 'Run app.seed yourself against an empty database. The database address is in the variable app.database.url_env names (default DATABASE_URL).',
  },
  PR033: {
    severity: 'error',
    title: 'The login setup fails',
    fix: 'auth.setup runs once per side after the seed. Check that the user it logs in as is created by the seed.',
  },
  PR034: {
    severity: 'error',
    title: 'The trial run failed',
    fix: 'pairrun itself stopped. The message above says why; if it looks like a bug, please open an issue with it.',
  },
  PR040: {
    severity: 'error',
    title: 'A flow fails',
    fix: 'Run the flow with `npx playwright test <file>` against your running app, or open the screenshot named above.',
  },
  PR041: {
    severity: 'warning',
    title: 'A flow fails sometimes',
    fix: 'Wait for what the page shows (await expect(…).toBeVisible()) rather than for a fixed time, and avoid depending on data that changes.',
  },
  PR042: {
    severity: 'error',
    title: "A flow uses a Playwright feature pairrun doesn't support",
    fix: 'Change the line named above, or leave that test out of the flow file. guide/flows.md lists what flows can use and why some features are refused.',
  },
  PR043: {
    severity: 'info',
    title: 'Part of a flow file is ignored',
    fix: 'Nothing to fix unless you expected it to run: pairrun leaves out skipped tests and ignores options it handles itself (trace, video, screenshot).',
  },
  PR044: {
    severity: 'warning',
    title: "A flow file can't be loaded",
    fix: 'If it imports packages, install them first (doctor loads it from your working tree; the trial run installs in a clean copy). Otherwise import helpers with relative paths, not tsconfig aliases, and keep it to TypeScript Node can strip (no enum, namespace or .tsx).',
  },
  PR050: {
    severity: 'warning',
    title: "Database queries aren't counted",
    fix: 'pairrun adds logging flags to the database service’s command. Give the service an official postgres image. If the app sends its queries as OpenTelemetry spans, set app.database.queries: false, and they are counted from those.',
  },
  PR051: {
    severity: 'info',
    title: 'No source maps',
    fix: 'pairrun can only name the changed line behind a front-end problem when the build writes source maps (Next.js: productionBrowserSourceMaps: true; Vite: build.sourcemap: true).',
  },
  PR052: {
    severity: 'warning',
    title: 'The same commit gave different counts',
    fix: 'Two copies of the same code made different requests, errors or queries. Make the seed and the page deterministic (fixed data, no random or time-based content), or these will show up as false findings.',
  },
  PR053: {
    severity: 'info',
    title: 'Third-party sites are blocked',
    fix: 'pairrun blocks other sites so their speed can’t move your numbers. If the page needs one to work, add it to network.allow.',
  },
  PR054: {
    severity: 'warning',
    title: 'No OpenTelemetry spans arrived',
    fix: 'pairrun gives the app OTEL_EXPORTER_OTLP_ENDPOINT and listens there. If the app sets up OpenTelemetry itself, let that variable choose where spans go (no endpoint written in the code) and keep the traces exporter on. Set app.otel: false to stop the warning.',
  },
} as const satisfies Record<string, Code>;

export type CodeName = keyof typeof CODES;

export const ERRORS_URL = 'https://github.com/abhinav077/pairrun/blob/main/guide/errors.md';

/** The link to a code's entry in guide/errors.md. */
export function codeUrl(code: CodeName): string {
  return `${ERRORS_URL}#${code.toLowerCase()}`;
}
