-- "Connect ChatGPT": a secret MCP link per company (Settings → ChatGPT, admins).
--
-- An admin creates a link; pasted into ChatGPT (or Claude) as a custom connector, it answers questions
-- about that one company, read-only: leads, notes, follow-ups, projects, payments, finance and the
-- project files (on Google Drive or Tigris). Whoever holds the link can read that data, so:
--   * only the SHA-256 hash of the token is stored, and the link is shown once;
--   * links expire (default 90 days), can be revoked, and stop working when their creator is no longer
--     an active admin of the company;
--   * calls are rate limited per link and logged (mcp_link_uses, kept 90 days);
--   * creating a link, and using one from a new network, alerts the company's admins (kind mcp_link).
--
-- The Next.js route /api/mcp/<token> calls these functions with the service role only; every data
-- function re-checks the token and limits itself to the link's company and sections in SQL.
--
-- Additive: two tables, one alert kind, functions, one cleanup cron job.

-- ---------------------------------------------------------------------------
-- Tables (no policies, no grants: reached only through the functions below)
-- ---------------------------------------------------------------------------
create table if not exists public.mcp_links (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id),
  label text not null check (char_length(label) between 1 and 80),
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  sections text[] not null check (
    cardinality(sections) between 1 and 3 and sections <@ array['leads', 'projects', 'finance']::text[]),
  rate_per_minute integer not null default 60 check (rate_per_minute in (30, 60, 120)),
  file_link_minutes integer not null default 15 check (file_link_minutes in (5, 15, 60)),
  alert_new_place boolean not null default true,
  expires_at timestamptz,
  created_by uuid not null references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by uuid references public.profiles (id),
  last_used_at timestamptz,
  use_count bigint not null default 0
);
create index if not exists mcp_links_company_idx on public.mcp_links (company_id, created_at desc);

create table if not exists public.mcp_link_uses (
  id bigint generated always as identity primary key,
  link_id uuid not null references public.mcp_links (id) on delete cascade,
  at timestamptz not null default now(),
  tool text not null check (char_length(tool) between 1 and 60),
  ip text check (ip is null or char_length(ip) <= 64),
  place text check (place is null or char_length(place) <= 64),
  user_agent text check (user_agent is null or char_length(user_agent) <= 200),
  ok boolean not null
);
create index if not exists mcp_link_uses_link_idx on public.mcp_link_uses (link_id, at desc);
create index if not exists mcp_link_uses_place_idx on public.mcp_link_uses (link_id, place, at desc);
create index if not exists mcp_link_uses_at_idx on public.mcp_link_uses (at);

alter table public.mcp_links enable row level security;
alter table public.mcp_link_uses enable row level security;
revoke all on public.mcp_links, public.mcp_link_uses from anon, authenticated;

drop trigger if exists mcp_links_touch on public.mcp_links;
create trigger mcp_links_touch before update on public.mcp_links
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------------
-- The alert kind (from 20261008006600, + mcp_link for admins and the super admin)
-- ---------------------------------------------------------------------------
alter table public.telegram_notifications drop constraint telegram_notifications_kind_check;
alter table public.telegram_notifications add constraint telegram_notifications_kind_check check (kind in (
  'recurring_expense', 'lead_created', 'lead_assigned', 'lead_closed', 'follow_up_changed', 'overdue_nag',
  'expense_added', 'capital_added', 'library_file_added', 'digest_sales', 'digest_admin', 'digest_finance', 'test',
  'ads_client_new', 'ad_account_problem',
  'lead_handed_off', 'project_assigned', 'phase_assigned', 'phase_due_soon', 'phase_overdue', 'phase_submitted',
  'phase_changes', 'project_at_risk', 'site_visit_reminder', 'payment_due', 'payment_overdue', 'payment_received',
  'boq_status', 'snag_assigned', 'project_completed', 'client_feedback',
  'lead_untouched', 'mcp_link'));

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
      'project_completed', 'client_feedback', 'lead_untouched', 'mcp_link']
    when 'super_admin' then array['lead_created', 'lead_assigned', 'lead_closed', 'follow_up_changed', 'overdue_nag',
      'expense_added', 'capital_added', 'recurring_expense', 'library_file_added', 'digest_sales', 'digest_admin',
      'digest_finance', 'ads_client_new', 'ad_account_problem', 'test',
      'lead_handed_off', 'project_assigned', 'phase_assigned', 'phase_due_soon', 'phase_overdue', 'phase_submitted', 'phase_changes',
      'project_at_risk', 'site_visit_reminder', 'payment_due', 'payment_overdue', 'payment_received', 'boq_status', 'snag_assigned',
      'project_completed', 'client_feedback', 'lead_untouched', 'mcp_link']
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
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function private.mcp_hash(p_token text)
returns text
language sql immutable set search_path = ''
as $$ select encode(sha256(convert_to(p_token, 'UTF8')), 'hex') $$;

-- An active admin of the company (home company, admin of it through the Sales team tab, admin of its
-- parent workspace) or the super admin.
create or replace function private.mcp_admin_of(p_user uuid, p_company uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = p_user and p.is_active and (
      p.role = 'super_admin'
      or ((p.role = 'admin' or 'admin' = any(p.extra_roles)) and (
        p.company_id = p_company or private.admin_member(p.id, p_company) or private.workspace_staff(p.id, p_company)))))
$$;

-- The live link for a token, or null: right format, not revoked or expired, company not archived,
-- creator still an active admin of it.
create or replace function private.mcp_live_link(p_token text)
returns public.mcp_links
language sql stable security definer set search_path = ''
as $$
  select l.* from public.mcp_links l
  join public.companies c on c.id = l.company_id and c.archived_at is null
  where p_token ~ '^[a-f0-9]{64}$'
    and l.token_hash = private.mcp_hash(p_token)
    and l.revoked_at is null
    and (l.expires_at is null or l.expires_at > now())
    and private.mcp_admin_of(l.created_by, l.company_id)
$$;

-- Data functions start here: the link's company, or an error (unknown link, or section not allowed).
create or replace function private.mcp_company(p_token text, p_section text default null)
returns public.mcp_links
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_link public.mcp_links;
begin
  v_link := private.mcp_live_link(p_token);
  if v_link.id is null then
    raise exception 'invalid_link' using errcode = '42501';
  end if;
  if p_section is not null and not (p_section = any(v_link.sections)) then
    raise exception 'section_not_allowed' using errcode = '42501';
  end if;
  if p_section = 'projects' and not exists (
    select 1 from public.companies c where c.id = v_link.company_id and 'projects' = any(c.features)) then
    raise exception 'section_not_allowed' using errcode = '42501';
  end if;
  return v_link;
end $$;

-- "12 Dec 2026, 4:05 PM" in India time.
create or replace function private.mcp_ist(p_at timestamptz)
returns text
language sql immutable set search_path = ''
as $$ select case when p_at is null then null else
  to_char(p_at at time zone 'Asia/Kolkata', 'FMDD Mon YYYY, FMHH12:MI AM') end $$;

-- The network an address belongs to (IPv4 /24, IPv6 /48), so a new place means a new network.
create or replace function private.mcp_place(p_ip text)
returns text
language plpgsql immutable set search_path = ''
as $$
declare
  v inet;
begin
  if p_ip is null or p_ip = '' then return null; end if;
  begin
    v := p_ip::inet;
  exception when others then
    return left(p_ip, 64);
  end;
  return host(network(set_masklen(v, case when family(v) = 4 then 24 else 48 end))) || '/' || case when family(v) = 4 then 24 else 48 end;
end $$;

-- Page bounds: one-based page, size 1..100 (default 20).
create or replace function private.mcp_page_size(p_size integer)
returns integer
language sql immutable set search_path = ''
as $$ select least(greatest(coalesce(p_size, 20), 1), 100) $$;

create or replace function private.mcp_offset(p_page integer, p_size integer)
returns integer
language sql immutable set search_path = ''
as $$ select (least(greatest(coalesce(p_page, 1), 1), 10000) - 1) * private.mcp_page_size(p_size) $$;

