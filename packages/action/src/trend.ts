/**
 * The weekly release check's tracking issue (spec §13 J3b, J3c). The trend
 * workflow compares the last release with the default branch's tip; its
 * publish job, which never runs the repository's code, writes the result into
 * one open issue, replacing the body each week, and comments when a ⛔ shows
 * up that the last check didn't have, so the people watching hear about it.
 */

import { formatComment, problemId, problems } from '@pairrun/report';

import { parseCommentData } from './dismissal-count.js';
import { ACTIONS_BOT, fitComment, type GithubApi } from './report-workflow.js';
import { parseReport } from './report-schema.js';

/** The issue body's first line: how pairrun finds its tracking issue again. */
export const TREND_MARKER = '<!-- pairrun:trend -->';
export const TREND_TITLE = 'pairrun: main vs the last release (slow creep)';

export interface TrendSettings {
  readonly repo: string;
  /** report.json from the measure job, or undefined when it left none. */
  readonly report: Uint8Array | undefined;
  /** The release (`v1.2.0`) and the default branch (`main`), with their commits. */
  readonly base: { readonly ref: string; readonly sha: string };
  readonly head: { readonly ref: string; readonly sha: string };
  /** This workflow run's page. */
  readonly runUrl: string;
  readonly now: Date;
  readonly botLogin?: string;
}

export interface TrendOutcome {
  readonly kind: 'created' | 'updated';
  readonly issue: number;
  /** A comment named new ⛔ problems. */
  readonly notified: boolean;
  readonly log: readonly string[];
}

interface Issue {
  readonly number: number;
  readonly body: string;
}

export async function publishTrend(api: GithubApi, settings: TrendSettings): Promise<TrendOutcome> {
  const { repo } = settings;
  const log: string[] = [];
  const existing = await findTrendIssue(api, repo, settings.botLogin ?? ACTIONS_BOT);
  const parsed = settings.report === undefined ? undefined : parseReport(settings.report);
  const when = settings.now.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const short = (sha: string): string => sha.slice(0, 7);
  const header = `**\`${settings.head.ref}\` @ \`${short(settings.head.sha)}\` vs \`${settings.base.ref}\` @ \`${short(settings.base.sha)}\`**, checked ${when} ([run](${settings.runUrl})).`;
  const about = `pairrun's weekly check of how far the default branch has moved since the last release: slow creep that no single PR showed. In the table, *Base* is \`${settings.base.ref}\` and *PR* is \`${settings.head.ref}\`.`;

  let body: string;
  let newRegressions: string[] = [];
  if (parsed === undefined || !parsed.ok || parsed.report.kind === 'error') {
    const why =
      parsed === undefined
        ? 'the measure job left no result'
        : !parsed.ok
          ? parsed.reason
          : `the comparison failed: ${parsed.report.kind === 'error' ? parsed.report.message : ''}`;
    if (parsed !== undefined && !parsed.ok) log.push(`Refused report.json: ${parsed.detail}`);
    body = [
      TREND_MARKER,
      header,
      '',
      `⚠️ This week's check didn't get a result: ${why}. The run's log says more; next week's check tries again.`,
      '',
    ].join('\n');
    log.push(`No result: ${why}.`);
  } else {
    const { analysis, context } = parsed.report;
    const comment = formatComment(analysis, {
      ...context,
      github: { blocking: false, runUrl: settings.runUrl, trend: true },
    });
    body = fitComment([TREND_MARKER, header, '', about, '', comment].join('\n'));
    const before = existing === undefined ? undefined : parseCommentData(existing.body);
    const known = new Set(
      (before?.problems ?? []).filter((p) => p.verdict === 'regression').map((p) => p.id),
    );
    newRegressions =
      existing === undefined
        ? []
        : problems(analysis)
            .filter((p) => p.verdict === 'regression' && p.key !== 'app')
            .filter((p) => !known.has(problemId(p)))
            .map((p) => `- ⛔ ${p.text.replace(/[<>@`]/g, '')} · \`${problemId(p)}\``);
    log.push(`Result: ${analysis.outcome}, ${String(problems(analysis).length)} problems.`);
  }

  let issue: number;
  let kind: TrendOutcome['kind'];
  if (existing === undefined) {
    const { json } = await api.request('POST', `/repos/${repo}/issues`, {
      title: TREND_TITLE,
      body,
    });
    issue = (json as { number: number }).number;
    kind = 'created';
  } else {
    await api.request('PATCH', `/repos/${repo}/issues/${String(existing.number)}`, { body });
    issue = existing.number;
    kind = 'updated';
  }
  log.push(`Tracking issue #${String(issue)} ${kind}.`);
  if (newRegressions.length > 0) {
    await api.request('POST', `/repos/${repo}/issues/${String(issue)}/comments`, {
      body: [
        `New since the last check (\`${settings.head.ref}\` vs \`${settings.base.ref}\`, ${when}):`,
        '',
        ...newRegressions,
        '',
        `The issue's description has the whole result; [the run](${settings.runUrl}) has the raw files.`,
      ].join('\n'),
    });
    log.push(`Commented: ${String(newRegressions.length)} new ⛔.`);
  }
  return { kind, issue, notified: newRegressions.length > 0, log };
}

/** The open tracking issue pairrun's bot made, if there is one. */
export async function findTrendIssue(
  api: GithubApi,
  repo: string,
  bot: string,
): Promise<(Issue & { readonly updatedAt?: string; readonly url?: string }) | undefined> {
  for (let page = 1; page <= 5; page++) {
    const { json } = await api.request(
      'GET',
      `/repos/${repo}/issues?state=open&creator=${encodeURIComponent(bot)}&per_page=100&page=${String(page)}`,
    );
    const list = Array.isArray(json)
      ? (json as {
          number?: unknown;
          body?: unknown;
          pull_request?: unknown;
          updated_at?: unknown;
          html_url?: unknown;
        }[])
      : [];
    for (const issue of list) {
      if (
        issue.pull_request === undefined &&
        typeof issue.number === 'number' &&
        typeof issue.body === 'string' &&
        issue.body.startsWith(TREND_MARKER)
      ) {
        return {
          number: issue.number,
          body: issue.body,
          ...(typeof issue.updated_at === 'string' ? { updatedAt: issue.updated_at } : {}),
          ...(typeof issue.html_url === 'string' ? { url: issue.html_url } : {}),
        };
      }
    }
    if (list.length < 100) break;
  }
  return undefined;
}
