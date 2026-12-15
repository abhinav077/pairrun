import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { isSessionStatement, normalizeSql, sqlRoute, sqlSource } from './index.js';

describe('normalizeSql', () => {
  it('replaces strings with ?, whatever their kind', () => {
    expect(normalizeSql("select * from t where a = 'x'")).toBe('select * from t where a = ?');
    // A doubled quote is part of the string.
    expect(normalizeSql("select 'it''s', 'a -- b', 'c /* d */'")).toBe('select ?, ?, ?');
    // In an E-string a backslash hides the quote after it; in a plain string it doesn't.
    expect(normalizeSql("select E'it\\'s' , e'a\\\\', 'a\\', 1")).toBe('select ?, ?, ?, ?');
    expect(normalizeSql("select B'101', x'1F', N'name', U&'d\\0061t', u&'x'")).toBe(
      'select ?, ?, ?, ?, ?',
    );
    // A name that merely ends in one of those letters is still a name.
    expect(normalizeSql("select name 'x', index'y'")).toBe('select name ?, index?');
    // A string that never closes runs to the end.
    expect(normalizeSql("select 'oops")).toBe('select ?');
  });

  it('replaces dollar-quoted strings with ?', () => {
    expect(normalizeSql("select $$it's 1$$, $body$a $$ b$body$ from t")).toBe('select ?, ? from t');
    expect(normalizeSql('select $tag$never closed')).toBe('select ?');
  });

  it('replaces $1-style parameters with ?', () => {
    expect(normalizeSql('update reviews set rating = $1 where id = $2')).toBe(
      'update reviews set rating = ? where id = ?',
    );
    expect(normalizeSql('select $1::int + $12')).toBe('select ?::int + ?');
  });

  it('replaces numbers with ?, but not the digits of a name', () => {
    expect(normalizeSql('select col2, t1.x, _3 from t1 where x = 42')).toBe(
      'select col2, t1.x, _3 from t1 where x = ?',
    );
    expect(normalizeSql('select 3.14, .5, 1., 1e10, 2.5E-3, 0x1F, 0b101, 0o17, 1_000')).toBe(
      'select ?, ?, ?, ?, ?, ?, ?, ?, ?',
    );
    expect(normalizeSql('select a from t limit 10 offset 20')).toBe(
      'select a from t limit ? offset ?',
    );
  });

  it('reads the sign of a number as part of the value, and a subtraction as one', () => {
    for (const sql of ['x = 1', 'x = -1', 'x = +1', 'x = -1.5e3', 'x = -.5']) {
      expect(normalizeSql(`select a from t where ${sql}`), sql).toBe('select a from t where x = ?');
    }
    expect(normalizeSql('select -1, +2, (-3), a[-1], a[1:-1]')).toBe(
      'select ?, ?, (…), a[?], a[?:?]',
    );
    expect(normalizeSql('select a from t where x < -1 and y between -5 and -1 limit -1')).toBe(
      'select a from t where x < ? and y between ? and ? limit ?',
    );
    // After a name, a value or a closing bracket it is a subtraction.
    expect(normalizeSql("select x - 1, x -1, 2 -1, $1 -1, 'a' -1, f(x) -1, a[1] +1")).toBe(
      'select x - ?, x -?, ? -?, ? -?, ? -?, f(x) -?, a[?] +?',
    );
    // A sign with a gap after it, or before something that isn't a number, stays.
    expect(normalizeSql('select - 1, -x, -$1, +(1)')).toBe('select - ?, -x, -?, +(…)');
    // `@-` can be an operator of its own in Postgres: left alone.
    expect(normalizeSql('select a @-1')).toBe('select a @-?');
    // Two dashes are still a comment.
    expect(normalizeSql('select 1 --1\n, 2')).toBe('select ?, ?');
  });

  it('never shows the rest of a plain string that has a backslash-escaped quote', () => {
    // With standard_conforming_strings off, \' doesn't close the string.
    expect(normalizeSql("select 'it\\'s bob@secret.com' from t")).toBe('select ? from t');
    expect(normalizeSql("select 'a\\'b\\'c', 2 from t")).toBe('select ?, ? from t');
    // With the default setting a string may end in a backslash: nothing follows it at once.
    expect(normalizeSql("select * from t where path = 'C:\\' and name = 'bob'")).toBe(
      'select * from t where path = ? and name = ?',
    );
    expect(normalizeSql("select f('C:\\'), 'a\\\\'::text")).toBe('select f(…), ?::text');
  });

  it('removes comments, including nested ones', () => {
    expect(normalizeSql('select a -- the name\nfrom t -- done')).toBe('select a from t');
    expect(normalizeSql('select /* one /* two */ still one */ a from/**/t')).toBe(
      'select a from t',
    );
    expect(normalizeSql("select 1 /*route='%2Fproducts'*/")).toBe('select ?');
    expect(normalizeSql('select a /* never closed')).toBe('select a');
  });

  it('keeps quoted names as written and lowercases the rest', () => {
    expect(normalizeSql('SELECT "Id", "user_$1", "Ünï" FROM "Reviews" AS R')).toBe(
      'select "Id", "user_$1", "Ünï" from "Reviews" as r',
    );
    expect(normalizeSql('SELECT Ünï FROM Tàble')).toBe('select ünï from tàble');
  });

  it('never shows a quoted name that may be a value', () => {
    const hash = (name: string): string =>
      `"#${createHash('sha256').update(name).digest('hex').slice(0, 8)}"`;
    // As a result's new name it says nothing about what the query does: one shape.
    expect(normalizeSql('select 1 as "alice@example.com", b AS "Total for 2024" from t')).toBe(
      'select ? as "?", b as "?" from t',
    );
    // Anywhere else it becomes a hash, so two different columns stay two queries.
    expect(normalizeSql('select "first name", "my ""odd"" (name), 1" from t')).toBe(
      `select ${hash('"first name"')}, ${hash('"my ""odd"" (name), 1"')} from t`,
    );
    expect(normalizeSql('select "first name" from t')).not.toBe(
      normalizeSql('select "last name" from t'),
    );
    // A name made of digits is a value, such as a year or a card number.
    expect(normalizeSql('select sum(x) as "4111111111111111" from t')).toBe(
      'select sum(x) as "?" from t',
    );
    expect(normalizeSql('select "2024" from t')).toBe(`select ${hash('"2024"')} from t`);
    // Longer than a name can be in Postgres (63).
    const long = `"${'a'.repeat(64)}"`;
    expect(normalizeSql(`select ${long} from t`)).toBe(`select ${hash(long)} from t`);
    expect(normalizeSql(`select "${'a'.repeat(63)}" from t`)).toBe(
      `select "${'a'.repeat(63)}" from t`,
    );
    expect(normalizeSql('select "" from t')).toBe(`select ${hash('""')} from t`);
  });

  it('collapses whitespace and tidies brackets and commas', () => {
    expect(normalizeSql('  select\ta ,b\r\n  from   t  ')).toBe('select a, b from t');
    expect(normalizeSql('select count( * ) , max ( a ) from t')).toBe(
      'select count(*), max (a) from t',
    );
    expect(normalizeSql('select a,b,c from t where (a=b) and( c = d )')).toBe(
      'select a, b, c from t where (a=b) and(c = d)',
    );
  });

  it('removes a trailing semicolon', () => {
    expect(normalizeSql('select a from t;')).toBe('select a from t');
    expect(normalizeSql('select a from t ; ;\n')).toBe('select a from t');
    expect(normalizeSql('select a; select b;')).toBe('select a; select b');
  });

  it('turns a list of values into (…), whatever its length', () => {
    expect(normalizeSql('select * from t where id in ($1, $2, $3)')).toBe(
      'select * from t where id in (…)',
    );
    expect(normalizeSql('select * from t where id in ($1)')).toBe(
      'select * from t where id in (…)',
    );
    expect(normalizeSql("select * from t where id IN ( 1,'two' , 3.0 )")).toBe(
      'select * from t where id in (…)',
    );
    // A list with anything but values in it stays.
    expect(normalizeSql('select * from t where id in ($1, a, $2)')).toBe(
      'select * from t where id in (?, a, ?)',
    );
    expect(normalizeSql('select * from t where id in (select 1)')).toBe(
      'select * from t where id in (select ?)',
    );
    expect(normalizeSql('select now(), count(*) from t')).toBe('select now(), count(*) from t');
  });

  it('reads signed numbers, NULL, true and false as values of a list', () => {
    const list = 'select * from t where id in (…)';
    for (const values of ['1, -2, 3', '-1', 'NULL', '1, null, 3', "true, FALSE, 'x'", '+1.5, $1']) {
      expect(normalizeSql(`select * from t where id in (${values})`), values).toBe(list);
    }
    // Outside a list those words are not touched.
    expect(normalizeSql('select * from t where a is null and b = true')).toBe(
      'select * from t where a is null and b = true',
    );
    // DEFAULT is not a value an app passes in: the list stays.
    expect(normalizeSql('insert into t values (default, 1)')).toBe(
      'insert into t values (default, ?)',
    );
  });

  it('joins a list whose values all have the same cast, and shows the cast', () => {
    expect(normalizeSql('select * from t where id in ($1::int, $2::int, $3::int)')).toBe(
      'select * from t where id in (…::int)',
    );
    expect(normalizeSql('select * from t where id in ($1 :: INT)')).toBe(
      'select * from t where id in (…::int)',
    );
    expect(
      normalizeSql('select * from t where s in (\'a\'::shop."Status", NULL::shop."Status")'),
    ).toBe('select * from t where s in (…::shop."Status")');
    expect(normalizeSql('select * from t where a in ($1::int[], $2::int[])')).toBe(
      'select * from t where a in (…::int[])',
    );
    // Two different casts are two different queries.
    expect(normalizeSql('select * from t where id in ($1::int)')).not.toBe(
      normalizeSql('select * from t where id in ($1::text)'),
    );
    // Values with different casts, or a cast this doesn't read: the list stays as written.
    expect(normalizeSql('select * from t where id in ($1::int, $2::bigint, $3)')).toBe(
      'select * from t where id in (?::int, ?::bigint, ?)',
    );
    expect(normalizeSql('select * from t where id in ($1::int + 1, $2::double precision)')).toBe(
      'select * from t where id in (?::int + ?, ?::double precision)',
    );
  });

  it('turns an ARRAY[…] of values into array[…], whatever its length', () => {
    const one = normalizeSql('select * from t where id = any(ARRAY[1])');
    expect(one).toBe('select * from t where id = any(array[…])');
    expect(normalizeSql('select * from t where id = ANY(array [1, -2,\n NULL])')).toBe(one);
    expect(normalizeSql("select * from t where tag = any(ARRAY['a','b']::text[])")).toBe(
      'select * from t where tag = any(array[…]::text[])',
    );
    expect(normalizeSql('select ARRAY[$1::int, $2::int]')).toBe('select array[…::int]');
    // Not only values, an empty array, or a plain subscript: as written.
    expect(normalizeSql('select array[1, a], array[], a[1], array[[1, 2]]')).toBe(
      'select array[?, a], array[], a[?], array[[?, ?]]',
    );
  });

  it('turns several rows of values into one (…)', () => {
    const one = normalizeSql('insert into t (a, b) values ($1, $2)');
    const three = normalizeSql("INSERT INTO t (a, b) VALUES (1, 'x'), (2, 'y') ,\n (3, 'z');");
    expect(one).toBe('insert into t (a, b) values (…)');
    expect(three).toBe(one);
    expect(normalizeSql('insert into t (a, b) values ($1, null), ($2, NULL), (-3, true)')).toBe(
      one,
    );
    // Rows with the same cast on every value fold too; rows of two kinds stay apart.
    expect(normalizeSql('insert into t (a, b) values ($1::int, $2::int), ($3::int, $4::int)')).toBe(
      'insert into t (a, b) values (…::int)',
    );
    expect(normalizeSql('insert into t (a) values ($1::int), ($2), ($3)')).toBe(
      'insert into t (a) values (…::int), (…)',
    );
    // A function call in a row isn't a value: such rows stay, one group each.
    expect(normalizeSql('insert into t (a, b) values ($1, now()), ($2, now())')).toBe(
      'insert into t (a, b) values (?, now()), (?, now())',
    );
    // Two lists that aren't side by side stay two.
    expect(normalizeSql('select * from t where a in (1, 2) and b in (3)')).toBe(
      'select * from t where a in (…) and b in (…)',
    );
  });

  it('cuts a long query and adds a hash of the whole text', () => {
    const columns = Array.from({ length: 80 }, (_, i) => `column_${String(i)}`).join(', ');
    const a = normalizeSql(`select ${columns} from first_table`);
    const b = normalizeSql(`select ${columns} from second_table`);
    const full = `select ${columns} from first_table`;
    const hash = createHash('sha256').update(full).digest('hex').slice(0, 8);
    expect(a).toBe(`${full.slice(0, 300)} … #${hash}`);
    expect(a).toHaveLength(300 + 4 + 8);
    expect(b.slice(0, 300)).toBe(a.slice(0, 300));
    expect(b).not.toBe(a);
    // Exactly 300 characters is not too long.
    const exact = `select ${'a'.repeat(293)}`;
    expect(normalizeSql(exact)).toBe(exact);
  });

  it('gives an empty text for an empty or comment-only query', () => {
    expect(normalizeSql('')).toBe('');
    expect(normalizeSql(' -- nothing\n ; ')).toBe('');
  });
});

