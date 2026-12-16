-- ChatGPT / Claude links (7100): the Pipeline page, too.
--
-- Additive for the MCP route; tool names and inputs of 7100 stay the same, so connected ChatGPT/Claude keep working:
--   * private.mcp_pipeline_rows(company): private.pipeline_rows (7000) for one company, without a signed-in user.
--   * private.mcp_lead_pipeline(lead): the same step for one lead ({on_pipeline, column}).
--   * private.mcp_pipeline_summary(...): pipeline_summary (7000) for one company.
--   * private.mcp_lead_row (7100) gains pipeline + lost reason/note; public.mcp_overview (7100) gains the pipeline summary.
--   * public.mcp_pipeline(token, ...): the board summary and the pipeline leads, paged (new tool "pipeline", Leads section).
-- Later changes to the step logic must change pipeline_rows, mcp_pipeline_rows and mcp_lead_pipeline together
-- (tests/db/mcp-pipeline.test.ts compares them with pipeline_summary).

-- "Follow Up", "In project", … (as src/lib/pipeline.ts STEP_LABELS).
create or replace function private.mcp_step_label(p_step text)
returns text
language sql immutable set search_path = ''
as $$
  select case p_step
    when 'new' then 'New' when 'contacted' then 'Contacted' when 'follow_up' then 'Follow Up'
    when 'qualified' then 'Qualified' when 'proposal' then 'Proposal' when 'closing' then 'Closing'
    when 'project' then 'In project' when 'lost' then 'Lost' end
$$;

-- The steps of a company's Pipeline page, in order.
create or replace function private.mcp_steps(p_projects boolean)
returns text[]
language sql immutable set search_path = ''
as $$
  select case when p_projects then array['new', 'contacted', 'qualified', 'proposal', 'follow_up', 'closing', 'lost']
    else array['new', 'contacted', 'follow_up', 'qualified', 'project', 'lost'] end
$$;

-- private.pipeline_rows (7000) for one company: every owner, every date (callers filter).
create or replace function private.mcp_pipeline_rows(p_company uuid)
returns table (
  lead_id uuid, name text, phone text, owner_id uuid, stage_id uuid, step text,
  lost_reason text, lost_note text, handoff_at timestamptz, created_at timestamptz, updated_at timestamptz,
  project_id uuid, project_code text, project_status text, project_step text, project_phase text,
  phases_done integer, phases_total integer, project_step_pos integer
)
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_first uuid;
  v_opt_in boolean;
begin
  select s.id into v_first from public.pipeline_stages s
  where s.company_id = p_company and s.archived_at is null and s.kind = 'open'
  order by s.position, s.id limit 1;
  v_opt_in := exists (select 1 from public.companies c where c.id = p_company and 'projects' = any(c.features));

  return query
  select l.id, l.name, l.phone_normalized, l.owner_id, l.stage_id,
    case
      when v_opt_in then case
        when pj.id is not null or s.kind = 'won' then 'closing'
        when s.kind = 'lost' then 'lost'
        when s.board_column is not null then s.board_column
        when l.stage_id = v_first then 'new'
        else 'contacted'
      end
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
  where l.company_id = p_company
    and l.archived_at is null
    and (not v_opt_in or l.pipeline_added_at is not null or pj.id is not null);
end $$;

-- One lead's place on the Pipeline page: {on_pipeline, column}. Same rules as mcp_pipeline_rows.
create or replace function private.mcp_lead_pipeline(l public.leads)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_opt_in boolean := exists (select 1 from public.companies c where c.id = l.company_id and 'projects' = any(c.features));
  v_stage public.pipeline_stages;
  v_first uuid;
  v_project boolean := exists (select 1 from public.projects p where p.lead_id = l.id and p.archived_at is null);
  v_step text;
begin
  if l.archived_at is not null then
    return null;
  end if;
  if v_opt_in and l.pipeline_added_at is null and not v_project then
    return jsonb_build_object('on_pipeline', false);
  end if;
  select * into v_stage from public.pipeline_stages s where s.id = l.stage_id;
  select s.id into v_first from public.pipeline_stages s
  where s.company_id = l.company_id and s.archived_at is null and s.kind = 'open'
  order by s.position, s.id limit 1;
  v_step := case
    when v_opt_in then case
      when v_project or v_stage.kind = 'won' then 'closing'
      when v_stage.kind = 'lost' then 'lost'
      when v_stage.board_column is not null then v_stage.board_column
      when l.stage_id = v_first then 'new'
      else 'contacted'
    end
    when v_project then 'project'
    when v_stage.kind = 'lost' then 'lost'
    when v_stage.kind = 'won' or l.handoff_at is not null then 'qualified'
    when l.stage_id = v_first then 'new'
    when exists (select 1 from public.follow_ups f where f.lead_id = l.id and f.state = 'pending') then 'follow_up'
    else 'contacted'
  end;
  return jsonb_build_object('on_pipeline', true, 'column', private.mcp_step_label(v_step));
