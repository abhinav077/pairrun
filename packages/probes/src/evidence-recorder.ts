/**
 * Records a diagnostic run's evidence for finding causes (spec F2, F9), over
 * the Chrome DevTools Protocol, per step:
 * - who sent each request: its initiator stack, async callers included;
 * - each error's stack: an uncaught exception's, and for a console error both
 *   where it was logged and where the Error it logged was thrown;
 * - which code ran: V8's precise coverage, taken (and reset) at each step's end;
 * - the LCP element of the flow's first page load, and the step's screenshot
 *   (the runner takes it and hands over the file).
 *
 * Nothing is mapped while the flow runs; result() maps it all through the
 * app's source maps afterwards. The session is described structurally, so this
 * package doesn't depend on Playwright and can be tested with a fake.
 */

import type {
  ErrorEvidence,
  LcpElement,
  RequestEvidence,
  RunEvidence,
  SourceFrame,
  StepEvidence,
} from './evidence.js';
import type { ErrorKind } from './network-recorder.js';
import { afterLoadStep } from './collector.js';
import { normalizeMessage } from './normalize-message.js';
import { FunctionLocator, summarizeCpuProfiles, type V8CpuProfile } from './profiles.js';
import { requestKey } from './normalize-url.js';
import { ranLines, toRanges, type CoverageRange, type SourceMaps } from './source-maps.js';

/** The parts of a Playwright `CDPSession` the recorder uses. */
export interface CdpSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (params: unknown) => void): unknown;
}

/** A frame as Chrome reports it: 0-based line and column in the built script. */
interface RawFrame {
  readonly url: string;
  readonly line: number;
  readonly column: number;
  readonly fn: string;
}

interface RawRequest {
  readonly step: string;
  readonly key: string;
  readonly host?: string;
  readonly frames: readonly RawFrame[];
}

interface RawError {
  readonly step: string;
  readonly kind: ErrorKind;
  readonly message: string;
  readonly stacks: readonly (readonly RawFrame[])[];
}

interface CoverageSnapshot {
  readonly step: string;
  readonly scripts: readonly { readonly url: string; readonly ranges: readonly CoverageRange[] }[];
}

/** Frames kept per stack: enough to reach the app's own callers. */
const MAX_FRAMES = 30;
/** Stacks kept per request key and step. */
const MAX_STACKS_PER_KEY = 3;
/** The CPU profile's sampling interval (F3), µs. */
export const PROFILE_INTERVAL_US = 250;

/** Name of the function the page calls with its LCP element (LCP_SCRIPT). */
export const LCP_BINDING = '__pairrunLcp';

/** Watches the page's LCP and reports the latest element's selector and picture. */
export const LCP_SCRIPT = `
(() => {
  if (typeof PerformanceObserver !== 'function') return;
  const selector = (element) => {
    const parts = [];
    for (let node = element; node && node.nodeType === 1 && parts.length < 4; node = node.parentElement) {
      let part = node.tagName.toLowerCase();
      if (node.id) { parts.unshift(part + '#' + node.id); break; }
      const classes = [...node.classList].slice(0, 2);
      if (classes.length > 0) part += '.' + classes.join('.');
      parts.unshift(part);
    }
    return parts.join(' > ');
  };
  try {
    new PerformanceObserver((list) => {
      const entry = list.getEntries().at(-1);
      const send = window[${JSON.stringify(LCP_BINDING)}];
      if (!entry || typeof send !== 'function') return;
      send({
        timeOrigin: performance.timeOrigin,
        selector: entry.element ? selector(entry.element) : '',
        url: entry.url || '',
      }).catch(() => {});
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
})();
`;

export class EvidenceRecorder {
  readonly #appOrigin: string;
  readonly #maps: SourceMaps;
  readonly #coverage: boolean;
  readonly #sessions: CdpSessionLike[] = [];
  readonly #requests: RawRequest[] = [];
  readonly #errors: RawError[] = [];
  readonly #snapshots: CoverageSnapshot[] = [];
  readonly #screenshots = new Map<string, string>();
  readonly #steps: string[] = [''];
  readonly #lcp = new Map<number, LcpElement>();
  /** Per page load (its `timeOrigin`): the step its first LCP element came in. */
  readonly #lcpSteps = new Map<number, string>();
  readonly #profile: boolean;
  readonly #profiles: V8CpuProfile[] = [];
  /** Each script's function ranges, from the coverage: where each function starts and ends. */
  readonly #functions = new Map<string, Set<string>>();
  #step = '';

