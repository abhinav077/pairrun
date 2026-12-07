/**
 * Request identity for network findings (spec D2.1): method plus URL, with IDs
 * replaced so `/api/orders/123` and `/api/orders/456` count as the same request.
 */

const ID_PATTERNS: readonly RegExp[] = [
  /^\d+$/, // 123
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUID
  /^[0-9a-f]{16,}$/i, // long hex: hashes, Mongo IDs
];

/**
 * `https://shop.test/api/orders/123?page=2` → `shop.test/api/orders/:id?page`.
 * Query values are dropped (they're often IDs or cache-busters); names are kept, sorted.
 * Requests to `appOrigin` drop the host (`/api/orders/:id?page`), so base and PR
 * running on different ports or hosts still produce the same keys.
 */
export function normalizeUrl(url: string, appOrigin?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const path = parsed.pathname
    .split('/')
    .map((segment) => (ID_PATTERNS.some((p) => p.test(segment)) ? ':id' : segment))
    .join('/');
  const names = [...new Set(parsed.searchParams.keys())].sort();
  const query = names.length > 0 ? `?${names.join('&')}` : '';
  const host = parsed.origin === appOrigin ? '' : parsed.host;
  return `${host}${path}${query}`;
}

/** `GET shop.test/api/orders/:id`. */
export function requestKey(method: string, url: string, appOrigin?: string): string {
  return `${method.toUpperCase()} ${normalizeUrl(url, appOrigin)}`;
}