-- Case-insensitive "contains" pattern, or null for an empty search.
create or replace function private.mcp_like(p_q text)
returns text
language sql immutable set search_path = ''
as $$ select case when nullif(btrim(coalesce(p_q, '')), '') is null then null
  else '%' || private.escape_like(left(btrim(p_q), 100)) || '%' end $$;

-- A folder (or a folder above it) is restricted / archived.
create or replace function private.mcp_folder_flags(p_folder_id uuid)
returns table (restricted boolean, archived boolean)
language sql stable security definer set search_path = ''
as $$
  with recursive up as (
    select f.id, f.parent_id, f.restricted, f.archived_at, 0 as depth from public.project_folders f where f.id = p_folder_id
    union all
    select p.id, p.parent_id, p.restricted, p.archived_at, up.depth + 1
    from public.project_folders p join up on p.id = up.parent_id where up.depth < 20
  )
  select coalesce(bool_or(up.restricted), false), coalesce(bool_or(up.archived_at is not null), false) from up
$$;

-- Folders of these projects that are not archived (nor under an archived one) and, without finance,
-- not restricted (nor under a restricted one): walks each tree once from its top folders.
create or replace function private.mcp_visible_folders(p_projects uuid[], p_money boolean)
returns table (id uuid)
language sql stable security definer set search_path = ''
as $$
  with recursive t as (
    select f.id, 0 as depth from public.project_folders f
    where f.project_id = any(coalesce(p_projects, '{}')) and f.parent_id is null and f.archived_at is null
      and (p_money or not f.restricted)
    union all
    select c.id, t.depth + 1 from public.project_folders c join t on c.parent_id = t.id
    where c.archived_at is null and (p_money or not c.restricted) and t.depth < 20
  )
  select t.id from t
$$;

-- The companies whose books the link's company sees (merged finance groups, 20261006009300).
create or replace function private.mcp_finance_companies(p_company uuid)
returns uuid[]
language sql stable security definer set search_path = ''
as $$
  select coalesce(array_agg(c.id), array[p_company]) from public.companies c
  where c.archived_at is null
    and c.finance_group_id = (select x.finance_group_id from public.companies x where x.id = p_company)
$$;

-- A project of the link's company by id or code ("SG-2026-004").
create or replace function private.mcp_project(p_company uuid, p_ref text)
returns public.projects
language sql stable security definer set search_path = ''
as $$
  select p.* from public.projects p
  where p.company_id = p_company and (
    (p_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and p.id = p_ref::uuid)
    or lower(p.code) = lower(btrim(p_ref)))
  order by p.archived_at nulls first
  limit 1
$$;

-- ---------------------------------------------------------------------------
-- Admin: create, list, change, revoke links; read the usage log
-- ---------------------------------------------------------------------------
create or replace function private.mcp_check_settings(
  p_sections text[], p_rate_per_minute integer, p_file_link_minutes integer, p_expires_in_days integer
)
returns void
language plpgsql immutable set search_path = ''
as $$
begin
  if p_sections is null or cardinality(p_sections) < 1 or not (p_sections <@ array['leads', 'projects', 'finance']::text[]) then
    raise exception 'invalid_sections' using errcode = '22023';
  end if;
  if p_rate_per_minute is null or p_rate_per_minute not in (30, 60, 120) then
    raise exception 'invalid_rate' using errcode = '22023';
  end if;
  if p_file_link_minutes is null or p_file_link_minutes not in (5, 15, 60) then
    raise exception 'invalid_file_link_minutes' using errcode = '22023';
  end if;
  if p_expires_in_days is not null and p_expires_in_days not in (7, 30, 90, 365) then
    raise exception 'invalid_expiry' using errcode = '22023';
  end if;
end $$;

create or replace function private.mcp_link_json(l public.mcp_links)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'id', l.id, 'label', l.label, 'sections', to_jsonb(l.sections),
    'rate_per_minute', l.rate_per_minute, 'file_link_minutes', l.file_link_minutes, 'alert_new_place', l.alert_new_place,
    'expires_at', l.expires_at, 'created_at', l.created_at, 'created_by', private.display_name(l.created_by),
    'revoked_at', l.revoked_at, 'revoked_by', private.display_name(l.revoked_by),
    'last_used_at', l.last_used_at, 'use_count', l.use_count,
    'status', case when l.revoked_at is not null then 'revoked'
      when l.expires_at is not null and l.expires_at <= now() then 'expired'
      when not private.mcp_admin_of(l.created_by, l.company_id) then 'creator_inactive'
      else 'active' end)
$$;

create or replace function public.create_mcp_link(
  p_label text, p_sections text[], p_expires_in_days integer default 90,
  p_rate_per_minute integer default 60, p_file_link_minutes integer default 15, p_alert_new_place boolean default true
)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_company uuid := private.current_company_id();
  v_label text := private.clean_label(p_label);
  v_sections text[];
  v_token text;
  v_link public.mcp_links;
begin
  if v_uid is null or v_company is null or not private.is_admin() or not private.mcp_admin_of(v_uid, v_company) then
    perform private.raise_forbidden();
  end if;
  if v_label is null or char_length(v_label) > 80 then
    raise exception 'invalid_label' using errcode = '22023';
  end if;
  perform private.mcp_check_settings(p_sections, p_rate_per_minute, p_file_link_minutes, p_expires_in_days);
  select array_agg(distinct s order by s) into v_sections from unnest(p_sections) s;
  if 'projects' = any(v_sections) and not private.company_has('projects') then
    raise exception 'invalid_sections' using errcode = '22023';
  end if;
  if (select count(*) from public.mcp_links l where l.company_id = v_company and l.revoked_at is null
      and (l.expires_at is null or l.expires_at > now())) >= 20 then
    raise exception 'too_many_links' using errcode = '22023';
  end if;

  v_token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into public.mcp_links (company_id, label, token_hash, sections, rate_per_minute, file_link_minutes, alert_new_place,
    expires_at, created_by)
  values (v_company, v_label, private.mcp_hash(v_token), v_sections, p_rate_per_minute, p_file_link_minutes,
    coalesce(p_alert_new_place, true),
    case when p_expires_in_days is null then null else now() + make_interval(days => p_expires_in_days) end, v_uid)
  returning * into v_link;

  insert into public.admin_audit_log (actor_id, action, meta)
  values (v_uid, 'mcp_link_created', jsonb_build_object('link_id', v_link.id, 'company_id', v_company, 'label', v_label,
    'sections', to_jsonb(v_sections), 'expires_at', v_link.expires_at));

  perform private.enqueue_for_company(v_company, array['admin']::public.app_role[], 'mcp_link',
    jsonb_build_object('event', 'created', 'label', v_label, 'actor', private.display_name(v_uid),
      'sections', to_jsonb(v_sections), 'expires_at', v_link.expires_at),
    'mcp_link:created:' || v_link.id, v_uid);

  return private.mcp_link_json(v_link) || jsonb_build_object('token', v_token);
end $$;

create or replace function public.update_mcp_link(
  p_id uuid, p_label text, p_sections text[], p_expires_in_days integer,
  p_rate_per_minute integer, p_file_link_minutes integer, p_alert_new_place boolean, p_keep_expiry boolean default false
)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_company uuid := private.current_company_id();
  v_label text := private.clean_label(p_label);
  v_sections text[];
  v_link public.mcp_links;
