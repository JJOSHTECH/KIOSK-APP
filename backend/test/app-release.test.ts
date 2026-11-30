// Download-Knopf für die App: Auswahl der Version aus den Gitea-Releases, Zwischenspeicher.
import { describe, expect, it } from 'vitest';
import { appReleaseSource, pickAppRelease } from '../src/app-release.js';

const rel = (tag: string, extra: object = {}) => ({
  tag_name: tag, draft: false, prerelease: false, published_at: '2026-11-26T10:00:00Z',
  assets: [{ name: `kiosk-app-${tag.slice(1)}.apk`, browser_download_url: `https://git.example/${tag}.apk` }], ...extra,
});

describe('App-Version zum Herunterladen', () => {
  it('nimmt die höchste echte Version mit APK, keine Probeläufe oder Entwürfe', () => {
    expect(pickAppRelease([
      rel('probelauf-weg-b-2', { prerelease: true }),
      rel('v1.9.0'),
      rel('v1.15.0'),
      rel('v1.16.0', { draft: true }),
      rel('v1.17.0', { assets: [] }),
      rel('v1.10.0'),
    ])).toEqual({ version: '1.15.0', url: 'https://git.example/v1.15.0.apk', publishedAt: '2026-11-26T10:00:00Z' });
    expect(pickAppRelease([])).toBeNull();
    expect(pickAppRelease({ message: 'not found' })).toBeNull();
  });

  it('fragt höchstens alle 10 Minuten und behält bei Ausfall den letzten Stand', async () => {
    let calls = 0;
    let fail = false;
    const fake = (async () => {
      calls++;
      if (fail) throw new Error('weg');
      return new Response(JSON.stringify([rel('v1.15.0')]));
    }) as typeof fetch;
    const latest = appReleaseSource('https://git.example/api', fake);
    expect((await latest())?.version).toBe('1.15.0');
    expect((await latest())?.version).toBe('1.15.0');
    expect(calls).toBe(1);
    expect(await appReleaseSource(null, fake)()).toBeNull();
    fail = true;
    const realNow = Date.now;
    Date.now = () => realNow() + 11 * 60_000;
    try {
      expect((await latest())?.version).toBe('1.15.0');
      expect(calls).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });
});