end $$;

-- pipeline_summary (7000) for one company, with labels. p_owners: null = everyone.
create or replace function private.mcp_pipeline_summary(p_company uuid, p_owners uuid[], p_from timestamptz, p_to timestamptz)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  with r as materialized (
    select * from private.mcp_pipeline_rows(p_company) x
    where (p_owners is null or x.owner_id = any(p_owners))
      and (p_from is null or x.created_at >= p_from)
      and (p_to is null or x.created_at < p_to)
  ), p as (
    select exists (select 1 from public.companies c where c.id = p_company and 'projects' = any(c.features)) as projects
  )
  select jsonb_strip_nulls(jsonb_build_object(
    'on_pipeline', (select count(*) from r),
    'what_is_on_it', case when (select projects from p)
      then 'Leads added to the Pipeline (pipeline button) or with a project. The board shows Qualified, Proposal, Follow Up and Closing (won or in a project); New, Contacted and Lost are listed below it. A lead''s column follows its stage.'
      else 'Every open, won or lost lead, by where it is in its journey.' end,
    'columns', (select jsonb_agg(jsonb_build_object('column', private.mcp_step_label(st), 'count',
        (select count(*) from r where r.step = st)) order by o)
      from unnest(private.mcp_steps((select projects from p))) with ordinality as u(st, o)),
    'lost_reasons', (select coalesce(jsonb_agg(jsonb_build_object('reason', coalesce(private.lost_reason_label(x.reason), 'No reason given'),
        'count', x.n) order by x.n desc, x.reason), '[]'::jsonb)
      from (select lost_reason as reason, count(*) as n from r where step = 'lost' group by 1) x),
    'project_steps', (select jsonb_agg(jsonb_build_object('step', x.project_step, 'count', x.n) order by x.pos, x.project_step)
      from (select project_step, count(*) as n, min(project_step_pos) as pos from r where project_id is not null group by 1) x)
  ))
$$;

-- 7100's lead row, plus the pipeline and the lost reason.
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
    'pipeline', private.mcp_lead_pipeline(l),
    'lost_reason', private.lost_reason_label(l.lost_reason), 'lost_note', l.lost_note,
    'next_follow_up', (select jsonb_build_object('due', private.mcp_ist(f.due_at), 'task', f.task,
        'assignee', private.display_name(f.assignee_id), 'overdue', f.due_at < now())
      from public.follow_ups f where f.lead_id = l.id and f.state = 'pending' order by f.due_at, f.id limit 1)))
$$;

-- 7100's overview, plus the pipeline summary.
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
    'pipeline', case when 'leads' = any(v_link.sections) then private.mcp_pipeline_summary(v_c, null, null, null) end,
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

-- The Pipeline page: summary of the board (with the same owner/date filters) and its leads, paged.
-- p_column: a column key or label ("proposal", "Follow Up", "In project"); p_lost_reason: a key or label.
create or replace function public.mcp_pipeline(
  p_token text, p_column text default null, p_owner text default null, p_query text default null,
  p_lost_reason text default null, p_created_from date default null, p_created_to date default null,
  p_page integer default 1, p_page_size integer default 20
)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_link public.mcp_links := private.mcp_company(p_token, 'leads');
  v_c uuid := v_link.company_id;
  v_projects boolean := exists (select 1 from public.companies c where c.id = v_link.company_id and 'projects' = any(c.features));
  v_with_projects boolean := 'projects' = any(v_link.sections);
  v_size integer := private.mcp_page_size(p_page_size);
  v_offset integer := private.mcp_offset(p_page, p_page_size);
  v_q text := private.mcp_like(p_query);
  v_digits text := nullif(regexp_replace(coalesce(p_query, ''), '\D', '', 'g'), '');
  v_owner text := private.mcp_like(p_owner);
  v_owners uuid[];
  v_step text := nullif(regexp_replace(lower(btrim(coalesce(p_column, ''))), '[\s-]+', '_', 'g'), '');
  v_reason text := nullif(regexp_replace(lower(btrim(coalesce(p_lost_reason, ''))), '[\s-]+', '_', 'g'), '');
  v_from timestamptz := case when p_created_from is null then null else p_created_from::timestamp at time zone 'Asia/Kolkata' end;
  v_to timestamptz := case when p_created_to is null then null else (p_created_to + 1)::timestamp at time zone 'Asia/Kolkata' end;
  v_total bigint;
  v_items jsonb;
