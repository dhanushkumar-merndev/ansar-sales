-- Google Drive as the store for project files (companies with the projects module).
--
-- An admin connects a Google account (Settings → Google Drive). From then on project files go to that
-- Drive, in a folder per project with the project's folders inside ("categories"), and files added in
-- those Drive folders show up in the CRM (sync every 5 minutes, and on "Sync now").
--
-- Nothing about project files changes shape: a version keeps its storage_path and the object ledger
-- (private.storage_objects) row, so register_project_file, reviews, comments, the portal and quotas work
-- as before. drive_items maps a storage_path (or a project / folder) to its Drive id; a version without
-- a mapping is still on Tigris and keeps working there. Copying old files to Drive never deletes them
-- from Tigris.
--
-- Additive only: new tables, new functions, one cron job (a no-op until the Vault secrets exist).

-- ---------------------------------------------------------------------------
-- Tables (server / service role only: no policies, no grants to anon or authenticated)
-- ---------------------------------------------------------------------------
create table if not exists public.drive_connections (
  company_id uuid primary key references public.companies (id),
  google_email text not null check (char_length(google_email) between 3 and 254),
  -- The OAuth refresh token lives in Vault; only its id is here (null once disconnected).
  refresh_token_id uuid,
  root_folder_id text not null check (char_length(root_folder_id) between 1 and 200),
  -- Separate root for restricted folders (Payment proofs), never shared, so sharing project folders
  -- can't expose money. Made on first use.
  private_folder_id text check (private_folder_id is null or char_length(private_folder_id) between 1 and 200),
  -- disconnected: the row stays to remember which account holds the files (reconnect must use it).
  status text not null default 'active' check (status in ('active', 'error', 'disconnected')),
  changes_token text check (changes_token is null or char_length(changes_token) <= 200),
  last_sync_at timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 500),
  sync_lease_until timestamptz,
  connected_by uuid not null references public.profiles (id),
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.drive_items (
  drive_id text primary key check (char_length(drive_id) between 1 and 200),
  company_id uuid not null references public.companies (id),
  -- private_project: the project's folder under the private root, holding its restricted folders.
  kind text not null check (kind in ('project', 'private_project', 'folder', 'file')),
  project_id uuid not null references public.projects (id) on delete cascade,
  folder_id uuid references public.project_folders (id) on delete cascade,
  storage_path text check (storage_path is null or char_length(storage_path) <= 300),
  -- The name last written to (or seen on) Drive, to notice renames on either side.
  name text check (name is null or char_length(name) <= 300),
  -- project / private_project: the year-month folder it was put in, to move it when the start date changes.
  parent_id text check (parent_id is null or char_length(parent_id) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (kind in ('project', 'private_project') and folder_id is null and storage_path is null)
    or (kind = 'folder' and folder_id is not null and storage_path is null)
    or (kind = 'file' and storage_path is not null)
  )
);
create unique index if not exists drive_items_project_key on public.drive_items (project_id) where kind = 'project';
create unique index if not exists drive_items_private_project_key on public.drive_items (project_id) where kind = 'private_project';
create unique index if not exists drive_items_folder_key on public.drive_items (folder_id) where kind = 'folder';
create unique index if not exists drive_items_path_key on public.drive_items (storage_path) where kind = 'file';
create index if not exists drive_items_company_idx on public.drive_items (company_id, kind);

-- Year and month folders, like the CRM's Projects folder view: <root>/2026/12 December/<project>.
-- One set under the shared root and one under the private root (restricted folders).
create table if not exists public.drive_period_folders (
  drive_id text primary key check (char_length(drive_id) between 1 and 200),
  company_id uuid not null references public.companies (id),
  private boolean not null default false,
  year integer not null check (year between 2000 and 2200),
  month integer check (month is null or month between 1 and 12),
  created_at timestamptz not null default now()
);
create unique index if not exists drive_period_folders_key
  on public.drive_period_folders (company_id, private, year, coalesce(month, 0));
