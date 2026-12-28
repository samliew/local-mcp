// @ts-check
/**
 * Shared NDJSON IPC framing, pre-auth socket guard, private directory ACL
 * hardening, and UTF-8-safe bounded ring buffer helpers.
 *
 * Reusable across `pty-supervisor`, `pty-supervisor-worker`, `elevated-helper`,
 * `elevated-worker`, and `pty-manager`.
 */
import { execFile } from 'node:child_process';
import { chmod, mkdir } from 'node:fs/promises';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';

const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const DEFAULT_PRE_AUTH_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_PRE_AUTH = 16;

/**
 * @typedef {Object} NdjsonParserOptions
 * @property {number} [maxLineBytes] Maximum UTF-8 byte length of a single frame (default 1 MiB).
 * @property {(err: Error, rawLine?: string) => void} [onError] Callback for parse or frame-size errors.
 */

/**
 * @typedef {Object} NdjsonParser
 * @property {(chunk: Buffer | Uint8Array | string) => void} push Feeds a stream chunk into the parser.
 * @property {() => void} end Flushes any trailing UTF-8 sequence and final buffered line.
 * @property {() => void} reset Clears buffered data and overflow state.
 */

/**
 * Creates a UTF-8-safe newline-delimited JSON parser backed by `StringDecoder`.
 * Frame sizes are enforced in UTF-8 bytes (not UTF-16 `.length`).
 *
 * @param {(message: any) => void} onMessage
 * @param {NdjsonParserOptions} [opts]
 * @returns {NdjsonParser}
 */
export function createNdjsonParser(onMessage, opts = {}) {
  const maxLineBytes =
    typeof opts.maxLineBytes === 'number' && opts.maxLineBytes > 0 ? opts.maxLineBytes : DEFAULT_MAX_LINE_BYTES;
  const onError = typeof opts.onError === 'function' ? opts.onError : null;
  const decoder = new StringDecoder('utf8');
  let lineBuf = '';
  let lineBytes = 0;
  let overflowing = false;

  /** @param {string} rawLine */
  const processLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const byteLen = Buffer.byteLength(trimmed, 'utf8');
    if (byteLen > maxLineBytes) {
      const overflowErr = Object.assign(
        new Error(`NDJSON frame exceeded maximum allowed size (${byteLen} > ${maxLineBytes} bytes).`),
        { code: 'ERR_NDJSON_FRAME_TOO_LARGE' }
      );
      onError?.(overflowErr);
      return;
    }
    /** @type {any} */
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const parseErr = err instanceof Error ? err : new Error(String(err));
      onError?.(parseErr, trimmed);
      return;
    }
    onMessage(parsed);
  };

  /** @param {string} text */
  const consumeText = (text) => {
    if (!text) return;
    let cursor = 0;
    while (cursor < text.length) {
      const nlIdx = text.indexOf('\n', cursor);
      if (nlIdx === -1) {
        if (!overflowing) {
          const tail = text.slice(cursor);
          lineBytes += Buffer.byteLength(tail, 'utf8');
          if (lineBytes > maxLineBytes) {
            lineBuf = '';
            lineBytes = 0;
            overflowing = true;
            onError?.(
              Object.assign(new Error(`NDJSON frame exceeded maximum allowed size (> ${maxLineBytes} bytes).`), {
                code: 'ERR_NDJSON_FRAME_TOO_LARGE',
              })
            );
          } else {
            lineBuf += tail;
          }
        }
        break;
      }
      const segment = text.slice(cursor, nlIdx);
      cursor = nlIdx + 1;
      if (overflowing) {
        overflowing = false;
        lineBuf = '';
        lineBytes = 0;
        continue;
      }
      const fullLine = lineBuf + segment;
      lineBuf = '';
      lineBytes = 0;
      processLine(fullLine);
    }
  };

  return {
    push(chunk) {
      if (chunk === null || chunk === undefined) return;
      if (typeof chunk === 'string') {
        consumeText(chunk);
      } else if (Buffer.isBuffer(chunk)) {
        consumeText(decoder.write(chunk));
      } else {
        consumeText(decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
      }
    },
    end() {
      const flushed = decoder.end();
      if (flushed) {
        consumeText(flushed);
      }
      if (!overflowing && lineBuf) {
        const trailing = lineBuf;
        lineBuf = '';
        processLine(trailing);
      } else {
        lineBuf = '';
        overflowing = false;
      }
    },
    reset() {
      decoder.end();
      lineBuf = '';
      lineBytes = 0;
      overflowing = false;
    },
  };
}

/**
 * Safely writes an object as a single newline-delimited JSON frame.
 * Returns `false` if the stream is unavailable, destroyed, unwritable, or serialization fails.
 *
 * @param {{ destroyed?: boolean, writable?: boolean, write: (data: string) => unknown } | null | undefined} stream
 * @param {unknown} obj
 * @returns {boolean}
 */
