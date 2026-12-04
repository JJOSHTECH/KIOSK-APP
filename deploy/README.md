# Betrieb auf einem eigenen Host

So läuft der Kiosk-Server auf einem eigenen Host (z. B. VM oder Container mit Debian 13 und Docker):

```bash
git clone https://github.com/JJOSHTECH/KIOSK-APP.git /opt/kiosk
cd /opt/kiosk && cp .env.example .env   # POSTGRES_PASSWORD, ADMIN_TOKEN setzen, chmod 600
docker compose up -d --build
cp deploy/*.service deploy/*.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now kiosk-update.timer kiosk-backup.timer
```

- `kiosk-update.timer` (04:45): holt `main`, baut mit frischen Basis-Images neu, prüft `/health`,
  geht bei Fehlern auf den vorigen Stand zurück. Log: `journalctl -u kiosk-update`.
- `kiosk-backup.timer` (03:30): `pg_dump` nach `/var/backups/kiosk`, 30 Tage.
  Zurückspielen: `gunzip -c DATEI | docker compose exec -T db psql -U kiosk -d kiosk`.

## Externe Datenbank (Postgres-Cluster)

Statt des `db`-Containers geht jede Postgres-Datenbank ab Version 13. Der Benutzer braucht Rechte zum Anlegen von
Tabellen, weil das Backend das Schema beim Start selbst einrichtet. Am einfachsten ist er Owner der Datenbank.

Läuft ein Cluster mit einem Leader und Lese-Repliken (z. B. Patroni) hinter einem reinen TCP-Lastverteiler, kommt das
Backend damit zurecht (`backend/src/db.ts`):
- Neue Verbindungen, die auf einer Replik landen, verwirft es und verbindet sich neu.
- Nach einem Leader-Wechsel (Fehler 25006) verwirft es die Verbindung und wiederholt die Anfrage einmal.

TLS wird in `DATABASE_URL` eingestellt:
- `?sslmode=verify-full`: prüft Zertifikat und Hostnamen.
- `?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/pfad/ca.pem`: prüft das Zertifikat gegen die CA, aber nicht
  den Namen. Das ist die richtige Wahl, wenn der Lastverteiler anders heißt als im Zertifikat steht.
- `?uselibpqcompat=true&sslmode=require`: verschlüsselt, prüft aber nichts.

Vorsicht: Ein einfaches `sslmode=require` ohne `uselibpqcompat=true` behandelt der Treiber wie `verify-full`.

Wie lange das Backend auf eine erreichbare Hauptdatenbank wartet, stellen `DATABASE_LEADER_ATTEMPTS` (Standard 10)
und `DATABASE_LEADER_PAUSE_MS` (Standard 500) ein. Dauert ein Failover bis zu 30 s, passt z. B. 40 × 1000.
