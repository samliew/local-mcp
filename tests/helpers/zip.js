// @ts-check
import zlib from 'node:zlib';

/**
 * @typedef {Object} TestZipEntry
 * @property {string} name
 * @property {Buffer | string} [data]
 * @property {boolean} [compress]
 * @property {number} [unixMode]
 * @property {number} [flags]
 * @property {number} [declaredUncompressedSize]
 */

/**
 * Builds a minimal standards-compliant ZIP archive buffer in pure JS for offline tests.
 *
 * @param {TestZipEntry[]} items
 * @returns {Buffer}
 */
export function buildTestZip(items) {
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const item of items) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const rawData =
      item.data === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(item.data)
          ? item.data
          : Buffer.from(item.data, 'utf8');
    const method = item.compress ? 8 : 0;
    const payload = item.compress ? zlib.deflateRawSync(rawData) : rawData;
    const crc = zlib.crc32(rawData) >>> 0;
    const declaredUncompressed = item.declaredUncompressedSize ?? rawData.length;
    const flags = item.flags ?? 0;
    const unixMode = item.unixMode ?? (item.name.endsWith('/') ? 0o040755 : 0o100644);
    const externalAttrs = (unixMode & 0xffff) << 16;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(declaredUncompressed, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // Unix creator
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(declaredUncompressed, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(externalAttrs >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, payload);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}
