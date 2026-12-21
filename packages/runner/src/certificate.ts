/**
 * The replay server's certificate (spec §13 C7): an ECDSA P-256 key and a
 * self-signed certificate, made fresh for each comparison and never written
 * to disk. Chrome is told to accept this one key for any host name
 * (`--ignore-certificate-errors-spki-list`), so the certificate itself needs
 * no host names: only pairrun's own browser trusts it, and only for as long
 * as the comparison runs.
 *
 * Node can't make certificates, so this builds the few DER (ASN.1) pieces a
 * certificate needs by hand, and signs them with `node:crypto`.
 */

import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

export interface ReplayCertificate {
  /** PEM, for `https.createServer`. */
  readonly key: string;
  readonly cert: string;
  /** Base64 SHA-256 of the key's SubjectPublicKeyInfo, for Chrome's SPKI list. */
  readonly spkiHash: string;
}

/** How long the certificate is valid: a comparison never takes this long. */
const VALID_MS = 2 * 24 * 60 * 60 * 1000;
/** A little before now, so a clock a few minutes off still accepts it. */
const BACKDATE_MS = 60 * 60 * 1000;

/** ecdsa-with-SHA256 (1.2.840.10045.4.3.2). */
const ECDSA_SHA256 = [1, 2, 840, 10045, 4, 3, 2];
/** commonName (2.5.4.3). */
const COMMON_NAME = [2, 5, 4, 3];

/** A new key and certificate. `now` is for tests. */
export function makeReplayCertificate(now = Date.now()): ReplayCertificate {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algorithm = sequence(oid(ECDSA_SHA256));
  const name = sequence(set(sequence(oid(COMMON_NAME), utf8('pairrun replay'))));
  // A positive serial number: 16 random bytes, the first between 0x40 and 0x7f, so
  // it never needs a leading 0 and never starts with one.
  const serial = randomBytes(16);
  serial[0] = ((serial[0] ?? 0) & 0x3f) | 0x40;
  const tbs = sequence(
    tagged(0xa0, integer(Buffer.from([2]))), // version 3
    integer(serial),
    algorithm,
    name,
    sequence(time(now - BACKDATE_MS), time(now + VALID_MS)),
    name,
    spki,
  );
  const signature = sign('sha256', tbs, privateKey); // DER-encoded (r, s) for an EC key
  const certificate = sequence(tbs, algorithm, bitString(signature));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: pem('CERTIFICATE', certificate),
    spkiHash: createHash('sha256').update(spki).digest('base64'),
  };
}

function pem(label: string, der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

// --- DER, the few types a certificate needs ---------------------------------

function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), length(content.length), content]);
}

function length(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function sequence(...parts: Buffer[]): Buffer {
  return tlv(0x30, Buffer.concat(parts));
}

function set(...parts: Buffer[]): Buffer {
  return tlv(0x31, Buffer.concat(parts));
}

function tagged(tag: number, content: Buffer): Buffer {
  return tlv(tag, content);
}

/** A positive DER INTEGER in its shortest form (DER forbids extra leading zeros). */
export function integer(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const trimmed = bytes.subarray(start);
  // A leading 0 keeps a number whose top bit is set positive.
  const content = (trimmed[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed;
  return tlv(0x02, content.length === 0 ? Buffer.from([0]) : content);
}

function bitString(bytes: Buffer): Buffer {
  return tlv(0x03, Buffer.concat([Buffer.from([0]), bytes]));
}

function utf8(text: string): Buffer {
  return tlv(0x0c, Buffer.from(text, 'utf8'));
}

/** UTCTime, `YYMMDDHHMMSSZ` (years 1950–2049). */
function time(ms: number): Buffer {
  const iso = new Date(ms).toISOString(); // 2026-12-21T12:00:00.000Z
  const text = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return tlv(0x17, Buffer.from(text, 'ascii'));
}

function oid(parts: readonly number[]): Buffer {
  const [first = 0, second = 0, ...rest] = parts;
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const chunk: number[] = [part & 0x7f];
    for (let n = part >>> 7; n > 0; n >>>= 7) chunk.unshift((n & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}
