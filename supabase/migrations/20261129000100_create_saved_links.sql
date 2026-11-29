create table public.saved_links (
  id uuid primary key default gen_random_uuid(),
  url text not null unique check (octet_length(url) between 1 and 2048),
  hostname text not null,
  created_at timestamptz not null default now()
);

create index saved_links_created_at_idx on public.saved_links (created_at desc, id desc);

alter table public.saved_links enable row level security;
revoke all on table public.saved_links from public, anon, authenticated;
grant select, insert on table public.saved_links to service_role;
