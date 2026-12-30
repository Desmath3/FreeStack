import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { onRequest } from '../../../functions/_middleware.js';
import { getSessionFunnelCounts, trackFunnelEvent } from '../analytics/funnel';
import { loadCategoriesFromDisk, loadOffersFromDisk } from '../data/nodeLoader';
import { SEO_COLLECTIONS } from '../seo/collections';
import { ALTERNATIVE_HUBS, COMPARISON_HUBS, STACK_BLUEPRINTS } from '../seo/seoHubs';
import { buildRouteSsrSnapshot } from './ssrSnapshot';

test('index.html has clean UTF-8 em-dashes and prioritizes font preloads before favicons', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.doesNotMatch(html, /â€”|â€“|â€™/);
  assert.match(html, /<title>FreeStack — Free Dev Tools, AI, MCP, APIs &amp; More<\/title>/);
  const fontPos = html.indexOf('/fonts/plus-jakarta-sans-latin-wght-normal.woff2');
  const iconPos = html.indexOf('/favicon.ico');
  assert.ok(fontPos > -1 && iconPos > -1 && fontPos < iconPos);
});

test('edge middleware isolates HTML and Markdown cache keys and skips query strings and 404s', async () => {
  const store = new Map<string, Response>();
  const originalCaches = (globalThis as { caches?: unknown }).caches;
  (globalThis as { caches?: unknown }).caches = {
    default: {
      async match(req: Request) {
        const found = store.get(req.url);
        return found ? found.clone() : undefined;
      },
      async put(req: Request, res: Response) {
        store.set(req.url, res.clone());
      },
    },
  };

  let originCalls = 0;
  const htmlBody =
    '<!doctype html><html><head><title>Test — FreeStack</title></head><body><main><h1>Hello</h1><p>' +
    'Verified free developer tools with honest limits and documentation. '.repeat(4) +
    '</p></main></body></html>';

  const makeCtx = (url: string, headers?: Record<string, string>, status = 200) => ({
    request: new Request(url, { method: 'GET', headers }),
    waitUntil(p: Promise<unknown>) {
      return p;
    },
    async next() {
      originCalls += 1;
      return new Response(status === 404 ? 'Not found' : htmlBody, {
        status,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  });

  try {
    // 1. Clean HTML MISS populates __html=1
    const r1 = await onRequest(makeCtx('https://thefreestack.com/alternatives'));
    assert.equal(r1.status, 200);
    assert.match(r1.headers.get('vary') || '', /accept/i);
    assert.match(r1.headers.get('cache-control') || '', /s-maxage=300/);
    assert.equal(originCalls, 1);

    // 2. Clean HTML repeat HIT bypasses origin and keeps Vary: Accept
    const r2 = await onRequest(makeCtx('https://thefreestack.com/alternatives'));
    assert.equal(r2.headers.get('x-freestack-edge-cache'), 'HIT');
    assert.match(r2.headers.get('content-type') || '', /text\/html/i);
    assert.match(r2.headers.get('vary') || '', /accept/i);
    assert.equal(originCalls, 1);
    assert.equal(store.get('https://thefreestack.com/alternatives?__html=1')?.headers.get('vary'), null);

    // 3. Markdown request on same URL does NOT get HTML cache hit
    const r3 = await onRequest(
      makeCtx('https://thefreestack.com/alternatives', { Accept: 'text/markdown' })
    );
    assert.match(r3.headers.get('content-type') || '', /text\/markdown/i);
    assert.equal(originCalls, 2);

    // 4. Repeat Markdown request hits __md=1 cache without calling origin
    const r4 = await onRequest(
      makeCtx('https://thefreestack.com/alternatives', { Accept: 'text/markdown' })
    );
    assert.equal(r4.headers.get('x-freestack-edge-cache'), 'HIT');
    assert.match(r4.headers.get('content-type') || '', /text\/markdown/i);
    assert.match(r4.headers.get('vary') || '', /accept/i);
    assert.equal(originCalls, 2);
    assert.equal(store.get('https://thefreestack.com/alternatives?__md=1')?.headers.get('vary'), null);

    // 5. Query-string URLs are never cached and keep X-Robots-Tag: noindex, follow
    const r5 = await onRequest(makeCtx('https://thefreestack.com/alternatives?foo=1'));
    assert.equal(r5.headers.get('x-robots-tag'), 'noindex, follow');
    assert.equal(originCalls, 3);
    assert.equal(
      [...store.keys()].some((k) => k.includes('foo=1')),
      false
    );

    // 6. 404 responses are never cached and keep X-Robots-Tag: noindex, follow
    const r6 = await onRequest(makeCtx('https://thefreestack.com/does-not-exist', undefined, 404));
    assert.equal(r6.status, 404);
    assert.equal(r6.headers.get('x-robots-tag'), 'noindex, follow');
    assert.equal(
      [...store.keys()].some((k) => k.includes('does-not-exist')),
      false
    );
  } finally {
    if (originalCaches === undefined) {
      delete (globalThis as { caches?: unknown }).caches;
    } else {
      (globalThis as { caches?: unknown }).caches = originalCaches;
    }
  }
});

test('trackFunnelEvent safely no-ops outside browser without throwing', () => {
  assert.doesNotThrow(() => trackFunnelEvent('hub_click'));
  assert.deepEqual(getSessionFunnelCounts(), {});
});

test('www 301 redirect includes Strict-Transport-Security header', async () => {
  const res = await onRequest({
    request: new Request('https://www.thefreestack.com/alternatives?ref=test', { method: 'GET' }),
    waitUntil() {},
    async next() {
      throw new Error('origin must not be called for non-canonical host redirect');
    },
  });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), 'https://thefreestack.com/alternatives?ref=test');
  assert.equal(
    res.headers.get('strict-transport-security'),
    'max-age=31536000; includeSubDomains; preload'
  );
});

test('SiteFooter uses descriptive anchor text for the public issue tracker link', () => {
  const footerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/layout/SiteFooter.tsx'),
    'utf8'
  );
  assert.match(footerSrc, /text:\s*'FreeStack GitHub Issues'/);
  assert.doesNotMatch(footerSrc, /issuesUrl\.replace/);
});

