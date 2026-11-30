# Erfolge (Achievements) für Kunden

Stand: 26.11.2026. JJOSHTECHs Liste plus eigene Ergänzungen (markiert mit *neu*).

Grundlage sind die **Käufe** (Buchungen mit Produkt, nicht storniert), auch nachgetragene und über die Kundenseite.
Aufladungen zählen nicht. Tage, Wochen und Monate gelten in Berliner Zeit; Wochen beginnen montags.
Berechnet wird auf dem Server (`backend/src/achievements.ts`), Tablets bekommen das Ergebnis beim Abgleich und
behalten es offline.

| Erfolg | Wer bekommt ihn | Dauer |
|---|---|---|
| **Spitzenreiter ‹Produkt›** | Wer das Produkt in den letzten 30 Tagen am häufigsten gekauft hat (mindestens 2-mal). Gleichstand: wer die Zahl zuerst erreicht hat. Symbol: Krone mit Produktbild, ohne Bild der Produktname. | solange vorne |
| **Treuer Kunde** | In jeder der letzten 4 abgeschlossenen Wochen an mindestens 3 verschiedenen Tagen gekauft. | solange es gilt |
| **Längste Serie: Werktage / Wochen / Monate / Jahre** | Je Einheit die längste ununterbrochene Folge mit mindestens einem Kauf, über alle Kunden (mindestens 2). Bei Werktagen unterbrechen Wochenenden nicht. Gleichstand: wer sie zuerst erreicht hat. | solange Rekord |
| **Long time no see** | Wieder da nach mindestens 30 Tagen ohne Kauf. | 14 Tage nach der Rückkehr |
| **Rich‹Monat› ‹Jahr›** (Richanuar, Richbruar, Richarz, Richpril, Richy, Richni, Richli, Richgust, Richtember, Richtober, Richvember, Richmas) | Höchster Einkaufswert in einem abgeschlossenen Monat. | dauerhaft (Sammlung) |
| *neu* **Entdecker** | Mindestens 10 verschiedene Produkte gekauft. | dauerhaft |
| *neu* **Frühaufsteher** | Mindestens 10 Käufe vor 8 Uhr. | dauerhaft |
| *neu* **Jubiläum: 100 / 500 / 1000 Käufe** | Die jeweils höchste erreichte Stufe. | dauerhaft |

Ein Erfolg hat: `key` (eindeutig, z. B. `top_product:12`, `rich_month:2026-10`), `kind`, `title`, `detail`
(kurzer Satz) und bei Spitzenreitern `productId` (für das Bild).

## Umsetzung

1. Server: Berechnung, im Abgleich als `achievements` (alle Kunden, immer vollständig), auf der Kundenseite unter
   `/api/shop/me`.
2. Kundenseite: Abschnitt „Erfolge“.
3. App: Erfolge im Kundenbildschirm (kompakt unter 520 dp), offline gespeichert; neue App-Version.
