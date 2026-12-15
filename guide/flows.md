# Flows: using your Playwright tests

A flow is an ordinary Playwright test file. Each `test(...)` in it is one flow, and each top-level `test.step` is measured on its own. You can list the e2e tests you already have under `flows:` in `pairrun.yml`. Most files run unchanged; `npx pairrun doctor` names anything that won't, with its file and line.

## How a flow runs

pairrun doesn't run your tests with `npx playwright test`. It loads the file itself and runs each test many times, on both copies of the app (base and PR), in its own order. A few things follow from that:

- **Every run starts from a reset app.** Before each run the database is reset to its seeded state (and any service in `app.reset`), and the browser starts fresh with the saved login. So a test can't rely on what an earlier test left behind.
- **`beforeAll` and `afterAll` run in every run,** not once per file. Anything a once-per-file `beforeAll` created would be wiped by the reset, so they run before and after each run instead. Worker fixtures (`scope: 'worker'`) are set up once per run, for the same reason.
- **Only the test's own page is measured.** `beforeAll`/`afterAll` hooks get their own browser context, as in Playwright, and what they load isn't in the numbers. Requests made with the `request` fixture aren't page requests, so they aren't counted either; the work the app does for them is.
- **`playwright.config` isn't read.** Its `use:` options don't apply. Set them with `test.use` in the flow file instead, or with `test_id_attribute` in `pairrun.yml`. `baseURL` is always the copy of the app pairrun is measuring.
- **Chrome only.** Both sides use the same Chrome.

## What you can use

✓ supported · ◐ supported with limits · ✗ refused (doctor says why, with the line)

### Tests and groups

| Feature                                                                                |     | Notes                                                                                                                             |
| -------------------------------------------------------------------------------------- | --- | --------------------------------------------------------------------------------------------------------------------------------- |
| `test(title, body)`, `test(title, details, body)`                                      | ✓   | Each test is one flow, named `group › test`. Tags and annotations are ignored                                                     |
| `test.describe` (with or without a title, with details)                                | ✓   |                                                                                                                                   |
| `test.describe.parallel`, `describe.configure({ mode: 'parallel' })`                   | ✓   | Runs are always one at a time; nothing changes                                                                                    |
| `test.describe.configure({ retries, timeout })`                                        | ◐   | Ignored: pairrun has its own limit per run (60 s) and its own rule for flaky flows                                                |
| `test.describe.serial`, `describe.configure({ mode: 'serial' })`                       | ✗   | Serial tests depend on the ones before them; every pairrun run starts from a reset app. Move the shared setup into a `beforeEach` |
| `test.only`, `test.describe.only`                                                      | ✓   | Only those tests of the file become flows                                                                                         |
| `test.skip(title, body)`, `test.fixme(title, body)`, `describe.skip`, `describe.fixme` | ✓   | Left out (doctor notes it, PR043)                                                                                                 |
| `test.skip()`, `test.skip(condition, reason)` in a file or group                       | ✓   | A condition function sees `browserName` (`'chromium'`) and the options, like `isMobile`                                           |
| `test.skip()` / `testInfo.skip()` inside a test                                        | ◐   | The run fails with "the flow skipped itself": a flow that skips can't be measured                                                 |
| `test.fail`                                                                            | ✗   | A test that is expected to fail can't be measured                                                                                 |
| `test.slow()`, `test.setTimeout()`                                                     | ◐   | Ignored: each run has pairrun's own 60 s limit                                                                                    |

### Steps

| Feature                                                                        |     | Notes                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------ | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test.step(title, body)`                                                       | ✓   | Each top-level step gets its own timing, requests and errors. Nested steps are timed but count in their top-level step                                                                                                                                  |
| Steps started together (`Promise.all([test.step('a', …), test.step('b', …)])`) | ◐   | Each step keeps its own time, but their requests and errors are filed under one joint step, "a + b": the browser doesn't say which step made a request. Two `click()`s at the same moment share one mouse, so one can miss; Playwright behaves the same |
| `test.step.skip`                                                               | ✓   | The step is left out                                                                                                                                                                                                                                    |
| `test.step` options (`box`, `timeout`, `location`)                             | ◐   | Ignored                                                                                                                                                                                                                                                 |

### Hooks

| Feature                                                                             |     | Notes                                                                                                                                                            |
| ----------------------------------------------------------------------------------- | --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test.beforeEach`, `test.afterEach` (with or without a title, in a file or a group) | ✓   | They share the test's page, so what they do is measured like the test (outside any step unless they use `test.step`). `afterEach` runs even when the test failed |
| `test.beforeAll`, `test.afterAll`                                                   | ◐   | Run in every run (see above), with their own page, context and `request`, which aren't measured                                                                  |
| Errors in a hook                                                                    | ✓   | The run fails, and the message names the hook: `in beforeEach "log in": …`                                                                                       |

### Fixtures

