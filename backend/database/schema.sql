-- Kiosk-System: PostgreSQL-Schema.
-- Wird beim Start des Backends automatisch eingespielt (idempotent).

CREATE TABLE IF NOT EXISTS employees (
    id            BIGSERIAL PRIMARY KEY,
    uid           VARCHAR(32) UNIQUE NOT NULL,      -- NFC-UID, Hex, Großbuchstaben
    name          VARCHAR(255) NOT NULL,
    balance_cents BIGINT NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_employees_updated_at ON employees(updated_at);

CREATE TABLE IF NOT EXISTS products (
    id          BIGSERIAL PRIMARY KEY,
    name        VARCHAR(255) NOT NULL,
    price_cents BIGINT NOT NULL CHECK (price_cents >= 0), -- 0 = kostenlos
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_products_updated_at ON products(updated_at);

CREATE TABLE IF NOT EXISTS devices (
    id           BIGSERIAL PRIMARY KEY,
    name         VARCHAR(255) NOT NULL,
    api_key_hash CHAR(64) UNIQUE NOT NULL,          -- SHA-256 des Schlüssels, der Schlüssel selbst wird nie gespeichert
    key_prefix   VARCHAR(12) NOT NULL,              -- erste Zeichen, nur zum Wiedererkennen
    is_active    BOOLEAN NOT NULL DEFAULT TRUE,
    last_sync_at TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- amount_cents: positiv = Kauf (Guthaben sinkt), negativ = Aufladung (Guthaben steigt).
-- product_id ist bei Aufladungen NULL.
CREATE TABLE IF NOT EXISTS transactions (
    id           BIGSERIAL PRIMARY KEY,
    employee_id  BIGINT NOT NULL REFERENCES employees(id),
    product_id   BIGINT REFERENCES products(id),
    device_id    BIGINT REFERENCES devices(id) ON DELETE SET NULL,
    amount_cents BIGINT NOT NULL CHECK (amount_cents <> 0 OR product_id IS NOT NULL), -- 0 nur bei kostenlosem Produkt
    client_id    VARCHAR(64) UNIQUE NOT NULL,       -- Idempotenz: dieselbe Buchung zählt nur einmal
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),-- Zeitpunkt der Buchung (am Tablet)
    synced_at    TIMESTAMPTZ NOT NULL DEFAULT NOW() -- Eingang beim Server
);
CREATE INDEX IF NOT EXISTS idx_transactions_employee_id ON transactions(employee_id);
CREATE INDEX IF NOT EXISTS idx_transactions_created_at ON transactions(created_at);

CREATE TABLE IF NOT EXISTS sync_logs (
    id                    BIGSERIAL PRIMARY KEY,
    device_id             BIGINT REFERENCES devices(id) ON DELETE SET NULL,
    sync_type             VARCHAR(50) NOT NULL DEFAULT 'incremental',
    status                VARCHAR(20) NOT NULL,
    transactions_sent     INT NOT NULL DEFAULT 0,
    transactions_accepted INT NOT NULL DEFAULT 0,
    transactions_conflicted INT NOT NULL DEFAULT 0,
    employees_updated     INT NOT NULL DEFAULT 0,
    products_updated      INT NOT NULL DEFAULT 0,
    error_message         TEXT,
    started_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at          TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sync_logs_started_at ON sync_logs(started_at);

CREATE OR REPLACE FUNCTION update_updated_at_column() RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = clock_timestamp();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS update_employees_updated_at ON employees;
CREATE TRIGGER update_employees_updated_at BEFORE UPDATE ON employees
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS update_products_updated_at ON products;
CREATE TRIGGER update_products_updated_at BEFORE UPDATE ON products
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS update_devices_updated_at ON devices;
CREATE TRIGGER update_devices_updated_at BEFORE UPDATE ON devices
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ===== Karten und Konto-PIN (ab 1.2) =====
-- Ein Konto kann mehrere Karten haben (Ersatzausweis); jede Karte gehört genau einem Konto.
CREATE TABLE IF NOT EXISTS cards (
    uid         VARCHAR(32) PRIMARY KEY,                 -- NFC-UID, Hex, Großbuchstaben
    employee_id BIGINT NOT NULL REFERENCES employees(id),
    device_id   BIGINT REFERENCES devices(id) ON DELETE SET NULL, -- am Tablet selbst verbunden
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cards_employee_id ON cards(employee_id);

-- Bisherige Einzel-UID der Kunde wird zur ersten Karte; danach ist employees.uid ungenutzt.
INSERT INTO cards (uid, employee_id)
    SELECT uid, id FROM employees WHERE uid IS NOT NULL
    ON CONFLICT (uid) DO NOTHING;
ALTER TABLE employees ALTER COLUMN uid DROP NOT NULL;
UPDATE employees SET uid = NULL WHERE uid IS NOT NULL;

-- PIN schützt das Konto davor, dass jemand eine fremde Karte damit verbindet.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS pin_hash TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS pin_failures INT NOT NULL DEFAULT 0;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS pin_locked_until TIMESTAMPTZ;

-- ===== Selbstregistrierung (ab 1.3) =====
-- E-Mail nur auf dem Server, nicht auf den Tablets. Eindeutig ohne Groß-/Kleinschreibung.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS email VARCHAR(320);
CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_email ON employees (lower(email)) WHERE deleted_at IS NULL;
-- Am Tablet registriert: dieses Tablet darf kurz danach ohne Karte die erste PIN setzen.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS registered_by_device BIGINT REFERENCES devices(id) ON DELETE SET NULL;

-- ===== Offline am Tablet (ab 1.4) =====
-- Am Tablet offline angelegte Konten tragen die dort erzeugte UUID; darüber findet der Abgleich sie wieder.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS client_id UUID UNIQUE;
-- PIN-Änderungen kommen zeitversetzt von mehreren Tablets: die zuletzt vorgenommene gewinnt.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS pin_changed_at TIMESTAMPTZ;
-- Offline registriert mit einer schon vergebenen E-Mail: Konto entsteht ohne E-Mail, die Adresse steht hier für den Admin.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS email_conflict VARCHAR(320);

-- ===== 1.5: Einstellungen (z. B. wie die Tablets die Karte nennen) =====
CREATE TABLE IF NOT EXISTS settings (
    key VARCHAR(64) PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ===== 1.6: Admin-Konten und Sitzungen (statt ADMIN_TOKEN) =====
CREATE TABLE IF NOT EXISTS admin_users (
    id            BIGSERIAL PRIMARY KEY,
    username      VARCHAR(64) NOT NULL,
    display_name  VARCHAR(255) NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_login_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_username ON admin_users (lower(username));

-- Anmeldungen im Browser (Admins und Kunden); im Cookie steht nur ein Zufallswert, hier sein Hash.
CREATE TABLE IF NOT EXISTS sessions (
    token_hash   CHAR(64) PRIMARY KEY,
    kind         VARCHAR(16) NOT NULL CHECK (kind IN ('admin', 'customer')),
    subject_id   BIGINT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_subject ON sessions (kind, subject_id);

-- Wer eine Buchung ausgelöst hat: Tablet (device_id), Admin (Aufladung) oder Kunde über die Webseite.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS source VARCHAR(16);
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS admin_user_id BIGINT REFERENCES admin_users(id) ON DELETE SET NULL;

-- ===== 1.6: Kundenseite (Anmeldung mit eigenem Passwort) und Zahlungsaufforderungen =====
ALTER TABLE employees ADD COLUMN IF NOT EXISTS web_password_hash TEXT;

-- Anmeldelinks per Mail (erstes Mal / Passwort vergessen): einmalig, 60 Minuten gültig.
CREATE TABLE IF NOT EXISTS login_tokens (
    token_hash  CHAR(64) PRIMARY KEY,
    employee_id BIGINT NOT NULL REFERENCES employees(id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at  TIMESTAMPTZ NOT NULL,
    used_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_login_tokens_employee ON login_tokens (employee_id, created_at);

-- Verschickte Zahlungsaufforderungen; period = 'YYYY-MM' beim Monatslauf (einmal je Monat), NULL von Hand.
CREATE TABLE IF NOT EXISTS payment_reminders (
    id            BIGSERIAL PRIMARY KEY,
    employee_id   BIGINT NOT NULL REFERENCES employees(id),
    period        VARCHAR(7),
    balance_cents BIGINT NOT NULL,
    admin_user_id BIGINT REFERENCES admin_users(id) ON DELETE SET NULL,
    sent_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    error         TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_reminders_period ON payment_reminders (employee_id, period) WHERE period IS NOT NULL;

-- Admin-Konto mit Kundenkonto verknüpfen (gleiche E-Mail): Kundenseite zeigt dann den Link zur Verwaltung.
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS email VARCHAR(320);
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_email ON admin_users (lower(email)) WHERE email IS NOT NULL;

-- Passwort vergessen (Admins): Link per Mail, einmalig, 60 Minuten gültig.
CREATE TABLE IF NOT EXISTS admin_reset_tokens (
    token_hash    CHAR(64) PRIMARY KEY,
    admin_user_id BIGINT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at    TIMESTAMPTZ NOT NULL,
    used_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_admin_reset_tokens_user ON admin_reset_tokens (admin_user_id, created_at);

-- Produktbilder: Original (verkleinert), freigestellt und im Stil des Symbols; variant = was angezeigt wird.
CREATE TABLE IF NOT EXISTS product_images (
    product_id BIGINT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
    original   BYTEA NOT NULL,
    cutout     BYTEA NOT NULL,
    styled     BYTEA NOT NULL,
    variant    VARCHAR(16) NOT NULL DEFAULT 'styled' CHECK (variant IN ('styled', 'cutout', 'original')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ===== 1.9: Produktkategorien, jede mit eigenem Symbol =====
CREATE TABLE IF NOT EXISTS categories (
    id         BIGSERIAL PRIMARY KEY,
    name       VARCHAR(80) NOT NULL,
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_name ON categories (lower(name)) WHERE deleted_at IS NULL;
DROP TRIGGER IF EXISTS update_categories_updated_at ON categories;
CREATE TRIGGER update_categories_updated_at BEFORE UPDATE ON categories
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE products ADD COLUMN IF NOT EXISTS category_id BIGINT REFERENCES categories(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_products_category ON products (category_id);

-- Symbol der Kategorie: wie Produktbilder (Original, freigestellt, Stil des Kiosk-Symbols).
CREATE TABLE IF NOT EXISTS category_images (
    category_id BIGINT PRIMARY KEY REFERENCES categories(id) ON DELETE CASCADE,
    original    BYTEA NOT NULL,
    cutout      BYTEA NOT NULL,
    styled      BYTEA NOT NULL,
    variant     VARCHAR(16) NOT NULL DEFAULT 'styled' CHECK (variant IN ('styled', 'cutout', 'original')),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ===== 1.10: Preis aus Einkaufspreis, Marge, Steuer und Pfand (je Betrag oder Prozent) =====
-- Ohne purchase_price_cents gilt price_cents als Festpreis. Mit: price_cents wird daraus berechnet.
-- *_kind: 'abs' = Betrag in Cent, 'pct' = Prozent in Hundertstel (1900 = 19 %).
ALTER TABLE products ADD COLUMN IF NOT EXISTS purchase_price_cents BIGINT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS margin_kind VARCHAR(3) CHECK (margin_kind IN ('abs', 'pct'));
ALTER TABLE products ADD COLUMN IF NOT EXISTS margin_value BIGINT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS tax_kind VARCHAR(3) CHECK (tax_kind IN ('abs', 'pct'));
ALTER TABLE products ADD COLUMN IF NOT EXISTS tax_value BIGINT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS deposit_kind VARCHAR(3) CHECK (deposit_kind IN ('abs', 'pct'));
ALTER TABLE products ADD COLUMN IF NOT EXISTS deposit_value BIGINT;

-- ===== 1.11: Storno, Geräte löschen, Warenkorb =====
-- Storniert: zählt nicht mehr (Auswertungen, Kurzwahl), der Betrag ging aufs Konto zurück.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS cancelled_by BIGINT REFERENCES admin_users(id) ON DELETE SET NULL;
-- Gelöschte Geräte: unsichtbar, Schlüssel ungültig; der Name bleibt für alte Buchungen.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- ===== Server 1.13: Einkäufe, Einkaufspreis-Verlauf, Bausteine je Buchung, Lager =====
-- Ein Einkauf (Bon) mit Positionen. unit_cost_cents = Einkaufspreis je Stück, so wie products.purchase_price_cents
-- (ohne Pfand; Pfand und Steuer kommen über die Aufschläge des Produkts).
CREATE TABLE IF NOT EXISTS purchases (
    id            BIGSERIAL PRIMARY KEY,
    purchased_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    supplier      VARCHAR(120),
    note          TEXT,
    admin_user_id BIGINT REFERENCES admin_users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_purchases_purchased_at ON purchases (purchased_at);
-- Idempotenz: ein doppelt abgeschickter Einkauf (Wiederholung nach Netzfehler) zählt nur einmal
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS client_id VARCHAR(64) UNIQUE;

CREATE TABLE IF NOT EXISTS purchase_items (
    id              BIGSERIAL PRIMARY KEY,
    purchase_id     BIGINT NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
    product_id      BIGINT NOT NULL REFERENCES products(id),
    quantity        INT NOT NULL CHECK (quantity > 0),
    unit_cost_cents BIGINT NOT NULL CHECK (unit_cost_cents >= 0),
    total_cents     BIGINT NOT NULL CHECK (total_cents >= 0)
);
CREATE INDEX IF NOT EXISTS idx_purchase_items_product ON purchase_items (product_id, id);

-- Verlauf des Einkaufspreises je Produkt (aus Einkäufen und von Hand). Der jüngste Eintrag ist die Kostenbasis.
CREATE TABLE IF NOT EXISTS product_cost_log (
    id               BIGSERIAL PRIMARY KEY,
    product_id       BIGINT NOT NULL REFERENCES products(id),
    cost_cents       BIGINT NOT NULL CHECK (cost_cents >= 0),
    source           VARCHAR(16) NOT NULL CHECK (source IN ('purchase', 'manual')),
    purchase_item_id BIGINT REFERENCES purchase_items(id) ON DELETE CASCADE,
    admin_user_id    BIGINT REFERENCES admin_users(id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_product_cost_log_product ON product_cost_log (product_id, created_at DESC, id DESC);
-- Bisherige Einkaufspreise einmalig als Ausgangspunkt übernehmen.
INSERT INTO product_cost_log (product_id, cost_cents, source, created_at)
    SELECT p.id, p.purchase_price_cents, 'manual', p.updated_at FROM products p
    WHERE p.purchase_price_cents IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM product_cost_log l WHERE l.product_id = p.id);

-- Bausteine je Buchung (Kauf): Listenpreis laut Produkt, Einkaufspreis (Kostenbasis), Pfand, Steuer, Netto, Gewinn.
-- amount_cents bleibt der tatsächlich berechnete Betrag (ein Tablet kann offline mit einem älteren Preis buchen).
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS list_price_cents BIGINT;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS cost_cents BIGINT;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS deposit_cents BIGINT;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS tax_cents BIGINT;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS net_cents BIGINT;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS profit_cents BIGINT;

-- Bestand: stock = gesamt (NULL = noch nicht gezählt), davon stock_shelf im Verkaufsraum; der Rest liegt im Lager.
-- stock_min = ab hier Meldung „niedriger Bestand“ (gesamt; NULL = keine).
-- stock_alert_at: Meldung verschickt; wird geleert, sobald der Bestand wieder über stock_min liegt.
ALTER TABLE products ADD COLUMN IF NOT EXISTS stock INT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_shelf INT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_min INT CHECK (stock_min >= 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_alert_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS stock_movements (
    id               BIGSERIAL PRIMARY KEY,
    product_id       BIGINT NOT NULL REFERENCES products(id),
    delta            INT NOT NULL,                 -- Änderung gesamt
    stock_after      INT NOT NULL,
    shelf_delta      INT NOT NULL DEFAULT 0,       -- Änderung im Verkaufsraum (Auffüllen: +n bei delta 0)
    shelf_after      INT,
    reason           VARCHAR(16) NOT NULL CHECK (reason IN ('sale', 'cancel', 'purchase', 'purchase_undo', 'count', 'restock')),
    transaction_id   BIGINT REFERENCES transactions(id) ON DELETE SET NULL,
    purchase_item_id BIGINT REFERENCES purchase_items(id) ON DELETE SET NULL,
    admin_user_id    BIGINT REFERENCES admin_users(id) ON DELETE SET NULL,
    note             TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_stock_movements_product ON stock_movements (product_id, created_at DESC);

-- ===== Server 1.14: ausverkauft anzeigen statt ausblenden, „nicht mehr im Sortiment“, Vermerk an Buchungen =====
-- Nicht mehr im Sortiment: bleibt in der Verwaltung, Tablets und Kundenseite zeigen es nicht mehr.
ALTER TABLE products ADD COLUMN IF NOT EXISTS discontinued_at TIMESTAMPTZ;
-- Vermerk an einer Buchung, z. B. „Gekauft trotz ausverkauftem Produkt Mate“.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS note TEXT;

-- ===== Server 1.15: Rundung des berechneten Verkaufspreises =====
-- rounding_mode: 'global' = Regel aus den Einstellungen, 'off' = nie runden, 'custom' = eigene Regel unten.
-- Regel: auf ein Vielfaches von rounding_step Cent, minus rounding_minus Cent (endet auf …); rounding_down = auch abrunden.
ALTER TABLE products ADD COLUMN IF NOT EXISTS rounding_mode VARCHAR(8) NOT NULL DEFAULT 'global'
    CHECK (rounding_mode IN ('global', 'off', 'custom'));
ALTER TABLE products ADD COLUMN IF NOT EXISTS rounding_step INT CHECK (rounding_step >= 1);
ALTER TABLE products ADD COLUMN IF NOT EXISTS rounding_minus INT NOT NULL DEFAULT 0 CHECK (rounding_minus >= 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS rounding_down BOOLEAN NOT NULL DEFAULT FALSE;

-- ===== Server 1.15: Standard-Marge, -Steuer und -Pfand (global -> Kategorie -> Produkt) =====
-- Produkt: *_inherit = Aufschlag kommt aus der Kategorie bzw. global; die Spalten margin_*/tax_*/deposit_* halten dann
-- den geerbten (gerade gültigen) Wert und werden bei jeder Änderung eines Standards neu gesetzt.
ALTER TABLE products ADD COLUMN IF NOT EXISTS margin_inherit BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE products ADD COLUMN IF NOT EXISTS tax_inherit BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE products ADD COLUMN IF NOT EXISTS deposit_inherit BOOLEAN NOT NULL DEFAULT FALSE;
-- Kategorie: eigener Standard je Aufschlag; *_inherit = wie global.
ALTER TABLE categories ADD COLUMN IF NOT EXISTS margin_kind VARCHAR(3) CHECK (margin_kind IN ('abs', 'pct'));
ALTER TABLE categories ADD COLUMN IF NOT EXISTS margin_value BIGINT;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS margin_inherit BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS tax_kind VARCHAR(3) CHECK (tax_kind IN ('abs', 'pct'));
ALTER TABLE categories ADD COLUMN IF NOT EXISTS tax_value BIGINT;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS tax_inherit BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS deposit_kind VARCHAR(3) CHECK (deposit_kind IN ('abs', 'pct'));
ALTER TABLE categories ADD COLUMN IF NOT EXISTS deposit_value BIGINT;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS deposit_inherit BOOLEAN NOT NULL DEFAULT TRUE;
-- Pfeil am Tablet, wo die Karte aufgelegt wird (NFC-Antenne sitzt je Gerät woanders).
ALTER TABLE devices ADD COLUMN IF NOT EXISTS card_arrow VARCHAR(6) NOT NULL DEFAULT 'none' CHECK (card_arrow IN ('none', 'left', 'right', 'top', 'bottom'));

-- ===== Betriebsmodi, Abschnitt 2a: Guthaben aus den Buchungen (Betriebsmodi-Konzept, Grundsatz 5.5) =====
-- Guthaben = minus Summe der nicht stornierten Buchungen; employees.balance_cents ist nur Zwischenspeicher
-- (backend/src/balance.ts). Weicht ein gespeicherter Stand davon ab (z. B. Guthaben aus der Zeit vor den
-- Startbuchungen), bekommt das Konto einmalig eine Ausgleichsbuchung: Der Kontostand bleibt genau, wie er ist,
-- und ist danach vollständig durch Buchungen belegt. Danach gibt es keine Abweichung mehr, also auch keine
-- weitere Ausgleichsbuchung.
INSERT INTO transactions (employee_id, amount_cents, client_id, source, note, created_at)
    SELECT e.id,
           -(e.balance_cents + COALESCE(s.sum, 0)),
           'ausgleich-' || e.id || '-' || FLOOR(EXTRACT(EPOCH FROM NOW()))::bigint,
           'ausgleich',
           'Ausgleich: Kontostand vor der Umstellung auf berechnete Guthaben',
           NOW()
    FROM employees e
    -- Alte Stornos (cancelled_at) zählen nicht, solange ihre Gegenbuchung aus 2c noch fehlt; danach heben sich
    -- Buchung und Gegenbuchung auf. So bleibt diese Anweisung bei jedem Start ohne Wirkung.
    LEFT JOIN (SELECT employee_id, SUM(amount_cents) AS sum FROM transactions t
               WHERE t.cancelled_at IS NULL OR EXISTS (SELECT 1 FROM transactions g WHERE g.client_id = 'storno-' || t.id)
               GROUP BY employee_id) s
           ON s.employee_id = e.id
    WHERE e.balance_cents <> -COALESCE(s.sum, 0)
ON CONFLICT (client_id) DO NOTHING;

-- ===== Betriebsmodi, Abschnitt 2b: Bestände aus den Lagerbewegungen (Betriebsmodi-Konzept, Grundsatz 5.5) =====
-- Bestand = Summe von delta, Verkaufsraum = Summe von shelf_delta; products.stock/stock_shelf sind nur
-- Zwischenspeicher (backend/src/inventory.ts). 'untrack' = Bestandsführung beendet (Summen auf 0),
-- 'ausgleich' = einmaliger Ausgleich für Altstände, die nicht zur Summe passten (z. B. nach früherem
-- „nicht mehr führen“ und neuer Zählung). Der angezeigte Bestand ändert sich dadurch nicht.
ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_reason_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_reason_check
    CHECK (reason IN ('sale', 'cancel', 'purchase', 'purchase_undo', 'count', 'restock', 'untrack', 'ausgleich'));
INSERT INTO stock_movements (product_id, delta, stock_after, shelf_delta, shelf_after, reason, note)
    SELECT p.id,
           COALESCE(p.stock, 0) - COALESCE(s.stock, 0), COALESCE(p.stock, 0),
           COALESCE(p.stock_shelf, 0) - COALESCE(s.shelf, 0), COALESCE(p.stock_shelf, 0),
           'ausgleich', 'Ausgleich: Bestand vor der Umstellung auf berechnete Bestände'
    FROM products p
    LEFT JOIN (SELECT product_id, SUM(delta) AS stock, SUM(shelf_delta) AS shelf FROM stock_movements GROUP BY product_id) s
           ON s.product_id = p.id
    WHERE COALESCE(p.stock, 0) <> COALESCE(s.stock, 0) OR COALESCE(p.stock_shelf, 0) <> COALESCE(s.shelf, 0);

-- ===== Betriebsmodi, Abschnitt 2c: Storno als Gegenbuchung (Betriebsmodi-Konzept, Grundsatz 5.4) =====
-- Buchungen werden nie geändert. Ein Storno ist eine eigene Buchung mit dem umgekehrten Betrag (Quelle 'storno'),
-- reverses_id zeigt auf die stornierte Buchung; je Buchung höchstens ein Storno. cancelled_at/cancelled_by
-- werden nicht mehr geschrieben. Alte Stornos bekommen hier ihre Gegenbuchung (Zeitpunkt und Admin vom Storno),
-- das Guthaben ändert sich dadurch nicht.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reverses_id BIGINT REFERENCES transactions(id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_reverses_id ON transactions(reverses_id) WHERE reverses_id IS NOT NULL;
INSERT INTO transactions (employee_id, product_id, amount_cents, client_id, source, admin_user_id, reverses_id, note, created_at)
    SELECT t.employee_id, t.product_id, -t.amount_cents, 'storno-' || t.id, 'storno', t.cancelled_by, t.id,
           'Storno von Buchung ' || t.id, t.cancelled_at
    FROM transactions t
    WHERE t.cancelled_at IS NOT NULL AND t.reverses_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM transactions g WHERE g.reverses_id = t.id)
ON CONFLICT (client_id) DO NOTHING;

-- ===== Betriebsmodi, Abschnitt 2d: globale IDs (Betriebsmodi-Konzept, Grundsatz 5.1) =====
-- Jeder abzugleichende Datensatz bekommt eine UUID v7 (zeitlich sortierbar: die ersten 48 Bit sind Millisekunden
-- seit 1970). Sie entsteht auf dem Knoten, der den Datensatz anlegt; die fortlaufende id bleibt Zweitschlüssel für
-- ältere Apps und Links. Nicht abgeglichen und deshalb ohne uuid: Geräte, Abgleich-Protokoll, Sitzungen und
-- Anmeldelinks; Karten (uid) und Einstellungen (key) haben schon einen globalen Schlüssel, Bilder hängen am Produkt
-- bzw. an der Kategorie.
-- Eigene Funktion, weil uuidv7() erst ab PostgreSQL 18 eingebaut ist (Server: 16, PGlite: 17).
CREATE OR REPLACE FUNCTION kiosk_uuidv7(ts TIMESTAMPTZ DEFAULT clock_timestamp()) RETURNS UUID AS $$
    -- Zufällige UUID v4, die ersten 6 Byte durch die Millisekunden ersetzt, Version 4 -> 7 (Bits 52 und 53).
    SELECT encode(set_bit(set_bit(
        overlay(uuid_send(gen_random_uuid())
                PLACING substring(int8send(FLOOR(EXTRACT(EPOCH FROM ts) * 1000)::BIGINT) FROM 3) FROM 1 FOR 6),
        52, 1), 53, 1), 'hex')::UUID;
$$ LANGUAGE sql VOLATILE;

-- Bestehende Datensätze bekommen eine UUID zum Zeitpunkt ihrer Entstehung. Die Trigger für updated_at sind dabei
-- aus: Sonst sähen die Tablets alle Kunden und Produkte als geändert und holten sie neu.
DO $$
DECLARE
    t RECORD;
    missing BOOLEAN;
BEGIN
    FOR t IN SELECT * FROM (VALUES
        ('employees', 'created_at'),
        ('products', 'created_at'),
        ('categories', 'created_at'),
        ('admin_users', 'created_at'),
        ('transactions', 'created_at'),
        ('stock_movements', 'created_at'),
        ('purchases', 'created_at'),
        ('purchase_items', '(SELECT p.created_at FROM purchases p WHERE p.id = purchase_id)'),
        ('product_cost_log', 'created_at'),
        ('payment_reminders', 'sent_at')
    ) AS v(tbl, ts) LOOP
        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS uuid UUID', t.tbl);
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE uuid IS NULL)', t.tbl) INTO missing;
        IF missing THEN
            EXECUTE format('ALTER TABLE %I DISABLE TRIGGER USER', t.tbl);
            EXECUTE format('UPDATE %I SET uuid = kiosk_uuidv7(COALESCE(%s, clock_timestamp())) WHERE uuid IS NULL', t.tbl, t.ts);
            EXECUTE format('ALTER TABLE %I ENABLE TRIGGER USER', t.tbl);
        END IF;
        EXECUTE format('ALTER TABLE %I ALTER COLUMN uuid SET DEFAULT kiosk_uuidv7()', t.tbl);
        EXECUTE format('ALTER TABLE %I ALTER COLUMN uuid SET NOT NULL', t.tbl);
        EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON %I (uuid)', 'idx_' || t.tbl || '_uuid', t.tbl);
    END LOOP;
END $$;

-- ===== Betriebsmodi, Abschnitt 2e: hybride Uhr (HLC, Betriebsmodi-Konzept, Grundsatz 5.1) =====
-- Jede Änderung bekommt später (Änderungsprotokoll) einen HLC-Zeitstempel: Wanduhr in ms + Zähler + Knoten-ID.
-- Als Text '<ms 12 hex>-<Zähler 4 hex>-<Knoten-UUID>', z. B. '018c5f3a2b10-0000-0193…'. Die feste Breite sorgt
-- dafür, dass der Textvergleich dieselbe Reihenfolge ergibt wie der Zeitvergleich; bei gleicher Zeit und gleichem
-- Zähler entscheidet die Knoten-ID, so ist die Ordnung auf allen Knoten gleich und eindeutig.
-- Die Uhr steht in genau einer Zeile je Knoten (jede Datenbank ist ein Knoten). Sie wird nicht abgeglichen; die
-- Knoten-ID entsteht zufällig beim ersten Anlegen. Die Zeilensperre beim UPDATE ordnet gleichzeitige Aufrufe.
CREATE TABLE IF NOT EXISTS node_clock (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    node_id UUID NOT NULL DEFAULT gen_random_uuid(),
    wall_ms BIGINT NOT NULL DEFAULT 0,
    counter INTEGER NOT NULL DEFAULT 0
);
INSERT INTO node_clock (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION kiosk_hlc_format(ms BIGINT, c INTEGER, node UUID) RETURNS TEXT AS $$
    SELECT lpad(to_hex(ms), 12, '0') || '-' || lpad(to_hex(c), 4, '0') || '-' || node::TEXT;
$$ LANGUAGE sql IMMUTABLE;

-- Nächster Zeitstempel für eine Änderung auf diesem Knoten. Streng steigend, auch wenn die Wanduhr zurückspringt
-- (dann zählt nur der Zähler weiter). Läuft der Zähler über (65535), rückt die logische Zeit 1 ms vor.
CREATE OR REPLACE FUNCTION kiosk_hlc_now() RETURNS TEXT AS $$
DECLARE
    phys BIGINT := FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    r node_clock%ROWTYPE;
BEGIN
    UPDATE node_clock SET
        wall_ms = CASE WHEN phys > wall_ms THEN phys WHEN counter >= 65535 THEN wall_ms + 1 ELSE wall_ms END,
        counter = CASE WHEN phys > wall_ms OR counter >= 65535 THEN 0 ELSE counter + 1 END
    WHERE id RETURNING * INTO r;
    RETURN kiosk_hlc_format(r.wall_ms, r.counter, r.node_id);
END $$ LANGUAGE plpgsql VOLATILE;

-- Zeitstempel eines anderen Knotens empfangen (Abgleich): Die eigene Uhr rückt hinter ihn, damit alles, was hier
-- danach geschieht, später einsortiert wird. Liegt er mehr als max_drift_ms (5 min) vor der eigenen Wanduhr, geht
-- die Uhr dort falsch: Fehler 'KH001', die Uhr bleibt unverändert (Grundsatz 5.3).
CREATE OR REPLACE FUNCTION kiosk_hlc_receive(remote TEXT, max_drift_ms BIGINT DEFAULT 300000) RETURNS TEXT AS $$
DECLARE
    phys BIGINT := FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    r_ms BIGINT;
    r_c INTEGER;
    o node_clock%ROWTYPE;
    n_ms BIGINT;
    n_c INTEGER;
BEGIN
    IF remote IS NULL OR remote !~ '^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'Ungültiger HLC-Zeitstempel: %', remote USING ERRCODE = '22023';
    END IF;
    r_ms := ('x' || lpad(substr(remote, 1, 12), 16, '0'))::BIT(64)::BIGINT;
    r_c := ('x' || substr(remote, 14, 4))::BIT(16)::INTEGER;
    IF r_ms > phys + max_drift_ms THEN
        RAISE EXCEPTION 'Uhr des anderen Knotens geht % s vor', (r_ms - phys) / 1000 USING ERRCODE = 'KH001';
    END IF;
    SELECT * INTO o FROM node_clock WHERE id FOR UPDATE;
    n_ms := GREATEST(o.wall_ms, r_ms, phys);
    IF n_ms = o.wall_ms AND n_ms = r_ms THEN n_c := GREATEST(o.counter, r_c) + 1;
    ELSIF n_ms = o.wall_ms THEN n_c := o.counter + 1;
    ELSIF n_ms = r_ms THEN n_c := r_c + 1;
    ELSE n_c := 0;
    END IF;
    IF n_c > 65535 THEN n_ms := n_ms + 1; n_c := 0; END IF;
    UPDATE node_clock SET wall_ms = n_ms, counter = n_c WHERE id;
    RETURN kiosk_hlc_format(n_ms, n_c, o.node_id);
END $$ LANGUAGE plpgsql VOLATILE;

-- ===== Betriebsmodi, Abschnitt 2f: Änderungsprotokoll (Betriebsmodi-Konzept, 4.3 und 5.1) =====
-- Jede Änderung an einer abzugleichenden Tabelle wird hier festgehalten, von Triggern, also egal, welcher Code sie
-- macht. seq = Reihenfolge auf diesem Knoten (Abgleich: „alles seit seq n“), hlc = Zeitstempel der Änderung
-- (Konfliktregeln: je Feld gewinnt der jüngste). row_key = globaler Schlüssel des Datensatzes (uuid, bei Karten die
-- uid, bei Einstellungen der key). op: I = angelegt (data = alle Felder), U = geändert (data = nur die geänderten
-- Felder), D = gelöscht (data leer). Löschen per deleted_at ist eine Änderung (U).
-- Nicht protokolliert: id, uuid und updated_at (je Knoten verschieden bzw. Schlüssel), Zwischenspeicher
-- (balance_cents, stock, stock_shelf) und rein örtlicher Zustand (PIN-Fehlversuche und -Sperre, letzte Anmeldung,
-- verschickte Bestandsmeldung). Ändert sich nur so etwas, entsteht kein Eintrag.
-- Verweise (employee_id usw.) stehen als örtliche ids drin; der Abgleich (Abschnitt 3) übersetzt sie in uuids.
-- Übernimmt der Abgleich eine fremde Änderung, setzt er vorher SET LOCAL kiosk.hlc = '<fremder Stempel>': Dann
-- trägt der Eintrag diesen Stempel statt eines eigenen, und der Server kann ihn an die anderen Tablets weitergeben.
-- Bestehende Datensätze bekommen hier keine Einträge; ein Feld ohne Eintrag gilt als älter als jede protokollierte
-- Änderung. Für neue Tablets legt der Hauptserver sie beim ersten Abgleich v2 als Grundbestand nach (4b, s. u.).
CREATE TABLE IF NOT EXISTS change_log (
    seq        BIGSERIAL PRIMARY KEY,
    hlc        TEXT NOT NULL,
    tbl        VARCHAR(32) NOT NULL,
    row_key    TEXT NOT NULL,
    op         CHAR(1) NOT NULL CHECK (op IN ('I', 'U', 'D')),
    data       JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_change_log_row ON change_log (tbl, row_key, hlc);

-- TG_ARGV[0] = Schlüsselspalte, TG_ARGV[1..] = zusätzlich nicht protokollierte Spalten.
CREATE OR REPLACE FUNCTION kiosk_log_change() RETURNS TRIGGER AS $$
DECLARE
    skip TEXT[] := ARRAY['id', 'uuid', 'updated_at'] || TG_ARGV[1:];
    n JSONB;
    o JSONB;
    d JSONB;
    k TEXT;
    stamp TEXT := NULLIF(current_setting('kiosk.hlc', true), '');
BEGIN
    IF TG_OP = 'DELETE' THEN
        k := to_jsonb(OLD) ->> TG_ARGV[0];
        d := NULL;
    ELSE
        n := to_jsonb(NEW) - skip;
        k := to_jsonb(NEW) ->> TG_ARGV[0];
        IF TG_OP = 'INSERT' THEN
            d := n;
        ELSE
            o := to_jsonb(OLD) - skip;
            SELECT jsonb_object_agg(key, value) INTO d FROM jsonb_each(n) WHERE o -> key IS DISTINCT FROM value;
            IF d IS NULL THEN RETURN NULL; END IF;
            -- Schlüssel geändert (Karte umbenannt): als Löschen des alten und Anlegen des neuen festhalten.
            IF (to_jsonb(OLD) ->> TG_ARGV[0]) IS DISTINCT FROM k THEN
                INSERT INTO change_log (hlc, tbl, row_key, op)
                    VALUES (COALESCE(stamp, kiosk_hlc_now()), TG_TABLE_NAME, to_jsonb(OLD) ->> TG_ARGV[0], 'D');
                d := n;
                INSERT INTO change_log (hlc, tbl, row_key, op, data) VALUES (COALESCE(stamp, kiosk_hlc_now()), TG_TABLE_NAME, k, 'I', d);
                RETURN NULL;
            END IF;
        END IF;
    END IF;
    INSERT INTO change_log (hlc, tbl, row_key, op, data)
        VALUES (COALESCE(stamp, kiosk_hlc_now()), TG_TABLE_NAME, k, left(TG_OP, 1), d);
    RETURN NULL;
END $$ LANGUAGE plpgsql;

DO $$
DECLARE
    t RECORD;
BEGIN
    FOR t IN SELECT * FROM (VALUES
        ('employees', '''uuid'', ''balance_cents'', ''pin_failures'', ''pin_locked_until'''),
        ('products', '''uuid'', ''stock'', ''stock_shelf'', ''stock_alert_at'''),
        ('categories', '''uuid'''),
        ('admin_users', '''uuid'', ''last_login_at'''),
        ('transactions', '''uuid'''),
        ('stock_movements', '''uuid'''),
        ('purchases', '''uuid'''),
        ('purchase_items', '''uuid'''),
        ('product_cost_log', '''uuid'''),
        ('payment_reminders', '''uuid'''),
        ('cards', '''uid'''),
        ('settings', '''key''')
    ) AS v(tbl, args) LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS kiosk_change_log ON %I', t.tbl);
        EXECUTE format('CREATE TRIGGER kiosk_change_log AFTER INSERT OR UPDATE OR DELETE ON %I '
                       'FOR EACH ROW EXECUTE FUNCTION kiosk_log_change(%s)', t.tbl, t.args);
    END LOOP;
END $$;

-- Betriebsmodi 3d (Karten): Dieselbe Karte wurde auf zwei Knoten gleichzeitig verschiedenen Konten zugeordnet.
-- Die frühere Zuordnung gewinnt (Betriebsmodi-Konzept 5.2); hier steht der Hinweis für die Verwaltung. Nur örtlich, wird
-- weder protokolliert noch abgeglichen; jeder beteiligte Knoten hält seinen eigenen Hinweis fest.
CREATE TABLE IF NOT EXISTS card_conflicts (
    id               BIGSERIAL PRIMARY KEY,
    uid              VARCHAR(32) NOT NULL,
    kept_employee_id BIGINT REFERENCES employees(id) ON DELETE SET NULL, -- behält die Karte
    lost_employee_id BIGINT REFERENCES employees(id) ON DELETE SET NULL, -- wollte sie auch, hat sie jetzt nicht
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at      TIMESTAMPTZ                                         -- in der Verwaltung erledigt
);
CREATE INDEX IF NOT EXISTS idx_card_conflicts_open ON card_conflicts(created_at) WHERE resolved_at IS NULL;

-- Betriebsmodi 4a: Abgleich v2 aus Sicht eines Tablets (eingebetteter Server, Weg B) mit dem Hauptserver.
-- Eine Zeile: bis wohin eigene Einträge geschickt (sent_seq, örtliche seq) und Server-Einträge übernommen sind
-- (server_seq, seq des Servers), dazu zurückgestellte eigene Einträge (deferred) und der letzte Ausgang. Nur
-- örtlich, wird weder protokolliert noch abgeglichen. Am Hauptserver bleibt die Zeile unbenutzt.
CREATE TABLE IF NOT EXISTS upstream_sync (
    id            BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    server_node   UUID,                               -- Knoten-ID des Servers beim ersten Abgleich
    sent_seq      BIGINT NOT NULL DEFAULT 0,
    server_seq    BIGINT NOT NULL DEFAULT 0,
    deferred      BIGINT[] NOT NULL DEFAULT '{}',     -- vom Server zurückgestellt (Uhrvorlauf), wird erneut geschickt
    clock_drift   BOOLEAN NOT NULL DEFAULT FALSE,     -- letzter Abgleich: Uhr dieses Tablets geht vor
    last_ok_at    TIMESTAMPTZ,
    last_error    TEXT,
    last_error_at TIMESTAMPTZ
);
INSERT INTO upstream_sync (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

-- Betriebsmodi 4b: Grundbestand. Datensätze aus der Zeit vor dem Änderungsprotokoll (2f) haben keine Einträge und
-- kämen sonst nie zu einem neuen Tablet. Der Hauptserver legt sie beim ersten Abgleich v2 einmalig als I mit dem
-- ältesten möglichen Stempel (000000000000-0000-<Knoten>) an, mit negativer seq, also vor allen anderen Einträgen
-- (ensureBaseline in replication.ts). baseline_at = wann das geschah; nur örtlich.
ALTER TABLE node_clock ADD COLUMN IF NOT EXISTS baseline_at TIMESTAMPTZ;
-- Ein Tablet fängt darum ganz vorn an, nicht bei 0. Nur Tablets, die noch nie abgeglichen haben.
ALTER TABLE upstream_sync ALTER COLUMN server_seq SET DEFAULT -9007199254740991;
UPDATE upstream_sync SET server_seq = -9007199254740991 WHERE server_node IS NULL AND server_seq = 0;

-- Kostenlose Produkte (Preis 0): Preis darf 0 sein, ein Kauf darüber bucht 0 (Aufladungen bleiben ungleich 0).
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_price_cents_check'
               AND pg_get_constraintdef(oid) = 'CHECK ((price_cents > 0))') THEN
        ALTER TABLE products DROP CONSTRAINT products_price_cents_check;
        ALTER TABLE products ADD CONSTRAINT products_price_cents_check CHECK (price_cents >= 0);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transactions_amount_cents_check'
               AND pg_get_constraintdef(oid) = 'CHECK ((amount_cents <> 0))') THEN
        ALTER TABLE transactions DROP CONSTRAINT transactions_amount_cents_check;
        ALTER TABLE transactions ADD CONSTRAINT transactions_amount_cents_check CHECK (amount_cents <> 0 OR product_id IS NOT NULL);
    END IF;
END $$;
