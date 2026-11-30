// Neueste App-Version zum Herunterladen in der Verwaltung. Quelle: Releases des Repos (GitHub oder
// Gitea, gleiches Format; öffentlich), Adresse über APP_RELEASES_URL. Zählt nur echte Versionen (Tag vX.Y.Z, kein Vorab-Release, mit .apk), keine Probeläufe.

export interface AppRelease {
  version: string;
  url: string;
  publishedAt: string | null;
}

export const DEFAULT_APP_RELEASES_URL = 'https://api.github.com/repos/JJOSHTECH/KIOSK-APP/releases?per_page=30';

interface GiteaRelease {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string;
  assets?: Array<{ name?: string; browser_download_url?: string }>;
}

const parts = (v: string) => v.split('.').map(Number);
function newer(a: string, b: string) {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** Aus der Release-Liste die höchste echte Version mit APK. */
export function pickAppRelease(list: unknown): AppRelease | null {
  if (!Array.isArray(list)) return null;
  let best: AppRelease | null = null;
  for (const r of list as GiteaRelease[]) {
    const m = /^v(\d+\.\d+\.\d+)$/.exec(r?.tag_name ?? '');
    if (!m || r.draft || r.prerelease) continue;
    const apk = (r.assets ?? []).find((a) => a?.name?.endsWith('.apk') && a.browser_download_url?.startsWith('https://'));
    if (!apk) continue;
    if (!best || newer(m[1], best.version)) best = { version: m[1], url: apk.browser_download_url!, publishedAt: r.published_at ?? null };
  }
  return best;
}

/** Holt die Version höchstens alle 10 Minuten; ist Gitea nicht erreichbar, bleibt der letzte bekannte Stand. */
export function appReleaseSource(url: string | null, fetchFn: typeof fetch = fetch) {
  let cached: AppRelease | null = null;
  let fetchedAt = 0;
  return async function latest(): Promise<AppRelease | null> {
    if (!url || Date.now() - fetchedAt < 10 * 60_000) return cached;
    fetchedAt = Date.now();
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } });
      if (res.ok) cached = pickAppRelease(await res.json()) ?? cached;
    } catch {
      // Gitea nicht erreichbar: letzten Stand behalten
    }
    return cached;
  };
}
