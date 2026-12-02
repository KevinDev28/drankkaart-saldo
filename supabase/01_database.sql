-- =====================================================================
--  Drankkaart – database voor Supabase
--  Plak dit volledige script in Supabase → SQL Editor en klik op "Run".
--
--  Beveiliging in het kort:
--  * Geen enkele tabel is rechtstreeks leesbaar of schrijfbaar via de API.
--  * Alles loopt via de functies hieronder.
--  * Wie niet ingelogd is, kan enkel publiek_saldo() gebruiken
--    (met kaart-ID + token: alleen lezen, nooit boeken).
--  * Boeken kan alleen met een ingelogd account dat in de tabel
--    "accounts" staat. De prijs komt altijd uit de database.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Tabellen
-- ---------------------------------------------------------------------
create table public.workshops (
  id        text primary key,
  naam      text not null,
  volgorde  int  not null default 0,
  actief    boolean not null default true
);

create table public.accounts (
  user_id   uuid primary key references auth.users(id) on delete cascade,
  naam      text not null,
  is_admin  boolean not null default false,   -- admin = toegang tot alle workshops
  actief    boolean not null default true
);

-- Voor latere accounts die maar bij bepaalde workshops mogen
create table public.account_workshops (
  user_id     uuid not null references public.accounts(user_id) on delete cascade,
  workshop_id text not null references public.workshops(id) on delete cascade,
  primary key (user_id, workshop_id)
);

create table public.producten (
  id          bigint generated always as identity primary key,
  workshop_id text not null references public.workshops(id) on delete cascade,
  naam        text not null,
  emoji       text not null default '',
  prijs       numeric(8,2) not null check (prijs >= 0),
  volgorde    int  not null default 0,
  vaak        boolean not null default true,   -- false = in het inklapbare blok
  actief      boolean not null default true,
  unique (workshop_id, naam)
);

create table public.klanten (
  id          text primary key,                -- de code van de kaart (NFC-UID of QR-code)
  naam        text not null,
  token       text not null,                   -- geheim deel van de publieke saldolink
  saldo       numeric(10,2) not null default 0,
  actief      boolean not null default true,
  created_at  timestamptz not null default now()
);

-- Een kaart kan meerdere codes hebben (NFC-chip én QR-sticker)
create table public.kaart_codes (
  code        text primary key,
  klant_id    text not null references public.klanten(id) on delete cascade,
  soort       text not null check (soort in ('nfc', 'qr')),
  created_at  timestamptz not null default now()
);

create table public.transacties (
  id           bigint generated always as identity primary key,
  client_id    uuid unique,                    -- uniek nummer van het toestel: voorkomt dubbele boekingen
  klant_id     text not null references public.klanten(id),
  datum_tijd   timestamptz not null default now(),
  workshop_id  text references public.workshops(id),
  product_id   bigint references public.producten(id),
  soort        text not null check (soort in ('product', 'opladen', 'manueel', 'import')),
  omschrijving text not null default '',
  aantal       int  not null default 1,
  bedrag       numeric(10,2) not null,         -- positief = opladen, negatief = afboeken
  nieuw_saldo  numeric(10,2) not null,
  door         uuid references auth.users(id),
  door_naam    text not null default ''
);

create index transacties_klant_idx    on public.transacties (klant_id, datum_tijd desc);
create index transacties_workshop_idx on public.transacties (workshop_id, datum_tijd);
create index kaart_codes_klant_idx    on public.kaart_codes (klant_id);

-- ---------------------------------------------------------------------
-- Afsluiten: Row Level Security aan, geen policies = geen directe toegang
-- ---------------------------------------------------------------------
alter table public.workshops         enable row level security;
alter table public.accounts          enable row level security;
alter table public.account_workshops enable row level security;
alter table public.producten         enable row level security;
alter table public.klanten           enable row level security;
alter table public.kaart_codes       enable row level security;
alter table public.transacties       enable row level security;

