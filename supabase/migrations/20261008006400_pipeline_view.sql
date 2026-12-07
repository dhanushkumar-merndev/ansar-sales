-- Pipeline page: one simple journey per lead.
--
--   New → Contacted → Follow-up → Qualified → (projects module) the project's current phase category
--                              ↘ Lost (with a reason)
--
-- The step is derived on read, never stored:
--   project   the lead has a (non-archived) project
--   lost      its stage is a "lost" stage
--   qualified its stage is a "won" stage, or it was handed to the admins (handoff_lead)
--   new       it is still in the company's first open stage
--   follow_up it has a pending follow-up
--   contacted anything else that is still open
--
-- Additive only: two nullable columns on leads (no rewrite), one small trigger, new functions.
-- Nothing existing is re-created.

-- ---------------------------------------------------------------------------
-- Lost reason
-- ---------------------------------------------------------------------------
alter table public.leads
  add column if not exists lost_reason text
    check (lost_reason is null or lost_reason in ('price', 'not_interested', 'no_budget', 'went_elsewhere', 'not_reachable', 'other')),
  add column if not exists lost_note text
    check (lost_note is null or char_length(lost_note) <= 500);

create index if not exists leads_lost_reason_idx on public.leads (company_id, lost_reason)
  where lost_reason is not null and archived_at is null;

create or replace function private.lost_reason_label(p_reason text)
returns text
language sql immutable
as $$
  select case p_reason
    when 'price' then 'Price'
    when 'not_interested' then 'Not interested'
    when 'no_budget' then 'No budget'
    when 'went_elsewhere' then 'Went elsewhere'
    when 'not_reachable' then 'Not reachable'
    when 'other' then 'Other'
  end
$$;

-- A lead that leaves its lost stage (reopened) drops the old reason.
create or replace function private.leads_clear_lost_reason()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.stage_id is distinct from old.stage_id
     and (new.lost_reason is not null or new.lost_note is not null)
     and new.lost_reason is not distinct from old.lost_reason
     and not exists (select 1 from public.pipeline_stages s where s.id = new.stage_id and s.kind = 'lost') then
    new.lost_reason := null;
    new.lost_note := null;
  end if;
  return new;
end $$;

drop trigger if exists leads_clear_lost_reason on public.leads;
create trigger leads_clear_lost_reason before update of stage_id on public.leads
  for each row execute function private.leads_clear_lost_reason();

-- Lead users (admin: any lead of the company; sales: their own): move a lead to a lost stage with
-- a reason, in one transaction. The reason is also written to the timeline as a note.
create or replace function public.set_lead_lost(p_lead_id uuid, p_stage_id uuid, p_reason text, p_note text default null)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_lead public.leads%rowtype;
  v_note text := left(private.clean_label(p_note), 500);
begin
  if not private.is_lead_user() or not private.can_access_lead(p_lead_id) then
    perform private.raise_forbidden();
  end if;
  if private.lost_reason_label(p_reason) is null then
    raise exception 'invalid_lost_reason' using errcode = '22023';
  end if;
  select * into v_lead from public.leads where id = p_lead_id for update;
  if not found or v_lead.archived_at is not null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not exists (
    select 1 from public.pipeline_stages s
    where s.id = p_stage_id and s.company_id = v_lead.company_id and s.archived_at is null and s.kind = 'lost'
  ) then
    raise exception 'invalid_stage' using errcode = '22023';
  end if;

  if v_lead.stage_id is distinct from p_stage_id then
    update public.leads set stage_id = p_stage_id where id = p_lead_id;
  end if;
  update public.leads set lost_reason = p_reason, lost_note = v_note where id = p_lead_id;
  insert into public.lead_activities (lead_id, actor_id, type, body)
  values (p_lead_id, (select auth.uid()), 'note',
    'Lost reason: ' || private.lost_reason_label(p_reason) || coalesce(' — ' || v_note, ''));
end $$;

-- ---------------------------------------------------------------------------
-- Derived pipeline rows (scope: admin = whole company, sales = own leads; archived leads excluded)
-- ---------------------------------------------------------------------------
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
    and (p_to is null or l.created_at < p_to);
end $$;

revoke all on function private.pipeline_rows(uuid, timestamptz, timestamptz) from public, anon, authenticated;

