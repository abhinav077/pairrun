/**
 * The command workflow (spec §13 G8, G8b, G8c): runs on `issue_comment`, from
 * the default branch, with a write token, and never checks out or runs code.
 * It reads the `/pairrun` commands in a new PR comment, checks that the
 * commenter may use them, answers with a reaction (and a reply when there is
 * something to say), and:
 *
 * - `dismiss` / `undismiss`: reports the newest finished measure run of the
 *   PR's head commit again, exactly as the report workflow does, so the
 *   comment and the status change at once (the report reads every command);
 * - `run full`: adds the label `pairrun: full`, which the measure workflow
 *   reads, and re-runs the newest measure run (cancelling a running one first);
 * - `bisect`: when the newest result has a ⛔ to look for, adds the label
 *   `pairrun: bisect`, which the measure workflow reads, and re-runs that run
 *   (§13 G8e); otherwise says why not, and starts nothing;
 * - `help`: the list of commands.
 */

import { MAX_BISECT_COMMITS, type NothingToBisect } from '@pairrun/analysis';
import {
  applyDismissals,
  bisectTargets,
  commandHelp,
  nothingToBisect,
  parseCommands,
  targets,
  type Command,
  type DismissCommand,
} from '@pairrun/report';

import { REPORT_ARTIFACT } from './report-file.js';
import {
  BISECT_LABEL,
  dismissalsOn,
  hasAccess,
  isBot,
  listFiles,
  loadReport,
  pairrunFilesChanged,
  readConfig,
  removeLabel,
  runReport,
  type GithubApi,
  type IssueComment,
  type WorkflowRunEvent,
} from './report-workflow.js';

/** The label `/pairrun run full` adds and the measure workflow reads (§13 G8d). */
export const FULL_LABEL = 'pairrun: full';
/** How long `run full` waits for a cancelled run to stop before re-running it. */
const CANCEL_WAIT_MS = 3 * 60_000;
const POLL_MS = 5_000;

/** The parts of the `issue_comment` event the command workflow uses. */
export interface IssueCommentEvent {
  readonly action: string;
  readonly issue: { readonly number: number; readonly pull_request?: unknown };
  readonly comment: IssueComment & { readonly id: number };
  readonly repository: WorkflowRunEvent['repository'];
}

