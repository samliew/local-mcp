// @ts-check

/** Default page size for list-style MCP methods. */
export const DEFAULT_PAGE_SIZE = 100;

/**
 * Encodes a numeric offset as an opaque cursor.
 *
 * @param {number} offset
 * @returns {string}
 */
export function encodeCursor(offset) {
  return Buffer.from(String(offset)).toString('base64url');
}

/**
 * Decodes an opaque cursor into a non-negative integer offset (0 when absent).
 *
 * @param {unknown} cursor
 * @returns {number}
 */
export function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  const decoded = Number(Buffer.from(String(cursor), 'base64url').toString('utf8'));
  if (!Number.isInteger(decoded) || decoded < 0) throw new Error('Invalid cursor.');
  return decoded;
}

/**
 * Slices `items` using an opaque offset cursor.
 *
 * @template T
 * @param {T[]} items
 * @param {string | undefined} cursor
 * @param {number} [pageSize]
 * @returns {{ page: T[], nextCursor?: string }}
 */
export function paginate(items, cursor, pageSize = DEFAULT_PAGE_SIZE) {
  const offset = decodeCursor(cursor);
  const page = items.slice(offset, offset + pageSize);
  const end = offset + page.length;
  return end < items.length ? { page, nextCursor: encodeCursor(end) } : { page };
}
