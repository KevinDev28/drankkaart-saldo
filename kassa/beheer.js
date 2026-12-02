/* =====================================================================
   Drankkaart – beheerscherm (alleen voor beheerders)
   Gebruikt dezelfde login als de kassa. Alle controles gebeuren in de
   database: een niet-beheerder krijgt overal "geen toegang".
   ===================================================================== */
(() => {
  "use strict";
  const cfg = window.DRANKKAART_CONFIG || {};
  const $ = id => document.getElementById(id);
  const euro = n => { const v = Number(n || 0); return (v < 0 ? "-€" : "€") + Math.abs(v).toFixed(2).replace(".", ","); };
  const getal = s => { const n = parseFloat(String(s ?? "").trim().replace(",", ".")); return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN; };
  const prijsTekst = n => Number(n).toFixed(2).replace(".", ",");
  const datumKort = s => s ? new Date(s).toLocaleDateString("nl-BE", { day: "2-digit", month: "2-digit", year: "2-digit" }) : "–";
  const datumTijd = s => new Date(s).toLocaleString("nl-BE", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" });
  const el = (tag, props = {}, ...kids) => { const e = document.createElement(tag); Object.assign(e, props); kids.forEach(k => e.append(k)); return e; };

  const FOUTEN = {
    GEEN_TOEGANG: "Geen toegang: dit account is geen beheerder.",
    PRODUCT_BESTAAT_AL: "Er bestaat al een product met die naam in deze workshop.",
    ONGELDIGE_PRIJS: "Ongeldige prijs.",
    ONGELDIGE_NAAM: "Vul een geldige naam in.",
    ONGELDIG_BEDRAG: "Ongeldig bedrag (max. €500).",
    OMSCHRIJVING_VERPLICHT: "Vul een omschrijving in (min. 3 tekens).",
    CODE_NIET_GEVONDEN: "Code niet gevonden.",
    KAART_NIET_GEVONDEN: "Klant niet gevonden."
  };

  if (!cfg.supabaseUrl || !window.supabase) { toonGeenToegang("De kassa is nog niet ingesteld."); return; }
  const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: "dk_auth" }
  });

  async function rpc(naam, args) {
    let res;
    try { res = await sb.rpc(naam, args || {}); } catch (e) { throw new Error("Geen verbinding met de server."); }
    if (res.error) {
      const msg = res.error.message || "";
      const k = Object.keys(FOUTEN).find(x => msg.includes(x));
      const f = new Error(k ? FOUTEN[k] : (res.error.code ? msg : "Geen verbinding met de server."));
      f.sleutel = k;
      throw f;
    }
    return res.data;
  }

  let meldTimer;
  function meld(tekst, fout) {
    const m = $("melding");
    m.textContent = tekst; m.className = "melding" + (fout ? " err" : "");
    clearTimeout(meldTimer);
    meldTimer = setTimeout(() => m.classList.add("hidden"), fout ? 6000 : 2500);
  }
  function toonGeenToegang(t) {
    $("beheer").classList.add("hidden");
    $("geenToegang").classList.remove("hidden");
    if (t) $("geenToegangTekst").textContent = t;
  }
  async function veilig(fn) { try { await fn(); } catch (e) { meld(e.message, true); } }

  // ------------------------------------------------------------------
  // Tabs
  // ------------------------------------------------------------------
  document.querySelectorAll(".tab").forEach(t => t.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(x => x.classList.toggle("actief", x === t));
    document.querySelectorAll(".tabblad").forEach(x => x.classList.toggle("hidden", x.id !== "tab-" + t.dataset.tab));
    if (t.dataset.tab === "klanten") {
      $("kDetailView").classList.add("hidden"); $("kLijstView").classList.remove("hidden");
      laadKlanten();
    }
  }));

  // ------------------------------------------------------------------
  // Gegevens
  // ------------------------------------------------------------------
  let data = null;
  let pWorkshop = null;
  let ookVoor = null;   // vinkjes 'ook doorvoeren' gelden enkel voor de gekozen workshop

  async function laadData() {
    data = await rpc("beheer_data");
    if (!pWorkshop || !data.workshops.some(w => w.id === pWorkshop)) pWorkshop = data.workshops[0] && data.workshops[0].id;
    vulWorkshopSelects();
    toonProducten();
    toonWorkshops();
    $("kSamenvatting").textContent = `${data.aantal_klanten} actieve klanten · totaal openstaand saldo ${euro(data.totaal_saldo)}`;
  }

  function wsNaam(w) { return w.naam + (w.actief ? "" : " (uit)"); }

  function vulWorkshopSelects() {
    const opties = (sel, metAlle, alleTekst) => {
      const oud = sel.value;
      sel.innerHTML = "";
      if (metAlle) sel.append(el("option", { value: "", textContent: alleTekst }));
      data.workshops.forEach(w => sel.append(el("option", { value: w.id, textContent: wsNaam(w) })));
      if ([...sel.options].some(o => o.value === oud)) sel.value = oud;
    };
    opties($("pWorkshop"), false); $("pWorkshop").value = pWorkshop;
    opties($("cWorkshop"), false);
    opties($("wKopie"), true, "– geen (lege workshop) –");
    opties($("eWorkshop"), true, "Alle workshops");

    const ook = $("pOokIn");
    const aangevinkt = ookVoor === pWorkshop ? new Set([...ook.querySelectorAll("input:checked")].map(i => i.value)) : new Set();
    ookVoor = pWorkshop;
    ook.innerHTML = "";
    data.workshops.filter(w => w.id !== pWorkshop).forEach(w => {
      const cb = el("input", { type: "checkbox", value: w.id, checked: aangevinkt.has(w.id) });
      ook.append(el("label", { className: "chk" }, cb, " " + wsNaam(w)));
    });
  }

  // ------------------------------------------------------------------
  // Producten
  // ------------------------------------------------------------------
  $("pWorkshop").addEventListener("change", e => {
    pWorkshop = e.target.value;
    vulWorkshopSelects(); toonProducten();
  });

  const ookIn = () => [...$("pOokIn").querySelectorAll("input:checked")].map(i => i.value);
  const ws = () => data.workshops.find(w => w.id === pWorkshop);

  function toonProducten() {
    const lijst = $("pLijst"); lijst.innerHTML = "";
    const w = ws(); if (!w) return;
    if (!w.producten.length) lijst.append(el("p", { className: "hint", textContent: "Nog geen producten in deze workshop." }));
    w.producten.forEach((p, i) => {
      const rij = el("div", { className: "prow" + (p.actief ? "" : " uit") });
      const op = el("button", { textContent: "▲", title: "Hoger", disabled: i === 0 });
      const neer = el("button", { textContent: "▼", title: "Lager", disabled: i === w.producten.length - 1 });
      op.onclick = () => verplaats(i, -1); neer.onclick = () => verplaats(i, 1);
      const emoji = el("input", { className: "emoji-in", value: p.emoji, maxLength: 8, placeholder: "–" });
      const naam = el("input", { className: "naam-in", value: p.naam });
      const prijs = el("input", { className: "prijs-in", value: prijsTekst(p.prijs), inputMode: "decimal" });
      const vaak = el("input", { type: "checkbox", checked: p.vaak });
      const actief = el("input", { type: "checkbox", checked: p.actief });
      const bewaar = el("button", { className: "btn small primary", textContent: "Opslaan", disabled: true });
      [emoji, naam, prijs, vaak, actief].forEach(x => x.addEventListener(x.type === "checkbox" ? "change" : "input", () => {
        bewaar.disabled = false; rij.classList.add("vuil");
      }));
      bewaar.onclick = () => veilig(async () => {
        const pr = getal(prijs.value);
        if (!(pr >= 0)) throw new Error("Ongeldige prijs.");
        const extra = ookIn();
        const r = await rpc("product_opslaan", {
          p_id: p.id, p_workshop_id: w.id, p_naam: naam.value, p_emoji: emoji.value, p_prijs: pr,
          p_vaak: vaak.checked, p_actief: actief.checked, p_ook_in: extra
        });
        await laadData();
        meld(`✅ ${naam.value.trim()} opgeslagen` + (r.ook_aangepast ? ` (ook in ${r.ook_aangepast} andere workshop${r.ook_aangepast > 1 ? "s" : ""})` : ""));
      });
      rij.append(el("div", { className: "pijlen" }, op, neer), emoji, naam, prijs,
        el("label", { className: "chk" }, vaak, " groot"), el("label", { className: "chk" }, actief, " aan"), bewaar);
      lijst.append(rij);
    });
  }

  function verplaats(i, richting) {
    veilig(async () => {
      const w = ws(); const lijst = [...w.producten];
      const j = i + richting; if (j < 0 || j >= lijst.length) return;
      [lijst[i], lijst[j]] = [lijst[j], lijst[i]];
      w.producten = lijst; toonProducten();
      await rpc("product_volgorde", { p_workshop_id: w.id, p_ids: lijst.map(p => p.id) });
    });
  }

  $("nToevoegen").addEventListener("click", () => veilig(async () => {
    const naam = $("nNaam").value.trim(), pr = getal($("nPrijs").value);
    if (!naam) throw new Error("Vul een naam in.");
    if (!(pr >= 0)) throw new Error("Vul een geldige prijs in.");
    const r = await rpc("product_opslaan", {
      p_id: null, p_workshop_id: pWorkshop, p_naam: naam, p_emoji: $("nEmoji").value, p_prijs: pr,
      p_vaak: $("nVaak").checked, p_actief: true, p_ook_in: ookIn()
    });
    $("nNaam").value = ""; $("nPrijs").value = ""; $("nEmoji").value = "";
    await laadData();
    meld(`✅ ${naam} toegevoegd` + (r.ook_aangepast ? ` (ook in ${r.ook_aangepast} andere workshop${r.ook_aangepast > 1 ? "s" : ""})` : ""));
  }));

  // ------------------------------------------------------------------
  // Workshops
  // ------------------------------------------------------------------
  function toonWorkshops() {
    const lijst = $("wLijst"); lijst.innerHTML = "";
    data.workshops.forEach(w => {
      const naam = el("input", { value: w.naam });
      const actief = el("input", { type: "checkbox", checked: w.actief });
      const bewaar = el("button", { className: "btn small primary", textContent: "Opslaan" });
      bewaar.onclick = () => veilig(async () => {
        await rpc("workshop_opslaan", { p_id: w.id, p_naam: naam.value, p_actief: actief.checked, p_kopie_van: null });
        await laadData(); meld("✅ Workshop opgeslagen");
      });
      lijst.append(el("div", { className: "row-l" }, naam, el("label", { className: "chk" }, actief, " actief"),
        el("span", { className: "hint", textContent: w.producten.length + " producten" }), bewaar));
    });
  }

  $("wToevoegen").addEventListener("click", () => veilig(async () => {
    const naam = $("wNaam").value.trim();
    if (!naam) throw new Error("Vul een naam in.");
    const r = await rpc("workshop_opslaan", { p_id: null, p_naam: naam, p_actief: true, p_kopie_van: $("wKopie").value || null });
    $("wNaam").value = "";
    pWorkshop = r.id;
    await laadData(); meld(`✅ Workshop ${naam} toegevoegd`);
  }));

  // ------------------------------------------------------------------
  // Klanten
  // ------------------------------------------------------------------
  let klanten = [];
  async function laadKlanten() {
    await veilig(async () => { klanten = await rpc("klanten_lijst"); toonKlanten(); });
  }
  function toonKlanten() {
    const z = $("kZoek").value.trim().toLowerCase(), inactief = $("kInactief").checked;
    const body = $("kBody"); body.innerHTML = "";
    const lijst = klanten.filter(k => (inactief || k.actief) && (!z || k.naam.toLowerCase().includes(z) || k.id.toLowerCase().includes(z)));
    lijst.forEach(k => {
      const tr = el("tr", { className: k.actief ? "" : "inactief" },
        el("td", { textContent: k.naam + (k.aantal_codes ? "" : " ⚠︎") , title: k.aantal_codes ? "" : "geen kaart gekoppeld" }),
        el("td", { textContent: euro(k.saldo), className: k.saldo < 0 ? "min" : "" }),
        el("td", { textContent: datumKort(k.laatst) }));
      tr.onclick = () => openKlant(k.id);
      body.append(tr);
    });
    if (!lijst.length) body.append(el("tr", {}, el("td", { colSpan: 3, textContent: "Geen klanten gevonden.", className: "hint" })));
  }
  $("kZoek").addEventListener("input", toonKlanten);
  $("kInactief").addEventListener("change", toonKlanten);

  let huidige = null;
  function saldoLink(k) {
    const u = new URL(cfg.saldoUrl); u.searchParams.set("id", k.id); u.searchParams.set("token", k.token); return u.toString();
  }

  async function openKlant(id) {
    await veilig(async () => {
      const d = await rpc("klant_detail", { p_id: id });
      huidige = d;
      const k = d.klant;
      $("kLijstView").classList.add("hidden"); $("kDetailView").classList.remove("hidden");
      $("dNaamTitel").textContent = k.naam + (k.actief ? "" : " (inactief)");
      $("dSaldo").textContent = euro(k.saldo);
      $("dSaldo").className = "klant-saldo " + (k.saldo <= 0 ? "rood" : k.saldo < 2 ? "geel" : "groen");
      $("dNaam").value = k.naam; $("dActief").checked = k.actief;

      const link = saldoLink(k);
      $("dLink").href = link; $("dLink").textContent = link;
      const qr = qrcode(0, "M"); qr.addData(link); qr.make();
      $("dQr").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true });

      const ul = $("dCodes"); ul.innerHTML = "";
      if (!d.codes.length) ul.append(el("li", { className: "hint", textContent: "Geen kaart gekoppeld – alleen vindbaar op naam." }));
      d.codes.forEach(c => {
        const knop = el("button", { className: "btn small ghost", textContent: "Ontkoppelen" });
        knop.onclick = () => {
          if (!confirm(`Code ${c.code} losmaken van ${k.naam}? Die kaart werkt dan niet meer in de kassa.`)) return;
          veilig(async () => { await rpc("code_ontkoppelen", { p_code: c.code }); meld("✅ Code ontkoppeld"); openKlant(k.id); });
        };
        ul.append(el("li", {}, el("span", { textContent: `${c.code} · ${c.soort === "qr" ? "QR-sticker" : "NFC-chip"} · sinds ${datumKort(c.sinds)}` }), knop));
      });

      const tb = $("dTrans"); tb.innerHTML = "";
      d.transacties.forEach(t => tb.append(el("tr", {},
        el("td", { textContent: datumTijd(t.datum_tijd) + (t.waar ? " · " + t.waar : "") }),
        el("td", { textContent: (t.aantal > 1 ? t.aantal + "× " : "") + (t.omschrijving || t.soort) }),
        el("td", { textContent: euro(t.bedrag), className: t.bedrag < 0 ? "min" : "plus" }),
        el("td", { textContent: euro(t.nieuw_saldo) }))));
      if (!d.transacties.length) tb.append(el("tr", {}, el("td", { colSpan: 4, className: "hint", textContent: "Nog geen transacties." })));
      window.scrollTo({ top: 0 });
    });
  }

  $("kTerug").addEventListener("click", () => {
    $("kDetailView").classList.add("hidden"); $("kLijstView").classList.remove("hidden");
    laadKlanten();
  });

  $("dOpslaan").addEventListener("click", () => veilig(async () => {
    await rpc("klant_wijzigen", { p_id: huidige.klant.id, p_naam: $("dNaam").value, p_actief: $("dActief").checked });
    meld("✅ Klant opgeslagen"); openKlant(huidige.klant.id);
  }));

  function correctie(teken) {
    veilig(async () => {
      const b = getal($("cBedrag").value);
      if (!(b > 0)) throw new Error("Vul een positief bedrag in.");
      const oms = $("cOms").value.trim();
      const soort = teken > 0 ? "opladen" : "manueel";
      if (soort === "manueel" && oms.length < 3) throw new Error("Vul een omschrijving in (min. 3 tekens).");
      await rpc("boek_bedrag", {
        p_client_id: crypto.randomUUID(), p_klant_id: huidige.klant.id, p_workshop_id: $("cWorkshop").value,
        p_bedrag: teken * b, p_soort: soort, p_omschrijving: oms || (soort === "opladen" ? "Opladen" : "")
      });
      $("cBedrag").value = ""; $("cOms").value = "";
      meld(`✅ ${euro(b)} ${teken > 0 ? "opgeladen" : "afgeboekt"}`);
      openKlant(huidige.klant.id);
    });
  }
  $("cAf").addEventListener("click", () => correctie(-1));
  $("cOp").addEventListener("click", () => correctie(1));

  $("dKopieer").addEventListener("click", () => veilig(async () => {
    await navigator.clipboard.writeText($("dLink").href); meld("✅ Link gekopieerd");
  }));
  $("dNieuwToken").addEventListener("click", () => {
    const heeftQr = huidige.codes.some(c => c.soort === "qr");
    if (!confirm("Een nieuwe link maken? De oude saldolink werkt dan niet meer" +
      (heeftQr ? ", ook niet via de QR-sticker op de kaart (in de kassa blijft de sticker wel werken)." : ".") )) return;
    veilig(async () => { await rpc("token_vernieuwen", { p_id: huidige.klant.id }); meld("✅ Nieuwe link gemaakt"); openKlant(huidige.klant.id); });
  });

  // ------------------------------------------------------------------
  // Export (CSV voor Excel: puntkomma en decimale komma)
  // ------------------------------------------------------------------
  const vandaag = new Date();
  const iso = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  $("eVan").value = iso(new Date(vandaag.getFullYear(), vandaag.getMonth(), 1));
  $("eTot").value = iso(vandaag);

  function csv(rijen) {
    const cel = v => {
      if (v === null || v === undefined) return "";
      if (typeof v === "number") return String(v).replace(".", ",");
      const s = String(v);
      return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return "﻿" + rijen.map(r => r.map(cel).join(";")).join("\r\n");
  }
  function download(naam, inhoud) {
    const url = URL.createObjectURL(new Blob([inhoud], { type: "text/csv;charset=utf-8" }));
    const a = el("a", { href: url, download: naam }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  $("eTrans").addEventListener("click", () => veilig(async () => {
    const van = $("eVan").value, tot = $("eTot").value;
    if (!van || !tot || van > tot) throw new Error("Kies een geldige periode.");
    const rijen = await rpc("transacties_export", { p_van: van, p_tot: tot, p_workshop_id: $("eWorkshop").value || null });
    if (!rijen.length) { meld("Geen transacties in deze periode."); return; }
    download(`transacties_${van}_${tot}.csv`, csv([
      ["Datum", "Tijd", "Kaart-ID", "Klant", "Workshop", "Soort", "Omschrijving", "Aantal", "Bedrag", "Nieuw saldo", "Door"],
      ...rijen.map(t => { const d = new Date(t.datum_tijd); return [
        d.toLocaleDateString("nl-BE"), d.toLocaleTimeString("nl-BE", { hour: "2-digit", minute: "2-digit" }),
        t.klant_id, t.klant, t.workshop, t.soort, t.omschrijving, t.aantal, Number(t.bedrag), Number(t.nieuw_saldo), t.door_naam]; })
    ]));
    meld(`✅ ${rijen.length} transacties gedownload`);
  }));

  $("eKlanten").addEventListener("click", () => veilig(async () => {
    const lijst = await rpc("klanten_lijst");
    download(`klanten_${iso(vandaag)}.csv`, csv([
      ["Klant-ID", "Naam", "Saldo", "Token", "Publieke link", "Actief", "Laatste transactie"],
      ...lijst.map(k => [k.id, k.naam, Number(k.saldo), k.token, saldoLink(k), k.actief ? "ja" : "nee", k.laatst ? datumKort(k.laatst) : ""])
    ]));
    meld(`✅ ${lijst.length} klanten gedownload`);
  }));

  // ------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------
  (async () => {
    const { data: s } = await sb.auth.getSession();
    if (!s || !s.session) { toonGeenToegang("Log eerst in via de kassa. Daarna kan je hier terugkomen."); return; }
    try {
      await laadData();
      $("beheer").classList.remove("hidden");
    } catch (e) {
      toonGeenToegang(e.sleutel === "GEEN_TOEGANG" ? "Dit account is geen beheerder." : e.message);
    }
  })();
})();
