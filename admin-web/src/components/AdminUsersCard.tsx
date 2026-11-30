// Admin-Konten verwalten und das eigene Passwort ändern. Admins sind keine Kunden.
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { Table } from '@/components/ui/Table';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { cn, formatRelativeTime } from '@/lib/utils';
import type { AdminUser } from '@/types';

export function AdminUsersCard() {
  const { status } = useAuth();
  const me = status?.user;
  const queryClient = useQueryClient();
  const { data: users = [], isLoading } = useQuery({ queryKey: ['adminUsers'], queryFn: api.getAdminUsers });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['adminUsers'] });

  const [adding, setAdding] = useState(false);
  const [resetFor, setResetFor] = useState<AdminUser | null>(null);
  const [editFor, setEditFor] = useState<AdminUser | null>(null);
  const [edit, setEdit] = useState({ displayName: '', email: '' });
  const [form, setForm] = useState({ username: '', displayName: '', email: '', password: '' });
  const [newPassword, setNewPassword] = useState('');

  const create = useMutation({
    mutationFn: () => api.createAdminUser({ username: form.username.trim(), displayName: form.displayName.trim(), email: form.email.trim(), password: form.password }),
    onSuccess: () => { refresh(); setAdding(false); setForm({ username: '', displayName: '', email: '', password: '' }); },
  });
  const update = useMutation({
    mutationFn: ({ id, data }: { id: number; data: { isActive?: boolean; password?: string; displayName?: string; email?: string } }) => api.updateAdminUser(id, data),
    onSuccess: () => { refresh(); setResetFor(null); setEditFor(null); setNewPassword(''); },
  });

  return (
    <>
      <Card>
        <CardHeader
          title="Admin-Konten"
          subtitle="Zugang zur Verwaltung. Admins sind keine Kunden und haben kein Guthaben."
          icon={ShieldCheck}
          action={<Button size="sm" onClick={() => { create.reset(); setAdding(true); }}>Admin hinzufügen</Button>}
        />
        <Table
          columns={[
            { key: 'username', header: 'Benutzername', render: (u) => (
              <span>{u.username}{u.id === me?.id && <span className="ml-2 text-xs text-kiosk-on-surface-variant">(du)</span>}</span>
            )},
            { key: 'displayName', header: 'Name', render: (u) => u.displayName || '–' },
            { key: 'email', header: 'E-Mail', render: (u) => u.email ?? (
              <button type="button" onClick={() => { update.reset(); setEdit({ displayName: u.displayName, email: '' }); setEditFor(u); }}
                className="px-1.5 py-0.5 rounded bg-yellow-500/20 text-xs text-yellow-300 hover:bg-yellow-500/30"
                title="Pflicht: für „Passwort vergessen“ und den Link zur Verwaltung auf der Kundenseite">
                E-Mail fehlt
              </button>
            )},
            { key: 'status', header: 'Status', render: (u) => (
              <span className={cn('inline-flex px-2 py-0.5 rounded-full text-xs',
                u.isActive ? 'bg-green-500/20 text-green-400' : 'bg-red-500/20 text-red-400')}>
                {u.isActive ? 'aktiv' : 'deaktiviert'}
              </span>
            )},
            { key: 'last', header: 'Zuletzt angemeldet', render: (u) => (u.lastLoginAt ? formatRelativeTime(u.lastLoginAt) : 'noch nie') },
            { key: 'actions', header: '', render: (u) => (
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="ghost" onClick={() => { update.reset(); setEdit({ displayName: u.displayName, email: u.email ?? '' }); setEditFor(u); }}>
                  Bearbeiten
                </Button>
                <Button size="sm" variant="ghost" onClick={() => { update.reset(); setNewPassword(''); setResetFor(u); }}>
                  Passwort setzen
                </Button>
                {u.id !== me?.id && (
                  <Button size="sm" variant={u.isActive ? 'danger' : 'secondary'}
                    loading={update.isPending && update.variables?.id === u.id}
                    onClick={() => update.mutate({ id: u.id, data: { isActive: !u.isActive } })}>
                    {u.isActive ? 'Deaktivieren' : 'Aktivieren'}
                  </Button>
                )}
              </div>
            )},
          ]}
          data={users}
          keyExtractor={(u) => String(u.id)}
          emptyMessage={isLoading ? 'Lade …' : 'Keine Admin-Konten'}
        />
      </Card>

      <OwnPasswordCard />

      <Modal isOpen={adding} onClose={() => setAdding(false)} title="Admin hinzufügen">
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <Input label="Benutzername" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} autoFocus />
          <Input label="Name (optional)" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
          <Input label="E-Mail" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          <p className="text-xs text-kiosk-on-surface-variant">
            Für „Passwort vergessen“. Hat ein Kundenkonto dieselbe Adresse, sieht dieser Kunde auf der Kundenseite den Link zur Verwaltung.
          </p>
          <Input label="Startpasswort (mind. 10 Zeichen)" type="password" autoComplete="new-password"
            value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })}
            error={create.isError ? (create.error as Error).message : undefined} />
          <p className="text-xs text-kiosk-on-surface-variant">Das Passwort gibst du der Person; sie kann es danach selbst ändern.</p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setAdding(false)}>Abbrechen</Button>
            <Button type="submit" loading={create.isPending} disabled={form.username.trim().length < 3 || !form.email.includes('@') || form.password.length < 10}>Anlegen</Button>
          </div>
        </form>
      </Modal>

      <Modal isOpen={!!editFor} onClose={() => setEditFor(null)} title={`${editFor?.username ?? ''} bearbeiten`}>
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (editFor) update.mutate({ id: editFor.id, data: { displayName: edit.displayName.trim(), email: edit.email.trim() } }); }}>
          <Input label="Name" value={edit.displayName} onChange={(e) => setEdit({ ...edit, displayName: e.target.value })} />
          <Input label="E-Mail" type="email" value={edit.email} onChange={(e) => setEdit({ ...edit, email: e.target.value })} autoFocus
            error={update.isError ? (update.error as Error).message : undefined} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setEditFor(null)}>Abbrechen</Button>
            <Button type="submit" loading={update.isPending} disabled={!edit.email.includes('@')}>Speichern</Button>
          </div>
        </form>
      </Modal>

      <Modal isOpen={!!resetFor} onClose={() => setResetFor(null)} title={`Neues Passwort für ${resetFor?.username ?? ''}`}>
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (resetFor) update.mutate({ id: resetFor.id, data: { password: newPassword } }); }}>
          <Input label="Neues Passwort (mind. 10 Zeichen)" type="password" autoComplete="new-password" value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)} autoFocus
            error={update.isError ? (update.error as Error).message : undefined} />
          <p className="text-xs text-kiosk-on-surface-variant">Bestehende Anmeldungen dieses Kontos enden dabei.</p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setResetFor(null)}>Abbrechen</Button>
            <Button type="submit" loading={update.isPending} disabled={newPassword.length < 10}>Speichern</Button>
          </div>
        </form>
      </Modal>
    </>
  );
}

