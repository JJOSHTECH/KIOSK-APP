// Dateien speichern, im Browser wie in der Verwaltung am Tablet (Standalone-Webansicht).
// Die Webansicht kann keine Downloads und keine blob:-Adressen; dort reicht die App eine Brücke herein,
// die die Datei über „Speichern unter“ ablegt.

interface KioskAppBridge {
  saveFile(name: string, mime: string, base64: string): void;
}

export function inTabletApp() {
  return !!bridge();
}

function bridge(): KioskAppBridge | undefined {
  return (window as unknown as { KioskApp?: KioskAppBridge }).KioskApp;
}

export async function saveBlob(blob: Blob, name: string) {
  const app = bridge();
  if (app) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    app.saveFile(name, blob.type || 'application/octet-stream', btoa(bin));
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Download einer Server-Adresse (mit Anmeldung). Ohne Brücke wie bisher per Seitenwechsel. */
export async function downloadUrl(url: string, fallbackName: string) {
  if (!bridge()) {
    window.location.href = url;
    return;
  }
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`Download fehlgeschlagen (${res.status})`);
  const cd = res.headers.get('content-disposition') ?? '';
  const name = /filename="?([^";]+)"?/.exec(cd)?.[1] ?? fallbackName;
  await saveBlob(await res.blob(), name);
}
