-- VYREKO : alerte de fin de repos
-- Quand tu coches une série, l'appli enregistre l'heure de fin du repos.
-- Toutes les 3 secondes, la base envoie les alertes arrivées à échéance par la fonction « rappels » déjà en place.
-- Le script peut être relancé sans risque.

-- 1. La table des repos en cours (une ligne par appareil)
create table if not exists public.repos (
  endpoint   text primary key,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  fin        timestamptz not null,
  titre      text not null default 'Repos terminé',
  corps      text not null default '',
  created_at timestamptz not null default now()
);

-- 2. Chacun ne voit et ne modifie que ses propres repos
alter table public.repos enable row level security;
drop policy if exists "repos : les siens" on public.repos;
create policy "repos : les siens" on public.repos
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());
grant select, insert, update, delete on public.repos to authenticated;

-- 3. L'envoi des alertes arrivées à échéance (1,5 s d'avance pour compenser le délai de livraison)
create or replace function public.vyreko_envoyer_repos() returns integer
language plpgsql security definer set search_path = public as $$
declare
  msgs jsonb;
  nb integer := 0;
begin
  if not exists (select 1 from public.repos where fin <= now() + interval '1.5 seconds') then
    return 0;
  end if;

  with dus as (
    delete from public.repos r
    where r.fin <= now() + interval '1.5 seconds'
    returning r.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'endpoint', a.endpoint, 'p256dh', a.p256dh, 'auth', a.auth,
           'title', left(d.titre, 120), 'body', left(d.corps, 300),
           'url', '#aujourdhui')), '[]'::jsonb),
         count(*)
  into msgs, nb
  from dus d
  join public.rappels a on a.endpoint = d.endpoint and a.user_id = d.user_id
  where d.fin > now() - interval '2 minutes';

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

revoke all on function public.vyreko_envoyer_repos() from public, anon, authenticated;

-- 4. La planification : toutes les 3 secondes, et un ménage de l'historique toutes les heures
select cron.schedule('vyreko-repos', '3 seconds', $$select public.vyreko_envoyer_repos()$$);
select cron.schedule('vyreko-repos-menage', '7 * * * *',
  $$delete from cron.job_run_details
    where jobid in (select jobid from cron.job where jobname = 'vyreko-repos')
      and end_time < now() - interval '1 hour'$$);