revoke all on public.workshops, public.accounts, public.account_workshops,
              public.producten, public.klanten, public.kaart_codes, public.transacties
  from anon, authenticated;

-- ---------------------------------------------------------------------
-- Hulpfuncties (niet aanroepbaar van buitenaf)
-- ---------------------------------------------------------------------
create function public._account()
returns public.accounts
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare acc public.accounts;
begin
  select * into acc from public.accounts where user_id = auth.uid() and actief;
  if not found then
    raise exception 'GEEN_TOEGANG' using errcode = '42501';
  end if;
  return acc;
end $$;

create function public._mag_workshop(acc public.accounts, p_workshop text)
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (select 1 from public.workshops w where w.id = p_workshop and w.actief)
     and (acc.is_admin or exists (
           select 1 from public.account_workshops aw
           where aw.user_id = acc.user_id and aw.workshop_id = p_workshop));
$$;

create function public._maak_token(lengte int default 10)
returns text
language plpgsql volatile set search_path = public, pg_temp
as $$
declare
  alfabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  b bytea := uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());
  posities int[] := array[0,1,2,3,4,5,9,10,11,12,13,14,15,16,17,18,19,20,21,25,26,27,28,29,30,31];
  r text := '';
begin
  for i in 1..lengte loop
    r := r || substr(alfabet, (get_byte(b, posities[i]) % length(alfabet)) + 1, 1);
  end loop;
  return r;
end $$;

create function public._klant_json(p_id text)
returns json
language sql stable security definer set search_path = public, pg_temp
as $$
  select json_build_object('id', k.id, 'naam', k.naam, 'saldo', k.saldo, 'token', k.token)
  from public.klanten k where k.id = p_id;
$$;

-- ---------------------------------------------------------------------
-- Publiek: saldo opvragen (saldopagina voor klanten)
-- ---------------------------------------------------------------------
create function public.publiek_saldo(p_id text, p_token text)
returns json
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare k public.klanten;
begin
  select * into k from public.klanten where id = p_id and actief;
  if not found or p_token is null or k.token <> p_token then
    return json_build_object('gevonden', false);
  end if;

  return json_build_object(
    'gevonden', true,
    'naam',  k.naam,
    'saldo', k.saldo,
    'transacties', coalesce((
      select json_agg(t order by t.datum_tijd desc) from (
        select datum_tijd, omschrijving, aantal, bedrag, nieuw_saldo
        from public.transacties
        where klant_id = k.id
        order by datum_tijd desc
        limit 10) t), '[]'::json)
  );
end $$;

-- ---------------------------------------------------------------------
-- Kassa: wat mag dit account, en welke producten/prijzen per workshop
-- ---------------------------------------------------------------------
create function public.kassa_context()
returns json
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare acc public.accounts := public._account();
begin
  return json_build_object(
    'naam', acc.naam,
    'is_admin', acc.is_admin,
    'workshops', coalesce((
      select json_agg(json_build_object(
               'id', w.id,
               'naam', w.naam,
               'producten', coalesce((
                 select json_agg(json_build_object(
                          'id', p.id, 'naam', p.naam, 'emoji', p.emoji,
                          'prijs', p.prijs, 'vaak', p.vaak)
                        order by p.volgorde, p.naam)
                 from public.producten p
                 where p.workshop_id = w.id and p.actief), '[]'::json))
             order by w.volgorde, w.naam)
      from public.workshops w
      where public._mag_workshop(acc, w.id)), '[]'::json)
  );
end $$;

-- ---------------------------------------------------------------------
-- Kassa: kaart opzoeken op code (NFC-UID of QR)
-- ---------------------------------------------------------------------
create function public.kaart_zoeken(p_code text)
returns json
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  acc public.accounts := public._account();
  kid text;
begin
  select klant_id into kid from public.kaart_codes where code = trim(p_code);
  if not found then
    return json_build_object('gevonden', false);
  end if;
  return json_build_object('gevonden', true, 'klant', public._klant_json(kid));
