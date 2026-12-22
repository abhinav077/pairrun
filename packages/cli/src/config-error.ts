/** A bad option or a setup pairrun can't use: exit code 4, with the command's usage. */
export class ConfigError extends Error {
  override name = 'ConfigError';
}

/**
 * A problem with how pairrun was asked to run (the runner's UsageError, or a
 * pairrun.yml that doesn't parse): exit code 4, like a bad option.
 */
export function isUsageError(error: unknown): error is Error {
  return (
    error instanceof Error && (error.name === 'UsageError' || error.name === 'ConfigFileError')
  );
}
