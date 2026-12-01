// js/zip.js
// Minimal read-only ZIP reader using the browser's native DecompressionStream.
// Entries are read lazily from Blob slices, so large archives (e.g. Yomitan
// dictionaries) are never fully loaded into memory at once.

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

export function zipSupported() {
  return typeof DecompressionStream === 'function';
}

async function readBytes(blob, start, end) {
  return new DataView(await blob.slice(start, end).arrayBuffer());
}

function readBigUint64(view, offset) {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 0x100000000 + lo;
}

/** Locate the central directory (handles ZIP64 archives). */
async function findCentralDirectory(blob) {
  const tailSize = Math.min(blob.size, 65557); // max comment (65535) + EOCD (22)
  const tailStart = blob.size - tailSize;
  const tail = await readBytes(blob, tailStart, blob.size);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a ZIP file (end of central directory not found).');
  let count = tail.getUint16(eocd + 10, true);
  let size = tail.getUint32(eocd + 12, true);
  let offset = tail.getUint32(eocd + 16, true);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || tail.getUint32(loc, true) !== SIG_ZIP64_LOCATOR) throw new Error('Unsupported ZIP64 archive layout.');
    const z64Offset = readBigUint64(tail, loc + 8);
    const z64 = await readBytes(blob, z64Offset, z64Offset + 56);
    if (z64.getUint32(0, true) !== SIG_ZIP64_EOCD) throw new Error('Corrupt ZIP64 end of central directory.');
    count = readBigUint64(z64, 32);
    size = readBigUint64(z64, 40);
    offset = readBigUint64(z64, 48);
  }
  return { count, size, offset };
}

function parseZip64Extra(view, start, length, entry) {
  let p = start;
  const end = start + length;
  while (p + 4 <= end) {
    const id = view.getUint16(p, true);
    const len = view.getUint16(p + 2, true);
    if (id === 0x0001) {
      let q = p + 4;
      if (entry.size === 0xffffffff) { entry.size = readBigUint64(view, q); q += 8; }
      if (entry.compressedSize === 0xffffffff) { entry.compressedSize = readBigUint64(view, q); q += 8; }
      if (entry.localOffset === 0xffffffff) { entry.localOffset = readBigUint64(view, q); }
      return;
    }
    p += 4 + len;
  }
}

/**
 * List the entries of a ZIP archive.
 * @param {Blob} blob
 * @returns {Promise<Array<{name:string,size:number,compressedSize:number,method:number,localOffset:number,encrypted:boolean}>>}
 */
export async function listZipEntries(blob) {
  const cd = await findCentralDirectory(blob);
  const view = await readBytes(blob, cd.offset, cd.offset + cd.size);
  const decoder = new TextDecoder('utf-8');
  const entries = [];
  let p = 0;
  for (let i = 0; i < cd.count && p + 46 <= view.byteLength; i++) {
    if (view.getUint32(p, true) !== SIG_CENTRAL) throw new Error('Corrupt ZIP central directory.');
    const flags = view.getUint16(p + 8, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const name = decoder.decode(new Uint8Array(view.buffer, view.byteOffset + p + 46, nameLen));
    const entry = {
      name,
      method: view.getUint16(p + 10, true),
      compressedSize: view.getUint32(p + 20, true),
      size: view.getUint32(p + 24, true),
      localOffset: view.getUint32(p + 42, true),
      encrypted: (flags & 1) === 1,
    };
    parseZip64Extra(view, p + 46 + nameLen, extraLen, entry);
    if (!name.endsWith('/')) entries.push(entry);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * Read one entry of the archive as text (UTF-8).
 * @param {Blob} blob
 * @param {object} entry from listZipEntries
 */
export async function readZipEntryText(blob, entry) {
  return (await readZipEntryBlob(blob, entry)).text();
}

/**
 * Read one entry of the archive as a Blob (decompressed).
 * @param {Blob} blob
 * @param {object} entry from listZipEntries
 * @param {string} [type] MIME type for the result
 */
export async function readZipEntryBlob(blob, entry, type = '') {
  if (entry.encrypted) throw new Error(`${entry.name} is encrypted.`);
  const header = await readBytes(blob, entry.localOffset, entry.localOffset + 30);
  if (header.getUint32(0, true) !== SIG_LOCAL) throw new Error(`Corrupt local header for ${entry.name}.`);
  const dataStart = entry.localOffset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
  const data = blob.slice(dataStart, dataStart + entry.compressedSize, type);
  if (entry.method === 0) return data;
  if (entry.method === 8) {
    if (!zipSupported()) throw new Error('This browser cannot unzip files (no DecompressionStream).');
    const stream = data.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const out = await new Response(stream).blob();
    return type ? new Blob([out], { type }) : out;
  }
  throw new Error(`${entry.name} uses unsupported compression method ${entry.method}.`);
}