alter table public.drive_period_folders enable row level security;
revoke all on public.drive_period_folders from anon, authenticated;

-- Upload sessions the server opened for the browser; the token is also set on the Drive file
-- (appProperties.crm_upload), so registration can prove the file came from this session.
create table if not exists public.drive_uploads (
  token uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id),
  project_id uuid not null references public.projects (id) on delete cascade,
  folder_id uuid not null references public.project_folders (id) on delete cascade,
  storage_path text not null unique check (char_length(storage_path) <= 300),
  size_bytes bigint not null check (size_bytes > 0),
  mime_type text not null check (char_length(mime_type) <= 100),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now()
);
create index if not exists drive_uploads_created_idx on public.drive_uploads (created_at);

-- Drive folders the admin shared from Settings → Google Drive: the whole CRM folder (project_id null,
-- every project, new ones too) or one project's folder. Restricted folders are never under them.
create table if not exists public.drive_shares (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id),
  email text not null check (char_length(email) between 3 and 254),
  project_id uuid references public.projects (id) on delete cascade,
  role text not null check (role in ('reader', 'writer')),
  drive_id text not null check (char_length(drive_id) between 1 and 200),
  permission_id text not null check (char_length(permission_id) between 1 and 200),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now()
);
create unique index if not exists drive_shares_key
  on public.drive_shares (company_id, lower(email), coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid));

alter table public.drive_shares enable row level security;
revoke all on public.drive_shares from anon, authenticated;

alter table public.drive_connections enable row level security;
alter table public.drive_items enable row level security;
alter table public.drive_uploads enable row level security;
revoke all on public.drive_connections, public.drive_items, public.drive_uploads from anon, authenticated;

drop trigger if exists drive_connections_touch on public.drive_connections;
create trigger drive_connections_touch before update on public.drive_connections
  for each row execute function private.touch_updated_at();
drop trigger if exists drive_items_touch on public.drive_items;
create trigger drive_items_touch before update on public.drive_items
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Admin: status for Settings (never the token)
-- ---------------------------------------------------------------------------
create or replace function public.drive_status()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_company uuid := private.current_company_id();
  c public.drive_connections%rowtype;
begin
  if not private.is_admin() or not private.company_has('projects') then
    perform private.raise_forbidden();
  end if;
  select * into c from public.drive_connections where company_id = v_company;
  return jsonb_build_object(
    'connected', found and c.status <> 'disconnected',
    'google_email', c.google_email,
    'status', c.status,
    'last_sync_at', c.last_sync_at,
    'last_error', c.last_error,
    'connected_at', c.connected_at,
    'connected_by', private.display_name(c.connected_by),
    'root_folder_id', c.root_folder_id,
    'on_drive', (select count(*) from public.project_file_versions v join public.projects p on p.id = v.project_id
                 where p.company_id = v_company
                   and exists (select 1 from public.drive_items d where d.kind = 'file' and d.storage_path = v.storage_path)),
    'not_on_drive', (select count(*) from public.project_file_versions v join public.projects p on p.id = v.project_id
                     where p.company_id = v_company
                       and not exists (select 1 from public.drive_items d where d.kind = 'file' and d.storage_path = v.storage_path))
  );
end $$;

-- ---------------------------------------------------------------------------
-- Service role: connection
-- ---------------------------------------------------------------------------
-- Saves (or replaces) a company's connection; the refresh token goes to Vault.
create or replace function public.drive_save_connection(
  p_company_id uuid, p_email text, p_refresh_token text, p_root_folder_id text, p_changes_token text, p_actor uuid
)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_old public.drive_connections%rowtype;
  v_secret uuid;
