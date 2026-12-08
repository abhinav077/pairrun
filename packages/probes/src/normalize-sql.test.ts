import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { isSessionStatement, normalizeSql, sqlRoute } from './index.js';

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
    expect(normalizeSql('select x - 1, -2')).toBe('select x - ?, -?');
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
    expect(normalizeSql('SELECT "Id", "my ""odd"" (name), 1" FROM "Reviews" AS R')).toBe(
      'select "Id", "my ""odd"" (name), 1" from "Reviews" as r',
    );
    expect(normalizeSql('SELECT Ünï FROM Tàble')).toBe('select ünï from tàble');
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

  it('turns several rows of values into one (…)', () => {
    const one = normalizeSql('insert into t (a, b) values ($1, $2)');
    const three = normalizeSql("INSERT INTO t (a, b) VALUES (1, 'x'), (2, 'y') ,\n (3, 'z');");
    expect(one).toBe('insert into t (a, b) values (…)');
    expect(three).toBe(one);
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
});
