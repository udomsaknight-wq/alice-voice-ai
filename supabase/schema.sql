-- ============================================================================
-- ALICE Voice AI v2.6 — Supabase PostgreSQL Schema
-- วิธีใช้: คัดลอกไฟล์นี้ทั้งหมดไปวางใน Supabase Dashboard > SQL Editor แล้วกด Run
-- ============================================================================

create extension if not exists pgcrypto;

-- 1) ตารางเก็บการตั้งค่าของอลิส (ซิงค์ข้ามอุปกรณ์ด้วย device_id)
create table if not exists public.alice_settings (
  device_id text primary key,
  user_name text not null default 'คุณอุดมศักดิ์',
  model text not null default 'auto',
  voice_on boolean not null default true,
  rate real not null default 0.98,
  pitch real not null default 1.08,
  echo_guard boolean not null default true,
  show_caption boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 2) ตารางเก็บประวัติการสนทนาและบริบทความจำ
create table if not exists public.alice_messages (
  id uuid primary key default gen_random_uuid(),
  device_id text not null,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  provider text,
  model text,
  created_at timestamptz not null default now()
);

-- ดัชนีช่วยให้ดึงประวัติล่าสุดเร็วขึ้น
create index if not exists idx_alice_messages_device_created
  on public.alice_messages (device_id, created_at desc);

-- Trigger อัปเดต updated_at อัตโนมัติเมื่อมีการแก้ไขการตั้งค่า
create or replace function public.handle_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_alice_settings_updated_at on public.alice_settings;
create trigger trg_alice_settings_updated_at
  before update on public.alice_settings
  for each row
  execute function public.handle_updated_at();

-- เปิด Row Level Security (RLS) เพื่อความปลอดภัย
-- ฝั่ง Vercel Serverless API จะเชื่อมต่อด้วย SUPABASE_SERVICE_ROLE_KEY (Server-side เท่านั้น)
-- จึงไม่อนุญาตให้ Client ภายนอกยิงเข้าตารางโดยตรง
alter table public.alice_settings enable row level security;
alter table public.alice_messages enable row level security;

-- ลบ policy เก่าหากมี เพื่อป้องกันการรันซ้ำแล้วเกิด error
drop policy if exists "deny_public_settings" on public.alice_settings;
drop policy if exists "deny_public_messages" on public.alice_messages;

create policy "deny_public_settings"
  on public.alice_settings
  for all
  using (false)
  with check (false);

create policy "deny_public_messages"
  on public.alice_messages
  for all
  using (false)
  with check (false);