begin
  if v_uid is null or v_company is null or not private.is_admin() or not private.mcp_admin_of(v_uid, v_company) then
    perform private.raise_forbidden();
  end if;
  if v_label is null or char_length(v_label) > 80 then
    raise exception 'invalid_label' using errcode = '22023';
  end if;
  perform private.mcp_check_settings(p_sections, p_rate_per_minute, p_file_link_minutes,
    case when coalesce(p_keep_expiry, false) then null else p_expires_in_days end);
  select array_agg(distinct s order by s) into v_sections from unnest(p_sections) s;
  if 'projects' = any(v_sections) and not private.company_has('projects') then
    raise exception 'invalid_sections' using errcode = '22023';
  end if;

  update public.mcp_links l set
    label = v_label, sections = v_sections, rate_per_minute = p_rate_per_minute, file_link_minutes = p_file_link_minutes,
    alert_new_place = coalesce(p_alert_new_place, true),
    expires_at = case when coalesce(p_keep_expiry, false) then l.expires_at
      when p_expires_in_days is null then null else now() + make_interval(days => p_expires_in_days) end
  where l.id = p_id and l.company_id = v_company and l.revoked_at is null
  returning * into v_link;
  if v_link.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;

  insert into public.admin_audit_log (actor_id, action, meta)
  values (v_uid, 'mcp_link_updated', jsonb_build_object('link_id', v_link.id, 'company_id', v_company, 'label', v_label,
    'sections', to_jsonb(v_sections), 'expires_at', v_link.expires_at, 'rate_per_minute', v_link.rate_per_minute,
    'file_link_minutes', v_link.file_link_minutes, 'alert_new_place', v_link.alert_new_place));
  return private.mcp_link_json(v_link);
end $$;

create or replace function public.revoke_mcp_link(p_id uuid)
returns void
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_company uuid := private.current_company_id();
  v_label text;
begin
  if v_uid is null or v_company is null or not private.is_admin() or not private.mcp_admin_of(v_uid, v_company) then
    perform private.raise_forbidden();
  end if;
  update public.mcp_links l set revoked_at = now(), revoked_by = v_uid
  where l.id = p_id and l.company_id = v_company and l.revoked_at is null
  returning l.label into v_label;
  if v_label is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  insert into public.admin_audit_log (actor_id, action, meta)
  values (v_uid, 'mcp_link_revoked', jsonb_build_object('link_id', p_id, 'company_id', v_company, 'label', v_label));
end $$;

create or replace function public.list_mcp_links()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_company uuid := private.current_company_id();
begin
  if v_company is null or not private.is_admin() or not private.mcp_admin_of((select auth.uid()), v_company) then
    perform private.raise_forbidden();
  end if;
  return coalesce((
    select jsonb_agg(private.mcp_link_json(l) order by (l.revoked_at is null) desc, l.created_at desc, l.id)
    from (select * from public.mcp_links x where x.company_id = v_company
      order by (x.revoked_at is null) desc, x.created_at desc limit 100) l), '[]'::jsonb);
end $$;

create or replace function public.mcp_link_uses(p_id uuid, p_page integer default 1, p_page_size integer default 50)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_company uuid := private.current_company_id();
  v_size integer := private.mcp_page_size(p_page_size);
  v_offset integer := private.mcp_offset(p_page, p_page_size);
  v_total bigint;
begin
  if v_company is null or not private.is_admin() or not private.mcp_admin_of((select auth.uid()), v_company) then
    perform private.raise_forbidden();
  end if;
  if not exists (select 1 from public.mcp_links l where l.id = p_id and l.company_id = v_company) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  select count(*) into v_total from public.mcp_link_uses u where u.link_id = p_id;
  return jsonb_build_object(
    'items', coalesce((select jsonb_agg(jsonb_build_object('id', u.id, 'at', u.at, 'tool', u.tool, 'ip', u.ip,
        'user_agent', u.user_agent, 'ok', u.ok) order by u.at desc, u.id desc)
      from (select * from public.mcp_link_uses x where x.link_id = p_id order by x.at desc, x.id desc
        limit v_size offset v_offset) u), '[]'::jsonb),
    'page', v_offset / v_size + 1, 'pageSize', v_size, 'total', v_total, 'hasNextPage', v_offset + v_size < v_total);
end $$;

-- ---------------------------------------------------------------------------
-- The gate (service role, once per MCP request): validates the link, rate limits and logs tool calls,
-- and alerts on a new network. Returns {ok:false, error} rather than raising, so the log row of a
-- blocked call is kept.
-- ---------------------------------------------------------------------------
create or replace function public.mcp_check(p_token text, p_tool text default null, p_ip text default null, p_user_agent text default null)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_link public.mcp_links := private.mcp_live_link(p_token);
  v_company public.companies;
  v_tool text := left(nullif(btrim(coalesce(p_tool, '')), ''), 60);
  v_ip text := left(nullif(btrim(coalesce(p_ip, '')), ''), 64);
  v_place text := private.mcp_place(v_ip);
  v_ua text := left(nullif(btrim(coalesce(p_user_agent, '')), ''), 200);
  v_recent integer;
begin
  if v_link.id is null then
    return jsonb_build_object('ok', false, 'error', 'invalid_link');
  end if;
  select * into v_company from public.companies c where c.id = v_link.company_id;

  -- Listing tools and the handshake are free; tool calls count, are limited and are logged.
  if v_tool is not null then
    -- One row per call; the lock keeps two parallel calls from both slipping under the limit.
    perform 1 from public.mcp_links l where l.id = v_link.id for update;
    select count(*) into v_recent from public.mcp_link_uses u
    where u.link_id = v_link.id and u.ok and u.at > now() - interval '60 seconds';
    if v_recent >= v_link.rate_per_minute then
      -- Log the first blocked call of the minute only, so a flood can't fill the log.
      if not exists (select 1 from public.mcp_link_uses u where u.link_id = v_link.id and not u.ok
          and u.at > now() - interval '60 seconds') then
        insert into public.mcp_link_uses (link_id, tool, ip, place, user_agent, ok) values (v_link.id, v_tool, v_ip, v_place, v_ua, false);
      end if;
      return jsonb_build_object('ok', false, 'error', 'rate_limited', 'rate_per_minute', v_link.rate_per_minute);
    end if;

    if v_link.alert_new_place and v_place is not null and not exists (
        select 1 from public.mcp_link_uses u where u.link_id = v_link.id and u.place = v_place
          and u.at > now() - interval '30 days') then
      perform private.enqueue_for_company(v_link.company_id, array['admin']::public.app_role[], 'mcp_link',
        jsonb_build_object('event', 'new_place', 'label', v_link.label, 'ip', v_ip, 'user_agent', v_ua,
          'first', v_link.last_used_at is null),
        'mcp_link:place:' || v_link.id || ':' || v_place || ':' || private.ist_today());
    end if;

    insert into public.mcp_link_uses (link_id, tool, ip, place, user_agent, ok) values (v_link.id, v_tool, v_ip, v_place, v_ua, true);
    update public.mcp_links l set last_used_at = now(), use_count = l.use_count + 1 where l.id = v_link.id;
  end if;

  return jsonb_build_object('ok', true, 'link_id', v_link.id, 'company_id', v_company.id, 'company', v_company.name,
    'features', to_jsonb(v_company.features),
    'sections', to_jsonb(array(select s from unnest(v_link.sections) s
      where s <> 'projects' or 'projects' = any(v_company.features))),
    'file_link_minutes', v_link.file_link_minutes);
end $$;

