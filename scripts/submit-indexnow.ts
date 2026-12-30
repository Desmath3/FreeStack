/**
 * Submit changed canonical URLs to IndexNow (api.indexnow.org).
 *
 * SAFETY DEFAULTS:
 * - Defaults to DRY RUN — never sends a live POST unless `--submit` is passed.
 * - Reads ONLY changed offer slugs from `data/offer-history.json` or an explicit
 *   `--git-range <from..to>` diff, excluding `needs_review` / non-canonical URLs.
 * - Supports `--since=YYYY-MM-DD` or `--recent-verified=<days>` to load
 *   `data/offers/` JSON files, filter strictly to `verification.status === 'verified'`
 *   offers whose `last_verified_at` (or `metadata.created_at`) is on/after that
 *   UTC date, and submit ONLY those canonical `/offer/<slug>` URLs.
 * - Supports `--include-hubs` to merge unindexed `/stacks/*`, `/alternatives/*`,
 *   and `/collections/*` hub URLs from `docs/seo/gsc-inspection-log.jsonl`.
 * - Refuses to dump all ~8,665 sitemap URLs unless `--all-sitemap` is explicitly
 *   passed.
 *
 * Usage:
 *   npx tsx scripts/submit-indexnow.ts                                    # dry-run from data/offer-history.json
 *   npx tsx scripts/submit-indexnow.ts --since=2026-12-28 --dry-run       # preview newly verified offers
 *   npx tsx scripts/submit-indexnow.ts --recent-verified=2 --include-hubs # dry-run last 2 days + unindexed hubs
 *   npx tsx scripts/submit-indexnow.ts --git-range HEAD~1..HEAD
 *   npx tsx scripts/submit-indexnow.ts --submit                           # live POST changed URLs only
 *   npx tsx scripts/submit-indexnow.ts --all-sitemap --submit             # explicit full-sitemap bulk submit
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadOffersFromDisk } from '../src/lib/data/nodeLoader.ts';

const HOST = 'thefreestack.com';
const ORIGIN = `https://${HOST}`;
const KEY = '3a935cd4f7ef47108870148a6a182b9d';
const KEY_LOCATION = `${ORIGIN}/${KEY}.txt`;
const SITEMAP_INDEX_URL = `${ORIGIN}/sitemap.xml`;
const ENDPOINT = 'https://api.indexnow.org/IndexNow';
const BATCH_SIZE = 10_000;
const SLUG_RE = /^[a-z0-9-]{1,140}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UNINDEXED_HUB_PATH_RE = /^\/(?:stacks|alternatives|collections)\/[a-z0-9-]+$/;

const SHOULD_SUBMIT = process.argv.includes('--submit') && !process.argv.includes('--dry-run');
const ALL_SITEMAP = process.argv.includes('--all-sitemap');
const INCLUDE_HUBS = process.argv.includes('--include-hubs');

interface IndexNowOfferCandidate {
  identity: { slug: string };
  verification: { status: string; last_verified_at?: string | null };
  metadata?: { created_at?: string | null };
}

interface GscLogEntry {
  url?: string;
  indexed?: boolean;
}

function readArg(flag: string): string | undefined {
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === flag) return process.argv[i + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

function validateIsoDate(value: string): string {
  if (!ISO_DATE_RE.test(value)) {
    throw new Error(`Invalid --since date format (expected YYYY-MM-DD): ${value}`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid --since calendar date: ${value}`);
  }
  return value;
}

function resolveSinceDate(
  sinceArg: string | undefined,
  recentDaysArg: string | undefined
): string | undefined {
  if (sinceArg !== undefined && recentDaysArg !== undefined) {
    throw new Error('Pass either --since=YYYY-MM-DD or --recent-verified=<days>, not both.');
  }
  if (sinceArg !== undefined) {
    return validateIsoDate(sinceArg);
  }
  if (recentDaysArg !== undefined) {
    if (!/^\d+$/.test(recentDaysArg)) {
      throw new Error(`Invalid --recent-verified value (expected non-negative integer days): ${recentDaysArg}`);
    }
    const days = Number.parseInt(recentDaysArg, 10);
    return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  }
  return undefined;
}

function extractIsoDate(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string' || value.length < 10) return undefined;
  const prefix = value.slice(0, 10);
  return ISO_DATE_RE.test(prefix) ? prefix : undefined;
}

export function collectRecentVerifiedSlugs(
  offers: readonly IndexNowOfferCandidate[],
  sinceDate: string
): string[] {
  const cutoff = validateIsoDate(sinceDate);
  const slugs = new Set<string>();
  for (const offer of offers) {
    if (offer.verification.status !== 'verified') continue;
    const verifiedAt = extractIsoDate(offer.verification.last_verified_at);
    const createdAt = extractIsoDate(offer.metadata?.created_at);
    if ((verifiedAt && verifiedAt >= cutoff) || (createdAt && createdAt >= cutoff)) {
      slugs.add(offer.identity.slug);
    }
  }
  return [...slugs].sort();
}

function collectUnindexedHubUrls(rootDir: string): string[] {
  const logPath = path.join(rootDir, 'docs', 'seo', 'gsc-inspection-log.jsonl');
  if (!fs.existsSync(logPath)) {
    console.log('[submit-indexnow] --include-hubs: no docs/seo/gsc-inspection-log.jsonl found (0 hubs added).');
    return [];
  }
  const latestByUrl = new Map<string, GscLogEntry>();
  for (const line of fs.readFileSync(logPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as GscLogEntry;
      if (typeof entry.url === 'string' && entry.url.startsWith(`${ORIGIN}/`)) {
        latestByUrl.set(entry.url, entry);
      }
    } catch {
      // Ignore malformed JSONL lines so a partial append never breaks submissions.
    }
  }
  const hubUrls = new Set<string>();
  for (const [url, entry] of latestByUrl) {
    if (entry.indexed) continue;
    const pathname = url.slice(ORIGIN.length);
    if (UNINDEXED_HUB_PATH_RE.test(pathname)) {
      hubUrls.add(url);
    }
  }
  return [...hubUrls].sort();
}

function parseLocs(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].replace(/&amp;/g, '&'));
}

async function collectAllSitemapUrls(): Promise<string[]> {
  const indexRes = await fetch(SITEMAP_INDEX_URL);
  if (!indexRes.ok) throw new Error(`Sitemap index fetch failed: HTTP ${indexRes.status}`);
  const indexXml = await indexRes.text();
  if (!indexXml.includes('<sitemapindex')) {
    return parseLocs(indexXml);
  }
  const urls: string[] = [];
  for (const childUrl of parseLocs(indexXml)) {
    const childRes = await fetch(childUrl);
    if (!childRes.ok) throw new Error(`Sitemap child fetch failed (${childUrl}): HTTP ${childRes.status}`);
    urls.push(...parseLocs(await childRes.text()));
  }
  return urls;
}

function collectChangedSlugsFromHistory(rootDir: string): string[] {
  const historyPath = path.join(rootDir, 'data', 'offer-history.json');
  if (!fs.existsSync(historyPath)) return [];
  const raw = JSON.parse(fs.readFileSync(historyPath, 'utf8')) as {
    entries?: Record<string, unknown[]>;
  };
  if (!raw || typeof raw.entries !== 'object' || !raw.entries) return [];
  return Object.keys(raw.entries).filter((s) => SLUG_RE.test(s));
}

function collectChangedSlugsFromGitRange(range: string): string[] {
  if (!/^[a-zA-Z0-9._^~/-]+\.\.[a-zA-Z0-9._^~/-]+$/.test(range)) {
    throw new Error(`Invalid --git-range format: ${range}`);
  }
  const diff = execFileSync('git', ['diff', '-U0', range, '--', 'data/offers'], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const slugs = new Set<string>();
  for (const match of diff.matchAll(/^[+-].*"slug"\s*:\s*"([a-z0-9-]+)"/gm)) {
    slugs.add(match[1]);
  }
  return [...slugs];
}

export function filterIndexableOfferUrls(
  candidateSlugs: readonly string[],
  verifiedSlugSet: ReadonlySet<string>
): string[] {
  const unique = new Set<string>();
  for (const slug of candidateSlugs) {
    if (!SLUG_RE.test(slug)) continue;
    if (!verifiedSlugSet.has(slug)) continue;
    unique.add(`${ORIGIN}/offer/${slug}`);
  }
  return [...unique].sort();
}

async function main(): Promise<void> {
  const rootDir = process.cwd();
  const gitRange = readArg('--git-range');
  const sinceDate = resolveSinceDate(readArg('--since'), readArg('--recent-verified'));

  if (ALL_SITEMAP && (sinceDate || gitRange || INCLUDE_HUBS)) {
    throw new Error('--all-sitemap cannot be combined with --since, --recent-verified, --git-range, or --include-hubs.');
  }

  let urls: string[] = [];
  let sourceLabel = '';

  if (ALL_SITEMAP) {
    urls = (await collectAllSitemapUrls()).filter((u) => u.startsWith(`${ORIGIN}/`));
    sourceLabel = `full sitemap (${SITEMAP_INDEX_URL})`;
  } else {
    const offers = loadOffersFromDisk(rootDir);
    const verifiedSlugs = new Set(
      offers.filter((o) => o.verification.status === 'verified').map((o) => o.identity.slug)
    );
    const changedSlugs = sinceDate
      ? collectRecentVerifiedSlugs(offers, sinceDate)
      : gitRange
        ? collectChangedSlugsFromGitRange(gitRange)
        : collectChangedSlugsFromHistory(rootDir);
    urls = filterIndexableOfferUrls(changedSlugs, verifiedSlugs);
    sourceLabel = sinceDate
      ? `verified offers since ${sinceDate}`
      : gitRange
        ? `git diff ${gitRange}`
        : 'data/offer-history.json';
  }

  if (INCLUDE_HUBS) {
    const hubUrls = collectUnindexedHubUrls(rootDir);
    if (hubUrls.length > 0) {
      urls = [...new Set([...urls, ...hubUrls])].sort();
    }
    sourceLabel += ` + --include-hubs (${hubUrls.length})`;
  }

  // Explicit targeted paths (comma-separated, same-origin only) merged into the
  // batch — e.g. new hub/stack pages a git-diff of data/offers cannot express.
  const explicitPaths = (readArg('--paths') ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.startsWith('/') && !p.includes('..') && !p.includes('?') && !p.includes('#'));
  if (explicitPaths.length > 0) {
    const extraUrls = explicitPaths.map((p) => `${ORIGIN}${p}`);
    urls = [...new Set([...urls, ...extraUrls])].sort();
    sourceLabel += ` + --paths (${extraUrls.length})`;
  }

  console.log(`[submit-indexnow] source=${sourceLabel}`);
  console.log(`[submit-indexnow] prepared ${urls.length} canonical verified URL(s)`);
  if (urls.length > 0 && urls.length <= 25) {
    for (const url of urls) console.log(`  - ${url}`);
  } else if (urls.length > 0) {
    console.log(`[submit-indexnow] sample: ${urls.slice(0, 5).join(', ')}`);
  }

  if (!SHOULD_SUBMIT) {
    console.log('[submit-indexnow] dry run (default) — pass --submit to POST to IndexNow.');
    return;
  }

  if (urls.length === 0) {
    console.log('[submit-indexnow] zero changed URLs to submit — exiting cleanly.');
    return;
  }

  for (let i = 0; i < urls.length; i += BATCH_SIZE) {
    const batch = urls.slice(i, i + BATCH_SIZE);
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host: HOST, key: KEY, keyLocation: KEY_LOCATION, urlList: batch }),
    });
    const body = (await res.text()).slice(0, 500);
    console.log(
      `[submit-indexnow] batch ${Math.floor(i / BATCH_SIZE) + 1}: ${batch.length} URLs -> HTTP ${res.status} ${body}`
    );
    if (res.status !== 200 && res.status !== 202) {
      process.exit(1);
    }
  }
  console.log('[submit-indexnow] done.');
}

const isDirectRun =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith('submit-indexnow.ts');

if (isDirectRun) {
  main().catch((err) => {
    console.error('[submit-indexnow] Failed:', err);
    process.exit(1);
  });
}
