// @ts-check
/**
 * Shared JSON Schema 2020-12 `outputSchema` definitions (no network `$ref`, no unbounded
 * `allOf`/`oneOf`) for services that did not previously declare structured tool outputs.
 */

/** @type {Record<string, Record<string, unknown>>} */
export const SERVICE_OUTPUT_SCHEMAS = {
  // local-ssh
  ssh_list_hosts: {
    type: 'object',
    properties: {
      hosts: { type: 'array', items: { type: 'object' } },
      count: { type: 'integer' },
    },
    required: ['hosts'],
  },
  ssh_exec: {
    type: 'object',
    properties: {
      host: { type: 'string' },
      exitCode: { type: ['integer', 'null'] },
      stdout: { type: 'string' },
      stderr: { type: 'string' },
      truncated: { type: 'boolean' },
      durationMs: { type: 'number' },
    },
    required: ['host', 'stdout', 'stderr'],
  },
  ssh_exec_batch: {
    type: 'object',
    properties: {
      results: { type: 'array', items: { type: 'object' } },
    },
    required: ['results'],
  },
  ssh_read_file: {
    type: 'object',
    properties: {
      host: { type: 'string' },
      remotePath: { type: 'string' },
      content: { type: 'string' },
      truncated: { type: 'boolean' },
    },
    required: ['host', 'remotePath', 'content'],
  },
  ssh_list_dir: {
    type: 'object',
    properties: {
      host: { type: 'string' },
      remotePath: { type: 'string' },
      entries: { type: 'array', items: { type: 'object' } },
    },
    required: ['host', 'remotePath', 'entries'],
  },
  ssh_upload_file: {
    type: 'object',
    properties: {
      host: { type: 'string' },
      remotePath: { type: 'string' },
      bytes: { type: 'integer' },
    },
    required: ['host', 'remotePath'],
  },
  ssh_download_file: {
    type: 'object',
    properties: {
      host: { type: 'string' },
      remotePath: { type: 'string' },
      localPath: { type: 'string' },
      bytes: { type: 'integer' },
    },
    required: ['host', 'remotePath', 'localPath'],
  },

  // local-db
  db_list_connections: {
    type: 'object',
    properties: {
      connections: { type: 'array', items: { type: 'object' } },
    },
    required: ['connections'],
  },
  db_test_connection: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      connectionId: { type: 'string' },
      latencyMs: { type: 'number' },
    },
    required: ['ok'],
  },
  db_list_schemas: {
    type: 'object',
    properties: {
      connectionId: { type: 'string' },
      schemas: { type: 'array' },
      tables: { type: 'array' },
    },
  },
  db_describe_table: {
    type: 'object',
    properties: {
      connectionId: { type: 'string' },
      table: { type: 'string' },
      columns: { type: 'array', items: { type: 'object' } },
    },
    required: ['columns'],
  },
  db_query: {
    type: 'object',
    properties: {
      rows: { type: 'array', items: { type: 'object' } },
      rowCount: { type: 'integer' },
      truncated: { type: 'boolean' },
      durationMs: { type: 'number' },
    },
    required: ['rows'],
  },
  db_explain: {
    type: 'object',
    properties: {
      plan: {},
      durationMs: { type: 'number' },
    },
  },
  db_execute: {
    type: 'object',
    properties: {
      changes: { type: 'integer' },
      affectedRows: { type: 'integer' },
      durationMs: { type: 'number' },
    },
  },

  // local-connector
  connections_list: {
    type: 'object',
    properties: {
      connections: { type: 'array', items: { type: 'object' } },
    },
    required: ['connections'],
  },
  connection_test: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      status: { type: 'integer' },
      latencyMs: { type: 'number' },
    },
    required: ['ok'],
  },
  connection_call_api: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      status: { type: 'integer' },
      headers: { type: 'object' },
      body: {},
    },
    required: ['status'],
  },
  connection_graphql: {
    type: 'object',
    properties: {
      status: { type: 'integer' },
      data: {},
      errors: { type: 'array' },
    },
  },
  connector_mcp_list: {
    type: 'object',
    properties: {
      servers: { type: 'array', items: { type: 'object' } },
    },
    required: ['servers'],
  },
  connector_mcp_call: {
    type: 'object',
    properties: {
      content: { type: 'array' },
      isError: { type: 'boolean' },
    },
  },

  // local-automation
  automation_workflow_list: {
    type: 'object',
    properties: {
      workflows: { type: 'array', items: { type: 'object' } },
    },
    required: ['workflows'],
  },
  automation_workflow_dry_run: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      workflowId: { type: 'string' },
      steps: { type: 'array', items: { type: 'object' } },
    },
    required: ['workflowId'],
  },
  automation_workflow_run: {
    type: 'object',
    properties: {
      runId: { type: 'string' },
      workflowId: { type: 'string' },
      status: { type: 'string' },
      durationMs: { type: 'number' },
    },
    required: ['runId', 'workflowId', 'status'],
  },
  automation_workflow_history: {
    type: 'object',
    properties: {
      runs: { type: 'array', items: { type: 'object' } },
    },
    required: ['runs'],
  },
  automation_schedule_list: {
    type: 'object',
    properties: {
      schedules: { type: 'array', items: { type: 'object' } },
    },
    required: ['schedules'],
  },

  // local-browser
  browser_inspect_page: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      title: { type: 'string' },
      snapshot: { type: 'string' },
    },
  },
  browser_extract: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      title: { type: 'string' },
      text: { type: 'string' },
      links: { type: 'array' },
    },
  },
  browser_read_article: {
    type: 'object',
    properties: {
      kind: { type: 'string' },
      url: { type: 'string' },
      title: { type: 'string' },
      format: { type: 'string', enum: ['markdown', 'text'] },
      content: { type: 'string' },
      truncated: { type: 'boolean' },
      totalChars: { type: 'integer' },
    },
    required: ['content', 'format', 'truncated'],
  },
  browser_session_new: {
    type: 'object',
    properties: {
      sessionId: { type: 'string' },
      mode: { type: 'string' },
      isolated: { type: 'boolean' },
      attached: { type: 'boolean' },
      engine: { type: 'string' },
      tabCount: { type: 'integer' },
      createdAt: { type: 'string' },
      lastActiveAt: { type: 'string' },
    },
    required: ['sessionId', 'mode', 'isolated', 'attached', 'tabCount'],
  },
  browser_session_list: {
    type: 'object',
    properties: {
      count: { type: 'integer' },
      sessions: { type: 'array' },
    },
    required: ['count', 'sessions'],
  },
  browser_session_close: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      sessionId: { type: 'string' },
      closed: { type: 'boolean' },
      reason: { type: 'string' },
    },
    required: ['ok', 'sessionId', 'closed'],
  },
  browser_scroll_capture: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      snapshot: { type: 'string' },
    },
  },
  browser_run_task: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      summary: { type: 'string' },
      steps: { type: 'array' },
    },
  },
  // local-desktop co-driving & semantic tools
  desktop_hud: {
    type: 'object',
    properties: {
      state: { type: 'string' },
      supported: { type: 'boolean' },
      platform: { type: 'string' },
      enabled: { type: 'boolean' },
      visible: { type: 'boolean' },
      pausedSecondsRemaining: { type: ['integer', 'null'] },
      escaped: { type: 'boolean' },
    },
    required: ['state', 'supported', 'platform', 'enabled', 'visible', 'escaped'],
  },
  desktop_act_element: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      backend: { type: 'string' },
      action: { type: 'string' },
      elementId: { type: 'string' },
      elementName: { type: 'string' },
      role: { type: 'string' },
      isPassword: { type: 'boolean' },
      valueLength: { type: 'integer' },
      postTree: { type: 'object' },
      postTreeText: { type: 'string' },
    },
    required: ['ok', 'backend', 'action', 'elementId', 'elementName', 'role'],
  },
  desktop_wait: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      waitedMs: { type: 'integer' },
      interrupted: { type: 'boolean' },
      reason: { type: 'string' },
      unchanged: { type: 'boolean' },
      screenshot: { type: 'object' },
    },
    required: ['ok', 'waitedMs', 'interrupted'],
  },
};

/**
 * Looks up a shared JSON Schema 2020-12 `outputSchema` for a tool name.
 *
 * @param {string} toolName
 * @returns {Record<string, unknown> | undefined}
 */
export function getSharedOutputSchema(toolName) {
  return SERVICE_OUTPUT_SCHEMAS[toolName];
}
