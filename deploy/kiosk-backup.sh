#!/bin/sh
# Nächtliche Sicherung der Kiosk-Datenbank (Timer kiosk-backup.timer), 30 Tage aufbewahrt.
set -eu
DEST=/var/backups/kiosk
mkdir -p "$DEST"
chmod 700 "$DEST"
cd /opt/kiosk
FILE="$DEST/kiosk-$(date +%Y-%m-%d).sql.gz"
# Im Pipe zählt nur der Exit-Code von gzip: ein abgebrochener pg_dump fällt erst an der Schlusszeile auf.
docker compose exec -T db pg_dump -U kiosk -d kiosk --no-owner | gzip > "$FILE.tmp"
if ! gzip -dc "$FILE.tmp" | tail -n 5 | grep -q 'PostgreSQL database dump complete'; then
  rm -f "$FILE.tmp"
  echo "$(date -Is) Sicherung FEHLGESCHLAGEN: Dump unvollständig, alte Datei bleibt" >&2
  exit 1
fi
mv "$FILE.tmp" "$FILE"
find "$DEST" -name 'kiosk-*.sql.gz' -mtime +30 -delete
# Echte Größe (du zeigt auf ZFS direkt nach dem Schreiben oft nur 512)
BYTES=$(wc -c < "$FILE")
TABELLEN=$(gzip -dc "$FILE" | grep -c '^COPY ' || true)
echo "$(date -Is) Sicherung $FILE ($((BYTES / 1024)) KB, $TABELLEN Tabellen)"
