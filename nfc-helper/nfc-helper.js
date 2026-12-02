// =====================================================================
//  NFC-helper voor de laptop
//  - toont de kassa op http://localhost:3000
//  - leest de ACR122U uit en stuurt elke opgelegde kaart meteen door
//  Er zit geen geld of database meer in: alles gaat via de online kassa.
//
//  Starten:  cd nfc-helper  →  npm install (eenmalig)  →  node nfc-helper.js
// =====================================================================
const path = require("path");
const express = require("express");

const PORT = Number(process.env.PORT || 3000);
const KASSA_MAP = path.join(__dirname, "..", "kassa");

const app = express();
app.use(express.static(KASSA_MAP, { etag: false, maxAge: 0 }));

// ---------------------------------------------------------------------
// Server-Sent Events: de kassa luistert hier naar kaarten
// ---------------------------------------------------------------------
const luisteraars = new Set();
let lezerNaam = null;

function stuur(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function stuurIedereen(event, data) {
  for (const res of luisteraars) stuur(res, event, data);
}

app.get("/nfc/events", (req, res) => {
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.flushHeaders();
  luisteraars.add(res);
  stuur(res, "status", { lezer: lezerNaam });
  const ping = setInterval(() => res.write(": ping\n\n"), 25000);
  req.on("close", () => { clearInterval(ping); luisteraars.delete(res); });
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`Kassa draait op http://localhost:${PORT}`);
});

// ---------------------------------------------------------------------
// NFC-lezer (ACR122U via PC/SC)
// ---------------------------------------------------------------------
let pcsc;
try {
  pcsc = require("pcsclite")();
} catch (e) {
  console.error("NFC-lezer kan niet gestart worden (pcsclite):", e.message);
  console.error("De kassa werkt wel, maar dan alleen met de camera.");
}

if (pcsc) {
  pcsc.on("reader", reader => {
    // De ACR122U meldt soms ook een tweede "SAM"-lezer; die negeren we
    if (/SAM/i.test(reader.name)) return;
    console.log("Lezer verbonden:", reader.name);
    lezerNaam = reader.name;
    stuurIedereen("status", { lezer: lezerNaam });

    reader.state = 0;
    reader._bezig = false;

    reader.on("error", err => console.error("Lezerfout:", err.message || err));

    reader.on("status", status => {
      const veranderd = reader.state ^ status.state;
      reader.state = status.state;

      const opgelegd = (veranderd & reader.SCARD_STATE_PRESENT) && (status.state & reader.SCARD_STATE_PRESENT);
      if (!opgelegd || reader._bezig) return;
      reader._bezig = true;

      setTimeout(() => {
        reader.connect({ share_mode: reader.SCARD_SHARE_SHARED, protocol: reader.SCARD_PROTOCOL_T0 | reader.SCARD_PROTOCOL_T1 }, (err, proto) => {
          if (err || typeof proto !== "number") {
            if (err) console.error("Verbinden met kaart mislukt:", err.message || err);
            reader._bezig = false;
            return;
          }
          const GET_UID = Buffer.from([0xFF, 0xCA, 0x00, 0x00, 0x00]);
          reader.transmit(GET_UID, 40, proto, (err, data) => {
            const klaar = () => {
              try { reader.disconnect(reader.SCARD_LEAVE_CARD, () => { reader._bezig = false; }); }
              catch (_) { reader._bezig = false; }
            };
            if (err) {
              if (!String(err.message || err).includes("Card was reset")) console.error("Lezen mislukt:", err.message || err);
              return klaar();
            }
            if (data.length >= 2 && data[data.length - 2] === 0x90 && data[data.length - 1] === 0x00) {
              const uid = data.slice(0, data.length - 2).toString("hex").toUpperCase();
              console.log("Kaart:", uid);
              stuurIedereen("kaart", { uid });
            }
            klaar();
          });
        });
      }, 100);
    });

    reader.on("end", () => {
      console.log("Lezer losgekoppeld:", reader.name);
      lezerNaam = null;
      stuurIedereen("status", { lezer: null });
    });
  });

  pcsc.on("error", err => console.error("PC/SC-fout:", err.message || err));
}