| Feature                                                                  |     | Notes                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------ | --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `page`, `context`, `browser`, `baseURL`                                  | ✓   | `page` and `context` are the measured ones. `browser.newContext()` and `browser.newPage()` get the flow's options and are closed after the run                                                                         |
| `request`                                                                | ✓   | An API context with the flow's options and the saved login, disposed after the run                                                                                                                                     |
| `browserName`, `playwright`                                              | ✓   | `browserName` is always `'chromium'`                                                                                                                                                                                   |
| Option fixtures (`viewport`, `locale`, `isMobile`…)                      | ✓   | Their value for this flow, or Playwright's default                                                                                                                                                                     |
| `test.extend` with values, functions and `[fn, { scope, auto, option }]` | ✓   | Fixtures are found by name in the first parameter's `{ … }`, as Playwright finds them                                                                                                                                  |
| `scope: 'worker'`                                                        | ◐   | Set up once per run, not once per worker (see above). Worker fixtures can only use other worker fixtures                                                                                                               |
| `auto: true`, `option: true` (set with `test.use`)                       | ✓   |                                                                                                                                                                                                                        |
| Overriding a built-in (`page: async ({ page }, use) => …`)               | ✓   | Gets the one underneath                                                                                                                                                                                                |
| `box`, `title`, `timeout` on a fixture                                   | ◐   | Ignored                                                                                                                                                                                                                |
| A fixture whose first argument isn't `{ … }`, or an unknown name         | ✗   | Refused as the file loads, with the test's line                                                                                                                                                                        |
| `testInfo` / `test.info()`                                               | ◐   | `title`, `titlePath`, `file`, `project.name` (`pairrun`), `retry` (0), `outputDir`, `outputPath()`, `annotations`, `tags`, `attach()` (kept nowhere), `skip()`, `slow()`, `setTimeout()`. Anything else is `undefined` |

### `test.use` options

| Option                                                                                                       |     | Notes                                                                                     |
| ------------------------------------------------------------------------------------------------------------ | --- | ----------------------------------------------------------------------------------------- |
| `viewport`, `screen`, `deviceScaleFactor`, `isMobile`, `hasTouch`, `userAgent`                               | ✓   | So `test.use({ ...devices['Pixel 7'] })` works                                            |
| `locale`, `timezoneId`, `geolocation`, `permissions`                                                         | ✓   |                                                                                           |
| `colorScheme`, `reducedMotion`, `forcedColors`, `contrast`                                                   | ✓   |                                                                                           |
| `extraHTTPHeaders`, `httpCredentials`, `ignoreHTTPSErrors`, `bypassCSP`, `acceptDownloads`, `serviceWorkers` | ✓   |                                                                                           |
| `storageState` given inline (`{ cookies: [...], origins: [...] }`)                                           | ✓   | Replaces the saved login for that flow; `{ cookies: [], origins: [] }` starts logged out  |
| `storageState` as a file path                                                                                | ✗   | Give it inline, or log in with `auth.setup` in `pairrun.yml`                              |
| `testIdAttribute`                                                                                            | ✓   | For that flow's runs; `test_id_attribute` in `pairrun.yml` sets it for all                |
| `actionTimeout`, `navigationTimeout`                                                                         | ✓   | The context's default timeouts                                                            |
| `trace`, `video`, `screenshot`, `headless`                                                                   | ◐   | Ignored (doctor notes it): pairrun saves its own traces and screenshots and runs headless |
| `javaScriptEnabled`, `offline`, `proxy`                                                                      | ✗   | They change what's measured                                                               |
| `launchOptions`, `connectOptions`, `channel`, `browserName` other than `chromium`                            | ✗   | The browser is pairrun's, the same for every run                                          |
| `baseURL`                                                                                                    | ✗   | pairrun points every flow at the copy of the app it is measuring                          |
| `contextOptions`                                                                                             | ✗   | List the options directly, so pairrun can check each one                                  |
| `clientCertificates`                                                                                         | ✗   | Not passed yet                                                                            |

### Files and imports

| Feature                                                                                                            |     | Notes                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------ | --- | ---------------------------------------------------------------------------------------------------------------------------- |
| TypeScript and JavaScript flow files                                                                               | ✓   | TypeScript loads through Node's type stripping (Node 22.18 or newer): no `enum`, `namespace`, parameter properties or `.tsx` |
| Everything `@playwright/test` exports (`expect`, `devices`, `request`, `type Page`…)                               | ✓   | Only `test` and `expect` are pairrun's own                                                                                   |
| Helpers imported with a relative path, with or without an extension (`./helpers`, `./helpers.js` for `helpers.ts`) | ✓   |                                                                                                                              |
| Imports through TypeScript path aliases (`@/lib/x`)                                                                | ✗   | Node doesn't read tsconfig `paths`. Import the file with a relative path                                                     |
| `playwright.config` (`use`, `projects`, `webServer`, setup projects)                                               | ✗   | Not read. pairrun.yml starts the app, and `auth.setup` replaces a setup project                                              |

## Example

umami's own e2e test runs unchanged as a flow: a `test.use` viewport, a `beforeEach` that logs in through the API with `request` and opens a page, an `afterEach` that cleans up, and three tests.

```ts
import { expect, test } from '@playwright/test';
import { loginPage } from './helpers';

test.use({ viewport: { width: 1600, height: 900 } });

test.describe('SessionModal outside-click dismissal', () => {
  test.beforeEach(async ({ page, request }) => {
    await loginPage(page, request);
    // …create a website, open its sessions page
  });

  test.afterEach(async ({ request }) => {
    // …delete the website
  });

  test('clicking in the left side margin dismisses the modal', async ({ page }) => {
    // …
  });
});
```

Listed in `pairrun.yml`, its three tests become three flows. umami's setup project, which replaces the default admin password through the API, works unchanged as `auth.setup`, and `test_id_attribute: data-test` matches umami's `playwright.config`:

```yaml
flows:
  - tests/e2e/login.spec.ts
  - tests/e2e/session-modal-dismiss.spec.ts
  - tests/e2e/website.spec.ts
auth:
  setup: tests/e2e/admin.setup.ts
test_id_attribute: data-test
```

The `beforeEach` work (the login, the page load) is part of every run. Wrap the part you care about in a `test.step` to have it measured on its own.
