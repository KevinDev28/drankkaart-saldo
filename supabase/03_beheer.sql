-- =====================================================================
--  Drankkaart – beheerfuncties (alleen voor accounts met is_admin)
--  Voer uit na 01_database.sql.
-- =====================================================================

create function public._admin()
returns public.accounts
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare acc public.accounts := public._account();
begin
  if not acc.is_admin then raise exception 'GEEN_TOEGANG' using errcode = '42501'; end if;
  return acc;
end $$;

-- ---------------------------------------------------------------------
-- Overzicht: alle workshops met alle producten (ook inactieve)
-- ---------------------------------------------------------------------
create function public.beheer_data()
returns json
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare acc public.accounts := public._admin();
begin
  return json_build_object(
    'workshops', coalesce((
      select json_agg(json_build_object(
        'id', w.id, 'naam', w.naam, 'actief', w.actief, 'volgorde', w.volgorde,
        'producten', coalesce((
          select json_agg(json_build_object('id', p.id, 'naam', p.naam, 'emoji', p.emoji, 'prijs', p.prijs,
                                            'vaak', p.vaak, 'actief', p.actief, 'volgorde', p.volgorde)
                          order by p.volgorde, p.naam)
          from public.producten p where p.workshop_id = w.id), '[]'::json))
        order by w.volgorde, w.naam)
      from public.workshops w), '[]'::json),
    'aantal_klanten', (select count(*) from public.klanten where actief),
    'totaal_saldo', (select coalesce(sum(saldo), 0) from public.klanten where actief)
  );
end $$;

-- ---------------------------------------------------------------------
-- Product toevoegen of wijzigen
--   p_id null = nieuw product
--   p_ook_in  = andere workshops waar dezelfde wijziging moet gebeuren
--               (product met dezelfde naam; bestaat het daar niet, dan wordt het toegevoegd)
-- ---------------------------------------------------------------------
create function public.product_opslaan(
  p_id bigint, p_workshop_id text, p_naam text, p_emoji text, p_prijs numeric,
  p_vaak boolean, p_actief boolean, p_ook_in text[] default '{}')
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  acc    public.accounts := public._admin();
  v_naam text := trim(coalesce(p_naam, ''));
  v_emoji text := left(trim(coalesce(p_emoji, '')), 8);
  v_prijs numeric(8,2) := round(p_prijs, 2);
  oud    public.producten;
  w      text;
  aantal int := 0;
begin
  if v_naam = '' or length(v_naam) > 80 then raise exception 'ONGELDIGE_NAAM'; end if;
  if v_prijs is null or v_prijs < 0 or v_prijs > 1000 then raise exception 'ONGELDIGE_PRIJS'; end if;
  if not exists (select 1 from public.workshops where id = p_workshop_id) then raise exception 'WORKSHOP_NIET_GEVONDEN'; end if;

  begin
    if p_id is null then
      insert into public.producten (workshop_id, naam, emoji, prijs, vaak, actief, volgorde)
      values (p_workshop_id, v_naam, v_emoji, v_prijs, coalesce(p_vaak, true), coalesce(p_actief, true),
              (select coalesce(max(volgorde), 0) + 1 from public.producten where workshop_id = p_workshop_id));
      oud.naam := v_naam;
    else
      select * into oud from public.producten where id = p_id and workshop_id = p_workshop_id;
      if not found then raise exception 'PRODUCT_NIET_GEVONDEN'; end if;
      update public.producten
         set naam = v_naam, emoji = v_emoji, prijs = v_prijs,
             vaak = coalesce(p_vaak, vaak), actief = coalesce(p_actief, actief)
       where id = p_id;
    end if;

    foreach w in array coalesce(p_ook_in, '{}') loop
      continue when w = p_workshop_id or not exists (select 1 from public.workshops where id = w);
      update public.producten
         set naam = v_naam, emoji = v_emoji, prijs = v_prijs,
             vaak = coalesce(p_vaak, vaak), actief = coalesce(p_actief, actief)
       where workshop_id = w and naam = oud.naam;
      if not found then
        insert into public.producten (workshop_id, naam, emoji, prijs, vaak, actief, volgorde)
        values (w, v_naam, v_emoji, v_prijs, coalesce(p_vaak, true), coalesce(p_actief, true),
                (select coalesce(max(volgorde), 0) + 1 from public.producten where workshop_id = w));
      end if;
      aantal := aantal + 1;
    end loop;
  exception when unique_violation then
    raise exception 'PRODUCT_BESTAAT_AL';
  end;

  return json_build_object('ok', true, 'ook_aangepast', aantal);