-- ---------------------------------------------------------------------------
-- Read-only data
-- ---------------------------------------------------------------------------
create or replace function public.mcp_overview(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_link public.mcp_links := private.mcp_company(p_token);
  v_c uuid := v_link.company_id;
  v_company public.companies;
  v_today date := private.ist_today();
  v_today_start timestamptz := private.ist_today()::timestamp at time zone 'Asia/Kolkata';
  v_month date := date_trunc('month', private.ist_today())::date;
  v_books uuid[] := private.mcp_finance_companies(v_link.company_id);
begin
  select * into v_company from public.companies c where c.id = v_c;
  return jsonb_strip_nulls(jsonb_build_object(
    'company', v_company.name,
    'modules', to_jsonb(v_company.features),
    'can_see', to_jsonb(v_link.sections),
    'today', to_char(v_today, 'FMDD Mon YYYY'),
    'timezone', 'Asia/Kolkata (IST)',
    'currency', 'INR',
    'leads', case when 'leads' = any(v_link.sections) then (
      select jsonb_build_object(
        'open', count(*) filter (where l.status = 'open'),
        'won', count(*) filter (where l.status = 'won'),
        'lost', count(*) filter (where l.status = 'lost'),
        'total', count(*),
        'created_today', count(*) filter (where l.created_at >= v_today_start),
        'created_last_7_days', count(*) filter (where l.created_at >= v_today_start - interval '6 days'),
        'created_this_month', count(*) filter (where l.created_at >= (v_month::timestamp at time zone 'Asia/Kolkata')),
        'by_stage', (select coalesce(jsonb_agg(jsonb_build_object('stage', s.name, 'outcome', s.kind, 'count', s.n) order by s.position), '[]'::jsonb)
          from (select st.name, st.kind, st.position, count(x.id) as n from public.pipeline_stages st
            left join public.leads x on x.stage_id = st.id and x.archived_at is null
            where st.company_id = v_c and st.archived_at is null group by st.id) s),
        'follow_ups_due_today', (select count(*) from public.follow_ups f join public.leads fl on fl.id = f.lead_id
          where fl.company_id = v_c and fl.archived_at is null and f.state = 'pending'
            and f.due_at >= v_today_start and f.due_at < v_today_start + interval '1 day'),
        'follow_ups_overdue', (select count(*) from public.follow_ups f join public.leads fl on fl.id = f.lead_id
          where fl.company_id = v_c and fl.archived_at is null and f.state = 'pending' and f.due_at < now()),
        'win_rate_closed', case when count(*) filter (where l.status in ('won', 'lost')) = 0 then null
          else round(100.0 * count(*) filter (where l.status = 'won') / count(*) filter (where l.status in ('won', 'lost')), 1) end,
        'win_rate_note', 'won / (won + lost), all time')
      from public.leads l where l.company_id = v_c and l.archived_at is null) end,
    'projects', case when 'projects' = any(v_link.sections) and 'projects' = any(v_company.features) then (
      select jsonb_build_object(
        'active', count(*) filter (where p.status = 'active'),
        'on_hold', count(*) filter (where p.status = 'on_hold'),
        'completed', count(*) filter (where p.status = 'completed'),
        'cancelled', count(*) filter (where p.status = 'cancelled'),
        'late_phases', (select count(*) from public.project_phases ph join public.projects pp on pp.id = ph.project_id
          where pp.company_id = v_c and pp.archived_at is null and pp.status in ('active', 'on_hold') and ph.archived_at is null
            and ph.status not in ('done', 'skipped', 'in_review') and ph.deadline < v_today),
        'past_end_date', count(*) filter (where p.status in ('active', 'on_hold') and p.end_date < v_today))
      from public.projects p where p.company_id = v_c and p.archived_at is null) end,
    'finance', case when 'finance' = any(v_link.sections) then jsonb_build_object(
      'capital_total', (select coalesce(sum(e.amount), 0) from public.capital_entries e where e.company_id = any(v_books) and e.archived_at is null),
      'expenses_this_month', (select coalesce(sum(e.amount), 0) from public.expenses e where e.company_id = any(v_books) and e.archived_at is null
        and e.expense_date >= v_month and e.expense_date < (v_month + interval '1 month')::date),
      'expenses_last_month', (select coalesce(sum(e.amount), 0) from public.expenses e where e.company_id = any(v_books) and e.archived_at is null
        and e.expense_date >= (v_month - interval '1 month')::date and e.expense_date < v_month),
      'books_shared_with', (select jsonb_agg(c.name order by c.name) from public.companies c where c.id = any(v_books) and c.id <> v_c),
      'note', 'Capital is money put into the business, not revenue. No profit figure is kept.') end
  ));
end $$;

create or replace function public.mcp_team(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_c uuid := (private.mcp_company(p_token)).company_id;
begin
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', p.id, 'name', p.display_name, 'username', p.username,
      'roles', to_jsonb(array[p.role::text] || p.extra_roles::text[]),
      'open_leads', (select count(*) from public.leads l where l.company_id = v_c and l.owner_id = p.id and l.archived_at is null and l.status = 'open'))
      order by p.display_name)
    from public.profiles p
    where p.is_active and p.role not in ('client', 'super_admin')
      and (p.company_id = v_c or private.sales_member(p.id, v_c))), '[]'::jsonb);
end $$;

create or replace function private.mcp_lead_row(l public.leads)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', l.id, 'name', l.name, 'phone', l.phone, 'email', l.email, 'business', l.company_name,
    'niche', (select n.name from public.niches n where n.id = l.niche_id),
    'stage', (select s.name from public.pipeline_stages s where s.id = l.stage_id),
    'outcome', l.status, 'temperature', l.temperature,
    'owner', private.display_name(l.owner_id),
    'source', coalesce((select s.name from public.lead_sources s where s.id = l.source_id), l.source),
    'created', private.mcp_ist(l.created_at), 'updated', private.mcp_ist(l.updated_at),
    'archived', case when l.archived_at is not null then true end,
    'next_follow_up', (select jsonb_build_object('due', private.mcp_ist(f.due_at), 'task', f.task,
        'assignee', private.display_name(f.assignee_id), 'overdue', f.due_at < now())
      from public.follow_ups f where f.lead_id = l.id and f.state = 'pending' order by f.due_at, f.id limit 1)))
$$;

create or replace function public.mcp_search_leads(
  p_token text, p_query text default null, p_stage text default null, p_outcome text default null,
  p_owner text default null, p_niche text default null, p_source text default null,
  p_created_from date default null, p_created_to date default null, p_overdue_only boolean default false,
  p_page integer default 1, p_page_size integer default 20
)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_c uuid := (private.mcp_company(p_token, 'leads')).company_id;
  v_size integer := private.mcp_page_size(p_page_size);
  v_offset integer := private.mcp_offset(p_page, p_page_size);
  v_q text := private.mcp_like(p_query);
  v_digits text := nullif(regexp_replace(coalesce(p_query, ''), '\D', '', 'g'), '');
  v_stage text := nullif(btrim(coalesce(p_stage, '')), '');
  v_owner text := private.mcp_like(p_owner);
  v_niche text := private.mcp_like(p_niche);
  v_source text := private.mcp_like(p_source);
  v_total bigint;
  v_items jsonb;
begin
  if p_outcome is not null and p_outcome not in ('open', 'won', 'lost') then
    raise exception 'invalid_outcome' using errcode = '22023';
  end if;
  if v_digits is not null and char_length(v_digits) < 4 then v_digits := null; end if;

  with m as materialized (
  select l.id, l.created_at from public.leads l
  where l.company_id = v_c and l.archived_at is null
    and (v_q is null or l.name ilike v_q or l.email ilike v_q or l.company_name ilike v_q
         or (v_digits is not null and l.phone_normalized like '%' || v_digits || '%'))
    and (v_stage is null or exists (select 1 from public.pipeline_stages s where s.id = l.stage_id and lower(s.name) = lower(v_stage)))
    and (p_outcome is null or l.status::text = p_outcome)
    and (v_owner is null or exists (select 1 from public.profiles p where p.id = l.owner_id and (p.display_name ilike v_owner or p.username ilike v_owner)))
    and (v_niche is null or exists (select 1 from public.niches n where n.id = l.niche_id and n.name ilike v_niche))
    and (v_source is null or l.source ilike v_source or exists (select 1 from public.lead_sources s where s.id = l.source_id and s.name ilike v_source))
    and (p_created_from is null or l.created_at >= (p_created_from::timestamp at time zone 'Asia/Kolkata'))
    and (p_created_to is null or l.created_at < ((p_created_to + 1)::timestamp at time zone 'Asia/Kolkata'))
    and (not coalesce(p_overdue_only, false) or exists (select 1 from public.follow_ups f
      where f.lead_id = l.id and f.state = 'pending' and f.due_at < now()))
  )
  select (select count(*) from m),
    (select coalesce(jsonb_agg(private.mcp_lead_row(l) order by l.created_at desc, l.id desc), '[]'::jsonb)
      from (select x.id from m x order by x.created_at desc, x.id desc limit v_size offset v_offset) t
      join public.leads l on l.id = t.id)
  into v_total, v_items;
  return jsonb_build_object('items', v_items, 'page', v_offset / v_size + 1, 'pageSize', v_size, 'total', v_total,
    'hasNextPage', v_offset + v_size < v_total);