test('non-home SSR graph links every stack, alternative, and collection hub within HTML budgets', () => {
  const categories = loadCategoriesFromDisk();
  const offers = loadOffersFromDisk();
  const offerBySlug = new Map(offers.map((o) => [o.identity.slug, o]));
  const categoryBySlug = new Map(categories.map((c) => [c.slug, c]));
  const categoryCounts = Object.fromEntries(
    categories.map((c) => [
      c.slug,
      offers.filter((o) => o.classification.category === c.slug).length,
    ])
  );
  const ctxBase = { categories, offers, offerBySlug, categoryBySlug, categoryCounts };

  const targets = [
    ...STACK_BLUEPRINTS.map((s) => `/stacks/${s.slug}`),
    ...ALTERNATIVE_HUBS.map((a) => `/alternatives/${a.slug}`),
    ...SEO_COLLECTIONS.map((c) => `/collections/${c.slug}`),
  ];
  const validHrefs = new Set([
    ...targets,
    ...COMPARISON_HUBS.map((c) => `/compare/${c.slug}`),
  ]);
  const routes = [
    '/about',
    '/collections',
    '/categories',
    '/learning',
    '/students',
    '/compare',
    '/alternatives',
    '/stacks',
    '/methodology',
    '/badge',
    '/submit',
    ...categories.map((c) => `/category/${c.slug}`),
    ...SEO_COLLECTIONS.map((c) => `/collections/${c.slug}`),
    ...ALTERNATIVE_HUBS.map((a) => `/alternatives/${a.slug}`),
    ...COMPARISON_HUBS.map((c) => `/compare/${c.slug}`),
    ...STACK_BLUEPRINTS.map((s) => `/stacks/${s.slug}`),
  ];

  const inlinks = new Map<string, number>(targets.map((t) => [t, 0]));
  for (const route of routes) {
    const html = buildRouteSsrSnapshot({ pathname: route, ...ctxBase });
    const gzBytes = zlib.gzipSync(html).length;
    assert.ok(gzBytes < 18 * 1024, `SSR snapshot too large on ${route}: ${gzBytes} B gz`);
    const hrefs = new Set(
      [...html.matchAll(/href="(\/(?:stacks|alternatives|collections|compare)\/[^"#?]+)"/g)].map(
        (m) => m[1]
      )
    );
    for (const href of hrefs) {
      assert.ok(validHrefs.has(href), `Broken hub link on ${route}: ${href}`);
      if (href !== route && inlinks.has(href)) {
        inlinks.set(href, (inlinks.get(href) ?? 0) + 1);
      }
    }
  }

  for (const target of targets) {
    const count = inlinks.get(target) ?? 0;
    assert.ok(count >= 4, `Expected >= 4 non-home non-offer SSR inlinks for ${target}, got ${count}`);
  }

  // Spot-check one offer per category to verify the decision-hub section stays capped (<= 8 links).
  for (const cat of categories) {
    const sample = offers.find((o) => o.classification.category === cat.slug);
    assert.ok(sample, `Missing sample offer for ${cat.slug}`);
    const html = buildRouteSsrSnapshot({ pathname: `/offer/${sample.identity.slug}`, ...ctxBase });
    const gzBytes = zlib.gzipSync(html).length;
    assert.ok(gzBytes < 15 * 1024, `Offer SSR too large on ${sample.identity.slug}: ${gzBytes} B gz`);
    const match = html.match(/<h2>Free Alternatives &amp; \$0 Stacks for [^<]+<\/h2>.*?<ul>(.*?)<\/ul>/);
    const count = match ? (match[1].match(/<li/g) ?? []).length : 0;
    assert.ok(count >= 1 && count <= 8, `Expected 1..8 hub links on ${sample.identity.slug}, got ${count}`);
  }
});
