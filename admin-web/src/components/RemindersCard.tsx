// Zahlungsaufforderung: monatlicher Versand, Zahlungshinweis, Versand von Hand und Verlauf.
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Mail } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Table } from '@/components/ui/Table';
import { api } from '@/lib/api';
import { cn, formatCurrency, formatDate } from '@/lib/utils';

export function RemindersCard() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['reminderSettings'], queryFn: api.getReminderSettings });
  const history = useQuery({ queryKey: ['reminders'], queryFn: api.getReminders });
  const [monthly, setMonthly] = useState(true);
  const [info, setInfo] = useState('');
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    if (settings.data) {
      setMonthly(settings.data.monthlyEnabled);
      setInfo(settings.data.paymentInfo);
    }
  }, [settings.data]);

  const save = useMutation({
    mutationFn: () => api.updateReminderSettings({ monthlyEnabled: monthly, paymentInfo: info.trim() }),
    onSuccess: (d) => queryClient.setQueryData(['reminderSettings'], d),
  });
  const send = useMutation({
    mutationFn: () => api.sendReminders(),
    onSuccess: (r) => {
      setResult(`${r.sent} verschickt` + (r.skippedNoEmail ? `, ${r.skippedNoEmail} ohne E-Mail-Adresse` : '') + (r.failed ? `, ${r.failed} gescheitert` : ''));
      queryClient.invalidateQueries({ queryKey: ['reminders'] });
      queryClient.invalidateQueries({ queryKey: ['employees'] });
    },
  });
  const changed = !!settings.data && (monthly !== settings.data.monthlyEnabled || info.trim() !== settings.data.paymentInfo);

  return (
    <>
      <Card>
        <CardHeader
          title="Zahlungsaufforderung"
          subtitle={
            'E-Mail an Kunden mit negativem Guthaben' +
            (settings.data?.mailFrom ? `, verschickt von ${settings.data.mailFrom}` : settings.data?.mailFrom === null ? ' (Mailversand am Server nicht eingerichtet)' : '')
          }
          icon={Mail}
        />
        <div className="space-y-4">
          <label className="flex items-start gap-3 cursor-pointer">
            <input type="checkbox" checked={monthly} onChange={(e) => setMonthly(e.target.checked)} className="mt-1 w-4 h-4 accent-kiosk-primary" />
            <span>
              Monatlich automatisch verschicken
              <span className="block text-sm text-kiosk-on-surface-variant">Am 1. jedes Monats ab 9 Uhr an alle im Minus, je Kunde einmal im Monat.</span>
            </span>
          </label>
          <div>
            <label htmlFor="payment-info" className="block text-sm font-medium text-kiosk-on-surface mb-1.5">
              Wie bezahlt wird (steht in jeder Aufforderung)
            </label>
            <textarea
              id="payment-info"
              className="input min-h-[110px]"
              maxLength={2000}
              value={info}
              onChange={(e) => setInfo(e.target.value)}
              placeholder={'z. B. Bitte überweise den Betrag an …\nIBAN …\noder zahle bar beim Kiosk-Team.'}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!changed}>Speichern</Button>
            <Button
              variant="secondary"
              loading={send.isPending}
              onClick={() => { if (confirm('Zahlungsaufforderung jetzt an alle Kunden im Minus schicken?')) { setResult(null); send.mutate(); } }}
            >
              Jetzt an alle im Minus schicken
            </Button>
            {result && <span className="text-sm text-green-400">{result}</span>}
            {(save.isError || send.isError) && (
              <span className="text-sm text-red-400">{((save.error ?? send.error) as Error).message}</span>
            )}
          </div>
          <p className="text-xs text-kiosk-on-surface-variant">Einzelne Kunden erinnerst du unter Kunden über das Brief-Symbol.</p>
        </div>
      </Card>

      <Card>
        <CardHeader title="Verschickte Aufforderungen" />
        <Table
          columns={[
            { key: 'sent_at', header: 'Zeit', render: (r) => formatDate(r.sent_at) },
            { key: 'name', header: 'Kunde', render: (r) => r.employee_name },
            { key: 'balance', header: 'Stand', render: (r) => <span className="text-red-400">{formatCurrency(r.balance_cents)}</span> },
            { key: 'by', header: 'Ausgelöst', render: (r) => (r.period ? `Monatslauf ${r.period}` : `von Hand${r.admin_username ? ` (${r.admin_username})` : ''}`) },
            { key: 'status', header: 'Status', render: (r) => (
              <span className={cn('text-sm', r.error ? 'text-red-400' : 'text-green-400')} title={r.error ?? undefined}>
                {r.error ? 'gescheitert' : 'verschickt'}
              </span>
            )},
          ]}
          data={history.data ?? []}
          keyExtractor={(r) => String(r.id)}
          emptyMessage={history.isLoading ? 'Lade …' : 'Noch keine Aufforderung verschickt'}
        />
      </Card>
    </>
  );
}
