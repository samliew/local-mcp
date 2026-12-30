// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifySql,
  extractSqlIdentifiers,
  lexSql,
  quoteSqliteIdent,
  validateReadOnlySql,
} from '../../src/shared/sql-guard.js';

describe('sql-guard', () => {
  it('tokenises SQL while ignoring comments and string literals', () => {
    const res = lexSql(`
      -- DROP TABLE users;
      /* DELETE FROM secrets; */
      SELECT 'DROP TABLE; INSERT INTO' AS note, "select" FROM data WHERE name = 'O''Reilly';
    `);
    assert.equal(res.hasMultipleStatements, false);
    assert.equal(res.tokens[0], 'SELECT');
    assert.ok(!res.tokens.includes('DROP'));
    assert.ok(!res.tokens.includes('DELETE'));
    assert.ok(!res.tokens.includes('INSERT'));
  });

  it('allows single SELECT and WITH CTE queries', () => {
    const s1 = validateReadOnlySql('SELECT id, total FROM orders WHERE total > 10 LIMIT 5;');
    assert.equal(s1.ok, true);
    if (s1.ok) assert.equal(s1.sql, 'SELECT id, total FROM orders WHERE total > 10 LIMIT 5');

    const s2 = validateReadOnlySql('WITH top AS (SELECT * FROM data) SELECT COUNT(*) AS n FROM top');
    assert.equal(s2.ok, true);
  });

  it('rejects empty queries, multi-statement batches, and write/DDL statements', () => {
    assert.equal(validateReadOnlySql('   ').ok, false);
    assert.equal(validateReadOnlySql('SELECT 1; DROP TABLE data').ok, false);
    assert.equal(validateReadOnlySql('INSERT INTO data VALUES (1)').ok, false);
    assert.equal(validateReadOnlySql('UPDATE data SET x = 1').ok, false);
    assert.equal(validateReadOnlySql('DELETE FROM data').ok, false);
    assert.equal(validateReadOnlySql('PRAGMA table_info(data)').ok, false);
    assert.equal(validateReadOnlySql("ATTACH DATABASE '/tmp/x.db' AS x").ok, false);
  });

  it('rejects filesystem-escape functions and enforces allowExplain option', () => {
    assert.equal(validateReadOnlySql("SELECT * FROM read_csv('/etc/passwd')").ok, false);
    assert.equal(validateReadOnlySql("SELECT load_extension('/tmp/evil.so')").ok, false);
    assert.equal(validateReadOnlySql('EXPLAIN SELECT 1').ok, false);
    assert.equal(validateReadOnlySql('EXPLAIN SELECT 1', { allowExplain: true }).ok, true);
  });

  it('classifies read, write, ddl, explain, and multi-statement queries', () => {
    assert.deepEqual(classifySql('SELECT 1'), {
      kind: 'read',
      firstKeyword: 'SELECT',
      grantable: true,
      multiStatement: false,
    });
    assert.deepEqual(classifySql('INSERT INTO t VALUES (1)'), {
      kind: 'write',
      firstKeyword: 'INSERT',
      grantable: true,
      multiStatement: false,
    });
    assert.deepEqual(classifySql('DROP TABLE t'), {
      kind: 'ddl',
      firstKeyword: 'DROP',
      grantable: false,
      multiStatement: false,
    });
    assert.deepEqual(classifySql('EXPLAIN QUERY PLAN SELECT * FROM t'), {
      kind: 'explain',
      firstKeyword: 'EXPLAIN',
      grantable: true,
      multiStatement: false,
    });
    assert.equal(classifySql('SELECT 1; SELECT 2').multiStatement, true);
  });

  it('ignores PostgreSQL dollar-quoted and E-escape strings and extracts identifiers without comments', () => {
    const res = lexSql("SELECT $$DROP TABLE users;$$ AS a, $tag$DELETE FROM x$tag$ AS b, E'O\\'Reilly' AS c");
    assert.equal(res.hasMultipleStatements, false);
    assert.ok(!res.tokens.includes('DROP'));
    assert.ok(!res.tokens.includes('DELETE'));

    const idents = extractSqlIdentifiers('/* "secret_table" */ SELECT id FROM "public_table" -- blocked_table');
    assert.ok(idents.includes('public_table'));
    assert.ok(!idents.includes('secret_table'));
    assert.ok(!idents.includes('blocked_table'));
  });

  it('escapes double quotes in SQLite identifiers', () => {
    assert.equal(quoteSqliteIdent('my"col'), '"my""col"');
  });

  it('blocks MySQL executable conditional comments and hash-comment quote escapes without breaking Postgres JSON ops', () => {
    const execComment = validateReadOnlySql('SELECT 1 /*!50000 UNION DELETE FROM users */', { dialect: 'mysql' });
    assert.equal(execComment.ok, false);

    const hashBypass = validateReadOnlySql("SELECT 1 # 'unclosed quote\n; DROP TABLE users", { dialect: 'mysql' });
    assert.equal(hashBypass.ok, false);

    const pgJson = validateReadOnlySql("SELECT data #> '{a,b}' FROM docs", { dialect: 'postgres' });
    assert.equal(pgJson.ok, true);
  });

  it('blocks MySQL backslash-escape string breakout and INTO OUTFILE / INTO DUMPFILE in read-only mode', () => {
    const escapedBreakout = validateReadOnlySql("SELECT '\\''; DROP TABLE users -- '", { dialect: 'mysql' });
    assert.equal(escapedBreakout.ok, false);

    const escapedOutfile = validateReadOnlySql("SELECT '\\'' INTO OUTFILE '/tmp/pwn' -- '", { dialect: 'mysql' });
    assert.equal(escapedOutfile.ok, false);

    const outfile = validateReadOnlySql("SELECT 'data' INTO OUTFILE '/tmp/out.txt'", { dialect: 'mysql' });
    assert.equal(outfile.ok, false);

    const dumpfile = validateReadOnlySql("SELECT 'data' INTO DUMPFILE '/tmp/out.bin'", { dialect: 'mysql' });
    assert.equal(dumpfile.ok, false);

    const legitEscaped = validateReadOnlySql("SELECT 'it\\'s ok' AS greeting", { dialect: 'mysql' });
    assert.equal(legitEscaped.ok, true);
  });

  it('blocks SELECT INTO, PostgreSQL DoS/session-admin functions, and MariaDB executable comments', () => {
    assert.equal(validateReadOnlySql('SELECT * INTO leaked FROM users', { dialect: 'postgres' }).ok, false);
    assert.equal(validateReadOnlySql('SELECT pg_sleep(5)', { dialect: 'postgres' }).ok, false);
    assert.equal(validateReadOnlySql('SELECT pg_terminate_backend(123)', { dialect: 'postgres' }).ok, false);
    assert.equal(
      validateReadOnlySql("SELECT set_config('log_statement', 'none', false)", { dialect: 'postgres' }).ok,
      false
    );
    assert.equal(
      validateReadOnlySql('SELECT 1 /*M!50000 UNION SELECT 2; DROP TABLE users */', { dialect: 'mysql' }).ok,
      false
    );
  });

  it('blocks MySQL SLEEP/BENCHMARK and gates dollar-quoted strings to postgres/duckdb', () => {
    assert.equal(validateReadOnlySql('SELECT SLEEP(5)', { dialect: 'mysql' }).ok, false);
    assert.equal(validateReadOnlySql('SELECT BENCHMARK(1000000, SHA1(1))', { dialect: 'mysql' }).ok, false);

    // MySQL does not support dollar-quoted string literals, so $$ must not swallow subsequent statements
    const mysqlDollar = validateReadOnlySql('SELECT $$ ; DROP TABLE users $$', { dialect: 'mysql' });
    assert.equal(mysqlDollar.ok, false);
    const mysqlIdent = extractSqlIdentifiers('SELECT $$ FROM secret_table $$', { dialect: 'mysql' });
    assert.ok(mysqlIdent.includes('secret_table'));

    // SQLite likewise does not treat $$ as a quote delimiter
    const sqliteDollar = validateReadOnlySql('SELECT $$ ; DROP TABLE users $$', { dialect: 'sqlite' });
    assert.equal(sqliteDollar.ok, false);

    // Postgres and DuckDB still treat dollar-quoted strings as literals
    const pgDollar = lexSql('SELECT $$DROP TABLE users;$$ AS a', { dialect: 'postgres' });
    assert.equal(pgDollar.hasMultipleStatements, false);
    assert.ok(!pgDollar.tokens.includes('DROP'));

    const duckDollar = lexSql('SELECT $tag$DELETE FROM x$tag$ AS a', { dialect: 'duckdb' });
    assert.equal(duckDollar.hasMultipleStatements, false);
    assert.ok(!duckDollar.tokens.includes('DELETE'));

    // Ensure sticky regex handles many '$' characters linearly without error
    const manyDollars = `SELECT '${'$'.repeat(500)}' AS s, ${'$'.repeat(200)} 1`;
    assert.ok(lexSql(manyDollars, { dialect: 'postgres' }).tokens.includes('SELECT'));
  });
});
