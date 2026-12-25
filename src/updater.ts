import * as https from 'https';

export const DEFAULT_UPDATE_REPO = 'devbaoo/claude-auto-switcher';
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
  releaseUrl: string;
  publishedAt?: string;
  updateAvailable: boolean;
  checkedAt: number;
}

export interface ReleaseFetcherResult {
  tagName: string;
  htmlUrl: string;
  publishedAt?: string;
  prerelease?: boolean;
  draft?: boolean;
}

export type ReleaseFetcher = (repo: string, currentVersion: string) => Promise<ReleaseFetcherResult | undefined>;

/** Parses "v1.2.3" or "1.2.3" into [major, minor, patch]. Returns undefined for invalid strings. */
export function parseSemver(raw: string | undefined): [number, number, number] | undefined {
  if (!raw) return undefined;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i.exec(raw.trim());
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** True when `latest` is strictly greater than `current` (major.minor.patch). */
export function isNewerVersion(latest: string | undefined, current: string | undefined): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  if (a[0] !== b[0]) return a[0] > b[0];
  if (a[1] !== b[1]) return a[1] > b[1];
  return a[2] > b[2];
}

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

/** Fetches the latest GitHub release metadata over HTTPS with an 8s timeout. Never throws on network errors. */
export function fetchLatestGithubRelease(
  repo: string = DEFAULT_UPDATE_REPO,
  currentVersion = '0.0.0',
  timeoutMs = 8_000,
): Promise<ReleaseFetcherResult | undefined> {
  return new Promise((resolve) => {
    const req = https.get(
      {
        hostname: 'api.github.com',
        path: `/repos/${repo}/releases/latest`,
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `claude-auto-switcher/${normalizeVersion(currentVersion)}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(undefined);
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              tag_name?: unknown;
              html_url?: unknown;
              published_at?: unknown;
              prerelease?: unknown;
              draft?: unknown;
            };
            if (typeof parsed.tag_name !== 'string' || !parsed.tag_name.trim()) {
              resolve(undefined);
              return;
            }
            resolve({
              tagName: parsed.tag_name.trim(),
              htmlUrl:
                typeof parsed.html_url === 'string' && parsed.html_url.startsWith('https://')
                  ? parsed.html_url
                  : `https://github.com/${repo}/releases/latest`,
              publishedAt: typeof parsed.published_at === 'string' ? parsed.published_at : undefined,
              prerelease: parsed.prerelease === true,
              draft: parsed.draft === true,
            });
          } catch {
            resolve(undefined);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(undefined);
    });
    req.on('error', () => resolve(undefined));
  });
}

export async function checkForPluginUpdate(opts: {
  currentVersion: string;
  repo?: string;
  now?: () => number;
  fetcher?: ReleaseFetcher;
}): Promise<UpdateInfo | undefined> {
  const repo = opts.repo ?? DEFAULT_UPDATE_REPO;
  const fetcher = opts.fetcher ?? fetchLatestGithubRelease;
  const now = opts.now ?? Date.now;
  let release: ReleaseFetcherResult | undefined;
  try {
    release = await fetcher(repo, opts.currentVersion);
  } catch {
    return undefined;
  }
  if (!release || release.draft || release.prerelease) return undefined;
  const current = normalizeVersion(opts.currentVersion);
  const latest = normalizeVersion(release.tagName);
  return {
    currentVersion: current,
    latestVersion: latest,
    releaseUrl: release.htmlUrl,
    publishedAt: release.publishedAt,
    updateAvailable: isNewerVersion(latest, current),
    checkedAt: now(),
  };
}
