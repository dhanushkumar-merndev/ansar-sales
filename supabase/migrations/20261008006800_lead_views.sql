-- Leads: list views for companies with the 'projects' module (Star Gardens).
--
-- * p_view on the lead list: null = every lead (unchanged); 'stage' = open leads that are not on the Pipeline page
--   (not added with the pipeline button and no project: the same membership as private.pipeline_rows in 6700);
--   'won' / 'lost' = leads in a won / lost stage (leads.status is the stage's kind). Anything else: 'invalid_view'.
-- * private.lead_has_project: definer, so the Stage view hides project leads for Sales too (RLS may hide projects).
-- * Re-creates private.lead_list_page / public.lead_range_summary (from 5700), public.list_leads (from 6700) and
--   public.reassign_lead_range (from 6100) with a trailing p_view default null; bodies otherwise unchanged.
--   Calls without p_view behave exactly as before. Later changes to these start from 6800.

create function private.lead_has_project(p_lead_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.projects p where p.lead_id = p_lead_id and p.archived_at is null);
$$;

revoke all on function private.lead_has_project(uuid) from public, anon;
grant execute on function private.lead_has_project(uuid) to authenticated;

drop function public.list_leads(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, integer, integer, boolean, public.lead_temperature, uuid, text);
drop function public.lead_range_summary(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, boolean, public.lead_temperature, uuid, integer, integer, text);
drop function public.reassign_lead_range(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, boolean, public.lead_temperature, uuid, integer, integer, text, uuid, text);
drop function private.lead_list_page(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, boolean, public.lead_temperature, uuid, integer, integer, boolean, text);

create function private.lead_list_page(
  p_search text,
  p_stage_ids uuid[],
  p_niche_id uuid,
  p_owner_id uuid,
  p_created_from timestamptz,
  p_created_to timestamptz,
  p_overdue_only boolean,
  p_archived boolean,
  p_sort text,
  p_dir text,
  p_starred_only boolean,
  p_temperature public.lead_temperature,
  p_starred_by uuid,
  p_limit integer,
  p_offset integer,
  p_with_total boolean,
  p_source text,
  p_view text default null
)
returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_role public.app_role := private.app_role();
  v_uid uuid := (select auth.uid());
  v_term text := private.clean_label(p_search);
  v_pattern text;
  v_digits text;
  v_order text;
  v_sort_join text := '';
  v_dir text := lower(coalesce(p_dir, 'desc'));
  v_viewer uuid;
  v_other boolean;
  v_new_stage uuid;
  v_bucket text := '0';
  v_pin_key text := 'm.pinned_at';
  v_total bigint;
  v_rows jsonb;
  v_source text := nullif(btrim(p_source), '');
  v_source_id uuid;
  v_facebook boolean := false;
  v_marks text := 'with marks as materialized (select * from private.lead_marks($14)) ';
  v_where text := $w$
    where (case when $9 then l.archived_at is not null else l.archived_at is null end)
      and ($1::text is null or l.name ilike $1 or l.company_name ilike $1 or l.email ilike $1 or ($2::text is not null and l.phone_normalized like $2))
      and ($3::uuid[] is null or l.stage_id = any($3))
      and ($4::uuid is null or l.niche_id = $4)
      and ($5::uuid is null or l.owner_id = $5)
      and ($6::timestamptz is null or l.created_at >= $6)
      and ($7::timestamptz is null or l.created_at < $7)
      and (not $8 or exists (
        select 1 from public.follow_ups f
        where f.lead_id = l.id and f.state = 'pending' and f.due_at < now()))
      and (not $12 or exists (
        select 1 from marks mk
        where mk.lead_id = l.id and (mk.starred or ($15 and mk.pinned_at is not null))))
      and ($13::public.lead_temperature is null or l.temperature = $13)
      and ($16::uuid is null or l.source_id = $16)
      and (not $17 or l.source = 'facebook')
      and ($18::text is null
        or ($18 = 'stage' and l.status = 'open' and l.pipeline_added_at is null and not private.lead_has_project(l.id))
        or ($18 = 'won' and l.status = 'won')
        or ($18 = 'lost' and l.status = 'lost'))
  $w$;
begin
  if v_role is null or v_role not in ('admin', 'sales') then
    perform private.raise_forbidden();
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 10000 then
    raise exception 'invalid_limit' using errcode = '22023';
  end if;
  if p_offset is null or p_offset < 0 or p_offset > 1000000 then
    raise exception 'invalid_offset' using errcode = '22023';
  end if;
  -- Source filter: a lead_sources id, or 'facebook' (leads from Facebook lead forms).
  if v_source = 'facebook' then
    v_facebook := true;
  elsif v_source is not null then
    if v_source !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'invalid_source' using errcode = '22023';
    end if;
    v_source_id := v_source::uuid;
  end if;
  -- View: null = every lead; 'stage' = open leads not in the Pipeline; 'won' / 'lost' = leads in a won / lost stage.
  if p_view is not null and p_view not in ('stage', 'won', 'lost') then
    raise exception 'invalid_view' using errcode = '22023';
  end if;
  if v_term is not null and char_length(v_term) > 100 then
    raise exception 'search_too_long' using errcode = '22023';
  end if;
  if v_dir not in ('asc', 'desc') then
    raise exception 'invalid_sort' using errcode = '22023';
  end if;
  v_order := case p_sort
    when 'created_at' then 'l.created_at'
    when 'updated_at' then 'l.updated_at'
    when 'name' then 'lower(l.name)'
    when 'status' then 'ps.position'
    when 'next_follow_up' then 'nf.next_due'
    else null end;
  if v_order is null then
    raise exception 'invalid_sort' using errcode = '22023';
  end if;
  if p_sort = 'status' then
    v_sort_join := 'left join public.pipeline_stages ps on ps.id = l.stage_id';
  elsif p_sort = 'next_follow_up' then
    v_sort_join := $j$
      left join lateral (
        select min(f.due_at) as next_due
        from public.follow_ups f
        where f.lead_id = l.id and f.state = 'pending'
      ) nf on true
    $j$;
  end if;

  if v_role <> 'admin' then
    -- Sales scope is enforced by RLS; owner filtering, archive views and other people's stars are admin-only.
    p_owner_id := null;
    p_archived := false;
    p_starred_by := null;
  end if;
  p_starred_only := coalesce(p_starred_only, false);
  v_viewer := coalesce(p_starred_by, v_uid);
  v_other := v_viewer is distinct from v_uid;
  -- Checked here too: the marks CTE only runs when a lead row needs it.
  if v_other and not exists (select 1 from public.list_lead_staff() s where s.id = v_viewer) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;

  -- Default sort: leads still in the first open stage ("New") first, newest first; then pins; then the rest.
  if p_sort = 'created_at' and v_dir = 'desc' then
    select s.id into v_new_stage from public.pipeline_stages s
      where s.company_id = private.current_company_id() and s.archived_at is null and s.kind = 'open'
      order by s.position, s.id limit 1;
    if v_new_stage is not null then
      v_bucket := format('case when l.stage_id = %L::uuid then 0 else 1 end', v_new_stage);
      v_pin_key := format('case when l.stage_id = %L::uuid then null else m.pinned_at end', v_new_stage);
    end if;
  end if;

  if v_term is not null then
    v_pattern := '%' || private.escape_like(v_term) || '%';
    v_digits := regexp_replace(v_term, '\D', '', 'g');
    v_digits := case when char_length(v_digits) >= 3 then '%' || v_digits || '%' end;
  end if;

  if coalesce(p_with_total, false) then
    execute v_marks || 'select count(*) from public.leads l ' || v_where
      into v_total
      using v_pattern, v_digits, p_stage_ids, p_niche_id, p_owner_id, p_created_from, p_created_to,
            coalesce(p_overdue_only, false), coalesce(p_archived, false), p_limit, p_offset, p_starred_only, p_temperature,
            v_viewer, v_other, v_source_id, v_facebook, p_view;
  end if;

  execute v_marks || format($q$
    , ids as (
      select l.id, m.pinned_at as star_pinned_at, coalesce(m.starred, false) as is_starred,
             %5$s as bucket, %6$s as pin_key, %1$s as sort_key
      from public.leads l
      %2$s
      left join marks m on m.lead_id = l.id
      %3$s
      order by 4, 5 desc nulls last, 6 %4$s nulls last, l.id %4$s
      limit $10 offset $11
    )
    select coalesce(jsonb_agg(jsonb_build_object('id', ids.id, 'starred', ids.is_starred, 'pinned_at', ids.star_pinned_at)
      order by ids.bucket, ids.pin_key desc nulls last, ids.sort_key %4$s nulls last, ids.id %4$s), '[]'::jsonb)
    from ids
  $q$, v_order, v_sort_join, v_where, v_dir, v_bucket, v_pin_key)
    into v_rows
    using v_pattern, v_digits, p_stage_ids, p_niche_id, p_owner_id, p_created_from, p_created_to,
          coalesce(p_overdue_only, false), coalesce(p_archived, false), p_limit, p_offset, p_starred_only, p_temperature,
          v_viewer, v_other, v_source_id, v_facebook, p_view;

  return jsonb_build_object('total', v_total, 'rows', v_rows);
end $$;

create function public.list_leads(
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
  p_source text default null,
  p_view text default null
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
    p_overdue_only, p_archived, p_sort, p_dir, p_starred_only, p_temperature, p_starred_by, p_limit, p_offset, true, p_source, p_view);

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

create function public.lead_range_summary(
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
  p_starred_only boolean default false,
  p_temperature public.lead_temperature default null,
  p_starred_by uuid default null,
  p_from integer default null,
  p_to integer default null,
  p_source text default null,
  p_view text default null
)
returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_role public.app_role := private.app_role();
  v_page jsonb;
  v_result jsonb;
begin
  if v_role is null or v_role not in ('admin', 'sales') then
    perform private.raise_forbidden();
  end if;
  if p_from is null or p_to is null or p_from < 1 or p_to < p_from or p_to - p_from >= 10000 or p_from > 1000001 then
    raise exception 'invalid_sl_range' using errcode = '22023';
  end if;

  v_page := private.lead_list_page(p_search, p_stage_ids, p_niche_id, p_owner_id, p_created_from, p_created_to,
    p_overdue_only, p_archived, p_sort, p_dir, p_starred_only, p_temperature, p_starred_by, p_to - p_from + 1, p_from - 1, false, p_source, p_view);

  with r as (
    select l.stage_id, l.temperature
    from jsonb_array_elements(v_page -> 'rows') as e(value)
    join public.leads l on l.id = (e.value ->> 'id')::uuid
  )
  select jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'count', (select count(*) from r),
    'stages', coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'kind', s.kind, 'color', s.color, 'count', c.cnt) order by s.position, s.id)
      from (select r.stage_id, count(*) as cnt from r group by r.stage_id) c
      join public.pipeline_stages s on s.id = c.stage_id), '[]'::jsonb),
    'temperatures', (
      select jsonb_build_object(
        'hot', count(*) filter (where r.temperature = 'hot'),
        'medium', count(*) filter (where r.temperature = 'medium'),
        'cold', count(*) filter (where r.temperature = 'cold'),
        'none', count(*) filter (where r.temperature is null))
      from r))
  into v_result;
  return v_result;
