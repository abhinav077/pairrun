# pairrun, Lighthouse CI and perfgate

Three free tools that check a pull request's performance on GitHub. They answer different questions, so this page tries to be fair about which one fits.

## In one line each

- **[Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci)** runs Lighthouse on a list of URLs and checks the scores against budgets you set ("LCP under 2.5 s", "performance score at least 90"). It's the standard, well documented and widely used.
- **[perfgate](https://github.com/SlavaDoroshenko/perfgate)** loads a page on the base commit and the PR, alternating on the same GitHub machine, and decides with statistics whether the PR is slower. It publishes its false-alarm rate (0 in 200 runs on identical code) with the raw data.
- **pairrun** runs your app's real multi-step user flows on the base commit and the PR, alternating on the same machine, and compares page speed, network requests, errors, database queries and memory. It points at the changed line behind each problem.

## Side by side

|                            | Lighthouse CI                                          | perfgate                                           | pairrun                                                                                                                                  |
| -------------------------- | ------------------------------------------------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| What runs                  | Page loads of URLs                                     | Page loads of a URL                                | Playwright flows: log in, add to cart, pay… (or single URLs)                                                                             |
| Compared with              | Fixed budgets, or a stored earlier build (LHCI server) | The base commit, side by side                      | The base commit, side by side                                                                                                            |
| How it decides             | Median of a few runs against thresholds                | Mann-Whitney test, Holm correction, minimum change | Paired test (Wilcoxon on each base/PR pair), Holm for blocking and Benjamini–Hochberg for warnings, a minimum change from measured noise |
| Front end                  | Lighthouse audits: scores, Web Vitals, opportunities   | Web Vitals                                         | LCP, FCP, TTFB, CLS, main-thread CPU; per step: requests, transfer size, caching headers, errors                                         |
| Back end                   | No                                                     | No                                                 | Postgres query counts and N+1 queries per step; server CPU time                                                                          |
| Memory                     | No                                                     | No                                                 | Heap growth when a flow repeats                                                                                                          |
| Cause                      | Audit advice ("properly size images")                  | No                                                 | The changed line in the diff, from stack traces, source maps and coverage                                                                |
| A "pass" means             | Within budget                                          | Found nothing                                      | The whole likely range of the change is below the threshold; otherwise "inconclusive"                                                    |
| Published false-alarm rate | No                                                     | Yes: 0/200                                         | [Yes: 1/1,158](https://github.com/abhinav077/pairrun-aa-study/blob/data/REPORT.md)                                                       |
| Setup                      | `lighthouserc.json` and a workflow                     | A workflow                                         | `npx pairrun init`                                                                                                                       |
| Run time per PR            | 1–5 minutes                                            | A few minutes                                      | Quick mode ~3–5 min; full ~10–15 min, plus two builds                                                                                    |
| Cost                       | Free                                                   | Free                                               | Free                                                                                                                                     |

## Which one to use

- **You want scores and audit advice for a few public pages,** or budgets that match what Google reports: Lighthouse CI. It's mature, and its advice is good.
- **You want a statistically careful "did this PR make the page load slower?"** with the least setup and a proven false-alarm rate: perfgate.
- **Your app does things after the first page load** (logins, carts, dashboards, single-page navigation), or talks to a database, and you want to know which line made it slower or added queries: pairrun.

They can run together. `npx pairrun init --from-lhci` reuses a Lighthouse CI config's URLs and start command.

## What pairrun borrows, and what it can't do

From perfgate: running base and PR on one machine, alternating; freezing the rules before measuring false alarms; publishing the raw data; a minimum change per metric.

pairrun's limits today:

- Query plans and slower queries only for Postgres. In MySQL, SQLite and others it counts queries and finds an N+1.
- A full run takes longer than a page-load check: it builds both sides and repeats every flow. `machines: 4` splits it over four GitHub machines, which is faster but uses more machine minutes ([Several machines](../README.md#several-machines)).
- No Lighthouse-style audit advice: it reports what changed, not how to make a fast page faster.
- Its false-alarm rate was measured on one app: [1 false block in 1,158 runs](https://github.com/abhinav077/pairrun-aa-study/blob/data/REPORT.md) of umami against itself (pairrun 1.1.0), and 23% of those runs were inconclusive. Yours may be noisier, so it starts warn-only, and the README explains how to measure the noise on your app before letting it block merges.
