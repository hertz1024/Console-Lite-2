create table if not exists meetings (
  id uuid primary key,
  title text not null,
  recovery_hash text not null,
  revision integer not null default 0 check (revision >= 0),
  publication_revision integer not null default 0 check (publication_revision >= 0),
  draft jsonb not null,
  published jsonb
);

do $$
begin
  if (
    select count(*)
    from pg_attribute
    where attrelid = 'meetings'::regclass
      and not attisdropped
      and attname = any(array[
        'created_at', 'updated_at', 'archived_at', 'recovery_retry_expires_at',
        'seats', 'roster_revision', 'speaker_queue', 'published_queue',
        'speaker_lists', 'published_speaker_list', 'votes', 'published_vote',
        'files', 'published_file', 'timers'
      ])
  ) < 15 then
    alter table meetings
      add column if not exists created_at timestamptz not null default clock_timestamp(),
      add column if not exists updated_at timestamptz not null default clock_timestamp(),
      add column if not exists archived_at timestamptz,
      add column if not exists recovery_retry_expires_at timestamptz,
      add column if not exists seats jsonb not null default '[]'::jsonb,
      add column if not exists roster_revision integer not null default 0 check (roster_revision >= 0),
      add column if not exists speaker_queue jsonb not null default '{"entries":[],"currentIndex":0}'::jsonb,
      add column if not exists published_queue jsonb,
      add column if not exists speaker_lists jsonb not null default '[]'::jsonb,
      add column if not exists published_speaker_list jsonb,
      add column if not exists votes jsonb not null default '[]'::jsonb,
      add column if not exists published_vote jsonb,
      add column if not exists files jsonb not null default '[]'::jsonb,
      add column if not exists published_file jsonb,
      add column if not exists timers jsonb not null default '[]'::jsonb;
  end if;
end $$;

do $$
begin
  if exists (select 1 from meetings where timers = '[]'::jsonb and draft is not null) then
    update meetings
    set
      draft = case
        when draft is not null and draft->>'id' is null then draft || jsonb_build_object('id', '00000000-0000-4000-8000-000000000002')
        else draft
      end,
      published = case
        when published is not null and published->>'id' is null and draft is not null
          and published->>'label' = draft->>'label' and published->>'durationMs' = draft->>'durationMs'
          then published || jsonb_build_object('id', coalesce(draft->>'id', '00000000-0000-4000-8000-000000000002'))
        else published
      end,
      timers = jsonb_build_array(
        jsonb_build_object(
          'id', coalesce(draft->>'id', '00000000-0000-4000-8000-000000000002'),
          'label', coalesce(draft->>'label', 'Timer'),
          'durationMs', coalesce(round((draft->>'durationMs')::numeric)::integer, 60000),
          'remainingMs', coalesce(round((draft->>'remainingMs')::numeric)::integer, 60000),
          'deadlineMs', case when draft->'deadlineMs' is null or draft->>'deadlineMs' is null then null else round((draft->>'deadlineMs')::numeric)::bigint end
        )
      )
    where timers = '[]'::jsonb and draft is not null;
  end if;
end $$;

do $$
begin
  if exists (
    select 1 from meetings
    where speaker_lists = '[]'::jsonb
      and jsonb_typeof(speaker_queue->'entries') = 'array'
      and jsonb_array_length(speaker_queue->'entries') > 0
  ) then
    update meetings
    set
      speaker_lists = jsonb_build_array(
        jsonb_build_object(
          'id', '00000000-0000-4000-8000-000000000001',
          'name', '主发言名单',
          'entries', speaker_queue->'entries',
          'currentIndex', coalesce((speaker_queue->>'currentIndex')::integer, 0),
          'speech', jsonb_build_object(
            'current', jsonb_build_object('durationMs', 90000, 'remainingMs', 90000, 'deadlineMs', null),
            'total', jsonb_build_object('durationMs', 0, 'remainingMs', 0, 'deadlineMs', null)
          )
        )
      ),
      published_speaker_list = case
        when published_queue is not null and published_speaker_list is null then
          jsonb_build_object(
            'id', '00000000-0000-4000-8000-000000000001',
            'name', '主发言名单',
            'entries', published_queue->'entries',
            'currentIndex', coalesce((published_queue->>'currentIndex')::integer, 0),
            'speech', jsonb_build_object(
              'current', jsonb_build_object('durationMs', 90000, 'remainingMs', 90000, 'deadlineMs', null),
              'total', jsonb_build_object('durationMs', 0, 'remainingMs', 0, 'deadlineMs', null)
            )
          )
        else published_speaker_list
      end
    where speaker_lists = '[]'::jsonb
      and jsonb_typeof(speaker_queue->'entries') = 'array'
      and jsonb_array_length(speaker_queue->'entries') > 0;
  end if;
