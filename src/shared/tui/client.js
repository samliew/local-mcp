// @ts-check
import http from 'node:http';

/**
 * Loopback-only HTTP + SSE client for the local dashboard API (`127.0.0.1:<port>`).
 */
export class TuiApiClient {
  /**
   * @param {number} port
   * @param {{ fetchFn?: typeof fetch }} [opts]
   */
  constructor(port, opts = {}) {
    this.port = port;
    this.baseUrl = `http://127.0.0.1:${port}`;
    this._fetch = opts.fetchFn ?? fetch;
  }

  /**
   * @param {string} pathname
   * @returns {Promise<any>}
   */
  async _getJson(pathname) {
    const res = await this._fetch(`${this.baseUrl}${pathname}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`);
    }
    return data;
  }

  /**
   * @param {string} pathname
   * @param {unknown} body
   * @returns {Promise<any>}
   */
  async _postJson(pathname, body) {
    const res = await this._fetch(`${this.baseUrl}${pathname}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: this.baseUrl,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`);
    }
    return data;
  }

  /**
   * @returns {Promise<any>}
   */
  getStatus() {
    return this._getJson('/api/status');
  }

  /**
   * @returns {Promise<{ pending: Array<Record<string, unknown>> }>}
   */
  getApprovals() {
    return this._getJson('/api/approvals');
  }

  /**
   * @param {string} id
   * @param {boolean} approved
   * @returns {Promise<any>}
   */
  decideApproval(id, approved) {
    return this._postJson(`/api/approvals/${encodeURIComponent(id)}/decide`, { approved });
  }

  /**
   * @returns {Promise<{ snapshots: Array<Record<string, unknown>> }>}
   */
  getSnapshots() {
    return this._getJson('/api/folder/snapshots');
  }

  /**
   * @param {string} id
   * @param {boolean} [force]
   * @returns {Promise<any>}
   */
  rollbackSnapshot(id, force = false) {
    return this._postJson(`/api/folder/snapshots/${encodeURIComponent(id)}/rollback`, { force });
  }

  /**
   * @param {{ limit?: number, outcome?: string }} [opts]
   * @returns {Promise<{ entries: Array<Record<string, unknown>> }>}
   */
  getAudit(opts = {}) {
    const params = new URLSearchParams();
    if (opts.limit) params.set('limit', String(opts.limit));
    if (opts.outcome) params.set('outcome', opts.outcome);
    const qs = params.toString();
    return this._getJson(`/api/audit${qs ? `?${qs}` : ''}`);
  }

  /**
   * @param {boolean} paused
   * @returns {Promise<any>}
   */
  setPaused(paused) {
    return this._postJson('/api/pause', { paused });
  }

  /**
   * @returns {Promise<any>}
   */
  regenerateTunnel() {
    return this._postJson('/api/tunnel/regenerate', {});
  }

  /**
   * @param {Array<{ path: string, readOnly?: boolean }>} mounts
   * @returns {Promise<any>}
   */
  updateFolderMounts(mounts) {
    return this._postJson('/api/folder/mounts', { mounts });
  }

  /**
   * Subscribes to `/api/events` SSE stream on `127.0.0.1:<port>`.
   *
   * @param {(eventName: string, data: any) => void} onEvent
   * @param {(err: Error) => void} [onError]
   * @returns {() => void} Close handle.
   */
  subscribeEvents(onEvent, onError) {
    let closed = false;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: this.port,
        path: '/api/events',
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          onError?.(new Error(`SSE failed with HTTP ${res.statusCode ?? 0}`));
          res.resume();
          return;
        }
        let buf = '';
        let currentEvent = 'message';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (closed) return;
          buf += chunk;
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              const raw = line.slice(5).trim();
              try {
                onEvent(currentEvent, JSON.parse(raw));
              } catch {
                onEvent(currentEvent, raw);
              }
            } else if (line === '') {
              currentEvent = 'message';
            }
          }
        });
        res.on('error', (err) => {
          if (!closed) onError?.(err);
        });
      }
    );
    req.on('error', (err) => {
      if (!closed) onError?.(err);
    });
    req.end();
    return () => {
      closed = true;
      req.destroy();
    };
  }
}
