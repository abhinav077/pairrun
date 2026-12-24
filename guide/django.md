# Django apps

pairrun works with Django, and any other Python server, the same way as with Node: it builds and starts base and the PR, runs your flows on both, and compares. This page is what's different.

`npx pairrun init` recognises a Django app (`manage.py`) and fills in `pairrun.yml`: a `.venv` from your `requirements.txt`, `uv.lock`, `poetry.lock`, `Pipfile` or `pyproject.toml`, gunicorn on `$PORT`, `migrate`, and your seed command if you have one. A complete example is in [`examples/django-tasks`](../examples/django-tasks).

```yaml
app:
  build: python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt
  start: .venv/bin/python -m gunicorn config.wsgi --bind 127.0.0.1:$PORT
  ready: /healthz
  services: docker-compose.db.yml
  seed: .venv/bin/python manage.py migrate --noinput && .venv/bin/python manage.py seed
  database:
    service: db
    url_env: DATABASE_URL
    queries: false # count them from the app's spans, which know the line (below)
```

- **Start a real server.** `manage.py runserver` is a development server; pairrun would measure something your users never get.
- **Write `.venv/bin/python -m gunicorn`**, not `.venv/bin/gunicorn`: the scripts in `.venv/bin` hold the folder they were made in, and pairrun may reuse a build in another one.
- **`SECRET_KEY`** must be the same in every worker. An app that makes up a random one when none is set gets a different one in each gunicorn worker, and a login works only now and then. Give it a fixed test value in `app.start`.
- **`ALLOWED_HOSTS`** needs `localhost` and `127.0.0.1`.
- **`ready`** should be a route that doesn't touch the database, because pairrun seeds after the app answers.
- **No `seed`?** `init` leaves it out when it can't be sure your app uses the database pairrun starts: the command would then change another one, like your own. Once the app reads its address from a variable, add the command `init` printed.

## MySQL and SQLite

Both work like Postgres, and `init` sets them up ([how](real-apps.md#mysql-mariadb-and-sqlite)).

- **MySQL or MariaDB** (`mysqlclient` or `PyMySQL`): the settings have to read one address, as for Postgres (`dj-database-url` or `django-environ`). For `mysqlclient` the machine needs MySQL's headers; if `pip install` fails without them, use `PyMySQL` or put the `apt-get` line in `app.build`.
- **SQLite:** `init` writes `sqlite: db.sqlite3` when the settings say `BASE_DIR / 'db.sqlite3'`. With a path from somewhere else, write it yourself.

For both, the queries are counted only from spans, so add the file below. Take the OpenTelemetry package of your driver instead of the `psycopg` one, and leave out step 3 (`queries: false`):

| Driver        | Package                                     | In `tracing.py`                                                                 |
| ------------- | ------------------------------------------- | ------------------------------------------------------------------------------- |
| SQLite        | `opentelemetry-instrumentation-sqlite3`     | `from opentelemetry.instrumentation.sqlite3 import SQLite3Instrumentor`         |
| `PyMySQL`     | `opentelemetry-instrumentation-pymysql`     | `from opentelemetry.instrumentation.pymysql import PyMySQLInstrumentor`         |
| `mysqlclient` | `opentelemetry-instrumentation-mysqlclient` | `from opentelemetry.instrumentation.mysqlclient import MySQLClientInstrumentor` |

Then call `.instrument()` on that one.

## The line behind a finding

Without any setup, pairrun counts the queries in Postgres's log and finds an N+1. It can't tell which Python line sent them, so the cause is a guess from the words a query shares with your diff.

For the exact line, let the app send OpenTelemetry spans. Add these packages:

```
opentelemetry-sdk
opentelemetry-exporter-otlp-proto-http
opentelemetry-instrumentation-django
opentelemetry-instrumentation-psycopg
```

With psycopg 2 (`psycopg2` or `psycopg2-binary` in your packages), take `opentelemetry-instrumentation-psycopg2` instead of the last one, and in `tracing.py` use `from opentelemetry.instrumentation.psycopg2 import Psycopg2Instrumentor` and `Psycopg2Instrumentor().instrument()`.

Copy [`config/tracing.py`](../examples/django-tasks/config/tracing.py) into your app, then:

1. in `wsgi.py`, call `start_tracing()` before `get_wsgi_application()`;
2. in the settings, add `"config.tracing.ViewLineMiddleware"` at the end of `MIDDLEWARE`;
3. in `pairrun.yml`, set `app.database.queries: false`, so the queries are counted from the spans.

It does nothing when `OTEL_EXPORTER_OTLP_ENDPOINT` isn't set; pairrun sets it for its own runs. With it:

- an **N+1 query** names the line that sent it;
- a **slower page** names the view that got slower: "🐢 **list** · slower on the server: `GET /` (`project_list`, `tasks/views.py:7`) 9 ms → 74 ms", and the changed line nearest to it. For a class-based view it's the method that ran (`TaskList.get`), or the class when the method is Django's own.

Query plans and slower queries (`EXPLAIN`) come from Postgres's log, so they're off with `queries: false`.

## Other frameworks and languages

pairrun reads OpenTelemetry's standard attributes, so the same works elsewhere:

- on a query's span: `code.stacktrace` (your own frames, innermost first), or `code.file.path` and `code.line.number`;
- on the request's span: `http.route`, and the handler's `code.file.path`, `code.line.number` and `code.function.name`.