describe('isSessionStatement', () => {
  it('is true for statements that only manage the session or transaction', () => {
    for (const sql of [
      'BEGIN',
      'begin isolation level serializable',
      'START TRANSACTION',
      'COMMIT',
      'END',
      'ABORT',
      'ROLLBACK',
      'rollback to savepoint a',
      'SAVEPOINT a',
      'RELEASE SAVEPOINT a',
      'SET LOCAL statement_timeout = 5000',
      "set search_path to 'app'",
      'RESET ALL',
      'SHOW server_version',
      'DISCARD ALL',
      'DEALLOCATE ALL',
      'LISTEN jobs',
      'UNLISTEN *',
      'commit;',
    ]) {
      expect(isSessionStatement(normalizeSql(sql)), sql).toBe(true);
    }
  });

  it('is false for queries, even ones that start with the same letters', () => {
    for (const sql of [
      'select 1',
      'SELECT set_config($1, $2, false)',
      'settle the_bill',
      'set_up()',
      'ender',
      'show_all()',
      'start',
      'update t set a = 1',
      'insert into begin_log values (1)',
      '',
    ]) {
      expect(isSessionStatement(normalizeSql(sql)), sql).toBe(false);
    }
  });
});

describe('isSessionStatement, for several statements sent in one go', () => {
  it('is false when any of them is a real query', () => {
    for (const sql of [
      'SET search_path TO tenant1; SELECT * FROM users WHERE id = 1',
      'BEGIN; UPDATE t SET a=1; COMMIT',
      'RESET ALL; select 1',
      'select 1; set x to 2',
      'begin;; select 1;',
    ]) {
      expect(isSessionStatement(normalizeSql(sql)), sql).toBe(false);
    }
  });

  it('is true when all of them only manage the session', () => {
    for (const sql of [
      'begin; commit',
      'BEGIN ; SET LOCAL a = 1;; COMMIT;',
      // A `;` inside a quoted name or a string doesn't split.
      'set search_path to "a;select"',
      "set x to 'a; select 1'",
      'set x to "never closed; select',
    ]) {
      expect(isSessionStatement(normalizeSql(sql)), sql).toBe(true);
    }
  });
});