end $$;

create function public.reassign_lead_range(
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
  p_starred_only boolean default false,
  p_temperature public.lead_temperature default null,
  p_starred_by uuid default null,
  p_from integer default null,
  p_to integer default null,
  p_source text default null,
  p_new_owner_id uuid default null,
  p_fingerprint text default null,
  p_view text default null
)
returns jsonb
language plpgsql volatile security invoker set search_path = ''
as $$
declare
  v_page jsonb;
  v_ids uuid[];
  v_fingerprint text;
  v_moved integer;
  v_result jsonb;
begin
  if not private.is_admin() then
    perform private.raise_forbidden();
  end if;
  if p_from is null or p_to is null or p_from < 1 or p_to < p_from or p_from > 1000001 then
    raise exception 'invalid_sl_range' using errcode = '22023';
  end if;
  if p_to - p_from >= 1000 then
    raise exception 'reassign_range_too_large' using errcode = '22023';
  end if;
  if coalesce(p_archived, false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_new_owner_id is null then
    raise exception 'invalid_owner' using errcode = '22023';
  end if;
  -- The people the owner picker offers. The leads trigger still checks every row (private.assert_valid_owner);
  -- this only lets the preview say so before anything is attempted.
  if not exists (select 1 from public.list_lead_staff() s where s.id = p_new_owner_id) then
    raise exception 'invalid_owner' using errcode = '22023';
  end if;

  v_page := private.lead_list_page(p_search, p_stage_ids, p_niche_id, p_owner_id, p_created_from, p_created_to,
    p_overdue_only, false, p_sort, p_dir, p_starred_only, p_temperature, p_starred_by, p_to - p_from + 1, p_from - 1, false, p_source, p_view);

  select coalesce(array_agg((e.value ->> 'id')::uuid order by e.ord), '{}'::uuid[])
    into v_ids
    from jsonb_array_elements(v_page -> 'rows') with ordinality as e(value, ord);
  v_fingerprint := md5(array_to_string(v_ids, ','));

  if p_fingerprint is null then
    select jsonb_build_object(
      'from', p_from,
      'to', p_to,
      'count', cardinality(v_ids),
      'fingerprint', v_fingerprint,
      'moving', count(*) filter (where l.owner_id is distinct from p_new_owner_id),
      'already_owned', count(*) filter (where l.owner_id = p_new_owner_id),
      'by_owner', coalesce((
        select jsonb_agg(jsonb_build_object('id', o.id, 'display_name', o.display_name, 'count', c.cnt) order by c.cnt desc, o.display_name, o.id)
        from (
          select l2.owner_id, count(*) as cnt
          from public.leads l2
          where l2.id = any(v_ids) and l2.owner_id is distinct from p_new_owner_id
          group by l2.owner_id
        ) c
        join public.profiles o on o.id = c.owner_id), '[]'::jsonb))
      into v_result
      from public.leads l
      where l.id = any(v_ids);
    return v_result;
  end if;

  if p_fingerprint is distinct from v_fingerprint then
    raise exception 'range_changed' using errcode = 'P0001';
  end if;

  update public.leads l
    set owner_id = p_new_owner_id
    where l.id = any(v_ids) and l.owner_id is distinct from p_new_owner_id;
  get diagnostics v_moved = row_count;

  return jsonb_build_object('from', p_from, 'to', p_to, 'count', cardinality(v_ids), 'moved', v_moved);
end $$;

revoke all on function
  private.lead_list_page(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, boolean, public.lead_temperature, uuid, integer, integer, boolean, text, text),
  public.list_leads(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, integer, integer, boolean, public.lead_temperature, uuid, text, text),
  public.lead_range_summary(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, boolean, public.lead_temperature, uuid, integer, integer, text, text),
  public.reassign_lead_range(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, boolean, public.lead_temperature, uuid, integer, integer, text, uuid, text, text)
from public, anon;
grant execute on function
  private.lead_list_page(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, boolean, public.lead_temperature, uuid, integer, integer, boolean, text, text),
  public.list_leads(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, integer, integer, boolean, public.lead_temperature, uuid, text, text),
  public.lead_range_summary(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, boolean, public.lead_temperature, uuid, integer, integer, text, text),
  public.reassign_lead_range(text, uuid[], uuid, uuid, timestamptz, timestamptz, boolean, boolean, text, text, boolean, public.lead_temperature, uuid, integer, integer, text, uuid, text, text)
to authenticated;
