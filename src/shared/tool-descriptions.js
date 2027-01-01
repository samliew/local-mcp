// @ts-check

/**
 * Concise, plain layman-language one-sentence descriptions for all tools across all 8 local-mcp services.
 *
 * @type {Record<string, string>}
 */
export const TOOL_LAYMAN_DESCRIPTIONS = {
  // --- Local Automation ---
  automation_app_get_state:
    'Reads the current status of workflows, schedules, and recent runs for the Automation panel.',
  automation_open_panel: 'Opens the interactive Local Automation control panel inside the chat.',
  automation_schedule_list: 'Lists all saved recurring schedules and when they are set to run next.',
  automation_schedule_toggle: 'Turns a recurring automation schedule on or off.',
  automation_workflow_dry_run: 'Previews what a workflow would do without making any real changes.',
  automation_workflow_history: 'Shows past run logs and results for saved workflows.',
  automation_workflow_list: 'Lists all saved multi-step automation workflows.',
  automation_workflow_run: 'Runs a saved automation workflow with the inputs you provide.',

  // --- Local Browser ---
  agent_complete: 'Marks a browser agent task as finished and returns the final result.',
  agent_handoff: 'Pauses a browser task and asks you to step in manually (for example, to sign in or pass a check).',
  browser_app_decide_approval: 'Approves or denies a pending browser action from the Monitor panel.',
  browser_app_get_screenshot: 'Loads a captured screenshot for display inside the Browser Monitor panel.',
  browser_app_get_state: 'Reads live browser status, recent activity, and pending approvals for the Monitor panel.',
  browser_app_set_read_only: 'Switches Browser Read-Only Mode on or off from the Monitor panel.',
  browser_batch_steps: 'Runs several browser actions in a row in a single call to save time.',
  browser_click: 'Clicks a button, link, or other element on the current web page.',
  browser_close: 'Closes the current browser page or session.',
  browser_console_messages: 'Reads messages and errors logged by the web page console.',
  browser_drag: 'Drags one element on the page and drops it onto another.',
  browser_evaluate: 'Runs custom JavaScript code inside the open web page and returns the result.',
  browser_extract: 'Pulls structured text or data fields out of the current web page.',
  browser_file_upload: 'Uploads one or more local files to a file picker on the web page.',
  browser_fill_form: 'Fills in multiple form fields on the page at once.',
  browser_handle_dialog: 'Accepts or dismisses a browser alert, confirm, or prompt popup.',
  browser_hover: 'Moves the mouse cursor over an element without clicking it.',
  browser_inspect_page: 'Summarizes the current page structure, visible text, and interactive controls.',
  browser_install: 'Installs the browser engine needed for Local Browser automation.',
  browser_mouse_click_xy: 'Clicks at exact horizontal and vertical pixel coordinates on the page.',
  browser_mouse_drag_xy: 'Drags the mouse between two exact pixel coordinate points on the page.',
  browser_mouse_move_xy: 'Moves the mouse cursor to exact pixel coordinates on the page.',
  browser_navigate: 'Opens a web address (URL) in the current browser tab.',
  browser_navigate_back: 'Goes back to the previous page in the browser tab history.',
  browser_navigate_forward: 'Goes forward to the next page in the browser tab history.',
  browser_network_requests: 'Lists recent web requests made by the page along with their status codes.',
  browser_open_monitor: 'Opens the live Browser Monitor panel inside the chat.',
  browser_pdf_save: 'Saves the current web page as a PDF file.',
  browser_read_article: 'Extracts the main article from the page as clean Markdown or plain text.',
  browser_press_key: 'Presses a keyboard key or shortcut such as Enter, Escape, or Tab.',
  browser_resize: 'Changes the browser window width and height.',
  browser_run_code: 'Runs a short Playwright script directly against the active browser page.',
  browser_run_task: 'Hands a high-level web task to the built-in browser agent to complete step by step.',
  browser_scroll_capture: 'Scrolls down a page and captures content or screenshots along the way.',
  browser_session_close: 'Closes a named browser session handle and cleans up its isolated state.',
  browser_session_list: 'Lists active explicit browser sessions with mode, tab count, and last active time.',
  browser_session_new: 'Creates a named or UUID browser session handle for isolated parallel workflows.',
  browser_select_option: 'Chooses an option from a dropdown menu on the page.',
  browser_snapshot: 'Captures a clean accessibility outline of the page so the AI can read and target elements.',
  browser_tab_list: 'Lists all open browser tabs with their titles and URLs.',
  browser_tab_select: 'Switches focus to a specific open browser tab.',
  browser_tabs: 'Lists, opens, switches, or closes tabs in the browser.',
  browser_take_screenshot: 'Takes a screenshot image of the current browser page or element.',
  browser_task: 'Runs a guided multi-step task inside the browser.',
  browser_type: 'Types text into an input field or editable box on the page.',
  browser_wait_for: 'Waits until specific text appears, disappears, or a short delay passes.',

  // --- Local Connector ---
  connection_action_list: 'Lists saved API actions available on a configured external connection.',
  connection_action_run: 'Runs a saved API action on a configured external connection.',
  connection_add: 'Adds a new external API, GraphQL, or MCP server connection.',
  connection_batch_call: 'Sends multiple API calls across your connections in a single batch.',
  connection_call_api: 'Makes an HTTP request to an external service using its saved authentication.',
  connection_delete: 'Deletes a saved external connection and its settings.',
  connection_get: 'Shows the configuration details for a single saved connection.',
  connection_graphql: 'Runs a GraphQL query or mutation against a connected service.',
  connection_oauth_start: 'Starts the sign-in flow to authorize an OAuth connection.',
  connection_oauth_status: 'Checks whether an OAuth connection is signed in and valid.',
  connection_paginate: 'Fetches multiple pages of results from a paginated API endpoint automatically.',
  connection_presets_list: 'Lists built-in connection templates for popular services.',
  connection_test: 'Tests whether a saved external connection can be reached and authenticated.',
  connection_toggle: 'Turns a saved external connection on or off.',
  connection_update: 'Updates settings or headers on an existing external connection.',
  connection_webhook_add: 'Saves a named outgoing webhook URL for quick reuse.',
  connection_webhook_send: 'Sends a JSON payload to a saved outgoing webhook.',
  connections_list: 'Lists all configured external API and MCP connections.',
  connector_app_get_state: 'Reads current connections and status for the Local Connector panel.',
  connector_mcp_call: 'Calls a tool hosted on a connected remote MCP server.',
  connector_mcp_inspect: 'Shows the tools and inputs offered by a connected remote MCP server.',
  connector_mcp_list: 'Lists all connected remote MCP servers and their health.',
  connector_mcp_refresh: 'Refreshes the tool list from a connected remote MCP server.',
  connector_open_panel: 'Opens the interactive Local Connector panel inside the chat.',
  connector_run_task: 'Hands a multi-step API or connector goal to the built-in Connector agent.',

  // --- Local DB ---
  db_app_get_state: 'Reads saved database connections and status for the Local DB panel.',
  db_describe_table: 'Shows column names, types, keys, and indexes for a database table.',
  db_execute: 'Runs a write SQL statement (such as INSERT, UPDATE, or DELETE) on a database.',
  db_explain: 'Shows how the database plans to run a query so you can check performance.',
  db_export: 'Exports query results to a file format such as CSV or JSON.',
  db_list_connections: 'Lists all configured database connections without exposing passwords.',
  db_list_schemas: 'Lists schemas, tables, and views inside a connected database.',
  db_open_panel: 'Opens the interactive Local DB panel inside the chat.',
  db_query: 'Runs a read-only SQL query and returns the matching rows.',
  db_redis_command: 'Runs an allowed command against a connected Redis store.',
  db_redis_scan: 'Safely scans keys matching a pattern in a connected Redis store.',
  db_test_connection: 'Checks that a configured database connection can be reached.',

  // --- Local Desktop ---
  active_window: 'Reports the title and app of the window currently in focus on your screen.',
  clipboard_read: 'Reads the current text stored in your system clipboard.',
  clipboard_transform: 'Transforms clipboard text (such as trimming, formatting, or converting case).',
  clipboard_write: 'Copies new text into your system clipboard.',
  desktop_analyze_screen: 'Captures the screen and summarizes what is visible on it.',
  desktop_app_get_state: 'Reads current desktop status and displays for the Local Desktop panel.',
  desktop_cursor_position: 'Returns the current screen coordinates of the mouse pointer.',
  desktop_act_element: 'Clicks, focuses, or sets text on a UI element returned by desktop_ui_tree.',
  desktop_hud: 'Controls or checks the live co-driving HUD overlay (start, done, hide, or status).',
  desktop_wait: 'Waits briefly for the desktop UI to settle and optionally captures a screenshot.',
  desktop_input_batch: 'Runs a sequence of mouse and keyboard actions in one call.',
  desktop_keyboard: 'Types text or presses keyboard shortcuts on the active desktop window.',
  desktop_mouse: 'Moves, clicks, scrolls, or drags the mouse on your desktop screen.',
  desktop_open_panel: 'Opens the interactive Local Desktop panel inside the chat.',
  desktop_snapshot: 'Captures a quick overview of open windows and desktop layout.',
  desktop_run_task:
    'Autonomously observes screenshots and performs bounded mouse/keyboard steps to complete a desktop goal (opt-in, requires operator approval).',
  desktop_watch_screen: 'Watches the screen until something changes or a timeout is reached.',
  remote_desktop_devices: 'Lists remote desktop devices known to this gateway.',
  remote_desktop_diagnose: 'Checks connectivity and health of the remote desktop setup.',
  remote_desktop_events: 'Reads recent remote desktop events and connection logs.',
  remote_desktop_guided_handoff: 'Starts a guided remote desktop handoff with step-by-step instructions.',
  remote_desktop_handoff: 'Hands control over to a remote desktop session.',
  remote_desktop_inspect_host: 'Shows basic system info for the remote desktop host.',
  remote_desktop_message: 'Sends a short text message to a connected remote desktop user.',
  remote_desktop_open_url: 'Opens a web link on the remote desktop host.',
  remote_desktop_power: 'Sends a guarded power action (such as lock, sleep, or restart) to a host.',
  remote_desktop_revoke_all: 'Immediately revokes all active remote desktop share links.',
  remote_desktop_share_create: 'Creates a temporary link to share access to a remote desktop session.',
  remote_desktop_share_list: 'Lists active temporary remote desktop share links.',
  remote_desktop_share_revoke: 'Cancels a specific temporary remote desktop share link.',
  remote_desktop_status: 'Reports whether remote desktop sharing is active and connected.',
  remote_desktop_toast: 'Shows a brief notification banner on the remote desktop screen.',
  screen_capture: 'Takes a screenshot of your full desktop, a display, or a window.',
  screen_displays: 'Lists connected monitors with their resolutions and positions.',
  screen_ocr: 'Reads visible text out of a screenshot using optical character recognition.',
  window_batch_manage: 'Minimizes, maximizes, moves, or closes multiple windows in one call.',
  window_focus: 'Brings a chosen application window to the front.',
  window_list: 'Lists all currently open desktop windows.',
  window_resize: 'Changes the size and position of a desktop window.',

  // --- Local Download ---
  download_add: 'Queues a new file, HTTP, or magnet download.',
  download_add_batch: 'Queues multiple downloads in a single call.',
  download_and_wait: 'Starts a download and waits until it finishes or times out.',
  download_app_get_state: 'Reads active and completed downloads for the Local Download panel.',
  download_cleanup: 'Removes finished download records or leftover temporary files.',
  download_control_batch: 'Pauses, resumes, or removes several downloads at once.',
  download_extract_archive: 'Unpacks a downloaded zip, tar, or similar archive file.',
  download_inspect_archive: 'Lists the files inside an archive without extracting them.',
  download_inspect_torrent: 'Shows files and size details for a torrent or magnet link.',
  download_inspect_video: 'Shows available formats, resolutions, and durations for a video link.',
  download_list: 'Lists all queued, active, paused, completed, and failed downloads.',
  download_open_panel: 'Opens the interactive Local Download panel inside the chat.',
  download_pause: 'Pauses an active download.',
  download_probe_batch: 'Checks file names and sizes for several download URLs at once.',
  download_probe_url: 'Checks the file name, type, and size at a URL without downloading it.',
  download_queue_control: 'Pauses, resumes, or reorders the download queue.',
  download_remove: 'Removes a download from the queue (and optionally deletes its file).',
  download_resume: 'Resumes a paused download.',
  download_retry_failed: 'Retries one or more failed downloads.',
  download_run_task: 'Hands a multi-step download workflow to the built-in Download agent.',
  download_status: 'Shows detailed progress, speed, and errors for a download.',
  download_video: 'Downloads a video or audio track from a supported video URL.',
  download_wait_for: 'Waits until a queued download completes, fails, or times out.',

  // --- Local Folder ---
  apply_patch: 'Applies a unified diff patch to update one or more files safely.',
  ast_replace: 'Replaces code patterns structurally across files using syntax trees.',
  ast_search: 'Searches code structurally using syntax-tree patterns instead of plain text.',
  batch_edit: 'Applies multiple targeted text edits across files in a single call.',
  batch_file_ops: 'Runs several copy, move, delete, or mkdir operations in one call.',
  batch_search: 'Runs multiple file text searches in a single call.',
  batch_stat: 'Checks existence, size, and timestamps for multiple files at once.',
  create_directory: 'Creates a new folder (including any missing parent folders).',
  data_inspect: 'Previews columns, row counts, and sample records in a CSV, JSON, or Parquet file.',
  data_query: 'Filters or queries structured data files such as CSV or JSON.',
  delete_file: 'Deletes a file inside an allowed mounted folder.',
  edit_file: 'Replaces a specific block of text inside an existing file.',
  execute_command: 'Runs a shell command inside a mounted folder (when shell access is allowed).',
  fetch_url: 'Downloads text or data from a public web URL.',
  file_outline: 'Lists functions, classes, and headings in a file without reading the whole file.',
  find_files: 'Finds files and folders matching a name or glob pattern.',
  folder_app_get_state: 'Reads mounted folders and status for the Local Folder panel.',
  folder_app_list_dir: 'Lists directory contents for display inside the Local Folder panel.',
  folder_create_preset: 'Saves a reusable command preset for a mounted folder.',
  folder_open_panel: 'Opens the interactive Local Folder panel inside the chat.',
  folder_review_diff: 'Uses the Folder agent to review current git changes and summarize findings.',
  folder_run_checks: 'Runs a repository check suite (such as lint, typecheck, or tests).',
  folder_run_preset: 'Runs a saved command preset in a mounted folder.',
  folder_run_task: 'Hands a multi-step file or code task to the built-in Folder agent.',
  get_file_info: 'Shows size, timestamps, and permissions for a file or folder.',
  git_branches: 'Lists local and remote git branches and shows the current branch.',
  git_diff: 'Shows line-by-line code changes in a git repository.',
  git_inspect: 'Summarizes git status, recent commits, and diff stats in one call.',
  git_log: 'Shows recent commit history for a git repository.',
  git_show: 'Displays the details and diff of a specific git commit.',
  git_status: 'Shows modified, staged, and untracked files in a git repository.',
  index_rebuild: 'Rebuilds the local search index for semantic file search.',
  index_status: 'Shows how many files are indexed and whether semantic search is ready.',
  job_status: 'Checks the status and recent output of a background command job.',
  list_directories: 'Lists contents of multiple directories in a single call.',
  list_directory: 'Lists files and subfolders inside a directory.',
  list_jobs: 'Lists running and recently finished background command jobs.',
  list_mounts: 'Lists all mounted folders that Local Folder is allowed to access.',
  move_file: 'Moves or renames a file or folder inside mounted folders.',
  pdf_fill_form: 'Fills out fillable form fields inside a PDF file.',
  pdf_inspect_form: 'Lists editable form fields found inside a PDF file.',
  pdf_merge: 'Combines multiple PDF files into a single PDF document.',
  pdf_stamp: 'Adds a text stamp, watermark, or label onto pages of a PDF.',
  project_summary: 'Gives a quick overview of a project structure, languages, and key files.',
  read_document: 'Extracts readable text from office documents, PDFs, or spreadsheets.',
  read_file: 'Reads the text contents (or a line range) of a single file.',
  read_files: 'Reads multiple files in a single call.',
  read_slices: 'Reads several targeted line ranges from one or more files at once.',
  read_symbol: 'Reads just the definition of a named function, class, or symbol.',
  search_files: 'Searches file contents for a word, phrase, or regex pattern.',
  semantic_search: 'Finds relevant files and snippets by meaning rather than exact keywords.',
  start_job: 'Starts a long-running command in the background and returns a job ID.',
  stop_job: 'Stops a running background command job.',
  write_file: 'Creates a new file or overwrites an existing file with new contents.',
  write_files: 'Creates or updates multiple files in a single call.',

  // --- Local Terminal ---
  terminal_app_get_state: 'Reads active terminal sessions and status for the Local Terminal panel.',
  terminal_create: 'Opens a new interactive terminal session.',
  terminal_create_preset: 'Saves a reusable command preset for Local Terminal.',
  terminal_diagnose_failure: 'Uses the Terminal agent to analyze a failing command and suggest fixes.',
  terminal_exec: 'Runs a command inside a terminal session and returns its output.',
  terminal_exec_batch: 'Runs multiple commands across terminal sessions in one call.',
  terminal_kill: 'Closes and terminates an active terminal session.',
  terminal_list: 'Lists all open interactive terminal sessions.',
  terminal_open_panel: 'Opens the interactive Local Terminal panel inside the chat.',
  terminal_read: 'Reads recent output from an active terminal session.',
  terminal_read_batch: 'Reads output from multiple terminal sessions in one call.',
  terminal_resize: 'Changes the column and row size of a terminal session.',
  terminal_run_checks: 'Runs a preset group of check commands in a terminal session.',
  terminal_run_preset: 'Runs a saved command preset in a terminal session.',
  terminal_run_task: 'Hands a multi-step shell goal to the built-in Terminal agent.',
  terminal_watch_until: 'Waits for a terminal session to print a matching message or finish.',
  terminal_write: 'Sends keystrokes or text input directly into an interactive terminal.',
};

