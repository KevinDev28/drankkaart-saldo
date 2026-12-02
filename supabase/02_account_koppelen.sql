-- =====================================================================
--  Jouw login koppelen aan de kassa
--  1. Maak eerst in Supabase → Authentication → Users een gebruiker aan
--     ("Add user" → "Create new user") met jouw e-mail en een sterk wachtwoord.
--  2. Vervang hieronder het e-mailadres en voer dit script uit.
-- =====================================================================

insert into public.accounts (user_id, naam, is_admin)
select id, 'Kevin', true
from auth.users
where email = 'JOUW-EMAIL@VOORBEELD.BE';

-- Controle: dit moet 1 rij tonen
select a.naam, a.is_admin, u.email
from public.accounts a join auth.users u on u.id = a.user_id;


-- ---------------------------------------------------------------------
--  (Voor later) een account dat maar bij één workshop mag, bv. een hulp:
--
--  insert into public.accounts (user_id, naam, is_admin)
--  select id, 'Naam hulp', false from auth.users where email = 'hulp@voorbeeld.be';
--
--  insert into public.account_workshops (user_id, workshop_id)
--  select id, 'aalter' from auth.users where email = 'hulp@voorbeeld.be';
-- ---------------------------------------------------------------------