end $$;

create table if not exists grants (
  id uuid primary key,
  meeting_id uuid not null references meetings (id) on delete cascade,
  role text not null check (role in ('owner', 'editor', 'projector')),
  token_hash text not null unique,
  created_at timestamptz not null default clock_timestamp(),
  revoked_at timestamptz
);
create index if not exists grants_meeting_id_idx on grants (meeting_id);
do $$
declare
  constraint_def text;
  index_def text;
  index_valid boolean;
begin
  if (
    select count(*)
    from pg_attribute
    where attrelid = 'grants'::regclass
      and not attisdropped
      and attname = any(array['seat_name', 'seat_id'])
  ) < 2 then
    alter table grants
      add column if not exists seat_name text,
      add column if not exists seat_id uuid;
  end if;

  select lower(pg_get_constraintdef(oid)) into constraint_def
  from pg_constraint
  where conrelid = 'grants'::regclass
    and conname = 'grants_role_check'
    and contype = 'c'
    and convalidated;
  if constraint_def is null
    or position('voter' in constraint_def) = 0
    or position('seat_id' in constraint_def) = 0
    or position('seat_name' in constraint_def) = 0
  then
    alter table grants drop constraint if exists grants_role_check;
    alter table grants add constraint grants_role_check check (
      role in ('owner', 'editor', 'projector', 'voter') and ((role = 'voter') = (seat_id is not null or seat_name is not null))
    );
  end if;

  select lower(pg_get_indexdef(c.oid)), i.indisvalid into index_def, index_valid
  from pg_class c
  join pg_index i on i.indexrelid = c.oid
  where i.indrelid = 'grants'::regclass
    and c.relname = 'grants_current_voter_idx';
  if index_def is null
    or not coalesce(index_valid, false)
    or index_def not like 'create unique index %'
    or position('coalesce' in index_def) = 0
    or position('seat_id' in index_def) = 0
    or position('seat_name' in index_def) = 0
    or position('voter' in index_def) = 0
    or position('revoked_at' in index_def) = 0
  then
    drop index if exists grants_current_voter_idx;
    create unique index grants_current_voter_idx on grants (meeting_id, coalesce(seat_id::text, seat_name))
      where role = 'voter' and revoked_at is null;
  end if;
end $$;
create index if not exists grants_revoked_at_idx on grants (revoked_at) where revoked_at is not null;

