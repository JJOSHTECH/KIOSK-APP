// ===== Products Page =====

import { useState } from 'react';
import { ImageModal, type ImageTarget } from '@/components/ImageModal';
import { CategoriesCard, useCategories } from '@/components/CategoriesCard';
import { EMPTY_PRICING, formFromPricing, PricingFields, pricingFromForm, withInherit, type PricingForm } from '@/components/PricingFields';
import { useProducts, useCreateProduct, useUpdateProduct, useDeleteProduct } from '@/hooks/useQueries';
import { Table } from '@/components/ui/Table';
import { Modal, ConfirmDialog } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { euroToCents, formatCurrency, generateClientId } from '@/lib/utils';
import { Plus, Search, Edit, Trash2, Loader2, AlertTriangle, History, EyeOff, Eye } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { defaultFor, effectiveRounding, presetKey, ROUNDING_PRESETS, roundingLabel, SURCHARGE_KEYS, type Inherit, type PricingDefaults, type ProductRounding } from '@/lib/pricing';

export function ProductsPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<Product | null>(null);
  const [imageFor, setImageFor] = useState<ImageTarget | null>(null);
  const [costsFor, setCostsFor] = useState<Product | null>(null);
  const [onlyLoss, setOnlyLoss] = useState(false);
  const queryClient = useQueryClient();
  const { data: costs = [] } = useQuery({ queryKey: ['costs', costsFor?.id], queryFn: () => api.getProductCosts(costsFor!.id), enabled: !!costsFor });
  // Preisvorschlag übernehmen: bei berechnetem Preis den Einkaufspreis setzen (Preis rechnet sich neu), sonst Festpreis
  const applySuggestion = useMutation({
    mutationFn: (p: Product) => p.pricing && p.economics?.cost_cents != null
      ? api.updateProduct(p.id, { pricing: { ...p.pricing, purchasePriceCents: p.economics.cost_cents } })
      : api.updateProduct(p.id, { priceCents: p.economics!.suggested_price_cents! }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['products'] }),
  });
  // Nicht mehr im Sortiment: an Tablets und Kundenseite ausblenden (wieder aufnehmbar)
  const discontinue = useMutation({
    mutationFn: (p: Product) => api.setDiscontinued(p.id, !p.discontinued),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] });
      queryClient.invalidateQueries({ queryKey: ['inventory'] });
    },
  });
  const [category, setCategory] = useState<number | 'alle' | 'ohne'>('alle');
  const [formData, setFormData] = useState({ name: '', price: '', categoryId: null as number | null }); // price: Festpreis in Euro als Text (Komma oder Punkt)
  // Preis berechnen (Einkaufspreis + Aufschläge) oder Festpreis
  const [calc, setCalc] = useState(true);
  const [pricingForm, setPricingForm] = useState<PricingForm>(EMPTY_PRICING);
  // Rundung des berechneten Preises: wie global, aus oder eigene Regel
  const [rounding, setRounding] = useState<ProductRounding>({ mode: 'global' });
  const { data: invSettings } = useQuery({ queryKey: ['inventorySettings'], queryFn: api.getInventorySettings });
  // Standard-Aufschläge: neue Produkte erben alles, bestehende behalten ihre Einstellung
  const ALL_INHERIT: Inherit = { margin: true, tax: true, deposit: true };
  const [inherit, setInherit] = useState<Inherit>(ALL_INHERIT);
  const { data: globalDefaults } = useQuery({ queryKey: ['pricingDefaults'], queryFn: api.getPricingDefaults });
  const [formErrors, setFormErrors] = useState<{ name?: string; priceCents?: string }>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const { data: products = [], isLoading, refetch } = useProducts({ limit: 50, offset: (page - 1) * 50 });
  const createMutation = useCreateProduct();
  const updateMutation = useUpdateProduct();
  const deleteMutation = useDeleteProduct();

  const { data: categories = [] } = useCategories();
  const categoryName = (id: number | null | undefined) => categories.find((c) => c.id === id)?.name;
  const filteredProducts = products.filter((p) =>
    p.name.toLowerCase().includes(search.toLowerCase()) &&
    (category === 'alle' || (category === 'ohne' ? !p.category_id : p.category_id === category)) &&
    (!onlyLoss || p.economics?.loss)
  );
  const lossCount = products.filter((p) => p.economics?.loss).length;
  const formCategory = categories.find((c) => c.id === formData.categoryId);
  const defaults = Object.fromEntries(SURCHARGE_KEYS.map((k) => [k, defaultFor(k, globalDefaults, formCategory)])) as PricingDefaults;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormErrors({});
    
    if (!formData.name.trim()) {
      setFormErrors({ name: 'Name ist erforderlich' });
      return;
    }
    const pricing = calc ? pricingFromForm(withInherit(pricingForm, inherit, defaults)) : null;
    if (calc && !pricing) {
      setFormErrors({ priceCents: 'Einkaufspreis und Aufschläge als Zahlen eingeben' });
      return;
    }
    const fixedCents = euroToCents(formData.price);
    if (!calc && !(fixedCents && fixedCents > 0)) {
      setFormErrors({ priceCents: 'Preis muss größer als 0 sein' });
      return;
    }
    const price = calc ? { pricing } : { priceCents: fixedCents! };

    setIsSubmitting(true);
    try {
      if (editingProduct) {
        await updateMutation.mutateAsync({ 
          id: editingProduct.id, 
          data: { name: formData.name.trim(), ...price, categoryId: formData.categoryId, rounding, inherit } 
        });
      } else {
        await createMutation.mutateAsync({ 
          name: formData.name.trim(), 
          ...price,
          categoryId: formData.categoryId,
          rounding,
          inherit,
        });
      }
      closeModal();
      refetch();
    } catch (err: any) {
      setFormErrors({ name: err.message || 'Fehler beim Speichern' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const openModal = (product?: Product) => {
    if (product) {
      setEditingProduct(product);
      setFormData({ name: product.name, price: (product.price_cents / 100).toFixed(2).replace('.', ','), categoryId: product.category_id ?? null });
      setCalc(!!product.pricing);
      setPricingForm(formFromPricing(product.pricing));
      setInherit(product.inherit ?? { margin: false, tax: false, deposit: false });
      setRounding(product.rounding?.mode === 'custom' && product.rounding.rule
        ? { mode: 'custom', rule: product.rounding.rule } : { mode: product.rounding?.mode === 'off' ? 'off' : 'global' });
    } else {
      setEditingProduct(null);
      setFormData({ name: '', price: '', categoryId: typeof category === 'number' ? category : null });
      setCalc(true);
      setPricingForm(EMPTY_PRICING);
      setInherit(ALL_INHERIT);
      setRounding({ mode: 'global' });
    }
    setFormErrors({});
    setIsModalOpen(true);
  };

  const closeModal = () => {
    setIsModalOpen(false);
    setEditingProduct(null);
    setFormData({ name: '', price: '', categoryId: null });
    setFormErrors({});
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Produkte</h1>
          <p className="text-kiosk-on-surface-variant">Artikel verwalten und Preise festlegen</p>
        </div>
        <Button onClick={() => openModal()}>
          <Plus className="w-4 h-4 mr-2" />
          Neues Produkt
        </Button>
      </div>

      <CategoriesCard onImage={setImageFor} />

      <div className="flex flex-wrap gap-4">
        <select
          className="input max-w-[14rem]"
          value={String(category)}
          onChange={(e) => setCategory(e.target.value === 'alle' || e.target.value === 'ohne' ? e.target.value : Number(e.target.value))}
          aria-label="Nach Kategorie filtern"
        >
          <option value="alle">Alle Kategorien</option>
          {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          <option value="ohne">Ohne Kategorie</option>
        </select>
        {lossCount > 0 && (
          <button type="button" onClick={() => setOnlyLoss(!onlyLoss)}
            className={`flex items-center gap-1 rounded-lg border px-3 text-sm ${onlyLoss ? 'border-red-400 text-red-300' : 'border-kiosk-surface-variant text-red-400'}`}>
            <AlertTriangle className="w-4 h-4" />{lossCount} mit Verlust
          </button>
        )}
        <div className="relative flex-1 max-w-md">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-kiosk-on-surface-variant" />
          <input
            type="text"
            placeholder="Produkt suchen…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="input pl-10"
          />
        </div>
      </div>

      <Card>
        <Table
          columns={[
            { key: 'image', header: 'Bild', render: (p) => (
              <button type="button" onClick={() => setImageFor({ kind: 'products', id: p.id, name: p.name, imageUrl: p.image_url })} title="Bild hochladen oder ändern"
                className="block h-12 w-12 overflow-hidden rounded-lg border border-dashed border-kiosk-surface-variant hover:border-kiosk-secondary">
                {p.image_url
                  ? <img src={p.image_url} alt="" className="h-full w-full object-contain" loading="lazy" />
                  : <span className="flex h-full w-full items-center justify-center text-xl text-kiosk-on-surface-variant">+</span>}
              </button>
            )},
            { key: 'name', header: 'Name', render: (p) => (
              <span className={p.discontinued ? 'text-kiosk-on-surface-variant' : ''}>
                {p.name}
                {p.discontinued && <span className="ml-2 rounded bg-kiosk-surface-variant px-1.5 py-0.5 text-xs">nicht im Sortiment</span>}
              </span>
            )},
            { key: 'category', header: 'Kategorie', render: (p) => categoryName(p.category_id) ?? <span className="text-kiosk-on-surface-variant">–</span> },
            { key: 'purchase', header: 'Einkauf', render: (p) => {
                const e = p.economics;
                return (
                  <button type="button" onClick={() => setCostsFor(p)} title="Einkaufspreis-Verlauf" className="text-left">
                    {e?.cost_cents != null
                      ? <span className="text-kiosk-on-surface-variant">{formatCurrency(e.cost_cents)}</span>
                      : <span className="text-xs text-kiosk-on-surface-variant">unbekannt</span>}
                    {e?.avg_cost_cents != null && e.avg_cost_cents !== e.cost_cents && (
                      <span className="block text-xs text-kiosk-on-surface-variant">Ø {formatCurrency(e.avg_cost_cents)}</span>
                    )}
                    {!p.pricing && <span className="block text-xs text-kiosk-on-surface-variant">Festpreis</span>}
                  </button>
                );
              } },
            { key: 'price', header: 'Preis', render: (p) => (
              <span>
                <span className="font-medium text-kiosk-primary">{formatCurrency(p.price_cents)}</span>
                {!!p.breakdown?.roundingCents && (
                  <span className="block text-xs text-kiosk-on-surface-variant" title={roundingLabel(p.rounding?.effective)}>
                    gerundet {p.breakdown.roundingCents > 0 ? '+' : '−'}{formatCurrency(Math.abs(p.breakdown.roundingCents))}
                  </span>
                )}
              </span>
            )},
            { key: 'profit', header: 'Gewinn/Stück', render: (p) => {
                const e = p.economics;
                if (!e || e.profit_cents == null) return <span className="text-kiosk-on-surface-variant">–</span>;
                return e.loss
                  ? <span className="inline-flex items-center gap-1 rounded bg-red-500/15 px-2 py-0.5 text-sm font-medium text-red-400" title="Nach Pfand und Steuer bleibt weniger als der Einkaufspreis">
                      <AlertTriangle className="w-3.5 h-3.5" />Verlust {formatCurrency(e.profit_cents)}
                    </span>
                  : <span className="text-green-400">{formatCurrency(e.profit_cents)}</span>;
              } },
            { key: 'suggest', header: 'Vorschlag', render: (p) => {
                const s = p.economics?.suggested_price_cents;
                if (s == null) return <span className="text-kiosk-on-surface-variant">–</span>;
                // berechneter Preis: übernehmen heißt den Einkaufspreis aktualisieren (ohne Aufrundung)
                const target = p.pricing && p.economics?.cost_cents != null && p.pricing.purchasePriceCents !== p.economics.cost_cents;
                const differs = p.pricing ? target : s !== p.price_cents;
                return (
                  <div className="flex items-center gap-2">
                    <span className={differs ? 'text-white' : 'text-kiosk-on-surface-variant'}>{formatCurrency(s)}</span>
                    {differs && (
                      <Button variant="ghost" size="sm" loading={applySuggestion.isPending && applySuggestion.variables?.id === p.id}
                        onClick={() => applySuggestion.mutate(p)}
                        title={p.pricing ? 'Jüngsten Einkaufspreis in die Preisberechnung übernehmen' : `Festpreis auf ${formatCurrency(s)} setzen`}>
                        Übernehmen
                      </Button>
                    )}
                  </div>
                );
              } },
            { key: 'stock', header: 'Bestand', render: (p) => p.stock == null
                ? <span className="text-xs text-kiosk-on-surface-variant">–</span>
                : <span className={p.stock_low ? 'text-red-400' : ''} title={`Verkaufsraum ${p.stock_shelf}, Lager ${p.stock_storage}`}>
                    {p.stock}{p.stock_low ? ' (niedrig)' : ''}
                    {p.sold_out && <span className="block text-xs font-semibold text-red-400">ausverkauft</span>}
                  </span> },
            { key: 'created_at', header: 'Erstellt', render: (p) => new Date(p.created_at).toLocaleDateString('de-DE') },
            { key: 'actions', header: 'Aktionen', render: (p) => (
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => openModal(p)} title="Bearbeiten">
                  <Edit className="w-4 h-4" />
                </Button>
                <Button variant="ghost" size="sm" loading={discontinue.isPending && discontinue.variables?.id === p.id}
                  onClick={() => discontinue.mutate(p)}
                  title={p.discontinued ? 'Wieder ins Sortiment (Tablets und Kundenseite zeigen es wieder)' : 'Nicht mehr im Sortiment (an Tablets und Kundenseite ausblenden)'}>
                  {p.discontinued ? <Eye className="w-4 h-4 text-green-400" /> : <EyeOff className="w-4 h-4" />}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setDeleteConfirm(p)} title="Löschen">
                  <Trash2 className="w-4 h-4 text-red-400" />
                </Button>
              </div>
            )},
          ]}
          data={filteredProducts}
          keyExtractor={(p) => p.id.toString()}
          emptyMessage="Keine Produkte gefunden"
        />
      </Card>

      <div className="flex justify-center">
        <Button variant="ghost" onClick={() => setPage(p => p - 1)} disabled={page <= 1}>Vorherige</Button>
        <span className="flex items-center px-4 text-kiosk-on-surface-variant">Seite {page}</span>
        <Button variant="ghost" onClick={() => setPage(p => p + 1)} disabled={filteredProducts.length < 50}>Nächste</Button>
      </div>

      <Modal isOpen={isModalOpen} onClose={closeModal} title={editingProduct ? 'Produkt bearbeiten' : 'Neues Produkt'}>
        <form onSubmit={handleSubmit} className="space-y-4">
          <Input
            label="Name"
            value={formData.name}
            onChange={(e) => setFormData({ ...formData, name: e.target.value })}
            error={formErrors.name}
            placeholder="z.B. Kaffee, Schokoriegel"
            autoFocus
          />
          <div>
            <label htmlFor="product-category" className="block text-sm font-medium text-kiosk-on-surface mb-1.5">Kategorie</label>
            <select
              id="product-category"
              className="input"
              value={formData.categoryId ?? ''}
              onChange={(e) => setFormData({ ...formData, categoryId: e.target.value ? Number(e.target.value) : null })}
            >
              <option value="">Ohne Kategorie</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <div className="flex rounded-lg border border-kiosk-surface-variant overflow-hidden w-fit">
            {([true, false] as const).map((c) => (
              <button key={String(c)} type="button" onClick={() => setCalc(c)}
                className={calc === c ? 'px-4 py-1.5 bg-kiosk-primary text-white text-sm' : 'px-4 py-1.5 text-sm text-kiosk-on-surface-variant hover:text-white'}>
                {c ? 'Preis berechnen' : 'Festpreis'}
              </button>
            ))}
          </div>
          {calc ? (
            <>
              <PricingFields form={pricingForm} onChange={setPricingForm} rounding={effectiveRounding(rounding, invSettings?.rounding)}
                inherit={inherit} defaults={defaults} onInherit={setInherit} />
              <div className="rounded-lg border border-kiosk-surface-variant p-3 space-y-2">
                <label htmlFor="product-rounding" className="block text-sm font-medium text-kiosk-on-surface">Verkaufspreis runden</label>
                <select id="product-rounding" className="input"
                  value={rounding.mode === 'custom' ? presetKey(rounding.rule) || 'custom' : rounding.mode}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === 'global' || v === 'off') return setRounding({ mode: v });
                    const p = ROUNDING_PRESETS.find((x) => x.key === v)!;
                    setRounding({ mode: 'custom', rule: { step: p.step, minus: p.minus, down: rounding.mode === 'custom' ? rounding.rule.down : false } });
                  }}>
                  <option value="global">wie global ({roundingLabel(invSettings?.rounding ?? null)})</option>
                  <option value="off">nicht runden</option>
                  {ROUNDING_PRESETS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
                </select>
                {rounding.mode === 'custom' && (
                  <label className="flex items-center gap-2 text-sm text-kiosk-on-surface">
                    <input type="checkbox" checked={rounding.rule.down}
                      onChange={(e) => setRounding({ mode: 'custom', rule: { ...rounding.rule, down: e.target.checked } })} />
                    auch abrunden (auf den nächstgelegenen Wert – kann einen kleinen Verlust bringen)
                  </label>
                )}
              </div>
            </>
          ) : (
            <Input
              label="Verkaufspreis (€)"
              inputMode="decimal"
              value={formData.price}
              onChange={(e) => setFormData({ ...formData, price: e.target.value })}
              placeholder="0,00"
            />
          )}
          {formErrors.priceCents && <p className="text-sm text-red-400">{formErrors.priceCents}</p>}
          <div className="flex justify-end gap-3 pt-4">
            <Button type="button" variant="secondary" onClick={closeModal}>Abbrechen</Button>
            <Button type="submit" loading={isSubmitting}>
              {editingProduct ? 'Speichern' : 'Anlegen'}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal isOpen={!!costsFor} onClose={() => setCostsFor(null)} title={`Einkaufspreis: ${costsFor?.name ?? ''}`} size="md">
        {costs.length === 0 ? (
          <p className="text-sm text-kiosk-on-surface-variant">Noch kein Einkaufspreis erfasst. Unter „Einkäufe“ einen Bon eintragen.</p>
        ) : (
          <ul className="max-h-[60vh] overflow-y-auto divide-y divide-kiosk-surface-variant text-sm">
            {costs.map((c) => (
              <li key={c.id} className="flex gap-3 py-1.5">
                <span className="w-24 text-kiosk-on-surface-variant">{new Date(c.created_at).toLocaleDateString('de-DE')}</span>
                <span className="w-20 font-medium text-white">{formatCurrency(c.cost_cents)}</span>
                <span className="flex-1 text-kiosk-on-surface-variant">
                  {c.source === 'purchase' ? `Einkauf${c.quantity ? ` (${c.quantity} Stück)` : ''}${c.supplier ? `, ${c.supplier}` : ''}` : 'von Hand'}
                  {c.admin_username ? ` · ${c.admin_username}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex items-center gap-1 text-xs text-kiosk-on-surface-variant"><History className="w-3.5 h-3.5" />Der jüngste Eintrag gilt als Einkaufspreis für Gewinn und Vorschlag.</div>
      </Modal>

      <ImageModal target={imageFor} onClose={() => setImageFor(null)} />

      <ConfirmDialog
        isOpen={!!deleteConfirm}
        onClose={() => setDeleteConfirm(null)}
        onConfirm={async () => {
          if (deleteConfirm) {
            await deleteMutation.mutateAsync(deleteConfirm.id);
            refetch();
            setDeleteConfirm(null);
          }
        }}
        title="Produkt löschen"
        message={`Produkt "${deleteConfirm?.name}" wirklich löschen?`}
        variant="danger"
        loading={deleteMutation.isPending}
      />
    </div>
  );
}

import type { Product } from '@/types';