  constructor(
    appOrigin: string,
    maps: SourceMaps,
    options: {
      readonly coverage?: boolean;
      /** Record a CPU profile alongside the coverage (F3; diagnostic runs). */
      readonly profile?: boolean;
    } = {},
  ) {
    this.#appOrigin = appOrigin;
    this.#maps = maps;
    this.#coverage = options.coverage !== false;
    this.#profile = this.#coverage && options.profile === true;
  }

  /** Call on a fresh context, before any page opens: watches each page's LCP element. */
  async attachContext(context: {
    exposeBinding(
      name: string,
      callback: (source: unknown, arg: unknown) => unknown,
    ): Promise<unknown>;
    addInitScript(script: { content: string }): Promise<unknown>;
  }): Promise<void> {
    await context.exposeBinding(LCP_BINDING, (_source, arg) => {
      this.recordLcp(arg);
    });
    await context.addInitScript({ content: LCP_SCRIPT });
  }

  /** The LCP report the page sends through LCP_BINDING. */
  recordLcp(report: unknown): void {
    if (typeof report !== 'object' || report === null) return;
    const r = report as Record<string, unknown>;
    if (typeof r['timeOrigin'] !== 'number' || typeof r['selector'] !== 'string') return;
    const url = typeof r['url'] === 'string' && r['url'] !== '' ? r['url'] : undefined;
    // The same rule as for the LCP itself (RunCollector.record).
    if (afterLoadStep(this.#lcpSteps.get(r['timeOrigin']), this.#step)) return;
    if (!this.#lcpSteps.has(r['timeOrigin'])) this.#lcpSteps.set(r['timeOrigin'], this.#step);
    this.#lcp.set(r['timeOrigin'], {
      selector: r['selector'],
      ...(url === undefined ? {} : { url }),
    });
  }

  /** Call for each page, before it loads anything. */
  async attach(session: CdpSessionLike): Promise<void> {
    this.#sessions.push(session);
    session.on('Network.requestWillBeSent', (params) => {
      this.#onRequest(params);
    });
    session.on('Runtime.exceptionThrown', (params) => {
      this.#onException(params);
    });
    session.on('Runtime.consoleAPICalled', (params) => {
      this.#onConsole(params);
    });
    await session.send('Runtime.enable');
    await session.send('Runtime.setAsyncCallStackDepth', { maxDepth: 16 });
    await session.send('Network.enable');
    if (this.#coverage) {
      await session.send('Profiler.enable');
      await session.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    }
    if (this.#profile) {
      await session.send('Profiler.setSamplingInterval', { interval: PROFILE_INTERVAL_US });
      await session.send('Profiler.start');
    }
  }

  startStep(name: string): void {
    this.#step = name;
    if (!this.#steps.includes(name)) this.#steps.push(name);
  }

  endStep(): void {
    this.#step = '';
  }

  /** The code that ran since the last call, filed under the current step. Never throws. */
  async takeCoverage(): Promise<void> {
    if (!this.#coverage) return;
    const step = this.#step;
    for (const session of this.#sessions) {
      try {
        const taken = (await session.send('Profiler.takePreciseCoverage')) as {
          result?: { url?: string; functions?: { ranges?: CoverageRange[] }[] }[];
        };
        const scripts = (taken.result ?? [])
          .filter((script) => /^https?:/.test(script.url ?? ''))
          .map((script) => ({
            url: script.url ?? '',
            ranges: (script.functions ?? []).flatMap((fn) => fn.ranges ?? []),
          }));
        this.#snapshots.push({ step, scripts });
        if (this.#profile) {
          for (const script of taken.result ?? []) {
            if (!this.#isOwnScript(script.url ?? '')) continue;
            let known = this.#functions.get(script.url ?? '');
            if (known === undefined) this.#functions.set(script.url ?? '', (known = new Set()));
            for (const fn of script.functions ?? []) {
              const range = fn.ranges?.[0];
              if (range !== undefined) {
                known.add(`${String(range.startOffset)}:${String(range.endOffset)}`);
              }
            }
          }
          // The profile so far, then a new one: a page closed later keeps what it had.
          const stopped = (await session.send('Profiler.stop')) as { profile?: V8CpuProfile };
          if (stopped.profile !== undefined) this.#profiles.push(stopped.profile);
          await session.send('Profiler.start');
        }
      } catch {
        // A closed page has nothing more to say.
      }
    }
  }

  /** The step's screenshot, saved by the runner. */
  recordScreenshot(step: string, path: string): void {
    this.#screenshots.set(step, path);
  }

  /** Everything recorded, mapped to the app's original files. */
  async result(): Promise<RunEvidence> {
    const loaded = new Set<string>();
    const ran = new Map<string, Map<string, Set<number>>>();
    const ranPackages = new Map<string, Set<string>>();
    for (const snapshot of this.#snapshots) {
      for (const script of snapshot.scripts) {
        const loadedScript = await this.#maps.load(script.url);
        if (loadedScript === undefined) continue;
        for (const source of loadedScript.sources) loaded.add(source);
        let files = ran.get(snapshot.step);
        if (files === undefined) ran.set(snapshot.step, (files = new Map<string, Set<number>>()));
        let packages = ranPackages.get(snapshot.step);
        if (packages === undefined) ranPackages.set(snapshot.step, (packages = new Set<string>()));
        for (const [file, lines] of ranLines(loadedScript, script.ranges, packages)) {
          const all = files.get(file) ?? new Set<number>();
          for (const line of lines) all.add(line);
          files.set(file, all);
        }
      }
    }
    const steps: StepEvidence[] = [];
    for (const step of this.#steps) {
      const requests = await this.#mapRequests(this.#requests.filter((r) => r.step === step));
      const errors = await this.#mapErrors(this.#errors.filter((e) => e.step === step));
      const ranHere = Object.fromEntries(
        [...(ran.get(step) ?? new Map<string, Set<number>>())].map(([file, lines]) => [
          file,
          toRanges(lines),
        ]),
      );
      const screenshot = this.#screenshots.get(step);
      if (
        step === '' &&
        requests.length === 0 &&
        errors.length === 0 &&
        Object.keys(ranHere).length === 0
      ) {
        continue;
      }
      const packages = [...(ranPackages.get(step) ?? [])].sort();
      steps.push({
        step,
        requests,
        errors,
        ran: ranHere,
        ...(packages.length === 0 ? {} : { packages }),
        ...(screenshot === undefined ? {} : { screenshot }),
      });
    }
    const first = Math.min(...this.#lcp.keys());
    const lcp = this.#lcp.get(first);
    const cpu = this.#profiles.length === 0 ? undefined : await this.#cpu();
    return {
      steps,
      ...(lcp === undefined ? {} : { lcp }),
      loaded: [...loaded].sort(),
      ...(cpu === undefined ? {} : { cpu }),
    };
  }

  /** The CPU profiles of all pages and steps, summarised by the app's functions (F3). */
  async #cpu(): Promise<RunEvidence['cpu']> {
    const locator = new FunctionLocator(this.#maps, {
      isOwnScript: (url) => this.#isOwnScript(url),
    });
    for (const [url, ranges] of this.#functions) {
      locator.addRanges(
        url,
        [...ranges].map((range) => {
          const [start, end] = range.split(':').map(Number);
          return [start ?? 0, end ?? 0] as const;
        }),
      );
    }
    return summarizeCpuProfiles(this.#profiles, locator).catch(() => undefined);
  }

  async #mapRequests(raw: readonly RawRequest[]): Promise<RequestEvidence[]> {
    const result: RequestEvidence[] = [];
    const perKey = new Map<string, number>();
    for (const request of raw) {
      const seen = perKey.get(request.key) ?? 0;
      if (seen >= MAX_STACKS_PER_KEY) continue;
      perKey.set(request.key, seen + 1);
      const { frames, packages, packageFirst } = await this.#mapStack(request.frames);
      result.push({
        key: request.key,
        ...(request.host === undefined ? {} : { host: request.host }),
        frames,
        ...(packages.length === 0 ? {} : { packages }),
        ...(packageFirst ? { packageFirst: true as const } : {}),
      });
    }
    return result;
  }

  async #mapErrors(raw: readonly RawError[]): Promise<ErrorEvidence[]> {
    const result: ErrorEvidence[] = [];
    for (const error of raw) {
      if (result.some((e) => e.kind === error.kind && e.message === error.message)) continue;
      const stacks: SourceFrame[][] = [];
      const packages: string[] = [];
      let packageFirst: boolean | undefined;
      for (const stack of error.stacks) {
        const mapped = await this.#mapStack(stack);
        if (mapped.frames.length > 0) stacks.push(mapped.frames);
        for (const name of mapped.packages) if (!packages.includes(name)) packages.push(name);
        if (mapped.frames.length > 0 || mapped.packages.length > 0) {
          packageFirst ??= mapped.packageFirst;
        }
      }
      result.push({
        kind: error.kind,
        message: error.message,
        stacks,
        ...(packages.length === 0 ? {} : { packages }),
        ...(packageFirst === true ? { packageFirst: true as const } : {}),
      });
    }
    return result;
  }

  /**
   * The app's own frames, in order (dependencies and unmapped frames left out), and the npm
   * packages whose code is on the stack, innermost first (F10).
   */
  async #mapStack(
    frames: readonly RawFrame[],
  ): Promise<{ frames: SourceFrame[]; packages: string[]; packageFirst: boolean }> {
    const mapped: SourceFrame[] = [];
    const packages: string[] = [];
    let packageFirst = false;
    for (const frame of frames) {
      if (!this.#isOwnScript(frame.url)) continue;
      const source = await this.#maps.frame(frame.url, frame.line, frame.column, frame.fn);
      if (source !== undefined) {
        mapped.push(source);
        continue;
      }
      const pkg = await this.#maps.packageAt(frame.url, frame.line, frame.column);
      if (pkg === undefined) continue;
      if (mapped.length === 0 && packages.length === 0) packageFirst = true;
      if (!packages.includes(pkg)) packages.push(pkg);
    }
    return { frames: mapped, packages, packageFirst };
  }

  #isOwnScript(url: string): boolean {
    return URL.parse(url)?.origin === this.#appOrigin;
  }

  #onRequest(params: unknown): void {
    const p = params as {
      request?: { url?: string; method?: string };
      initiator?: { stack?: CdpStack };
      redirectResponse?: unknown;
    };
    const url = URL.parse(p.request?.url ?? '');
    if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;
    if (p.redirectResponse !== undefined) return;
    const key = requestKey((p.request?.method ?? 'GET').toUpperCase(), url.href, this.#appOrigin);
    this.#requests.push({
      step: this.#step,
      key,
      ...(url.origin === this.#appOrigin ? {} : { host: url.host }),
      frames: stackFrames(p.initiator?.stack),
    });
  }

