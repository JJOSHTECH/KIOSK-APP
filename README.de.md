# Kiosk-System

*English version: [README.md](README.md)*

Bargeldloser Kiosk für Kantine, Werkstatt oder Verein: Kunden halten ihre NFC-Karte an ein
Android-Tablet oder wählen ihr Konto aus, tippen ein Produkt an, der Preis geht von ihrem Guthaben ab.
Konten dürfen ins Minus gehen. Die Tablets arbeiten auch
ohne Netz weiter und gleichen sich mit dem Server ab, sobald es wieder da ist. Verwaltet wird alles
über eine Weboberfläche.

```
 Android-Tablet (Kiosk-App)  ──HTTPS, Geräteschlüssel──►  Backend (Node.js)  ◄──Admin-Token──  Admin-Oberfläche
   Room-Datenbank, Outbox                                  PostgreSQL                         (im Backend ausgeliefert)
```

| Teil | Verzeichnis | Technik |
|---|---|---|
| Kiosk-App | `android/` | Kotlin, Jetpack Compose, Room, WorkManager, OkHttp |
| Backend | `backend/` | Node.js 22, Express, PostgreSQL (`pg`), zod |
| Admin-Oberfläche | `admin-web/` | React 18, Vite, TanStack Query, Tailwind |

## APK herunterladen

Fertige, signierte APKs hängen an den **Releases** dieses Repos. Updates mit derselben Signatur lassen sich über die
vorhandene App installieren.

Zertifikat der Signatur (SHA-256):
`74:48:ad:6d:6c:ef:d5:f0:fd:ac:0a:ec:a0:17:0c:67:66:5a:fd:35:36:65:d9:ad:14:6f:89:f2:f5:83:08:95`

## Server starten

```bash
cp .env.example .env
# POSTGRES_PASSWORD und ADMIN_TOKEN setzen, z. B. mit: openssl rand -base64 32
docker compose up -d --build
```

