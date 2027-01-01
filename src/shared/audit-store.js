// @ts-check
import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scrubSecretsDeep } from './audit-log.js';
import { clampInt } from './mcp-service-base.js';

/**
 * @typedef {Object} AuditQueryFilter
 * @property {string} [service]
 * @property {string} [tool]
 * @property {string} [outcome]
 * @property {string} [status]
 * @property {string} [q]
 * @property {string} [from]
 * @property {string} [to]
 * @property {number} [limit]
 * @property {number} [offset]
 */

/**
 * @typedef {Object} TelemetryRollupRow
 * @property {string} bucket
 * @property {string} service
 * @property {number} calls
 * @property {number} errors
 * @property {number} avgMs
 * @property {number} maxMs
 */

/**
 * @typedef {Object} ToolTelemetryRow
 * @property {string} service
 * @property {string} toolName
 * @property {number} calls
 * @property {number} errors
 * @property {number} errorRate
 * @property {number} avgMs
 * @property {number} p95Ms
 * @property {number} maxMs
 * @property {number} avgPayloadBytes
 */

/**
 * @typedef {Object} ToolTelemetryResult
 * @property {number} hours
 * @property {number} totalCalls
 * @property {number} totalErrors
 * @property {ToolTelemetryRow[]} tools
 */

const UNPREFIXED_FOLDER_TOOLS = new Set([
  'list_mounts',
  'project_summary',
  'list_directory',
  'list_directories',
  'get_file_info',
  'read_file',
  'read_files',
  'read_slices',
  'file_outline',
  'read_symbol',
  'find_files',
  'search_files',
  'write_file',
  'write_files',
  'edit_file',
  'apply_patch',
  'create_directory',
  'move_file',
  'delete_file',
  'git_status',
  'git_diff',
  'git_log',
  'git_show',
  'git_branches',
  'git_inspect',
  'execute_command',
  'start_job',
  'job_status',
  'stop_job',
  'list_jobs',
  'fetch_url',
  'batch_edit',
  'batch_search',
  'batch_stat',
  'batch_file_ops',
  'ast_search',
  'ast_replace',
  'read_document',
  'data_inspect',
  'data_query',
  'pdf_inspect_form',
  'pdf_fill_form',
  'pdf_merge',
  'pdf_stamp',
  'semantic_search',
  'index_status',
  'index_rebuild',
]);

/**
 * Infers the service name from an `AuditEntry`'s toolName or path.
 *
 * @param {string | null | undefined} toolName
 * @param {string | null | undefined} reqPath
 * @returns {string}
 */
export function inferService(toolName, reqPath) {
  const t = String(toolName || '');
  if (t.startsWith('folder_') || UNPREFIXED_FOLDER_TOOLS.has(t)) return 'folder';
  if (t.startsWith('terminal_')) return 'terminal';
  if (
    t.startsWith('desktop_') ||
    t.startsWith('clipboard_') ||
    t.startsWith('screen_') ||
    t.startsWith('window_') ||
    t.startsWith('remote_desktop_')
  ) {
    return 'desktop';
  }
  if (t.startsWith('download_')) return 'download';
  if (t.startsWith('connection_') || t.startsWith('connections_') || t.startsWith('connector_')) return 'connector';
  if (t.startsWith('db_')) return 'db';
  if (t.startsWith('automation_') || t.startsWith('macro_')) return 'automation';
  if (t.startsWith('browser_')) return 'browser';
  const p = String(reqPath || '');
  if (p.includes('/folder')) return 'folder';
  if (p.includes('/terminal')) return 'terminal';
  if (p.includes('/desktop')) return 'desktop';
  if (p.includes('/download')) return 'download';
  if (p.includes('/connector')) return 'connector';
  if (p.includes('/db')) return 'db';
  if (p.includes('/automation')) return 'automation';
  return 'gateway';
}

/**
 * Builds a safe SQLite FTS5 prefix MATCH expression for alphanumeric/underscore word queries.
 * Returns `null` for queries containing punctuation/paths/symbols (e.g. `d.js`, `/mcp`) so
 * `AuditStore.query()` falls back to the bounded escaped `LIKE` clause for substring parity.
 *
 * @param {string | null | undefined} rawQuery
 * @returns {string | null}
 */
export function buildFtsMatchQuery(rawQuery) {
  const trimmed = String(rawQuery ?? '')
    .slice(0, 200)
    .trim();
  if (trimmed.length < 2) return null;
  if (!/^[\p{L}\p{N}_\s]+$/u.test(trimmed)) return null;
  const tokens = trimmed.split(/\s+/).filter(Boolean).slice(0, 8);
  if (tokens.length === 0) return null;
  return tokens.map((tok) => `"${tok.replace(/"/g, '""')}"*`).join(' AND ');
}

/**
 * SQLite-backed index for redacted MCP audit entries and historical telemetry rollups.
 * Uses Node.js 22 built-in `node:sqlite` (`DatabaseSync`) in WAL mode with optional FTS5 indexing.
 */