end $$;

create or replace function public.mcp_get_lead(p_token text, p_lead_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_link public.mcp_links := private.mcp_company(p_token, 'leads');
  v_lead public.leads;
begin
  select * into v_lead from public.leads l where l.id = p_lead_id and l.company_id = v_link.company_id;
  if v_lead.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  return private.mcp_lead_row(v_lead) || jsonb_strip_nulls(jsonb_build_object(
    'created_by', private.display_name(v_lead.created_by),
    'archived_at', private.mcp_ist(v_lead.archived_at),
    'handed_over', case when v_lead.handoff_at is not null then jsonb_build_object('at', private.mcp_ist(v_lead.handoff_at),
      'by', private.display_name(v_lead.handoff_by), 'note', v_lead.handoff_note) end,
    'project', case when 'projects' = any(v_link.sections) then (select jsonb_build_object('id', p.id, 'code', p.code, 'name', p.name, 'status', p.status)
      from public.projects p where p.lead_id = v_lead.id and p.archived_at is null order by p.created_at limit 1) end,
    'follow_ups', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id', f.id, 'task', f.task, 'due', private.mcp_ist(f.due_at), 'state', f.state,
        'overdue', f.state = 'pending' and f.due_at < now(), 'assignee', private.display_name(f.assignee_id),
        'outcome', f.outcome, 'completed', private.mcp_ist(f.completed_at), 'cancelled', private.mcp_ist(f.cancelled_at)))
        order by f.due_at desc, f.id), '[]'::jsonb)
      from (select * from public.follow_ups x where x.lead_id = v_lead.id order by x.due_at desc limit 50) f),
    'timeline', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'at', private.mcp_ist(a.created_at), 'type', a.type, 'by', private.display_name(a.actor_id),
        'text', a.body, 'edited', case when a.edited_at is not null then true end,
        'details', case when a.meta = '{}'::jsonb then null else a.meta end))
        order by a.created_at desc, a.id desc), '[]'::jsonb)
      from (select * from public.lead_activities x where x.lead_id = v_lead.id order by x.created_at desc, x.id desc limit 100) a)
  ));
end $$;

create or replace function public.mcp_list_follow_ups(
  p_token text, p_when text default 'today', p_assignee text default null, p_page integer default 1, p_page_size integer default 20
)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_c uuid := (private.mcp_company(p_token, 'leads')).company_id;
  v_size integer := private.mcp_page_size(p_page_size);
  v_offset integer := private.mcp_offset(p_page, p_page_size);
  v_start timestamptz := private.ist_today()::timestamp at time zone 'Asia/Kolkata';
  v_who text := private.mcp_like(p_assignee);
  v_total bigint;
  v_items jsonb;
begin
  if p_when is null or p_when not in ('today', 'overdue', 'upcoming', 'all_pending', 'completed', 'cancelled') then
    raise exception 'invalid_when' using errcode = '22023';
  end if;
  -- Pending: soonest first. Completed / cancelled: latest first.
  with m as materialized (
  select f.id, case p_when
      when 'completed' then -extract(epoch from coalesce(f.completed_at, f.updated_at))
      when 'cancelled' then -extract(epoch from coalesce(f.cancelled_at, f.updated_at))
      else extract(epoch from f.due_at) end as k
  from public.follow_ups f join public.leads l on l.id = f.lead_id
  where l.company_id = v_c and l.archived_at is null
    and (v_who is null or exists (select 1 from public.profiles p where p.id = f.assignee_id and (p.display_name ilike v_who or p.username ilike v_who)))
    and case p_when
      when 'today' then f.state = 'pending' and f.due_at >= v_start and f.due_at < v_start + interval '1 day'
      when 'overdue' then f.state = 'pending' and f.due_at < now()
      when 'upcoming' then f.state = 'pending' and f.due_at >= now()
      when 'all_pending' then f.state = 'pending'
      when 'completed' then f.state = 'completed'
      else f.state = 'cancelled' end
  )
  select (select count(*) from m), (
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'id', f.id, 'lead_id', l.id, 'lead', l.name, 'phone', l.phone,
      'stage', (select s.name from public.pipeline_stages s where s.id = l.stage_id),
      'task', f.task, 'due', private.mcp_ist(f.due_at), 'state', f.state, 'overdue', f.state = 'pending' and f.due_at < now(),
      'assignee', private.display_name(f.assignee_id), 'outcome', f.outcome,
      'completed', private.mcp_ist(f.completed_at), 'cancelled', private.mcp_ist(f.cancelled_at)))
      order by t.k, t.id), '[]'::jsonb)
  from (select x.id, x.k from m x order by x.k, x.id limit v_size offset v_offset) t
  join public.follow_ups f on f.id = t.id join public.leads l on l.id = f.lead_id)
  into v_total, v_items;
  return jsonb_build_object('items', v_items, 'page', v_offset / v_size + 1, 'pageSize', v_size, 'total', v_total,
    'hasNextPage', v_offset + v_size < v_total);
end $$;

create or replace function public.mcp_lead_stats(
  p_token text, p_from date default null, p_to date default null, p_group_by text default 'stage'
)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_c uuid := (private.mcp_company(p_token, 'leads')).company_id;
  v_to date := coalesce(p_to, private.ist_today());
  v_from date := coalesce(p_from, coalesce(p_to, private.ist_today()) - 29);