end $$;

-- Volgorde van de knoppen (lijst van product-id's in de gewenste volgorde)
create function public.product_volgorde(p_workshop_id text, p_ids bigint[])
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare acc public.accounts := public._admin();
begin
  update public.producten p set volgorde = x.nr
  from unnest(p_ids) with ordinality as x(id, nr)
  where p.id = x.id and p.workshop_id = p_workshop_id;
  return json_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------
-- Workshop toevoegen of wijzigen (bij nieuw: producten kopiëren van een andere)
-- ---------------------------------------------------------------------
create function public.workshop_opslaan(p_id text, p_naam text, p_actief boolean default true, p_kopie_van text default null)
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  acc    public.accounts := public._admin();
  v_naam text := trim(coalesce(p_naam, ''));
  v_id   text;
  basis  text;
  n      int := 1;
begin
  if v_naam = '' or length(v_naam) > 60 then raise exception 'ONGELDIGE_NAAM'; end if;

  if p_id is null then
    basis := trim(both '-' from regexp_replace(lower(translate(lower(v_naam),
               'àáâäãåèéêëìíîïòóôöõùúûüçñÀÁÂÄÃÅÈÉÊËÌÍÎÏÒÓÔÖÕÙÚÛÜÇÑ',
               'aaaaaaeeeeiiiiooooouuuucnaaaaaaeeeeiiiiooooouuuucn')), '[^a-z0-9]+', '-', 'g'));
    if basis = '' then basis := 'workshop'; end if;
    v_id := basis;
    while exists (select 1 from public.workshops where id = v_id) loop
      n := n + 1; v_id := basis || '-' || n;
    end loop;

    insert into public.workshops (id, naam, actief, volgorde)
    values (v_id, v_naam, coalesce(p_actief, true), (select coalesce(max(volgorde), 0) + 1 from public.workshops));

    if p_kopie_van is not null then
      insert into public.producten (workshop_id, naam, emoji, prijs, volgorde, vaak, actief)
      select v_id, naam, emoji, prijs, volgorde, vaak, actief from public.producten where workshop_id = p_kopie_van;
    end if;
  else
    update public.workshops set naam = v_naam, actief = coalesce(p_actief, actief) where id = p_id;
    if not found then raise exception 'WORKSHOP_NIET_GEVONDEN'; end if;
    v_id := p_id;
  end if;

  return json_build_object('ok', true, 'id', v_id);
end $$;

-- ---------------------------------------------------------------------
-- Klanten
-- ---------------------------------------------------------------------
create function public.klanten_lijst()
returns json
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare acc public.accounts := public._admin();
begin
  return coalesce((
    select json_agg(json_build_object(
      'id', k.id, 'naam', k.naam, 'saldo', k.saldo, 'actief', k.actief, 'token', k.token,
      'aantal_codes', (select count(*) from public.kaart_codes c where c.klant_id = k.id),
      'laatst', (select max(datum_tijd) from public.transacties t where t.klant_id = k.id))
      order by k.naam)
    from public.klanten k), '[]'::json);
end $$;

create function public.klant_detail(p_id text)
returns json
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  acc public.accounts := public._admin();
  k   public.klanten;
begin
  select * into k from public.klanten where id = p_id;
  if not found then raise exception 'KAART_NIET_GEVONDEN'; end if;
  return json_build_object(
    'klant', json_build_object('id', k.id, 'naam', k.naam, 'saldo', k.saldo, 'actief', k.actief,
                               'token', k.token, 'created_at', k.created_at),
    'codes', coalesce((select json_agg(json_build_object('code', c.code, 'soort', c.soort, 'sinds', c.created_at) order by c.created_at)
                       from public.kaart_codes c where c.klant_id = k.id), '[]'::json),
    'transacties', coalesce((
      select json_agg(r order by r.datum_tijd desc) from (
        select t.datum_tijd, t.soort, t.omschrijving, t.aantal, t.bedrag, t.nieuw_saldo,
               coalesce(w.naam, t.door_naam) as waar
        from public.transacties t left join public.workshops w on w.id = t.workshop_id
        where t.klant_id = k.id order by t.datum_tijd desc limit 100) r), '[]'::json)
  );
end $$;

create function public.klant_wijzigen(p_id text, p_naam text, p_actief boolean)
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  acc    public.accounts := public._admin();
  v_naam text := trim(coalesce(p_naam, ''));
begin
  if v_naam = '' or length(v_naam) > 100 then raise exception 'ONGELDIGE_NAAM'; end if;
  update public.klanten set naam = v_naam, actief = coalesce(p_actief, actief) where id = p_id;
  if not found then raise exception 'KAART_NIET_GEVONDEN'; end if;
  return json_build_object('ok', true);
end $$;

-- Kaart verloren: code losmaken van de klant (de klant blijft bestaan, vindbaar op naam)
create function public.code_ontkoppelen(p_code text)
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare acc public.accounts := public._admin();
begin
  delete from public.kaart_codes where code = p_code;
  if not found then raise exception 'CODE_NIET_GEVONDEN'; end if;
  return json_build_object('ok', true);
end $$;

-- Saldolink uitgelekt: nieuw token (de oude link werkt dan niet meer)
create function public.token_vernieuwen(p_id text)
returns json
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare acc public.accounts := public._admin();
begin
  update public.klanten set token = public._maak_token(10) where id = p_id;
  if not found then raise exception 'KAART_NIET_GEVONDEN'; end if;
  return json_build_object('ok', true, 'klant', public._klant_json(p_id));
end $$;

-- ---------------------------------------------------------------------
-- Export van transacties (periode in Belgische tijd, tot en met p_tot)
-- ---------------------------------------------------------------------
create function public.transacties_export(p_van date, p_tot date, p_workshop_id text default null)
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
      select t.datum_tijd, t.klant_id, k.naam as klant, coalesce(w.naam, t.door_naam) as workshop, t.soort,
             t.omschrijving, t.aantal, t.bedrag, t.nieuw_saldo, t.door_naam
      from public.transacties t
      join public.klanten k on k.id = t.klant_id
      left join public.workshops w on w.id = t.workshop_id
      where t.datum_tijd >= van and t.datum_tijd < tot
        and (p_workshop_id is null or t.workshop_id = p_workshop_id)
      order by t.datum_tijd
      limit 50000) r), '[]'::json);
end $$;

-- ---------------------------------------------------------------------
-- Rechten
-- ---------------------------------------------------------------------
revoke execute on function public._admin() from public, anon, authenticated;
revoke execute on function public.beheer_data(), public.product_opslaan(bigint, text, text, text, numeric, boolean, boolean, text[]),
  public.product_volgorde(text, bigint[]), public.workshop_opslaan(text, text, boolean, text),
  public.klanten_lijst(), public.klant_detail(text), public.klant_wijzigen(text, text, boolean),
  public.code_ontkoppelen(text), public.token_vernieuwen(text), public.transacties_export(date, date, text)
  from public, anon;
grant execute on function public.beheer_data(), public.product_opslaan(bigint, text, text, text, numeric, boolean, boolean, text[]),
  public.product_volgorde(text, bigint[]), public.workshop_opslaan(text, text, boolean, text),
  public.klanten_lijst(), public.klant_detail(text), public.klant_wijzigen(text, text, boolean),
  public.code_ontkoppelen(text), public.token_vernieuwen(text), public.transacties_export(date, date, text)
  to authenticated;
