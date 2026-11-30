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