end $$;

-- ---------------------------------------------------------------------
-- Kassa: nieuwe kaart registreren
--   p_code / p_soort : de code waarmee de kaart gescand werd
--   p_token          : token uit de QR-sticker (leeg = nieuw token maken)
--   p_extra_code     : optioneel tweede code (bv. NFC-chip naast QR-sticker)
-- ---------------------------------------------------------------------
create function public.kaart_registreren(
  p_naam text, p_code text, p_soort text,
  p_token text default null, p_extra_code text default null, p_extra_soort text default null)
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  acc     public.accounts := public._account();
  v_code  text := trim(coalesce(p_code, ''));
  v_naam  text := trim(coalesce(p_naam, ''));
  v_token text := nullif(trim(coalesce(p_token, '')), '');
begin
  if v_code = '' or length(v_code) > 64 then raise exception 'ONGELDIGE_CODE'; end if;
  if v_naam = '' or length(v_naam) > 100 then raise exception 'ONGELDIGE_NAAM'; end if;
  if p_soort not in ('nfc', 'qr') then raise exception 'ONGELDIGE_SOORT'; end if;
  if v_token is not null and v_token !~ '^[A-Za-z0-9]{8,32}$' then raise exception 'ONGELDIG_TOKEN'; end if;
  if exists (select 1 from public.kaart_codes where code = v_code)
     or exists (select 1 from public.klanten where id = v_code) then
    raise exception 'KAART_BESTAAT_AL';
  end if;

  insert into public.klanten (id, naam, token)
  values (v_code, v_naam, coalesce(v_token, public._maak_token(10)));

  insert into public.kaart_codes (code, klant_id, soort) values (v_code, v_code, p_soort);

  if nullif(trim(coalesce(p_extra_code, '')), '') is not null then
    perform public.kaart_koppelen(v_code, p_extra_code, p_extra_soort);
  end if;

  return json_build_object('ok', true, 'klant', public._klant_json(v_code));
end $$;

-- ---------------------------------------------------------------------
-- Kassa: extra code aan een bestaande klant koppelen
-- ---------------------------------------------------------------------
create function public.kaart_koppelen(p_klant_id text, p_code text, p_soort text)
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  acc    public.accounts := public._account();
  v_code text := trim(coalesce(p_code, ''));
begin
  if v_code = '' or length(v_code) > 64 then raise exception 'ONGELDIGE_CODE'; end if;
  if p_soort not in ('nfc', 'qr') then raise exception 'ONGELDIGE_SOORT'; end if;
  if not exists (select 1 from public.klanten where id = p_klant_id and actief) then
    raise exception 'KAART_NIET_GEVONDEN';
  end if;
  if exists (select 1 from public.kaart_codes where code = v_code) then
    raise exception 'CODE_AL_GEKOPPELD';
  end if;

  insert into public.kaart_codes (code, klant_id, soort) values (v_code, p_klant_id, p_soort);
  return json_build_object('ok', true, 'klant', public._klant_json(p_klant_id));
end $$;

-- ---------------------------------------------------------------------
-- Interne boekfunctie: saldo + transactie in één stap
-- ---------------------------------------------------------------------
create function public._boek(
  acc public.accounts, p_client_id uuid, p_klant_id text, p_workshop text,
  p_product bigint, p_soort text, p_omschrijving text, p_aantal int, p_bedrag numeric)
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  bestaand public.transacties;
  k        public.klanten;
