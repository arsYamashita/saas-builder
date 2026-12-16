-- Migration 0022: subscription_checkout_reservations.payload_hash
--
-- PR #71 adds a hash of the exact Stripe Checkout params to the Stripe
-- idempotency key, so a changed payload gets a new key. 0019 hands the
-- SAME reservation back to every request with the same attempt_id, so a
-- second request of one attempt with a changed payload (referral cookie
-- set, plan or price changed) passed the reservation and created a second
-- Checkout Session. The user could then pay both.
--
-- This migration stores the payload hash on the reservation and compares
-- it inside the same atomic function call:
--   - same attempt_id, same hash      -> the same reservation (a retry;
--                                        Stripe replays the same session)
--   - same attempt_id, different hash -> raise CHECKOUT_PAYLOAD_MISMATCH;
--                                        the route answers 409 without
--                                        calling Stripe and without
--                                        releasing the live reservation
-- Hashes are compared with IS NOT DISTINCT FROM:
--   - a reservation written before this migration has a NULL hash. A new
--     caller always sends a hash, so it is refused (fail-closed): its
--     Stripe key would differ from the key the earlier request used, so
--     letting it through would create a second session. The block lasts
--     until the reservation expires (TTL, 30 minutes by default) or the
--     webhook releases it.
--   - a caller that sends no hash (code deployed before this change)
--     against a reservation without a hash keeps the 0019 behaviour.
--
-- The 0019 function (4 arguments) is dropped and replaced by one with a
-- fifth argument p_payload_hash default null, so a 4-argument call from
-- older code still resolves to exactly one function. The drop, create,
-- revoke and grant run inside one DO statement: a failure part-way rolls
-- all of it back, and no window exists where the new function is
-- executable by PUBLIC.

alter table subscription_checkout_reservations
  add column if not exists payload_hash text;

comment on column subscription_checkout_reservations.payload_hash is
  'Hash of the Stripe Checkout params (hashPayload) of the request that made this reservation. NULL on rows written before migration 0022; a NULL never matches a non-NULL request hash (fail-closed).';

do $migration$
begin
  drop function if exists public.reserve_subscription_checkout_slot(uuid, uuid, text, int);

  create function public.reserve_subscription_checkout_slot(
    p_tenant_id uuid,
    p_user_id uuid,
    p_attempt_id text default null,
    p_ttl_seconds int default 1800,
    p_payload_hash text default null
  )
  returns uuid
  language plpgsql
  security definer
  set search_path = public, pg_temp
  as $fn$
  declare
    v_reservation_id uuid;
    v_existing_id uuid;
    v_existing_attempt_id text;
    v_existing_payload_hash text;
  begin
    delete from public.subscription_checkout_reservations
    where tenant_id = p_tenant_id
      and user_id = p_user_id
      and expires_at < now();

    select id, attempt_id, payload_hash
      into v_existing_id, v_existing_attempt_id, v_existing_payload_hash
    from public.subscription_checkout_reservations
    where tenant_id = p_tenant_id
      and user_id = p_user_id
    for update;

    if v_existing_id is not null then
      if p_attempt_id is not null and v_existing_attempt_id = p_attempt_id then
        if v_existing_payload_hash is not distinct from p_payload_hash then
          return v_existing_id;
        end if;
        raise exception 'CHECKOUT_PAYLOAD_MISMATCH';
      end if;
      raise exception 'SUBSCRIPTION_CONFLICT';
    end if;

    if exists (
      select 1 from public.subscriptions
      where tenant_id = p_tenant_id
        and user_id = p_user_id
        and status in ('active', 'trialing', 'past_due')
    ) then
      raise exception 'SUBSCRIPTION_CONFLICT';
    end if;

    insert into public.subscription_checkout_reservations
      (tenant_id, user_id, attempt_id, payload_hash, expires_at)
    values
      (p_tenant_id, p_user_id, p_attempt_id, p_payload_hash,
       now() + make_interval(secs => p_ttl_seconds))
    returning id into v_reservation_id;

    return v_reservation_id;
  exception
    when unique_violation then
      raise exception 'SUBSCRIPTION_CONFLICT';
  end;
  $fn$;

  revoke all on function public.reserve_subscription_checkout_slot(
    uuid, uuid, text, int, text
  ) from public;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on function public.reserve_subscription_checkout_slot(
      uuid, uuid, text, int, text
    ) from authenticated;
  end if;

  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.reserve_subscription_checkout_slot(
      uuid, uuid, text, int, text
    ) from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.reserve_subscription_checkout_slot(
      uuid, uuid, text, int, text
    ) to service_role;
  end if;
end
$migration$;