begin
  if coalesce(btrim(p_refresh_token), '') = '' then
    raise exception 'invalid_token' using errcode = '22023';
  end if;
  select * into v_old from public.drive_connections where company_id = p_company_id for update;
  if found then
    if v_old.refresh_token_id is null then
      v_secret := vault.create_secret(p_refresh_token, 'google_drive_refresh:' || p_company_id || ':' || extract(epoch from now())::bigint,
        'Google Drive refresh token (project files)');
    else
      v_secret := v_old.refresh_token_id;
      perform vault.update_secret(v_old.refresh_token_id, p_refresh_token);
    end if;
    if v_old.root_folder_id is distinct from p_root_folder_id then
      -- New root (the old one is gone): its year/month folders went with it.
      delete from public.drive_period_folders where company_id = p_company_id;
    end if;
    update public.drive_connections set
      refresh_token_id = v_secret,
      google_email = lower(btrim(p_email)), root_folder_id = p_root_folder_id,
      -- A new root (old one gone): the private root is looked up again too.
      private_folder_id = case when root_folder_id = p_root_folder_id then private_folder_id end,
      changes_token = coalesce(p_changes_token, changes_token), status = 'active', last_error = null,
      connected_by = p_actor, connected_at = now()
    where company_id = p_company_id;
  else
    v_secret := vault.create_secret(p_refresh_token, 'google_drive_refresh:' || p_company_id || ':' || extract(epoch from now())::bigint,
      'Google Drive refresh token (project files)');
    insert into public.drive_connections (company_id, google_email, refresh_token_id, root_folder_id, changes_token, connected_by)
    values (p_company_id, lower(btrim(p_email)), v_secret, p_root_folder_id, p_changes_token, p_actor);
  end if;
end $$;

create or replace function public.drive_refresh_token(p_company_id uuid)
returns text
language sql stable security definer set search_path = ''
as $$
  select s.decrypted_secret from public.drive_connections c
  join vault.decrypted_secrets s on s.id = c.refresh_token_id
  where c.company_id = p_company_id
$$;

-- Forgets the token (Vault) and stops syncing. The row and the file mappings stay, so reconnecting the
-- same account brings everything back, and a different account can be refused.
create or replace function public.drive_forget_connection(p_company_id uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_secret uuid;
begin
  select refresh_token_id into v_secret from public.drive_connections where company_id = p_company_id for update;
  update public.drive_connections set refresh_token_id = null, status = 'disconnected', changes_token = null, sync_lease_until = null
  where company_id = p_company_id;
  if v_secret is not null then
    delete from vault.secrets where id = v_secret;
  end if;
end $$;

-- One sync at a time per company: a lease that expires on its own if a run dies.
create or replace function public.drive_claim_sync(p_company_id uuid, p_seconds integer default 240)
returns boolean
language sql security definer set search_path = ''
as $$
  with c as (
    update public.drive_connections set sync_lease_until = now() + make_interval(secs => least(greatest(p_seconds, 30), 900))
    where company_id = p_company_id and (sync_lease_until is null or sync_lease_until < now())
    returning 1
  )
  select exists (select 1 from c)
$$;

-- ---------------------------------------------------------------------------
-- Service role: Drive → CRM
-- ---------------------------------------------------------------------------
-- A file added in a Drive folder becomes a new CRM file in the matching folder (the object must be in
-- the ledger, like an upload). The quota applies. Returns the new file and version ids.
create or replace function public.drive_import_file(p_folder_id uuid, p_path text, p_name text, p_actor uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_folder public.project_folders%rowtype;
  v_obj record;
  v_file public.project_files%rowtype;
  v_version uuid;
  v_used bigint;
  v_quota bigint;
  v_ext text := lower(substring(p_path from '\.([a-z0-9]{2,5})$'));
begin
  select * into v_folder from public.project_folders where id = p_folder_id and archived_at is null;
  if not found then
    raise exception 'folder_not_found' using errcode = 'P0002';
  end if;
  if split_part(p_path, '/', 1) <> v_folder.project_id::text then
    raise exception 'invalid_file' using errcode = '22023';
  end if;
  select o.size_bytes, o.mime_type into v_obj from private.storage_objects o
  where o.bucket = 'projects' and o.name = p_path and o.confirmed_at is not null;
  if not found then
    raise exception 'file_not_uploaded' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.project_file_versions v where v.storage_path = p_path) then
    raise exception 'invalid_file' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('project_storage:' || v_folder.project_id::text, 0));
  select coalesce(sum(v.size_bytes), 0) into v_used from public.project_file_versions v join public.project_files f on f.id = v.file_id
  where v.project_id = v_folder.project_id and f.archived_at is null;
  select p.storage_quota_bytes into v_quota from public.projects p where p.id = v_folder.project_id;
  if v_used + v_obj.size_bytes > v_quota then
    raise exception 'storage_full' using errcode = '53100';
  end if;

  insert into public.project_files (project_id, folder_id, name, kind, created_by)
  values (v_folder.project_id, p_folder_id, left(btrim(p_name), 200), private.file_kind(v_ext), p_actor)
  returning * into v_file;
  insert into public.project_file_versions (file_id, project_id, version_no, storage_path, original_name, size_bytes, mime_type, note, uploaded_by)
  values (v_file.id, v_file.project_id, 1, p_path, left(btrim(p_name), 255), v_obj.size_bytes, v_obj.mime_type, 'Added in Google Drive', p_actor)
  returning id into v_version;
  update public.project_files set current_version_id = v_version, updated_at = now() where id = v_file.id;
  insert into public.project_file_events (project_id, file_id, version_id, type, actor_id, comment)
  values (v_file.project_id, v_file.id, v_version, 'uploaded', p_actor, 'Added in Google Drive');
  return jsonb_build_object('file_id', v_file.id, 'version_id', v_version);