  #onException(params: unknown): void {
    const details = (params as { exceptionDetails?: CdpExceptionDetails }).exceptionDetails;
    if (details === undefined) return;
    const description = details.exception?.description ?? '';
    const described = description.split('\n')[0] ?? '';
    const firstLine = described === '' ? (details.text ?? '') : described;
    const stacks = [stackFrames(details.stackTrace), parseStackText(description)];
    this.#errors.push({
      step: this.#step,
      kind: 'exception',
      message: normalizeMessage(firstLine.replace(/^Uncaught /, ''), this.#appOrigin),
      stacks,
    });
  }

  #onConsole(params: unknown): void {
    const p = params as { type?: string; args?: CdpRemoteObject[]; stackTrace?: CdpStack };
    if (p.type !== 'error') return;
    const args = p.args ?? [];
    const text = args
      .map((arg) =>
        arg.type === 'string' ? String(arg.value) : (arg.description ?? String(arg.value)),
      )
      .join(' ');
    if (text.startsWith('Failed to load resource:')) return;
    const thrown = args
      .filter((arg) => arg.subtype === 'error')
      .map((arg) => parseStackText(arg.description ?? ''));
    this.#errors.push({
      step: this.#step,
      kind: 'console',
      message: normalizeMessage(text, this.#appOrigin),
      stacks: [...thrown, stackFrames(p.stackTrace)],
    });
  }
}

