# pairrun

See what a pull request changes when your app actually runs.

On every pull request, pairrun runs your app's real user flows on the base branch and on the PR, side by side on the same machine. It compares page speed, network calls, errors, database queries and memory, and posts one comment naming the line that caused each problem.

**Status:** early development. Not ready to use yet.

## Try it: compare two URLs

The first working piece compares two running copies of a page. It needs Chrome: either Playwright's Chromium (`npx playwright install chromium`) or Google Chrome.

```bash
pnpm install
pnpm build

# Two copies of a tiny test page; the second one holds its main image back by 300 ms.
PORT=3001 node examples/test-page/server.js &
PORT=3002 DELAY_MS=300 node examples/test-page/server.js &

pnpm pairrun compare --base-url http://localhost:3001 --pr-url http://localhost:3002 \
  --flow examples/test-page/flow.ts --pairs 20
```

It prints `⛔ LCP regression … +300 ms`. Point both URLs at identical copies and it prints `✅ Pass` with the smallest change it could have caught. `node examples/test-page/aa-check.js` runs 50 identical comparisons and counts false alarms.

A flow is a plain Playwright test file. Each `test(...)` is one flow. Flows can use `test`, `test.step`, `test.describe`, `expect`, and the `page`, `context`, `browser` and `baseURL` fixtures. The same file still runs with `npx playwright test`.

Exit codes: 0 pass, 1 blocking regression, 2 inconclusive, 3 pairrun error, 4 bad options. Raw samples go to `.pairrun/`.

## Development

Needs Node 22.18+ and pnpm.

```bash
pnpm install
pnpm check
```

## License

[MIT](LICENSE)
