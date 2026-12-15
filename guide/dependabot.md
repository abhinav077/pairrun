# Dependabot and Renovate

Dependency updates are a common cause of slowdowns: a bigger bundle, a slower ORM release, a polyfill that comes back. pairrun runs on their pull requests like on any other, with a few things worth knowing.

Such a PR changes no line of your own code, so pairrun names the update itself: it reads the lockfile on both sides and says which package moved, for example "→ `package.json:14` _(likely)_: **chart.js 4.4.1 → 4.5.0**". When the package's code is on the problem's stack (it sent the request, threw the error or ran the query), the label is _in your diff_ or _called from your diff_; when a group PR bumps many packages and none shows on the stack, the comment names the first direct dependency and how many others there are.

## Dependabot

Dependabot's PRs come from a branch in your repository, but GitHub treats their workflows much like a fork PR's: the token is read-only unless the workflow's `permissions:` asks for more, and only **Dependabot secrets** are available, not Actions secrets. pairrun works with that. The measure job only needs to read, and the report workflow (which runs from your default branch and asks for `pull-requests: write` and `statuses: write`) posts the comment and status.

If the app needs secrets to build or run (`app.secrets` in `pairrun.yml`), add the same names under Settings → Secrets and variables → **Dependabot**. Otherwise the app runs without them on Dependabot's PRs.

### Keep pairrun itself up to date

The workflow stubs call `abhinav077/pairrun/...@v1`. Dependabot can watch them like any other action:

```yaml
# .github/dependabot.yml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    groups:
      # One PR for many small updates: one pairrun run instead of many.
      minor-and-patch:
        update-types: [minor, patch]
```

Grouping updates matters for cost: each PR gets a full pairrun run. On a private repository that's Actions minutes.

### Only measure what matters

Many dependency PRs only touch dev tools. To run pairrun on Dependabot's PRs only when the production dependencies change, give the measure stub a path filter:

```yaml
# .github/workflows/pairrun-measure.yml
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
    paths-ignore:
      - '**/*.md'
      - '.github/dependabot.yml'
```

Or keep every run and use quick mode for bots: counts only, a few minutes.

```yaml
jobs:
  measure:
    uses: abhinav077/pairrun/.github/workflows/measure.yml@v1
    with:
      mode: ${{ inputs.mode || (github.actor == 'dependabot[bot]' && 'quick' || '') }}
    secrets: inherit
```

## Renovate

Renovate's PRs are ordinary same-repository PRs (unless you run it from a fork), so pairrun needs nothing special. Useful settings:

```json
{
  "extends": ["config:recommended"],
  "packageRules": [
    {
      "matchUpdateTypes": ["minor", "patch"],
      "groupName": "minor and patch updates"
    },
    {
      "matchManagers": ["github-actions"],
      "matchPackageNames": ["abhinav077/pairrun"],
      "groupName": "pairrun"
    }
  ],
  "prConcurrentLimit": 3
}
```

`prConcurrentLimit` keeps a burst of update PRs from queueing a dozen full runs at once.

## Automerge, carefully

If you automerge dependency updates, make the `pairrun` status required only after you've set `blocking: on` (see the README). Warn-only pairrun never fails the status, so it can't stop an automerge. With blocking on, a dependency update that clearly slows a flow, or adds N+1 queries or a new uncaught error, is held for a person to look at.
