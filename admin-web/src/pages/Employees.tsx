// ===== Employees Page =====

import { useRef, useState } from 'react';
import { useEmployees, useCreateEmployee, useUpdateEmployee, useDeleteEmployee, useTopupEmployee } from '@/hooks/useQueries';
import { Table } from '@/components/ui/Table';
import { Modal, ConfirmDialog } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { Card, CardHeader } from '@/components/ui/Card';
import { cn, formatCurrency, formatDate, parseUid, validateUid, generateClientId } from '@/lib/utils';
import { Plus, Search, Edit, Trash2, CreditCard, Loader2, Lock, Unlock, X, Mail, Globe } from 'lucide-react';
import { api } from '@/lib/api';
import { CardConflictsCard } from '@/components/CardConflictsCard';

export function EmployeesPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<Employee | null>(null);
  const [formData, setFormData] = useState({ uid: '', name: '', email: '', balanceCents: 0 });
  const [formErrors, setFormErrors] = useState<Partial<typeof formData>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const { data: employees = [], isLoading, refetch } = useEmployees({ limit: 50, offset: (page - 1) * 50 });
  const createMutation = useCreateEmployee();
  const updateMutation = useUpdateEmployee();
  const deleteMutation = useDeleteEmployee();
  const topupMutation = useTopupEmployee();
  const pendingTopups = useRef(new Map<string, string>());

  const filteredEmployees = employees.filter(e => 
    e.name.toLowerCase().includes(search.toLowerCase()) ||
    e.cards.some(c => c.toLowerCase().includes(search.toLowerCase())) ||
    (e.email ?? e.email_conflict ?? '').toLowerCase().includes(search.toLowerCase())
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormErrors({});
    
    if (!formData.name.trim()) {
      setFormErrors({ name: 'Name ist erforderlich' });
      return;
    }
    // E-Mail ist Pflicht: Anmeldung auf der Kundenseite und Zahlungsaufforderung laufen darüber.
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(formData.email.trim())) {
      setFormErrors({ email: 'Gültige E-Mail-Adresse ist erforderlich' });
      return;
    }
    // Ohne UID wird die Karte später am Tablet verbunden.
    if (formData.uid.trim() && !validateUid(formData.uid)) {
      setFormErrors({ uid: 'UID muss ein Hex-String sein (z.B. 04A1B2C3D4)' });
      return;
    }

    setIsSubmitting(true);
    try {
      if (editingEmployee) {
        await updateMutation.mutateAsync({ 
          id: editingEmployee.id, 
          // Guthaben ändert sich nur über "Aufladen", damit jede Änderung als Buchung erscheint.
          // Karten nur anfassen, wenn die UID geändert wurde (sonst gingen weitere Karten verloren).
          data: {
            name: formData.name.trim(),
            email: formData.email.trim(),
            ...(formData.uid.trim().toUpperCase() !== (editingEmployee.uid ?? '')
              ? { uid: formData.uid.trim().toUpperCase() }
              : {}),
          } 
        });
      } else {
        await createMutation.mutateAsync({ 
          uid: formData.uid.trim().toUpperCase(), 
 name: formData.name.trim(),
          email: formData.email.trim(),
          balanceCents: formData.balanceCents 
        });
      }
      closeModal();
      refetch();
    } catch (err: any) {
      if (err.status === 409) {
        setFormErrors({ uid: 'Diese Karte oder E-Mail ist schon vergeben' });
      } else {
        setFormErrors({ uid: err.message || 'Fehler beim Speichern' });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const openModal = (employee?: Employee) => {
    if (employee) {
      setEditingEmployee(employee);
      setFormData({ 
        uid: employee.uid ?? '', 
 name: employee.name,
        email: employee.email ?? '',
        balanceCents: employee.balance_cents 
      });
    } else {
      setEditingEmployee(null);
      setFormData({ uid: '', name: '', email: '', balanceCents: 0 });
    }
    setFormErrors({});
    setIsModalOpen(true);
  };

  const closeModal = () => {
    setIsModalOpen(false);
    setEditingEmployee(null);
    setFormData({ uid: '', name: '', email: '', balanceCents: 0 });
    setFormErrors({});
  };

  const handleTopup = async (employee: Employee) => {
    const amount = prompt(`Guthaben für ${employee.name} aufladen (in €):`);
    if (!amount) return;
    const cents = Math.round(parseFloat(amount.replace(',', '.')) * 100);
    if (isNaN(cents) || cents <= 0) return;
    
    // Schlug dieselbe Aufladung (Kunde + Betrag) vorher fehl, gleiche ID: kam sie doch an, zählt sie nur einmal
    const key = `${employee.id}:${cents}`;
    const clientId = pendingTopups.current.get(key) ?? generateClientId();
    pendingTopups.current.set(key, clientId);
    try {
      await topupMutation.mutateAsync({ id: employee.id, amountCents: cents, clientId });
      pendingTopups.current.delete(key);
      refetch();
    } catch (err) {
      alert('Fehler beim Aufladen: ' + (err as Error).message);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Kunden</h1>
          <p className="text-kiosk-on-surface-variant">Kundenkonten verwalten, Karten zuordnen, Guthaben aufladen</p>
        </div>
        <div className="flex flex-col sm:flex-row gap-2">
          <Button
            variant="secondary"
            className="w-full sm:w-auto"
            title="Zahlungsaufforderung an alle Kunden im Minus mit E-Mail-Adresse"
            onClick={async () => {
              if (!confirm('Zahlungsaufforderung jetzt an alle Kunden im Minus schicken (an alle mit E-Mail-Adresse)?')) return;
              try {
                const r = await api.sendReminders();
                alert(`${r.sent} verschickt` + (r.skippedNoEmail ? `, ${r.skippedNoEmail} ohne E-Mail` : '') + (r.failed ? `, ${r.failed} gescheitert` : ''));
                refetch();
              } catch (err) {
                alert('Versand gescheitert: ' + (err as Error).message);
              }
            }}
          >
            <Mail className="w-4 h-4 mr-2" />
            Alle im Minus erinnern
          </Button>
          <Button onClick={() => openModal()} className="w-full sm:w-auto">
            <Plus className="w-4 h-4 mr-2" />
            Neuer Kunde
          </Button>
        </div>
      </div>

      <CardConflictsCard />

      {/* Search */}
      <div className="flex gap-4">
        <div className="relative flex-1 max-w-md">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-kiosk-on-surface-variant" />
          <input
            type="text"
            placeholder="Nach Name, E-Mail oder Karte suchen…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="input pl-10"
          />
        </div>
      </div>

      {/* Table */}
      <Card>
        <Table
          columns={[
            { key: 'uid', header: 'Karten', render: (e) => e.cards.length ? (
              <div className="flex flex-col gap-1">
                {e.cards.map(c => (
                  <span key={c} className="inline-flex items-center gap-1">
                    <code className="text-sm font-mono text-kiosk-primary">{parseUid(c)}</code>
                    <button
                      type="button"
                      className="text-kiosk-on-surface-variant hover:text-red-400"
                      title="Karte entfernen"
                      onClick={async () => {
                        if (!confirm(`Karte ${parseUid(c)} von ${e.name} entfernen?`)) return;
                        await api.removeCard(c);
                        refetch();
                      }}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                ))}
              </div>
            ) : <span className="text-kiosk-on-surface-variant italic text-sm">verbindet sich am Gerät</span> },
            { key: 'name', header: 'Name', render: (e) => (
              <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                {e.name}
                {e.email && <span className="text-xs text-kiosk-on-surface-variant">{e.email}</span>}
                {!e.email && !e.email_conflict && (
                  <button
                    type="button"
                    onClick={() => openModal(e)}
                    className="px-1.5 py-0.5 rounded bg-yellow-500/20 text-xs text-yellow-300 hover:bg-yellow-500/30"
                    title="Ohne Adresse keine Anmeldung auf der Kundenseite und keine Zahlungsaufforderung. Klicken zum Eintragen."
                  >
                    E-Mail fehlt
                  </button>
                )}
                {e.email_conflict && (
                  <span
                    className="px-1.5 py-0.5 rounded bg-yellow-500/20 text-xs text-yellow-300"
                    title="Offline registriert mit einer Adresse, die schon ein anderes Konto hat. Bitte E-Mail prüfen und eintragen."
                  >
                    E-Mail doppelt: {e.email_conflict}
                  </span>
                )}
                {e.self_registered && (
                  <span className="px-1.5 py-0.5 rounded bg-kiosk-surface-variant text-xs text-kiosk-on-surface-variant" title="Am Gerät selbst registriert">
                    Gerät
                  </span>
                )}
                {e.has_pin && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-kiosk-surface-variant text-xs text-kiosk-on-surface-variant" title="Konto mit PIN geschützt">
                    <Lock className="w-3 h-3" /> PIN
                  </span>
                )}
                {e.has_web_login && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-kiosk-surface-variant text-xs text-kiosk-on-surface-variant" title="Meldet sich auf der Kundenseite an">
                    <Globe className="w-3 h-3" /> Web
                  </span>
                )}
              </span>
            )},
            { key: 'balance', header: 'Guthaben', render: (e) => (
              <span className="flex flex-col">
                <span className={cn('font-medium', e.balance_cents < 0 ? 'text-red-400' : 'text-green-400')}>
                  {formatCurrency(e.balance_cents)}
                </span>
                {e.last_reminder_at && (
                  <span className="text-xs text-kiosk-on-surface-variant">erinnert {formatDate(e.last_reminder_at)}</span>
                )}
              </span>
            )},
            { key: 'created_at', header: 'Erstellt', render: (e) => formatDate(e.created_at) },
            { key: 'actions', header: 'Aktionen', render: (e) => (
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => handleTopup(e)} title="Aufladen">
                  <CreditCard className="w-4 h-4" />
                </Button>
                {e.has_pin && (
                  <Button
                    variant="ghost"
                    size="sm"
                    title="PIN zurücksetzen"
                    onClick={async () => {
                      if (!confirm(`PIN von ${e.name} entfernen? Danach kann am Gerät eine neue gesetzt werden.`)) return;
                      await api.resetEmployeePin(e.id);
                      refetch();
                    }}
                  >
                    <Unlock className="w-4 h-4" />
                  </Button>
                )}
                {e.balance_cents < 0 && e.email && (
                  <Button
                    variant="ghost"
                    size="sm"
                    title="Zahlungsaufforderung per E-Mail schicken"
                    onClick={async () => {
                      if (!confirm(`Zahlungsaufforderung an ${e.name} (${e.email}) über ${formatCurrency(e.balance_cents)} schicken?`)) return;
                      try {
                        await api.sendReminders(e.id);
                        refetch();
                      } catch (err) {
                        alert('Versand gescheitert: ' + (err as Error).message);
                      }
                    }}
                  >
                    <Mail className="w-4 h-4" />
                  </Button>
                )}
                <Button variant="ghost" size="sm" onClick={() => openModal(e)} title="Bearbeiten">
                  <Edit className="w-4 h-4" />
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setDeleteConfirm(e)} title="Löschen">
                  <Trash2 className="w-4 h-4 text-red-400" />
                </Button>
              </div>
            )},
          ]}
          data={filteredEmployees}
          keyExtractor={(e) => e.id.toString()}
          emptyMessage="Keine Kunden gefunden"
        />
      </Card>

      {/* Pagination */}
      <div className="flex justify-center">
        <Button variant="ghost" onClick={() => setPage(p => p - 1)} disabled={page <= 1}>Vorherige</Button>
        <span className="flex items-center px-4 text-kiosk-on-surface-variant">Seite {page}</span>
        <Button variant="ghost" onClick={() => setPage(p => p + 1)} disabled={filteredEmployees.length < 50}>Nächste</Button>
      </div>

      {/* Create/Edit Modal */}
      <Modal isOpen={isModalOpen} onClose={closeModal} title={editingEmployee ? 'Kunde bearbeiten' : 'Neuer Kunde'}>
        <form onSubmit={handleSubmit} className="space-y-4">
          <Input
            label="Karten-UID (Hex, optional)"
            value={formData.uid}
            onChange={(e) => setFormData({ ...formData, uid: e.target.value.toUpperCase() })}
            error={formErrors.uid}
            placeholder="z.B. 04A1B2C3D4"
            helperText={editingEmployee
              ? 'Ersetzt alle Karten des Kontos; leer lassen entfernt sie.'
              : 'Leer lassen: der Kunde verbindet seine Karte selbst am Gerät.'}
          />
          <Input
            label="Name"
            value={formData.name}
            onChange={(e) => setFormData({ ...formData, name: e.target.value })}
            error={formErrors.name}
            placeholder="Max Mustermann"
            autoFocus
          />
          <Input
            label="E-Mail"
            type="email"
            required
            value={formData.email}
            onChange={(e) => setFormData({ ...formData, email: e.target.value })}
            error={formErrors.email}
            placeholder="max@example.org"
          />
          {!editingEmployee && <Input
            label="Startguthaben (€)"
            type="number"
            step="0.01"
            min="-999999"
            max="999999"
            value={formData.balanceCents / 100}
            onChange={(e) => setFormData({ ...formData, balanceCents: Math.round(parseFloat(e.target.value || '0') * 100) })}
            placeholder="0,00"
          />}
          <div className="flex justify-end gap-3 pt-4">
            <Button type="button" variant="secondary" onClick={closeModal}>Abbrechen</Button>
            <Button type="submit" loading={isSubmitting}>
              {editingEmployee ? 'Speichern' : 'Anlegen'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Delete Confirm */}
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
        title="Kunde löschen"
        message={`Kunde "${deleteConfirm?.name}" wirklich löschen? Die Transaktionen bleiben erhalten, seine Karten werden frei.`}
        variant="danger"
        loading={deleteMutation.isPending}
      />
    </div>
  );
}

// Type import
import type { Employee } from '@/types';