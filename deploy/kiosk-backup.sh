#!/bin/sh
# Nächtliche Sicherung der Kiosk-Datenbank (Timer kiosk-backup.timer), 30 Tage aufbewahrt.
set -eu
DEST=/var/backups/kiosk
mkdir -p "$DEST"
chmod 700 "$DEST"
cd /opt/kiosk
FILE="$DEST/kiosk-$(date +%Y-%m-%d).sql.gz"
docker compose exec -T db pg_dump -U kiosk -d kiosk --no-owner | gzip > "$FILE.tmp"
mv "$FILE.tmp" "$FILE"
find "$DEST" -name 'kiosk-*.sql.gz' -mtime +30 -delete
echo "$(date -Is) Sicherung $FILE ($(du -h "$FILE" | cut -f1))"
