// @ts-check

/**
 * Lexer-based SQL classifier and read-only guard shared by `local-folder` (`data_query`)
 * and `local-db`. Strips SQL comments and string/identifier literals so embedded semicolons
 * or keywords inside strings cannot cause false positives or hide malicious statements.
 */

const FORBIDDEN_READ_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'REPLACE',
  'TRUNCATE',
  'ATTACH',
  'DETACH',
  'PRAGMA',
  'VACUUM',
  'REINDEX',
  'COPY',
  'LOAD',
  'INSTALL',
  'EXPORT',
  'IMPORT',
  'CALL',
  'EXEC',
  'EXECUTE',
  'MERGE',
  'GRANT',
  'REVOKE',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'SET',
  'USE',
  'LOCK',
  'UNLOCK',
  'OUTFILE',
  'DUMPFILE',
  'INTO',
]);

const DESTRUCTIVE_DDL_KEYWORDS = new Set(['DROP', 'TRUNCATE', 'ALTER', 'ATTACH', 'DETACH', 'GRANT', 'REVOKE']);

const WRITE_DML_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'CREATE', 'VACUUM', 'REINDEX']);

export const FORBIDDEN_READ_FUNCTIONS = new Set([
  'READ_CSV',
  'READ_CSV_AUTO',
  'READ_PARQUET',
  'READ_JSON',
  'READ_JSON_AUTO',
  'READ_NDJSON',
  'READ_NDJSON_AUTO',
  'READ_JSON_OBJECTS',
  'READ_JSON_OBJECTS_AUTO',
  'READ_NDJSON_OBJECTS',
  'READ_TEXT',
  'READ_BLOB',
  'READ_XLSX',
  'PARQUET_SCAN',
  'PARQUET_METADATA',
  'PARQUET_SCHEMA',
  'CSV_SCAN',
  'JSON_SCAN',
  'SQLITE_SCAN',
  'DUCKDB_SECRETS',
  'ICEBERG_SCAN',
  'DELTA_SCAN',
  'GLOB',
  'SNIFF_CSV',
  'LOAD_EXTENSION',
  'PG_READ_FILE',
  'PG_READ_BINARY_FILE',
  'PG_LS_DIR',
  'PG_STAT_FILE',
  'LO_IMPORT',
  'LO_EXPORT',
  'LO_GET',
  'LO_FROM_BYTEA',
  'DBLINK',
  'DBLINK_EXEC',
  'DBLINK_CONNECT',
  'LOAD_FILE',
  'PG_SLEEP',
  'PG_SLEEP_FOR',
  'PG_SLEEP_UNTIL',
  'SLEEP',
  'BENCHMARK',
  'PG_TERMINATE_BACKEND',
  'PG_CANCEL_BACKEND',
  'SET_CONFIG',
]);

const DOLLAR_TAG_RE = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;

/**
 * @typedef {{
 *   tokens: string[],
 *   hasMultipleStatements: boolean,
 *   strippedSql: string,
 * }} SqlLexResult
 */

/**
 * Tokenises SQL while ignoring `--` line comments, MySQL `#` line comments (when `dialect === 'mysql'`),
 * `/* ... *\/` block comments (while lexing inner tokens of MySQL `/*! ... *\/` executable comments),
 * and quoted string/identifier literals.
 *
 * @param {string} sql
 * @param {{ dialect?: 'sqlite' | 'postgres' | 'mysql' | 'duckdb' | 'redis' }} [options]
 * @returns {SqlLexResult}
 */
