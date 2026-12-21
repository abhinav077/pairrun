/** A bad option or a setup pairrun can't use: exit code 4, with the command's usage. */
export class ConfigError extends Error {
  override name = 'ConfigError';
}