-- Counts for the graph: steps, lost reasons and (projects module) project phase categories.
create or replace function public.pipeline_summary(p_owner_id uuid default null, p_from timestamptz default null, p_to timestamptz default null)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if p_from is not null and p_to is not null and p_to <= p_from then
    raise exception 'invalid_range' using errcode = '22023';
  end if;
  return (
    with r as materialized (select * from private.pipeline_rows(p_owner_id, p_from, p_to))
    select jsonb_build_object(
      'total', (select count(*) from r),
      'steps', (select jsonb_build_object(
          'new', count(*) filter (where step = 'new'),
          'contacted', count(*) filter (where step = 'contacted'),
          'follow_up', count(*) filter (where step = 'follow_up'),
          'qualified', count(*) filter (where step = 'qualified'),
          'project', count(*) filter (where step = 'project'),
          'lost', count(*) filter (where step = 'lost')) from r),
      'lost_reasons', (select coalesce(jsonb_agg(jsonb_build_object('reason', x.reason, 'count', x.n) order by x.n desc, x.reason), '[]'::jsonb)
        from (select coalesce(lost_reason, 'none') as reason, count(*) as n from r where step = 'lost' group by 1) x),
      'project_steps', (select coalesce(jsonb_agg(jsonb_build_object('step', x.project_step, 'count', x.n) order by x.pos, x.project_step), '[]'::jsonb)
        from (select project_step, count(*) as n, min(project_step_pos) as pos from r where step = 'project' group by 1) x)
    )
  );
end $$;

-- One page of leads with their journey; newest activity first.
create or replace function public.list_pipeline(
  p_step text default null,
  p_lost_reason text default null,
  p_project_step text default null,
  p_search text default null,
  p_owner_id uuid default null,
  p_limit integer default 20,
  p_offset integer default 0
)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_term text := private.clean_label(p_search);
  v_pattern text;
  v_digits text;
begin
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'invalid_limit' using errcode = '22023';
  end if;
  if p_offset is null or p_offset < 0 or p_offset > 1000000 then
    raise exception 'invalid_offset' using errcode = '22023';
  end if;
  if p_step is not null and p_step not in ('new', 'contacted', 'follow_up', 'qualified', 'project', 'lost') then
    raise exception 'invalid_step' using errcode = '22023';
  end if;
  if p_lost_reason is not null and p_lost_reason <> 'none' and private.lost_reason_label(p_lost_reason) is null then
    raise exception 'invalid_lost_reason' using errcode = '22023';
  end if;
  if v_term is not null and char_length(v_term) > 100 then
    raise exception 'search_too_long' using errcode = '22023';
  end if;
  if v_term is not null then
    v_pattern := '%' || private.escape_like(v_term) || '%';
    v_digits := regexp_replace(v_term, '\D', '', 'g');
    v_digits := case when char_length(v_digits) >= 3 then '%' || v_digits || '%' end;
  end if;

  return (
    with r as materialized (
      select * from private.pipeline_rows(p_owner_id, null, null) r
      where (p_step is null or r.step = p_step)
        and (p_lost_reason is null or coalesce(r.lost_reason, 'none') = p_lost_reason)
        and (p_project_step is null or r.project_step = p_project_step)
        and (v_pattern is null or r.name ilike v_pattern or (v_digits is not null and r.phone like v_digits))
    )
    select jsonb_build_object(
      'total', (select count(*) from r),
      'items', (
        select coalesce(jsonb_agg(x order by x.updated_at desc, x.id desc), '[]'::jsonb)
        from (
          select r.lead_id as id, r.name, r.phone, r.step, r.updated_at, r.created_at, r.handoff_at,
            r.lost_reason, r.lost_note,
            jsonb_build_object('id', r.owner_id, 'display_name', private.display_name(r.owner_id)) as owner,
            (select jsonb_build_object('id', s.id, 'name', s.name, 'color', s.color, 'kind', s.kind)
             from public.pipeline_stages s where s.id = r.stage_id) as stage,
            (select min(f.due_at) from public.follow_ups f where f.lead_id = r.lead_id and f.state = 'pending') as next_follow_up,
            case when r.project_id is null then null else jsonb_build_object(
              'id', r.project_id, 'code', r.project_code, 'status', r.project_status, 'step', r.project_step,
              'phase', r.project_phase, 'done', r.phases_done, 'total', r.phases_total) end as project
          from r
          order by r.updated_at desc, r.lead_id desc
          limit p_limit offset p_offset
        ) x
      )
    )
  );
end $$;

revoke all on function public.set_lead_lost(uuid, uuid, text, text), public.pipeline_summary(uuid, timestamptz, timestamptz),
  public.list_pipeline(text, text, text, text, uuid, integer, integer) from public, anon;
grant execute on function public.set_lead_lost(uuid, uuid, text, text), public.pipeline_summary(uuid, timestamptz, timestamptz),
  public.list_pipeline(text, text, text, text, uuid, integer, integer) to authenticated;
