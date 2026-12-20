/**
 * The query-source preload (spec F1b, and §13 D6c, B6h): a small CommonJS file pairrun loads into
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
        // Spans from the Client only: a Pool's query runs on one of its clients (D6c).
        if (typeof C === 'function' && C.prototype) wrap(C.prototype, i % 2 === 0);
      }
    } catch (e) {}
  }

  function wrap(proto, spans) {
    var original = proto.query;
    if (typeof original !== 'function' || original[MARK]) return;
    var wrapped = function (config) {
      var tagged;
      try {
        tagged = tag(config);
      } catch (e) {
        tagged = undefined;
      }
      var args = Array.prototype.slice.call(arguments);
      if (tagged !== undefined) args[0] = tagged;
      var text = spans && OTEL ? pgText(config) : undefined;
      if (text === undefined) return original.apply(this, args);
      return spanCall('postgresql', text, this, original, args);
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


  // ---------------------------------------------------------------- spans (spec §13 D6c)
  // With PAIRRUN_OTEL_URL set, database calls and outgoing HTTP calls become OTLP spans,
  // sent to pairrun's receiver every 100 ms. Never throws into the app.
  var OTEL;
  try {
    OTEL = process.env.PAIRRUN_OTEL_URL ? new url.URL(process.env.PAIRRUN_OTEL_URL) : undefined;
  } catch (e) {
    OTEL = undefined;
  }
  var OTEL_HOST = OTEL ? OTEL.hostname + ':' + (OTEL.port || '80') : '';
  var queue = [];
  var MAX_QUEUE = 2000;
  var http;
  var perf = globalThis.performance;

  function now() {
    try {
      return perf.timeOrigin + perf.now();
    } catch (e) {
      return Date.now();
    }
  }

  function hex(bytes) {
    var out = '';
    for (var i = 0; i < bytes; i++) out += ((Math.random() * 256) | 0).toString(16).padStart(2, '0');
    return out;
  }

  function nanos(ms) {
    var whole = Math.floor(ms);
    return String(whole) + String(Math.round((ms - whole) * 1e6)).padStart(6, '0');
  }

  function attribute(key, value) {
    if (typeof value === 'number') return { key: key, value: Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value } };
    if (typeof value === 'boolean') return { key: key, value: { boolValue: value } };
    return { key: key, value: { stringValue: String(value) } };
  }

  function emit(name, start, end, attributes, info, error) {
    if (!OTEL) return;
    if (queue.length >= MAX_QUEUE) queue.shift();
    var list = [];
    for (var k in attributes) if (attributes[k] !== undefined) list.push(attribute(k, attributes[k]));
    if (info && info.frames.length > 0) list.push(attribute('pairrun.source', info.frames.join('\n')));
    if (info && info.packages.length > 0) list.push(attribute('pairrun.packages', info.packages.join(',')));
    if (error) list.push(attribute('error.type', String((error && error.code) || (error && error.name) || 'error')));
    queue.push({
      traceId: hex(16),
      spanId: hex(8),
      name: name,
      kind: 3,
      startTimeUnixNano: nanos(start),
      endTimeUnixNano: nanos(end),
      attributes: list,
      status: { code: error ? 2 : 0 },
    });
  }

  function send(path, body, done) {
    try {
      http = http || require('http');
      var request = http.request(
        { host: OTEL.hostname, port: OTEL.port || 80, path: path, method: 'POST', agent: false,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
        function (response) {
          response.resume();
          response.on('end', function () { if (done) done(); });
        }
      );
      request.on('error', function () { if (done) done(); });
      request.on('socket', function (socket) { try { socket.unref(); } catch (e) {} });
      request.end(body);
    } catch (e) {
      if (done) done();
    }
  }

  function flush() {
    try {
      patchLate();
      if (queue.length === 0) return;
      var spans = queue;
      queue = [];
      send('/v1/traces', JSON.stringify({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: 'pairrun' }, spans: spans }] }] }));
    } catch (e) {}
  }

  function safeCallers() {
    try {
      return callers();
    } catch (e) {
      return undefined;
    }
  }

  function lastFunction(args) {
    for (var i = args.length - 1; i >= 0; i--) if (typeof args[i] === 'function') return i;
    return -1;
  }

  // Runs one database call and records it: through its callback, its promise, its 'end'
  // event, or the call itself for synchronous drivers.
  function spanCall(system, text, self, original, args) {
    var info = safeCallers();
    var start = now();
    var finished = false;
    function finish(error) {
      if (finished) return;
      finished = true;
      try {
        emit(system, start, now(), { 'db.system.name': system, 'db.query.text': text }, info, error);
      } catch (e) {}
    }
    var at = lastFunction(args);
    if (at !== -1) {
      var callback = args[at];
      args[at] = function (error) {
        finish(error || undefined);
        return callback.apply(this, arguments);
      };
    }
    var result;
    try {
      result = original.apply(self, args);
    } catch (error) {
      finish(error);
      throw error;
    }
    if (at === -1) {
      try {
        if (result && typeof result.then === 'function') {
          result.then(function () { finish(); }, function (error) { finish(error || true); });
        } else if (result && typeof result.once === 'function' && typeof result.emit === 'function') {
          result.once('end', function () { finish(); });
        } else finish();
      } catch (e) {
        finish();
      }
    }
    return result;
  }

  function pgText(config) {
    if (typeof config === 'string') return config;
    if (config && typeof config === 'object' && typeof config.submit !== 'function' && typeof config.text === 'string') return config.text;
    return undefined;
  }

  function wrapMethods(proto, names, system, textOf) {
    if (!proto) return;
    for (var i = 0; i < names.length; i++) {
      (function (name) {
        var original = proto[name];
        if (typeof original !== 'function' || original[MARK]) return;
        var wrapped = function () {
          var text;
          try {
            text = textOf(this, arguments);
          } catch (e) {
            text = undefined;
          }
          if (typeof text !== 'string' || text === '') return original.apply(this, arguments);
          return spanCall(system, text, this, original, Array.prototype.slice.call(arguments));
        };
        wrapped[MARK] = true;
        try {
          proto[name] = wrapped;
        } catch (e) {}
      })(names[i]);
    }
  }

  function firstText(_self, args) {
    var first = args[0];
    if (typeof first === 'string') return first;
    if (first && typeof first === 'object' && typeof first.sql === 'string') return first.sql;
    return undefined;
  }

  function patchMysql2(mysql2) {
    try {
      var C = mysql2 && (mysql2.Connection || (mysql2.default && mysql2.default.Connection));
      if (typeof C === 'function') wrapMethods(C.prototype, ['query', 'execute'], 'mysql', firstText);
    } catch (e) {}
  }

  function patchMysql(Connection) {
    try {
      if (typeof Connection === 'function') wrapMethods(Connection.prototype, ['query'], 'mysql', firstText);
    } catch (e) {}
  }

  function patchBetterSqlite(Database) {
    try {
      if (typeof Database !== 'function' || !Database.prototype) return;
      wrapMethods(Database.prototype, ['exec'], 'sqlite', firstText);
      var prepare = Database.prototype.prepare;
      if (typeof prepare !== 'function' || prepare[MARK]) return;
      var wrappedPrepare = function () {
        var statement = prepare.apply(this, arguments);
        try {
          wrapMethods(Object.getPrototypeOf(statement), ['run', 'get', 'all', 'iterate'], 'sqlite', function (self) { return self.source; });
        } catch (e) {}
        return statement;
      };
      wrappedPrepare[MARK] = true;
      Database.prototype.prepare = wrappedPrepare;
    } catch (e) {}
  }

  function patchSqlite3(sqlite3) {
    try {
      if (!sqlite3) return;
      // Database.run/get/all/each make a Statement and call it: only Statements count.
      if (sqlite3.Statement) wrapMethods(sqlite3.Statement.prototype, ['run', 'get', 'all', 'each'], 'sqlite', function (self) { return self.sql; });
      if (sqlite3.Database) wrapMethods(sqlite3.Database.prototype, ['exec'], 'sqlite', firstText);
    } catch (e) {}
  }

  function patchNodeSqlite(sqlite) {
    try {
      if (!sqlite) return;
      if (sqlite.StatementSync) wrapMethods(sqlite.StatementSync.prototype, ['run', 'get', 'all', 'iterate'], 'sqlite', function (self) { return self.sourceSQL; });
      if (sqlite.DatabaseSync) wrapMethods(sqlite.DatabaseSync.prototype, ['exec'], 'sqlite', firstText);
    } catch (e) {}
  }

  function fromApp(name) {
    try {
      return require(require.resolve(name, { paths: [cwd] }));
    } catch (e) {
      return undefined;
    }
  }

  // node:sqlite is patched once something has loaded it (loading it here would print
  // Node's experimental warning in apps that don't use it); ESM imports skip Module._load,
  // so the flush timer looks too.
  var nodeSqliteDone = false;
  function patchLate() {
    if (nodeSqliteDone) return;
    try {
      var list = process.moduleLoadList || [];
      for (var i = 0; i < list.length; i++) {
        if (/^NativeModule sqlite$|^Internal Binding sqlite$/.test(list[i])) {
          nodeSqliteDone = true;
          patchNodeSqlite(process.getBuiltinModule ? process.getBuiltinModule('node:sqlite') : require('node:sqlite'));
          return;
        }
      }
    } catch (e) {}
  }

  // Outgoing HTTP calls, from Node's diagnostics channels: the http module and fetch.
  function watchHttp() {
    var dc;
    try {
      dc = require('diagnostics_channel');
    } catch (e) {
      return;
    }
    var started = new WeakMap();
    function on(name, listener) {
      try {
        dc.subscribe(name, function (message) {
          try {
            listener(message);
          } catch (e) {}
        });
      } catch (e) {}
    }
    function record(key, method, target) {
      if (!key || !target) return;
      var host;
      try {
        var parsed = new url.URL(target);
        host = parsed.hostname + ':' + (parsed.port || (parsed.protocol === 'https:' ? '443' : '80'));
      } catch (e) {
        return;
      }
      if (host === OTEL_HOST) return;
      started.set(key, { method: method, url: target, start: now(), info: safeCallers() });
    }
    function done(key, status, error) {
      var call = started.get(key);
      if (!call) return;
      started.delete(key);
      emit(call.method, call.start, now(), {
        'http.request.method': call.method,
        'url.full': call.url,
        'http.response.status_code': status,
      }, call.info, error);
    }
    on('http.client.request.start', function (m) {
      var r = m.request;
      var host = (r.getHeader && r.getHeader('host')) || r.host;
      record(r, r.method, (r.protocol || 'http:') + '//' + host + (r.path || '/'));
    });
    on('http.client.response.finish', function (m) {
      done(m.request, m.response && m.response.statusCode);
    });
    on('http.client.request.error', function (m) {
      done(m.request, undefined, m.error || true);
    });
    on('undici:request:create', function (m) {
      var r = m.request;
      record(r, r.method, String(r.origin) + (r.path || '/'));
    });
    on('undici:request:headers', function (m) {
      done(m.request, m.response && m.response.statusCode);
    });
    on('undici:request:error', function (m) {
      done(m.request, undefined, m.error || true);
    });
  }

  // ---------------------------------------------------------------- control channel
  // pairrun asks, through a long poll on the receiver: to start or take V8's function coverage
  // around a diagnostic run, with a CPU profile (B6h, F3); for the heap after garbage
  // collection (D4.3); to start or take a sampling heap profile (F4). Only when
  // PAIRRUN_CONTROL is set.
  function watchCoverage() {
    var inspector;
    var session;
    try {
      inspector = require('inspector');
      session = new inspector.Session();
      session.connect();
    } catch (e) {
      return;
    }
    // The callback runs on the next turn: a second post from inside a callback (two garbage
    // collections in a row) never completes and keeps the process from ending (found in M24).
    function post(method, params, callback) {
      try {
        session.post(method, params || {}, function (error, result) {
          setImmediate(function () {
            try {
              callback(error, result);
            } catch (e) {}
          });
        });
      } catch (e) {
        callback(e);
      }
    }
    function report(result) {
      var scripts = [];
      var loaded = [];
      var list = (result && result.result) || [];
      for (var i = 0; i < list.length; i++) {
        var script = list[i];
        if (typeof script.url !== 'string' || script.url.slice(0, 7) !== 'file://' || script.url.indexOf('/node_modules/') !== -1 || script.url === url.pathToFileURL(self).href) continue;
        var ran = [];
        for (var j = 0; j < script.functions.length; j++) {
          var range = script.functions[j].ranges[0];
          if (range && range.count > 0) ran.push([range.startOffset, range.endOffset]);
        }
        if (ran.length > 0) scripts.push({ url: script.url, ran: ran });
        else loaded.push(script.url);
      }
      return { pid: process.pid, scripts: scripts, loaded: loaded };
    }
    var profiling = false;
    function collect(done) {
      post('HeapProfiler.collectGarbage', {}, function () {
        post('HeapProfiler.collectGarbage', {}, function () { done(); });
      });
    }
    function answer(fields) {
      fields.pid = process.pid;
      var body;
      try {
        body = JSON.stringify(fields);
      } catch (e) {
        body = JSON.stringify({ pid: process.pid, reply: fields.reply });
      }
      send('/pairrun/v1/coverage', body, poll);
    }
    function frameOf(callFrame) {
      return { functionName: callFrame.functionName, url: callFrame.url, lineNumber: callFrame.lineNumber, columnNumber: callFrame.columnNumber };
    }
    // F3: V8's profile with each node's sample count; the samples list stays here.
    function cpuProfile(profile) {
      var hits = {};
      var samples = profile.samples || [];
      for (var i = 0; i < samples.length; i++) hits[samples[i]] = (hits[samples[i]] || 0) + 1;
      var nodes = [];
      for (var j = 0; j < profile.nodes.length; j++) {
        var node = profile.nodes[j];
        nodes.push({ id: node.id, callFrame: frameOf(node.callFrame), hitCount: samples.length > 0 ? hits[node.id] || 0 : node.hitCount || 0, children: node.children || [] });
      }
      return { startTime: profile.startTime, endTime: profile.endTime, nodes: nodes };
    }
    // F4: the sampling heap profile without the branches that hold nothing alive.
    function liveTree(node) {
      var children = [];
      var bytes = node.selfSize || 0;
      var list = node.children || [];
      for (var i = 0; i < list.length; i++) {
        var child = liveTree(list[i]);
        if (child) {
          children.push(child);
          bytes += child.bytes;
        }
      }
      if (bytes === 0) return null;
      return { callFrame: frameOf(node.callFrame), selfSize: node.selfSize || 0, children: children, bytes: bytes };
    }
    function functionRanges(coverage) {
      var scripts = [];
      var list = (coverage && coverage.result) || [];
      for (var i = 0; i < list.length; i++) {
        var script = list[i];
        if (typeof script.url !== 'string' || script.url.slice(0, 7) !== 'file://' || script.url.indexOf('/node_modules/') !== -1 || script.url === url.pathToFileURL(self).href) continue;
        var ranges = [];
        for (var j = 0; j < script.functions.length; j++) {
          var range = script.functions[j].ranges[0];
          if (range) ranges.push([range.startOffset, range.endOffset]);
        }
        if (ranges.length > 0) scripts.push({ url: script.url, ranges: ranges });
      }
      return scripts;
    }
    function poll() {
      try {
        http = http || require('http');
        var request = http.request(
          { host: OTEL.hostname, port: OTEL.port || 80, path: '/pairrun/v1/coverage', method: 'GET', agent: false,
            headers: { 'x-pairrun-pid': String(process.pid) } },
          function (response) {
            var text = '';
            response.setEncoding('utf8');
            response.on('data', function (chunk) { text += chunk; });
            response.on('end', function () {
              var message;
              try {
                message = JSON.parse(text) || {};
              } catch (e) {
                message = {};
              }
              var command = message.command;
              if (command === 'start') {
                post('Profiler.enable', {}, function () {
                  post('Profiler.startPreciseCoverage', { callCount: true, detailed: false }, function () {
                    if (!message.profile) return poll();
                    // F3: a CPU profile alongside, sampled every 250 µs.
                    post('Profiler.setSamplingInterval', { interval: 250 }, function () {
                      post('Profiler.start', {}, function (error) {
                        profiling = !error;
                        poll();
                      });
                    });
                  });
                });
              } else if (command === 'take') {
                post('Profiler.takePreciseCoverage', {}, function (error, result) {
                  var body = error ? { pid: process.pid, scripts: [], loaded: [] } : report(result);
                  var finish = function () {
                    post('Profiler.stopPreciseCoverage', {}, function () {
                      send('/pairrun/v1/coverage', JSON.stringify(body), poll);
                    });
                  };
                  if (!profiling) return finish();
                  profiling = false;
                  post('Profiler.stop', {}, function (stopError, stopped) {
                    if (!stopError && stopped && stopped.profile) {
                      try {
                        body.profile = cpuProfile(stopped.profile);
                      } catch (e) {}
                    }
                    finish();
                  });
                });
              } else if (command === 'heap') {
                collect(function () {
                  var bytes;
                  try {
                    bytes = v8 ? v8.getHeapStatistics().used_heap_size : process.memoryUsage().heapUsed;
                  } catch (e) {
                    bytes = undefined;
                  }
                  answer({ reply: 'heap', bytes: bytes });
                });
              } else if (command === 'heap-sampling-start') {
                post('HeapProfiler.enable', {}, function () {
                  collect(function () {
                    post('HeapProfiler.startSampling', { samplingInterval: 32768 }, function () {
                      answer({ reply: 'heap-sampling-start' });
                    });
                  });
                });
              } else if (command === 'heap-sampling-take') {
                collect(function () {
                  post('HeapProfiler.getSamplingProfile', {}, function (error, result) {
                    var profile;
                    try {
                      profile = !error && result && result.profile ? { head: liveTree(result.profile.head) || { callFrame: {}, selfSize: 0 } } : undefined;
                    } catch (e) {
                      profile = undefined;
                    }
                    post('HeapProfiler.stopSampling', {}, function () {
                      // Where the app's functions are, so pairrun can place the ones that allocated.
                      post('Profiler.enable', {}, function () {
                        post('Profiler.getBestEffortCoverage', {}, function (coverageError, coverage) {
                          answer({ reply: 'heap-sampling-take', profile: profile, scripts: coverageError ? [] : functionRanges(coverage) });
                        });
                      });
                    });
                  });
                });
              } else later();
            });
          }
        );
        request.on('error', later);
        request.on('socket', function (socket) { try { socket.unref(); } catch (e) {} });
        request.end();
      } catch (e) {
        later();
      }
    }
    var waiting = false;
    function later() {
      if (waiting) return;
      waiting = true;
      var timer = setTimeout(function () {
        waiting = false;
        poll();
      }, 1000);
      if (timer.unref) timer.unref();
    }
    poll();
  }

  if (OTEL) {
    patchMysql2(fromApp('mysql2'));
    patchMysql(fromApp('mysql/lib/Connection'));
    patchBetterSqlite(fromApp('better-sqlite3'));
    patchSqlite3(fromApp('sqlite3'));
    watchHttp();
    try {
      var timer = setInterval(flush, 100);
      if (timer.unref) timer.unref();
    } catch (e) {}
    if (process.env.PAIRRUN_CONTROL === '1') watchCoverage();
  }

  // The app's own pg, found from its folder, and any pg (or other driver) loaded later.
  try {
    patch(require(require.resolve('pg', { paths: [cwd] })));
  } catch (e) {}
  try {
    var load = Module._load;
    if (typeof load === 'function') {
      Module._load = function (request) {
        var exported = load.apply(this, arguments);
        try {
          if (request === 'pg' || request === 'pg/lib/index.js') patch(exported);
          else if (OTEL) {
            if (request === 'mysql2' || request === 'mysql2/promise') patchMysql2(request === 'mysql2' ? exported : fromApp('mysql2'));
            else if (request === 'mysql') patchMysql(fromApp('mysql/lib/Connection'));
            else if (request === 'better-sqlite3') patchBetterSqlite(exported);
            else if (request === 'sqlite3') patchSqlite3(exported);
            else if (request === 'node:sqlite' || request === 'sqlite') {
              nodeSqliteDone = true;
              patchNodeSqlite(exported);
            }
          }
        } catch (e) {}
        return exported;
      };
    }
  } catch (e) {}
})();
`;