interface CdpStack {
  callFrames?: {
    url?: string;
    lineNumber?: number;
    columnNumber?: number;
    functionName?: string;
  }[];
  parent?: CdpStack;
}

interface CdpRemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  description?: string;
}

interface CdpExceptionDetails {
  text?: string;
  exception?: CdpRemoteObject;
  stackTrace?: CdpStack;
}

/** A CDP stack trace's frames, async callers (`parent`) after the synchronous ones. */
function stackFrames(stack: CdpStack | undefined): RawFrame[] {
  const frames: RawFrame[] = [];
  for (let part = stack; part !== undefined && frames.length < MAX_FRAMES; part = part.parent) {
    for (const frame of part.callFrames ?? []) {
      if (frames.length >= MAX_FRAMES) break;
      frames.push({
        url: frame.url ?? '',
        line: frame.lineNumber ?? 0,
        column: frame.columnNumber ?? 0,
        fn: frame.functionName ?? '',
      });
    }
  }
  return frames;
}

/** V8's text stack (`    at fn (url:12:5)`, 1-based) as frames (0-based). */
export function parseStackText(text: string): RawFrame[] {
  const frames: RawFrame[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*at (?:(.*?) \()?(\S+?):(\d+):(\d+)\)?\s*$/.exec(line);
    if (match === null) continue;
    frames.push({
      url: match[2] ?? '',
      line: Number(match[3]) - 1,
      column: Number(match[4]) - 1,
      fn: match[1] ?? '',
    });
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames;
}
