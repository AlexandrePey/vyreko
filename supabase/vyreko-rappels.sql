-- =====================================================================
-- VYREKO : rappels de séance (notifications)
-- À coller tel quel dans Supabase > SQL Editor, puis « Run ».
-- On peut le relancer sans risque : il ne crée rien en double.
-- =====================================================================

-- 1. Les deux extensions nécessaires : la planification et les appels web
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- 2. Un abonnement par appareil (téléphone, PC) qui a activé les rappels
create table if not exists public.rappels (
  endpoint   text primary key,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  p256dh     text not null,
  auth       text not null,
  tz         text not null default 'Europe/Paris',
  planning   jsonb not null default '[]'::jsonb,   -- [{"d":"2026-12-02","m":1080,"t":"titre","b":"texte","u":"#aujourdhui"}]
  envoyes    text[] not null default '{}',         -- rappels déjà envoyés ("2026-12-02@1080")
  updated_at timestamptz not null default now()
);

alter table public.rappels enable row level security;
drop policy if exists "rappels : lire les siens" on public.rappels;
drop policy if exists "rappels : créer les siens" on public.rappels;
drop policy if exists "rappels : modifier les siens" on public.rappels;
drop policy if exists "rappels : supprimer les siens" on public.rappels;
create policy "rappels : lire les siens" on public.rappels for select to authenticated using (user_id = auth.uid());
create policy "rappels : créer les siens" on public.rappels for insert to authenticated with check (user_id = auth.uid());
create policy "rappels : modifier les siens" on public.rappels for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "rappels : supprimer les siens" on public.rappels for delete to authenticated using (user_id = auth.uid());
grant select, insert, update, delete on public.rappels to authenticated;

-- 3. Le jeton secret partagé avec la fonction d'envoi (rangé dans le coffre-fort de Supabase)
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'vyreko_cron_token') then
    perform vault.create_secret('__CRON_TOKEN__', 'vyreko_cron_token');
  end if;
end $$;

-- 4. L'heure locale d'un abonné (un fuseau horaire invalide ne bloque pas les autres)
create or replace function public.vyreko_heure_locale(p_tz text)
returns timestamp
language plpgsql
stable
as $$
begin
  return now() at time zone p_tz;
exception when others then
  return null;
end $$;

-- 5. Toutes les 5 minutes : repère les rappels dont l'heure est arrivée et les confie à la fonction d'envoi
create or replace function public.vyreko_envoyer_rappels()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  msgs jsonb;
  nb integer;
begin
  with brut as (
    select r.endpoint, r.p256dh, r.auth, r.envoyes, e, l.t as loc,
           case when (e->>'m') ~ '^[0-9]{1,4}$' then (e->>'m')::int end as m
    from public.rappels r
    cross join lateral (select public.vyreko_heure_locale(r.tz) as t) l
    cross join lateral jsonb_array_elements(case when jsonb_typeof(r.planning) = 'array' then r.planning else '[]'::jsonb end) e
    where l.t is not null and jsonb_typeof(e) = 'object'
  ),
  dus as (
    select b.endpoint, b.p256dh, b.auth, b.e, (b.e->>'d') || '@' || b.m as cle
    from brut b
    where b.m is not null
      and b.e->>'d' = to_char(b.loc, 'YYYY-MM-DD')
      and (extract(hour from b.loc) * 60 + extract(minute from b.loc)) between b.m and b.m + 59
      and not (((b.e->>'d') || '@' || b.m) = any (b.envoyes))
  ),
  maj as (
    update public.rappels r
    set envoyes = (select coalesce(array_agg(x order by x), '{}') from (
                     select x from unnest(r.envoyes || c.cles) x
                     where left(x, 10) >= to_char(now() - interval '10 days', 'YYYY-MM-DD')
                   ) t)
    from (select endpoint, array_agg(cle) cles from dus group by endpoint) c
    where r.endpoint = c.endpoint
    returning r.endpoint
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'endpoint', d.endpoint, 'p256dh', d.p256dh, 'auth', d.auth,
           'title', left(d.e->>'t', 120), 'body', left(d.e->>'b', 300),
           'url', coalesce(d.e->>'u', '#aujourdhui'))), '[]'::jsonb),
         count(*)
  into msgs, nb
  from dus d
  where d.endpoint in (select endpoint from maj);

  if nb > 0 then
    perform net.http_post(
      url := 'https://qvxlvogetnffblofdkbx.supabase.co/functions/v1/rappels',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-vyreko-token', (select decrypted_secret from vault.decrypted_secrets where name = 'vyreko_cron_token')),
      body := jsonb_build_object('messages', msgs),
      timeout_milliseconds := 15000);
  end if;
  return nb;
end $$;

revoke all on function public.vyreko_envoyer_rappels() from public, anon, authenticated;

-- 6. La planification : toutes les 5 minutes, et un ménage hebdomadaire de l'historique des tâches
select cron.schedule('vyreko-rappels', '*/5 * * * *', $$select public.vyreko_envoyer_rappels()$$);
select cron.schedule('vyreko-menage-cron', '17 4 * * 1', $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$);
