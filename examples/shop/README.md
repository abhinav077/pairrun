# Example shop

A small online shop, built with Next.js and Postgres, that pairrun's tests and demos run against. It has a product list, product pages, a cart, a guest checkout and a login. Nine performance bugs are planted in it, and each stays off until you switch it on.

Nothing here is for sale.

## Run it

You need Node 22.18 or newer, and Postgres. Docker is the easiest way to get Postgres.

### With plain commands

```bash
docker compose -f docker-compose.db.yml up -d   # Postgres on port 5433
cp .env.example .env                            # DATABASE_URL points at that database
npm ci
npm run build
npm run seed
npm start
```

Open http://localhost:3000.

To use your own Postgres instead, point `DATABASE_URL` in `.env` at a new, empty database: `npm run seed` deletes everything in the database it's given.

### With Docker Compose

```bash
docker compose up -d --build --wait
docker compose exec web npm run seed
```

Open http://localhost:3000. `docker compose down` stops it; add `--volumes` to delete the database too.

`npm run seed` wipes the database and fills it with exactly the same data every time: 24 products in 4 categories, their reviews, a demo account and its two past orders. The login page shows the demo account's email and password.

## Planted regressions

Switch them on with the `PLANT` environment variable: one name, several separated by commas, or `all`.

```bash
PLANT=slow-image npm start
PLANT=slow-image,n-plus-one npm start
PLANT=all docker compose up -d --wait
```

The server prints which ones are on when it starts, and refuses to start if a name is wrong.

| Name                 | What goes wrong                                                                                                                                                          | Where                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| `slow-image`         | The home page and product pages show the unoptimised original picture (1.4–1.7 MB) instead of the compressed one, so the largest element on the page (LCP) appears late. | `src/app/page.tsx`, `src/app/products/[slug]/page.tsx` |
| `layout-shift`       | The promotion banner takes no space until it loads, then pushes the page down (CLS).                                                                                     | `src/components/PromoBanner.tsx`                       |
| `slow-click`         | Add to cart does 250 ms of work before it reacts (INP).                                                                                                                  | `src/components/AddToCartButton.tsx`                   |
| `duplicate-request`  | The cart link in the header loads `/api/cart` again, though the page already has the cart.                                                                               | `src/components/CartLink.tsx`                          |
| `n-plus-one`         | Product ratings take one database query per product instead of one in total: 26 queries for the home page instead of 3.                                                  | `src/lib/catalog.ts`                                   |
| `console-error`      | Every product page logs an error while updating the "recently viewed" list.                                                                                              | `src/components/ViewTracker.tsx`                       |
| `uncaught-error`     | Every product page throws an error that nothing catches, by calling an analytics script that isn't there.                                                                | `src/components/ViewTracker.tsx`                       |
| `memory-leak`        | The product picture's resize listener is never removed, so each visit leaves about 1 MB behind.                                                                          | `src/components/ProductGallery.tsx`                    |
| `third-party-script` | Every page loads a chat widget's script from another site.                                                                                                               | `src/app/layout.tsx`                                   |

Each one is marked in the code with a `Planted regression (name)` comment.

To plant one on a git branch instead, so that two commits can be compared, use `npm run plant`. It edits the real lines, the way a developer causing the bug would (flips a value, drops a guard, misspells a key), so the branch's diff shows the line pairrun should name:

```bash
git switch -c plant-n-plus-one
npm run plant -- n-plus-one        # several names work too
git commit -am "Plant the N+1"
```

`scripts/plant-edits.ts` lists each edit and the line pairrun should point at. `slow-click` can't be planted this way yet (pairrun doesn't measure INP). The older way still works: add the name to `PLANTED_IN_CODE` in `src/lib/planted.ts` and commit; the diff then only shows `planted.ts`. On either branch `check:planted` stops with a message, because the app with `PLANT` empty isn't clean any more.

### See them by hand

Switch the regression on, open http://localhost:3000 in Chrome, and open DevTools (F12). In the Network panel, tick **Disable cache**, so every reload downloads everything again, as a first visit does.

- **slow-image:** in the Network panel, reload the home page. The hero picture is `hero-original.png` at 1.7 MB, instead of `hero.png` at 15 KB. The Performance panel shows a later LCP.
- **layout-shift:** in the Performance panel, record a reload of the home page. The "Layout shifts" track shows the banner pushing the page down.
- **slow-click:** on a product page, record a click on Add to cart in the Performance panel. There's a task of about 250 ms, and INP is over 200 ms.
- **duplicate-request:** in the Network panel, filter by `api/cart` and reload any page. There are two requests instead of one.
- **n-plus-one:** start the server with `LOG_QUERIES=1` as well, and open the home page. The server's terminal prints every query, including one ratings query per product.
- **console-error** and **uncaught-error:** open any product page and look at the Console panel.
- **memory-leak:** go from the home page to a product and back a few times, using the shop's own links (a reload frees everything). In the Console, the list `getEventListeners(window).resize` gets one more entry per visit, and heap snapshots in the Memory panel grow by about 1 MB per visit.
- **third-party-script:** the Network panel shows a request to `cdn.chat-widget.example`. That domain is reserved and never exists, so here the request fails. `npm run check:planted` answers requests to other sites with an empty response, so there it doesn't count as an error. pairrun does the same, and lists the blocked sites in its comment.

