/* =====================================================================
   Drankkaart Kassa
   - Login via Supabase (blijft bewaard op het toestel)
   - Kaart scannen met camera (QR) of NFC-lezer (via nfc-helper op localhost)
   - Prijzen komen uit de database; de kassa stuurt enkel "welk product"
   - Boekingen gaan via een wachtrij: valt het netwerk weg, dan worden ze
     bewaard en later verstuurd (elk met een uniek nummer → nooit dubbel)
   ===================================================================== */
(() => {
  "use strict";

  const cfg = window.DRANKKAART_CONFIG || {};
  const $ = id => document.getElementById(id);
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* vol of privé-modus */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  const K = { ctx: "dk_ctx", workshop: "dk_workshop", queue: "dk_queue", cache: "dk_kaarten", camera: "dk_camera", facing: "dk_facing" };

  const euro = n => { const v = Number(n || 0); return (v < 0 ? "-€" : "€") + Math.abs(v).toFixed(2).replace(".", ","); };
  const parseBedrag = s => { const n = parseFloat(String(s || "").replace(",", ".")); return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN; };
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
    : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16)));

  const FOUTEN = {
    GEEN_TOEGANG: "Geen toegang met dit account.",
    KAART_NIET_GEVONDEN: "Kaart niet gevonden.",
    PRODUCT_NIET_GEVONDEN: "Product bestaat niet meer – herlaad de kassa.",
    ONGELDIG_BEDRAG: "Ongeldig bedrag (max. €500).",
    OMSCHRIJVING_VERPLICHT: "Vul een omschrijving in.",
    KAART_BESTAAT_AL: "Deze kaart is al geregistreerd.",
    CODE_AL_GEKOPPELD: "Deze code is al aan een klant gekoppeld.",
    ONGELDIGE_NAAM: "Vul een geldige naam in.",
    ONGELDIGE_CODE: "Ongeldige kaartcode.",
    ONGELDIG_TOKEN: "De QR-code bevat een ongeldig token."
  };

  // ------------------------------------------------------------------
  // Supabase
  // ------------------------------------------------------------------
  if (!cfg.supabaseUrl || !cfg.supabaseKey || !window.supabase) {
    $("configScreen").classList.remove("hidden");
    return;
  }
  const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: "dk_auth" }
  });

  class NetwerkFout extends Error {}
  class KassaFout extends Error {}

  async function rpc(naam, args) {
    let res;
    try { res = await sb.rpc(naam, args || {}); }
    catch (e) { throw new NetwerkFout(e.message || "netwerk"); }
    const { data, error } = res;
    if (error) {
      const code = error.code || "";
      // Postgres-fouten (5 tekens) en PostgREST-fouten zijn "echte" antwoorden van de server
      if (/^[0-9A-Z]{5}$/.test(code) || code.startsWith("PGRST")) {
        const sleutel = Object.keys(FOUTEN).find(k => (error.message || "").includes(k));
        const fout = new KassaFout(sleutel ? FOUTEN[sleutel] : (error.message || "Serverfout"));
        fout.sleutel = sleutel || code;
        fout.authFout = code === "PGRST301" || code === "PGRST303" || /JWT/i.test(error.message || "");
        throw fout;
      }
      throw new NetwerkFout(error.message || "netwerk");
    }
    return data;
  }

  // ------------------------------------------------------------------
  // Status / netwerk
  // ------------------------------------------------------------------
  function zetStatus(tekst, soort) {
    const el = $("status");
    el.textContent = tekst || "";
    el.className = "status" + (soort ? " " + soort : "");
  }
  let laatstOnline = navigator.onLine;
  function toonNet() {
    const q = LS.get(K.queue, []);
    const el = $("netStatus");
    if (q.length) { el.textContent = `⏳ ${q.length} in wachtrij`; el.className = "pill wait"; }
    else if (!laatstOnline) { el.textContent = "Offline"; el.className = "pill bad"; }
    else { el.textContent = "Online"; el.className = "pill ok"; }
  }
  window.addEventListener("online", () => { laatstOnline = true; toonNet(); verstuurWachtrij(); });
  window.addEventListener("offline", () => { laatstOnline = false; toonNet(); });

  // ------------------------------------------------------------------
  // Login
  // ------------------------------------------------------------------
  $("loginForm").addEventListener("submit", async ev => {
    ev.preventDefault();
    const st = $("loginStatus");
    st.textContent = "Inloggen…"; st.className = "msg";
    const { error } = await sb.auth.signInWithPassword({
      email: $("loginEmail").value.trim(), password: $("loginPassword").value
    });
    if (error) { st.textContent = "Inloggen mislukt: controleer e-mail en wachtwoord."; st.className = "msg err"; return; }
    $("loginPassword").value = "";
    st.textContent = "";
    startKassa();
  });

  $("logoutBtn").addEventListener("click", async () => {
    const q = LS.get(K.queue, []);
    if (q.length && !confirm(`Er staan nog ${q.length} boekingen in de wachtrij. Die gaan verloren als je uitlogt. Toch uitloggen?`)) return;
    stopCamera();
    await sb.auth.signOut().catch(() => {});
    [K.ctx, K.queue, K.cache].forEach(LS.del);
    location.reload();
  });

  function toonLogin() {
    $("mainScreen").classList.add("hidden");
    $("loginScreen").classList.remove("hidden");
  }

  // ------------------------------------------------------------------
  // Context: workshops en producten
  // ------------------------------------------------------------------
  let ctx = null;
  let workshopId = LS.get(K.workshop, null);
  const workshop = () => ctx && ctx.workshops.find(w => w.id === workshopId);

  async function laadContext() {
    try {
      ctx = await rpc("kassa_context");
      LS.set(K.ctx, ctx);
      laatstOnline = true;
    } catch (e) {
      if (e instanceof KassaFout) {
        if (e.authFout) { toonLogin(); return false; }
        throw e;
      }
      laatstOnline = false;
      ctx = LS.get(K.ctx, null);
      if (!ctx) throw new Error("Geen verbinding en nog geen producten bewaard op dit toestel.");
    }
    toonNet();
    return true;
  }

  function vulWorkshops() {
    const sel = $("workshopSelect");
    sel.innerHTML = "";
    ctx.workshops.forEach(w => {
      const o = document.createElement("option");
      o.value = w.id; o.textContent = w.naam;
      sel.appendChild(o);
    });
    if (!workshop()) workshopId = ctx.workshops[0] && ctx.workshops[0].id;
    sel.value = workshopId;
    LS.set(K.workshop, workshopId);
  }
  $("workshopSelect").addEventListener("change", e => {
    workshopId = e.target.value;
    LS.set(K.workshop, workshopId);
    toonProducten();
    laadShift();
  });

  function maakProductKnop(p) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "prod";
    if (p.vaak && p.emoji) { const e = document.createElement("span"); e.className = "emoji"; e.textContent = p.emoji; b.appendChild(e); }
    const n = document.createElement("span"); n.textContent = p.naam; b.appendChild(n);
    const pr = document.createElement("span"); pr.className = "prijs"; pr.textContent = euro(p.prijs); b.appendChild(pr);
    b.addEventListener("click", () => boekProduct(p));
    return b;
  }

  function toonProducten() {
    const w = workshop();
    const grid = $("productGrid"), ovGrid = $("overigeGrid");
    grid.innerHTML = ""; ovGrid.innerHTML = "";
    if (!w) return;
    const vaak = w.producten.filter(p => p.vaak), rest = w.producten.filter(p => !p.vaak);
    vaak.forEach(p => grid.appendChild(maakProductKnop(p)));
    rest.forEach(p => ovGrid.appendChild(maakProductKnop(p)));
    $("overigeWrap").classList.toggle("hidden", rest.length === 0);
  }
  $("overigeToggle").addEventListener("click", () => {
    const dicht = $("overigeGrid").classList.toggle("hidden");
    $("overigeArrow").textContent = dicht ? "▸" : "▾";
  });

  // ------------------------------------------------------------------
  // Klant
  // ------------------------------------------------------------------
  let klant = null;          // { id, naam, saldo, token, offline, onbekend }
  let cash = null;           // cashverkoop bezig: { bedrag, items }
  let nieuw = null;          // onbekende kaart: { code, soort, token, extra: {code, soort, token} }
  let koppelVoor = null;     // code die aan een bestaande klant gekoppeld moet worden

  const cache = LS.get(K.cache, {});   // code → klant (voor offline gebruik)
  function bewaarInCache(code, k) {
    cache[code] = { id: k.id, naam: k.naam, saldo: Number(k.saldo), token: k.token };
    Object.keys(cache).forEach(c => { if (cache[c].id === k.id) cache[c].saldo = Number(k.saldo); });
    LS.set(K.cache, cache);
  }

  function toonKlant() {
    const box = $("klantBox");
    $("linkBtn").classList.toggle("hidden", !!cash || !klant || !klant.token);
    $("cashBtn").classList.toggle("aan", !!cash);
    $("cashBtn").textContent = cash ? "💶 Cash stoppen" : "💶 Cash";
    $("cashVolgendeBtn").classList.toggle("hidden", !cash || cash.items === 0);
    if (cash) {
      box.className = "klant cash";
      $("klantNaam").textContent = "💶 Cashverkoop";
      $("klantSaldo").textContent = "Te betalen " + euro(cash.bedrag);
      $("klantSaldo").className = "klant-saldo";
      $("klantExtra").textContent = cash.items ? `${cash.items} item(s) – tik "Volgende cash-klant" na betaling` : "Tik op de producten die cash betaald worden";
      return;
    }
    if (!klant) {
      box.className = "klant empty";
      $("klantNaam").textContent = "Scan een kaart";
      $("klantSaldo").textContent = ""; $("klantExtra").textContent = "";
      return;
    }
    box.className = "klant";
    $("klantNaam").textContent = klant.naam;
    const s = $("klantSaldo");
    if (klant.saldo === null || klant.saldo === undefined) { s.textContent = "saldo onbekend"; s.className = "klant-saldo"; }
    else {
      const v = Number(klant.saldo);
      s.textContent = euro(v);
      s.className = "klant-saldo " + (v <= 0 ? "rood" : v < 2 ? "geel" : "groen");
    }
    const wacht = LS.get(K.queue, []).filter(i => i.klantId === klant.id).length;
    $("klantExtra").textContent = [
      klant.offline ? "offline – saldo van laatste keer" : "",
      wacht ? `${wacht} boeking(en) wachten op verbinding` : ""
    ].filter(Boolean).join(" · ");
  }

  function sluitPanelen() {
    $("nieuwPanel").classList.add("hidden");
    $("linkPanel").classList.add("hidden");
    $("nieuwStatus").textContent = "";
    nieuw = null;
  }

  // ------------------------------------------------------------------
  // Scan verwerken (camera, NFC of manueel)
  // ------------------------------------------------------------------
  function leesCode(tekst) {
    const t = String(tekst || "").trim();
    try {
      const u = new URL(t);
      const id = u.searchParams.get("id");
      if (id) return { code: id.trim(), token: (u.searchParams.get("token") || "").trim() };
    } catch (e) { /* geen link */ }
    return { code: t, token: "" };
  }

  let laatsteScan = { code: null, t: 0 };
  async function verwerkScan(tekst, soort) {
    const { code, token } = leesCode(tekst);
    if (!code) return;
    const nu = Date.now();
    if (code === laatsteScan.code && nu - laatsteScan.t < 2500) return;
    laatsteScan = { code, t: nu };
    sluitZoekLijst();
    cash = null;
    piep(); flits();

    // 1) Wachten we op de "andere" code van een bestaande klant om te koppelen?
    if (koppelVoor && koppelVoor.code !== code) {
      const te = koppelVoor; koppelVoor = null;
      try {
        const r = await rpc("kaart_zoeken", { p_code: code });
        if (!r.gevonden) { zetStatus("Die kaart is ook onbekend. Koppelen geannuleerd.", "err"); return; }
        const k = await rpc("kaart_koppelen", { p_klant_id: r.klant.id, p_code: te.code, p_soort: te.soort });
        sluitPanelen();
        klant = k.klant; bewaarInCache(te.code, klant); bewaarInCache(code, klant);
        toonKlant(); zetStatus(`✅ Code gekoppeld aan ${klant.naam}.`, "ok");
      } catch (e) { zetStatus(foutTekst(e), "err"); }
      return;
    }

    // 2) Registratie bezig: tweede (andere soort) code van dezelfde nieuwe kaart?
    if (nieuw && nieuw.code !== code && nieuw.soort !== soort && !nieuw.extra) {
      let bekend = null;
      try { bekend = await rpc("kaart_zoeken", { p_code: code }); } catch (e) { /* offline: behandel als extra */ }
      if (!bekend || !bekend.gevonden) {
        nieuw.extra = { code, soort, token };
        toonNieuwInfo();
        return;
      }
    }

    // 3) Gewoon opzoeken
    sluitPanelen();
    try {
      const r = await rpc("kaart_zoeken", { p_code: code });
      laatstOnline = true; toonNet();
      if (r.gevonden) {
        klant = r.klant; bewaarInCache(code, klant);
        toonKlant(); zetStatus("");
      } else {
        klant = null; toonKlant();
        nieuw = { code, soort, token, extra: null };
        $("nieuwNaam").value = "";
        $("nieuwPanel").classList.remove("hidden");
        toonNieuwInfo();
        zetStatus("");
      }
    } catch (e) {
      if (e instanceof NetwerkFout) {
        laatstOnline = false; toonNet();
        const c = cache[code];
        klant = c ? { ...c, offline: true } : { id: code, naam: "Kaart " + code + " (offline)", saldo: null, offline: true, onbekend: true };
        toonKlant();
        zetStatus(c ? "Geen verbinding – boekingen worden bewaard." : "Geen verbinding en kaart niet in het geheugen. Boekingen worden later gecontroleerd.", c ? "" : "err");
      } else {
        zetStatus(foutTekst(e), "err");
        if (e.authFout) toonLogin();
      }
    }
  }

  function toonNieuwInfo() {
    if (!nieuw) return;
    const info = $("nieuwExtraInfo");
    if (nieuw.extra) {
      info.textContent = `✓ Ook ${nieuw.extra.soort === "qr" ? "QR-sticker" : "NFC-chip"} gekoppeld (${nieuw.extra.code}).`;
    } else if (nieuw.soort === "nfc") {
      info.textContent = "Heeft de kaart een QR-sticker? Scan die nu om ze mee te koppelen (optioneel).";
    } else {
      info.textContent = nfcActief ? "Leg de kaart ook op de NFC-lezer om de chip mee te koppelen (optioneel)." : "";
    }
  }

  $("registreerBtn").addEventListener("click", async () => {
    if (!nieuw) return;
    const naam = $("nieuwNaam").value.trim();
    const st = $("nieuwStatus");
    if (!naam) { st.textContent = "Vul een naam in."; st.className = "msg err"; return; }
    // Is er een QR-code bij, dan wordt die de hoofdcode (de saldolink op de sticker gebruikt die ID)
    let hoofd = { code: nieuw.code, soort: nieuw.soort, token: nieuw.token }, extra = nieuw.extra;
    if (extra && extra.soort === "qr" && hoofd.soort !== "qr") { const t = hoofd; hoofd = extra; extra = t; }
    st.textContent = "Registreren…"; st.className = "msg";
    try {
      const r = await rpc("kaart_registreren", {
        p_naam: naam, p_code: hoofd.code, p_soort: hoofd.soort, p_token: hoofd.token || null,
        p_extra_code: extra ? extra.code : null, p_extra_soort: extra ? extra.soort : null
      });
      const nieuweCodes = [hoofd.code, extra && extra.code].filter(Boolean);
      sluitPanelen();
      klant = r.klant; nieuweCodes.forEach(c => bewaarInCache(c, klant));
      toonKlant();
      zetStatus(`✅ Kaart geregistreerd voor ${klant.naam}.`, "ok");
      if (hoofd.soort !== "qr") toonSaldoLink(klant);   // QR-sticker bevat de link al
    } catch (e) {
      st.textContent = foutTekst(e); st.className = "msg err";
    }
  });

  $("koppelBtn").addEventListener("click", () => {
    if (!nieuw) return;
    koppelVoor = { code: nieuw.code, soort: nieuw.soort };
    sluitPanelen();
    zetStatus("Scan nu de kaart (of QR) van de bestaande klant om te koppelen.", "");
  });

  function saldoLink(k) {
    const u = new URL(cfg.saldoUrl);
    u.searchParams.set("id", k.id); u.searchParams.set("token", k.token);
    return u.toString();
  }
  function toonSaldoLink(k) {
    const link = saldoLink(k);
    huidigeLink = { url: link, naam: k.naam };
    $("linkTitel").textContent = `Saldolink voor ${k.naam} – laat de klant deze QR scannen met de eigen gsm:`;
    $("linkDeelBtn").classList.toggle("hidden", !navigator.share);
    const qr = qrcode(0, "M"); qr.addData(link); qr.make();
    $("linkQr").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true });
    $("linkUrl").href = link; $("linkUrl").textContent = link;
    $("linkPanel").classList.remove("hidden");
  }
  let huidigeLink = null;
  $("linkSluitBtn").addEventListener("click", () => $("linkPanel").classList.add("hidden"));
  $("linkBtn").addEventListener("click", () => {
    if (!klant || !klant.token) return;
    if (!$("linkPanel").classList.contains("hidden")) { $("linkPanel").classList.add("hidden"); return; }
    toonSaldoLink(klant);
  });
  $("linkKopieerBtn").addEventListener("click", async () => {
    if (!huidigeLink) return;
    try { await navigator.clipboard.writeText(huidigeLink.url); zetStatus("🔗 Link gekopieerd.", "ok"); }
    catch (e) { zetStatus("Kopiëren lukt niet in deze browser – houd de link ingedrukt om te kopiëren.", "err"); }
  });
  $("linkDeelBtn").addEventListener("click", async () => {
    if (!huidigeLink) return;
    try { await navigator.share({ title: "Mijn drankkaart", text: `Saldo drankkaart ${huidigeLink.naam}`, url: huidigeLink.url }); } catch (e) { /* geannuleerd */ }
  });

  // ------------------------------------------------------------------
  // Zoeken: kaartcode of naam (kaart vergeten)
  // ------------------------------------------------------------------
  const isNfcCode = v => /^[0-9A-F]{8,20}$/i.test(v);
  const isCode = v => isNfcCode(v) || /^QR[A-Z0-9]{6,}$/i.test(v) || /^https?:\/\//i.test(v);
  let zoekTimer = null, zoekNr = 0;

  function sluitZoekLijst() { $("zoekLijst").classList.add("hidden"); $("zoekLijst").innerHTML = ""; }

  function kiesKlant(k) {
    sluitZoekLijst();
    $("codeInput").value = "";
    $("codeInput").blur();
    sluitPanelen(); koppelVoor = null; cash = null;
    klant = { id: k.id, naam: k.naam, saldo: Number(k.saldo), token: k.token, offline: !!k.offline };
    bewaarInCache(k.id, klant);
    toonKlant();
    zetStatus(k.offline ? "Gekozen uit het geheugen (offline)." : "Klant gekozen op naam.", "");
  }

  function toonZoekResultaten(lijst, offline) {
    const ul = $("zoekLijst"); ul.innerHTML = "";
    if (!lijst.length) {
      const li = document.createElement("li"); li.className = "leeg";
      li.textContent = offline ? "Niets gevonden in het geheugen (offline)." : "Geen klant gevonden.";
      ul.appendChild(li);
    }
    lijst.forEach(k => {
      const li = document.createElement("li");
      const n = document.createElement("span"); n.textContent = k.naam;
      const s = document.createElement("span"); s.className = "z-saldo"; s.textContent = euro(k.saldo);
      li.append(n, s);
      li.addEventListener("click", () => kiesKlant({ ...k, offline }));
      ul.appendChild(li);
    });
    ul.classList.remove("hidden");
  }

  async function zoekOpNaam(v) {
    const nr = ++zoekNr;
    try {
      const lijst = await rpc("klant_zoeken_naam", { p_zoek: v });
      if (nr === zoekNr) toonZoekResultaten(lijst, false);
    } catch (e) {
      if (!(e instanceof NetwerkFout)) { if (nr === zoekNr) zetStatus(foutTekst(e), "err"); return; }
      // Offline: zoeken in de klanten die al eens op dit toestel gescand werden
      const z = v.toLowerCase(), gezien = new Set(), lijst = [];
      Object.values(cache).forEach(k => {
        if (!gezien.has(k.id) && k.naam.toLowerCase().includes(z)) { gezien.add(k.id); lijst.push(k); }
      });
      lijst.sort((a, b) => a.naam.localeCompare(b.naam));
      if (nr === zoekNr) toonZoekResultaten(lijst.slice(0, 15), true);
    }
  }

  $("codeInput").addEventListener("input", () => {
    clearTimeout(zoekTimer);
    const v = $("codeInput").value.trim();
    if (v.length < 2 || isCode(v)) { zoekNr++; sluitZoekLijst(); return; }
    zoekTimer = setTimeout(() => zoekOpNaam(v), 250);
  });

  $("cashBtn").addEventListener("click", () => {
    if (cash) { cash = null; toonKlant(); zetStatus(""); return; }
    sluitPanelen(); sluitZoekLijst(); koppelVoor = null; klant = null;
    cash = { bedrag: 0, items: 0 };
    toonKlant(); zetStatus("");
  });
  $("cashVolgendeBtn").addEventListener("click", () => {
    cash = { bedrag: 0, items: 0 };
    toonKlant(); zetStatus("");
  });

  $("codeForm").addEventListener("submit", ev => {
    ev.preventDefault();
    const v = $("codeInput").value.trim();
    if (!v) return;
    if (!isCode(v)) { clearTimeout(zoekTimer); zoekOpNaam(v); return; }
    $("codeInput").value = "";
    sluitZoekLijst();
    laatsteScan = { code: null, t: 0 };
    verwerkScan(isNfcCode(v) ? v.toUpperCase() : v, isNfcCode(v) ? "nfc" : "qr");
  });

  // ------------------------------------------------------------------
  // Boeken (via wachtrij)
  // ------------------------------------------------------------------
  function magBoeken() {
    if (cash) { zetStatus("Opladen of een manueel bedrag kan niet bij een cashverkoop. Scan eerst een kaart.", "err"); return false; }
    if (!klant) { zetStatus("Scan eerst een kaart.", "err"); return false; }
    if (!workshop()) { zetStatus("Kies eerst een workshop.", "err"); return false; }
    return true;
  }

  function bevestigTekort(bedrag) {
    if (klant.saldo === null || klant.saldo === undefined) return true;
    const na = Number(klant.saldo) + bedrag;
    if (na >= 0) return true;
    return confirm(`Onvoldoende saldo: ${klant.naam} heeft ${euro(klant.saldo)}. Na deze boeking: ${euro(na)}. Toch boeken?`);
  }

  function zetInWachtrij(item) {
    const q = LS.get(K.queue, []);
    q.push(item);
    LS.set(K.queue, q);
    // Direct tonen (verwacht saldo); de server bevestigt daarna het echte saldo
    if (item.soort !== "cash" && klant && klant.id === item.klantId && klant.saldo !== null && klant.saldo !== undefined) klant.saldo = Math.round((Number(klant.saldo) + item.bedrag) * 100) / 100;
    toonKlant(); toonNet(); toonWachtrij();
    verstuurWachtrij();
  }

  function boekProduct(p) {
    if (cash) {
      if (!workshop()) { zetStatus("Kies eerst een workshop.", "err"); return; }
      const bedrag = Number(p.prijs);
      cash.bedrag = Math.round((cash.bedrag + bedrag) * 100) / 100; cash.items++;
      zetInWachtrij({
        id: uuid(), soort: "cash", klantId: null, klantNaam: "Cash", workshopId,
        label: p.naam, bedrag, tijd: new Date().toISOString(),
        args: { p_product_id: p.id, p_aantal: 1 }
      });
      zetStatus(`💶 ${p.naam} – ${euro(p.prijs)} cash`, "ok");
      return;
    }
    if (!magBoeken()) return;
    const bedrag = -Number(p.prijs);
    if (!bevestigTekort(bedrag)) return;
    zetInWachtrij({
      id: uuid(), soort: "product", klantId: klant.id, klantNaam: klant.naam, workshopId,
      label: p.naam, bedrag, tijd: new Date().toISOString(),
      args: { p_klant_id: klant.id, p_product_id: p.id, p_aantal: 1 }
    });
    zetStatus(`☕ ${p.naam} – ${euro(p.prijs)} voor ${klant.naam}`, "ok");
  }

  function boekBedrag(bedrag, soort, oms) {
    if (!magBoeken()) return false;
    if (!Number.isFinite(bedrag) || bedrag === 0 || Math.abs(bedrag) > 500) { zetStatus("Ongeldig bedrag (max. €500).", "err"); return false; }
    if (soort === "manueel" && (oms || "").trim().length < 3) { zetStatus("Vul een omschrijving in (min. 3 tekens).", "err"); return false; }
    if (bedrag < 0 && !bevestigTekort(bedrag)) return false;
    zetInWachtrij({
      id: uuid(), soort, klantId: klant.id, klantNaam: klant.naam, workshopId,
      label: soort === "opladen" ? "Opladen" : oms, bedrag, tijd: new Date().toISOString(),
      args: { p_klant_id: klant.id, p_workshop_id: workshopId, p_bedrag: bedrag, p_soort: soort, p_omschrijving: oms || "" }
    });
    zetStatus(`${bedrag > 0 ? "➕" : "➖"} ${euro(Math.abs(bedrag))} ${bedrag > 0 ? "opgeladen" : "afgeboekt"} voor ${klant.naam}`, "ok");
    return true;
  }

  document.querySelectorAll("[data-oplaad]").forEach(b =>
    b.addEventListener("click", () => boekBedrag(Number(b.dataset.oplaad), "opladen", "Opladen")));

  $("manOpBtn").addEventListener("click", () => {
    const v = parseBedrag($("manBedrag").value);
    if (!(v > 0)) { zetStatus("Vul een positief bedrag in.", "err"); return; }
    const oms = $("manOms").value.trim();
    if (boekBedrag(v, "opladen", oms || "Opladen")) { $("manBedrag").value = ""; $("manOms").value = ""; }
  });
  $("manAfBtn").addEventListener("click", () => {
    const v = parseBedrag($("manBedrag").value);
    if (!(v > 0)) { zetStatus("Vul een positief bedrag in.", "err"); return; }
    if (boekBedrag(-v, "manueel", $("manOms").value.trim())) { $("manBedrag").value = ""; $("manOms").value = ""; }
  });

  let bezigMetVersturen = false;
  async function verstuurWachtrij() {
    if (bezigMetVersturen) return;
    bezigMetVersturen = true;
    let gelukt = 0;
    try {
      while (true) {
        const q = LS.get(K.queue, []);
        if (!q.length) break;
        const item = q[0];
        try {
          const fn = item.soort === "product" ? "boek_product" : item.soort === "cash" ? "boek_cash" : "boek_bedrag";
          const r = await rpc(fn, { p_client_id: item.id, ...item.args });
          laatstOnline = true;
          verwijderUitWachtrij(item.id);
          gelukt++;
          if (r && r.klant) {
            Object.keys(cache).forEach(c => { if (cache[c].id === r.klant.id) cache[c].saldo = Number(r.klant.saldo); });
            LS.set(K.cache, cache);
            const nogWachtend = LS.get(K.queue, []).some(i => i.klantId === r.klant.id);
            if (klant && klant.id === r.klant.id && !nogWachtend) {
              klant = { ...r.klant }; toonKlant();
            }
          }
        } catch (e) {
          if (e instanceof NetwerkFout) { laatstOnline = false; break; }
          if (e.authFout) { toonLogin(); break; }
          // Server weigert deze boeking: uit de wachtrij halen en duidelijk melden
          verwijderUitWachtrij(item.id);
          alert(`Boeking geweigerd: ${item.label} (${euro(item.bedrag)}) voor ${item.klantNaam}.\nReden: ${foutTekst(e)}`);
          if (klant && klant.id === item.klantId) herlaadKlant();
        }
      }
    } finally {
      bezigMetVersturen = false;
      toonNet(); toonWachtrij(); toonKlant();
      if (gelukt) laadShift();
    }
  }
  function verwijderUitWachtrij(id) { LS.set(K.queue, LS.get(K.queue, []).filter(i => i.id !== id)); }
  setInterval(verstuurWachtrij, 15000);
  $("queueRetryBtn").addEventListener("click", verstuurWachtrij);

  async function herlaadKlant() {
    if (!klant) return;
    try {
      const r = await rpc("kaart_zoeken", { p_code: klant.id });
      if (r.gevonden) { klant = r.klant; toonKlant(); }
    } catch (e) { /* stil */ }
  }

  function toonWachtrij() {
    const q = LS.get(K.queue, []);
    $("queueCard").classList.toggle("hidden", q.length === 0);
    const ul = $("queueList"); ul.innerHTML = "";
    q.forEach(i => {
      const li = document.createElement("li");
      const t = new Date(i.tijd).toLocaleTimeString("nl-BE", { hour: "2-digit", minute: "2-digit" });
      li.textContent = `${t} · ${i.klantNaam} · ${i.label} · ${euro(i.bedrag)}`;
      ul.appendChild(li);
    });
  }

  // ------------------------------------------------------------------
  // Shiftoverzicht
  // ------------------------------------------------------------------
  async function laadShift() {
    if (!workshopId) return;
    const body = $("shiftBody");
    try {
      const s = await rpc("shift_overzicht", { p_workshop_id: workshopId });
      body.innerHTML = "";
      let aantal = 0;
      s.producten.forEach(p => {
        const tr = document.createElement("tr");
        [p.omschrijving, p.aantal_cash ? `${p.aantal} (${p.aantal_cash} cash)` : p.aantal, euro(p.omzet)].forEach(v => { const td = document.createElement("td"); td.textContent = v; tr.appendChild(td); });
        body.appendChild(tr);
        aantal += p.aantal;
      });
      if (!s.producten.length) body.innerHTML = '<tr><td colspan="3" style="color:#9ca3af">Nog niets verkocht vandaag.</td></tr>';
      $("shiftTotaal").textContent = `${aantal} items · ${euro(s.totaal_producten)}`;
      const extra = [];
      if (Number(s.totaal_cash)) extra.push(`Waarvan cash: ${euro(s.totaal_cash)} (${s.aantal_cash} items) · met kaart: ${euro(s.totaal_kaart)}`);
      if (Number(s.totaal_opgeladen)) extra.push(`Opgeladen vandaag: ${euro(s.totaal_opgeladen)}`);
      if (s.manueel.length) extra.push(`Manuele boekingen: ${s.manueel.map(m => `${m.omschrijving} (${euro(m.bedrag)})`).join(", ")}`);
      const wacht = LS.get(K.queue, []).filter(i => i.workshopId === workshopId).length;
      if (wacht) extra.push(`${wacht} boeking(en) nog niet verstuurd – nog niet meegeteld.`);
      $("shiftExtra").textContent = extra.join(" · ");
    } catch (e) {
      $("shiftExtra").textContent = e instanceof NetwerkFout ? "Verkoopteller niet beschikbaar zonder verbinding." : foutTekst(e);
    }
  }
  $("shiftRefreshBtn").addEventListener("click", laadShift);

  // ------------------------------------------------------------------
  // Camera (QR)
  // ------------------------------------------------------------------
  const video = $("video");
  const canvas = document.createElement("canvas");
  const c2d = canvas.getContext("2d", { willReadFrequently: true });
  let stream = null, scannen = false, facing = LS.get(K.facing, "environment");

  async function startCamera() {
    stopCamera();
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 960 } } });
      video.srcObject = stream;
      await video.play();
      $("cameraBox").classList.remove("hidden");
      $("cameraBox").classList.toggle("mirror", facing === "user");
      $("switchCamBtn").classList.remove("hidden");
      $("cameraBtn").textContent = "📷 Camera uit";
      scannen = true; LS.set(K.camera, true);
      scanLus();
    } catch (e) {
      zetStatus(e.name === "NotAllowedError" ? "Geen toegang tot de camera. Sta dit toe in de instellingen van de browser." : "Camera kon niet starten: " + e.message, "err");
      LS.set(K.camera, false);
    }
  }
  function stopCamera() {
    scannen = false;
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null;
    $("cameraBox").classList.add("hidden");
    $("switchCamBtn").classList.add("hidden");
    $("cameraBtn").textContent = "📷 Camera aan";
  }
  function scanLus() {
    if (!scannen) return;
    if (video.readyState >= 2 && video.videoWidth) {
      const schaal = Math.min(1, 640 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * schaal);
      canvas.height = Math.round(video.videoHeight * schaal);
      c2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      const img = c2d.getImageData(0, 0, canvas.width, canvas.height);
      const code = window.jsQR && jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
      if (code && code.data) verwerkScan(code.data, "qr");
    }
    setTimeout(() => requestAnimationFrame(scanLus), 120);
  }
  $("cameraBtn").addEventListener("click", () => {
    ontgrendelGeluid();
    if (stream) { stopCamera(); LS.set(K.camera, false); } else startCamera();
  });
  $("switchCamBtn").addEventListener("click", () => {
    facing = facing === "environment" ? "user" : "environment";
    LS.set(K.facing, facing);
    startCamera();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopCamera();
    else if (LS.get(K.camera, false) && !$("mainScreen").classList.contains("hidden")) startCamera();
  });

  let audioCtx = null;
  function ontgrendelGeluid() { try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch (e) {} }
  function piep() {
    try {
      if (!audioCtx) return;
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = 1200; g.gain.value = 0.12; o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + 0.08);
    } catch (e) {}
  }
  function flits() { const f = $("camFrame"); f.classList.add("hit"); setTimeout(() => f.classList.remove("hit"), 350); }
  document.addEventListener("click", ontgrendelGeluid, { once: true });

  // ------------------------------------------------------------------
  // NFC-lezer (alleen als de kassa via de nfc-helper op de laptop draait)
  // ------------------------------------------------------------------
  let nfcActief = false;
  function startNfc() {
    if (!["localhost", "127.0.0.1"].includes(location.hostname) || !window.EventSource) return;
    const el = $("nfcStatus");
    el.classList.remove("hidden");
    const es = new EventSource("/nfc/events");
    es.addEventListener("status", e => {
      const s = JSON.parse(e.data);
      nfcActief = !!s.lezer;
      el.textContent = s.lezer ? "📶 NFC-lezer" : "NFC-lezer niet gevonden";
      el.className = "pill " + (s.lezer ? "ok" : "bad");
      toonNieuwInfo();
    });
    es.addEventListener("kaart", e => {
      const { uid } = JSON.parse(e.data);
      laatsteScan = { code: null, t: 0 };   // kaart opnieuw opleggen = opnieuw lezen
      verwerkScan(uid, "nfc");
    });
    es.onerror = () => { nfcActief = false; el.textContent = "NFC-helper niet bereikbaar"; el.className = "pill bad"; };
  }

  // ------------------------------------------------------------------
  // Fouten
  // ------------------------------------------------------------------
  function foutTekst(e) {
    if (e instanceof NetwerkFout) return "Geen verbinding met de server.";
    return e.message || "Onbekende fout.";
  }

  // ------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------
  let gestart = false;
  async function startKassa() {
    try {
      const ok = await laadContext();
      if (!ok) return;
    } catch (e) {
      $("loginScreen").classList.remove("hidden");
      $("loginStatus").textContent = e.message; $("loginStatus").className = "msg err";
      return;
    }
    $("loginScreen").classList.add("hidden");
    $("mainScreen").classList.remove("hidden");
    $("accountNaam").textContent = "Ingelogd als " + ctx.naam;
    $("beheerLink").classList.toggle("hidden", !ctx.is_admin);
    $("beheerSep").classList.toggle("hidden", !ctx.is_admin);
    vulWorkshops();
    toonProducten();
    toonKlant(); toonWachtrij(); toonNet();
    if (!gestart) {
      gestart = true;
      startNfc();
      if (LS.get(K.camera, false)) startCamera();
    }
    verstuurWachtrij();
    laadShift();
  }

  sb.auth.onAuthStateChange((event) => {
    if (event === "SIGNED_OUT") toonLogin();
  });

  (async () => {
    const { data } = await sb.auth.getSession();
    if (data && data.session) startKassa(); else toonLogin();
  })();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
})();
