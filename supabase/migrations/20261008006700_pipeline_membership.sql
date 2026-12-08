-- Pipeline membership (companies with the `projects` feature, e.g. Star Gardens).
--
-- A lead is NOT on the Pipeline page by default there. The Pipeline button next to a lead's star and pin
-- adds it (and takes it off again). A lead with a project stays on the page anyway (it is the journey's end).
-- Companies without the projects module keep the old behaviour: every lead is on the Pipeline page.
--
-- Additive: two nullable columns (no rewrite), one partial index, one new function;
-- private.pipeline_rows and public.list_leads are replaced with the same signatures (grants kept).

alter table public.leads
  add column if not exists pipeline_added_at timestamptz,
  add column if not exists pipeline_added_by uuid references public.profiles (id) on delete set null;

create index if not exists leads_in_pipeline_idx on public.leads (company_id)
  where pipeline_added_at is not null and archived_at is null;

-- Lead users (admin: any lead of the company; sales: their own) add a lead to the pipeline or take it off.
create or replace function public.set_lead_in_pipeline(p_lead_id uuid, p_on boolean)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_lead public.leads%rowtype;
begin
  if not private.is_lead_user() or not private.can_access_lead(p_lead_id) then
    perform private.raise_forbidden();
  end if;
  select * into v_lead from public.leads where id = p_lead_id for update;
  if not found or v_lead.archived_at is not null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not exists (select 1 from public.companies c where c.id = v_lead.company_id and 'projects' = any(c.features)) then
    perform private.raise_forbidden();
  end if;

  if coalesce(p_on, false) and v_lead.pipeline_added_at is null then
    update public.leads set pipeline_added_at = now(), pipeline_added_by = (select auth.uid()) where id = p_lead_id;
  elsif not coalesce(p_on, false) and v_lead.pipeline_added_at is not null then
    update public.leads set pipeline_added_at = null, pipeline_added_by = null where id = p_lead_id;
  end if;
  return jsonb_build_object('in_pipeline', coalesce(p_on, false));
end $$;

revoke all on function public.set_lead_in_pipeline(uuid, boolean) from public, anon;
grant execute on function public.set_lead_in_pipeline(uuid, boolean) to authenticated;

-- Same as 20261008006400, plus: in a projects company only leads added to the pipeline (or with a project).
create or replace function private.pipeline_rows(p_owner_id uuid, p_from timestamptz, p_to timestamptz)
returns table (
  lead_id uuid, name text, phone text, owner_id uuid, stage_id uuid, step text,
  lost_reason text, lost_note text, handoff_at timestamptz, created_at timestamptz, updated_at timestamptz,
  project_id uuid, project_code text, project_status text, project_step text, project_phase text,
  phases_done integer, phases_total integer, project_step_pos integer
)
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_role public.app_role := private.app_role();
  v_uid uuid := (select auth.uid());
  v_company uuid := private.current_company_id();
  v_first uuid;
  v_opt_in boolean;
begin
  if v_role is null or v_role not in ('admin', 'sales') then
    perform private.raise_forbidden();
  end if;
  if v_role <> 'admin' then
    p_owner_id := v_uid;
  end if;
  select s.id into v_first from public.pipeline_stages s
  where s.company_id = v_company and s.archived_at is null and s.kind = 'open'
  order by s.position, s.id limit 1;
  v_opt_in := exists (select 1 from public.companies c where c.id = v_company and 'projects' = any(c.features));

  return query
  select l.id, l.name, l.phone_normalized, l.owner_id, l.stage_id,
    case
      when pj.id is not null then 'project'
      when s.kind = 'lost' then 'lost'
      when s.kind = 'won' or l.handoff_at is not null then 'qualified'
      when l.stage_id = v_first then 'new'
      when exists (select 1 from public.follow_ups f where f.lead_id = l.id and f.state = 'pending') then 'follow_up'
      else 'contacted'
    end,
    l.lost_reason, l.lost_note, l.handoff_at, l.created_at, l.updated_at,
    pj.id, pj.code, pj.status::text,
    case
      when pj.id is null then null
      when pj.status = 'cancelled' then 'Cancelled'
      when pj.status = 'completed' or cur.id is null then 'Completed'
      else cur.category
    end,
    cur.name, cnt.done, cnt.total,
    case
      when pj.id is null then null
      when pj.status in ('completed', 'cancelled') or cur.id is null then 100000
      else cur.position
    end
  from public.leads l
  join public.pipeline_stages s on s.id = l.stage_id
  left join public.projects pj on pj.lead_id = l.id and pj.archived_at is null
  left join lateral (
    select ph.id, ph.category, ph.name, ph.position from public.project_phases ph
    where ph.project_id = pj.id and ph.archived_at is null and ph.status not in ('done', 'skipped')
    order by ph.position, ph.id limit 1
  ) cur on pj.id is not null
  left join lateral (
    select (count(*) filter (where ph.status in ('done', 'skipped')))::integer as done, count(*)::integer as total
    from public.project_phases ph where ph.project_id = pj.id and ph.archived_at is null
  ) cnt on pj.id is not null
  where l.company_id = v_company
    and l.archived_at is null
    and (p_owner_id is null or l.owner_id = p_owner_id)
    and (p_from is null or l.created_at >= p_from)
    and (p_to is null or l.created_at < p_to)
    and (not v_opt_in or l.pipeline_added_at is not null or pj.id is not null);
end $$;

-- Same as 20261008005700, plus 'in_pipeline' on each item.
create or replace function public.list_leads(
  p_search text default null,
  p_stage_ids uuid[] default null,
  p_niche_id uuid default null,
  p_owner_id uuid default null,
  p_created_from timestamptz default null,
  p_created_to timestamptz default null,
  p_overdue_only boolean default false,
  p_archived boolean default false,
  p_sort text default 'created_at',
  p_dir text default 'desc',
  p_limit integer default 20,
  p_offset integer default 0,
  p_starred_only boolean default false,
  p_temperature public.lead_temperature default null,
  p_starred_by uuid default null,
  p_source text default null
)
returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_role public.app_role := private.app_role();
  v_page jsonb;
  v_items jsonb;
  v_pinned bigint;
begin
  if v_role is null or v_role not in ('admin', 'sales') then
    perform private.raise_forbidden();
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'invalid_limit' using errcode = '22023';
  end if;

  v_page := private.lead_list_page(p_search, p_stage_ids, p_niche_id, p_owner_id, p_created_from, p_created_to,
    p_overdue_only, p_archived, p_sort, p_dir, p_starred_only, p_temperature, p_starred_by, p_limit, p_offset, true, p_source);

  -- Next follow-up, niche and owner only for the page's <= 100 rows.
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', l.id, 'name', l.name, 'company_name', l.company_name, 'phone', l.phone, 'email', l.email, 'status', l.status, 'stage_id', l.stage_id,
      'source', l.source, 'source_name', ls.name, 'temperature', l.temperature,
      'niche', jsonb_build_object('id', n.id, 'name', n.name),
      'owner', jsonb_build_object('id', o.id, 'display_name', o.display_name),
      'next_follow_up_at', nf.next_due, 'overdue', coalesce(nf.overdue, false),
      'created_at', l.created_at, 'updated_at', l.updated_at,
      'archived_at', l.archived_at, 'version', l.version,
      'starred', r.value -> 'starred', 'pinned_at', r.value -> 'pinned_at',
      'in_pipeline', l.pipeline_added_at is not null
    ) order by r.ord), '[]'::jsonb)
    into v_items
    from jsonb_array_elements(v_page -> 'rows') with ordinality as r(value, ord)
    join public.leads l on l.id = (r.value ->> 'id')::uuid
    left join lateral (
      select min(f.due_at) as next_due, bool_or(f.due_at < now()) as overdue
      from public.follow_ups f
      where f.lead_id = l.id and f.state = 'pending'
    ) nf on true
    join public.niches n on n.id = l.niche_id
    join public.profiles o on o.id = l.owner_id
    left join public.lead_sources ls on ls.id = l.source_id;

  select count(*) into v_pinned from public.lead_stars s
    where s.user_id = (select auth.uid()) and s.pinned_at is not null;

  return jsonb_build_object('items', v_items, 'total', (v_page ->> 'total')::bigint, 'pinned_count', v_pinned);
end $$;
