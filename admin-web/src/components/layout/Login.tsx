// ===== Anmeldung (Benutzername + Passwort) und Ersteinrichtung =====

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useKioskName } from '@/lib/kioskName';

function Frame({ title, children }: { title: string; children: ReactNode }) {
  const kioskName = useKioskName('Verwaltung');
  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-kiosk-background">
      <Card className="w-full max-w-md">
        <div className="space-y-4">
          <h1 className="flex items-center gap-3 text-2xl font-bold text-white">
            <img src="/favicon.svg" alt="" className="w-10 h-10" />
            <span>
              {title}
              <span className="block text-sm font-normal text-kiosk-on-surface-variant">{kioskName}</span>
            </span>
          </h1>
          {children}
        </div>
      </Card>
    </div>
  );
}

export function Login() {
  const { setUser } = useAuth();
  const [forgot, setForgot] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setUser((await api.login(username.trim(), password)).user);
    } catch (err) {
      setError((err as Error).message || 'Anmeldung fehlgeschlagen');
      setPassword('');
    } finally {
      setBusy(false);
    }
  }

  if (forgot) return <ForgotPassword onBack={() => setForgot(false)} />;

  return (
    <Frame title="Verwaltung">
      <form onSubmit={submit} className="space-y-4">
        <Input label="Benutzername" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
        <Input
          label="Passwort"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={error ?? undefined}
        />
        <Button type="submit" loading={busy} disabled={!username.trim() || !password} className="w-full">
          Anmelden
        </Button>
        <button type="button" onClick={() => setForgot(true)} className="w-full text-center text-sm text-kiosk-secondary hover:underline">
          Passwort vergessen?
        </button>
      </form>
    </Frame>
  );
}

// Noch kein Admin-Konto: das erste legt an, wer den ADMIN_TOKEN aus der Server-Konfiguration kennt.
export function Setup() {
  const { setUser } = useAuth();
  const [form, setForm] = useState({ setupToken: '', username: '', displayName: '', email: '', password: '', repeat: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (form.password !== form.repeat) return setError('Die Passwörter stimmen nicht überein.');
    setBusy(true);
    setError(null);
    try {
      const { user } = await api.setup({
        setupToken: form.setupToken.trim(),
        username: form.username.trim(),
        displayName: form.displayName.trim(),
        email: form.email.trim(),
        password: form.password,
      });
      setUser(user);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Frame title="Ersteinrichtung">
      <p className="text-sm text-kiosk-on-surface-variant">
        Es gibt noch kein Admin-Konto. Zum Anlegen des ersten Kontos den Einrichtungsschlüssel eingeben
        (Variable <code>ADMIN_TOKEN</code> in der Server-Konfiguration). Weitere Konten legst du danach in den
        Einstellungen an.
      </p>
      <form onSubmit={submit} className="space-y-4">
        <Input label="Einrichtungsschlüssel" type="password" value={form.setupToken} onChange={set('setupToken')} autoFocus />
        <Input label="Benutzername" autoComplete="username" value={form.username} onChange={set('username')} />
        <Input label="Anzeigename (optional)" value={form.displayName} onChange={set('displayName')} />
        <Input label="E-Mail (für Passwort vergessen)" type="email" autoComplete="email" value={form.email} onChange={set('email')} />
        <Input label="Passwort (mind. 10 Zeichen)" type="password" autoComplete="new-password" value={form.password} onChange={set('password')} />
        <Input label="Passwort wiederholen" type="password" autoComplete="new-password" value={form.repeat} onChange={set('repeat')} error={error ?? undefined} />
        <Button
          type="submit"
          loading={busy}
          disabled={!form.setupToken.trim() || form.username.trim().length < 3 || !form.email.includes('@') || form.password.length < 10}
          className="w-full"
        >
          Konto anlegen und anmelden
        </Button>
      </form>
    </Frame>
  );
}

function ForgotPassword({ onBack }: { onBack: () => void }) {
  const [email, setEmail] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      setMsg({ ok: true, text: (await api.requestReset(email.trim())).message });
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Frame title="Passwort vergessen">
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-kiosk-on-surface-variant">
          Gib die E-Mail-Adresse deines Admin-Kontos ein. Du bekommst einen Link, über den du ein neues Passwort festlegst.
        </p>
        <Input label="E-Mail" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
        {msg && <p className={msg.ok ? 'text-sm text-green-400' : 'text-sm text-red-400'}>{msg.text}</p>}
        <Button type="submit" loading={busy} disabled={!email.includes('@')} className="w-full">Link schicken</Button>
        <button type="button" onClick={onBack} className="w-full text-center text-sm text-kiosk-secondary hover:underline">
          Zurück zur Anmeldung
        </button>
      </form>
    </Frame>
  );
}

// Seite hinter dem Link aus der Mail (/admin/passwort?token=…); ohne Anmeldung erreichbar.
export function ResetPassword() {
  const { setUser } = useAuth();
  const navigate = useNavigate();
  const token = new URLSearchParams(window.location.search).get('token') ?? '';
  const [username, setUsername] = useState<string | null | undefined>(undefined);
  const [pw, setPw] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return setUsername(null);
    api.checkReset(token).then((r) => setUsername(r.username), () => setUsername(null));
  }, [token]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pw !== repeat) return setError('Die Passwörter stimmen nicht überein.');
    setBusy(true);
    setError(null);
    try {
      setUser((await api.reset(token, pw)).user);
      navigate('/', { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Frame title="Neues Passwort">
      {username === undefined ? (
        <p className="text-kiosk-on-surface-variant">Prüfe den Link …</p>
      ) : username === null ? (
        <div className="space-y-4">
          <p className="text-white">Der Link ist abgelaufen oder wurde schon benutzt.</p>
          <Button className="w-full" onClick={() => navigate('/', { replace: true })}>Zur Anmeldung</Button>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <p className="text-sm text-kiosk-on-surface-variant">Neues Passwort für <span className="text-white">{username}</span>.</p>
          <Input label="Passwort (mind. 10 Zeichen)" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
          <Input label="Wiederholen" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} error={error ?? undefined} />
          <Button type="submit" loading={busy} disabled={pw.length < 10 || !repeat} className="w-full">Speichern und anmelden</Button>
        </form>
      )}
    </Frame>
  );
}