begin
  if p_client_id is null then raise exception 'GEEN_CLIENT_ID'; end if;

  -- Al eens verwerkt (bv. opnieuw verstuurd na wegvallen netwerk)? Dan niets opnieuw doen.
  select * into bestaand from public.transacties where client_id = p_client_id;
  if found then
    return json_build_object('ok', true, 'dubbel', true,
      'klant', public._klant_json(bestaand.klant_id), 'nieuw_saldo', bestaand.nieuw_saldo);
  end if;

  update public.klanten set saldo = saldo + p_bedrag
  where id = p_klant_id and actief
  returning * into k;
  if not found then raise exception 'KAART_NIET_GEVONDEN'; end if;

  insert into public.transacties
    (client_id, klant_id, workshop_id, product_id, soort, omschrijving, aantal, bedrag, nieuw_saldo, door, door_naam)
  values
    (p_client_id, k.id, p_workshop, p_product, p_soort, p_omschrijving, p_aantal, p_bedrag, k.saldo, acc.user_id, acc.naam);

  return json_build_object('ok', true, 'dubbel', false,
    'klant', public._klant_json(k.id), 'nieuw_saldo', k.saldo);
end $$;

-- ---------------------------------------------------------------------
-- Kassa: product verkopen – prijs komt uit de database
-- ---------------------------------------------------------------------
create function public.boek_product(p_client_id uuid, p_klant_id text, p_product_id bigint, p_aantal int default 1)
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  acc  public.accounts := public._account();
  prod public.producten;
begin
  if p_aantal is null or p_aantal < 1 or p_aantal > 20 then raise exception 'ONGELDIG_AANTAL'; end if;

  select * into prod from public.producten where id = p_product_id and actief;
  if not found then raise exception 'PRODUCT_NIET_GEVONDEN'; end if;
  if not public._mag_workshop(acc, prod.workshop_id) then raise exception 'GEEN_TOEGANG' using errcode = '42501'; end if;

  return public._boek(acc, p_client_id, p_klant_id, prod.workshop_id, prod.id, 'product',
                      prod.naam, p_aantal, -(prod.prijs * p_aantal));
end $$;

-- ---------------------------------------------------------------------
-- Kassa: opladen of manueel bedrag
--   opladen : bedrag > 0
--   manueel : bedrag ≠ 0 (negatief = afboeken), omschrijving verplicht
-- ---------------------------------------------------------------------
create function public.boek_bedrag(
  p_client_id uuid, p_klant_id text, p_workshop_id text,
  p_bedrag numeric, p_soort text, p_omschrijving text default '')
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  acc     public.accounts := public._account();
  v_bedrag numeric(10,2) := round(p_bedrag, 2);
  v_oms   text := trim(coalesce(p_omschrijving, ''));
begin
  if not public._mag_workshop(acc, p_workshop_id) then raise exception 'GEEN_TOEGANG' using errcode = '42501'; end if;
  if v_bedrag is null or abs(v_bedrag) > 500 then raise exception 'ONGELDIG_BEDRAG'; end if;

  if p_soort = 'opladen' then
    if v_bedrag <= 0 then raise exception 'ONGELDIG_BEDRAG'; end if;
    if v_oms = '' then v_oms := 'Opladen'; end if;
  elsif p_soort = 'manueel' then
    if v_bedrag = 0 then raise exception 'ONGELDIG_BEDRAG'; end if;
    if length(v_oms) < 3 then raise exception 'OMSCHRIJVING_VERPLICHT'; end if;
  else
    raise exception 'ONGELDIGE_SOORT';
  end if;

  return public._boek(acc, p_client_id, p_klant_id, p_workshop_id, null, p_soort,
                      left(v_oms, 200), 1, v_bedrag);
end $$;

-- ---------------------------------------------------------------------
-- Kassa: shiftoverzicht per workshop per dag (Belgische tijd)
-- ---------------------------------------------------------------------
create function public.shift_overzicht(p_workshop_id text, p_datum date default null)
returns json
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  acc   public.accounts := public._account();
  dag   date := coalesce(p_datum, (now() at time zone 'Europe/Brussels')::date);
  van   timestamptz := (dag::timestamp) at time zone 'Europe/Brussels';
  tot   timestamptz := ((dag + 1)::timestamp) at time zone 'Europe/Brussels';