end $$;

-- A folder made in Drive inside a project's Drive folder (p_parent_id null) or one of its folders becomes a
-- CRM folder, as private as its parent. A name already taken there gets " (2)", " (3)", …
create or replace function public.drive_create_folder(p_project_id uuid, p_parent_id uuid, p_name text, p_actor uuid)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_restricted boolean := false;
  v_base text := left(coalesce(private.clean_label(p_name), 'Folder'), 70);
  v_name text := v_base;
  v_id uuid;
  n integer := 1;
begin
  if not exists (select 1 from public.projects p where p.id = p_project_id and p.archived_at is null) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if p_parent_id is not null then
    select f.restricted into v_restricted from public.project_folders f
    where f.id = p_parent_id and f.project_id = p_project_id and f.archived_at is null;
    if not found then
      raise exception 'folder_not_found' using errcode = 'P0002';
    end if;
  end if;
  while exists (
    select 1 from public.project_folders f
    where f.project_id = p_project_id and f.parent_id is not distinct from p_parent_id and f.archived_at is null
      and lower(btrim(f.name)) = lower(v_name)
  ) loop
    n := n + 1;
    v_name := v_base || ' (' || n || ')';
  end loop;
  insert into public.project_folders (project_id, parent_id, name, restricted, position, created_by)
  values (p_project_id, p_parent_id, v_name, v_restricted, 100, p_actor)
  returning id into v_id;
  return v_id;
end $$;

-- Renames, moves, trash and restore seen in Drive, for the file whose current version is p_path.
-- Older versions are left alone. A move across private/non-private folders is ignored.
create or replace function public.drive_apply_file_change(p_path text, p_name text, p_folder_id uuid, p_trashed boolean)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_file public.project_files%rowtype;
begin
  select f.* into v_file from public.project_files f
  join public.project_file_versions v on v.id = f.current_version_id
  where v.storage_path = p_path
  for update of f;
  if not found then
    return;
  end if;
  if p_trashed and v_file.archived_at is null then
    update public.project_files set archived_at = now() where id = v_file.id;
    return;
  end if;
  if not p_trashed and v_file.archived_at is not null then
    update public.project_files set archived_at = null where id = v_file.id;
  end if;
  if private.clean_label(p_name) is not null and left(private.clean_label(p_name), 200) is distinct from v_file.name then
    update public.project_files set name = left(private.clean_label(p_name), 200) where id = v_file.id;
  end if;
  if p_folder_id is not null and p_folder_id is distinct from v_file.folder_id and exists (
    select 1 from public.project_folders f join public.project_folders o on o.id = v_file.folder_id
    where f.id = p_folder_id and f.project_id = v_file.project_id and f.archived_at is null and f.restricted = o.restricted
  ) then
    update public.project_files set folder_id = p_folder_id where id = v_file.id;
  end if;
