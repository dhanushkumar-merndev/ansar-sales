-- Pipeline board (companies with the `projects` feature, e.g. Star Gardens).
--
-- The Pipeline page shows a board with four columns:  Qualified → Proposal → Follow Up → Closing.
-- A lead added with the pipeline button starts in Qualified; Admin / the lead's Sales owner move it
-- between columns (drag, or the card's menu). Each move is written to the lead's timeline.
-- A lead with a project is still "In project", and a lead in a lost stage is still "Lost":
-- those two win over the column, as before.
-- Companies without the projects module keep the old derived journey (New → Contacted → Follow-up → Qualified).
--
-- Additive: one nullable column (no rewrite; null = Qualified), two new functions.
-- private.pipeline_rows (from 6700), public.pipeline_summary and public.list_pipeline (from 6400) and
-- public.set_lead_in_pipeline (from 6700) are replaced with the same signatures, so grants are kept.

alter table public.leads
  add column if not exists pipeline_column text
    check (pipeline_column is null or pipeline_column in ('qualified', 'proposal', 'follow_up', 'closing'));

create or replace function private.pipeline_column_label(p_column text)
returns text
language sql immutable
as $$
  select case coalesce(p_column, 'qualified')
    when 'qualified' then 'Qualified'
    when 'proposal' then 'Proposal'
    when 'follow_up' then 'Follow Up'
    when 'closing' then 'Closing'
  end
$$;

-- Same as 6700, plus: in a projects company the step of an open lead is its board column.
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
      when v_opt_in then coalesce(l.pipeline_column, 'qualified')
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

-- Same as 6400, plus the proposal and closing counts.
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
          'proposal', count(*) filter (where step = 'proposal'),
          'closing', count(*) filter (where step = 'closing'),
          'project', count(*) filter (where step = 'project'),
          'lost', count(*) filter (where step = 'lost')) from r),
      'lost_reasons', (select coalesce(jsonb_agg(jsonb_build_object('reason', x.reason, 'count', x.n) order by x.n desc, x.reason), '[]'::jsonb)
        from (select coalesce(lost_reason, 'none') as reason, count(*) as n from r where step = 'lost' group by 1) x),
      'project_steps', (select coalesce(jsonb_agg(jsonb_build_object('step', x.project_step, 'count', x.n) order by x.pos, x.project_step), '[]'::jsonb)
        from (select project_step, count(*) as n, min(project_step_pos) as pos from r where step = 'project' group by 1) x)
    )
  );
end $$;

-- Same as 6400, with 'proposal' and 'closing' accepted as steps.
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
  if p_step is not null and p_step not in ('new', 'contacted', 'follow_up', 'qualified', 'proposal', 'closing', 'project', 'lost') then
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

-- The board: the newest p_limit leads of each column, with each column's total (same scope and search as the list).
create or replace function public.pipeline_board(p_owner_id uuid default null, p_search text default null, p_limit integer default 20)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'invalid_limit' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'qualified', public.list_pipeline('qualified', null, null, p_search, p_owner_id, p_limit, 0),
    'proposal', public.list_pipeline('proposal', null, null, p_search, p_owner_id, p_limit, 0),
    'follow_up', public.list_pipeline('follow_up', null, null, p_search, p_owner_id, p_limit, 0),
    'closing', public.list_pipeline('closing', null, null, p_search, p_owner_id, p_limit, 0)
  );
end $$;

-- Lead users (admin: any lead of the company; sales: their own) move a pipeline lead to another column.
-- Leads with a project, in a lost stage, or not on the pipeline can't be moved.
create or replace function public.set_lead_pipeline_column(p_lead_id uuid, p_column text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_lead public.leads%rowtype;
  v_from text;
begin
  if not private.is_lead_user() or not private.can_access_lead(p_lead_id) then
    perform private.raise_forbidden();
  end if;
  if p_column is null or p_column not in ('qualified', 'proposal', 'follow_up', 'closing') then
    raise exception 'invalid_step' using errcode = '22023';
  end if;
  select * into v_lead from public.leads where id = p_lead_id for update;
  if not found or v_lead.archived_at is not null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not exists (select 1 from public.companies c where c.id = v_lead.company_id and 'projects' = any(c.features)) then
    perform private.raise_forbidden();
  end if;
  if v_lead.pipeline_added_at is null
     or exists (select 1 from public.projects pj where pj.lead_id = p_lead_id and pj.archived_at is null)
     or exists (select 1 from public.pipeline_stages s where s.id = v_lead.stage_id and s.kind = 'lost') then
    raise exception 'pipeline_not_movable' using errcode = '22023';
  end if;

  v_from := coalesce(v_lead.pipeline_column, 'qualified');
  if v_from <> p_column then
    update public.leads set pipeline_column = p_column where id = p_lead_id;
    insert into public.lead_activities (lead_id, actor_id, type, meta)
    values (p_lead_id, (select auth.uid()), 'lead_updated', jsonb_build_object('changes', jsonb_build_object(
      'Pipeline', jsonb_build_object('from', private.pipeline_column_label(v_from), 'to', private.pipeline_column_label(p_column)))));
  end if;
  return jsonb_build_object('column', p_column);
end $$;

-- Same as 6700, plus: taking a lead off the pipeline forgets its column (adding it again starts in Qualified).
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
    update public.leads set pipeline_added_at = now(), pipeline_added_by = (select auth.uid()), pipeline_column = null where id = p_lead_id;
  elsif not coalesce(p_on, false) and v_lead.pipeline_added_at is not null then
    update public.leads set pipeline_added_at = null, pipeline_added_by = null, pipeline_column = null where id = p_lead_id;
  end if;
  return jsonb_build_object('in_pipeline', coalesce(p_on, false));
end $$;

revoke all on function public.pipeline_board(uuid, text, integer), public.set_lead_pipeline_column(uuid, text) from public, anon;
grant execute on function public.pipeline_board(uuid, text, integer), public.set_lead_pipeline_column(uuid, text) to authenticated;