describe('sqlSource (F1c)', () => {
  const tag = (frames: string, packages?: string): string =>
    `/*pairrun_source='${encodeURIComponent(frames).replace(/'/g, '%27')}'` +
    (packages === undefined ? '' : `,pairrun_packages='${encodeURIComponent(packages)}'`) +
    '*/ select 1';

  it('reads the frames and packages the preload wrote', () => {
    expect(
      sqlSource(tag('src/lib/catalog.ts:42\nsrc/app/page.tsx:7', 'drizzle-orm,@prisma/adapter-pg')),
    ).toEqual({
      frames: [
        { file: 'src/lib/catalog.ts', line: 42 },
        { file: 'src/app/page.tsx', line: 7 },
      ],
      packages: ['drizzle-orm', '@prisma/adapter-pg'],
    });
    // A bundler's path is cleaned like a browser source path; a quote in a name is fine.
    expect(sqlSource(tag("webpack://_N_E/./src/it's.ts:3"))?.frames).toEqual([
      { file: "src/it's.ts", line: 3 },
    ]);
    expect(sqlSource("select 1 /* route='%2Fa' */")).toBeUndefined();
    // The comment doesn't change the shape.
    expect(normalizeSql(tag('src/a.ts:1'))).toBe('select ?');
  });

  it('drops absolute paths, climbing paths, long paths, bad lines and bad package names', () => {
    const source = sqlSource(
      tag(
        [
          '/etc/passwd:1',
          'C:\\x\\y.ts:2',
          '../../secret.ts:3',
          `${'a/'.repeat(200)}b.ts:4`,
          'src/a.ts:0',
          'no-line',
          'src/ok.ts:5',
        ].join('\n'),
        'pg, bad name,../x,@scope/ok',
      ),
    );
    expect(source).toEqual({
      frames: [{ file: 'src/ok.ts', line: 5 }],
      packages: ['pg', '@scope/ok'],
    });
  });
});