end $$;

-- Versions not yet copied to Drive (oldest first), for "Copy existing files to Drive".
create or replace function public.drive_unmapped_versions(p_company_id uuid, p_limit integer default 20)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'total', (select count(*) from public.project_file_versions v join public.projects p on p.id = v.project_id
              where p.company_id = p_company_id
                and not exists (select 1 from public.drive_items d where d.kind = 'file' and d.storage_path = v.storage_path)),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object('version_id', x.id, 'path', x.storage_path, 'name', x.original_name, 'size', x.size_bytes,
               'mime', x.mime_type, 'version_no', x.version_no, 'folder_id', x.folder_id, 'project_id', x.project_id) order by x.created_at, x.id)
      from (
        select v.id, v.storage_path, v.original_name, v.size_bytes, v.mime_type, v.version_no, f.folder_id, v.project_id, v.created_at
        from public.project_file_versions v
        join public.project_files f on f.id = v.file_id
        join public.projects p on p.id = v.project_id
        where p.company_id = p_company_id
          and not exists (select 1 from public.drive_items d where d.kind = 'file' and d.storage_path = v.storage_path)
        order by v.created_at, v.id
        limit least(greatest(coalesce(p_limit, 20), 1), 100)
      ) x
    ), '[]'::jsonb)
  )
$$;

revoke all on function public.drive_status() from public, anon;
grant execute on function public.drive_status() to authenticated;
revoke all on function
  public.drive_save_connection(uuid, text, text, text, text, uuid),
  public.drive_refresh_token(uuid),
  public.drive_forget_connection(uuid),
  public.drive_claim_sync(uuid, integer),
  public.drive_import_file(uuid, text, text, uuid),
  public.drive_create_folder(uuid, uuid, text, uuid),
  public.drive_apply_file_change(text, text, uuid, boolean),
  public.drive_unmapped_versions(uuid, integer)
  from public, anon, authenticated;
grant execute on function
  public.drive_save_connection(uuid, text, text, text, text, uuid),
  public.drive_refresh_token(uuid),
  public.drive_forget_connection(uuid),
  public.drive_claim_sync(uuid, integer),
  public.drive_import_file(uuid, text, text, uuid),
  public.drive_create_folder(uuid, uuid, text, uuid),
  public.drive_apply_file_change(text, text, uuid, boolean),
  public.drive_unmapped_versions(uuid, integer)
  to service_role;

-- ---------------------------------------------------------------------------
-- Schedule: every 5 minutes, only when a company is connected and the Vault secrets exist
-- (crm_app_url, as for the ads sync, and crm_drive_sync_secret = the app's DRIVE_SYNC_SECRET).
-- ---------------------------------------------------------------------------
create or replace function private.invoke_drive_sync()
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
begin
  if not exists (select 1 from public.drive_connections c where c.status = 'active') then
    return;
  end if;
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'crm_app_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'crm_drive_sync_secret';
  if v_url is null or v_secret is null then
    raise warning 'crm drive sync: vault secrets crm_app_url / crm_drive_sync_secret are missing';
    return;
  end if;
  perform net.http_post(
    url := rtrim(v_url, '/') || '/api/drive/sync',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 5000
  );
end $$;

revoke all on function private.invoke_drive_sync() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('crm-drive-sync', '*/5 * * * *', 'select private.invoke_drive_sync()');
  end if;
end $$;