export interface CommandSettings {
  readonly event: IssueCommentEvent;
  readonly configPath: string;
  readonly serverUrl: string;
  readonly botLogin?: string;
  /** Waits between polls; tests pass one that doesn't. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface CommandOutcome {
  readonly kind: 'none' | 'refused' | 'closed' | 'done' | 'off';
  readonly reactions: readonly string[];
  readonly reply?: string;
  readonly log: readonly string[];
}

/** A workflow run, as `GET /actions/runs` lists it. */
type Run = WorkflowRunEvent['workflow_run'] & {
  readonly status?: string;
  readonly created_at?: string;
  readonly html_url?: string;
  readonly name?: string;
};

export async function runCommands(
  api: GithubApi,
  settings: CommandSettings,
): Promise<CommandOutcome> {
  const { event } = settings;
  const repo = event.repository.full_name;
  const log: string[] = [];
  const login = event.comment.user?.login;
  const commands = parseCommands(event.comment.body ?? '');
  if (
    event.issue.pull_request === undefined ||
    login === undefined ||
    isBot(event.comment) ||
    commands.length === 0
  ) {
    return { kind: 'none', reactions: [], log: ['No /pairrun command in a person’s PR comment.'] };
  }
  const reactions: string[] = [];
  const react = async (content: string): Promise<void> => {
    reactions.push(content);
    await api.request(
      'POST',
      `/repos/${repo}/issues/comments/${String(event.comment.id)}/reactions`,
      {
        content,
      },
    );
  };
  const replies: string[] = [];
  const finish = async (kind: CommandOutcome['kind']): Promise<CommandOutcome> => {
    if (replies.length === 0) return { kind, reactions, log };
    const reply = replies.join('\n\n');
    await api.request('POST', `/repos/${repo}/issues/${String(event.issue.number)}/comments`, {
      body: reply,
    });
    return { kind, reactions, reply, log };
  };

  const config = await readConfig(api, settings.configPath, event.repository.default_branch, log);
  if (config.commands === 'off') {
    await react('confused');
    replies.push(
      `@${login} pairrun's commands are off in this repository (\`commands: off\` in \`${settings.configPath}\`).`,
    );
    return finish('off');
  }
  const level = config.commands;
  const pr = (await api.request('GET', `/repos/${repo}/pulls/${String(event.issue.number)}`))
    .json as { state?: string; head?: { sha?: string } } | null;
  const sha = pr?.head?.sha;
  if (pr?.state !== 'open' || sha === undefined) {
    await react('confused');
    replies.push(`@${login} this PR is closed: pairrun's commands only work on open PRs.`);
    return finish('closed');
  }
  if (!(await hasAccess(api, repo, login, config.commands))) {
    await react('-1');
    replies.push(
      `@${login} only people with ${config.commands} access to this repository (or more) can use pairrun's commands.`,
    );
    log.push(`Refused @${login}: needs ${config.commands} access.`);
    return finish('refused');
  }

  const wantsHelp = commands.some((c) => c.name === 'help' || c.name === 'unknown');
  const unknown = commands.filter(
    (c): c is Extract<Command, { name: 'unknown' }> => c.name === 'unknown',
  );
  const dismissals = commands.filter(
    (c): c is Extract<Command, { name: 'dismiss' | 'undismiss' }> =>
      c.name === 'dismiss' || c.name === 'undismiss',
  );
  const runFull = commands.some((c) => c.name === 'run-full');
  const bisect = commands.some((c) => c.name === 'bisect');
  if (wantsHelp) {
    const what =
      unknown.length === 0
        ? ''
        : `@${login} pairrun doesn't know \`/pairrun ${unknown[0]?.text.replace(/[`\r\n]/g, '') ?? ''}\`. `;
    replies.push(`${what}${commandHelp(config.commands)}`);
  }

  const runs = await measureRuns(api, repo, sha);
  if (dismissals.length > 0) {
    const newest = runs[0];
    if (newest !== undefined && newest.status !== 'completed') {
      // The running measurement's report reads every command, this one included.
      await react('eyes');
      log.push(`Measure run ${String(newest.run.id)} is still running: its report applies this.`);
    } else {
      const finished = runs.find((r) => r.hasReport);
      if (finished === undefined) {
        replies.push(
          `@${login} pairrun has no result for this commit yet; the next one applies the dismissal.`,
        );
      } else {
        const outcome = await runReport(api, {
          event: { workflow_run: finished.run, repository: event.repository },
          configPath: settings.configPath,
          serverUrl: settings.serverUrl,
          ...(settings.botLogin === undefined ? {} : { botLogin: settings.botLogin }),
        });
        log.push(...outcome.log, `Reported again: ${outcome.kind}.`);
        const found = outcome.problems ?? [];
        const missing = dismissals.filter((c) => !found.some((p) => targets(c.target, p)));
        if (missing.length > 0) {
          const names = missing.map((c) => `\`${c.target}\``).join(', ');
          replies.push(
            `@${login} nothing in pairrun's latest result matches ${names}; it applies if it shows up later. The ids are in the last column of pairrun's table.`,
          );
        }
      }
      await react('+1');
    }
  }

  if (runFull) {
    await react('rocket');
    replies.push(await rerunFull(api, repo, event.issue.number, runs, settings, log));
    if (bisect) replies.push('Ask for `/pairrun bisect` again when that result is there.');
  } else if (bisect) {
    const answer = await startBisect(
      api,
      repo,
      event.issue.number,
      runs,
      () => dismissalsOn(api, repo, event.issue.number, settings.botLogin, level, log),
      settings,
      log,
    );
    await react(answer.started ? 'rocket' : 'confused');
    replies.push(`@${login} ${answer.reply}`);
  }
  if (unknown.length > 0) await react('confused');
  else if (wantsHelp && dismissals.length === 0 && !runFull && !bisect) await react('+1');
  return finish('done');
}

