# Drankkaart

| Map / bestand | Wat |
|---|---|
| `kassa/` | De kassa (iPhone, iPad, laptop). Instellingen in `kassa/config.js`. |
| `saldo.html` | Huidige saldopagina voor klanten (nog via Google Sheets). |
| `saldo-nieuw.html` | Nieuwe saldopagina (Supabase). Wordt `saldo.html` op de dag van de overstap. |
| `nfc-helper/` | Laptop met ACR122U: `cd nfc-helper && npm install && node nfc-helper.js` → open http://localhost:3000 |
| `supabase/` | Database: `01_database.sql`, `02_account_koppelen.sql`, `03_beheer.sql`, `04_cash.sql`. |
| `kassa/beheer.html` | Beheerscherm (alleen beheerders): producten, prijzen, workshops, klanten, export. |
| `tools/import-naar-supabase.js` | Zet de oude `drankkaart.db` om naar `import.sql`. |
| `stickers/qr-stickers.html` | QR-stickers afdrukken voor bestaande klanten en lege kaarten. |

## Beveiliging in het kort
- Tabellen zijn niet rechtstreeks bereikbaar; alles loopt via databasefuncties.
- Zonder login: alleen eigen saldo bekijken (kaart-ID + token).
- Boeken kan alleen met een account in de tabel `accounts`. Prijzen komen uit de database.
- Boekingen hebben een uniek nummer: opnieuw versturen na netwerkproblemen telt nooit dubbel.

## NFC-helper
Werkt met Node 20 (pcsclite). Kopieer nooit `node_modules` van een andere Mac: altijd `npm install` op de laptop zelf.
