-- 購清楚 3.4：手機推播
-- 1) 每台手機的推播訂閱（只看得到、改得到自己的）
create table if not exists public.push_subs (
  endpoint   text primary key,
  email      text not null default public.current_email(),
  sub        jsonb not null,
  ua         text check (char_length(ua) <= 300),
  created_at timestamptz not null default now()
);
alter table public.push_subs enable row level security;
drop policy if exists push_own on public.push_subs;
create policy push_own on public.push_subs for all
  using (email = public.current_email()) with check (email = public.current_email());

-- 2) 已經送過的通知（避免同一件事重複推），只有後端（service role）會用，沒有開放給 App
create table if not exists public.push_log (
  key     text primary key,
  sent_at timestamptz not null default now()
);
alter table public.push_log enable row level security;

-- 3) 推播金鑰放在 Vault（值另外用 vault.create_secret 設定，不放在程式碼裡），只有後端 service role 讀得到
create or replace function public.push_config() returns jsonb
language sql security definer set search_path = '' as $$
  select jsonb_build_object(
    'vapid_public',  (select decrypted_secret from vault.decrypted_secrets where name = 'push_vapid_public'),
    'vapid_private', (select decrypted_secret from vault.decrypted_secrets where name = 'push_vapid_private'),
    'cron_secret',   (select decrypted_secret from vault.decrypted_secrets where name = 'push_cron_secret'));
$$;
revoke all on function public.push_config() from public, anon, authenticated;
grant execute on function public.push_config() to service_role;

-- 4) 每 2 分鐘叫一次 push 函式，檢查「提醒時間到了」和「家人買好了」
--    需要 pg_cron、pg_net 兩個擴充；CRON 密碼放在 Vault，名稱 push_cron_secret（值另外設定，不放在程式碼裡）
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('restock-push', '*/2 * * * *', $$
  select net.http_post(
    url := 'https://hrgzbugycehfprqavlyt.supabase.co/functions/v1/push',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'push_cron_secret')
    ),
    body := '{"type":"cron"}'::jsonb
  );
$$);