export class AuditStore {
  /**
   * @param {string} dbPath Absolute path to the SQLite database file (or `:memory:`).
   * @param {{ disableFts?: boolean }} [options]
   */
  constructor(dbPath, options = {}) {
    this.dbPath = dbPath;
    this._disableFts = Boolean(options.disableFts);
    this._ftsEnabled = false;
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this._db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // Ignore on filesystems without POSIX mode bits.
      }
    }
    /** @type {import('node:sqlite').StatementSync | null} */
    this._getRecentStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._pruneAuditStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._pruneRollupStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._saveWorkflowRunStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._pruneWorkflowRunsStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._listWorkflowRunsAllStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._listWorkflowRunsByWfStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._saveAgentRunStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._getAgentRunStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._listAgentRunsAllStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._listAgentRunsByStatusStmt = null;
    /** @type {import('node:sqlite').StatementSync | null} */
    this._pruneAgentRunsStmt = null;
    /** @type {Array<{ auditArgs: Array<string | number | null>, rollupArgs: Array<string | number> }>} */
    this._pendingBatch = [];
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._batchTimer = null;
    this._batchFlushMs = 50;
    this._batchMaxSize = 50;
    this._initSchema();
  }

  /**
   * Whether SQLite FTS5 full-text indexing is active on this database.
   *
   * @returns {boolean}
   */
  get ftsEnabled() {
    return this._ftsEnabled;
  }

  _initSchema() {
    this._db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16384;
      CREATE TABLE IF NOT EXISTS audit_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        service TEXT NOT NULL DEFAULT 'gateway',
        client_ip TEXT NOT NULL DEFAULT '',
        http_method TEXT NOT NULL DEFAULT 'POST',
        transport TEXT NOT NULL DEFAULT 'mcp',
        path TEXT NOT NULL DEFAULT '',
        rpc_method TEXT,
        tool_name TEXT,
        args_summary TEXT,
        args_payload TEXT,
        status_code INTEGER NOT NULL DEFAULT 200,
        duration_ms REAL NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL DEFAULT 'allowed',
        note TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_entries (timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_service_ts ON audit_entries (service, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_svc_tool ON audit_entries (service, tool_name);
      CREATE INDEX IF NOT EXISTS idx_audit_tool_ts ON audit_entries (tool_name, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_outcome ON audit_entries (outcome, status_code);

      CREATE TABLE IF NOT EXISTS telemetry_rollups (
        bucket TEXT NOT NULL,
        service TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        total_ms REAL NOT NULL DEFAULT 0,
        max_ms REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (bucket, service)
      );

      CREATE TABLE IF NOT EXISTS workflow_runs (
        run_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        workflow_name TEXT NOT NULL,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms REAL NOT NULL DEFAULT 0,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_started ON workflow_runs (started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_wf ON workflow_runs (workflow_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS webhook_replays (
        replay_key TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_replays_expires ON webhook_replays (expires_at);

      CREATE TABLE IF NOT EXISTS inbound_webhook_events (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        event_type TEXT NOT NULL DEFAULT '',
        headers_json TEXT NOT NULL DEFAULT '{}',
        payload_json TEXT NOT NULL DEFAULT '',
        signature_valid INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        received_at INTEGER NOT NULL,
        processed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_inbound_wh_conn_status_time
        ON inbound_webhook_events (connection_id, status, received_at DESC);

      CREATE TABLE IF NOT EXISTS agent_runs (
        run_id TEXT PRIMARY KEY,
        profile TEXT NOT NULL,
        adapter TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_runs_started ON agent_runs (started_at DESC);
    `);

    const cols = /** @type {Array<{ name: string }>} */ (this._db.prepare('PRAGMA table_info(audit_entries)').all());
    if (!cols.some((c) => c.name === 'args_payload')) {
      this._db.exec('ALTER TABLE audit_entries ADD COLUMN args_payload TEXT');
    }

    this._initFts();

    try {
      this._db.exec('PRAGMA mmap_size = 67108864;');
    } catch {
      // Ignore on restricted filesystems.
    }

    this._getRecentStmt = this._db.prepare(
      `SELECT id, timestamp, service, client_ip AS clientIp, http_method AS httpMethod,
              transport, path, rpc_method AS rpcMethod, tool_name AS toolName,
              args_summary AS argsSummary, args_payload AS argsPayload,
              status_code AS statusCode, duration_ms AS durationMs, outcome, note
       FROM audit_entries
       ORDER BY id DESC
       LIMIT ?`
    );
    this._pruneAuditStmt = this._db.prepare('DELETE FROM audit_entries WHERE timestamp < ?');
    this._pruneRollupStmt = this._db.prepare('DELETE FROM telemetry_rollups WHERE bucket < ?');
    this._saveWorkflowRunStmt = this._db.prepare(
      `INSERT OR REPLACE INTO workflow_runs (
        run_id, workflow_id, workflow_name, trigger, status, started_at, finished_at, duration_ms, record_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this._pruneWorkflowRunsStmt = this._db.prepare(
      `DELETE FROM workflow_runs
       WHERE run_id NOT IN (
         SELECT run_id FROM workflow_runs ORDER BY started_at DESC LIMIT ?
       )`
    );
    this._listWorkflowRunsAllStmt = this._db.prepare(
      'SELECT record_json FROM workflow_runs ORDER BY started_at DESC LIMIT ?'
    );
    this._listWorkflowRunsByWfStmt = this._db.prepare(
      'SELECT record_json FROM workflow_runs WHERE workflow_id = ? ORDER BY started_at DESC LIMIT ?'
    );
    this._saveAgentRunStmt = this._db.prepare(
      `INSERT OR REPLACE INTO agent_runs (
        run_id, profile, adapter, status, started_at, finished_at, record_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    this._getAgentRunStmt = this._db.prepare('SELECT record_json FROM agent_runs WHERE run_id = ?');
    this._listAgentRunsAllStmt = this._db.prepare(
      'SELECT record_json FROM agent_runs ORDER BY started_at DESC LIMIT ?'
    );
    this._listAgentRunsByStatusStmt = this._db.prepare(
      'SELECT record_json FROM agent_runs WHERE status = ? ORDER BY started_at DESC LIMIT ?'
    );
    this._pruneAgentRunsStmt = this._db.prepare(
      `DELETE FROM agent_runs
       WHERE run_id NOT IN (
         SELECT run_id FROM agent_runs ORDER BY started_at DESC LIMIT ?
       )`
    );

    this._insertAuditStmt = this._db.prepare(`
      INSERT INTO audit_entries (
        timestamp, service, client_ip, http_method, transport, path,
        rpc_method, tool_name, args_summary, args_payload, status_code, duration_ms, outcome, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this._upsertTelemetryStmt = this._db.prepare(`
      INSERT INTO telemetry_rollups (bucket, service, calls, errors, total_ms, max_ms)
      VALUES (?, ?, 1, ?, ?, ?)
      ON CONFLICT(bucket, service) DO UPDATE SET
        calls = telemetry_rollups.calls + 1,
        errors = telemetry_rollups.errors + excluded.errors,
        total_ms = telemetry_rollups.total_ms + excluded.total_ms,
        max_ms = MAX(telemetry_rollups.max_ms, excluded.max_ms)
    `);

    this._hasWebhookReplayStmt = this._db.prepare(
      'SELECT 1 FROM webhook_replays WHERE replay_key = ? AND expires_at > ? LIMIT 1'
    );
    this._recordWebhookReplayStmt = this._db.prepare(`
      INSERT INTO webhook_replays (replay_key, expires_at)
      VALUES (?, ?)
      ON CONFLICT(replay_key) DO UPDATE SET
        expires_at = excluded.expires_at
      WHERE webhook_replays.expires_at <= ?
    `);
    this._pruneWebhookReplaysStmt = this._db.prepare('DELETE FROM webhook_replays WHERE expires_at <= ?');
    this._insertInboundWhStmt = this._db.prepare(`
      INSERT INTO inbound_webhook_events (
        id, connection_id, event_type, headers_json, payload_json,
        signature_valid, status, attempts, last_error, received_at, processed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this._getInboundWhStmt = this._db.prepare('SELECT * FROM inbound_webhook_events WHERE id = ? LIMIT 1');
    this._updateInboundWhStmt = this._db.prepare(`
      UPDATE inbound_webhook_events
      SET status = ?, attempts = ?, last_error = ?, processed_at = ?
      WHERE id = ?
    `);
    this._pruneInboundWhOldStmt = this._db.prepare('DELETE FROM inbound_webhook_events WHERE received_at < ?');
    this._pruneInboundWhExcessStmt = this._db.prepare(`
      DELETE FROM inbound_webhook_events
      WHERE id NOT IN (
        SELECT id FROM inbound_webhook_events ORDER BY received_at DESC LIMIT ?
      )
    `);
  }

  /**
   * Initializes the optional SQLite FTS5 virtual table and sync triggers.
   * Falls back cleanly to `LIKE` on Node 22.13–22.15 where `node:sqlite` lacks FTS5.
   */
  _initFts() {
    if (this._disableFts) {
      this._ftsEnabled = false;
      return;
    }
    try {
      const existing = this._db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_entries_fts'")
        .get();
      this._db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS audit_entries_fts USING fts5(
          tool_name,
          args_summary,
          args_payload,
          note,
          path,
          content='audit_entries',
          content_rowid='id',
          tokenize='unicode61'
        );
        CREATE TRIGGER IF NOT EXISTS audit_entries_ai AFTER INSERT ON audit_entries BEGIN
          INSERT INTO audit_entries_fts(rowid, tool_name, args_summary, args_payload, note, path)
          VALUES (new.id, new.tool_name, new.args_summary, new.args_payload, new.note, new.path);
        END;
        CREATE TRIGGER IF NOT EXISTS audit_entries_ad AFTER DELETE ON audit_entries BEGIN
          INSERT INTO audit_entries_fts(audit_entries_fts, rowid, tool_name, args_summary, args_payload, note, path)
          VALUES ('delete', old.id, old.tool_name, old.args_summary, old.args_payload, old.note, old.path);
        END;
        CREATE TRIGGER IF NOT EXISTS audit_entries_au AFTER UPDATE ON audit_entries BEGIN
          INSERT INTO audit_entries_fts(audit_entries_fts, rowid, tool_name, args_summary, args_payload, note, path)
          VALUES ('delete', old.id, old.tool_name, old.args_summary, old.args_payload, old.note, old.path);
          INSERT INTO audit_entries_fts(rowid, tool_name, args_summary, args_payload, note, path)
          VALUES (new.id, new.tool_name, new.args_summary, new.args_payload, new.note, new.path);
        END;
      `);
      if (!existing) {
        const countRow = /** @type {{ cnt: number }} */ (
          this._db.prepare('SELECT COUNT(*) AS cnt FROM audit_entries').get()
        );
        if (Number(countRow?.cnt ?? 0) > 0) {
          this._db.exec("INSERT INTO audit_entries_fts(audit_entries_fts) VALUES('rebuild');");
        }
      }
      this._ftsEnabled = true;
    } catch {
      this._ftsEnabled = false;
    }
  }

  /**
   * Inserts a redacted `AuditEntry` and updates hourly telemetry rollups.
   *
   * @param {import('./audit-log.js').AuditEntry & { service?: string }} entry
   */
  insert(entry) {
    const timestamp = String(entry.timestamp || new Date().toISOString());
    const service = String(entry.service || inferService(entry.toolName, entry.path));
    const statusCode = Number(entry.statusCode ?? 200);
    const durationMs = Number(entry.durationMs ?? 0);
    const outcome = String(entry.outcome || 'allowed');

    const bucket = timestamp.slice(0, 13) + ':00:00Z';
    const isErr =
      statusCode >= 400 ||
      outcome === 'policy_blocked' ||
      outcome === 'approval_denied' ||
      outcome === 'denied' ||
      outcome === 'rate_limited' ||
      outcome === 'error'
        ? 1
        : 0;

    this._pendingBatch.push({
      auditArgs: [
        timestamp,
        service,
        String(entry.clientIp || ''),
        String(entry.httpMethod || 'POST'),
        String(entry.transport || 'mcp'),
        String(entry.path || ''),
        entry.rpcMethod ?? null,
        entry.toolName ?? null,
        entry.argsSummary ?? null,
        entry.argsPayload ?? null,
        statusCode,
        durationMs,
        outcome,
        entry.note ?? null,
      ],
      rollupArgs: [bucket, service, isErr, durationMs, durationMs],
    });

    if (this._pendingBatch.length >= this._batchMaxSize) {
      this.flush();
    } else if (!this._batchTimer) {
      this._batchTimer = setTimeout(() => {
        this._batchTimer = null;
        try {
          this.flush();
        } catch {
          // Ignore flush errors on closed DB.
        }
      }, this._batchFlushMs);
      this._batchTimer.unref?.();
    }
  }

  /**
   * Flushes any queued audit inserts atomically inside a single SQLite transaction.
   */
  flush() {
    if (this._batchTimer) {
      clearTimeout(this._batchTimer);
      this._batchTimer = null;
    }
    if (this._pendingBatch.length === 0) return;
    const batch = this._pendingBatch.splice(0, this._pendingBatch.length);
    this._db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < batch.length; i += 1) {
        const item = batch[i];
        this._insertAuditStmt?.run(...item.auditArgs);
        this._upsertTelemetryStmt?.run(...item.rollupArgs);
      }
      this._db.exec('COMMIT');
    } catch (err) {
      try {
        this._db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }

  /**
   * Returns the most recent `limit` audit entries in chronological order (oldest first).
   *
   * @param {number} [limit]
   * @returns {Array<import('./audit-log.js').AuditEntry & { service: string }>}
   */
  getRecent(limit = 500) {
    this.flush();
    const safeLimit = clampInt(limit, 1, 5000, 500);
    const rows = /** @type {Array<Record<string, unknown>>} */ (this._getRecentStmt?.all(safeLimit) ?? []);
    return rows.reverse().map((r) => ({
      id: Number(r.id),
      timestamp: String(r.timestamp),
      service: String(r.service),
      clientIp: String(r.clientIp || ''),
      httpMethod: String(r.httpMethod || 'POST'),
      transport: /** @type {'mcp' | 'sse' | 'messages' | 'rest'} */ (String(r.transport || 'mcp')),
      path: String(r.path || ''),
      rpcMethod: r.rpcMethod === null || r.rpcMethod === undefined ? null : String(r.rpcMethod),
      toolName: r.toolName === null || r.toolName === undefined ? null : String(r.toolName),
      argsSummary: r.argsSummary === null || r.argsSummary === undefined ? null : String(r.argsSummary),
      argsPayload: r.argsPayload === null || r.argsPayload === undefined ? null : String(r.argsPayload),
      statusCode: Number(r.statusCode ?? 200),
      durationMs: Number(r.durationMs ?? 0),
      outcome: /** @type {import('./audit-log.js').AuditOutcome} */ (String(r.outcome || 'allowed')),
      note: r.note === null || r.note === undefined ? null : String(r.note),
    }));
  }
  /**
   * Queries audit entries with optional faceted filters.
   *
   * @param {AuditQueryFilter} [filter]
   * @returns {{ entries: Array<import('./audit-log.js').AuditEntry & { service: string }>, total: number }}
   */
  query(filter = {}) {
    this.flush();
    /** @type {string[]} */
    const clauses = [];
    /** @type {Array<string | number>} */
    const params = [];

    if (filter.service && filter.service !== 'all') {
      clauses.push('service = ?');
      params.push(filter.service);
    }
    if (filter.tool) {
      const escapedTool = String(filter.tool)
        .slice(0, 200)
        .replace(/[\\%_]/g, '\\$&');
      clauses.push("tool_name LIKE ? ESCAPE '\\'");
      params.push(`%${escapedTool}%`);
    }
    if (filter.outcome && filter.outcome !== 'all') {
      clauses.push('outcome = ?');
      params.push(filter.outcome);
    }
    if (filter.status) {
      const code = Number(filter.status);
      if (Number.isInteger(code)) {
        clauses.push('status_code = ?');
        params.push(code);
      } else if (filter.status === 'error') {
        clauses.push(
          "(status_code >= 400 OR outcome IN ('policy_blocked', 'approval_denied', 'denied', 'rate_limited', 'error'))"
        );
      } else if (filter.status === 'ok') {
        clauses.push("status_code < 400 AND outcome = 'allowed'");
      }
    }
    if (filter.from) {
      clauses.push('timestamp >= ?');
      params.push(filter.from);
    }
    if (filter.to) {
      clauses.push('timestamp <= ?');
      params.push(filter.to);
    }
    if (filter.q) {
      const ftsQuery = this._ftsEnabled ? buildFtsMatchQuery(filter.q) : null;
      if (ftsQuery) {
        clauses.push('id IN (SELECT rowid FROM audit_entries_fts WHERE audit_entries_fts MATCH ?)');
        params.push(ftsQuery);
      } else {
        // Cap search term length and escape SQLite LIKE wildcards to keep args_payload scans bounded.
        const escaped = String(filter.q)
          .slice(0, 200)
          .replace(/[\\%_]/g, '\\$&');
        clauses.push(
          "(tool_name LIKE ? ESCAPE '\\' OR args_summary LIKE ? ESCAPE '\\' OR args_payload LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\')"
        );
        const like = `%${escaped}%`;
        params.push(like, like, like, like, like);
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = clampInt(filter.limit, 1, 500, 100);
    const offset = clampInt(filter.offset, 0, Number.MAX_SAFE_INTEGER, 0);

    const countRow = /** @type {{ cnt: number }} */ (
      this._db.prepare(`SELECT COUNT(*) AS cnt FROM audit_entries ${where}`).get(...params)
    );
    const rows = /** @type {Array<Record<string, unknown>>} */ (
      this._db
        .prepare(
          `SELECT id, timestamp, service, client_ip AS clientIp, http_method AS httpMethod,
                  transport, path, rpc_method AS rpcMethod, tool_name AS toolName,
                  args_summary AS argsSummary, args_payload AS argsPayload, status_code AS statusCode,
                  duration_ms AS durationMs, outcome, note
           FROM audit_entries ${where}
           ORDER BY id DESC
           LIMIT ? OFFSET ?`
        )
        .all(...params, limit, offset)
    );
    return {
      entries: /** @type {Array<import('./audit-log.js').AuditEntry & { service: string }>} */ (rows),
      total: Number(countRow?.cnt ?? 0),
    };
  }

  /**
   * Returns hourly telemetry rollups for the last `hours` hours.
   *
   * @param {number} [hours]
   * @param {string} [service]
   * @returns {TelemetryRollupRow[]}
   */
  queryTelemetryHistory(hours = 24, service) {
    this.flush();
    const safeHours = Number.isFinite(hours) ? Math.max(1, hours) : 24;
    const cutoff = new Date(Date.now() - safeHours * 3_600_000).toISOString().slice(0, 13) + ':00:00Z';
    const clauses = ['bucket >= ?'];
    /** @type {Array<string | number>} */
    const params = [cutoff];
    if (service && service !== 'all') {
      clauses.push('service = ?');
      params.push(service);
    }
    const rows = /** @type {Array<Record<string, unknown>>} */ (
      this._db
        .prepare(
          `SELECT bucket, service, calls, errors,
                  CASE WHEN calls > 0 THEN ROUND(total_ms / calls, 2) ELSE 0 END AS avgMs,
                  ROUND(max_ms, 2) AS maxMs
           FROM telemetry_rollups
           WHERE ${clauses.join(' AND ')}
           ORDER BY bucket ASC`
        )
        .all(...params)
    );
    return rows.map((r) => ({
      bucket: String(r.bucket),
      service: String(r.service),
      calls: Number(r.calls),
      errors: Number(r.errors),
      avgMs: Number(r.avgMs),
      maxMs: Number(r.maxMs),
    }));
  }

  /**
   * Returns per-tool telemetry aggregates (calls, error rate, avg/p95/max latency, and average payload size)
   * over the requested time window.
   *
   * @param {{ hours?: number, service?: string, limit?: number }} [options]
   * @returns {ToolTelemetryResult}
   */
  queryToolTelemetry(options = {}) {
    this.flush();
    const rawHours = Number(options.hours ?? 24);
    const hours = Number.isFinite(rawHours) ? Math.min(720, Math.max(1, rawHours)) : 24;
    const limit = clampInt(options.limit, 1, 100, 15);
    const service = options.service && options.service !== 'all' ? String(options.service) : undefined;
    const cutoff = new Date(Date.now() - hours * 3_600_000).toISOString();

    const clauses = ['timestamp >= ?', 'tool_name IS NOT NULL', "tool_name != ''"];
    /** @type {Array<string | number>} */
    const params = [cutoff];
    if (service) {
      clauses.push('service = ?');
      params.push(service);
    }
    const where = clauses.join(' AND ');
    const errExpr =
      "CASE WHEN status_code >= 400 OR outcome IN ('policy_blocked', 'approval_denied', 'denied', 'rate_limited', 'error') THEN 1 ELSE 0 END";

    const totalsRow = /** @type {{ totalCalls: number, totalErrors: number } | undefined} */ (
      this._db
        .prepare(
          `SELECT COUNT(*) AS totalCalls, COALESCE(SUM(${errExpr}), 0) AS totalErrors
           FROM audit_entries
           WHERE ${where}`
        )
        .get(...params)
    );

    const rows = /** @type {Array<Record<string, unknown>>} */ (
      this._db
        .prepare(
          `SELECT service,
                  tool_name AS toolName,
                  COUNT(*) AS calls,
                  COALESCE(SUM(${errExpr}), 0) AS errors,
                  ROUND(AVG(duration_ms), 2) AS avgMs,
                  ROUND(MAX(duration_ms), 2) AS maxMs,
                  ROUND(AVG(COALESCE(LENGTH(args_payload), LENGTH(args_summary), 0)), 0) AS avgPayloadBytes
           FROM audit_entries
           WHERE ${where}
           GROUP BY service, tool_name
           ORDER BY calls DESC, avgMs DESC
           LIMIT ?`
        )
        .all(...params, limit)
    );

    /** @type {Map<string, number[]>} */
    const dursByTool = new Map();
    if (rows.length > 0) {
      const windowRows = /** @type {Array<{ service: string, toolName: string, durationMs: number }>} */ (
        this._db
          .prepare(
            `SELECT service, toolName, durationMs
             FROM (
               SELECT service,
                      tool_name AS toolName,
                      duration_ms AS durationMs,
                      ROW_NUMBER() OVER (PARTITION BY service, tool_name ORDER BY id DESC) AS rn
               FROM audit_entries
               WHERE ${where}
             )
             WHERE rn <= 200`
          )
          .all(...params)
      );
      for (let i = 0; i < windowRows.length; i += 1) {
        const wr = windowRows[i];
        const key = `${wr.service}\0${wr.toolName}`;
        let list = dursByTool.get(key);
        if (!list) {
          list = [];
          dursByTool.set(key, list);
        }
        list.push(Number(wr.durationMs ?? 0));
      }
    }

    /** @type {ToolTelemetryRow[]} */
    const tools = rows.map((r) => {
      const svc = String(r.service);
      const toolName = String(r.toolName);
      const calls = Number(r.calls ?? 0);
      const errors = Number(r.errors ?? 0);
      const durs = (dursByTool.get(`${svc}\0${toolName}`) ?? []).sort((a, b) => a - b);
      const p95Idx = durs.length > 0 ? Math.min(durs.length - 1, Math.floor(0.95 * (durs.length - 1))) : 0;
      const p95Ms = durs.length > 0 ? Math.round(durs[p95Idx] * 100) / 100 : 0;
      const errorRate = calls > 0 ? Math.round((errors / calls) * 1000) / 10 : 0;
      return {
        service: svc,
        toolName,
        calls,
        errors,
        errorRate,
        avgMs: Number(r.avgMs ?? 0),
        p95Ms,
        maxMs: Number(r.maxMs ?? 0),
        avgPayloadBytes: Number(r.avgPayloadBytes ?? 0),
      };
    });

    return {
      hours,
      totalCalls: Number(totalsRow?.totalCalls ?? 0),
      totalErrors: Number(totalsRow?.totalErrors ?? 0),
      tools,
    };
  }

  /**
   * Prunes audit entries older than `retentionDays`.
   *
   * @param {number} retentionDays
   */
  prune(retentionDays) {
    this.flush();
    const safeDays = Number.isFinite(retentionDays) ? Math.max(1, retentionDays) : 1;
    const cutoff = new Date(Date.now() - safeDays * 86_400_000).toISOString();
    this._pruneAuditStmt?.run(cutoff);
    this._pruneRollupStmt?.run(cutoff.slice(0, 13) + ':00:00Z');
  }

  /** Clears all rows from the SQLite audit store. */
  clear() {
    this.flush();
    this._db.exec(
      'DELETE FROM audit_entries; DELETE FROM telemetry_rollups; DELETE FROM workflow_runs; DELETE FROM agent_runs;'
    );
  }

  /**
   * Saves a redacted subagent run record and prunes older runs beyond `maxRows`.
   *
   * @param {Record<string, any>} record
   * @param {number} [maxRows]
   */
  saveAgentRun(record, maxRows = 200) {
    const scrubbed = scrubSecretsDeep(record, null, { redactInline: true });
    const runId = String(record.runId ?? record.run_id ?? '');
    const startedAt = String(record.startedAt ?? record.started_at ?? new Date().toISOString());
    const finishedAtRaw = record.finishedAt ?? record.finished_at ?? null;
    this._saveAgentRunStmt?.run(
      runId,
      String(record.profile ?? ''),
      String(record.adapter ?? ''),
      String(record.status ?? 'queued'),
      startedAt,
      finishedAtRaw ? String(finishedAtRaw) : null,
      JSON.stringify(scrubbed)
    );
    const keep = clampInt(maxRows, 10, 1000, 200);
    this._pruneAgentRunsStmt?.run(keep);
  }

  /**
   * Fetches a single stored subagent run record by `runId`, or `null` if absent.
   *
   * @param {string} runId
   * @returns {Record<string, any> | null}
   */
  getAgentRun(runId) {
    const row = /** @type {{ record_json: string } | undefined} */ (this._getAgentRunStmt?.get(String(runId)));
    if (!row?.record_json) return null;
    try {
      return JSON.parse(row.record_json);
    } catch {
      return null;
    }
  }

  /**
   * Lists stored subagent run records newest-first.
   *
   * @param {{ limit?: number, status?: string }} [opts]
   * @returns {Array<Record<string, any>>}
   */
  listAgentRuns(opts = {}) {
    const limit = clampInt(opts.limit, 1, 200, 50);
    const rows = opts.status
      ? /** @type {Array<{ record_json: string }>} */ (
          this._listAgentRunsByStatusStmt?.all(String(opts.status), limit) ?? []
        )
      : /** @type {Array<{ record_json: string }>} */ (this._listAgentRunsAllStmt?.all(limit) ?? []);
    /** @type {Array<Record<string, any>>} */
    const out = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.record_json));
      } catch {
        // skip corrupt row
      }
    }
    return out;
  }

  /**
   * Saves a redacted workflow run record and prunes older runs beyond `maxRows`.
   *
   * @param {import('../local-automation/schema.js').WorkflowRunRecord} record
   * @param {number} [maxRows]
   */
  saveWorkflowRun(record, maxRows = 200) {
    const scrubbed = scrubSecretsDeep(record, null, { redactInline: true });
    this._saveWorkflowRunStmt?.run(
      String(record.runId),
      String(record.workflowId),
      String(record.workflowName),
      String(record.trigger),
      String(record.status),
      String(record.startedAt),
      record.finishedAt ? String(record.finishedAt) : null,
      Number(record.durationMs ?? 0),
      JSON.stringify(scrubbed)
    );
    const keep = clampInt(maxRows, 10, 1000, 200);
    this._pruneWorkflowRunsStmt?.run(keep);
  }

  /**
   * Lists stored workflow run records newest-first.
   *
   * @param {{ workflowId?: string, limit?: number }} [opts]
   * @returns {import('../local-automation/schema.js').WorkflowRunRecord[]}
   */
  listWorkflowRuns(opts = {}) {
    const limit = clampInt(opts.limit, 1, 200, 50);
    const rows = opts.workflowId
      ? /** @type {Array<{ record_json: string }>} */ (
          this._listWorkflowRunsByWfStmt?.all(opts.workflowId, limit) ?? []
        )
      : /** @type {Array<{ record_json: string }>} */ (this._listWorkflowRunsAllStmt?.all(limit) ?? []);
    /** @type {import('../local-automation/schema.js').WorkflowRunRecord[]} */
    const out = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.record_json));
      } catch {
        // skip corrupt row
      }
    }
    return out;
  }

  /**
   * Checks whether an unexpired webhook replay key is already recorded.
   *
   * @param {string} key
   * @param {number} [nowMs]
   * @returns {boolean}
   */
  hasWebhookReplay(key, nowMs = Date.now()) {
    const safeKey = String(key ?? '');
    if (!safeKey) return false;
    const safeNow = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    return Boolean(this._hasWebhookReplayStmt?.get(safeKey, safeNow));
  }

  /**
   * Atomically records a webhook replay key if absent or already expired.
   * Returns `true` when newly recorded, or `false` if an unexpired entry already exists (replay).
   *
   * @param {string} key
   * @param {number} expiresAtMs
   * @param {number} [nowMs]
   * @returns {boolean}
   */
  recordWebhookReplay(key, expiresAtMs, nowMs = Date.now()) {
    const safeKey = String(key ?? '');
    if (!safeKey) return false;
    const safeNow = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    const safeExpiresAt = Number.isFinite(expiresAtMs) ? Math.floor(expiresAtMs) : safeNow;
    if (safeExpiresAt <= safeNow) return false;
    const res = this._recordWebhookReplayStmt?.run(safeKey, safeExpiresAt, safeNow);
    return Number(res?.changes ?? 0) > 0;
  }

  /**
   * Deletes expired webhook replay keys from persistent storage.
   *
   * @param {number} [nowMs]
   * @returns {number} Count of pruned replay rows.
   */
  pruneWebhookReplays(nowMs = Date.now()) {
    const safeNow = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    const res = this._pruneWebhookReplaysStmt?.run(safeNow);
    return Number(res?.changes ?? 0);
  }

  /**
   * Computes tool latency percentiles (`p50`, `p95`, `p99`, `avg`, `max`) over recent audit entries.
   *
   * @param {{ service?: string, sinceIso?: string, limit?: number }} [opts]
   * @returns {{ count: number, p50: number, p95: number, p99: number, avg: number, max: number }}
   */
  getLatencyPercentiles(opts = {}) {
    this.flush();
    if (!this._db) return { count: 0, p50: 0, p95: 0, p99: 0, avg: 0, max: 0 };
    /** @type {string[]} */
    const where = ['duration_ms >= 0'];
    /** @type {Array<string | number>} */
    const params = [];
    if (opts.service) {
      where.push('service = ?');
      params.push(String(opts.service));
    }
    if (opts.sinceIso) {
      where.push('timestamp >= ?');
      params.push(String(opts.sinceIso));
    }
    const limit = clampInt(opts.limit, 1, 50_000, 5000);
    params.push(limit);
    const rows = /** @type {Array<{ duration_ms: number }>} */ (
      this._db
        .prepare(`SELECT duration_ms FROM audit_entries WHERE ${where.join(' AND ')} ORDER BY timestamp DESC LIMIT ?`)
        .all(...params)
    );
    if (rows.length === 0) return { count: 0, p50: 0, p95: 0, p99: 0, avg: 0, max: 0 };
    const values = rows.map((r) => Number(r.duration_ms || 0)).sort((a, b) => a - b);
    const sum = values.reduce((acc, v) => acc + v, 0);
    const pick = (/** @type {number} */ pct) => {
      const idx = Math.min(values.length - 1, Math.max(0, Math.ceil((pct / 100) * values.length) - 1));
      return Math.round(values[idx] * 100) / 100;
    };
    return {
      count: values.length,
      p50: pick(50),
      p95: pick(95),
      p99: pick(99),
      avg: Math.round((sum / values.length) * 100) / 100,
      max: Math.round(values[values.length - 1] * 100) / 100,
    };
  }

  /**
   * Persists an inbound connector webhook event into SQLite.
   *
   * @param {{
   *   id: string,
   *   connectionId: string,
   *   eventType?: string,
   *   headersJson: string,
   *   payloadJson: string,
   *   signatureValid?: boolean,
   *   status?: string,
   *   attempts?: number,
   *   lastError?: string | null,
   *   receivedAtMs: number,
   *   processedAtMs?: number | null,
   * }} row
   */
  insertInboundWebhookEvent(row) {
    this._insertInboundWhStmt?.run(
      String(row.id),
      String(row.connectionId),
      String(row.eventType ?? ''),
      String(row.headersJson ?? '{}'),
      String(row.payloadJson ?? ''),
      row.signatureValid === false ? 0 : 1,
      String(row.status ?? 'pending'),
      Math.max(0, Math.floor(Number(row.attempts) || 0)),
      row.lastError ? String(row.lastError).slice(0, 1000) : null,
      Math.floor(Number(row.receivedAtMs) || Date.now()),
      row.processedAtMs !== null && row.processedAtMs !== undefined && Number.isFinite(Number(row.processedAtMs))
        ? Math.floor(Number(row.processedAtMs))
        : null
    );
  }

  /**
   * Retrieves a single persisted inbound connector webhook event by id.
   *
   * @param {string} id
   * @returns {Record<string, unknown> | null}
   */
  getInboundWebhookEvent(id) {
    const safeId = String(id ?? '').trim();
    if (!safeId) return null;
    const row = /** @type {Record<string, unknown> | undefined} */ (this._getInboundWhStmt?.get(safeId));
    return row ?? null;
  }

  /**
   * Queries persisted inbound connector webhook events with optional filters.
   *
   * @param {{
   *   connectionId?: string,
   *   status?: string,
   *   eventType?: string,
   *   sinceMs?: number,
   *   limit?: number,
   * }} [opts]
   * @returns {Array<Record<string, unknown>>}
   */
  listInboundWebhookEvents(opts = {}) {
    /** @type {string[]} */
    const where = [];
    /** @type {Array<string | number>} */
    const params = [];
    if (typeof opts.connectionId === 'string' && opts.connectionId.trim()) {
      where.push('connection_id = ?');
      params.push(opts.connectionId.trim());
    }
    if (typeof opts.status === 'string' && opts.status.trim()) {
      where.push('status = ?');
      params.push(opts.status.trim());
    }
    if (typeof opts.eventType === 'string' && opts.eventType.trim()) {
      where.push('event_type = ?');
      params.push(opts.eventType.trim());
    }
    if (opts.sinceMs !== null && opts.sinceMs !== undefined && Number.isFinite(Number(opts.sinceMs))) {
      where.push('received_at >= ?');
      params.push(Math.floor(Number(opts.sinceMs)));
    }
    const limit = clampInt(opts.limit, 1, 500, 50);
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    params.push(limit);
    return /** @type {Array<Record<string, unknown>>} */ (
      this._db
        .prepare(`SELECT * FROM inbound_webhook_events ${clause} ORDER BY received_at DESC LIMIT ?`)
        .all(...params)
    );
  }

  /**
   * Updates status, attempts, last_error, and processed_at for an inbound webhook event.
   *
   * @param {string} id
   * @param {{ status: string, attempts: number, lastError?: string | null, processedAtMs?: number | null }} patch
   * @returns {boolean}
   */
  updateInboundWebhookEventStatus(id, patch) {
    const safeId = String(id ?? '').trim();
    if (!safeId) return false;
    const res = this._updateInboundWhStmt?.run(
      String(patch.status),
      Math.max(0, Math.floor(Number(patch.attempts) || 0)),
      patch.lastError ? String(patch.lastError).slice(0, 1000) : null,
      patch.processedAtMs !== null && patch.processedAtMs !== undefined && Number.isFinite(Number(patch.processedAtMs))
        ? Math.floor(Number(patch.processedAtMs))
        : null,
      safeId
    );
    return Number(res?.changes ?? 0) > 0;
  }

  /**
   * Prunes old or excess inbound webhook events (retention: 14 days & latest 2,000 rows).
   *
   * @param {{ maxRows?: number, retentionDays?: number, nowMs?: number }} [opts]
   * @returns {number}
   */
  pruneInboundWebhookEvents(opts = {}) {
    const maxRows = clampInt(opts.maxRows, 10, 20_000, 2000);
    const retentionDays = clampInt(opts.retentionDays, 1, 365, 14);
    const nowMs = Number.isFinite(Number(opts.nowMs)) ? Math.floor(Number(opts.nowMs)) : Date.now();
    const cutoff = nowMs - retentionDays * 86_400_000;
    const r1 = this._pruneInboundWhOldStmt?.run(cutoff);
    const r2 = this._pruneInboundWhExcessStmt?.run(maxRows);
    return Number(r1?.changes ?? 0) + Number(r2?.changes ?? 0);
  }

  /** Closes the SQLite database connection cleanly. */
  close() {
    this.flush();
    try {
      this._db.close();
    } catch {
      // Ignore double-close.
    }
  }
}
