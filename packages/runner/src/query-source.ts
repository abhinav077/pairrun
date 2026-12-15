/**
 * The query-source preload (spec F1b): a small CommonJS file pairrun loads into
 * the app with `NODE_OPTIONS=--require <file>`. It wraps node-postgres's
 * `query` so every query carries, in a sqlcommenter comment in front of its
 * text, the app's own lines that sent it and the npm packages on the way:
 *
 *   /*pairrun_source='src%2Flib%2Fcatalog.ts%3A42%0Asrc%2Fapp%2Fpage.tsx%3A12',pairrun_packages='drizzle-orm%2Cpg'*\/ SELECT …
 *
 * The database log already holds every query's text, so pairrun reads the
 * comment from there (normalize-sql.ts, sqlSource). Comments don't change a
 * query's shape or its query id.
 *
 * The file is plain JavaScript in a string, written to disk before the app
 * starts, so it works whatever bundles pairrun itself. It never throws into the
 * app: anything that goes wrong leaves the query as it was.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The environment variable the preload reads paths against: the checkout's top folder. */
export const SOURCE_ROOT_ENV = 'PAIRRUN_SOURCE_ROOT';
/** Where the preload sits inside an app's container (Compose). */
export const CONTAINER_PRELOAD = '/pairrun/query-source.cjs';

/** Writes the preload into `dir` (created if missing) and returns its path. */
export function writeQuerySourcePreload(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'query-source.cjs');
  writeFileSync(file, QUERY_SOURCE_PRELOAD, { mode: 0o644 });
  return file;
}

/**
 * `NODE_OPTIONS` with the preload added after what was there. A path with a space is quoted,
 * as Node's own option parser expects.
 */
