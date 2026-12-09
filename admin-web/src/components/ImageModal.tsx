// Bild eines Produkts oder Symbol einer Kategorie: Foto hochladen, der Server stellt frei und zeichnet
// im Stil des Kiosk-Symbols um. Angezeigt wird die gewählte Variante (Icon-Stil, freigestellt oder Original).
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ImagePlus, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { inTabletApp } from '@/lib/download';

/** Verwaltung im Tablet hat keine Bildverarbeitung: Foto auf höchstens 512 px als PNG verkleinern. */
async function shrink(file: File): Promise<File> {
  const bmp = await createImageBitmap(file);
  const f = Math.min(1, 512 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * f);
  c.height = Math.round(bmp.height * f);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/png'));
  if (!blob) throw new Error('Bild ließ sich nicht verkleinern');
  return new File([blob], 'bild.png', { type: 'image/png' });
}
import type { ImageKind, ProductImageInfo, ProductImageVariant } from '@/types';

const LABELS: Record<ProductImageVariant, string> = { styled: 'Icon-Stil', cutout: 'Freigestellt', original: 'Original' };

export interface ImageTarget {
  kind: ImageKind;
  id: number;
  name: string;
  imageUrl: string | null | undefined;
}

export function ImageModal({ target, onClose }: { target: ImageTarget | null; onClose: () => void }) {
  const product = target;
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const info = useQuery({
    queryKey: ['image', product?.kind, product?.id],
    queryFn: () => api.getImage(product!.kind, product!.id).catch(() => null),
    enabled: !!product?.imageUrl,
  });
  const [current, setCurrent] = useState<ProductImageInfo | null>(null);
  const data = current ?? info.data ?? null;

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['products'] });
    queryClient.invalidateQueries({ queryKey: ['categories'] });
  };

  async function upload(file: File) {
    setBusy(true);
    setError(null);
    try {
      setCurrent(await api.uploadImage(product!.kind, product!.id, inTabletApp() ? await shrink(file) : file));
      refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function reprocess() {
    setBusy(true);
    setError(null);
    try {
      setCurrent(await api.reprocessImage(product!.kind, product!.id));
      refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function choose(variant: ProductImageVariant) {
    try {
      setCurrent(await api.setImageVariant(product!.kind, product!.id, variant));
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function remove() {
    if (!confirm(product!.kind === 'categories' ? 'Symbol dieser Kategorie entfernen?' : 'Bild dieses Produkts entfernen?')) return;
    await api.deleteImage(product!.kind, product!.id);
    setCurrent(null);
    queryClient.setQueryData(['image', product!.kind, product!.id], null);
    refresh();
    onClose();
  }

  const close = () => { setCurrent(null); setError(null); onClose(); };

  return (
    <Modal isOpen={!!product} onClose={close} title={`${product?.kind === 'categories' ? 'Symbol' : 'Bild'}: ${product?.name ?? ''}`} size="lg">
      <div className="space-y-4">
        <p className="text-sm text-kiosk-on-surface-variant">
          {inTabletApp()
            ? 'Foto oder Bild auswählen. Es wird so übernommen, wie es ist (verkleinert); Freistellen und Icon-Stil gibt es nur mit Server.'
            : 'Foto hochladen (am besten das Produkt allein vor ruhigem Hintergrund). Der Kiosk-Server stellt es frei und zeichnet es im Stil des Kiosk-Symbols um; alles lokal, das Foto verlässt den Server nicht.'}
        </p>
        <input
          ref={fileRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          capture="environment"
          className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }}
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => fileRef.current?.click()} loading={busy}>
            <ImagePlus className="w-4 h-4 mr-2" />
            {data ? 'Neues Foto' : 'Foto hochladen'}
          </Button>
          {data && !inTabletApp() && (
            <Button variant="secondary" onClick={() => void reprocess()} disabled={busy} title="Freistellen und Icon-Stil aus dem gespeicherten Original neu berechnen">
              <RefreshCw className="w-4 h-4 mr-2" /> Neu berechnen
            </Button>
          )}
          {data && (
            <Button variant="ghost" onClick={remove}>
              <Trash2 className="w-4 h-4 mr-2 text-red-400" /> Bild entfernen
            </Button>
          )}
          {busy && <span className="flex items-center gap-2 text-sm text-kiosk-on-surface-variant"><Loader2 className="w-4 h-4 animate-spin" /> wird verarbeitet …</span>}
        </div>
        {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
        {data && (
          <div className="grid grid-cols-3 gap-3">
            {(Object.keys(LABELS) as ProductImageVariant[]).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => void choose(v)}
                className={cn(
                  'rounded-xl border-2 p-2 text-sm transition',
                  data.variant === v ? 'border-kiosk-primary bg-kiosk-primary/10 text-white' : 'border-kiosk-surface-variant text-kiosk-on-surface-variant hover:border-kiosk-secondary'
                )}
              >
                <span className="block aspect-square overflow-hidden rounded-lg bg-[repeating-conic-gradient(#155A55_0_25%,#0F4743_0_50%)] bg-[length:16px_16px]">
                  <img src={data.variants[v]} alt={LABELS[v]} className="h-full w-full object-contain" />
                </span>
                <span className="mt-2 block">{LABELS[v]}{data.variant === v ? ' ✓' : ''}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