/**
 * Extracts the trimmed first sentence from a fallback description string.
 *
 * @param {string | undefined} text
 * @returns {string}
 */
function firstSentence(text) {
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const match = cleaned.match(/^(.+?[.!?])(?:\s|$)/);
  return (match ? match[1] : cleaned).trim();
}

/**
 * Returns a plain layman-language description for a tool name, falling back to the
 * trimmed first sentence of `fallbackDescription` when no curated entry exists.
 *
 * @param {string} name
 * @param {string} [fallbackDescription]
 * @returns {string}
 */
export function getToolLaymanDescription(name, fallbackDescription = '') {
  const key = String(name ?? '').trim();
  if (key && Object.prototype.hasOwnProperty.call(TOOL_LAYMAN_DESCRIPTIONS, key)) {
    return TOOL_LAYMAN_DESCRIPTIONS[key];
  }
  return firstSentence(fallbackDescription);
}

/**
 * Returns a subset map of layman descriptions for the requested tool names,
 * suitable for safe client-side serialization.
 *
 * @param {Iterable<string>} names
 * @returns {Record<string, string>}
 */
export function pickToolDescriptions(names) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const raw of names) {
    const key = String(raw ?? '').trim();
    if (key && Object.prototype.hasOwnProperty.call(TOOL_LAYMAN_DESCRIPTIONS, key)) {
      out[key] = TOOL_LAYMAN_DESCRIPTIONS[key];
    }
  }
  return out;
}
