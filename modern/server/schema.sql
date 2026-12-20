create table if not exists meetings (
  id uuid primary key,
  title text not null,
  recovery_hash text not null,
  revision integer not null default 0 check (revision >= 0),
  publication_revision integer not null default 0 check (publication_revision >= 0),
  draft jsonb not null,
  published jsonb
);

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

create table if not exists grants (
  id uuid primary key,
  meeting_id uuid not null references meetings (id) on delete cascade,
  role text not null check (role in ('owner', 'editor', 'projector')),
  token_hash text not null unique,
  created_at timestamptz not null default clock_timestamp(),
  revoked_at timestamptz
);
create index if not exists grants_meeting_id_idx on grants (meeting_id);
alter table grants
  add column if not exists seat_name text,
  add column if not exists seat_id uuid,
  drop constraint if exists grants_role_check;
alter table grants add constraint grants_role_check check (
  role in ('owner', 'editor', 'projector', 'voter') and ((role = 'voter') = (seat_id is not null or seat_name is not null))
);
drop index if exists grants_current_voter_idx;
create unique index if not exists grants_current_voter_idx on grants (meeting_id, coalesce(seat_id::text, seat_name))
  where role = 'voter' and revoked_at is null;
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
alter table invitations
  add column if not exists id uuid not null default gen_random_uuid(),
  add column if not exists redemption_hash text,
  add column if not exists seat_name text,
  add column if not exists seat_id uuid,
  drop constraint if exists invitations_role_check;
alter table invitations add constraint invitations_role_check check (
  role in ('editor', 'projector', 'voter') and ((role = 'voter') = (seat_id is not null or seat_name is not null))
);
create unique index if not exists invitations_id_idx on invitations (id);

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
          'present', new_status = 'present'
        )
      );
    end loop;
    update meetings set seats = updated_seats where id = m.id;
  end loop;
end $$;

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

drop trigger if exists meeting_updates on meetings;
create trigger meeting_updates after update of revision, publication_revision on meetings
  for each row when (old.revision is distinct from new.revision or old.publication_revision is distinct from new.publication_revision)
  execute function console_lite_notify_updates();

drop trigger if exists grant_updates on grants;
create trigger grant_updates after update of revoked_at or delete on grants
  for each row execute function console_lite_notify_updates();

create table if not exists meeting_files (
  id uuid primary key,
  meeting_id uuid not null references meetings (id) on delete cascade,
  name text not null,
  kind text not null check (kind in ('pdf', 'image', 'markdown')),
  mime_type text not null,
  size_bytes integer not null check (size_bytes > 0),
  page_count integer not null default 1 check (page_count >= 1),
  version integer not null default 1 check (version >= 1),
  content bytea not null,
  created_at timestamptz not null default clock_timestamp()
);
alter table meeting_files
  add column if not exists version integer not null default 1 check (version >= 1),
  drop constraint if exists meeting_files_kind_check;
alter table meeting_files
  add constraint meeting_files_kind_check check (kind in ('pdf', 'image', 'markdown'));
create index if not exists meeting_files_meeting_id_idx on meeting_files (meeting_id);

create index if not exists invitations_cleanup_revoked_idx on invitations (revoked_at) where revoked_at is not null;
create index if not exists invitations_cleanup_used_idx on invitations (used_at) where used_at is not null;
create index if not exists invitations_cleanup_expires_idx on invitations (expires_at) where used_at is null;
create index if not exists meetings_cleanup_archived_idx on meetings (archived_at) where archived_at is not null;
create index if not exists meetings_cleanup_updated_idx on meetings (updated_at) where archived_at is null;
