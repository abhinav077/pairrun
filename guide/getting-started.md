# Getting started

From nothing to a first pairrun result on a pull request, in about 10 minutes plus your app's build time.

## What you need

- A web app in a GitHub repository that starts with one command and listens on a port given in `$PORT`. Plain commands (`npm start`) or Docker Compose both work.
- If it has a database: Postgres 15 or newer, run from a Compose file.
- Node 22.18 or newer on your machine, to run `npx pairrun`.
- To try it locally (`doctor`, `compare`): Chrome (or `npx playwright install chromium`), and Docker if the app or its database runs in Compose.

On GitHub, pairrun runs on the free `ubuntu-latest` machines. Public repositories don't pay for Actions minutes; private ones use their free monthly minutes, then pay.

## 1. Run init

In your repository (in the app's folder, if it's a monorepo):

```bash
npx pairrun init
```

It reads `package.json`, any Compose files, `playwright.config.*` and `lighthouserc.*`, shows what it found, and asks only what it couldn't work out: how to start the app, if that isn't clear, and when pairrun should run.

It writes four files and never overwrites one without asking:

| File                                    | What it is                                                                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `pairrun.yml`                           | How to build, start and seed the app, and which flows to run. Your editor autocompletes it (the first line points at its schema). |
| `.github/workflows/pairrun-measure.yml` | Runs on every PR: measures base and PR on one machine.                                                                            |
| `.github/workflows/pairrun-report.yml`  | Runs after measure: posts the comment and the `pairrun` status.                                                                   |
| `perf/home.spec.ts`                     | A starter flow: opens the home page.                                                                                              |

Already using Lighthouse CI? `npx pairrun init --from-lhci` turns its URLs and start command into `pairrun.yml`.

`npx pairrun init --yes` takes what it found and the defaults without asking (and leaves existing files alone).

**Your own database.** pairrun starts a Postgres of its own for each side and gives the app its address in one variable, like `DATABASE_URL`. A seed often empties the tables first, so `init` writes your seed and migrate commands only when it finds nothing that could lead them to another database. It looks at your scripts, your database library's settings, `.env` files and the code. If it finds something, like an address in the code, a host in `DB_HOST`, or a script that loads its own `.env` file, `pairrun.yml` has no `app.seed`, and a comment at the top says which file it was. Fix that (read the address from one variable), or set `app.seed` yourself once you are sure. Runs without a `pairrun.yml` follow the same rule.

If starting the app itself changes tables (migrations in the start script, `sync()` in the code) and that may not be pairrun's database, `init` writes no setup and says why. Without `DB_HOST`, most drivers go to `localhost`, which on your machine can be your own database.

`init` can also be too careful, or guess wrong. It may name a database that only an optional part of the app uses (a connector, a vector store), or add a Postgres the app never reads, because it's the usual choice. If you know which database holds the app's own data, write `app.start` and `app.database` yourself, or leave `app.database` out when the data is in a file.

This is a search for the usual ways, not a proof. It doesn't look at caches and search engines (Redis, Elasticsearch). Look at `app.seed`, `app.build` and `app.start` in `pairrun.yml` before the first run, and don't have the address of a real database in your shell when you try it.

`app.unset`, when `init` writes it, lists variables your shell may have that the app doesn't get. If the app needs one, name it under `app.secrets`.

## 2. Check it with doctor (optional, recommended)

```bash
npx pairrun doctor
```

doctor checks `pairrun.yml` and the files it names, then tries a run: it builds and starts your working tree twice, as a real run would, runs each flow once, and checks that two copies of the same code give the same counts. Each problem comes with a code, a fix and a link to [the list of error codes](errors.md).

