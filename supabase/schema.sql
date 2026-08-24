-- OutageRadar — Phase 1 schema
-- Run once against a fresh Supabase project: Dashboard → SQL Editor → paste → Run.

create extension if not exists "pgcrypto"; -- gen_random_uuid()

create table if not exists vendors (
  id                          uuid primary key default gen_random_uuid(),
  slug                        text not null unique,
  name                        text not null,
  category                    text not null default 'other',
  status_page_url             text not null,
  platform_type               text not null default 'auto'
                                 check (platform_type in ('statuspage', 'instatus', 'auto', 'unverified')),
  resolved_api_path           text,
  current_status              text not null default 'unknown'
                                 check (current_status in
                                   ('operational', 'degraded', 'partial_outage', 'major_outage', 'maintenance', 'unknown')),
  current_status_description  text,
  last_checked_at             timestamptz,
  last_changed_at             timestamptz,
  last_error                  text,
  consecutive_failures        integer not null default 0,
  created_at                  timestamptz not null default now()
);

create table if not exists vendor_status_events (
  id                  bigint generated always as identity primary key,
  vendor_id           uuid not null references vendors(id) on delete cascade,
  status              text not null,
  status_description  text,
  detected_at          timestamptz not null default now(),
  raw_payload         jsonb
);

create index if not exists vendor_status_events_vendor_id_detected_at_idx
  on vendor_status_events (vendor_id, detected_at desc);

-- Public read access: Phase 2's dashboard will read this with the publishable
-- (anon) key. Writes are performed only by the poller Worker using Supabase's
-- Secret key, which bypasses RLS entirely — no insert/update policy is
-- defined for anon/authenticated on purpose, so this stays read-only from
-- the outside until Phase 3 adds real write paths behind auth.
alter table vendors enable row level security;
alter table vendor_status_events enable row level security;

create policy "vendors are publicly readable"
  on vendors for select
  to anon, authenticated
  using (true);

create policy "status events are publicly readable"
  on vendor_status_events for select
  to anon, authenticated
  using (true);
