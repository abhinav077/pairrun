/**
 * The pages of a Next.js app that can be opened without knowing anything about it (spec §13
 * A7): the routes with no parameters, read from the names of its files.
 */

/** A guessed setup opens at most this many pages. */
export const MAX_PAGES = 5;

const EXTENSION = /\.(tsx|jsx|ts|js|mdx?)$/;

/** Opening these changes the session, so a flow must not do it by itself. */
const LOGS_OUT = /^(log|sign)-?_?(out|off)$/i;

/**
 * The paths of an app's pages, `/` first, then the ones with the fewest folders, then by name.
 * `files` are paths from the app's folder; `basePath` is next.config's, `''` without one.
 */
export function nextPages(files: readonly string[], basePath = ''): string[] {
  const routes = new Set<string>();
  // Next.js reads app/ and pages/ at the top, and src/'s only when those aren't there.
  const has = (dir: string): boolean => files.some((file) => file.startsWith(`${dir}/`));
  const dirs = (['app', 'pages'] as const).map((kind) => ({
    kind,
    dir: has(kind) || !has(`src/${kind}`) ? kind : `src/${kind}`,
  }));
  for (const file of files) {
    for (const { kind, dir } of dirs) {
      if (!file.startsWith(`${dir}/`) || !EXTENSION.test(file)) continue;
      const parts = file
        .slice(dir.length + 1)
        .replace(EXTENSION, '')
        .split('/');
      const route = kind === 'app' ? appRoute(parts) : pagesRoute(parts);
      if (route !== undefined && !route.some((part) => LOGS_OUT.test(part))) {
        routes.add(`${basePath}/${route.join('/')}`.replace(/(.)\/$/, '$1'));
      }
    }
  }
  const depth = (route: string): number => (route === '/' ? 0 : route.split('/').length);
  return [...routes].toSorted((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
}

/** `(shop)/about/page` → `['about']`; undefined for a file that isn't an openable page. */
function appRoute(parts: readonly string[]): string[] | undefined {
  if (parts.at(-1) !== 'page') return undefined;
  const route: string[] = [];
  const folders = parts.slice(0, -1);
  for (const [index, folder] of folders.entries()) {
    // `(.)photo` and `(..)photo` intercept another route; `(group)` isn't part of the path.
    if (/^\(\.+\)/.test(folder)) return undefined;
    if (/^\(.*\)$/.test(folder)) continue;
    if (folder.startsWith('@') || folder.startsWith('_')) return undefined;
    // An optional catch-all also serves its parent's path.
    if (/^\[\[\.\.\..+\]\]$/.test(folder) && index === folders.length - 1) return route;
    if (folder.includes('[')) return undefined;
    route.push(folder);
  }
  return route;
}

/** `about/index` → `['about']`; undefined for API routes, special files and parameters. */
function pagesRoute(parts: readonly string[]): string[] | undefined {
  const name = parts.at(-1) ?? '';
  if (parts[0] === 'api') return undefined;
  if (parts.length === 1 && /^(_app|_document|_error|_middleware|404|500)$/.test(name)) {
    return undefined;
  }
  if (/\.(test|spec|stories|d)$/.test(name)) return undefined;
  const folders = parts.slice(0, -1);
  if (folders.some((folder) => folder.includes('['))) return undefined;
  if (/^\[\[\.\.\..+\]\]$/.test(name)) return folders;
  if (name.includes('[')) return undefined;
  return name === 'index' ? folders : [...parts];
}

/** A literal `basePath: '/docs'` in next.config's text; `''` when there's none. */
export function nextBasePath(config: string): string {
  const path = /(?:^|[{,])\s*basePath\s*:\s*['"`](\/[\w./-]*)['"`]/m.exec(config)?.[1] ?? '';
  return path.replace(/\/+$/, '');
}
