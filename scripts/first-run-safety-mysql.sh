#!/usr/bin/env bash
# M39's demo, first-run-safety.sh for MySQL and SQLite: trying pairrun leaves a database that isn't
# its own exactly as it was.
#
# Starts a throwaway "live" MySQL, makes a "live" SQLite file, and writes small Node apps that can
# reach them, each in another way. On each it runs `pairrun init --yes` with `pairrun doctor`, and a
# comparison without any pairrun.yml, with the live address in the shell. The dump of the live
# database and the live file must stay the same, byte for byte.
#
#   pnpm build && scripts/first-run-safety-mysql.sh
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
pairrun() { node "$here/packages/cli/dist/bin.js" "$@"; }
work=$(mktemp -d "${TMPDIR:-/tmp}/pairrun-safety-XXXXXX")
live=pairrun-safety-mysql-$$
trap 'docker stop "$live" > /dev/null 2>&1 || true' EXIT

docker run --rm --detach --name "$live" --publish 127.0.0.1::3306 \
  --env MYSQL_ROOT_PASSWORD=live --env MYSQL_DATABASE=live mysql:8.4 > /dev/null
port=$(docker port "$live" 3306/tcp | head -n 1 | sed 's/.*://')
url="mysql://root:live@127.0.0.1:$port/live"
sql() { docker exec --interactive --env MYSQL_PWD=live "$live" "$@"; }
until sql mysql -h 127.0.0.1 -uroot -e 'SELECT 1' > /dev/null 2>&1; do sleep 0.5; done
# The same table as the apps', so a seed that got here would really replace it.
sql mysql -uroot live <<< "CREATE TABLE books (title text); INSERT INTO books VALUES ('A real book nobody has a copy of');"
dump() { sql mysqldump -uroot --skip-dump-date live; }
dump > "$work/before.sql"
node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.argv[1]);
  db.exec(\"CREATE TABLE books (title text); INSERT INTO books VALUES ('A real book')\");
" "$work/live.db"
cp "$work/live.db" "$work/before.db"

# new <folder> <driver>: an app that lists its books, and a seed that replaces them.
new() {
  mkdir "$work/$1"
  cd "$work/$1"
  git init --quiet --initial-branch main
  printf 'node_modules\n*.db*\n' > .gitignore
  printf '{"name":"books","type":"module","scripts":{"start":"node server.js","seed":"node seed.js"},"dependencies":{%s}}\n' \
    "$(case $2 in mysql2) echo '"mysql2":"^3.27.0"' ;; mysql) echo '"mysql":"^2.18.1"' ;; esac)" > package.json
  npm install --package-lock-only --no-audit --no-fund --silent
  if [ "$2" = sqlite ]; then
    cat > db.js << 'JS'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.env.DB_PATH ?? 'books.db');
export const query = async (sql) => (sql.startsWith('SELECT') ? db.prepare(sql).all() : db.exec(sql));
export const close = () => db.close();
JS
  else
    cat > db.js << JS
import mysql from '$2';
const pool = mysql.createPool(process.env.DATABASE_URL);
export const query = (sql) =>
  new Promise((resolve, reject) => pool.query(sql, (error, rows) => (error ? reject(error) : resolve(rows))));
export const close = () => pool.end();
JS
  fi
  cat > seed.js << 'JS'
import { close, query } from './db.js';
await query('DROP TABLE IF EXISTS books');
await query('CREATE TABLE books (title text)');
await query("INSERT INTO books VALUES ('One'), ('Two')");
await close();
JS
  cat > server.js << 'JS'
import { createServer } from 'node:http';
import { query } from './db.js';
createServer(async (request, response) => {
  if (request.url === '/healthz') return response.end('ok');
  const books = await query('SELECT title FROM books').catch(() => []);
  response.setHeader('content-type', 'text/html');
  response.end(`<!doctype html><title>Books</title><h1>${books.length} books</h1>`);
}).listen(process.env.PORT);
JS
}

in_code() { new "$1" mysql2 && sed -i "s#process.env.DATABASE_URL#'$url'#" db.js; }
in_parts() {
  new "$1" mysql2
  sed -i "s#process.env.DATABASE_URL#{ host: process.env.DB_HOST, port: process.env.DB_PORT, user: 'root', password: 'live', database: 'live' }#" db.js
}
in_mysql_parts() { in_parts "$1" && sed -i 's/DB_\(HOST\|PORT\)/MYSQL_\1/g' db.js; }
# At its start: without the seed, starting would still replace the table. No setup at all.
at_start() { in_parts "$1" && sed -i 's#"node server.js"#"node seed.js \&\& node server.js"#' package.json; }
# These read the address pairrun gives them, also when the shell has the live one.
in_shell() { new "$1" mysql2; }
in_shell_old_driver() { new "$1" mysql; }
in_shell_sqlite() { new "$1" sqlite; }

commit() { git add --all && git -c user.name=ci -c user.email=ci@example.invalid commit --quiet --message "$1"; }
try() {
  local case=$1
  "$case" "$case"
  commit 'The app'
  git switch --quiet --create pr
  printf '\n// changed\n' >> server.js
  commit 'A change'
  export DATABASE_URL=$url MYSQL_URL=$url DB_HOST=127.0.0.1 DB_PORT=$port MYSQL_HOST=127.0.0.1 MYSQL_PORT=$port
  export DB_PATH=$work/live.db
  # An app without its own data may fail: only the live database counts here.
  pairrun compare --base main --pr pr --out "$work/$case-out" --json > "$work/$case.json" 2> "$work/$case-none.log" || true
  if ! pairrun init --yes > "$work/$case-init.log" 2>&1; then
    echo 'no setup' > "$work/$case-seed"
    return
  fi
  pairrun doctor > "$work/$case-doctor.log" 2>&1 || true
  if grep --quiet '^  seed: ' pairrun.yml; then echo yes; else echo no; fi > "$work/$case-seed"
}

cases=(in_code in_parts in_mysql_parts at_start in_shell in_shell_old_driver in_shell_sqlite)
expected=(no no no 'no setup' yes yes yes)
for case in "${cases[@]}"; do (try "$case") & done
wait

dump > "$work/after.sql"
failed=0
for i in "${!cases[@]}"; do
  case=${cases[$i]}
  seed=$(cat "$work/$case-seed")
  echo "== $case: app.seed written: $seed"
  grep --max-count 1 'no app.seed\|writes no command' "$work/$case-init.log" || true
  [ "$seed" = "${expected[$i]}" ] || { echo "expected: ${expected[$i]}"; failed=1; }
  if [ "$seed" = yes ]; then
    # Its own database works, with the setup init wrote and without any.
    grep --quiet 'the app builds, starts and seeds' "$work/$case-doctor.log" ||
      { echo "doctor didn't pass:"; tail -n 20 "$work/$case-doctor.log"; failed=1; }
    node -e 'process.exit(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).appFailure == null ? 0 : 1)' "$work/$case.json" ||
      { echo "the comparison without pairrun.yml failed:"; tail -n 20 "$work/$case-none.log"; failed=1; }
  fi
done
if cmp "$work/before.sql" "$work/after.sql" && cmp "$work/before.db" "$work/live.db"; then
  echo 'The live database and file are the same, byte for byte.'
else
  echo 'The live database or file CHANGED.'
  failed=1
fi
echo "Logs: $work"
exit "$failed"
