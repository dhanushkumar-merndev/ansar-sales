-- Untouched new leads: a Telegram / WhatsApp alert (and a bell item) when a lead is still in its company's
-- first open stage (the Pipeline's "New") and nobody has touched it for 3 days.
--
--   touched  = any timeline entry written by a person (note, call, follow-up, edit, stage or owner change);
--              system entries (Facebook form answers, imports) don't count. No entry yet → the creation time.
--   who      = the owner gets their own leads, unless they are an admin there; the company's admins (and the
--              super admin) get one team summary per run. Each person can switch it off in Settings.
--   when     = cron every 15 minutes, only 09:00–21:00 IST; leads that cross the line at night come at 9 AM.
--   how often = once per untouched stretch: touching the lead and leaving it again for 3 days alerts again.
--
-- Additive: one private table, one new kind (check constraint and routing re-created from 20261008001100),
-- one new function and one cron job. Nothing else is re-created.

-- ---------------------------------------------------------------------------
-- What has been alerted (one row per lead, the touch it was alerted for)
-- ---------------------------------------------------------------------------
create table if not exists private.lead_untouched_alerts (
  lead_id uuid primary key references public.leads (id) on delete cascade,
  last_touch timestamptz not null,
  alerted_at timestamptz not null default now()
);
revoke all on private.lead_untouched_alerts from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The new kind (from 20261008001100, + lead_untouched)
-- ---------------------------------------------------------------------------
alter table public.telegram_notifications drop constraint telegram_notifications_kind_check;
alter table public.telegram_notifications add constraint telegram_notifications_kind_check check (kind in (
  'recurring_expense', 'lead_created', 'lead_assigned', 'lead_closed', 'follow_up_changed', 'overdue_nag',
  'expense_added', 'capital_added', 'library_file_added', 'digest_sales', 'digest_admin', 'digest_finance', 'test',
  'ads_client_new', 'ad_account_problem',
  'lead_handed_off', 'project_assigned', 'phase_assigned', 'phase_due_soon', 'phase_overdue', 'phase_submitted',
  'phase_changes', 'project_at_risk', 'site_visit_reminder', 'payment_due', 'payment_overdue', 'payment_received',
  'boq_status', 'snag_assigned', 'project_completed', 'client_feedback',
  'lead_untouched'));

create or replace function private.notification_kinds_for(p_role public.app_role)
returns text[]
language sql immutable set search_path = ''
as $$
  select case p_role
    when 'admin' then array['lead_created', 'lead_assigned', 'lead_closed', 'follow_up_changed', 'overdue_nag',
      'expense_added', 'capital_added', 'recurring_expense', 'library_file_added', 'digest_sales', 'digest_admin',
      'digest_finance', 'ads_client_new', 'ad_account_problem', 'test',
      'lead_handed_off', 'project_assigned', 'phase_assigned', 'phase_due_soon', 'phase_overdue', 'phase_submitted', 'phase_changes',
      'project_at_risk', 'site_visit_reminder', 'payment_due', 'payment_overdue', 'payment_received', 'boq_status', 'snag_assigned',
      'project_completed', 'client_feedback', 'lead_untouched']
    when 'super_admin' then array['lead_created', 'lead_assigned', 'lead_closed', 'follow_up_changed', 'overdue_nag',
      'expense_added', 'capital_added', 'recurring_expense', 'library_file_added', 'digest_sales', 'digest_admin',
      'digest_finance', 'ads_client_new', 'ad_account_problem', 'test',
      'lead_handed_off', 'project_assigned', 'phase_assigned', 'phase_due_soon', 'phase_overdue', 'phase_submitted', 'phase_changes',
      'project_at_risk', 'site_visit_reminder', 'payment_due', 'payment_overdue', 'payment_received', 'boq_status', 'snag_assigned',
      'project_completed', 'client_feedback', 'lead_untouched']
    when 'sales' then array['lead_assigned', 'follow_up_changed', 'overdue_nag', 'library_file_added', 'digest_sales', 'test', 'site_visit_reminder',
      'lead_untouched']
    when 'account' then array['expense_added', 'capital_added', 'recurring_expense', 'digest_finance', 'test',
      'payment_due', 'payment_overdue', 'payment_received']
    when 'ads_manager' then array['ads_client_new', 'ad_account_problem', 'test']
    when 'architect_manager' then array['test', 'project_assigned', 'phase_assigned', 'phase_due_soon', 'phase_overdue', 'phase_submitted',
      'project_at_risk', 'site_visit_reminder', 'boq_status', 'snag_assigned', 'project_completed', 'client_feedback']
    when 'landscape_designer' then array['test', 'project_assigned', 'phase_assigned', 'phase_due_soon', 'phase_overdue', 'phase_changes',
      'site_visit_reminder', 'boq_status', 'snag_assigned', 'project_completed', 'client_feedback']
    when 'execution' then array['test', 'project_assigned', 'phase_assigned', 'phase_due_soon', 'phase_overdue',
      'boq_status', 'snag_assigned', 'project_completed', 'client_feedback']
    else array[]::text[] end
$$;

-- ---------------------------------------------------------------------------
-- The check (cron, every 15 minutes)
-- ---------------------------------------------------------------------------
create or replace function private.enqueue_untouched_leads(p_now timestamptz default now(), p_days integer default 3)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_hour integer := extract(hour from p_now at time zone 'Asia/Kolkata');
  v_stamp text := to_char(p_now at time zone 'Asia/Kolkata', 'YYYYMMDD"T"HH24MI');
  v_count integer := 0;
  v_list_max constant integer := 10;
  c record;
  o record;
  v_leads jsonb;