begin
  if not public._mag_workshop(acc, p_workshop_id) then raise exception 'GEEN_TOEGANG' using errcode = '42501'; end if;

  return json_build_object(
    'workshop', p_workshop_id,
    'datum', dag,
    'producten', coalesce((
      select json_agg(r order by r.aantal desc, r.omschrijving) from (
        select omschrijving, sum(aantal)::int as aantal, sum(-bedrag) as omzet
        from public.transacties
        where workshop_id = p_workshop_id and soort = 'product'
          and datum_tijd >= van and datum_tijd < tot
        group by omschrijving) r), '[]'::json),
    'totaal_producten', (select coalesce(sum(-bedrag), 0) from public.transacties
                         where workshop_id = p_workshop_id and soort = 'product'
                           and datum_tijd >= van and datum_tijd < tot),
    'totaal_opgeladen', (select coalesce(sum(bedrag), 0) from public.transacties
                         where workshop_id = p_workshop_id and soort = 'opladen'
                           and datum_tijd >= van and datum_tijd < tot),
    'manueel', coalesce((
      select json_agg(json_build_object('omschrijving', omschrijving, 'bedrag', bedrag, 'tijd', datum_tijd)
                      order by datum_tijd)
      from public.transacties
      where workshop_id = p_workshop_id and soort = 'manueel'
        and datum_tijd >= van and datum_tijd < tot), '[]'::json)
  );
end $$;

-- ---------------------------------------------------------------------
-- Rechten op functies
-- ---------------------------------------------------------------------
revoke execute on all functions in schema public from public, anon, authenticated;

grant execute on function public.publiek_saldo(text, text)                         to anon, authenticated;
grant execute on function public.kassa_context()                                   to authenticated;
grant execute on function public.kaart_zoeken(text)                                to authenticated;
grant execute on function public.kaart_registreren(text, text, text, text, text, text) to authenticated;
grant execute on function public.kaart_koppelen(text, text, text)                  to authenticated;
grant execute on function public.boek_product(uuid, text, bigint, int)             to authenticated;
grant execute on function public.boek_bedrag(uuid, text, text, numeric, text, text) to authenticated;
grant execute on function public.shift_overzicht(text, date)                       to authenticated;

-- Nieuwe functies in de toekomst niet automatisch openzetten
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Workshops en producten (prijzen overgenomen uit je huidige kassa)
-- ---------------------------------------------------------------------
insert into public.workshops (id, naam, volgorde) values
  ('sint-andries',         'Sint-Andries',          1),
  ('knokke-heist-ochtend', 'Knokke-Heist Ochtend',  2),
  ('knokke-heist-avond',   'Knokke-Heist Avond',    3),
  ('aalter',               'Aalter',                4),
  ('blankenberge',         'Blankenberge',          5);

-- Standaardlijst voor alle workshops behalve Sint-Andries
insert into public.producten (workshop_id, naam, emoji, prijs, volgorde, vaak)
select w.id, p.naam, p.emoji, p.prijs, p.volgorde, true
from public.workshops w
cross join (values
  ('Koffie',               '☕',   2.00, 1),
  ('Deca',                 '☕🟦', 2.00, 2),
  ('Soep',                 '🍲',   2.50, 3),
  ('Cola Zero',            '🥤',   2.00, 4),
  ('Schweppes Agrum Zero', '🍊🥤', 2.00, 5),
  ('Thee',                 '🍵',   2.00, 6),
  ('Water',                '💧',   2.00, 7),
  ('Spuitwater',           '💦',   2.00, 8)
) as p(naam, emoji, prijs, volgorde)
where w.id <> 'sint-andries';

