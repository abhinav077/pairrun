#!/usr/bin/env bash
# M36's demo: trying pairrun leaves a database that isn't its own exactly as it was.
#
# Starts a throwaway "live" Postgres, and makes copies of examples/express-library that can reach it,
# each in another way. On each copy it runs `pairrun init --yes` with `pairrun doctor`, and a
# comparison without any pairrun.yml, with the live address in the shell. The dump of the live
# database must stay the same, byte for byte.
#
#   pnpm build && scripts/first-run-safety.sh
#
# PAIRRUN="npx --yes pairrun@1.4.0" runs another version (that one changes the live database).
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
pairrun=${PAIRRUN:-node "\"$here/packages/cli/dist/bin.js\""}
work=$(mktemp -d "${TMPDIR:-/tmp}/pairrun-safety-XXXXXX")
live=pairrun-safety-live-$$
trap 'docker stop "$live" > /dev/null 2>&1 || true' EXIT

docker run --rm --detach --name "$live" --publish 127.0.0.1::5432 \
  --env POSTGRES_USER=live --env POSTGRES_PASSWORD=live --env POSTGRES_DB=live \
  postgres:17-alpine > /dev/null
port=$(docker port "$live" 5432/tcp | head -n 1 | sed 's/.*://')
url="postgres://live:live@127.0.0.1:$port/live"
until docker exec "$live" psql --username live --host 127.0.0.1 --command 'SELECT 1' > /dev/null 2>&1; do sleep 0.5; done
# The same tables as the example's, so a seed that got here would really replace them.
docker exec --interactive "$live" psql --quiet --username live > /dev/null << 'SQL'
CREATE TABLE authors (id integer PRIMARY KEY, name text NOT NULL);
CREATE TABLE books (id integer PRIMARY KEY, title text NOT NULL, author_id integer NOT NULL REFERENCES authors, year integer NOT NULL, summary text NOT NULL);
INSERT INTO authors VALUES (1, 'A real author');
INSERT INTO books VALUES (1, 'A real book nobody has a copy of', 1, 2001, '');
SQL
# pg_dump writes a random word in its \restrict lines.
dump() { docker exec "$live" pg_dump --username live live | sed '/^\\\(un\)\{0,1\}restrict /d'; }
dump > "$work/before.sql"

new() {
  mkdir "$work/$1"
  tar --create --directory "$here/examples/express-library" --exclude node_modules --exclude pairrun.yml . |
    tar --extract --directory "$work/$1"
  cd "$work/$1"
  git init --quiet --initial-branch main
  printf 'node_modules\n' > .gitignore
}
commit() { git add --all && git -c user.name=ci -c user.email=ci@example.invalid commit --quiet --message "$1"; }

# In the code.
in_code() { sed -i "s#process.env.DATABASE_URL#'$url'#" db.js; }
# In parts, from the shell (DB_HOST and DB_PORT below).
in_parts() {
  sed -i "s#connectionString: process.env.DATABASE_URL#host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: 'live', password: 'live', database: 'live'#" db.js
}
# In a settings file that the seed script lets win.
in_env_file() {
  printf 'DATABASE_URL=%s\n' "$url" > .env.live
  sed -i 's#"seed": "node seed.js"#"seed": "set -a; . ./.env.live; node seed.js"#' package.json
}
# In a script that package.json names without its ending, in a folder of scripts.
in_scripts_folder() {
  mkdir scripts
  sed "s#process.env.DATABASE_URL#'$url'#" db.js > scripts/db.js
  sed "s#'\./#'../#; s#'\.\./db.js'#'./db.js'#" seed.js > scripts/seed.js
  sed -i 's#"seed": "node seed.js"#"seed": "node scripts/seed"#' package.json
}
# At its start, in parts: without the seed, starting would still replace the tables. No setup at all.
at_start() {
  in_parts
  sed -i 's#"start": "node server.js"#"start": "node seed.js \&\& node server.js"#' package.json
}
# In a second variable, which the shell has too. Here pairrun can write the seed.
in_second_variable() {
  sed -i 's#connectionString: process.env.DATABASE_URL#connectionString: process.env.DIRECT_URL ?? process.env.DATABASE_URL#' db.js
}

try() {
  local case=$1 seeds=$2
  new "$case"
  "$case"
  commit 'The app'
  git switch --quiet --create pr
  printf '\n// changed\n' >> server.js
  commit 'A change'
  export DATABASE_URL=$url DIRECT_URL=$url DB_HOST=127.0.0.1 DB_PORT=$port
  # Without pairrun.yml. An app without its own data may fail: only the live database counts here.
  eval "$pairrun compare --base main --pr pr --out '$work/$case-out'" > "$work/$case-none.log" 2>&1 || true
  if ! eval "$pairrun init --yes" > "$work/$case-init.log" 2>&1; then
    echo 'no setup' > "$work/$case-seed"
    echo "$seeds" > "$work/$case-expected"
    return
  fi
  eval "$pairrun doctor" > "$work/$case-doctor.log" 2>&1 || true
  if grep --quiet '^  seed: ' pairrun.yml; then echo yes; else echo no; fi > "$work/$case-seed"
  echo "$seeds" > "$work/$case-expected"
}

cases=(in_code in_parts in_env_file in_scripts_folder at_start in_second_variable)
expected=(no no no no 'no setup' yes)
for i in "${!cases[@]}"; do
  (try "${cases[$i]}" "${expected[$i]}") &
done
wait

dump > "$work/after.sql"
failed=0
for case in "${cases[@]}"; do
  echo "== $case: app.seed written: $(cat "$work/$case-seed")"
  grep --max-count 1 'no app.seed' "$work/$case-init.log" || true
  if [ "$(cat "$work/$case-seed")" = 'no setup' ]; then
    grep --max-count 1 'writes no command' "$work/$case-init.log" || { tail -n 20 "$work/$case-init.log"; failed=1; }
    continue
  fi
  # Without the setup having run, an untouched database would prove nothing.
  grep --quiet 'the app builds, starts and seeds\|the app builds and starts\|PR0[34][0-9]' "$work/$case-doctor.log" ||
    { echo "doctor didn't get to run the app:"; tail -n 20 "$work/$case-doctor.log"; failed=1; }
  if [ "${PAIRRUN:-}" = '' ] && ! cmp --quiet "$work/$case-seed" "$work/$case-expected"; then
    echo "expected: $(cat "$work/$case-expected")"
    failed=1
  fi
done
if cmp "$work/before.sql" "$work/after.sql"; then
  echo 'The live database is the same, byte for byte.'
else
  diff "$work/before.sql" "$work/after.sql" | head -n 20 || true
  echo 'The live database CHANGED.'
  failed=1
fi
echo "Logs: $work"
exit "$failed"
