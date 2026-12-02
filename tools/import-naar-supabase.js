// =====================================================================
//  Zet je lokale drankkaart.db om naar een SQL-bestand voor Supabase.
//
//  Gebruik (in je bestaande projectmap, better-sqlite3 staat er al):
//    node import-naar-supabase.js                       → zoekt de db zelf
//    node import-naar-supabase.js /pad/naar/drankkaart.db
//
//  Resultaat: import.sql in dezelfde map. Plak de inhoud in
//  Supabase → SQL Editor en klik op "Run".
//  De database wordt alleen gelezen, er wordt niets aan veranderd.
// =====================================================================
const fs = require("fs");
const path = require("path");
const os = require("os");
const Database = require("better-sqlite3");

const kandidaten = [
  process.argv[2],
  path.join(os.homedir(), "Documents", "databases", "drankkaart.db"),
  path.join(process.cwd(), "drankkaart.db"),
].filter(Boolean);

const dbPad = kandidaten.find(p => fs.existsSync(p));
if (!dbPad) {
  console.error("Geen drankkaart.db gevonden. Geef het pad mee: node import-naar-supabase.js /pad/naar/drankkaart.db");
  process.exit(1);
}
console.log("Database:", dbPad);

const db = new Database(dbPad, { readonly: true, fileMustExist: true });

const check = db.pragma("integrity_check", { simple: true });
if (check !== "ok") {
  console.error("Let op: de database is niet in orde (integrity_check: " + check + "). Import gestopt.");
  process.exit(1);
}

// Oude namen in de kolom "door" → workshop in de nieuwe database
const workshopVanDoor = {
  "sint-andries": "sint-andries",
  "knokke-heist ochtend": "knokke-heist-ochtend",
  "knokke-heist avond": "knokke-heist-avond",
  "aalter": "aalter",
  "blankenberge": "blankenberge",
};

const sql = v => v === null || v === undefined ? "null" : "'" + String(v).replace(/'/g, "''") + "'";
const num = v => {
  const n = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? n.toFixed(2) : "0.00";
};
const datum = v => {
  // SQLite CURRENT_TIMESTAMP ("2025-11-20 10:00:00") is UTC
  const s = String(v ?? "").trim();
  const d = new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(s) ? s.replace(" ", "T") + "Z" : s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const kolommen = db.prepare("PRAGMA table_info(transacties)").all().map(c => c.name);
const heeftOmschrijving = kolommen.includes("omschrijving");

const klanten = db.prepare("SELECT id, naam, saldo, token, created_at FROM klanten ORDER BY created_at, id").all();
const transacties = db.prepare(
  `SELECT id, datum_tijd, kaart_id, ${heeftOmschrijving ? "omschrijving" : "'' AS omschrijving"},
          bedrag, nieuw_saldo, door
   FROM transacties ORDER BY datum_tijd, id`
).all();

const klantIds = new Set(klanten.map(k => String(k.id).trim()));
const out = [];
const waarschuwingen = [];

out.push("-- Gegenereerd door import-naar-supabase.js op " + new Date().toISOString());
out.push("begin;");
out.push(`do $$ begin
  if exists (select 1 from public.klanten) then
    raise exception 'Er staan al klanten in de database. Import afgebroken om dubbels te vermijden.';
  end if;
end $$;`);

// Klanten + hun kaartcode
for (const k of klanten) {
  const id = String(k.id).trim();
  const token = String(k.token || "").trim();
  if (!/^[A-Za-z0-9]{8,32}$/.test(token)) waarschuwingen.push(`Klant ${id} (${k.naam}) heeft een vreemd token: "${token}"`);
  const aangemaakt = datum(k.created_at);
  out.push(
    `insert into public.klanten (id, naam, token, saldo${aangemaakt ? ", created_at" : ""}) values (` +
    `${sql(id)}, ${sql(String(k.naam || "").trim() || "Onbekend")}, ${sql(token)}, ${num(k.saldo)}` +
    `${aangemaakt ? ", " + sql(aangemaakt) : ""});`
  );
  out.push(`insert into public.kaart_codes (code, klant_id, soort) values (${sql(id)}, ${sql(id)}, 'nfc');`);
}

// Transacties
let overgeslagen = 0;
for (const t of transacties) {
  const kid = String(t.kaart_id || "").trim();
  if (!klantIds.has(kid)) { overgeslagen++; waarschuwingen.push(`Transactie ${t.id} hoort bij onbekende kaart ${kid} – overgeslagen`); continue; }
  const doorNaam = String(t.door || "").trim();
  const workshop = workshopVanDoor[doorNaam.toLowerCase()] || null;
  const d = datum(t.datum_tijd);
  if (!d) waarschuwingen.push(`Transactie ${t.id} heeft een ongeldige datum (${t.datum_tijd}) – datum van import gebruikt`);
  out.push(
    "insert into public.transacties (klant_id, datum_tijd, workshop_id, soort, omschrijving, aantal, bedrag, nieuw_saldo, door_naam) values (" +
    [sql(kid), d ? sql(d) : "now()", sql(workshop), "'import'", sql(String(t.omschrijving || "")),
     "1", num(t.bedrag), num(t.nieuw_saldo), sql(doorNaam)].join(", ") + ");"
  );
}

// Controle in de database na import
out.push(`select (select count(*) from public.klanten) as klanten,
       (select count(*) from public.transacties) as transacties,
       (select sum(saldo) from public.klanten) as totaal_saldo;`);
out.push("commit;");

fs.writeFileSync(path.join(process.cwd(), "import.sql"), out.join("\n") + "\n");

const totaalSaldo = klanten.reduce((s, k) => s + Number(k.saldo || 0), 0);
console.log(`Klanten:      ${klanten.length}`);
console.log(`Transacties:  ${transacties.length - overgeslagen}${overgeslagen ? ` (${overgeslagen} overgeslagen)` : ""}`);
console.log(`Totaal saldo: € ${totaalSaldo.toFixed(2)}  ← vergelijk dit met de controle na de import in Supabase`);
if (waarschuwingen.length) {
  console.log("\nWaarschuwingen:");
  waarschuwingen.forEach(w => console.log(" - " + w));
}
console.log("\nKlaar: import.sql aangemaakt.");