begin
  if v_hour < 9 or v_hour >= 21 then
    return 0;
  end if;

  create temporary table if not exists pg_temp.untouched_now (
    lead_id uuid, company_id uuid, owner_id uuid, name text, phone text, last_touch timestamptz, days integer
  ) on commit drop;
  truncate pg_temp.untouched_now;

  -- Leads in the first open stage, not handed over, untouched for p_days, not yet alerted for this touch.
  insert into pg_temp.untouched_now
  select l.id, l.company_id, l.owner_id, l.name, l.phone_normalized, t.last_touch,
    floor(extract(epoch from p_now - t.last_touch) / 86400)::integer
  from public.leads l
  join lateral (
    select s.id from public.pipeline_stages s
    where s.company_id = l.company_id and s.archived_at is null and s.kind = 'open'
    order by s.position, s.id limit 1
  ) first_stage on first_stage.id = l.stage_id
  join public.companies co on co.id = l.company_id and co.archived_at is null
  cross join lateral (
    select greatest(l.created_at, coalesce((
      select max(a.created_at) from public.lead_activities a where a.lead_id = l.id and a.actor_id is not null), l.created_at)) as last_touch
  ) t
  left join private.lead_untouched_alerts al on al.lead_id = l.id
  where l.archived_at is null
    and l.handoff_at is null
    and t.last_touch <= p_now - make_interval(days => p_days)
    and (al.lead_id is null or al.last_touch < t.last_touch);

  -- Remember them first, so a person who connects Telegram later doesn't get the backlog.
  insert into private.lead_untouched_alerts as a (lead_id, last_touch, alerted_at)
  select lead_id, last_touch, p_now from pg_temp.untouched_now
  on conflict (lead_id) do update set last_touch = excluded.last_touch, alerted_at = excluded.alerted_at;

  -- Admins (and the super admin): one summary per company.
  for c in select company_id, count(*)::integer as n from pg_temp.untouched_now group by company_id loop
    select jsonb_agg(jsonb_build_object('lead_id', u.lead_id, 'name', u.name, 'owner', private.display_name(u.owner_id), 'days', u.days)
             order by u.last_touch, u.lead_id)
    into v_leads
    from (select * from pg_temp.untouched_now where company_id = c.company_id order by last_touch, lead_id limit v_list_max) u;
    v_count := v_count + private.enqueue_for_company(c.company_id, array['admin']::public.app_role[], 'lead_untouched',
      jsonb_build_object('team', true, 'count', c.n, 'days', p_days, 'leads', v_leads,
        'lead_id', case when c.n = 1 then v_leads -> 0 ->> 'lead_id' end),
      'lead_untouched:team:' || c.company_id || ':' || v_stamp);
  end loop;

  -- Owners who aren't admins there: their own leads (one message per owner per run).
  for o in
    select u.owner_id, u.company_id, count(*)::integer as n
    from pg_temp.untouched_now u
    join public.profiles p on p.id = u.owner_id
    where not (p.role in ('admin', 'super_admin') or 'admin' = any(p.extra_roles) or private.admin_member(p.id, u.company_id))
    group by u.owner_id, u.company_id
  loop
    select jsonb_agg(jsonb_build_object('lead_id', u.lead_id, 'name', u.name, 'phone', u.phone, 'days', u.days)
             order by u.last_touch, u.lead_id)
    into v_leads
    from (select * from pg_temp.untouched_now where owner_id = o.owner_id and company_id = o.company_id
          order by last_touch, lead_id limit v_list_max) u;
    if private.enqueue_notification(o.owner_id, 'lead_untouched',
         jsonb_build_object('count', o.n, 'days', p_days, 'leads', v_leads,
           'lead_id', case when o.n = 1 then v_leads -> 0 ->> 'lead_id' end),
         'lead_untouched:' || o.owner_id || ':' || o.company_id || ':' || v_stamp,
         null,
         -- One lead: the claim rechecks the owner can still open it (reassigned or archived → skipped).
         case when o.n = 1 then (v_leads -> 0 ->> 'lead_id')::uuid end) then
      v_count := v_count + 1;
    end if;
  end loop;

  return v_count;
end $$;

revoke all on function private.enqueue_untouched_leads(timestamptz, integer) from public, anon, authenticated;

-- Keep the table small: drop rows of leads that have left "New" (archived leads cascade away).
create or replace function private.cleanup_untouched_alerts()
returns void
language sql security definer set search_path = ''
as $$
  delete from private.lead_untouched_alerts a
  using public.leads l
  where l.id = a.lead_id
    and (l.archived_at is not null or l.handoff_at is not null or l.status <> 'open'
      or l.stage_id is distinct from (
        select s.id from public.pipeline_stages s
        where s.company_id = l.company_id and s.archived_at is null and s.kind = 'open'
        order by s.position, s.id limit 1));
$$;

revoke all on function private.cleanup_untouched_alerts() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname in ('crm-untouched-leads', 'crm-untouched-leads-cleanup');
    perform cron.schedule('crm-untouched-leads', '*/15 * * * *', 'select private.enqueue_untouched_leads()');
    perform cron.schedule('crm-untouched-leads-cleanup', '37 3 * * *', 'select private.cleanup_untouched_alerts()');
  end if;
end $$;
