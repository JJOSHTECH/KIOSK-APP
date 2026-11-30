// Kategorien: anlegen, umbenennen, Reihenfolge, löschen; jede mit eigenem Symbol (wie Produktbilder).
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Edit, FolderOpen, Plus, Trash2 } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { api } from '@/lib/api';
import type { Category } from '@/types';
import type { ImageTarget } from '@/components/ImageModal';
import { SURCHARGE_KEYS, SURCHARGE_LABEL, surchargeLabel, type CategoryDefaults, type SurchargeKey } from '@/lib/pricing';
import { SurchargeInput, surchargeFromText, textFromSurcharge, type SurchargeText } from '@/components/SurchargeInput';

const FALLBACK = { margin: 'pct', tax: 'pct', deposit: 'abs' } as const;
type DefaultsForm = Record<SurchargeKey, { inherit: boolean; text: SurchargeText }>;
const formFromDefaults = (d?: CategoryDefaults): DefaultsForm =>
  Object.fromEntries(SURCHARGE_KEYS.map((k) => [k, { inherit: d?.[k]?.inherit ?? true, text: textFromSurcharge(d?.[k]?.value, FALLBACK[k]) }])) as DefaultsForm;

export function useCategories() {
  return useQuery({ queryKey: ['categories'], queryFn: api.getCategories });
}

