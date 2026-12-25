/**
 * The service worker's runtime cache for /api/ answers. The NetworkFirst rule
 * in vite.config.ts writes it so a run keeps working offline. Every session
 * change drops it, so no private answer outlives its session in the browser.
 */

/** The cache name of the worker's /api/ rule. Keep it in sync with vite.config.ts. */
export const API_CACHE_NAME = 'api-cache';

/** The cache name of the worker's navigation rule. Keep it in sync with vite.config.ts. */
export const PAGES_CACHE_NAME = 'pages-cache';

/**
 * Whether a URL is a private answer of the API that the worker answers
 * NetworkOnly. It compares the decoded path, as the API does. The worker needs
 * its own copy, so keep this in sync with the function of the same name in
 * vite.config.ts, which says what each path holds.
 */
export function matchPrivateRequest({ url }: { url: URL }): boolean {
  const path = url.pathname
    .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\/{2,}/g, '/');
  return (
    /^\/api\/(?:auth|instance|qa)(?:\/|$)/i.test(path) ||
    /^\/api\/orgs\/[^/]+\/(?:users|invitations|admin|analytics)(?:\/|$)/i.test(path) ||
    /^\/api\/orgs\/[^/]+\/(?:rallyes|stations|challenges)\/[^/]+\/export\/?$/i.test(path)
  );
}

/**
 * Deletes the service worker's /api/ cache and the private answers an old
 * worker stored in pages-cache, where a direct visit lands as a navigation. Where the Cache Storage API is missing (jsdom, older browsers)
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
      if (matchPrivateRequest({ url: new URL(request.url) })) await pages.delete(request);
    }
  } catch {
    /* best-effort */
  }
}
