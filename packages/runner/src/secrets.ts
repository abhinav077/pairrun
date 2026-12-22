/**
 * App secrets (spec I5). pairrun.yml names the environment variables the app
 * needs (`app.secrets: [STRIPE_KEY]`). On GitHub, the measure workflow hands
 * pairrun all of the repository's Actions secrets as one JSON value,
 * `PAIRRUN_SECRETS_JSON` (a reusable workflow can't pick secrets by a name it
 * only learns from pairrun.yml). pairrun takes that value out of its own
 * environment first, so neither app nor flow ever sees it, then gives both
 * sides only the secrets pairrun.yml names. Fork PRs get no secrets.
 */

/** The variable the Action puts the repository's secrets in, as JSON. */
export const SECRETS_VARIABLE = 'PAIRRUN_SECRETS_JSON';

/** Every secret this process was handed, so nothing read from a log can show one. */
const VALUES = new Set<string>();

/** Whether the text is one of the secrets pairrun was handed, or a part of one. */
export function isSecretValue(text: string): boolean {
  return [...VALUES].some((value) => value.includes(text));
}

/**
 * Removes `PAIRRUN_SECRETS_JSON` from `env` and returns its string values.
 * Anything that isn't a JSON object of strings gives no secrets.
 */
export function takeSecrets(env: NodeJS.ProcessEnv): Record<string, string> {
  const json = env[SECRETS_VARIABLE];
  // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- the point is to remove it
  delete env[SECRETS_VARIABLE];
  if (json === undefined || json === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const secrets: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') continue;
    secrets[name] = value;
    if (value !== '') VALUES.add(value);
  }
  return secrets;
}

/** I5b: a secret with this prefix is meant for the app, even with no pairrun.yml to name it. */
export const ENV_PREFIX = 'PAIRRUN_ENV_';

/**
 * With no pairrun.yml (§13 A7), nothing names the app's secrets, and pairrun never picks any on
 * its own: only those whose name starts with `PAIRRUN_ENV_`, under the name without it.
 */
export function prefixedSecrets(
  secrets: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(secrets).flatMap(([name, value]) => {
      const own = name.startsWith(ENV_PREFIX) ? name.slice(ENV_PREFIX.length) : '';
      return /^[A-Za-z_][A-Za-z0-9_]*$/.test(own) ? [[own, value]] : [];
    }),
  );
}

/**
 * The apps' environment: `env` plus each secret pairrun.yml names. A name
 * already in `env` (set by hand, or locally) is kept when there's no secret
 * for it. Returns the names that are set, for the saved builds' key (C1), and those that are set
 * nowhere, for a note.
 */
export function withSecrets(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
  secrets: Readonly<Record<string, string>>,
): {
  readonly env: NodeJS.ProcessEnv;
  readonly set: readonly string[];
  readonly missing: readonly string[];
} {
  const added: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of names) {
    const value = secrets[name];
    if (value !== undefined) added[name] = value;
    else if (env[name] === undefined) missing.push(name);
  }
  const set = names.filter((name) => !missing.includes(name)).toSorted();
  return { env: { ...env, ...added }, set, missing };
}