begin
  if v_step = 'in_project' then v_step := 'project'; end if;
  if v_step = 'proposal_sent' then v_step := 'proposal'; end if;
  if v_step is not null and not (v_step = any(private.mcp_steps(v_projects))) then
    raise exception 'invalid_column' using errcode = '22023';
  end if;
  if v_reason in ('none', 'no_reason', 'no_reason_given') then v_reason := 'none'; end if;
  if v_reason is not null and v_reason <> 'none' and private.lost_reason_label(v_reason) is null then
    raise exception 'invalid_lost_reason' using errcode = '22023';
  end if;
  if v_from is not null and v_to is not null and v_to <= v_from then
    raise exception 'invalid_range' using errcode = '22023';
  end if;
  if v_digits is not null and char_length(v_digits) < 4 then v_digits := null; end if;
  if v_owner is not null then
    select coalesce(array_agg(p.id), '{}') into v_owners from public.profiles p
    where p.display_name ilike v_owner or p.username ilike v_owner;
  end if;

  with m as materialized (
    select r.* from private.mcp_pipeline_rows(v_c) r
    where (v_owners is null or r.owner_id = any(v_owners))
      and (v_from is null or r.created_at >= v_from)
      and (v_to is null or r.created_at < v_to)
      and (v_step is null or r.step = v_step)
      and (v_reason is null or (r.step = 'lost' and coalesce(r.lost_reason, 'none') = v_reason))
      and (v_q is null or r.name ilike v_q or r.project_code ilike v_q
           or (v_digits is not null and r.phone like '%' || v_digits || '%'))
  )
  select (select count(*) from m),
    (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id', t.lead_id, 'name', t.name, 'phone', l.phone, 'email', l.email, 'business', l.company_name,
        'column', private.mcp_step_label(t.step),
        'stage', (select s.name from public.pipeline_stages s where s.id = t.stage_id),
        'owner', private.display_name(t.owner_id),
        'lost_reason', case when t.step = 'lost' then coalesce(private.lost_reason_label(t.lost_reason), 'No reason given') end,
        'lost_note', case when t.step = 'lost' then t.lost_note end,
        'handed_over', private.mcp_ist(t.handoff_at),
        'next_follow_up', (select jsonb_build_object('due', private.mcp_ist(f.due_at), 'task', f.task, 'overdue', f.due_at < now())
          from public.follow_ups f where f.lead_id = t.lead_id and f.state = 'pending' order by f.due_at, f.id limit 1),
        'project', case when t.project_id is not null and v_with_projects then jsonb_strip_nulls(jsonb_build_object(
          'code', t.project_code, 'status', t.project_status, 'step', t.project_step, 'current_phase', t.project_phase,
          'phases_done', t.phases_done, 'phases_total', t.phases_total)) end,
        'created', private.mcp_ist(t.created_at), 'updated', private.mcp_ist(t.updated_at)))
        order by t.updated_at desc, t.lead_id desc), '[]'::jsonb)
      from (select x.* from m x order by x.updated_at desc, x.lead_id desc limit v_size offset v_offset) t
      join public.leads l on l.id = t.lead_id)
  into v_total, v_items;

  return jsonb_build_object(
    'summary', private.mcp_pipeline_summary(v_c, v_owners, v_from, v_to),
    'summary_note', 'The summary uses the owner and created-date filters only; the list below also uses column, lost reason and search.',
    'items', v_items, 'page', v_offset / v_size + 1, 'pageSize', v_size, 'total', v_total,
    'hasNextPage', v_offset + v_size < v_total);
end $$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function
  private.mcp_step_label(text), private.mcp_steps(boolean), private.mcp_pipeline_rows(uuid),
  private.mcp_lead_pipeline(public.leads), private.mcp_pipeline_summary(uuid, uuid[], timestamptz, timestamptz)
from public, anon, authenticated;

revoke all on function public.mcp_pipeline(text, text, text, text, text, date, date, integer, integer)
from public, anon, authenticated;
grant execute on function public.mcp_pipeline(text, text, text, text, text, date, date, integer, integer) to service_role;

notify pgrst, 'reload schema';