begin
  if p_group_by is null or p_group_by not in ('stage', 'outcome', 'owner', 'niche', 'source', 'day', 'month') then
    raise exception 'invalid_group_by' using errcode = '22023';
  end if;
  if v_from > v_to or v_to - v_from > 1100 then
    raise exception 'invalid_range' using errcode = '22023';
  end if;
  return (
    with l as (
      select x.*, case p_group_by
          when 'stage' then (select s.name from public.pipeline_stages s where s.id = x.stage_id)
          when 'outcome' then x.status::text
          when 'owner' then private.display_name(x.owner_id)
          when 'niche' then (select n.name from public.niches n where n.id = x.niche_id)
          when 'source' then coalesce((select s.name from public.lead_sources s where s.id = x.source_id), x.source)
          when 'day' then to_char((x.created_at at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD')
          else to_char((x.created_at at time zone 'Asia/Kolkata')::date, 'YYYY-MM') end as k
      from public.leads x
      where x.company_id = v_c and x.archived_at is null
        and x.created_at >= (v_from::timestamp at time zone 'Asia/Kolkata')
        and x.created_at < ((v_to + 1)::timestamp at time zone 'Asia/Kolkata')
    )
    select jsonb_build_object(
      'created_between', jsonb_build_object('from', v_from, 'to', v_to),
      'note', 'Leads created in this date range (IST), grouped by their current ' || p_group_by
        || '. Outcome is the current one, not the one at the time.',
      'total', (select count(*) from l),
      'won', (select count(*) from l where l.status = 'won'),
      'lost', (select count(*) from l where l.status = 'lost'),
      'win_rate_closed', (select case when count(*) filter (where l.status in ('won', 'lost')) = 0 then null
        else round(100.0 * count(*) filter (where l.status = 'won') / count(*) filter (where l.status in ('won', 'lost')), 1) end from l),
      'groups', (select coalesce(jsonb_agg(jsonb_build_object('key', coalesce(g.k, '(none)'), 'total', g.n, 'open', g.o, 'won', g.w, 'lost', g.lo)
          order by case when p_group_by in ('day', 'month') then g.k end, g.n desc, g.k), '[]'::jsonb)
        from (select l.k, count(*) as n, count(*) filter (where l.status = 'open') as o,
          count(*) filter (where l.status = 'won') as w, count(*) filter (where l.status = 'lost') as lo
          from l group by l.k limit 400) g)
    ));
end $$;

-- ---------------------------------------------------------------------------
-- Projects (companies with the projects module)
-- ---------------------------------------------------------------------------
create or replace function private.mcp_project_row(p public.projects)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  with ph as (
    select x.*, (x.status not in ('done', 'skipped', 'in_review') and x.deadline < private.ist_today()) as late
    from public.project_phases x where x.project_id = p.id and x.archived_at is null
  )
  select jsonb_strip_nulls(jsonb_build_object(
    'id', p.id, 'code', p.code, 'name', p.name, 'status', p.status,
    'client', p.client_name, 'client_phone', p.client_phone, 'client_email', p.client_email, 'site_address', p.site_address,
    'start_date', p.start_date, 'end_date', p.end_date, 'original_end_date', p.original_end_date,
    'extended_by_days', case when p.end_date > p.original_end_date then p.end_date - p.original_end_date end,
    'completed_on', p.completed_on,
    'progress_percent', (select case when count(*) = 0 then 0
      else round(100.0 * count(*) filter (where ph.status in ('done', 'skipped')) / count(*)) end from ph),
    'current_phase', (select jsonb_build_object('name', ph.name, 'stage', ph.category, 'status', ph.status, 'deadline', ph.deadline,
        'owner', private.display_name(ph.owner_id), 'late', ph.late)
      from ph where ph.status not in ('done', 'skipped') order by ph.planned_start, ph.position, ph.id limit 1),
    'late_phases', (select count(*) from ph where ph.late),
    'archived', case when p.archived_at is not null then true end))
$$;

create or replace function public.mcp_list_projects(
  p_token text, p_query text default null, p_status text default null, p_page integer default 1, p_page_size integer default 20
)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_c uuid := (private.mcp_company(p_token, 'projects')).company_id;
  v_size integer := private.mcp_page_size(p_page_size);
  v_offset integer := private.mcp_offset(p_page, p_page_size);
  v_q text := private.mcp_like(p_query);
  v_total bigint;
begin
  if p_status is not null and p_status not in ('active', 'on_hold', 'completed', 'cancelled') then
    raise exception 'invalid_status' using errcode = '22023';
  end if;
  select count(*) into v_total from public.projects p
  where p.company_id = v_c and p.archived_at is null and (p_status is null or p.status::text = p_status)
    and (v_q is null or p.name ilike v_q or p.code ilike v_q or p.client_name ilike v_q or p.site_address ilike v_q);
  return jsonb_build_object(
    'items', coalesce((select jsonb_agg(private.mcp_project_row(p) order by p.start_date desc, p.id desc)
      from (select * from public.projects x
        where x.company_id = v_c and x.archived_at is null and (p_status is null or x.status::text = p_status)
          and (v_q is null or x.name ilike v_q or x.code ilike v_q or x.client_name ilike v_q or x.site_address ilike v_q)
        order by x.start_date desc, x.id desc limit v_size offset v_offset) p), '[]'::jsonb),
    'page', v_offset / v_size + 1, 'pageSize', v_size, 'total', v_total, 'hasNextPage', v_offset + v_size < v_total);
end $$;

create or replace function public.mcp_get_project(p_token text, p_project text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_link public.mcp_links := private.mcp_company(p_token, 'projects');
  v_p public.projects := private.mcp_project(v_link.company_id, p_project);
  v_money boolean := 'finance' = any(v_link.sections);
  v_value numeric;
  v_scheduled numeric;
  v_towards numeric;
begin
  if v_p.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_money then
    select f.contract_value into v_value from public.project_financials f where f.project_id = v_p.id;
    select coalesce(sum(m.amount), 0) into v_scheduled from public.project_payment_milestones m where m.project_id = v_p.id and m.archived_at is null;
    select coalesce(sum(x.amount), 0) into v_towards from public.project_payments x where x.project_id = v_p.id and x.archived_at is null and not x.is_extra;
  end if;
  return private.mcp_project_row(v_p) || jsonb_strip_nulls(jsonb_build_object(
    'lead_id', v_p.lead_id,
    'team', (select coalesce(jsonb_agg(jsonb_build_object('name', private.display_name(m.user_id), 'role', m.member_role) order by m.member_role, m.added_at), '[]'::jsonb)
      from public.project_members m where m.project_id = v_p.id and m.removed_at is null and m.member_role <> 'client'),
    'phases', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'name', ph.name, 'stage', ph.category, 'status', ph.status, 'owner', private.display_name(ph.owner_id),
        'planned_start', ph.planned_start, 'deadline', ph.deadline, 'actual_start', ph.actual_start, 'submitted_on', ph.submitted_on,
        'late', ph.status not in ('done', 'skipped', 'in_review') and ph.deadline < private.ist_today(),
        'needs_client_approval', ph.needs_client_approval, 'remark', ph.remark))
        order by ph.planned_start, ph.position, ph.id), '[]'::jsonb)
      from public.project_phases ph where ph.project_id = v_p.id and ph.archived_at is null),
    'site_visits', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'when', private.mcp_ist(v.scheduled_at), 'purpose', v.purpose, 'status', v.status,
        'assigned_to', private.display_name(v.assigned_to), 'outcome', v.outcome, 'measurements', v.measurements))
        order by v.scheduled_at desc), '[]'::jsonb)
      from (select * from public.site_visits x where x.project_id = v_p.id order by x.scheduled_at desc limit 20) v),
    'files', (select count(*) from public.project_files f where f.project_id = v_p.id and f.archived_at is null),
    'money', case when v_money then jsonb_build_object(
      'contract_value', v_value,
      'area_sqft', (select f.area_sqft from public.project_financials f where f.project_id = v_p.id),
      'rate_per_sqft', (select f.rate_per_sqft from public.project_financials f where f.project_id = v_p.id),
      'scheduled', v_scheduled,
      'received', (select coalesce(sum(x.amount), 0) from public.project_payments x where x.project_id = v_p.id and x.archived_at is null),
      'extra_outside_schedule', (select coalesce(sum(x.amount), 0) from public.project_payments x where x.project_id = v_p.id and x.archived_at is null and x.is_extra),
      'schedule_still_due', greatest(v_scheduled - v_towards, 0),
      'paid_ahead', greatest(v_towards - v_scheduled, 0),
      'milestones', coalesce((select jsonb_agg(private.milestone_json(m, true) order by m.position, m.id)
        from public.project_payment_milestones m where m.project_id = v_p.id and m.archived_at is null), '[]'::jsonb),
      'payments', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('amount', x.amount, 'paid_on', x.paid_on, 'mode', x.mode,
          'reference', x.reference, 'notes', x.notes, 'extra', x.is_extra,
          'part', (select m.label from public.project_payment_milestones m where m.id = x.milestone_id),
          'received_by', private.display_name(x.received_by))) order by x.paid_on desc, x.created_at desc)
        from (select * from public.project_payments y where y.project_id = v_p.id and y.archived_at is null
          order by y.paid_on desc, y.created_at desc limit 100) x), '[]'::jsonb)) end
  ));
end $$;

-- Files and folders of one project (or one folder of it).
create or replace function public.mcp_project_files(
  p_token text, p_project text, p_folder_id uuid default null, p_query text default null,
  p_page integer default 1, p_page_size integer default 50
)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_link public.mcp_links := private.mcp_company(p_token, 'projects');
  v_p public.projects := private.mcp_project(v_link.company_id, p_project);
  v_money boolean := 'finance' = any(v_link.sections);
  v_size integer := private.mcp_page_size(p_page_size);
  v_offset integer := private.mcp_offset(p_page, p_page_size);
  v_q text := private.mcp_like(p_query);
  v_total bigint;
  v_items jsonb;
