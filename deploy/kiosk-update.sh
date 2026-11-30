#!/bin/sh
# Tägliches Update des Kiosk-Servers (Timer kiosk-update.timer).
# Holt main, baut nur bei Änderungen neu und prüft danach /health.
# Bei Fehlschlag läuft die vorige Version weiter bzw. wird wiederhergestellt.
set -eu
DIR=/opt/kiosk
cd "$DIR"
log() { echo "$(date -Is) $*"; }

OLD=$(git rev-parse HEAD)
git fetch -q origin main
NEW=$(git rev-parse origin/main)

if [ "$OLD" = "$NEW" ]; then
    log "Unverändert ($(git rev-parse --short HEAD)); Basis-Images trotzdem auffrischen."
else
    log "Update $(git rev-parse --short "$OLD") -> $(git rev-parse --short "$NEW")"
    git reset -q --hard "$NEW"
fi

if ! docker compose build --pull -q; then
    log "FEHLER: Bau gescheitert, bleibe bei $(git rev-parse --short "$OLD")."
    git reset -q --hard "$OLD"
    exit 1
fi
docker compose up -d --remove-orphans

for i in $(seq 1 30); do
    if curl -sf http://127.0.0.1:3000/health >/dev/null; then
        log "Läuft: $(git rev-parse --short HEAD)"
        docker image prune -f >/dev/null
        exit 0
    fi
    sleep 2
done

log "FEHLER: /health antwortet nicht, gehe zurück auf $(git rev-parse --short "$OLD")."
git reset -q --hard "$OLD"
docker compose build -q && docker compose up -d --remove-orphans
exit 1