describe('sqlRoute', () => {
  it('reads the route tag of a sqlcommenter comment', () => {
    expect(sqlRoute("select 1 /*route='%2Fproducts%2F%3Aslug',controller='products'*/")).toBe(
      '/products/:slug',
    );
    expect(sqlRoute("select 1 /* action='show', route='%2Fa%20b' */")).toBe('/a b');
  });

  it('falls back to the controller, with its action when there is one', () => {
    expect(sqlRoute("select 1 /*controller='products',action='show',db_driver='pg'*/")).toBe(
      'products#show',
    );
    expect(sqlRoute("select 1 /*controller='products'*/")).toBe('products');
    expect(sqlRoute("/*application='shop'*/ select 1 /*controller='carts'*/")).toBe('carts');
  });

  it('gives nothing when there is no usable tag', () => {
    expect(sqlRoute('select 1')).toBeUndefined();
    expect(sqlRoute('select 1 /* just a note */')).toBeUndefined();
    expect(sqlRoute("select 1 /*action='show'*/")).toBeUndefined();
    expect(sqlRoute("select 1 /*route=''*/")).toBeUndefined();
    // Text in a string or after -- isn't a comment.
    expect(sqlRoute("select '/*route=''x''*/'")).toBeUndefined();
    expect(sqlRoute("select 1 -- /*route='x'*/")).toBeUndefined();
  });

  it('does not throw on bad encoding, and reads escaped quotes', () => {
    expect(sqlRoute("select 1 /*route='%E0%A4%A'*/")).toBe('%E0%A4%A');
    expect(sqlRoute("select 1 /*route='100%'*/")).toBe('100%');
    expect(sqlRoute("select 1 /*route='it\\'s'*/")).toBe("it's");
  });
  it('takes ids, e-mail addresses and query values out of a route that is a real path', () => {
    expect(sqlRoute("select 1 /*route='%2Fusers%2F42'*/")).toBe('/users/:id');
    expect(
      sqlRoute("select 1 /*route='%2Forders%2F3f2b8c1e-9d4a-4c5b-8e7f-1a2b3c4d5e6f%2Fitems'*/"),
    ).toBe('/orders/:id/items');
    expect(sqlRoute("select 1 /*route='%2Fusers%2Falice%40example.com%2F'*/")).toBe(
      '/users/:email/',
    );
    expect(sqlRoute("select 1 /*route='%2Fsearch%3Fq%3Dalice%26page%3D2'*/")).toBe(
      '/search?q&page',
    );
    // A route that doesn't start with a slash (Django's) is cleaned too.
    expect(sqlRoute("select 1 /*route='users%2F42%2Fedit'*/")).toBe('users/:id/edit');
    // Patterns stay as the framework wrote them.
    for (const route of [
      '/products/:slug',
      'polls/<int:question_id>/',
      '^users/(?P<pk>[0-9]+)/$',
    ]) {
      expect(sqlRoute(`select 1 /*route='${encodeURIComponent(route)}'*/`), route).toBe(route);
    }
  });

  it('puts a route on one line and cuts a long one', () => {
    expect(sqlRoute("select 1 /*route='%2Fa%0A%20%20b%0D%0Ac'*/")).toBe('/a b c');
    const long = `/users/${'x'.repeat(400)}`;
    const route = sqlRoute(`select 1 /*route='${encodeURIComponent(long)}'*/`);
    expect(route).toBe(`${long.slice(0, 100)}…`);
    expect(sqlRoute(`select 1 /*controller='${'k'.repeat(90)}',action='${'m'.repeat(90)}'*/`)).toBe(
      `${'k'.repeat(90)}#${'m'.repeat(9)}…`,
    );
    expect(sqlRoute("select 1 /*controller='users%2F42',action='show%0Anow'*/")).toBe(
      'users/:id#show now',
    );
    // Only spaces: no route.
    expect(sqlRoute("select 1 /*route='%20%0A'*/")).toBeUndefined();
  });
});