begin
  if v_p.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if p_folder_id is not null and not exists (
      select 1 from public.project_folders f, private.mcp_folder_flags(f.id) fl
      where f.id = p_folder_id and f.project_id = v_p.id and not fl.archived and (v_money or not fl.restricted)) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;

  with vis as materialized (select x.id from private.mcp_visible_folders(array[v_p.id], v_money) x),
  m as materialized (
  select f.id, f.updated_at from public.project_files f
  where f.project_id = v_p.id and f.archived_at is null and f.folder_id in (select vis.id from vis)
    and (p_folder_id is null or f.folder_id in (select s.id from private.project_folder_subtree(p_folder_id) s))
    and (v_q is null or f.name ilike v_q)
  )
  select (select count(*) from m), (
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'file_id', f.id, 'name', f.name, 'kind', f.kind,
      'folder', (select d.name from public.project_folders d where d.id = f.folder_id), 'folder_id', f.folder_id,
      'version', v.version_no, 'review_status', v.status, 'type', v.mime_type, 'size_bytes', v.size_bytes,
      'uploaded_by', private.display_name(v.uploaded_by), 'uploaded', private.mcp_ist(v.created_at),
      'note', v.note, 'client_comment', v.client_comment))
      order by t.updated_at desc, t.id), '[]'::jsonb)
  from (select x.id, x.updated_at from m x order by x.updated_at desc, x.id limit v_size offset v_offset) t
  join public.project_files f on f.id = t.id
  left join public.project_file_versions v on v.id = f.current_version_id)
  into v_total, v_items;

  return jsonb_build_object(
    'project', jsonb_build_object('id', v_p.id, 'code', v_p.code, 'name', v_p.name),
    'folders', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', d.id, 'name', d.name, 'parent_id', d.parent_id,
        'files', (select count(*) from public.project_files x where x.folder_id = d.id and x.archived_at is null)))
        order by d.parent_id nulls first, d.position, d.name), '[]'::jsonb)
      from public.project_folders d
      where d.id in (select x.id from private.mcp_visible_folders(array[v_p.id], v_money) x)),
    'items', v_items, 'page', v_offset / v_size + 1, 'pageSize', v_size, 'total', v_total,
    'hasNextPage', v_offset + v_size < v_total);
end $$;

-- Files by name across every project of the company.
create or replace function public.mcp_search_files(p_token text, p_query text, p_page integer default 1, p_page_size integer default 20)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_link public.mcp_links := private.mcp_company(p_token, 'projects');
  v_money boolean := 'finance' = any(v_link.sections);
  v_size integer := private.mcp_page_size(p_page_size);
  v_offset integer := private.mcp_offset(p_page, p_page_size);
  v_q text := private.mcp_like(p_query);
  v_total bigint;
  v_items jsonb;
begin
  if v_q is null then
    raise exception 'query_required' using errcode = '22023';
  end if;
  with m as materialized (
  select f.id, f.updated_at, f.project_id, f.folder_id from public.project_files f
  join public.projects p on p.id = f.project_id and p.company_id = v_link.company_id and p.archived_at is null
  where f.archived_at is null and f.name ilike v_q
  ), ok as materialized (
  -- Folder trees of only the projects that have a match.
  select m.id, m.updated_at from m
  where m.folder_id in (select x.id from private.mcp_visible_folders(
    (select array_agg(distinct y.project_id) from m y), v_money) x)
  )
  select (select count(*) from ok), (
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'file_id', f.id, 'name', f.name, 'project_id', p.id, 'project_code', p.code, 'project', p.name,
      'folder', (select d.name from public.project_folders d where d.id = f.folder_id),
      'version', v.version_no, 'review_status', v.status, 'type', v.mime_type, 'size_bytes', v.size_bytes,
      'uploaded', private.mcp_ist(v.created_at)))
      order by t.updated_at desc, t.id), '[]'::jsonb)
  from (select x.id, x.updated_at from ok x order by x.updated_at desc, x.id limit v_size offset v_offset) t
  join public.project_files f on f.id = t.id
  join public.projects p on p.id = f.project_id
  left join public.project_file_versions v on v.id = f.current_version_id)
  into v_total, v_items;
  return jsonb_build_object('items', v_items, 'page', v_offset / v_size + 1, 'pageSize', v_size, 'total', v_total,
    'hasNextPage', v_offset + v_size < v_total);
end $$;

-- What the server needs to read one file version (the current one unless a number is given).
create or replace function public.mcp_file_version(p_token text, p_file_id uuid, p_version_no integer default null)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_link public.mcp_links := private.mcp_company(p_token, 'projects');
  v_money boolean := 'finance' = any(v_link.sections);
  v_file public.project_files;
  v_ver public.project_file_versions;
  v_flags record;
begin
  select f.* into v_file from public.project_files f
  join public.projects p on p.id = f.project_id and p.company_id = v_link.company_id and p.archived_at is null
  where f.id = p_file_id and f.archived_at is null;
  if v_file.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  select * into v_flags from private.mcp_folder_flags(v_file.folder_id);
  if v_flags.archived or (v_flags.restricted and not v_money) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if p_version_no is null then
    select * into v_ver from public.project_file_versions v where v.id = v_file.current_version_id;
  else
    select * into v_ver from public.project_file_versions v where v.file_id = v_file.id and v.version_no = p_version_no;
  end if;
  if v_ver.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  return jsonb_build_object(
    'file_id', v_file.id, 'name', v_file.name, 'project_id', v_file.project_id, 'version_id', v_ver.id, 'version', v_ver.version_no,
    'versions', (select count(*) from public.project_file_versions v where v.file_id = v_file.id),
    'review_status', v_ver.status, 'storage_path', v_ver.storage_path, 'mime_type', v_ver.mime_type,
    'original_name', v_ver.original_name, 'size_bytes', v_ver.size_bytes,
    'uploaded_by', private.display_name(v_ver.uploaded_by), 'uploaded', private.mcp_ist(v_ver.created_at),
    'project_code', (select p.code from public.projects p where p.id = v_file.project_id),
    'folder', (select d.name from public.project_folders d where d.id = v_file.folder_id),
    'file_link_minutes', v_link.file_link_minutes);
end $$;

-- ---------------------------------------------------------------------------
-- Finance (the books the company's admins see: its finance group)
-- ---------------------------------------------------------------------------
create or replace function public.mcp_finance(p_token text, p_from date default null, p_to date default null)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_books uuid[] := private.mcp_finance_companies((private.mcp_company(p_token, 'finance')).company_id);
  v_month date := date_trunc('month', private.ist_today())::date;
  v_to date := coalesce(p_to, (v_month + interval '1 month - 1 day')::date);
  v_from date := coalesce(p_from, (date_trunc('month', coalesce(p_to, private.ist_today())) - interval '11 months')::date);
begin
  if v_from > v_to or v_to - v_from > 1830 then
    raise exception 'invalid_range' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'range', jsonb_build_object('from', v_from, 'to', v_to),
    'currency', 'INR',
    'note', 'Capital = money contributed to the business (not revenue). Expenses = operating costs. There is no income or profit data.',
    'capital_total_all_time', (select coalesce(sum(e.amount), 0) from public.capital_entries e where e.company_id = any(v_books) and e.archived_at is null),
    'capital_in_range', (select coalesce(sum(e.amount), 0) from public.capital_entries e where e.company_id = any(v_books) and e.archived_at is null
      and e.entry_date between v_from and v_to),
    'expenses_in_range', (select coalesce(sum(e.amount), 0) from public.expenses e where e.company_id = any(v_books) and e.archived_at is null
      and e.expense_date between v_from and v_to),
    'expenses_this_month', (select coalesce(sum(e.amount), 0) from public.expenses e where e.company_id = any(v_books) and e.archived_at is null
      and e.expense_date >= v_month and e.expense_date < (v_month + interval '1 month')::date),
    'expenses_by_month', (select coalesce(jsonb_agg(jsonb_build_object('month', to_char(t.m, 'YYYY-MM'), 'total', t.total) order by t.m), '[]'::jsonb)
      from (select date_trunc('month', e.expense_date)::date as m, sum(e.amount) as total from public.expenses e
        where e.company_id = any(v_books) and e.archived_at is null and e.expense_date between v_from and v_to group by 1) t),
    'expenses_by_category', (select coalesce(jsonb_agg(jsonb_build_object('category', t.category, 'total', t.total) order by t.total desc), '[]'::jsonb)
      from (select coalesce(c.name, e.category) as category, sum(e.amount) as total from public.expenses e
        left join public.expense_categories c on c.id = e.category_id
        where e.company_id = any(v_books) and e.archived_at is null and e.expense_date between v_from and v_to group by 1) t),
    'capital_by_contributor', (select coalesce(jsonb_agg(jsonb_build_object('contributor', t.contributor, 'total', t.total) order by t.total desc), '[]'::jsonb)
      from (select e.contributor, sum(e.amount) as total from public.capital_entries e
        where e.company_id = any(v_books) and e.archived_at is null and e.entry_date between v_from and v_to group by 1) t));
