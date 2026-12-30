-- Alis Voice AI v3.1.0 — Supabase PostgreSQL Schema
create extension if not exists pgcrypto;

create table if not exists public.alice_settings (
  device_id text primary key,
  user_name text not null default 'คุณอุดมศักดิ์',
  model text not null default 'auto',
  smart_mode text not null default 'smart',
  memory_notes text not null default '',
  voice_on boolean not null default true,
  voice_boost boolean not null default true,
  rate real not null default 0.98,
  pitch real not null default 1.05,
  echo_guard boolean not null default true,
  show_caption boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- อัปเกรดตารางเดิมจาก v2.9 / v3.0 อย่างปลอดภัยโดยไม่ลบข้อมูลเก่า
alter table public.alice_settings add column if not exists smart_mode text not null default 'smart';
alter table public.alice_settings add column if not exists memory_notes text not null default '';
alter table public.alice_settings add column if not exists voice_boost boolean not null default true;

create table if not exists public.alice_messages (
  id uuid primary key default gen_random_uuid(),
  device_id text not null,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  provider text,
  model text,
  created_at timestamptz not null default now()
);

create index if not exists idx_alice_messages_device_created
  on public.alice_messages (device_id, created_at desc);

create or replace function public.handle_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_alice_settings_updated_at on public.alice_settings;
create trigger trg_alice_settings_updated_at
  before update on public.alice_settings
  for each row execute function public.handle_updated_at();

alter table public.alice_settings enable row level security;
alter table public.alice_messages enable row level security;

drop policy if exists "deny_public_settings" on public.alice_settings;
drop policy if exists "deny_public_messages" on public.alice_messages;

create policy "deny_public_settings" on public.alice_settings for all using (false) with check (false);
create policy "deny_public_messages" on public.alice_messages for all using (false) with check (false);
