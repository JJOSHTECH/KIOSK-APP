#!/bin/sh
# Baut nodejs-project.zip für die Bauvariante mit eingebettetem Server (Standalone).
# Aufruf aus dem Repo:  android/server/bau.sh   (nutzt Docker, Ergebnis: android/app/build/server-assets/)
set -eu
R="$(cd "$(dirname "$0")/../.." && pwd)"
AUS="$R/android/app/build/server-assets"
mkdir -p "$AUS"
docker run --rm -v "$R":/repo:ro -v "$AUS":/aus node:22-bookworm sh -c '
set -eu
apt-get update -qq >/dev/null && apt-get install -y -qq zip >/dev/null
A=/tmp/bau; mkdir -p $A
cp -r /repo/backend $A/backend; cp -r /repo/admin-web $A/admin-web
rm -rf $A/backend/node_modules $A/admin-web/node_modules $A/admin-web/dist
cd $A/admin-web && npm ci --no-audit --no-fund >/dev/null 2>&1 && npm run build >/dev/null 2>&1
cd $A/backend && npm ci --no-audit --no-fund >/dev/null 2>&1 && npx tsc && npm prune --omit=dev >/dev/null 2>&1
npm i --no-save --no-audit --no-fund @electric-sql/pglite@0.5.17 @electric-sql/pglite-socket@0.2.20 >/dev/null 2>&1
for d in node_modules/@electric-sql/pglite-*; do [ "$(basename $d)" = pglite-socket ] || rm -rf "$d"; done
P=$A/nodejs-project; mkdir -p $P
cp /repo/android/server/start.mjs $P/
printf "{\"type\":\"module\"}" > $P/package.json
cp -r dist database node_modules $P/
cp -r $A/admin-web/dist $P/public
cd $A/backend && node -e "import(\"@electric-sql/pglite\").then(async ({PGlite}) => { const d = await PGlite.create(\"$P/pgdata-vorlage\"); await d.query(\"select 1\"); await d.close(); })"
test -f $P/pgdata-vorlage/PG_VERSION
cd $P && rm -f /aus/nodejs-project.zip && zip -qr /aus/nodejs-project.zip . && chown $(stat -c %u:%g /aus) /aus/nodejs-project.zip
ls -la /aus/nodejs-project.zip'