end $$;

create or replace function public.mcp_list_finance_entries(
  p_token text, p_kind text default 'expense', p_from date default null, p_to date default null,
  p_category text default null, p_query text default null, p_page integer default 1, p_page_size integer default 20
)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_c uuid := (private.mcp_company(p_token, 'finance')).company_id;
  v_books uuid[] := private.mcp_finance_companies(v_c);
  v_size integer := private.mcp_page_size(p_page_size);
  v_offset integer := private.mcp_offset(p_page, p_page_size);
  v_cat text := private.mcp_like(p_category);
  v_q text := private.mcp_like(p_query);
  v_total bigint;
  v_items jsonb;
begin
  if p_kind is null or p_kind not in ('expense', 'capital') then
    raise exception 'invalid_kind' using errcode = '22023';
  end if;
  if p_kind = 'expense' then
    select count(*) into v_total from public.expenses e left join public.expense_categories c on c.id = e.category_id
    where e.company_id = any(v_books) and e.archived_at is null
      and (p_from is null or e.expense_date >= p_from) and (p_to is null or e.expense_date <= p_to)
      and (v_cat is null or coalesce(c.name, e.category) ilike v_cat)
      and (v_q is null or e.description ilike v_q or e.item ilike v_q);
    select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'date', t.expense_date, 'category', t.category, 'amount', t.amount, 'item', t.item, 'quantity', t.quantity,
        'description', t.description, 'payment_mode', t.payment_mode, 'recurring', case when t.recurrence_id is not null then true end,
        'company', case when t.company_id <> v_c then (select x.name from public.companies x where x.id = t.company_id) end,
        'added_by', private.display_name(t.created_by)))
        order by t.expense_date desc, t.created_at desc, t.id), '[]'::jsonb) into v_items
    from (select e.*, coalesce(c.name, e.category) as category_name from public.expenses e
      left join public.expense_categories c on c.id = e.category_id
      where e.company_id = any(v_books) and e.archived_at is null
        and (p_from is null or e.expense_date >= p_from) and (p_to is null or e.expense_date <= p_to)
        and (v_cat is null or coalesce(c.name, e.category) ilike v_cat)
        and (v_q is null or e.description ilike v_q or e.item ilike v_q)
      order by e.expense_date desc, e.created_at desc, e.id limit v_size offset v_offset) t;
  else
    select count(*) into v_total from public.capital_entries e
    where e.company_id = any(v_books) and e.archived_at is null
      and (p_from is null or e.entry_date >= p_from) and (p_to is null or e.entry_date <= p_to)
      and (v_q is null or e.contributor ilike v_q or e.description ilike v_q or e.item ilike v_q);
    select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'date', t.entry_date, 'contributor', t.contributor, 'amount', t.amount, 'item', t.item, 'quantity', t.quantity,
        'description', t.description, 'payment_mode', t.payment_mode,
        'company', case when t.company_id <> v_c then (select x.name from public.companies x where x.id = t.company_id) end,
        'added_by', private.display_name(t.created_by)))
        order by t.entry_date desc, t.created_at desc, t.id), '[]'::jsonb) into v_items
    from (select e.* from public.capital_entries e
      where e.company_id = any(v_books) and e.archived_at is null
        and (p_from is null or e.entry_date >= p_from) and (p_to is null or e.entry_date <= p_to)
        and (v_q is null or e.contributor ilike v_q or e.description ilike v_q or e.item ilike v_q)
      order by e.entry_date desc, e.created_at desc, e.id limit v_size offset v_offset) t;
  end if;
  return jsonb_build_object('kind', p_kind, 'items', v_items, 'page', v_offset / v_size + 1, 'pageSize', v_size, 'total', v_total,
    'hasNextPage', v_offset + v_size < v_total);
end $$;

-- ---------------------------------------------------------------------------
-- Retention: usage rows older than 90 days
-- ---------------------------------------------------------------------------
create or replace function private.cleanup_mcp_link_uses()
returns void
language sql security definer set search_path = ''
as $$ delete from public.mcp_link_uses u where u.at < now() - interval '90 days' $$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'crm-mcp-uses-cleanup';
    perform cron.schedule('crm-mcp-uses-cleanup', '47 3 * * *', 'select private.cleanup_mcp_link_uses()');
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function
  private.mcp_hash(text), private.mcp_admin_of(uuid, uuid), private.mcp_live_link(text), private.mcp_company(text, text),
  private.mcp_ist(timestamptz), private.mcp_place(text), private.mcp_page_size(integer), private.mcp_offset(integer, integer),
  private.mcp_like(text), private.mcp_folder_flags(uuid), private.mcp_visible_folders(uuid[], boolean), private.mcp_finance_companies(uuid), private.mcp_project(uuid, text),
  private.mcp_check_settings(text[], integer, integer, integer), private.mcp_link_json(public.mcp_links),
  private.mcp_lead_row(public.leads), private.mcp_project_row(public.projects), private.cleanup_mcp_link_uses()
from public, anon, authenticated;

-- Admin functions: signed-in users (each checks for an active admin of the current company).
revoke all on function
  public.create_mcp_link(text, text[], integer, integer, integer, boolean),
  public.update_mcp_link(uuid, text, text[], integer, integer, integer, boolean, boolean),
  public.revoke_mcp_link(uuid), public.list_mcp_links(), public.mcp_link_uses(uuid, integer, integer)
from public, anon;
grant execute on function
  public.create_mcp_link(text, text[], integer, integer, integer, boolean),
  public.update_mcp_link(uuid, text, text[], integer, integer, integer, boolean, boolean),
  public.revoke_mcp_link(uuid), public.list_mcp_links(), public.mcp_link_uses(uuid, integer, integer)
to authenticated;

-- The MCP route only (service role).
revoke all on function
  public.mcp_check(text, text, text, text),
  public.mcp_overview(text), public.mcp_team(text),
  public.mcp_search_leads(text, text, text, text, text, text, text, date, date, boolean, integer, integer),
  public.mcp_get_lead(text, uuid),
  public.mcp_list_follow_ups(text, text, text, integer, integer),
  public.mcp_lead_stats(text, date, date, text),
  public.mcp_list_projects(text, text, text, integer, integer),
  public.mcp_get_project(text, text),
  public.mcp_project_files(text, text, uuid, text, integer, integer),
  public.mcp_search_files(text, text, integer, integer),
  public.mcp_file_version(text, uuid, integer),
  public.mcp_finance(text, date, date),
  public.mcp_list_finance_entries(text, text, date, date, text, text, integer, integer)
from public, anon, authenticated;
grant execute on function
  public.mcp_check(text, text, text, text),
  public.mcp_overview(text), public.mcp_team(text),
  public.mcp_search_leads(text, text, text, text, text, text, text, date, date, boolean, integer, integer),
  public.mcp_get_lead(text, uuid),
  public.mcp_list_follow_ups(text, text, text, integer, integer),
  public.mcp_lead_stats(text, date, date, text),
  public.mcp_list_projects(text, text, text, integer, integer),
  public.mcp_get_project(text, text),
  public.mcp_project_files(text, text, uuid, text, integer, integer),
  public.mcp_search_files(text, text, integer, integer),
  public.mcp_file_version(text, uuid, integer),
  public.mcp_finance(text, date, date),
  public.mcp_list_finance_entries(text, text, date, date, text, text, integer, integer)
to service_role;

notify pgrst, 'reload schema';
