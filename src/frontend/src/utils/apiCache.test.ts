import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_CACHE_NAME, PAGES_CACHE_NAME, clearApiCache, matchPrivateRequest } from './apiCache';

// The API decodes the path, so every one of these reaches an export route. The
// worker's rule and the clean-up on logout must both know them all.
const ENCODED_EXPORT_PATHS = [
  '/api/orgs/acme/rallyes/r1/%65xport',
  '/api/orgs/acme/stations/s2/expor%74?x=1',
  '/%61pi/orgs/acme/%63hallenges/c3/export',
  '/api/orgs/acme/rallyes/r1%2Fexport',
  '//api/orgs/acme/rallyes/r1//export',
  // A broken escape stays as it is, and the rest is still decoded.
  '/api/orgs/acme/rallyes/%zz/%65xport',
  '/api/orgs/acme/rallyes/%E0%A4%A/export',
];

// One encoded spelling of every other private path.
const ENCODED_PRIVATE_PATHS = [
  '/api/auth/m%65',
  '/api/%61uth/me',
  '/api/%69nstance/accounts',
  '/api/orgs/acme/us%65rs',
  '/api/orgs/acme/us%65rs/42',
  '/api/orgs/acme/%69nvitations',
  '/api/orgs/acme/admin%2Flogs?format=csv',
  '/api/orgs/acme/%61dmin/logs',
  '/api/orgs/acme/an%61lytics/overview?from=2026-01-01',
  '/%61pi/%71a/step',
  '//api//orgs/acme//admin/logs',
];

// Paths a run needs offline, and app pages. None of them is a private answer.
const PUBLIC_PATHS = [
  '/rallyes/r1',
  '/admin/users',
  '/api/runs/7/stations',
  '/api/orgs/acme/runs/7/analytics',
  '/api/orgs/acme/rallyes/r1',
  '/api/orgs/users/runs/7',
  '/api/authors',
];

// jsdom has no Cache Storage API, so the tests stub it the way the browser
// provides it: as a global with delete().
describe('clearApiCache', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('deletes the api-cache through the Cache Storage API', async () => {
    const deleteCache = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', { delete: deleteCache });

    await clearApiCache();

    expect(deleteCache).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledWith(API_CACHE_NAME);
  });

  it('is the cache name the service worker rule in vite.config.ts uses', () => {
    expect(API_CACHE_NAME).toBe('api-cache');
  });

  it('is also the cache name of the navigation rule in vite.config.ts', async () => {
    const { runtimeCaching } = await import('../../vite.config');
    type Rule = {
      urlPattern: RegExp | ((ctx: { request: { mode: string }; url: URL }) => boolean);
      handler: string;
      options?: { cacheName?: string };
    };
    const matches = (rule: Rule, url: string, mode: string) => {
      const ctx = { request: { mode }, url: new URL(url) };
      return typeof rule.urlPattern === 'function'
        ? rule.urlPattern(ctx)
        : rule.urlPattern.test(url);
    };
    const navigation = (runtimeCaching as unknown as Rule[]).find((rule) =>
      matches(rule, 'https://clavis.example/rallyes/r1', 'navigate'),
    );
    expect(navigation).toBeDefined();
    expect(navigation?.handler).toBe('NetworkFirst');
    expect(navigation?.options?.cacheName).toBe(PAGES_CACHE_NAME);
  });

  it('deletes the export answers the navigation rule stored in pages-cache', async () => {
    const stored = [
      'https://clavis.example/api/orgs/acme/rallyes/r1/export',
      'https://clavis.example/api/orgs/acme/stations/s2/export',
      'https://clavis.example/api/orgs/acme/challenges/c3/export',
      // An app page in the same cache stays.
      'https://clavis.example/rallyes/r1',
    ].map((url) => ({ url }) as Request);
    const deleteFromPages = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', {
      delete: vi.fn().mockResolvedValue(true),
      has: vi.fn().mockResolvedValue(true),
      open: vi.fn().mockResolvedValue({
        keys: vi.fn().mockResolvedValue(stored),
        delete: deleteFromPages,
      }),
    });

    await clearApiCache();

    expect(deleteFromPages).toHaveBeenCalledTimes(3);
    for (const request of stored.slice(0, 3)) {
      expect(deleteFromPages).toHaveBeenCalledWith(request);
    }
  });

  it('deletes an export answer stored under an encoded spelling', async () => {
    const stored = ENCODED_EXPORT_PATHS.map(
      (path) => ({ url: 'https://clavis.example' + path }) as Request,
    );
    const deleteFromPages = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', {
      delete: vi.fn().mockResolvedValue(true),
      has: vi.fn().mockResolvedValue(true),
      open: vi.fn().mockResolvedValue({
        keys: vi.fn().mockResolvedValue(stored),
        delete: deleteFromPages,
      }),
    });

    await clearApiCache();

    expect(deleteFromPages).toHaveBeenCalledTimes(ENCODED_EXPORT_PATHS.length);
  });

  it('deletes every private answer stored under an encoded spelling and keeps the rest', async () => {
    const stored = [...ENCODED_PRIVATE_PATHS, ...PUBLIC_PATHS].map(
      (path) => ({ url: 'https://clavis.example' + path }) as Request,
    );
    const deleteFromPages = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', {
      delete: vi.fn().mockResolvedValue(true),
      has: vi.fn().mockResolvedValue(true),
      open: vi.fn().mockResolvedValue({
        keys: vi.fn().mockResolvedValue(stored),
        delete: deleteFromPages,
      }),
    });

    await clearApiCache();

    expect(deleteFromPages.mock.calls.map(([request]) => request)).toEqual(
      stored.slice(0, ENCODED_PRIVATE_PATHS.length),
    );
  });

  it('creates no pages-cache where none exists', async () => {
    const open = vi.fn();
    vi.stubGlobal('caches', {
      delete: vi.fn().mockResolvedValue(true),
      has: vi.fn().mockResolvedValue(false),
      open,
    });

    await clearApiCache();

    expect(open).not.toHaveBeenCalled();
  });

  it('does nothing where the Cache Storage API is missing', async () => {
    vi.stubGlobal('caches', undefined);

    await expect(clearApiCache()).resolves.toBeUndefined();
  });
});

