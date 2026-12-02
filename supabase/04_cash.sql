-- =====================================================================
--  Drankkaart – cashverkoop (zonder kaart)
--  Voer uit na 01 en 03.
--  Een cashverkoop is een transactie zonder klant (klant_id leeg, soort 'cash').
--  Bedrag = ontvangen geld (positief). Prijs komt uit de database.
-- =====================================================================

alter table public.transacties alter column klant_id drop not null;
alter table public.transacties alter column nieuw_saldo drop not null;
alter table public.transacties drop constraint transacties_soort_check;
alter table public.transacties add constraint transacties_soort_check
  check (soort in ('product', 'opladen', 'manueel', 'import', 'cash'));
alter table public.transacties add constraint transacties_cash_check
  check ((soort = 'cash' and klant_id is null) or (soort <> 'cash' and klant_id is not null and nieuw_saldo is not null));

-- ---------------------------------------------------------------------
-- Cash verkopen
-- ---------------------------------------------------------------------
create function public.boek_cash(p_client_id uuid, p_product_id bigint, p_aantal int default 1)
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  acc  public.accounts := public._account();
  prod public.producten;
  b    public.transacties;
begin
  if p_client_id is null then raise exception 'GEEN_CLIENT_ID'; end if;
  if p_aantal is null or p_aantal < 1 or p_aantal > 20 then raise exception 'ONGELDIG_AANTAL'; end if;

  select * into b from public.transacties where client_id = p_client_id;
  if found then return json_build_object('ok', true, 'dubbel', true, 'bedrag', b.bedrag); end if;

  select * into prod from public.producten where id = p_product_id and actief;
  if not found then raise exception 'PRODUCT_NIET_GEVONDEN'; end if;
  if not public._mag_workshop(acc, prod.workshop_id) then raise exception 'GEEN_TOEGANG' using errcode = '42501'; end if;

  insert into public.transacties
    (client_id, klant_id, workshop_id, product_id, soort, omschrijving, aantal, bedrag, nieuw_saldo, door, door_naam)
  values
    (p_client_id, null, prod.workshop_id, prod.id, 'cash', prod.naam, p_aantal, prod.prijs * p_aantal, null, acc.user_id, acc.naam);

  return json_build_object('ok', true, 'dubbel', false, 'bedrag', prod.prijs * p_aantal);
end $$;

-- ---------------------------------------------------------------------
-- Shiftoverzicht: verkopen met kaart én cash
-- ---------------------------------------------------------------------
create or replace function public.shift_overzicht(p_workshop_id text, p_datum date default null)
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

  return (
    with t as (
      select * from public.transacties
      where workshop_id = p_workshop_id and datum_tijd >= van and datum_tijd < tot
    )
    select json_build_object(
      'workshop', p_workshop_id,
      'datum', dag,
      'producten', coalesce((
        select json_agg(r order by r.aantal desc, r.omschrijving) from (
          select omschrijving,
                 sum(aantal)::int as aantal,
                 sum(abs(bedrag)) as omzet,
                 coalesce(sum(aantal) filter (where soort = 'cash'), 0)::int as aantal_cash
          from t where soort in ('product', 'cash')
          group by omschrijving) r), '[]'::json),
      'totaal_producten', (select coalesce(sum(abs(bedrag)), 0) from t where soort in ('product', 'cash')),
      'totaal_kaart',     (select coalesce(sum(-bedrag), 0) from t where soort = 'product'),
      'totaal_cash',      (select coalesce(sum(bedrag), 0) from t where soort = 'cash'),
      'aantal_cash',      (select coalesce(sum(aantal), 0)::int from t where soort = 'cash'),
      'totaal_opgeladen', (select coalesce(sum(bedrag), 0) from t where soort = 'opladen'),
      'manueel', coalesce((
        select json_agg(json_build_object('omschrijving', omschrijving, 'bedrag', bedrag, 'tijd', datum_tijd) order by datum_tijd)
        from t where soort = 'manueel'), '[]'::json)
    )
  );
end $$;

-- ---------------------------------------------------------------------
-- Export: cashverkopen hebben geen klant
-- ---------------------------------------------------------------------
create or replace function public.transacties_export(p_van date, p_tot date, p_workshop_id text default null)
returns json
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  acc public.accounts := public._admin();
  van timestamptz := (p_van::timestamp) at time zone 'Europe/Brussels';
  tot timestamptz := ((p_tot + 1)::timestamp) at time zone 'Europe/Brussels';
begin
  return coalesce((
    select json_agg(r order by r.datum_tijd) from (
      select t.datum_tijd, coalesce(t.klant_id, '') as klant_id, coalesce(k.naam, 'Cash') as klant,
             coalesce(w.naam, t.door_naam) as workshop, t.soort,
             t.omschrijving, t.aantal, t.bedrag, t.nieuw_saldo, t.door_naam
      from public.transacties t
      left join public.klanten k on k.id = t.klant_id
      left join public.workshops w on w.id = t.workshop_id
      where t.datum_tijd >= van and t.datum_tijd < tot
        and (p_workshop_id is null or t.workshop_id = p_workshop_id)
      order by t.datum_tijd
      limit 50000) r), '[]'::json);
end $$;

revoke execute on function public.boek_cash(uuid, bigint, int) from public, anon;
grant execute on function public.boek_cash(uuid, bigint, int) to authenticated;
