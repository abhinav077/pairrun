/**
 * Reads one file out of a zip archive, in memory (spec I6). GitHub serves an
 * artifact as a zip; the report workflow only needs report.json from it.
 * Nothing is unpacked to disk, and a file that inflates past `maxBytes` is
 * refused before it's done, so a "zip bomb" can't fill the memory or disk.
 *
 * Plain zip only (no ZIP64, no encryption): what upload-artifact writes for a
 * small file.
 */

import { inflateRawSync } from 'node:zlib';

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_FILE_HEADER = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;

export class ZipError extends Error {
  override name = 'ZipError';
}

/** The bytes of `name` in `zip`, or undefined if it isn't there. Throws a ZipError if `zip` is broken or too big. */
export function readZipEntry(zip: Buffer, name: string, maxBytes: number): Buffer | undefined {
  const end = findEndOfCentralDirectory(zip);
  const entries = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < entries; i++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== CENTRAL_FILE_HEADER) {
      throw new ZipError('broken central directory');
    }
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const compressedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const localHeader = zip.readUInt32LE(at + 42);
    const entryName = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    if (entryName !== name) continue;
    if ((flags & 1) !== 0) throw new ZipError('encrypted entry');
    if (size > maxBytes) throw new ZipError(`entry too large (${String(size)} bytes)`);
    const data = entryData(zip, localHeader, compressedSize);
    if (method === 0) return data;
    if (method !== 8) throw new ZipError(`unsupported compression method ${String(method)}`);
    try {
      // The size in the header may lie: cap what's inflated, whatever it says.
      return inflateRawSync(data, { maxOutputLength: maxBytes });
    } catch (error) {
      throw new ZipError(
        error instanceof RangeError ? 'entry too large' : `can't inflate: ${String(error)}`,
      );
    }
  }
  return undefined;
}

function findEndOfCentralDirectory(zip: Buffer): number {
  // The record is 22 bytes, plus a comment of up to 65,535 bytes.
  const earliest = Math.max(0, zip.length - 22 - 0xffff);
  for (let at = zip.length - 22; at >= earliest; at--) {
    if (zip.readUInt32LE(at) === END_OF_CENTRAL_DIRECTORY) return at;
  }
  throw new ZipError('not a zip file');
}

function entryData(zip: Buffer, at: number, compressedSize: number): Buffer {
  if (at + 30 > zip.length || zip.readUInt32LE(at) !== LOCAL_FILE_HEADER) {
    throw new ZipError('broken local header');
  }
  const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
  if (start + compressedSize > zip.length) throw new ZipError('entry runs past the end');
  return zip.subarray(start, start + compressedSize);
}
