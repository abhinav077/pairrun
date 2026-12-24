# Laravel apps

pairrun works with Laravel the same way as with Node: it builds and starts base and the PR, runs your flows on both, and compares. This page is what's different.

`npx pairrun init` recognises a Laravel app (`artisan`, and `laravel/framework` in `composer.json`) and fills in `pairrun.yml`: `composer install`, a `.env` with a test key, your Vite or Mix assets, `migrate`, your seeder, and the health route `/up`. A complete example is in [`examples/laravel-recipes`](../examples/laravel-recipes).

```yaml
app:
  build: composer install --no-interaction --no-progress && ([ -f .env ] || cp .env.example .env) && (grep -qE '^APP_KEY="?[^"[:space:]]' .env || (echo; echo APP_KEY=pairrun-test-key-only-not-secret) >> .env)
  start: cd public && APP_ENV=production APP_DEBUG=false XDEBUG_MODE=off PHP_CLI_SERVER_WORKERS=8 php -S 127.0.0.1:$PORT ../vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php
  ready: /up
  services: docker-compose.db.yml
  seed: php artisan migrate --force && php artisan db:seed --force
  database:
    service: db
    url_env: DB_URL
    queries: false # count them from the app's spans, which know the line (below)
```

- **`start`** is what `php artisan serve` runs, without `artisan serve` around it. That command puts PHP's workers in a process group of their own, where pairrun can't measure their CPU time, pause them, or be sure to stop them.
- **`APP_ENV=production APP_DEBUG=false`** win over the `.env` made from `.env.example`, so debug tools stay off. If a provider forces HTTPS links in production, use another name (`init` writes `staging`): pairrun opens the app on `http://localhost`.
- **`XDEBUG_MODE=off`**: GitHub's machines have Xdebug on, which makes PHP much slower.
- **`url_env`** is the variable the connection reads its address from: `DB_URL`, or `DATABASE_URL` in apps made before Laravel 11. The connection in `config/database.php` needs its `'url' => env('DB_URL')` line.
- **No `config:cache` or `optimize` in `build`.** They would save the settings before pairrun gives the app its database, and the app would use another one.
- **`ready`** should be a route that doesn't touch the database, because pairrun makes the tables after the app answers. `/up` is one. Without a health route, a file such as `/robots.txt` works.
- **No `seed`?** `init` leaves it out when it can't be sure your app uses the database pairrun starts: the command would then change another one, like your own. Once the app reads its address from a variable, add the command `init` printed.
- **The seeder** should make the same rows every time. With factories, put `fake()->seed(1);` at the top of `DatabaseSeeder`'s `run()`.
- **PHP's version:** GitHub's `ubuntu-latest` has PHP 8.5, `ubuntu-24.04` has 8.3 (the workflows' `runs-on` input). For another version or a missing extension, use Docker Compose (below).
- **Redis or Memcached:** if the app uses one, the Compose file in `services` has to start it too, on a fixed port you give the app in `start`. Or keep it out: `CACHE_STORE=file SESSION_DRIVER=file QUEUE_CONNECTION=sync` in `start`. Maintenance mode can ask Redis too, on every page: `APP_MAINTENANCE_DRIVER=file`.
- **A page cache** (such as `spatie/laravel-responsecache`) answers every visit after the first, so none of the page's own code runs and a slow controller or an N+1 can't show. Turn it off for pairrun: `RESPONSE_CACHE_ENABLED=false` in `start`, if your config reads it.
- **A health route that needs the tables:** `seed` runs only after `ready` answers 200. If yours says 503 until the migrations have run, or every page redirects to an installer, put `php artisan migrate --force` (or what marks the app as installed) at the end of `build`. The database is already up by then.
- **`.env.production` in the repository:** with `APP_ENV=production` Laravel reads that file instead of `.env`, so the test key isn't there and every page is a 500. Use another name, such as `APP_ENV=staging`.
- **Your own keys** (Stripe and so on), and `COMPOSER_AUTH` for private packages, go under `app.secrets`.

## The line behind a finding

Without any setup, pairrun counts the queries in Postgres's log and finds an N+1. It can't tell which PHP line sent them, so the cause is a guess from the words a query shares with your diff.

For the exact line, copy one file, [`TracingServiceProvider.php`](../examples/laravel-recipes/app/Providers/TracingServiceProvider.php), into `app/Providers`, then:

1. add `App\Providers\TracingServiceProvider::class` to `bootstrap/providers.php` (before Laravel 11: to `providers` in `config/app.php`);
2. in `pairrun.yml`, set `app.database.queries: false`, so the queries are counted from its spans.

It sends OpenTelemetry spans and needs no package and no PHP extension. (OpenTelemetry's own Laravel package needs an extension, and doesn't say which line sent a query.) It does nothing when `OTEL_EXPORTER_OTLP_ENDPOINT` isn't set; pairrun sets it for its own runs. With it:

- an **N+1 query** names the line that sent it. Most come from a Blade view (`{{ $recipe->author->name }}`) after a `with('author')` went missing in the controller, so pairrun looks at both: the line of the `.blade.php`, and the controller's line that made the view;
- a **slower page** names the code that got slower: "🐢 **list** · slower on the server: `GET /` (`RecipeController::index`, `app/Http/Controllers/RecipeController.php:10`) 24 ms → 78 ms", and the changed line nearest to it. Invokable controllers and closures in a route file work too.

Before Laravel 11, a line in a Blade view can be a few lines off, because Laravel had no way to look it up yet; the controller's line is exact.

Two things have no line: the query behind a route parameter (`show(Recipe $recipe)`), and the session's and cache's own queries, because Laravel sends them and none of your code is involved.

Query plans and slower queries (`EXPLAIN`) come from Postgres's log, so they're off with `queries: false`.

## A real server, or another PHP: Docker Compose

PHP's own server is a small one. It runs the same PHP with the same opcache as production, but its workers share requests unevenly: now and then two requests at once wait for each other while a worker is free. A page made by one PHP request doesn't notice. If your pages send several at once (Livewire, Inertia, an API), run your real server in Docker Compose.

The example has such a setup with [FrankenPHP](https://frankenphp.dev): its [`Dockerfile`](../examples/laravel-recipes/Dockerfile), [`docker-compose.yml`](../examples/laravel-recipes/docker-compose.yml) and [`pairrun.compose.yml`](../examples/laravel-recipes/pairrun.compose.yml). Laravel Sail's Compose file doesn't work for this: it runs a development server.

## MySQL and SQLite

Both work like Postgres, and `init` sets them up ([how](real-apps.md#mysql-mariadb-and-sqlite)).

- **MySQL:** the `mysql` connection needs its `'url' => env('DB_URL')` line, as above.
- **MariaDB:** Laravel picks the driver by the first word of the address, and pairrun's says `mysql`. So `init` puts `DB_URL="mariadb${DB_URL#mysql}"` in front of the commands.
- **A socket or `read` and `write` hosts** in the connection win over the address. `init` then writes no `seed`, because the app could reach another database. It also keeps your shell's `DB_SOCKET` from the app (`app.unset`).
- **SQLite:** `init` writes `sqlite: database/database.sqlite`. If `DB_DATABASE` in `.env.example` names another file, write its path yourself.

For both, the queries are counted only from spans, so add the file above.
