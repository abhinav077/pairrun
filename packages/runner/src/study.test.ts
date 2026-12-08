import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { studyModel, type ComposeModel } from './compose.js';
import {
  DEFAULT_STUDY,
  cpuSplit,
  hostResolverRules,
  onCpus,
  parseCpuList,
  parseStudy,
  studyLabel,
} from './study.js';

describe('parseStudy and studyLabel', () => {
  it('reads any subset of the switches, in any order', () => {
    expect(parseStudy('')).toEqual(DEFAULT_STUDY);
    expect(parseStudy('default')).toEqual(DEFAULT_STUDY);
    const all = parseStudy('healthchecks=quiet, RAMDISK=on,cpuset=on,block=off,pause=off');
    expect(all).toEqual({
      pause: false,
      block: 'off',
      cpuset: true,
      ramDisk: true,
      healthchecks: 'quiet',
    });
    expect(studyLabel(all)).toBe('pause=off,block=off,cpuset=on,ramdisk=on,healthchecks=quiet');
    expect(studyLabel(DEFAULT_STUDY)).toBe('default');
    expect(studyLabel(parseStudy('block=route,pause=on'))).toBe('block=route');
  });

  it('refuses unknown names and values', () => {
    for (const bad of ['turbo=off', 'pause=maybe', 'block=hosts', 'pause', 'pause=off=on']) {
      expect(() => parseStudy(bad), bad).toThrow(/isn't a setting/);
    }
  });
});

describe('cpuSplit', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pairrun-cpu-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const machine = (online: string, cores: Record<number, number>): void => {
    writeFileSync(join(dir, 'online'), `${online}\n`);
    for (const [cpu, core] of Object.entries(cores)) {
      mkdirSync(join(dir, `cpu${cpu}`, 'topology'), { recursive: true });
      writeFileSync(join(dir, `cpu${cpu}`, 'topology', 'core_id'), `${String(core)}\n`);
      writeFileSync(join(dir, `cpu${cpu}`, 'topology', 'physical_package_id'), '0\n');
    }
  };

  it('splits by physical core, so the halves share no hyperthreads', () => {
    // 4 cores with 2 threads each; cpu N and N+4 are one core's threads.
    machine('0-7', { 0: 0, 1: 1, 2: 2, 3: 3, 4: 0, 5: 1, 6: 2, 7: 3 });
    expect(cpuSplit(dir, join(dir, 'no-status'))).toEqual({ browser: '0,1,4,5', apps: '2,3,6,7' });
  });

  it('uses only the CPUs pairrun may use', () => {
    machine('0-7', { 0: 0, 1: 1, 2: 2, 3: 3, 4: 0, 5: 1, 6: 2, 7: 3 });
    const status = join(dir, 'status');
    writeFileSync(status, 'Name:\tnode\nCpus_allowed_list:\t2-3,6-7\n');
    expect(cpuSplit(dir, status)).toEqual({ browser: '2,6', apps: '3,7' });
    writeFileSync(status, 'Cpus_allowed_list:\t5\n');
    expect(cpuSplit(dir, status)).toBeUndefined();
  });

  it('splits the threads of a single core', () => {
    machine('0-1', { 0: 0, 1: 0 });
    expect(cpuSplit(dir, join(dir, 'no-status'))).toEqual({ browser: '0', apps: '1' });
  });

  it('gives undefined with one CPU or no CPU folder', () => {
    machine('0', { 0: 0 });
    expect(cpuSplit(dir)).toBeUndefined();
    expect(cpuSplit(join(dir, 'missing'))).toBeUndefined();
  });

  it('reads kernel CPU lists', () => {
    expect(parseCpuList('0-3,6,8-9\n')).toEqual([0, 1, 2, 3, 6, 8, 9]);
    expect(parseCpuList('3-1')).toEqual([]);
    expect(parseCpuList('x')).toEqual([]);
  });
});

describe('commands and flags', () => {
  it('runs a command on some CPUs, quoting it for the shell', () => {
    expect(onCpus('2,3', "npm start -- --name 'shop'")).toBe(
      `taskset -c 2,3 /bin/sh -c 'npm start -- --name '\\''shop'\\'''`,
    );
  });

  it("lets only the app's own hosts and network.allow resolve", () => {
    expect(hostResolverRules(['fonts.example.com', '*.cdn.example.com'])).toBe(
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1], EXCLUDE fonts.example.com, EXCLUDE *.cdn.example.com',
    );
  });
});

describe('studyModel', () => {
  const model: ComposeModel = {
    services: {
      web: {
        image: 'p-web',
        healthcheck: { test: ['CMD', 'true'], interval: '2s', timeout: '5s', retries: 30 },
      },
      db: {
        image: 'postgres:17-alpine',
        environment: { POSTGRES_USER: 'shop' },
        volumes: [
          { type: 'volume', source: 'db-data', target: '/var/lib/postgresql/data' },
          { type: 'bind', source: '/repo/init', target: '/docker-entrypoint-initdb.d' },
        ],
        healthcheck: { disable: true },
      },
    },
    volumes: { 'db-data': {} },
  };

  it('changes nothing without settings', () => {
    expect(studyModel(model, {})).toEqual(model);
  });

  it('puts every service on the given CPUs', () => {
    const next = studyModel(model, { cpuset: '2,3' });
    expect(next.services['web']?.['cpuset']).toBe('2,3');
    expect(next.services['db']?.['cpuset']).toBe('2,3');
  });

  it("puts the database's data folder in memory and keeps its other mounts", () => {
    const next = studyModel(model, { databaseService: 'db', ramDisk: true });
    expect(next.services['db']?.volumes).toEqual([
      { type: 'bind', source: '/repo/init', target: '/docker-entrypoint-initdb.d' },
      { type: 'tmpfs', target: '/var/lib/postgresql/data' },
    ]);
    expect(next.services['web']).toEqual(model.services['web']);
  });

  it('adds a tmpfs at PGDATA when nothing mounted the data folder', () => {
    const bare: ComposeModel = {
      services: { db: { image: 'postgres', environment: { PGDATA: '/data/pg' } } },
    };
    expect(
      studyModel(bare, { databaseService: 'db', ramDisk: true }).services['db']?.volumes,
    ).toEqual([{ type: 'tmpfs', target: '/data/pg' }]);
  });

  it("refuses to guess the data folder when nothing mounts it and PGDATA isn't set", () => {
    const bare: ComposeModel = { services: { db: { image: 'postgres:18' } } };
    expect(() => studyModel(bare, { databaseService: 'db', ramDisk: true })).toThrow(
      /can't tell where its data is/,
    );
  });

  it('makes health checks quick while starting and hourly after, leaving disabled ones alone', () => {
    const next = studyModel(model, { quietHealthchecks: true });
    expect(next.services['web']?.['healthcheck']).toEqual({
      test: ['CMD', 'true'],
      interval: '1h0m0s',
      start_interval: '2s',
      start_period: '10m0s',
      timeout: '5s',
      retries: 30,
    });
    expect(next.services['db']?.['healthcheck']).toEqual({ disable: true });
  });
});