// Workbox answers a request with
// the FIRST rule that matches it, so a private path must meet its
// NetworkOnly rule before any rule that stores. The navigation rule
// (pages-cache) is included, because a direct visit of /api/auth/me is a
// navigation request. The test reads the rule order from vite.config.ts.
describe('service worker rule order (vite.config.ts)', () => {
  type Rule = {
    urlPattern: RegExp | ((ctx: { request: { mode: string }; url: URL }) => boolean);
    handler: string;
  };

  const matches = (rule: Rule, url: string, mode: string): boolean => {
    const ctx = { request: { mode }, url: new URL(url) };
    return typeof rule.urlPattern === 'function'
      ? rule.urlPattern(ctx)
      : rule.urlPattern.test(url);
  };

  const origin = 'https://clavis.example';
  const privatePaths = [
    '/api/auth/me',
    '/api/auth/ws-token',
    '/api/instance/accounts',
    '/api/instance/settings',
    '/api/orgs/acme/users',
    '/api/orgs/acme/users/42',
    '/api/orgs/acme/invitations',
    '/api/orgs/acme/admin/logs',
    '/api/orgs/acme/admin/logs?format=csv',
    '/api/orgs/acme/admin/settings',
    '/api/orgs/acme/analytics',
    '/api/orgs/acme/analytics/overview?from=2026-01-01',
    '/api/orgs/acme/rallyes/r1/export',
    '/api/orgs/acme/stations/s2/export',
    '/api/orgs/acme/challenges/c3/export',
    '/api/qa/step',
    ...ENCODED_EXPORT_PATHS,
    ...ENCODED_PRIVATE_PATHS,
  ];

  for (const mode of ['navigate', 'cors']) {
    for (const path of privatePaths) {
      it(`${path} (${mode}) meets NetworkOnly before any rule that stores`, async () => {
        const { runtimeCaching } = await import('../../vite.config');
        const first = (runtimeCaching as unknown as Rule[]).find((rule) =>
          matches(rule, origin + path, mode),
        );
        expect(first?.handler).toBe('NetworkOnly');
      });
    }
  }

  // The worker carries the function by its source text, so there are two copies.
  it('uses the same private paths as the clean-up on logout', async () => {
    const worker = await import('../../vite.config');
    for (const path of [...privatePaths, ...PUBLIC_PATHS]) {
      const url = new URL(origin + path);
      expect([path, worker.matchPrivateRequest({ url })]).toEqual([path, matchPrivateRequest({ url })]);
    }
  });

  for (const path of PUBLIC_PATHS) {
    it(`${path} is not taken for a private answer`, () => {
      expect(matchPrivateRequest({ url: new URL(origin + path) })).toBe(false);
    });
  }

  it('takes a path with a broken escape as it is and does not throw', async () => {
    const { runtimeCaching } = await import('../../vite.config');
    const first = (runtimeCaching as unknown as Rule[]).find((rule) =>
      matches(rule, origin + '/api/runs/7/%E0%A4%A', 'cors'),
    );
    expect(first?.handler).toBe('NetworkFirst');
  });

  it("still caches a run's stations for the offline participant", async () => {
    const { runtimeCaching } = await import('../../vite.config');
    const first = (runtimeCaching as unknown as Rule[]).find((rule) =>
      matches(rule, origin + '/api/runs/7/stations', 'cors'),
    );
    expect(first?.handler).toBe('NetworkFirst');
  });

  // The operator changes the notice without a new build. The image rule
  // would keep a logo for 30 days, and the navigation rule would store a
  // directly opened file in pages-cache.
  for (const mode of ['navigate', 'cors', 'no-cors']) {
    for (const path of ['/operator/notice.json', '/operator/programme.svg']) {
      it(`${path} (${mode}) meets the operator notice rule first`, async () => {
        const { runtimeCaching } = await import('../../vite.config');
        const first = (runtimeCaching as unknown as (Rule & { options?: { cacheName?: string } })[]).find(
          (rule) => matches(rule, origin + path, mode),
        );
        expect(first?.handler).toBe('NetworkFirst');
        expect(first?.options?.cacheName).toBe('operator-notice-cache');
      });
    }
  }
});
