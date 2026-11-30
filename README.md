# Kiosk System

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/JJOSHTECH/KIOSK-APP?label=app)](https://github.com/JJOSHTECH/KIOSK-APP/releases/latest)
![Android 8+](https://img.shields.io/badge/Android-8%2B-3DDC84?logo=android&logoColor=white)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-support-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/jjoshtech)

*Deutsche Fassung: [README.de.md](README.de.md)*

A cashless kiosk for canteens, workshops or clubs. Customers tap their NFC card on an Android tablet or pick their
account, tap a product, and the price is deducted from their balance. Balances may go negative. The tablets keep
working without a network and sync with the server once it is back. Everything is managed through a web interface.
The user interface is in German.

```
 Android tablet (kiosk app)  ──HTTPS, device key──►  Backend (Node.js)  ◄──admin session──  Admin web interface
   Room database, outbox                              PostgreSQL                          (served by the backend)
```

| Part | Directory | Technology |
|---|---|---|
| Kiosk app | `android/` | Kotlin, Jetpack Compose, Room, WorkManager, OkHttp |
| Backend | `backend/` | Node.js 22, Express, PostgreSQL (`pg`), zod |
| Admin web interface | `admin-web/` | React 18, Vite, TanStack Query, Tailwind |

## Download the APK

Signed APKs are attached to the **Releases** of this repository. Updates signed with the same key install over the
existing app.

Signing certificate (SHA-256):
`74:48:ad:6d:6c:ef:d5:f0:fd:ac:0a:ec:a0:17:0c:67:66:5a:fd:35:36:65:d9:ad:14:6f:89:f2:f5:83:08:95`

## Running the server

```bash
cp .env.example .env
# set POSTGRES_PASSWORD and ADMIN_TOKEN, e.g. with: openssl rand -base64 32
docker compose up -d --build
```

API and admin interface then listen on port 3000. Put an HTTPS proxy in front of it for the tablets (e.g. Traefik
with Let's Encrypt). The backend applies the database schema itself on startup.

## Setting up a tablet

1. Open the admin interface at `/admin`. On the first visit you create the first admin account; for this the page
   asks once for the `ADMIN_TOKEN` from the server configuration. More admins: *Einstellungen → Admin-Konten*
   (Settings → Admin accounts). Admins are not customers. Every admin account needs an e-mail address: it is used for
   "forgot password", and a customer with the same address sees a link to the admin interface on the customer page.
2. *Einstellungen → Tablets → Tablet hinzufügen* (add tablet): enter a name. The **device key** is shown only once.
3. Install the APK on the tablet, open the app, enter the server address, the device key and an admin PIN. The app
   checks the connection right away.
4. Create products in the admin interface. Customers register themselves on the tablet (full name and e-mail) or are
   created in the admin interface.

Optional **real kiosk mode** (the tablet cannot be left): on a freshly reset tablet without a Google account

```bash
adb shell dpm set-device-owner com.kiosk/.admin.KioskAdminReceiver
```

The app can then only be left via the admin menu (gear icon, PIN) → *Kiosk beenden* (exit kiosk).

## Using the tablet

- **Tap card** → name, balance and products appear. The balance may become negative.
- **Cart** (since 1.11): tapping a product adds it to the cart (−, +, remove, clear). The purchase is booked with
  "Kaufen" (buy) or automatically after a countdown that restarts after every change (seconds under
  *Einstellungen → Allgemein*, 0 = never). Logging out without buying discards the cart. Same on the customer page.
- **Pick account** → open an account without a card. If it is PIN-protected, the tablet asks for the PIN.
- **Register** → first and last name and e-mail; each e-mail may only be used once.
- **Everything works offline**: buying, picking an account, checking and setting PINs, linking cards, registering.
  The tablet does it locally and submits it with the next sync.
- **Unknown card** → "Wer bist du?" (who are you?): pick an account (with PIN, if set) or register; the card is then
  linked to it. Afterwards the tablet offers to protect the account with a PIN.
- **PIN**: protects login without a card and linking more cards. With your own card no PIN is needed. After five
  wrong PINs the account is locked for 15 minutes; an admin resets forgotten PINs.
- After 30 seconds without input (configurable under *Einstellungen → Allgemein*, 10–600 s) or with *Fertig* (done)
  the tablet returns to "tap card".
- **Name of the card** ("Kundenkarte", "Ausweis", "Chip" …) including its article: *Einstellungen → Tablets →
  Bezeichnung der Karte*. Tablets pick it up with the next sync (app 1.5 and later) and keep it offline.
- **Admin menu** (gear icon top right, PIN): trigger a sync, top up the balance of the card on the reader, change the
  setup, exit kiosk mode.

## Customer page

At `/` customers log in with their e-mail address and their own password (not the tablet PIN). The first time, and
when they forget their password, they request a **login link**; it is sent by e-mail and is valid once, for 60
minutes. Logged in, they see their balance and recent transactions and can buy like on the tablet (booked with source
"Webseite"; tablets receive the new state with the next sync). Accounts without an e-mail address cannot use the
customer page; the address can be added in the admin interface. New accounts always need an e-mail (admin interface
and tablet); only old accounts and accounts registered offline with an address that was already taken remain
without one. The admin interface marks them with "E-Mail fehlt" (missing) or "E-Mail doppelt" (duplicate).

## Prices

Each product has either a **fixed price** or a **calculated** one: purchase price + margin (on the purchase price) =
net, + tax (on the net price), + deposit; each surcharge as an amount or a percentage, rounded to the cent at the end.
The server calculates and stores the selling price; tablets and customer page only see that.

## Categories

Create, sort and rename them under *Produkte → Kategorien*; each category gets an icon (same image processing as
product images). On the tablet (app 1.9 and later) a bar for filtering, on the customer page sections. Products
without a category are listed under "Sonstiges" (other).

## Product images

In the admin interface, tap the image field under *Produkte* and upload a photo (on a phone, directly from the
camera). The `imager` container cuts out the product (rembg, model u2netp, CPU) and redraws it in the style of the
kiosk icon: edge-preserving smoothing, colour clustering mapped to the icon palette, removal of small islands,
rounded contours, cream border, petrol background. Everything runs locally; the container has no internet access
(the `bilder` network is internal). The display can be icon style, cut out or the original. Images are stored in the
database (`product_images`) and are therefore part of the backup.

## Payment reminders

Customers with a negative balance get an e-mail on the 1st of every month from 9 am with their balance and the
payment note from *Einstellungen → Zahlungsaufforderung* (can be turned off there), at most once a month per
customer. Manually: the letter icon for a single customer in the customer list, or "Alle im Minus erinnern" (remind
everyone in the red). Mail is sent via `SMTP_*` from `.env` (see `.env.example`); without `SMTP_HOST` no mail is sent.

## How the sync works

- Each transaction gets a random `clientId` on the tablet and is stored as *pending* in the local database. The
  server counts each `clientId` only once, so retries after network failures are harmless.
- The displayed balance is **server balance minus this tablet's pending transactions**. After the sync the
  transactions are included in the server balance and no longer pending; nothing is counted twice.
- Account changes from the tablet (registration, linking a card, setting a PIN) wait in a queue as well and are sent
  to the server before the transactions. Accounts registered offline carry a UUID until then; the server assigns
  transactions for them via that UUID.
- Conflicts when submitting later: if another tablet has already linked the same card, it stays there. For the PIN
  the most recent change wins (also against a reset by an admin). If the e-mail of an offline registration is already
  taken, the account is created without e-mail and the admin interface shows "E-Mail doppelt".
- A sync runs after every transaction, every two minutes while the app is open and otherwise every 15 minutes in the
  background. Changed and deleted customers and products come along.
- The server rejects a transaction only if the customer or product never existed. Deleted ones are still booked,
  because the sale took place.
- A negative balance is allowed; the admin interface shows it in red, a top-up evens it out.

## Security

How to report a vulnerability: see [SECURITY.md](SECURITY.md).

| Area | Implementation |
|---|---|
| Tablets | Separate key per device, stored on the server only as SHA-256, can be blocked in the admin interface |
| Admin | Own accounts with user name and password (scrypt). Session as httpOnly cookie (SameSite=Strict, 12 h idle, at most 7 days); modifying requests need the `X-Kiosk` header. Login: 10 attempts per IP in 15 minutes. `ADMIN_TOKEN` is only used for the initial setup |
| Balance | Changes only through transactions (purchase, top-up, starting balance); `PATCH` on the balance is rejected |
| Account PIN | PBKDF2 hash (50,000 rounds), created and checked on the tablet so it works offline; the PIN itself never leaves the tablet. Locked after 5 failed attempts per tablet. For this the hash is on all tablets: anyone who reads a tablet's app data can brute-force a 4-digit PIN. E-mail addresses are not sent to tablets |
| Customer page | Password (scrypt) instead of the tablet PIN; login links single-use, 60 minutes, at most 3 per hour; the response does not reveal whether an address has an account. Separate session (`kiosk_kunde`), independent of the admin interface |
| Admin menu on the tablet | PIN, stored salted and hashed |
| Backup | Database and device key of the app are excluded from Android backup |
| NFC | Only the card UID is read; anyone who can clone a UID can buy with it |

## Development

```bash
# Backend (the tests need an empty PostgreSQL database)
cd backend && npm install
TEST_DATABASE_URL=postgres://postgres:test@localhost:5432/kiosk npm test
DATABASE_URL=... ADMIN_TOKEN=... npm run dev

# Admin interface (proxies /api to localhost:3000)
cd admin-web && npm install && npm run dev

# Android without Android Studio
cd android
docker build -f Dockerfile.build -t kiosk-android-build .
docker run --rm -v "$PWD":/src -v kiosk-gradle:/root/.gradle kiosk-android-build ./gradlew test assembleDebug
```

Release APKs are signed when `KIOSK_KEYSTORE`, `KIOSK_KEYSTORE_PASSWORD` and `KIOSK_KEY_ALIAS` are set. The key does
not belong in the repository; without the same key later versions cannot be installed as updates.

## API

Tablets (`Authorization: Bearer <device key>`; for compatibility, customers are called `employees` in the tablet API):

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/device/ping` | Check the key, returns the device name |
| `POST` | `/api/device/sync` | Upload account changes (`operations`) and transactions, fetch changed master data |
| `POST` | `/api/device/employees/:id/login` | Check a PIN online; since 1.4 only for PINs from 1.2/1.3 |
| `POST` | `/api/device/employees` | Register (app 1.3) |
| `POST` | `/api/device/employees/:id/pin` | Set or change a PIN (app 1.3) |
| `POST` | `/api/device/cards` | Link an unknown card (app 1.3) |

Admin interface (session cookie after `POST /api/admin/auth/login`, modifying requests with `X-Kiosk: 1`), all under
`/api/admin`: `/auth/status|setup|login|logout|password`, `/admin-users`, `/customers`, `/customers/:uid/topup`,
`/products`, `/transactions`, `/stats/dashboard`, `/devices`, `/sync-logs`, `/settings/tablet-texts`,
`/purchases`, `/products/:id/costs`, `/inventory`, `/inventory/count`, `/inventory/:id`, `/inventory/:id/restock`,
`/inventory/:id/movements`, `/settings/inventory`, `/settings/pricing-defaults`, `/transactions/manual`.

### Purchases, prices and stock (server 1.13)

- **Purchase** = receipt with line items (product, quantity, unit or total price). Every line item goes into
  `product_cost_log`, as does every manual change of the purchase price. The **most recent entry is the cost basis**
  of a product (a backdated old receipt counts at its purchase date).
- **Profit per unit** = current price minus deposit and tax (taken out of the product's surcharges) minus cost basis;
  negative = "Verlust" (loss) in the product list and a hint when entering the purchase.
- **Price suggestion**: calculated price → exactly the price with the most recent cost basis (what "Übernehmen"
  applies); fixed price → cost basis plus default margin, rounded up (settings). A purchase never changes the price by
  itself; only changed default surcharges or rounding rules recalculate inheriting prices (see below).
- **Components per transaction**: `list_price_cents`, `cost_cents`, `deposit_cents`, `tax_cents`, `net_cents`,
  `profit_cents` are stored on arrival (tablet, customer page). Older transactions have `NULL` there. CSV export on the
  transactions page.
- **Stock**: `products.stock` (total, `NULL` = not counted) and `stock_shelf` (the part in the sales area; the rest is
  in storage). Sales and cancellations affect the sales area, purchases the storage (optionally the sales area
  directly), "Auffüllen" (restock) moves from storage to the sales area, a stocktake sets both quantities. Every
  movement is recorded in `stock_movements`. A purchase starts stock tracking for a product.
- **Availability** (server 1.14): sold-out products (stock tracked, sales area empty) are shown greyed out with a red
  "Ausverkauft" on tablets (app 1.13 and later) and the customer page; buying still works, the transaction gets the
  note `transactions.note` = "Gekauft trotz ausverkauftem Produkt …". **Discontinued** (`products.discontinued_at`,
  switch in the product list) hides a product on tablets (`deletedProductIds`) and the customer page; the customer
  page then rejects a purchase with 409. Older apps ignore `soldOut` and show the product normally.
- **Rounding** (server 1.15): calculated prices can be rounded, globally (`/settings/inventory`, field `rounding`) and
  per product (`rounding_mode` `global`/`off`/`custom` with `rounding_step`, `rounding_minus`, `rounding_down`).
  Rule: to a multiple of `step`, minus `minus` (10/1 = ends in 9 ct; 100/1 = ends in 99 ct). Normally rounded up;
  with `down` to the nearest value, also downwards. Saving the global rule re-rounds all products set to "wie global".
- **Default surcharges** (server 1.15): margin, tax and deposit globally (`/settings/pricing-defaults`), per category
  (`defaults` on `/categories`, per surcharge `inherit` = as global or own value) and per product (`inherit` per
  surcharge = category default or global). The product always holds the effective values in `margin_*`/`tax_*`/
  `deposit_*`; `applyDefaults` (`backend/src/defaults.ts`) sets them after every change and recalculates calculated
  prices including rounding. New products inherit everything in the admin interface, existing ones nothing until
  ticked.
- **Adding a sale manually** (server 1.16): `POST /api/admin/transactions/manual` with customer, time from the paper
  list (`soldAt`, not in the future, at most one year back), line items (quantity, optionally a different price) and a
  note. Books each unit like a purchase (account, stock, components; `list_price_cents` stays the list price), with
  `source = 'manual'`, `admin_user_id` and `note` "Von Hand nachgetragen: …". `clientId` prevents double booking; an
  error in one line item rolls everything back. The transactions page marks these with "von Hand" and has a filter.
- **Low stock**: minimum stock per product; every 5 minutes the server checks and sends one e-mail per product
  (recipients configurable, otherwise all admins with e-mail) until the stock was above it again.

The icon is generated by `design/generate.py` (web and Android from one source).
The exact fields are in `backend/src/app.ts` and `backend/src/sync.ts`, examples in `backend/test/api.test.ts`.

## License

Copyright (C) 2026 JJOSHTECH

This program is free software: you can redistribute it and/or modify it under the terms of the
[GNU Affero General Public License version 3](LICENSE) as published by the Free Software Foundation. It is
distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.

In short: you may use, study, modify and share it, privately and commercially. If you distribute it, or run a
modified version as a network service, you must publish your source code under the same license.

**Commercial license:** if you want to use the kiosk system in a product or service without the obligations of the
AGPL (e.g. without publishing your changes), a separate commercial license is available. Contact: info@jjosh.de