create table if not exists invitations (
  token_hash text primary key,
  meeting_id uuid not null references meetings (id) on delete cascade,
  role text not null check (role in ('editor', 'projector')),
  expires_at timestamptz not null,
  used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists invitations_meeting_id_idx on invitations (meeting_id);
do $$
declare
  constraint_def text;
begin
  if (
    select count(*)
    from pg_attribute
    where attrelid = 'invitations'::regclass
      and not attisdropped
      and attname = any(array['id', 'redemption_hash', 'seat_name', 'seat_id'])
  ) < 4 then
    alter table invitations
      add column if not exists id uuid not null default gen_random_uuid(),
      add column if not exists redemption_hash text,
      add column if not exists seat_name text,
      add column if not exists seat_id uuid;
  end if;

  select lower(pg_get_constraintdef(oid)) into constraint_def
  from pg_constraint
  where conrelid = 'invitations'::regclass
    and conname = 'invitations_role_check'
    and contype = 'c'
    and convalidated;
  if constraint_def is null
    or position('voter' in constraint_def) = 0
    or position('seat_id' in constraint_def) = 0
    or position('seat_name' in constraint_def) = 0
  then
    alter table invitations drop constraint if exists invitations_role_check;
    alter table invitations add constraint invitations_role_check check (
      role in ('editor', 'projector', 'voter') and ((role = 'voter') = (seat_id is not null or seat_name is not null))
    );
  end if;
end $$;
create unique index if not exists invitations_id_idx on invitations (id);
create index if not exists invitations_current_voter_seat_idx on invitations (meeting_id, seat_id)
  where role = 'voter' and used_at is null and revoked_at is null;

do $$
declare
  m record;
  updated_seats jsonb;
  elem jsonb;
  new_id text;
  new_status text;
begin
  for m in
    select id, seats from meetings
    where jsonb_typeof(seats) = 'array'
      and exists (
        select 1 from jsonb_array_elements(seats) as item
        where not (item ? 'id') or not (item ? 'status')
      )
  loop
    updated_seats := '[]'::jsonb;
    for elem in select value from jsonb_array_elements(m.seats) loop
      new_id := coalesce(elem->>'id', gen_random_uuid()::text);
      new_status := coalesce(
        elem->>'status',
        case when coalesce((elem->>'present')::boolean, false) then 'present' else 'unmarked' end
      );
      updated_seats := updated_seats || jsonb_build_array(
        jsonb_build_object(
          'id', new_id,
          'name', elem->>'name',
          'status', new_status,
          'present', new_status in ('present', 'voting')
        )
      );
    end loop;
    update meetings set seats = updated_seats where id = m.id;
  end loop;
end $$;

do $$
begin
  if exists (
    select 1 from grants
    where role = 'voter' and seat_id is null and seat_name is not null
  ) then
    update grants g
    set seat_id = matched.seat_id
    from (
      select m.id as meeting_id, elem->>'name' as seat_name, (elem->>'id')::uuid as seat_id
      from meetings m
      cross join jsonb_array_elements(m.seats) as elem
      where jsonb_typeof(m.seats) = 'array' and elem ? 'id' and elem ? 'name'
    ) matched
    where g.role = 'voter'
      and g.seat_id is null
      and g.seat_name is not null
      and g.meeting_id = matched.meeting_id
      and g.seat_name = matched.seat_name;
  end if;
end $$;

do $$
begin
  if exists (
    select 1 from invitations
    where role = 'voter' and seat_id is null and seat_name is not null
  ) then
    update invitations i
    set seat_id = matched.seat_id
    from (
      select m.id as meeting_id, elem->>'name' as seat_name, (elem->>'id')::uuid as seat_id
      from meetings m
      cross join jsonb_array_elements(m.seats) as elem
      where jsonb_typeof(m.seats) = 'array' and elem ? 'id' and elem ? 'name'
    ) matched
    where i.role = 'voter'
      and i.seat_id is null
      and i.seat_name is not null
      and i.meeting_id = matched.meeting_id
      and i.seat_name = matched.seat_name;
  end if;
end $$;

create table if not exists commands (
  meeting_id uuid not null references meetings (id) on delete cascade,
  id uuid not null,
  grant_id uuid not null references grants (id) on delete cascade,
  expected_revision integer not null check (expected_revision >= 0),
  request jsonb not null,
  result jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (meeting_id, id)
);
create index if not exists commands_grant_id_idx on commands (grant_id);
create index if not exists commands_created_at_idx on commands (created_at);

create or replace function console_lite_notify_updates() returns trigger language plpgsql as $$
begin
  if tg_table_name = 'meetings' then
    perform pg_notify('console_lite_updates', new.id::text);
  elsif tg_op = 'DELETE' or (old.revoked_at is null and new.revoked_at is not null) then
    perform pg_notify('console_lite_updates', old.meeting_id::text);
  end if;
  return null;
end;
$$;

do $$
declare
  meeting_trigger_def text;
  grant_trigger_def text;
begin
  select lower(pg_get_triggerdef(t.oid)) into meeting_trigger_def
  from pg_trigger t
  where t.tgrelid = 'meetings'::regclass
    and t.tgname = 'meeting_updates'
    and not t.tgisinternal;
  if meeting_trigger_def is null
    or position('update of revision, publication_revision' in meeting_trigger_def) = 0
    or position('is distinct from' in meeting_trigger_def) = 0
    or position('console_lite_notify_updates' in meeting_trigger_def) = 0
  then
    drop trigger if exists meeting_updates on meetings;
    create trigger meeting_updates after update of revision, publication_revision on meetings
      for each row when (old.revision is distinct from new.revision or old.publication_revision is distinct from new.publication_revision)
      execute function console_lite_notify_updates();
  end if;

  select lower(pg_get_triggerdef(t.oid)) into grant_trigger_def
  from pg_trigger t
  where t.tgrelid = 'grants'::regclass
    and t.tgname = 'grant_updates'
    and not t.tgisinternal;
  if grant_trigger_def is null
    or (position('after delete or update of revoked_at' in grant_trigger_def) = 0
        and position('after update of revoked_at or delete' in grant_trigger_def) = 0)
    or position('console_lite_notify_updates' in grant_trigger_def) = 0
  then
    drop trigger if exists grant_updates on grants;
    create trigger grant_updates after update of revoked_at or delete on grants
      for each row execute function console_lite_notify_updates();
  end if;
end $$;

create table if not exists meeting_files (
  id uuid primary key,
  meeting_id uuid not null references meetings (id) on delete cascade,
  name text not null,
  kind text not null check (kind in ('pdf', 'image', 'markdown')),
  mime_type text not null,
  size_bytes integer not null check (size_bytes > 0),
  page_count integer not null default 1 check (page_count >= 1),
  version integer not null default 1 check (version >= 1),
  content bytea,
  content_oid oid,
  created_at timestamptz not null default clock_timestamp(),
  constraint meeting_files_storage_check check (content_oid is not null or content is not null)
);
do $$
declare
  constraint_def text;
  content_not_null boolean;
  lo_trigger_def text;
begin
  if not exists (
    select 1
    from pg_attribute
    where attrelid = 'meeting_files'::regclass
      and not attisdropped
      and attname = 'version'
  ) then
    alter table meeting_files
      add column if not exists version integer not null default 1 check (version >= 1);
  end if;

  if not exists (
    select 1
    from pg_attribute
    where attrelid = 'meeting_files'::regclass
      and not attisdropped
      and attname = 'content_oid'
  ) then
    alter table meeting_files
      add column if not exists content_oid oid;
  end if;

  select attnotnull into content_not_null
  from pg_attribute
  where attrelid = 'meeting_files'::regclass
    and not attisdropped
    and attname = 'content';
  if coalesce(content_not_null, false) then
    alter table meeting_files alter column content drop not null;
  end if;

  select lower(pg_get_constraintdef(oid)) into constraint_def
  from pg_constraint
  where conrelid = 'meeting_files'::regclass
    and conname = 'meeting_files_storage_check'
    and contype = 'c'
    and convalidated;
  if constraint_def is null or position('content_oid' in constraint_def) = 0 then
    alter table meeting_files drop constraint if exists meeting_files_storage_check;
    alter table meeting_files
      add constraint meeting_files_storage_check check (content_oid is not null or content is not null);
  end if;

  select lower(pg_get_constraintdef(oid)) into constraint_def
  from pg_constraint
  where conrelid = 'meeting_files'::regclass
    and conname = 'meeting_files_kind_check'
    and contype = 'c'
    and convalidated;
  if constraint_def is null
    or position('pdf' in constraint_def) = 0
    or position('image' in constraint_def) = 0
    or position('markdown' in constraint_def) = 0
  then
    alter table meeting_files drop constraint if exists meeting_files_kind_check;
    alter table meeting_files
      add constraint meeting_files_kind_check check (kind in ('pdf', 'image', 'markdown'));
  end if;

  select lower(pg_get_triggerdef(t.oid)) into lo_trigger_def
  from pg_trigger t
  where t.tgrelid = 'meeting_files'::regclass
    and t.tgname = 'meeting_files_lo_cleanup'
    and not t.tgisinternal;
  if lo_trigger_def is not null
    and ((position('after delete or update of content_oid' in lo_trigger_def) = 0
          and position('after update of content_oid or delete' in lo_trigger_def) = 0)
         or position('console_lite_cleanup_file_lo' in lo_trigger_def) = 0)
  then
    drop trigger if exists meeting_files_lo_cleanup on meeting_files;
  end if;
end $$;

create or replace function console_lite_cleanup_file_lo() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.content_oid is not null
       and not exists (select 1 from meeting_files where content_oid = old.content_oid) then
      begin
        perform lo_unlink(old.content_oid);
      exception when undefined_object then
        null;
      end;
    end if;
    return old;
  end if;
  if tg_op = 'UPDATE' then
    if old.content_oid is not null
       and old.content_oid is distinct from new.content_oid
       and not exists (select 1 from meeting_files where content_oid = old.content_oid) then
      begin
        perform lo_unlink(old.content_oid);
      exception when undefined_object then
        null;
      end;
    end if;
    return new;
  end if;
  return null;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_trigger t
    where t.tgrelid = 'meeting_files'::regclass
      and t.tgname = 'meeting_files_lo_cleanup'
      and not t.tgisinternal
  ) then
    create trigger meeting_files_lo_cleanup
      after delete or update of content_oid on meeting_files
      for each row execute function console_lite_cleanup_file_lo();
  end if;
end $$;

create index if not exists meeting_files_meeting_id_idx on meeting_files (meeting_id);
create index if not exists meeting_files_content_oid_idx on meeting_files (content_oid) where content_oid is not null;

create index if not exists invitations_cleanup_revoked_idx on invitations (revoked_at) where revoked_at is not null;
create index if not exists invitations_cleanup_used_idx on invitations (used_at) where used_at is not null;
create index if not exists invitations_cleanup_expires_idx on invitations (expires_at) where used_at is null;
create index if not exists meetings_cleanup_archived_idx on meetings (archived_at) where archived_at is not null;
create index if not exists meetings_cleanup_updated_idx on meetings (updated_at) where archived_at is null;
