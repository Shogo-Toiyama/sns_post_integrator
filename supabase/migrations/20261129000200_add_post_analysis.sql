create extension if not exists vector with schema extensions;

alter table public.saved_links
  add column platform text,
  add column processing_status text not null default 'pending'
    check (processing_status in ('pending', 'ready', 'failed')),
  add column title text,
  add column summary text,
  add column transcript text,
  add column scene text,
  add column topic text,
  add column thumbnail text,
  add column embedding extensions.vector(12),
  add column processed_at timestamptz;

create index saved_links_pending_idx on public.saved_links (created_at, id)
  where processing_status = 'pending';

grant update on table public.saved_links to service_role;