-- Sint-Andries: eigen lijst (eerste 6 groot, de rest in het inklapbare blok)
insert into public.producten (workshop_id, naam, emoji, prijs, volgorde, vaak)
select 'sint-andries', p.naam, p.emoji, p.prijs, p.volgorde, p.volgorde <= 6
from (values
  ('Koffie', '☕', 3.00, 1), ('Thee', '🍵', 3.00, 2), ('Soep', '🍲', 2.50, 3),
  ('Cola Zero', '🥤', 2.60, 4), ('Water Plat', '💧', 2.60, 5), ('Water Spuit', '💦', 2.60, 6),
  ('Renett Appel-Gember', '', 3.50, 7), ('Renett Appel-Rabarber', '', 3.50, 8),
  ('Double Dutch Gember', '', 3.50, 9), ('Double Dutch Tonic', '', 3.50, 10),
  ('Double Dutch Komkommer & Watermeloen', '', 3.50, 11),
  ('Limonade', '', 2.60, 12), ('Ice Tea', '', 2.60, 13),
  ('Appelsap', '', 2.60, 14), ('Appel-Aardbei', '', 2.60, 15), ('Cecemelk', '', 2.60, 16),
  ('Espresso', '', 3.00, 17), ('Cappuccino', '', 3.80, 18), ('Iced Coffee', '', 4.50, 19),
  ('Latte', '', 4.50, 20), ('Latte Speciaal Hazelnoot', '', 4.50, 21), ('Latte Speciaal Speculoos', '', 4.50, 22),
  ('Glas Wit', '', 4.90, 23), ('Glas Rosé', '', 4.90, 24), ('Glas Rood', '', 4.90, 25),
  ('Fles Wit', '', 24.00, 26), ('Fles Rosé', '', 24.00, 27), ('Fles Rood', '', 24.00, 28),
  ('Glas Cava', '', 5.50, 29), ('Fles Cava', '', 26.00, 30),
  ('Glas Orange Wine', '', 5.20, 31), ('Fles Orange Wine', '', 25.00, 32),
  ('Aperol Spritz', '', 10.00, 33), ('Limoncello Spritz', '', 10.00, 34),
  ('Dark & Stormy', '', 10.00, 35), ('Cuba Libre', '', 10.00, 36),
  ('Moscow Mule', '', 10.00, 37), ('Gin Tonic', '', 10.00, 38),
  ('Mocktail Basiel', '', 8.00, 39),
  ('Picon Vin Blanc', '', 8.00, 40), ('Picon Bière', '', 7.00, 41), ('Buvuma Rum', '', 7.00, 42),
  ('Cristal', '', 3.00, 43), ('Affligem', '', 4.90, 44),
  ('Lagonitas Ipa', '', 4.90, 45), ('Desperados', '', 4.90, 46), ('Juicy (Passievrucht, 8%)', '', 4.90, 47),
  ('Surrealist Ipa', '', 5.20, 48), ('Omer', '', 5.20, 49),
  ('Grimbergen Bruin', '', 4.90, 50), ('Vanderginste Oud Bruin', '', 4.00, 51),
  ('Cristal 0,0%', '', 3.20, 52), ('Affligem 0,0%', '', 4.90, 53),
  ('Desperados 0,0%', '', 4.90, 54), ('Ypra 0,3%', '', 4.90, 55)
) as p(naam, emoji, prijs, volgorde);

-- ---------------------------------------------------------------------
-- Kassa: klant zoeken op naam (kaart vergeten)
-- ---------------------------------------------------------------------
create function public.klant_zoeken_naam(p_zoek text)
returns json
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  acc public.accounts := public._account();
  v   text := lower(trim(coalesce(p_zoek, '')));
begin
  if length(v) < 2 then return '[]'::json; end if;
  v := replace(replace(replace(v, '\', '\\'), '%', '\%'), '_', '\_');
  return coalesce((
    select json_agg(json_build_object('id', k.id, 'naam', k.naam, 'saldo', k.saldo, 'token', k.token) order by k.naam)
    from (select * from public.klanten
          where actief and lower(naam) like '%' || v || '%'
          order by (lower(naam) like v || '%') desc, naam
          limit 15) k), '[]'::json);
end $$;

revoke execute on function public.klant_zoeken_naam(text) from public, anon;
grant execute on function public.klant_zoeken_naam(text) to authenticated;