export function lexSql(sql, options = {}) {
  const src = String(sql ?? '');
  const isMysql = options.dialect === 'mysql';
  const supportsDollarQuotes = !options.dialect || options.dialect === 'postgres' || options.dialect === 'duckdb';
  /** @type {string[]} */
  const tokens = [];
  let i = 0;
  let statementCount = 0;
  let currentStmtHasTokens = false;
  let execCommentDepth = 0;

  while (i < src.length) {
    const ch = src[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Line comment: -- ...
    if (ch === '-' && src[i + 1] === '-') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }

    // MySQL hash line comment: # ...
    if (isMysql && ch === '#') {
      i += 1;
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }

    // Closing delimiter of a MySQL executable conditional comment
    if (execCommentDepth > 0 && ch === '*' && src[i + 1] === '/') {
      execCommentDepth -= 1;
      i += 2;
      continue;
    }

    // Block comment: /* ... */ (lex inner tokens for MySQL executable comments /*!50000 ... */)
    if (ch === '/' && src[i + 1] === '*') {
      if (src[i + 2] === '!' || (src[i + 2] === 'M' && src[i + 3] === '!')) {
        execCommentDepth += 1;
        i += src[i + 2] === 'M' ? 4 : 3;
        while (i < src.length && src[i] >= '0' && src[i] <= '9') i += 1;
        continue;
      }
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i = Math.min(src.length, i + 2);
      continue;
    }

    // PostgreSQL / DuckDB dollar-quoted string literal: $$...$$ or $tag$...$tag$
    if (supportsDollarQuotes && ch === '$') {
      DOLLAR_TAG_RE.lastIndex = i;
      const tagMatch = DOLLAR_TAG_RE.exec(src);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = src.indexOf(tag, i + tag.length);
        i = endIdx === -1 ? src.length : endIdx + tag.length;
        currentStmtHasTokens = true;
        continue;
      }
    }

    // PostgreSQL E'...' escape string literal
    if ((ch === 'E' || ch === 'e') && src[i + 1] === "'") {
      i += 2;
      while (i < src.length) {
        if (src[i] === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === "'" && src[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (src[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      currentStmtHasTokens = true;
      continue;
    }

    // Single-quoted string literal (MySQL default mode supports backslash escapes like \')
    if (ch === "'") {
      i += 1;
      while (i < src.length) {
        if (isMysql && src[i] === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === "'" && src[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (src[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      currentStmtHasTokens = true;
      continue;
    }

    // Double-quoted or backtick-quoted identifier (MySQL default mode treats "..." as string with \ escapes)
    if (ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < src.length) {
        if (isMysql && quote === '"' && src[i] === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === quote && src[i + 1] === quote) {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      currentStmtHasTokens = true;
      continue;
    }

    // Semicolon statement separator
    if (ch === ';') {
      if (currentStmtHasTokens) {
        statementCount += 1;
        currentStmtHasTokens = false;
      }
      i += 1;
      continue;
    }

    // Word / identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      tokens.push(src.slice(start, i).toUpperCase());
      currentStmtHasTokens = true;
      continue;
    }

    // Other punctuation / numbers / operators
    currentStmtHasTokens = true;
    i += 1;
  }

  if (currentStmtHasTokens) {
    statementCount += 1;
  }

  const strippedSql = src.trim().replace(/;+\s*$/, '');
  return {
    tokens,
    hasMultipleStatements: statementCount > 1,
    strippedSql,
  };
}

/**
 * Classifies a SQL statement for read/write routing and approval policy.
 *
 * @param {string} sql
 * @param {{ dialect?: 'sqlite' | 'postgres' | 'mysql' | 'duckdb' | 'redis' }} [options]
 * @returns {{
 *   kind: 'read' | 'write' | 'ddl' | 'explain' | 'other',
 *   firstKeyword: string,
 *   grantable: boolean,
 *   multiStatement: boolean,
 * }}
 */
export function classifySql(sql, options = {}) {
  const { tokens, hasMultipleStatements } = lexSql(sql, options);
  const firstKeyword = tokens[0] ?? '';

  if (hasMultipleStatements) {
    return { kind: 'other', firstKeyword, grantable: false, multiStatement: true };
  }
  if (!firstKeyword) {
    return { kind: 'other', firstKeyword: '', grantable: false, multiStatement: false };
  }
  if (firstKeyword === 'EXPLAIN') {
    const hasWrite = tokens.slice(1).some((t) => FORBIDDEN_READ_KEYWORDS.has(t));
    return { kind: hasWrite ? 'write' : 'explain', firstKeyword, grantable: !hasWrite, multiStatement: false };
  }
  if (firstKeyword === 'SELECT' || firstKeyword === 'WITH' || firstKeyword === 'VALUES') {
    const hasForbidden = tokens.some((t) => FORBIDDEN_READ_KEYWORDS.has(t));
    if (hasForbidden) {
      const isDdl = tokens.some((t) => DESTRUCTIVE_DDL_KEYWORDS.has(t));
      return { kind: isDdl ? 'ddl' : 'write', firstKeyword, grantable: !isDdl, multiStatement: false };
    }
    return { kind: 'read', firstKeyword, grantable: true, multiStatement: false };
  }
  if (DESTRUCTIVE_DDL_KEYWORDS.has(firstKeyword) || tokens.some((t) => DESTRUCTIVE_DDL_KEYWORDS.has(t))) {
    return { kind: 'ddl', firstKeyword, grantable: false, multiStatement: false };
  }
  if (WRITE_DML_KEYWORDS.has(firstKeyword)) {
    return { kind: 'write', firstKeyword, grantable: true, multiStatement: false };
  }
  return { kind: 'other', firstKeyword, grantable: false, multiStatement: false };
}

/**
 * Validates that a SQL string is a single read-only query (`SELECT` / `WITH`, optionally `EXPLAIN`)
 * without write/DDL keywords or filesystem-escape table functions.
 *
 * @param {string} sql
 * @param {{ allowExplain?: boolean, allowMountedFiles?: boolean, dialect?: 'sqlite' | 'postgres' | 'mysql' | 'duckdb' | 'redis' }} [options]
 * @returns {{ ok: true, sql: string } | { ok: false, reason: string }}
 */
export function validateReadOnlySql(sql, options = {}) {
  const { tokens, hasMultipleStatements, strippedSql } = lexSql(sql, options);
  if (!strippedSql || tokens.length === 0) {
    return { ok: false, reason: 'SQL query must not be empty.' };
  }
  if (hasMultipleStatements) {
    return { ok: false, reason: 'Multiple SQL statements are not permitted in read-only queries.' };
  }

  const first = tokens[0];
  const baseStarts =
    options.dialect === 'duckdb' ? ['SELECT', 'WITH', 'SUMMARIZE', 'DESCRIBE', 'SHOW'] : ['SELECT', 'WITH'];
  const allowedStarts = options.allowExplain ? [...baseStarts, 'EXPLAIN'] : baseStarts;
  if (!allowedStarts.includes(first)) {
    return {
      ok: false,
      reason: `Only ${allowedStarts.join(' / ')} statements are permitted (got "${first}").`,
    };
  }

  for (const tok of tokens) {
    if (FORBIDDEN_READ_KEYWORDS.has(tok)) {
      return { ok: false, reason: `Keyword "${tok}" is not permitted in read-only SQL queries.` };
    }
    if (FORBIDDEN_READ_FUNCTIONS.has(tok)) {
      const allowedMountedDuckDbFn =
        options.dialect === 'duckdb' &&
        options.allowMountedFiles === true &&
        (tok === 'READ_PARQUET' || tok === 'READ_CSV_AUTO' || tok === 'READ_JSON_AUTO');
      if (!allowedMountedDuckDbFn) {
        return { ok: false, reason: `Function "${tok}" is blocked in read-only SQL queries.` };
      }
    }
  }

  return { ok: true, sql: strippedSql };
}

/**
 * Quotes a SQLite table or column identifier safely using double quotes.
 *
 * @param {string} ident
 * @returns {string}
 */
export function quoteSqliteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

/**
 * Extracts all unquoted and quoted SQL identifiers (lowercased) while ignoring
 * SQL comments (`--`, `/* ... *\/`, MySQL `#` and lexing inside `/*!...*\/`)
 * and string literals (`'...'`, `E'...'`, `$$...$$`).
 *
 * @param {string} sql
 * @param {{ dialect?: 'sqlite' | 'postgres' | 'mysql' | 'duckdb' | 'redis' }} [options]
 * @returns {string[]}
 */
export function extractSqlIdentifiers(sql, options = {}) {
  const src = String(sql ?? '');
  const isMysql = options.dialect === 'mysql';
  const supportsDollarQuotes = !options.dialect || options.dialect === 'postgres' || options.dialect === 'duckdb';
  /** @type {string[]} */
  const idents = [];
  let i = 0;
  let execCommentDepth = 0;

  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && src[i + 1] === '-') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (isMysql && ch === '#') {
      i += 1;
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (execCommentDepth > 0 && ch === '*' && src[i + 1] === '/') {
      execCommentDepth -= 1;
      i += 2;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      if (src[i + 2] === '!' || (src[i + 2] === 'M' && src[i + 3] === '!')) {
        execCommentDepth += 1;
        i += src[i + 2] === 'M' ? 4 : 3;
        while (i < src.length && src[i] >= '0' && src[i] <= '9') i += 1;
        continue;
      }
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i = Math.min(src.length, i + 2);
      continue;
    }
    if (supportsDollarQuotes && ch === '$') {
      DOLLAR_TAG_RE.lastIndex = i;
      const tagMatch = DOLLAR_TAG_RE.exec(src);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = src.indexOf(tag, i + tag.length);
        i = endIdx === -1 ? src.length : endIdx + tag.length;
        continue;
      }
    }
    if ((ch === 'E' || ch === 'e') && src[i + 1] === "'") {
      i += 2;
      while (i < src.length) {
        if (src[i] === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === "'" && src[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (src[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < src.length) {
        if (isMysql && src[i] === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === "'" && src[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (src[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      i += 1;
      let val = '';
      while (i < src.length) {
        if (isMysql && close === '"' && src[i] === '\\' && i + 1 < src.length) {
          val += src[i + 1];
          i += 2;
          continue;
        }
        if (src[i] === close && src[i + 1] === close && close !== ']') {
          val += close;
          i += 2;
          continue;
        }
        if (src[i] === close) {
          i += 1;
          break;
        }
        val += src[i];
        i += 1;
      }
      const trimmed = val.trim().toLowerCase();
      if (trimmed) idents.push(trimmed);
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      idents.push(src.slice(start, i).toLowerCase());
      continue;
    }
    i += 1;
  }

  return idents;
}