export function withPreload(nodeOptions: string | undefined, file: string): string {
  const quoted = /[\s"\\]/.test(file) ? `"${file.replace(/(["\\])/g, '\\$1')}"` : file;
  const option = `--require ${quoted}`;
  return nodeOptions === undefined || nodeOptions.trim() === ''
    ? option
    : `${nodeOptions} ${option}`;
}

export const QUERY_SOURCE_PRELOAD = String.raw`'use strict';
// pairrun's query-source preload (spec F1b). Written by pairrun; safe to delete.
(function () {
  var MARK = Symbol.for('pairrun.querySource');
  if (globalThis[MARK]) return;
  globalThis[MARK] = true;
  var PREFIX = '/*pairrun_source=';
  var MAX_FRAMES = 8;
  var MAX_PACKAGES = 8;
  // One promise in SAMPLE keeps a short stack once the hook is on (see lostCaller).
  var SAMPLE = 4;
  var AWAIT_FRAMES = 4;
  // Folder names that a package's own nested source maps leave behind (node_modules/src/…).
  var NOT_PACKAGES = ['src', 'lib', 'dist', 'build', 'esm', 'cjs', 'es', 'source', 'sources'];
  var path, fs, Module, url, v8;
  try {
    path = require('path');
    fs = require('fs');
    Module = require('module');
    url = require('url');
  } catch (e) {
    return;
  }
  try {
    v8 = require('v8');
  } catch (e) {
    v8 = undefined;
  }
  var cwd = process.cwd();
  var root = process.env.PAIRRUN_SOURCE_ROOT || '';
  var self = __filename;
  var maps = new Map();
  var frames = new Map();
  // Stacks kept at the moment a promise was made, and the promise whose job runs now.
  var awaited = new WeakMap();
  var current;
  var hookOn = false;
  // xorshift32: random, so the kept promises don't fall in step with a loop's rhythm.
  var seed = 2463534242;

  function patch(pg) {
    try {
      if (!pg) return;
      var classes = [pg.Client, pg.Pool, pg.default && pg.default.Client, pg.default && pg.default.Pool];
      for (var i = 0; i < classes.length; i++) {
        var C = classes[i];
        if (typeof C === 'function' && C.prototype) wrap(C.prototype);
      }
    } catch (e) {}
  }

  function wrap(proto) {
    var original = proto.query;
    if (typeof original !== 'function' || original[MARK]) return;
    var wrapped = function (config) {
      var tagged;
      try {
        tagged = tag(config);
      } catch (e) {
        tagged = undefined;
      }
      if (tagged === undefined) return original.apply(this, arguments);
      var args = Array.prototype.slice.call(arguments);
      args[0] = tagged;
      return original.apply(this, args);
    };
    wrapped[MARK] = true;
    proto.query = wrapped;
  }

  function tag(config) {
    var text;
    if (typeof config === 'string') text = config;
    else if (
      config !== null &&
      typeof config === 'object' &&
      typeof config.submit !== 'function' &&
      typeof config.text === 'string' &&
      !config.name
    ) {
      text = config.text;
    } else return undefined;
    if (text.slice(0, PREFIX.length) === PREFIX) return undefined;
    var info = callers();
    if (info === undefined || (info.frames.length === 0 && info.packages.length === 0)) return undefined;
    var comment =
      PREFIX + "'" + encode(info.frames.join('\n')) + "'" +
      (info.packages.length === 0 ? '' : ",pairrun_packages='" + encode(info.packages.join(',')) + "'") +
      '*/ ';
    if (typeof config === 'string') return comment + text;
    var copy = Object.assign({}, config);
    copy.text = comment + text;
    return copy;
  }

  function encode(text) {
    return encodeURIComponent(text).replace(/'/g, '%27');
  }

  function structured(holder) {
    var prepare = Error.prepareStackTrace;
    try {
      Error.prepareStackTrace = function (_error, callSites) {
        return callSites;
      };
      return holder.stack;
    } finally {
      Error.prepareStackTrace = prepare;
    }
  }

  function callers() {
    var limit = Error.stackTraceLimit;
    var holder = {};
    var sites;
    try {
      Error.stackTraceLimit = 40;
      Error.captureStackTrace(holder, callers);
    } finally {
      Error.stackTraceLimit = limit;
    }
    sites = structured(holder);
    if (!Array.isArray(sites)) return undefined;
    var own = [];
    var packages = [];
    read(sites, own, packages);
    if (lostCaller(sites)) {
      // The query started inside "await <query object>": V8 doesn't know who awaited it,
      // so add the stack kept when that await made its promise, if this one was kept.
      var kept = current === undefined ? undefined : awaited.get(current);
      var more = kept === undefined ? undefined : structured(kept);
      if (Array.isArray(more)) read(more, own, packages);
      else startHook();
    }
    return { frames: own, packages: packages };
  }

  // A stack that ends in a then() run straight from the job queue, with no async frames:
  // what "await <thenable>" leaves (drizzle, knex and other query builders).
  function lostCaller(sites) {
    if (sites.length === 0 || sites.length >= 40) return false;
    for (var i = 0; i < sites.length; i++) {
      if (sites[i].isAsync && sites[i].isAsync()) return false;
    }
    // Node's own frames that drain the job queue (processTicksAndRejections) don't count.
    var at = sites.length - 1;
    while (at > 0 && isInternal(sites[at].getFileName && sites[at].getFileName())) at--;
    var last = sites[at];
    var name = (last.getFunctionName && last.getFunctionName()) || (last.getMethodName && last.getMethodName()) || '';
    return name === 'then' || /\.then$/.test(name);
  }

  function isInternal(file) {
    return typeof file !== 'string' || file === '' || /^(?:node|internal)[:/]/.test(file);
  }

  // Keeps a short stack for one promise in SAMPLE, from the first lost caller on. The hook
  // costs nothing for apps that never await a query object; for those that do, it costs a
  // little on each promise, so only some promises keep one. A query that runs often still
  // gets its line from the runs that were kept.
  function startHook() {
    if (hookOn) return;
    hookOn = true;
    try {
      if (!v8 || !v8.promiseHooks || typeof v8.promiseHooks.createHook !== 'function') return;
      v8.promiseHooks.createHook({
        init: function keep(promise) {
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          if ((seed >>> 0) % SAMPLE !== 0) return;
          var limit = Error.stackTraceLimit;
          try {
            Error.stackTraceLimit = AWAIT_FRAMES;
            var holder = {};
            Error.captureStackTrace(holder, keep);
            awaited.set(promise, holder);
          } catch (e) {
          } finally {
            Error.stackTraceLimit = limit;
          }
        },
        before: function (promise) {
          current = promise;
        },
        after: function () {
          current = undefined;
        },
      });
    } catch (e) {}
  }

  function read(sites, own, packages) {
    for (var i = 0; i < sites.length; i++) {
      var site = sites[i];
      var file = site.getFileName ? site.getFileName() : undefined;
      if (typeof file !== 'string' || file === '') continue;
      var line = site.getLineNumber();
      var column = site.getColumnNumber();
      if (typeof line !== 'number') continue;
      var frame = mapped(file, line, typeof column === 'number' ? column : 1);
      addPackage(packages, frame.file);
      addPackage(packages, file);
      if (own.length < MAX_FRAMES) {
        var where = ownPath(frame.file);
        if (where !== undefined) own.push(where + ':' + frame.line);
      }
    }
  }

  function addPackage(packages, file) {
    if (packages.length >= MAX_PACKAGES) return;
    var text = file.replace(/\\/g, '/');
    var at = text.lastIndexOf('/node_modules/');
    if (at === -1) return;
    var parts = text.slice(at + '/node_modules/'.length).split('/');
    var name = parts[0] && parts[0].charAt(0) === '@' ? parts[0] + '/' + parts[1] : parts[0];
    if (!name || name === '.pnpm' || name.charAt(0) === '.' || NOT_PACKAGES.indexOf(name) !== -1) return;
    if (packages.indexOf(name) === -1) packages.push(name);
  }

  function ownPath(file) {
    if (file === self || file.indexOf('/node_modules/') !== -1 || file.indexOf('\\node_modules\\') !== -1) return undefined;
    if (/^(?:node|internal|bun):/.test(file) || file.indexOf('[turbopack]') !== -1 || file.indexOf('webpack/runtime') !== -1) return undefined;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(file)) return file;
    if (!path.isAbsolute(file)) return file;
    var base = root !== '' && isInside(root, file) ? root : isInside(cwd, file) ? cwd : undefined;
    if (base === undefined) return undefined;
    return path.relative(base, file).split(path.sep).join('/');
  }

  function isInside(dir, file) {
    var relative = path.relative(dir, file);
    return relative !== '' && relative.slice(0, 2) !== '..' && !path.isAbsolute(relative);
  }

  function mapped(file, line, column) {
    var key = file + ':' + line + ':' + column;
    var known = frames.get(key);
    if (known !== undefined) return known;
    var result = { file: toPath(file), line: line };
    try {
      var map = mapFor(result.file);
      if (map) {
        var entry = map.sourceMap.findEntry(line - 1, column - 1);
        if (entry && typeof entry.originalSource === 'string' && typeof entry.originalLine === 'number') {
          result = { file: sourceFile(map, entry.originalSource), line: entry.originalLine + 1 };
        }
      }
    } catch (e) {}
    if (frames.size < 50000) frames.set(key, result);
    return result;
  }

  function toPath(file) {
    if (file.slice(0, 7) === 'file://') {
      try {
        return url.fileURLToPath(file);
      } catch (e) {
        return file;
      }
    }
    return file;
  }

  function sourceFile(map, source) {
    if (source.slice(0, 7) === 'file://') return toPath(source);
    if (/^[a-z][a-z0-9+.-]*:/i.test(source)) return source;
    if (path.isAbsolute(source)) return source;
    return path.resolve(map.dir, (map.root || '') + source);
  }

  function mapFor(file) {
    if (maps.has(file)) return maps.get(file);
    var found = null;
    try {
      if (path.isAbsolute(file) && typeof Module.SourceMap === 'function') {
        var text = fs.readFileSync(file, 'utf8');
        var match = /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/.exec(text.slice(-4096)) ||
          /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/.exec(text);
        if (match) {
          var where = match[1];
          var payload;
          var dir = path.dirname(file);
          if (where.slice(0, 5) === 'data:') {
            var comma = where.indexOf(',');
            var body = where.slice(comma + 1);
            payload = JSON.parse(/;base64/.test(where.slice(0, comma)) ? Buffer.from(body, 'base64').toString('utf8') : decodeURIComponent(body));
          } else {
            var mapFile = path.resolve(dir, decodeURIComponent(where));
            payload = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
            dir = path.dirname(mapFile);
          }
          var root = typeof payload.sourceRoot === 'string' && payload.sourceRoot !== '' ? payload.sourceRoot.replace(/\/?$/, '/') : '';
          found = { sourceMap: new Module.SourceMap(payload), dir: dir, root: root };
        }
      }
    } catch (e) {
      found = null;
    }
    maps.set(file, found);
    return found;
  }

  // The app's own pg, found from its folder, and any pg loaded later through require.
  try {
    patch(require(require.resolve('pg', { paths: [cwd] })));
  } catch (e) {}
  try {
    var load = Module._load;
    if (typeof load === 'function') {
      Module._load = function (request) {
        var exported = load.apply(this, arguments);
        if (request === 'pg' || request === 'pg/lib/index.js') patch(exported);
        return exported;
      };
    }
  } catch (e) {}
})();
`;