function OwnPasswordCard() {
  const [form, setForm] = useState({ current: '', next: '', repeat: '' });
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (form.next !== form.repeat) return setMessage({ ok: false, text: 'Die neuen Passwörter stimmen nicht überein.' });
    setBusy(true);
    try {
      await api.changeOwnPassword(form.current, form.next);
      setForm({ current: '', next: '', repeat: '' });
      setMessage({ ok: true, text: 'Passwort geändert. Andere Anmeldungen deines Kontos sind beendet.' });
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader title="Eigenes Passwort ändern" icon={KeyRound} />
      <form onSubmit={submit} className="grid gap-4 md:grid-cols-3 md:items-end">
        <Input label="Bisheriges Passwort" type="password" autoComplete="current-password" value={form.current} onChange={(e) => setForm({ ...form, current: e.target.value })} />
        <Input label="Neues Passwort" type="password" autoComplete="new-password" value={form.next} onChange={(e) => setForm({ ...form, next: e.target.value })} />
        <Input label="Wiederholen" type="password" autoComplete="new-password" value={form.repeat} onChange={(e) => setForm({ ...form, repeat: e.target.value })} />
        <div className="md:col-span-3 flex items-center gap-3">
          <Button type="submit" loading={busy} disabled={!form.current || form.next.length < 10}>Passwort ändern</Button>
          {message && <span className={cn('text-sm', message.ok ? 'text-green-400' : 'text-red-400')}>{message.text}</span>}
        </div>
      </form>
    </Card>
  );
}