export function CategoriesCard({ onImage }: { onImage: (t: ImageTarget) => void }) {
  const queryClient = useQueryClient();
  const { data: categories = [] } = useCategories();
  const [edit, setEdit] = useState<Category | 'neu' | null>(null);
  const [name, setName] = useState('');
  const [defaults, setDefaults] = useState<DefaultsForm>(formFromDefaults());
  const { data: globalDefaults } = useQuery({ queryKey: ['pricingDefaults'], queryFn: api.getPricingDefaults });
  const parsedDefaults = Object.fromEntries(SURCHARGE_KEYS.map((k) => [k, {
    inherit: defaults[k].inherit, value: defaults[k].inherit ? null : surchargeFromText(defaults[k].text),
  }])) as Record<SurchargeKey, { inherit: boolean; value: CategoryDefaults[SurchargeKey]['value'] | undefined }>;
  const defaultsOk = SURCHARGE_KEYS.every((k) => parsedDefaults[k].value !== undefined);
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['categories'] });
    queryClient.invalidateQueries({ queryKey: ['products'] });
  };

  const save = useMutation({
    mutationFn: () => {
      const d = parsedDefaults as CategoryDefaults;
      return edit === 'neu' ? api.createCategory({ name: name.trim(), defaults: d }) : api.updateCategory((edit as Category).id, { name: name.trim(), defaults: d });
    },
    onSuccess: () => { refresh(); setEdit(null); },
  });

  // Reihenfolge: mit dem Nachbarn tauschen
  async function move(index: number, dir: -1 | 1) {
    const a = categories[index];
    const b = categories[index + dir];
    if (!a || !b) return;
    const sa = a.sort_order === b.sort_order ? a.sort_order + dir : b.sort_order;
    await api.updateCategory(a.id, { sortOrder: sa });
    await api.updateCategory(b.id, { sortOrder: a.sort_order });
    refresh();
  }

  async function remove(c: Category) {
    if (!confirm(`Kategorie „${c.name}“ löschen? ${c.product_count ? `${c.product_count} Produkte bleiben erhalten, nur ohne Kategorie.` : ''}`)) return;
    await api.deleteCategory(c.id);
    refresh();
  }

  return (
    <Card>
      <CardHeader
        title="Kategorien"
        subtitle="Gruppieren die Produkte am Gerät und auf der Kundenseite. Auf das Symbol tippen, um ein Bild hochzuladen."
        icon={FolderOpen}
        action={<Button size="sm" onClick={() => { save.reset(); setName(''); setDefaults(formFromDefaults()); setEdit('neu'); }}><Plus className="w-4 h-4 mr-1" /> Kategorie</Button>}
      />
      {categories.length === 0 ? (
        <p className="text-sm text-kiosk-on-surface-variant">Noch keine Kategorien. Produkte ohne Kategorie stehen unter „Sonstiges“.</p>
      ) : (
        <ul className="divide-y divide-kiosk-surface-variant">
          {categories.map((c, i) => (
            <li key={c.id} className="flex items-center gap-3 py-2">
              <button
                type="button"
                onClick={() => onImage({ kind: 'categories', id: c.id, name: c.name, imageUrl: c.image_url })}
                className="h-11 w-11 shrink-0 overflow-hidden rounded-lg border border-dashed border-kiosk-surface-variant hover:border-kiosk-secondary"
                title="Symbol hochladen oder ändern"
              >
                {c.image_url
                  ? <img src={c.image_url} alt="" className="h-full w-full object-contain" />
                  : <span className="flex h-full w-full items-center justify-center text-lg text-kiosk-on-surface-variant">+</span>}
              </button>
              <span className="flex-1 min-w-0">
                <span className="block truncate text-white">{c.name}</span>
                <span className="text-xs text-kiosk-on-surface-variant">
                  {c.product_count === 1 ? '1 Produkt' : `${c.product_count} Produkte`}
                  {SURCHARGE_KEYS.filter((k) => c.defaults && !c.defaults[k].inherit)
                    .map((k) => ` · ${SURCHARGE_LABEL[k]} ${surchargeLabel(c.defaults![k].value)}`).join('')}
                </span>
              </span>
              <Button variant="ghost" size="sm" disabled={i === 0} onClick={() => void move(i, -1)} title="Nach oben"><ArrowUp className="w-4 h-4" /></Button>
              <Button variant="ghost" size="sm" disabled={i === categories.length - 1} onClick={() => void move(i, 1)} title="Nach unten"><ArrowDown className="w-4 h-4" /></Button>
              <Button variant="ghost" size="sm" onClick={() => { save.reset(); setName(c.name); setDefaults(formFromDefaults(c.defaults)); setEdit(c); }} title="Bearbeiten"><Edit className="w-4 h-4" /></Button>
              <Button variant="ghost" size="sm" onClick={() => void remove(c)} title="Löschen"><Trash2 className="w-4 h-4 text-red-400" /></Button>
            </li>
          ))}
        </ul>
      )}

      <Modal isOpen={edit !== null} onClose={() => setEdit(null)} title={edit === 'neu' ? 'Neue Kategorie' : 'Kategorie bearbeiten'} size="sm">
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          <Input label="Name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="z. B. Getränke, Snacks, Süßes" autoFocus
            error={save.isError ? (save.error as Error).message : undefined} />
          <div className="space-y-3 rounded-lg border border-kiosk-surface-variant p-3">
            <p className="text-sm font-medium text-kiosk-on-surface">Standard-Aufschläge dieser Kategorie</p>
            <p className="-mt-2 text-xs text-kiosk-on-surface-variant">Gelten für Produkte der Kategorie, die „Standard“ angehakt haben. Leer = kein Aufschlag.</p>
            {SURCHARGE_KEYS.map((k) => (
              <div key={k} className="space-y-1">
                <label className="flex items-center gap-2 text-sm text-kiosk-on-surface">
                  <input type="checkbox" checked={defaults[k].inherit}
                    onChange={(e) => setDefaults({ ...defaults, [k]: { ...defaults[k], inherit: e.target.checked } })} />
                  {SURCHARGE_LABEL[k]} wie global ({surchargeLabel(globalDefaults?.[k])})
                </label>
                {!defaults[k].inherit && (
                  <SurchargeInput label={`${SURCHARGE_LABEL[k]} in dieser Kategorie`} text={defaults[k].text}
                    onChange={(text) => setDefaults({ ...defaults, [k]: { ...defaults[k], text } })} />
                )}
              </div>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setEdit(null)}>Abbrechen</Button>
            <Button type="submit" loading={save.isPending} disabled={!name.trim() || !defaultsOk}>Speichern</Button>
          </div>
        </form>
      </Modal>
    </Card>
  );
}
