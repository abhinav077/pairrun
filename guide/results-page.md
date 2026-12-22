# A page with all your results

pairrun's comment lives on each PR. The results page puts them together on your repository's GitHub Pages site: every PR with its verdict and a link to its report, and how your main branch moved as PRs were merged. It's free on public repositories, and nothing runs on a server.

## Turn it on

_Not in pairrun 1.3.0, which `@v1` points to today: it comes with the next release._

1. Add `.github/workflows/pairrun-pages.yml` to your default branch:

```yaml
name: pairrun results page
on:
  workflow_run:
    workflows: [pairrun measure]
    types: [completed]
  # Rebuilds the page without a new run, for example after a merge.
  workflow_dispatch:
permissions:
  contents: write
  actions: read
  pull-requests: read
  issues: read
jobs:
  pages:
    uses: abhinav077/pairrun/.github/workflows/pages.yml@v1
```

2. After the next measure run, the workflow makes the `gh-pages` branch. Then, once: **Settings → Pages → Deploy from a branch**, choose `gh-pages` and `/ (root)`.
3. Open `https://<owner>.github.io/<repository>/pairrun/`.

## What's on it

- **Pull requests**, newest result first: the verdict, the first problems, and the run's report. Earlier runs of the same PR are folded. The verdict is the measurement's: dismissing a problem on the PR doesn't change it here.
- **Main branch**: for each flow and metric that 3 or more merged PRs measured, their changes added up, as a chart and a table. 📈 marks slow creep: a flow that probably got slower, though no single PR was big enough to block. It's an estimate, and with many charts one can be marked by chance. The page counts every PR measured since you turned it on, also those with nothing to report, and each PR's newest run.
- **The last release check**, if you use [the weekly one](how-it-measures.md).

The trend changes when PRs merge, and the page is rebuilt at the next measure run. To rebuild it sooner, run the workflow by hand from the Actions tab.

## Settings

Under `with:` in the workflow above:

| Input           | Default       | What it does                                                                                                                                                                                                   |
| --------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `folder`        | `pairrun`     | The folder on `gh-pages`. If you have a Pages site already, its other files are never touched                                                                                                                  |
| `keep`          | `200`         | How many runs to keep; older ones are removed from the site (they stay in the branch's git history)                                                                                                            |
| `allow-private` | `false`       | Publish from a private repository. **A Pages site is public even when its repository is private**, except on GitHub Enterprise when you've limited access, so pairrun writes nothing there unless you set this |
| `config`        | `pairrun.yml` | Your settings file's path                                                                                                                                                                                      |
| `bot-login`     |               | If the release check writes its issue with your own token: its user name                                                                                                                                       |

## What it never does

The measure job runs the PR's code, so nothing it made is published as it is. pairrun checks the run's small result file, as it does for the comment, and writes the pages itself, without scripts. A PR that changes pairrun's own workflows or `pairrun.yml` isn't added. The full report, with a chart of every single run, stays in the run's artifacts, which the page links to.
