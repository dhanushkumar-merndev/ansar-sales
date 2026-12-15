-- Pipeline board follows the lead's stage only (companies with the `projects` feature, e.g. Star Gardens).
--
-- 6900 let people drag cards between Qualified, Proposal, Follow Up and Closing. Instead the salesperson's
-- stage (set while calling) places the lead; nobody drags. The dragged column is removed (nobody had moved one).
--
-- Star Gardens stages become (only if it still has "Interested" and no "Qualified" / "Follow up"):
--   New → Contacted → Not reachable → No answer → Qualified (was "Interested") → Proposal sent → Follow up (new) → Won → Lost
-- A stage's board column is stored on the stage (pipeline_stages.board_column), so renaming a stage keeps its column:
--   Qualified → Qualified, Proposal sent → Proposal, Follow up → Follow Up, Won → Closing.
-- Step of a pipeline lead in a projects company:
--   has a project or a won stage → closing ("In project" is the same as Closing there)
--   lost stage                   → lost
--   stage with a board column    → that column
--   the first open stage (New)   → new;  any other open stage → contacted   (shown in the list, not on the board)
-- Companies without the projects module are unchanged.
--
-- Replaces private.pipeline_rows, public.pipeline_summary and public.set_lead_in_pipeline (from 6900), same signatures
-- (grants kept); drops public.set_lead_pipeline_column, private.pipeline_column_label and leads.pipeline_column (6900).
-- Later changes start from 7000.

alter table public.pipeline_stages
  add column if not exists board_column text
    check (board_column is null or board_column in ('qualified', 'proposal', 'follow_up', 'closing'));

-- Same as 6700 (no dragged column to clear any more).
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

drop function if exists public.set_lead_pipeline_column(uuid, text);
drop function if exists private.pipeline_column_label(text);
alter table public.leads drop column if exists pipeline_column;

-- Star Gardens: Interested → Qualified, add Follow up, set the board columns and the calling order.
do $$
declare
  v_company uuid;
begin
  select c.id into v_company from public.companies c where c.name = 'Star Gardens';
  if v_company is null then
    return;
  end if;
  if not exists (select 1 from public.pipeline_stages s where s.company_id = v_company and s.archived_at is null and s.name = 'Interested')
     or exists (select 1 from public.pipeline_stages s where s.company_id = v_company and s.archived_at is null
                and lower(s.name) in ('qualified', 'follow up')) then
    return;
  end if;

  update public.pipeline_stages s set name = 'Qualified'
  where s.company_id = v_company and s.archived_at is null and s.name = 'Interested';

  insert into public.pipeline_stages (company_id, name, position, kind, color)
  values (v_company, 'Follow up', 7, 'open', 'amber');

  update public.pipeline_stages s set position = m.pos, board_column = m.board_column
  from (values
    ('New', 1, null), ('Contacted', 2, null), ('Not reachable', 3, null), ('No answer', 4, null),
    ('Qualified', 5, 'qualified'), ('Proposal sent', 6, 'proposal'), ('Follow up', 7, 'follow_up'),
    ('Won', 8, 'closing'), ('Lost', 9, null)
  ) as m(name, pos, board_column)
  where s.company_id = v_company and s.archived_at is null and s.name = m.name;
end $$;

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
  where l.company_id = v_company
    and l.archived_at is null
    and (p_owner_id is null or l.owner_id = p_owner_id)
    and (p_from is null or l.created_at >= p_from)
    and (p_to is null or l.created_at < p_to)
    and (not v_opt_in or l.pipeline_added_at is not null or pj.id is not null);
end $$;

-- Same as 6900; project phases are counted for every lead with a project (in a projects company those are in Closing).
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
        from (select project_step, count(*) as n, min(project_step_pos) as pos from r where project_id is not null group by 1) x)
    )
  );
end $$;