## Flows

`perf/` holds four user flows, written as plain Playwright tests:

- `browse`: home, a category, a product.
- `checkout`: a product, add to cart, the cart, checkout, place the order, as a guest.
- `login`: log in with the demo account, open a past order.
- `account`: open the account page and a past order, already logged in.

Each `test.step` is one measured step, and pairrun runs these files as they are. `login.setup.ts` logs in once and saves the login, so the flows start logged in. `login` and `checkout` opt out with `test.use({ storageState: { cookies: [], origins: [] } })`.

To run them yourself:

```bash
npx playwright install chromium   # once
npm run test:flows
```

This starts the built app on port 3100. To use an app that's already running, set `BASE_URL`, for example `BASE_URL=http://localhost:3000 npm run test:flows`.

## Compare two commits with pairrun

`pairrun.yml` tells pairrun how to build, start and seed the shop, which flows to run, and how to log in. With it, pairrun compares two commits by itself:

1. It checks both out into its cache folder (`~/.cache/pairrun`). Your own folder and branches aren't touched.
2. It builds and starts each one, with its own database, and seeds both.
3. It logs in on each, then saves each seeded database as a template.
4. It runs the flows on both sides in alternating pairs. Before every run it resets that side's database from the template (about 0.15 s here) and pauses the other side.
5. It removes everything afterwards.

You need Docker (for the databases) and Chrome: Google Chrome, or Playwright's own Chromium. From the repository's top folder:

```bash
pnpm install && pnpm build
pnpm exec playwright install chromium   # once, unless Google Chrome is installed

# A branch with the slow image planted in the code:
git switch -c slow-image
# in examples/shop/src/lib/planted.ts: const PLANTED_IN_CODE: readonly Regression[] = ['slow-image'];
git commit -am "Plant the slow image"
git switch -

pnpm pairrun compare --base main --pr slow-image --config examples/shop/pairrun.yml
```

It prints `⛔ LCP regression in "browse"`. With `--pr main`, the same commit on both sides, it passes. It takes about 3 minutes on a laptop: two builds, then 4 flows × 20 pairs. `--pairs 8` is quicker, with wider margins.

Add `--quick` for quick mode: 3 runs per side, counting requests and errors only, in about 2 minutes. On a branch with `'duplicate-request', 'console-error', 'uncaught-error'` in `PLANTED_IN_CODE` it prints a ⚠️ duplicate `GET /api/cart` in every flow, a ⚠️ new console error and a ⛔ new uncaught exception in the `open product` steps, and exits with 1.

A full run also checks memory growth on `browse`. On a branch with `'memory-leak'` in `PLANTED_IN_CODE` it prints `⚠️ Memory growth in "browse": +1.1 MB per loop (base +0.1 MB)`, a warning, so it doesn't change the exit code.

`--config examples/shop/pairrun.compose.yml` does the same with Docker Compose. Each side is its own Compose project, with no fixed ports or names, so it doesn't clash with a shop you started yourself.

`--config examples/shop/pairrun.scaled.yml` seeds 200 times the data (`seed_scale: 200`: about 100,000 orders from other shoppers, on no page) and runs only the account flow. With it, a PR that drops an index shows as a slower query with a full scan; `node scripts/ci-plants.ts drop-index` makes such a PR (a migration that drops `orders_user_id_idx`).

Good to know:

- pairrun compares commits, not your working folder: commit your changes first. `--pr` is `HEAD` unless you say otherwise.
- With plain commands, each side's app listens on a free port, on every network interface, as `next start` does.
- `--keep` keeps the two checkouts afterwards, to look at the builds.

## Checks

```bash
npm run lint
npm run typecheck
npm test                # unit tests
npm run check:planted   # every planted regression shows up, each in its own signal only
```

`check:planted` needs a build and a seeded database. It starts the app once with nothing planted and once per regression, measures each copy in Chrome, and prints a table. CI runs all of these, and also starts the shop with Docker Compose and runs the flows against it.

## Good to know

- There are no image files. Pictures are painted in code (`src/lib/images.ts`) the first time they're requested, then sent no faster than a 40 Mbit/s connection, so a big file costs time even on localhost.
- The production build publishes source maps, so errors and requests can be traced back to the line in `src/`.
- `/healthz` answers as soon as the app can reach the database, even before it's seeded.
- The Compose files publish their ports (3000 and 5433) on this machine only, not to your network: the database password is in the files.
- After changing `src/db/schema.ts`, run `npm run db:generate` to write the next migration into `drizzle/`.