`npx pairrun doctor --no-run` does only the quick checks. When the trial run finds a problem, doctor keeps its files (screenshots, logs) and prints where; `--out <dir>` keeps them in a folder you choose, every time, which is handy in CI to upload them. The folder has the screenshots and traces, `doctor-log.txt` (what the trial run printed) and `doctor-result.json` (each problem's code, severity and detail, and what passed).

## 3. Write a real flow

The starter flow only opens the home page. A flow is a plain Playwright test, and each `test.step` is measured on its own:

```ts
import { expect, test } from '@playwright/test';

test('checkout', async ({ page }) => {
  await test.step('open product', async () => {
    await page.goto('/products/blue-mug');
    await expect(page.getByRole('heading', { name: 'Blue mug' })).toBeVisible();
  });
  await test.step('add to cart', async () => {
    await page.getByRole('button', { name: 'Add to cart' }).click();
    await expect(page.getByText('1 item in your cart')).toBeVisible();
  });
});
```

Record one with `npx playwright codegen http://localhost:3000` while the app runs. List the file under `flows:` in `pairrun.yml`. For a page with nothing to click, `- url: /pricing` is enough.

Your existing e2e tests can be flows too: hooks, `test.use` options, custom fixtures and the `request` fixture work. [Flows: using your Playwright tests](flows.md) lists what's supported and how a flow runs (each run starts from a reset app).

Wait for what the page shows (`toBeVisible()`), not for fixed times: a flow that fails now and then makes results inconclusive.

## 4. Commit and open a pull request

```bash
git switch -c add-pairrun
git add pairrun.yml .github/workflows/pairrun-*.yml perf/
git commit -m "Add pairrun"
git push -u origin add-pairrun
gh pr create --fill
```

GitHub only runs the report workflow once it's on the default branch, so this first PR is special. pairrun runs in quick mode (counts only, a few minutes) and posts its own comment. The result is also on the run's summary page (Actions tab → pairrun measure → the run).

Merge it. From the next PR on, every PR gets the full comparison: page speed, requests, errors, database queries and memory, with the changed line behind each problem.

The merge also starts the warm workflow (`pairrun-warm.yml`), which builds each new commit of the default branch and records which files each flow loads. PRs then reuse that build and run only the flows their changes reach. See [Faster PRs](../README.md#faster-prs).

## Trying it without a config file

You can skip steps 1 to 3 to see what pairrun says about your app. Commit only the measure and report workflows, copied from [the README](../README.md#on-github), and open a pull request. When neither the PR nor the commit it branched from has a `pairrun.yml`, pairrun works a setup out itself:

- **How the app starts**: the same detection as `init` (scripts in `package.json`, a Compose file, the framework). If the app uses Postgres and no Compose file runs one, pairrun brings its own.
- **Which pages**: the URLs in a Lighthouse CI config, else the pages of a Next.js app that have no parameters, else `/`. At most 5. A Next.js page is opened only when both sides have it.
- **What it checks**: requests, errors and database queries, always in quick mode. It never blocks a merge.

The comment says that it was a guess and shows the file it used, ready to commit as `pairrun.yml`. That file turns on page speed and lets you choose the flows.

**If the app needs a setting to start**, like an `APP_SECRET`, the comment names the variable it found in the app's log. Add an Actions secret called `PAIRRUN_ENV_APP_SECRET` with a test value and re-run. pairrun passes on only secrets with that prefix (and removes it), so the app never gets a production secret by accident.

It works on your machine too: `npx pairrun compare --base main` in a repository without `pairrun.yml` does the same. When pairrun can't tell how the app starts, it says so: run `npx pairrun init`. For an app in a subfolder, set the workflow's `config` input to where its file would be, like `apps/web/pairrun.yml`.

## 5. Later: let it block merges

pairrun starts warn-only. The calibration workflow (`pairrun-calibrate.yml`, written by `init`) measures how noisy your app is with 20 comparisons of the default branch with itself, and opens a PR that writes it into `pairrun.yml` and says whether `blocking: on` is safe. See [Warn-only, then blocking](../README.md#warn-only-then-blocking) in the README. What the setup fingerprint covers: `pairrun.yml`'s `app`, `flows`, `auth`, `network`, `test_id_attribute` and `run.profile`, and the flow and login files themselves, but not files the flows import; after changing a shared helper, start the workflow by hand with `force`.

## Removing it

```bash
npx pairrun uninstall
```

It removes the workflow files and `pairrun.yml`, and takes `pairrun` out of the required status checks if the GitHub CLI is logged in. Your flows stay.