Danach laufen API und Admin-Oberfläche auf Port 3000. Für die Tablets gehört ein HTTPS-Proxy davor
(z. B. Traefik mit Let's Encrypt). Das Datenbankschema spielt das Backend beim Start selbst ein.

## Tablet einrichten

1. Verwaltung unter `/admin` öffnen. Beim ersten Aufruf legt man das erste Admin-Konto an; dafür fragt
   die Seite einmalig den `ADMIN_TOKEN` aus der Server-Konfiguration ab. Weitere Admins: *Einstellungen →
   Admin-Konten*. Admins sind keine Kunden. Jedes Admin-Konto braucht eine E-Mail-Adresse: darüber läuft
   „Passwort vergessen“, und ein Kunde mit derselben Adresse sieht auf der Kundenseite den Link zur Verwaltung.
2. *Einstellungen → Tablets → Tablet hinzufügen*: Name vergeben, der angezeigte **Geräteschlüssel**
   erscheint nur dieses eine Mal.
3. APK auf dem Tablet installieren, App öffnen, Serveradresse, Geräteschlüssel und eine Admin-PIN
   eintragen. Die App prüft die Verbindung sofort.
4. Produkte in der Admin-Oberfläche anlegen. Kunden registrieren sich am Tablet selbst (voller Name
   und E-Mail) oder werden in der Admin-Oberfläche angelegt.

Optional **echter Kiosk-Modus** (Tablet lässt sich nicht verlassen): am frisch zurückgesetzten Tablet
ohne Google-Konto

```bash
adb shell dpm set-device-owner com.kiosk/.admin.KioskAdminReceiver
```

Verlassen lässt sich die App dann nur noch über das Admin-Menü (Zahnrad, PIN) → *Kiosk beenden*.

## Bedienung am Tablet

- **Karte auflegen** → Name, Guthaben und Produkte erscheinen. Das Guthaben darf negativ werden.
- **Warenkorb** (ab 1.11): Antippen legt ein Produkt in den Korb (−, +, entfernen, leeren). Gebucht wird mit
  „Kaufen“ oder automatisch nach einem Countdown, der nach jeder Änderung neu startet (Sekunden unter
  *Einstellungen → Allgemein*, 0 = nie). Abmelden ohne Kaufen verwirft den Korb. Gleiches auf der Kundenseite.
- **Konto auswählen** → Konto ohne Karte öffnen. Ist es mit PIN geschützt, fragt das Tablet die PIN ab.
- **Neu registrieren** → Vor- und Nachname und E-Mail; die E-Mail darf nur einmal vorkommen.
- **Alles geht auch ohne Netz**: Kaufen, Konto wählen, PIN prüfen und setzen, Karte verbinden,
  registrieren. Das Tablet erledigt es selbst und reicht es beim nächsten Abgleich nach.
- **Unbekannte Karte** → „Wer bist du?“: Konto wählen (bei PIN mit PIN) oder neu registrieren; die
  Karte wird damit verbunden. Danach bietet das Tablet an, das Konto mit einer PIN zu schützen.
- **PIN**: schützt die Anmeldung ohne Karte und das Verbinden weiterer Karten. Mit der eigenen Karte
  geht es ohne PIN. Nach fünf falschen PINs ist das Konto 15 Minuten gesperrt; vergessene PINs setzt
  der Admin zurück.
- Nach 30 Sekunden ohne Bedienung (einstellbar unter *Einstellungen → Allgemein*, 10–600 s) oder mit *Fertig* geht es
  zurück zu „Karte auflegen“.
- **Bezeichnung der Karte** („Kundenkarte“, „Ausweis“, „Chip“ …) samt Artikel: *Einstellungen → Tablets →
  Bezeichnung der Karte*. Die Tablets übernehmen sie beim nächsten Abgleich (ab App 1.5) und behalten sie offline.
- **Admin-Menü** (Zahnrad oben rechts, PIN): Abgleich anstoßen, Guthaben für die aufgelegte Karte
  aufladen, Einrichtung ändern, Kiosk beenden.

## Kundenseite

Unter `/` melden sich Kunden mit ihrer E-Mail-Adresse und einem eigenen Passwort an (nicht der Tablet-PIN).
Beim ersten Mal und bei vergessenem Passwort fordern sie einen **Anmeldelink** an; er kommt per Mail, gilt
60 Minuten und nur einmal. Angemeldet sehen sie Guthaben und letzte Buchungen und kaufen wie am Tablet
(Buchung mit Quelle „Webseite“, die Tablets bekommen den neuen Stand im Abgleich). Konten ohne E-Mail-Adresse
können die Kundenseite nicht nutzen; die Adresse trägt man in der Verwaltung nach. Neue Konten gibt es nur
mit E-Mail (Verwaltung und Tablet); ohne Adresse bleiben nur Altkonten und offline registrierte Konten,
deren Adresse schon vergeben war. Die Verwaltung markiert sie mit „E-Mail fehlt“ bzw. „E-Mail doppelt“.

## Preise

Je Produkt entweder **Festpreis** oder **berechnet**: Einkaufspreis + Marge (auf den Einkaufspreis) = Netto,
+ Steuer (auf das Netto), + Pfand; jeder Aufschlag als Betrag oder Prozent, gerundet wird am Ende auf den Cent.
Der Server rechnet und speichert den Verkaufspreis; Tablets und Kundenseite sehen nur ihn.

## Kategorien

Unter *Produkte → Kategorien* anlegen, sortieren, umbenennen; jede Kategorie bekommt ein Symbol (gleiche
Bildverarbeitung wie Produktbilder). Am Tablet (ab App 1.9) eine Leiste zum Filtern, auf der Kundenseite
Abschnitte. Produkte ohne Kategorie stehen unter „Sonstiges“.

## Produktbilder

In der Verwaltung unter *Produkte* auf das Bildfeld tippen und ein Foto hochladen (am Handy direkt die Kamera).
Der Container `imager` stellt das Produkt frei (rembg, Modell u2netp, CPU) und zeichnet es im Stil des
Kiosk-Symbols um: kantenerhaltend glätten, Farben clustern und auf die Palette des Symbols abbilden, kleine
Inseln entfernen, Konturen runden, cremefarbener Rand, petrolfarbener Grund. Alles lokal; der Container hat
kein Internet (Netz `bilder` ist intern). Angezeigt wird wahlweise Icon-Stil, freigestellt oder das Original.
Die Bilder liegen in der Datenbank (`product_images`) und sind damit im Backup.

## Zahlungsaufforderung

Kunden im Minus bekommen am 1. jedes Monats ab 9 Uhr eine Mail mit ihrem Stand und dem Zahlungshinweis aus
*Einstellungen → Zahlungsaufforderung* (dort abschaltbar), je Kunde einmal im Monat. Von Hand: in der
Kundenliste über das Brief-Symbol für einen Kunden oder „Alle im Minus erinnern“. Verschickt wird über
`SMTP_*` aus der `.env` (siehe `.env.example`); ohne `SMTP_HOST` geht keine Mail raus.

## Wie der Abgleich funktioniert

- Jede Buchung bekommt am Tablet eine zufällige `clientId` und landet als *offen* in der lokalen
  Datenbank. Der Server zählt jede `clientId` nur einmal, Wiederholungen nach Netzabbrüchen sind
  also harmlos.
- Das angezeigte Guthaben ist **Serverstand minus offene Buchungen dieses Tablets**. Nach dem Abgleich
  sind die Buchungen im Serverstand enthalten und nicht mehr offen; nichts wird doppelt gerechnet.
- Kontoänderungen vom Tablet (Registrierung, Karte verbinden, PIN setzen) warten genauso in einer
  Warteschlange und gehen beim Abgleich vor den Buchungen zum Server. Offline registrierte Konten
  tragen bis dahin eine UUID; Buchungen darauf ordnet der Server über sie zu.
- Widersprüche beim Nachreichen: Hat ein anderes Tablet dieselbe Karte schon verbunden, bleibt sie
  dort. Bei der PIN gewinnt die zuletzt vorgenommene Änderung (auch gegenüber dem Zurücksetzen im
  Admin). Ist die E-Mail einer Offline-Registrierung schon vergeben, entsteht das Konto ohne E-Mail
  und die Admin-Oberfläche zeigt „E-Mail doppelt“.
- Abgeglichen wird nach jeder Buchung, alle zwei Minuten solange die App läuft und sonst alle
  15 Minuten im Hintergrund. Dabei kommen geänderte und gelöschte Kunden und Produkte mit.
- Der Server lehnt eine Buchung nur ab, wenn Kunde oder Produkt nie existiert haben. Gelöschte
  werden trotzdem gebucht, weil der Verkauf stattgefunden hat.
- Ein negatives Guthaben ist erlaubt; die Admin-Oberfläche zeigt es rot, Aufladen gleicht es aus.

## Sicherheit

| Bereich | Umsetzung |
|---|---|
| Tablets | Eigener Schlüssel je Gerät, auf dem Server nur als SHA-256 gespeichert, in der Oberfläche sperrbar |
| Admin | Eigene Konten mit Benutzername und Passwort (scrypt). Sitzung als httpOnly-Cookie (SameSite=Strict, 12 h ohne Bedienung, höchstens 7 Tage), ändernde Anfragen brauchen den Kopf `X-Kiosk`. Anmeldung: 10 Versuche je IP in 15 Minuten. `ADMIN_TOKEN` dient nur noch der Ersteinrichtung |
| Guthaben | Ändert sich nur über Buchungen (Kauf, Aufladung, Startguthaben); `PATCH` auf das Guthaben wird abgelehnt |
| Konto-PIN | PBKDF2-Hash (50.000 Runden), am Tablet erzeugt und geprüft, damit es offline geht; die PIN selbst verlässt das Tablet nie. Sperre nach 5 Fehlversuchen je Tablet. Der Hash liegt dafür auf allen Tablets: wer die App-Daten eines Tablets ausliest, kann eine 4-stellige PIN durchprobieren. E-Mail-Adressen gehen nicht an die Tablets |
| Kundenseite | Passwort (scrypt) statt Tablet-PIN; Anmeldelinks einmalig, 60 Minuten, höchstens 3 je Stunde; die Antwort verrät nicht, ob eine Adresse ein Konto hat. Eigene Sitzung (`kiosk_kunde`), getrennt von der Verwaltung |
| Admin-Menü am Tablet | PIN, gespeichert gesalzen und gehasht |
| Sicherung | Datenbank und Geräteschlüssel der App sind vom Android-Backup ausgenommen |
| NFC | Nur die UID der Karte wird gelesen; wer eine UID nachbilden kann, kann damit einkaufen |

## Entwicklung

```bash
# Backend (braucht eine leere PostgreSQL-Datenbank für die Tests)
cd backend && npm install
TEST_DATABASE_URL=postgres://postgres:test@localhost:5432/kiosk npm test
DATABASE_URL=... ADMIN_TOKEN=... npm run dev

# Admin-Oberfläche (leitet /api an localhost:3000 weiter)
cd admin-web && npm install && npm run dev

# Android ohne Android Studio
cd android
docker build -f Dockerfile.build -t kiosk-android-build .
docker run --rm -v "$PWD":/src -v kiosk-gradle:/root/.gradle kiosk-android-build ./gradlew test assembleDebug
```

Release-APKs werden signiert, wenn `KIOSK_KEYSTORE`, `KIOSK_KEYSTORE_PASSWORD` und `KIOSK_KEY_ALIAS`
gesetzt sind. Der Schlüssel gehört nicht ins Repo; ohne denselben Schlüssel lassen sich spätere
Versionen nicht als Update installieren.

## API

Tablets (`Authorization: Bearer <Geräteschlüssel>`):

| Methode | Pfad | Zweck |
|---|---|---|
| `GET` | `/api/device/ping` | Schlüssel prüfen, liefert den Gerätenamen |
| `POST` | `/api/device/sync` | Kontoänderungen (`operations`) und Buchungen hochladen, geänderte Stammdaten holen |
| `POST` | `/api/device/employees/:id/login` | PIN online prüfen; ab 1.4 nur noch für PINs aus 1.2/1.3 |
| `POST` | `/api/device/employees` | Registrieren (App 1.3) |
| `POST` | `/api/device/employees/:id/pin` | PIN setzen oder ändern (App 1.3) |
| `POST` | `/api/device/cards` | Unbekannte Karte verbinden (App 1.3) |

Verwaltung (Sitzungs-Cookie nach `POST /api/admin/auth/login`, ändernde Anfragen mit `X-Kiosk: 1`), alles unter
`/api/admin`: `/auth/status|setup|login|logout|password`, `/admin-users`, `/customers`, `/customers/:uid/topup`,
`/products`, `/transactions`, `/stats/dashboard`, `/devices`, `/sync-logs`, `/settings/tablet-texts`,
`/purchases`, `/products/:id/costs`, `/inventory`, `/inventory/count`, `/inventory/:id`, `/inventory/:id/restock`,
`/inventory/:id/movements`, `/settings/inventory`, `/settings/pricing-defaults`, `/transactions/manual`.
### Einkäufe, Preise und Lager (Server 1.13)

- **Einkauf** = Bon mit Positionen (Produkt, Menge, Stück- oder Gesamtpreis). Jede Position kommt in
  `product_cost_log`, ebenso jede Änderung des Einkaufspreises von Hand. Der **jüngste Eintrag ist die
  Kostenbasis** eines Produkts (ein nachgetragener alter Bon zählt zu seinem Kaufdatum).
- **Gewinn je Stück** = aktueller Preis minus Pfand und Steuer (aus den Aufschlägen des Produkts herausgerechnet)
  minus Kostenbasis; negativ = „Verlust“ in der Produktliste und Hinweis beim Erfassen des Einkaufs.
- **Preisvorschlag**: berechneter Preis -> genau der Preis mit der jüngsten Kostenbasis (das, was „Übernehmen“
  setzt); Festpreis -> Kostenbasis plus Standard-Marge, aufgerundet (Einstellungen). Ein Einkauf ändert den Preis
  nie von selbst; nur geänderte Standard-Aufschläge oder Rundungsregeln rechnen erbende Preise neu (siehe unten).
- **Bausteine je Buchung**: `list_price_cents`, `cost_cents`, `deposit_cents`, `tax_cents`, `net_cents`,
  `profit_cents` werden beim Eingang gespeichert (Tablet, Kundenseite). Ältere Buchungen haben dort `NULL`.
  CSV-Export auf der Seite Transaktionen.
- **Lager**: `products.stock` (gesamt, `NULL` = nicht gezählt) und `stock_shelf` (davon im Verkaufsraum; der Rest
  liegt im Lager). Verkauf und Storno betreffen den Verkaufsraum, Einkauf das Lager (wahlweise direkt den
  Verkaufsraum), „Auffüllen“ verschiebt vom Lager in den Verkaufsraum, die Inventur setzt beide Mengen.
  Jede Bewegung steht in `stock_movements`. Ein Einkauf beginnt die Bestandsführung eines Produkts.
- **Angebot** (Server 1.14): ausverkaufte Produkte (Bestand geführt, Verkaufsraum leer) zeigen Tablets (ab App 1.13)
  und Kundenseite ausgegraut mit rotem „Ausverkauft“; kaufen geht trotzdem, die Buchung bekommt den Vermerk
  `transactions.note` = „Gekauft trotz ausverkauftem Produkt …“. **Nicht mehr im Sortiment** (`products.discontinued_at`,
  Schalter in der Produktliste) blendet ein Produkt an Tablets (`deletedProductIds`) und Kundenseite aus; die Kundenseite
  lehnt einen Kauf dann mit 409 ab. Ältere Apps ignorieren `soldOut` und zeigen das Produkt normal.
- **Rundung** (Server 1.15): berechnete Preise lassen sich runden, global (`/settings/inventory`, Feld `rounding`) und
  je Produkt (`rounding_mode` `global`/`off`/`custom` mit `rounding_step`, `rounding_minus`, `rounding_down`).
  Regel: auf ein Vielfaches von `step`, minus `minus` (10/1 = endet auf 9 ct; 100/1 = endet auf 99 ct). Normal wird
  aufgerundet; mit `down` auf den nächstgelegenen Wert, auch nach unten. Beim Speichern der globalen Regel werden alle
  Produkte mit „wie global“ neu gerundet.
- **Standard-Aufschläge** (Server 1.15): Marge, Steuer und Pfand global (`/settings/pricing-defaults`), je Kategorie
  (`defaults` an `/categories`, je Aufschlag `inherit` = wie global oder eigener Wert) und je Produkt (`inherit` je
  Aufschlag = Standard der Kategorie bzw. global). Am Produkt stehen immer die gültigen Werte in `margin_*`/`tax_*`/
  `deposit_*`; `applyDefaults` (`backend/src/defaults.ts`) setzt sie nach jeder Änderung neu und rechnet berechnete
  Preise mit Rundung nach. Neue Produkte erben in der Verwaltung alles, bestehende nichts, bis man es anhakt.
- **Verkauf von Hand nachtragen** (Server 1.16): `POST /api/admin/transactions/manual` mit Kunde, Zeitpunkt laut Zettel
  (`soldAt`, nicht in der Zukunft, höchstens ein Jahr zurück), Positionen (Menge, optional abweichender Preis) und
  Vermerk. Bucht je Stück wie ein Kauf (Konto, Lager, Bausteine; `list_price_cents` bleibt der Listenpreis), mit
  `source = 'manual'`, `admin_user_id` und `note` „Von Hand nachgetragen: …“. `clientId` verhindert doppeltes Buchen;
  ein Fehler in einer Position rollt alles zurück. Transaktionen zeigt diese Buchungen mit „von Hand“ und hat einen Filter.
- **Niedriger Bestand**: Mindestbestand je Produkt; alle 5 Minuten prüft der Server und schickt je Produkt einmal
  eine Mail (Empfänger einstellbar, sonst alle Admins mit E-Mail), bis der Bestand wieder darüber lag.

Das Symbol erzeugt `design/generate.py` (Web und Android aus einer Quelle).
Die genauen Felder stehen in `backend/src/app.ts` und `backend/src/sync.ts`, Beispiele in
`backend/test/api.test.ts`.
