-- One-time SSE ticket claims and durable per-user stream-start rate limits.
-- The RPC is callable only by service_role; browser roles cannot claim tickets
-- or inspect/modify rate-limit state.
create table if not exists public.stock_stream_ticket_claims (
  nonce uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.stock_stream_rate_limits (
  user_id uuid primary key references auth.users(id) on delete cascade,
  window_started_at timestamptz not null,
  request_count integer not null check (request_count >= 0)
);

alter table public.stock_stream_ticket_claims enable row level security;
alter table public.stock_stream_rate_limits enable row level security;

revoke all on table public.stock_stream_ticket_claims from public, anon, authenticated;
revoke all on table public.stock_stream_rate_limits from public, anon, authenticated;
grant all on table public.stock_stream_ticket_claims to service_role;
grant all on table public.stock_stream_rate_limits to service_role;

create or replace function public.consume_stock_stream_ticket(
  p_user_id uuid,
  p_nonce uuid
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_count integer;
  v_now timestamptz := clock_timestamp();
begin
  if p_user_id is null or p_nonce is null then
    return false;
  end if;

  insert into public.stock_stream_ticket_claims (nonce, user_id)
  values (p_nonce, p_user_id)
  on conflict (nonce) do nothing;

  if not found then
    return false;
  end if;

  insert into public.stock_stream_rate_limits (user_id, window_started_at, request_count)
  values (p_user_id, v_now, 1)
  on conflict (user_id) do update
  set
    window_started_at = case
      when public.stock_stream_rate_limits.window_started_at <= v_now - interval '60 seconds'
        then v_now
      else public.stock_stream_rate_limits.window_started_at
    end,
    request_count = case
      when public.stock_stream_rate_limits.window_started_at <= v_now - interval '60 seconds'
        then 1
      else public.stock_stream_rate_limits.request_count + 1
    end
  returning request_count into v_count;

  -- At most six new stream connections per user in any rolling 60-second window.
  if v_count > 6 then
    return false;
  end if;

  -- Bound nonce storage without affecting the one-minute replay window.
  delete from public.stock_stream_ticket_claims
  where created_at < v_now - interval '1 day';

  return true;
end;
$$;

revoke all on function public.consume_stock_stream_ticket(uuid, uuid) from public, anon, authenticated;
grant execute on function public.consume_stock_stream_ticket(uuid, uuid) to service_role;