interface MeasureRun {
  readonly run: Run;
  readonly status: string;
  readonly hasReport: boolean;
}

/**
 * The PR's measure runs for its head commit, newest first: `pull_request` runs that left a
 * `pairrun-report` artifact, and those still running whose workflow is one of them (or, before
 * any finished, whose name has "pairrun" in it).
 */
async function measureRuns(api: GithubApi, repo: string, sha: string): Promise<MeasureRun[]> {
  const { json } = await api.request(
    'GET',
    `/repos/${repo}/actions/runs?head_sha=${sha}&event=pull_request&per_page=50`,
  );
  const runs = ((json as { workflow_runs?: Run[] } | null)?.workflow_runs ?? []).sort((a, b) =>
    (b.created_at ?? '').localeCompare(a.created_at ?? ''),
  );
  const found: MeasureRun[] = [];
  const paths = new Set<string>();
  for (const run of runs.slice(0, 20)) {
    if (run.status !== 'completed') continue;
    const { json: listed } = await api.request(
      'GET',
      `/repos/${repo}/actions/runs/${String(run.id)}/artifacts?name=${REPORT_ARTIFACT}&per_page=10`,
    );
    const artifacts = (listed as { artifacts?: { expired?: boolean }[] } | null)?.artifacts ?? [];
    if (artifacts.some((a) => a.expired !== true)) {
      found.push({ run, status: 'completed', hasReport: true });
      paths.add(run.path);
    }
  }
  for (const run of runs) {
    if (run.status === 'completed') continue;
    const measure =
      paths.size > 0 ? paths.has(run.path) : /pairrun/i.test(`${run.name ?? ''} ${run.path}`);
    if (measure) found.push({ run, status: run.status ?? 'in_progress', hasReport: false });
  }
  return found.sort((a, b) => (b.run.created_at ?? '').localeCompare(a.run.created_at ?? ''));
}

/** `/pairrun run full` (§13 G8c, G8d): the label, then the newest measure run again. */
async function rerunFull(
  api: GithubApi,
  repo: string,
  pr: number,
  runs: readonly MeasureRun[],
  settings: CommandSettings,
  log: string[],
): Promise<string> {
  await api.request('POST', `/repos/${repo}/issues/${String(pr)}/labels`, { labels: [FULL_LABEL] });
  const keep =
    'The label `pairrun: full` keeps later pushes in full mode with every flow; remove it to go back.';
  const newest = runs[0]?.run;
  if (newest === undefined) {
    return `No measure run for this commit yet: the next one runs every flow in full mode. ${keep}`;
  }
  const sleep = settings.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const runPath = `/repos/${repo}/actions/runs/${String(newest.id)}`;
  try {
    if (runs[0]?.status !== 'completed') {
      await api.request('POST', `${runPath}/cancel`);
      log.push(`Cancelled measure run ${String(newest.id)} to start it again in full.`);
      let stopped = false;
      for (let waited = 0; waited < CANCEL_WAIT_MS; waited += POLL_MS) {
        await sleep(POLL_MS);
        const { json } = await api.request('GET', runPath);
        if ((json as { status?: string } | null)?.status === 'completed') {
          stopped = true;
          break;
        }
      }
      if (!stopped) {
        return `The running measurement didn't stop within 3 minutes, so it wasn't started again. Re-run it from the Actions tab: it will run every flow in full mode. ${keep}`;
      }
    }
    await api.request('POST', `${runPath}/rerun`);
  } catch (error) {
    log.push(`Re-run failed: ${String(error).replace(/[\r\n]+/g, ' ')}`);
    return `pairrun couldn't start the measurement again (GitHub said no; runs older than 30 days can't be re-run). Push a commit or re-run it from the Actions tab. ${keep}`;
  }
  const url = newest.html_url ?? `${settings.serverUrl}/${repo}/actions/runs/${String(newest.id)}`;
  return `Measuring again with every flow, in full mode: [the run](${url}). pairrun's comment updates when it's done. ${keep}`;
}

