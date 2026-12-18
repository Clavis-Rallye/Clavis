/**
 * The service worker's runtime cache for /api/ answers. The NetworkFirst rule
 * in vite.config.ts writes it so a run keeps working offline. Every session
 * change drops it, so no private answer outlives its session in the browser.
 */

/** The cache name of the worker's /api/ rule. Keep it in sync with vite.config.ts. */
export const API_CACHE_NAME = 'api-cache';

/** The cache name of the worker's navigation rule. Keep it in sync with vite.config.ts. */
export const PAGES_CACHE_NAME = 'pages-cache';

// Whether a URL is one of the three export routes, which the worker answers
// NetworkOnly. The API decodes the path before it picks the route, so this
// compares the decoded path: %65xport is the same export. Each escape is
// decoded on its own, so a broken one stays as it is and never throws.
// Keep it in sync with the function of the same name in vite.config.ts.
function matchExportRequest(url: URL): boolean {
  const path = url.pathname
    .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\/{2,}/g, '/');
  return /^\/api\/orgs\/[^/]+\/(?:rallyes|stations|challenges)\/[^/]+\/export$/i.test(path);
}

/**
 * Deletes the service worker's /api/ cache and the export answers an old
 * worker stored in pages-cache, where a direct visit of an export lands as a
 * navigation. Where the Cache Storage API is missing (jsdom, older browsers)
 * there is nothing to delete. A failed deletion never rejects, because a
 * session change must not fail on cache housekeeping.
 */
export async function clearApiCache(): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    await caches.delete(API_CACHE_NAME);
  } catch {
    /* best-effort */
  }
  try {
    // `has` keeps this from creating an empty cache where none exists.
    if (!(await caches.has(PAGES_CACHE_NAME))) return;
    const pages = await caches.open(PAGES_CACHE_NAME);
    for (const request of await pages.keys()) {
      if (matchExportRequest(new URL(request.url))) await pages.delete(request);
    }
  } catch {
    /* best-effort */
  }
}
