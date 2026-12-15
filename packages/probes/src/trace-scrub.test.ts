import { describe, expect, it } from 'vitest';

import { REMOVED, scrubTrace } from './trace-scrub.js';
import { crc32, readZip, writeZip } from './zip-file.js';

const lines = (...events: unknown[]): Buffer =>
  Buffer.from(events.map((e) => JSON.stringify(e)).join('\n'), 'utf8');

function entry(zip: Buffer, name: string): string {
  return (
    readZip(zip)
      .find((e) => e.name === name)
      ?.data.toString('utf8') ?? ''
  );
}

describe('zip files', () => {
  it('reads back what it writes, names and bytes', () => {
    const entries = [
      { name: 'a.txt', data: Buffer.from('hello '.repeat(100)) },
      { name: 'dir/ü.bin', data: Buffer.from([0, 1, 2, 255]) },
      { name: 'empty', data: Buffer.alloc(0) },
    ];
    expect(readZip(writeZip(entries))).toEqual(entries);
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(() => readZip(Buffer.from('not a zip'))).toThrow('not a zip file');
  });
});

describe('scrubTrace (I6c)', () => {
  const network = lines({
    type: 'resource-snapshot',
    snapshot: {
      request: {
        url: 'http://a.test/api/x?token=s1&page=2',
        cookies: [{ name: 'c', value: 's2' }],
        headers: [
          { name: 'Cookie', value: 'c=s2' },
          { name: 'Referer', value: 'http://a.test/reset/Pq7xZ2mK9wR4tY6uB1' },
        ],
        postData: { mimeType: 'application/json', text: '{"p":"s3"}', _sha1: 'post.json' },
      },
      response: {
        cookies: [{ name: 'd', value: 's4' }],
        headers: [{ name: 'Set-Cookie', value: 'd=s4' }],
        redirectURL: '/done?session=s5',
        content: { mimeType: 'application/json', _file: 'resources/body.json' },
      },
    },
  });
  const style = lines({
    type: 'resource-snapshot',
    snapshot: {
      request: { url: 'http://a.test/app.css', headers: [] },
      response: { headers: [], content: { mimeType: 'text/css', _file: 'resources/style.css' } },
    },
  });
  const trace = lines(
    {
      type: 'context-options',
      options: {
        storageState: { cookies: [{ value: 's6' }] },
        httpCredentials: { username: 'u', password: 's7' },
        extraHTTPHeaders: { 'X-Api-Key': 's8', 'X-Trace': 'ok' },
      },
    },
    { type: 'before', method: 'fill', params: { selector: '#pw', value: 'typed-s9' } },
    { type: 'log', message: '  fill("typed-s9")' },
    {
      type: 'frame-snapshot',
      snapshot: {
        frameUrl: 'http://a.test/verify/123456',
        html: ['INPUT', { __playwright_value_: 'typed-s9', type: 'password' }],
      },
    },
    { type: 'console', text: 'see http://a.test/cb?code=s10' },
    'not json',
  );
  const zip = writeZip([
    { name: 'trace.trace', data: trace },
    { name: 'trace.network', data: Buffer.concat([network, Buffer.from('\n'), style]) },
    { name: 'resources/body.json', data: Buffer.from('{"token":"s11"}') },
    { name: 'resources/post.json', data: Buffer.from('{"p":"s3"}') },
    { name: 'resources/style.css', data: Buffer.from('body{}') },
    { name: 'trace.stacks', data: Buffer.from('{}') },
  ]);
  const scrubbed = scrubTrace(zip);
  const all = readZip(scrubbed)
    .map((e) => e.data.toString('utf8'))
    .join('\n');

  it('leaves no secret anywhere', () => {
    for (const secret of [
      's1&',
      's2',
      's3',
      's4',
      's5',
      's6',
      's7',
      's8',
      'typed-s9',
      's10',
      's11',
    ]) {
      expect(all).not.toContain(secret);
    }
    expect(all).not.toContain('Pq7xZ2mK9wR4tY6uB1');
    expect(all).not.toContain('123456');
  });

  it('keeps what the trace viewer needs', () => {
    const names = readZip(scrubbed).map((e) => e.name);
    expect(names).toEqual(['trace.trace', 'trace.network', 'resources/style.css', 'trace.stacks']);
    expect(entry(scrubbed, 'trace.network')).toContain('"_file":"resources/style.css"');
    expect(entry(scrubbed, 'trace.network')).toContain('page=2');
    expect(entry(scrubbed, 'trace.trace')).toContain(`"value":"${REMOVED}"`);
    expect(entry(scrubbed, 'trace.trace')).toContain('"X-Trace":"ok"');
    expect(entry(scrubbed, 'trace.trace')).toContain('/verify/:secret');
  });
});