export function writeNdjson(stream, obj) {
  if (!stream || stream.destroyed || !stream.writable) return false;
  try {
    const serialized = JSON.stringify(obj);
    if (serialized === undefined) return false;
    stream.write(`${serialized}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * @typedef {Object} PreAuthGuardOptions
 * @property {number} [timeoutMs] Idle pre-auth timeout in milliseconds (default 5000).
 * @property {Set<any>} [preAuthSet] Shared set tracking currently unauthenticated sockets.
 * @property {number} [maxPreAuth] Maximum concurrent unauthenticated sockets allowed (default 16).
 * @property {(socket: any) => void} [onTimeout] Optional callback invoked before destroying an expired socket.
 */

/**
 * Tracks an unauthenticated IPC socket and destroys it if it exceeds `timeoutMs`
 * or if `preAuthSet.size >= maxPreAuth`.
 *
 * Call `markAuthenticated()` once the client completes authentication.
 *
 * @param {import('node:net').Socket | any} socket
 * @param {PreAuthGuardOptions} [opts]
 * @returns {{ markAuthenticated: () => void }}
 */
export function attachPreAuthGuard(socket, opts = {}) {
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_PRE_AUTH_TIMEOUT_MS;
  const preAuthSet = opts.preAuthSet instanceof Set ? opts.preAuthSet : null;
  const maxPreAuth = typeof opts.maxPreAuth === 'number' ? opts.maxPreAuth : DEFAULT_MAX_PRE_AUTH;
  const onTimeout = typeof opts.onTimeout === 'function' ? opts.onTimeout : null;

  if (preAuthSet && preAuthSet.size >= maxPreAuth) {
    try {
      socket?.destroy?.();
    } catch {
      // Ignore destroy errors.
    }
    return { markAuthenticated() {} };
  }

  let finished = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;

  const cleanup = () => {
    if (finished) return;
    finished = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (preAuthSet) {
      preAuthSet.delete(socket);
    }
    socket?.removeListener?.('close', cleanup);
    socket?.removeListener?.('end', cleanup);
    socket?.removeListener?.('error', cleanup);
  };

  if (preAuthSet) {
    preAuthSet.add(socket);
  }
  socket?.once?.('close', cleanup);
  socket?.once?.('end', cleanup);
  socket?.once?.('error', cleanup);

  // Do not call `.unref()` here: this timer is always cleared on auth/close/error.
  timer = setTimeout(() => {
    if (finished) return;
    cleanup();
    try {
      onTimeout?.(socket);
    } finally {
      try {
        if (!socket?.destroyed) socket?.destroy?.();
      } catch {
        // Ignore destroy errors.
      }
    }
  }, timeoutMs);

  return {
    markAuthenticated() {
      cleanup();
    },
  };
}

/**
 * Default `execFile` promise wrapper with `shell: false` and `windowsHide: true`.
 *
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function defaultExecFileAsync(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { shell: false, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/**
 * @typedef {Object} HardenPrivateDirOptions
 * @property {(file: string, args: string[]) => Promise<unknown>} [execFileAsync] Optional execFile override.
 * @property {NodeJS.Platform} [platform] Platform override for tests.
 * @property {string} [username] Windows username override for tests.
 */

/**
 * Ensures `dirPath` exists and enforces owner-only permissions even if the directory
 * already existed: `chmod 0o700` on POSIX, or `icacls.exe` owner/Admin/SYSTEM ACLs on Windows.
 *
 * @param {string} dirPath
 * @param {HardenPrivateDirOptions} [opts]
 * @returns {Promise<void>}
 */
export async function hardenPrivateDir(dirPath, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const execFileFn = opts.execFileAsync ?? defaultExecFileAsync;

  await mkdir(dirPath, { recursive: true, mode: 0o700 });

  if (platform !== 'win32') {
    await chmod(dirPath, 0o700);
    return;
  }

  let user = typeof opts.username === 'string' ? opts.username.trim() : '';
  if (!user) {
    try {
      user = os.userInfo().username || '';
    } catch {
      user = '';
    }
  }
  if (!user) {
    user = String(process.env.USERNAME || '').trim();
  }
  if (!user) {
    throw new Error('Failed to resolve current Windows username for private directory ACL hardening.');
  }

  try {
    await execFileFn('icacls.exe', [
      dirPath,
      '/inheritance:r',
      '/grant:r',
      `${user}:(OI)(CI)F`,
      '*S-1-5-32-544:(OI)(CI)F',
      '*S-1-5-18:(OI)(CI)F',
    ]);
  } catch (err) {
    throw new Error(`Failed to harden private directory ACLs: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Appends `chunk` to a UTF-8 ring buffer, trimming from the front when the buffer exceeds
 * `maxBytes` while advancing past UTF-8 continuation bytes (`10xxxxxx`) so multi-byte
 * characters are never split.
 *
 * @param {string} current
 * @param {string} chunk
 * @param {number} maxBytes
 * @returns {{ buffer: string, bufferBytes: number, droppedChars: number }}
 */
export function appendBoundedUtf8Buffer(current, chunk, maxBytes) {
  const base = typeof current === 'string' ? current : '';
  const addition = typeof chunk === 'string' ? chunk : '';
  const combined = base + addition;
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;

  if (limit === 0) {
    return { buffer: '', bufferBytes: 0, droppedChars: combined.length };
  }

  const combinedBytes = Buffer.byteLength(combined, 'utf8');
  if (combinedBytes <= limit) {
    return { buffer: combined, bufferBytes: combinedBytes, droppedChars: 0 };
  }

  const buf = Buffer.from(combined, 'utf8');
  const targetBytes = Math.max(1, Math.floor(limit * 0.75));
  let startIdx = Math.max(0, buf.length - targetBytes);
  // Advance past UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte char.
  while (startIdx < buf.length && (buf[startIdx] & 0xc0) === 0x80) {
    startIdx += 1;
  }
  const slicedBuf = buf.subarray(startIdx);
  const sliced = slicedBuf.toString('utf8');
  return {
    buffer: sliced,
    bufferBytes: slicedBuf.length,
    droppedChars: Math.max(0, combined.length - sliced.length),
  };
}