/**
 * `/pairrun bisect` (§13 G8e): nothing is started unless there's a ⛔ to look for in the newest
 * result, so a command that can't answer never costs a private repository minutes.
 */
async function startBisect(
  api: GithubApi,
  repo: string,
  pr: number,
  runs: readonly MeasureRun[],
  dismissals: () => Promise<readonly DismissCommand[]>,
  settings: CommandSettings,
  log: string[],
): Promise<{ readonly started: boolean; readonly reply: string }> {
  const no = (reply: string) => ({ started: false, reply });
  const newest = runs[0];
  if (newest === undefined) {
    return no('pairrun has no result for this commit yet, so there is nothing to bisect.');
  }
  if (newest.status !== 'completed') {
    return no('pairrun is still measuring this commit. Ask again when its result is there.');
  }
  const { run } = newest;
  const touched = pairrunFilesChanged(
    await listFiles(api, repo, pr),
    run.path,
    settings.configPath,
  );
  if (touched.length > 0) {
    return no("this PR changes pairrun's own workflow or settings, so it isn't bisected.");
  }
  const loaded = await loadReport(api, repo, run.id, log);
  if (!loaded.ok) return no("pairrun's newest run has no result to bisect.");
  const { context, configFrom } = loaded;
  // A dismissed problem isn't searched for: its answer would be hidden with it (§13 G7b).
  const { analysis } = applyDismissals(loaded.analysis, await dismissals());
  let nothing: NothingToBisect | undefined;
  if (analysis.appFailure !== undefined) nothing = 'app-failed';
  else if (bisectTargets(analysis).length === 0) nothing = 'no-regression';
  else if (configFrom === 'pr' || context.guess !== undefined) nothing = 'setup';
  else if (context.prCommits === 1) nothing = 'one-commit';
  else if ((context.prCommits ?? 0) > MAX_BISECT_COMMITS) nothing = 'too-many-commits';
  if (nothing !== undefined) return no(`nothing to bisect: ${nothingToBisect(nothing)}.`);

  await api.request('POST', `/repos/${repo}/issues/${String(pr)}/labels`, {
    labels: [BISECT_LABEL],
  });
  try {
    await api.request('POST', `/repos/${repo}/actions/runs/${String(run.id)}/rerun`);
  } catch (error) {
    log.push(`Re-run failed: ${String(error).replace(/[\r\n]+/g, ' ')}`);
    // Left on, the label would bisect the next push instead.
    await removeLabel(api, repo, pr, BISECT_LABEL).catch((e: unknown) => {
      log.push(`Couldn't take the label off: ${String(e)}`);
    });
    return no(
      "pairrun couldn't start the bisection (GitHub said no; runs older than 30 days can't be re-run). Push a commit, then ask again.",
    );
  }
  const url = run.html_url ?? `${settings.serverUrl}/${repo}/actions/runs/${String(run.id)}`;
  const commits = context.prCommits;
  const many =
    commits === undefined
      ? "a few of this PR's commits"
      : `about ${String(Math.ceil(Math.log2(commits)))} of this PR's ${String(commits)} commits`;
  const cost = settings.event.repository.private
    ? ' This repository is private, so the minutes count towards its plan.'
    : '';
  return {
    started: true,
    reply: `looking for the commit: measuring ${many} in [the run](${url}). pairrun's comment names it when it's done.${cost}`,
  };
}
