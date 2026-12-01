BEGIN;

CREATE OR REPLACE FUNCTION public.record_razorpay_subscription_event(
  p_event_id TEXT,
  p_event_type TEXT,
  p_subscription_id TEXT,
  p_provider_status TEXT,
  p_plan_id TEXT,
  p_paid_count INTEGER,
  p_current_start TIMESTAMPTZ,
  p_current_end TIMESTAMPTZ,
  p_ended_at TIMESTAMPTZ,
  p_event_created_at TIMESTAMPTZ,
  p_payment_id TEXT,
  p_payment_amount BIGINT,
  p_currency TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  subscription_row public.razorpay_subscriptions%ROWTYPE;
  existing_event public.razorpay_subscription_events%ROWTYPE;
  inserted_event_id TEXT;
BEGIN
  IF p_event_id IS NULL OR p_event_id !~ '^evt_[A-Za-z0-9]+$'
     OR p_event_type IS NULL OR p_event_type NOT IN (
       'subscription.authenticated', 'subscription.activated',
       'subscription.charged', 'subscription.completed',
       'subscription.updated', 'subscription.pending',
       'subscription.halted', 'subscription.cancelled',
       'subscription.paused', 'subscription.resumed'
     )
     OR p_subscription_id IS NULL OR p_subscription_id !~ '^sub_[A-Za-z0-9]+$'
     OR p_provider_status IS NULL OR p_provider_status NOT IN (
       'created', 'authenticated', 'active', 'pending', 'halted',
       'cancelled', 'paused', 'resumed', 'completed', 'expired'
     )
     OR p_plan_id IS NULL OR p_plan_id !~ '^plan_[A-Za-z0-9]+$'
     OR p_paid_count IS NULL OR p_paid_count < 0 OR p_paid_count > 100
     OR p_event_created_at IS NULL
     OR p_currency IS DISTINCT FROM 'INR'
  THEN
    RAISE EXCEPTION 'Invalid subscription event data';
  END IF;

  SELECT * INTO subscription_row
    FROM public.razorpay_subscriptions AS rs
   WHERE rs.razorpay_subscription_id = p_subscription_id
   FOR UPDATE;
  IF NOT FOUND OR subscription_row.razorpay_plan_id IS DISTINCT FROM p_plan_id THEN
    RAISE EXCEPTION 'Subscription event does not match a registered plan';
  END IF;

  IF p_payment_id IS NOT NULL THEN
    IF p_payment_id !~ '^pay_[A-Za-z0-9]+$'
       OR p_payment_amount IS DISTINCT FROM subscription_row.amount
       OR p_event_type NOT IN (
         'subscription.activated', 'subscription.charged', 'subscription.completed'
       )
       OR p_current_end IS NULL
       OR (p_current_start IS NOT NULL AND p_current_end <= p_current_start)
    THEN
      RAISE EXCEPTION 'Captured subscription payment does not match its billing period';
    END IF;
  ELSIF p_payment_amount IS NOT NULL
     OR p_event_type = 'subscription.charged'
  THEN
    RAISE EXCEPTION 'A captured amount is required for a subscription charge';
  END IF;

  SELECT * INTO existing_event
    FROM public.razorpay_subscription_events AS se
   WHERE se.event_id = p_event_id
   FOR UPDATE;
  IF FOUND THEN
    IF existing_event.subscription_id IS DISTINCT FROM p_subscription_id
       OR existing_event.event_type IS DISTINCT FROM p_event_type
       OR existing_event.payment_id IS DISTINCT FROM p_payment_id
       OR existing_event.event_created_at IS DISTINCT FROM p_event_created_at
    THEN
      RAISE EXCEPTION 'Event ID is already associated with conflicting subscription data';
    END IF;
    RETURN 'duplicate';
  END IF;

  IF p_payment_id IS NOT NULL THEN
    SELECT * INTO existing_event
      FROM public.razorpay_subscription_events AS se
     WHERE se.payment_id = p_payment_id
     FOR UPDATE;
    IF FOUND THEN
      IF existing_event.subscription_id IS DISTINCT FROM p_subscription_id
         OR existing_event.event_type NOT IN (
           'subscription.activated', 'subscription.charged', 'subscription.completed'
         )
      THEN
        RAISE EXCEPTION 'Payment ID is already associated with a conflicting subscription event';
      END IF;
      RETURN 'duplicate';
    END IF;
  END IF;

  BEGIN
    INSERT INTO public.razorpay_subscription_events (
      event_id, subscription_id, event_type, payment_id, event_created_at
    )
    VALUES (
      p_event_id, p_subscription_id, p_event_type, p_payment_id, p_event_created_at
    )
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id INTO inserted_event_id;
  EXCEPTION WHEN unique_violation THEN
    IF p_payment_id IS NULL THEN
      RAISE;
    END IF;

    SELECT * INTO existing_event
      FROM public.razorpay_subscription_events AS se
     WHERE se.payment_id = p_payment_id
     FOR UPDATE;
    IF NOT FOUND
       OR existing_event.subscription_id IS DISTINCT FROM p_subscription_id
       OR existing_event.event_type NOT IN (
         'subscription.activated', 'subscription.charged', 'subscription.completed'
       )
    THEN
      RAISE EXCEPTION 'Payment ID is already associated with a conflicting subscription event';
    END IF;
    RETURN 'duplicate';
  END;

  IF inserted_event_id IS NULL THEN
    SELECT * INTO existing_event
      FROM public.razorpay_subscription_events AS se
     WHERE se.event_id = p_event_id
     FOR UPDATE;
    IF NOT FOUND
       OR existing_event.subscription_id IS DISTINCT FROM p_subscription_id
       OR existing_event.event_type IS DISTINCT FROM p_event_type
       OR existing_event.payment_id IS DISTINCT FROM p_payment_id
       OR existing_event.event_created_at IS DISTINCT FROM p_event_created_at
    THEN
      RAISE EXCEPTION 'Event ID is already associated with conflicting subscription data';
    END IF;
    RETURN 'duplicate';
  END IF;

  UPDATE public.razorpay_subscriptions AS rs
     SET status = CASE
           WHEN rs.last_event_at IS NULL OR p_event_created_at >= rs.last_event_at
             THEN p_provider_status
           ELSE rs.status
         END,
         paid_count = CASE
           WHEN rs.last_event_at IS NULL OR p_event_created_at >= rs.last_event_at
             THEN p_paid_count
           ELSE rs.paid_count
         END,
         authenticated_at = CASE
           WHEN p_event_type = 'subscription.authenticated'
             THEN COALESCE(rs.authenticated_at, p_event_created_at)
           ELSE rs.authenticated_at
         END,
         activated_at = CASE
           WHEN p_event_type = 'subscription.activated'
             THEN COALESCE(rs.activated_at, p_event_created_at)
           ELSE rs.activated_at
         END,
         current_start = CASE
           WHEN rs.last_event_at IS NULL OR p_event_created_at >= rs.last_event_at
             THEN COALESCE(p_current_start, rs.current_start)
           ELSE rs.current_start
         END,
         current_end = CASE
           WHEN rs.last_event_at IS NULL OR p_event_created_at >= rs.last_event_at
             THEN COALESCE(p_current_end, rs.current_end)
           ELSE rs.current_end
         END,
         paid_through = CASE
           WHEN p_payment_id IS NOT NULL AND p_current_end IS NOT NULL
             THEN GREATEST(
               COALESCE(rs.paid_through, p_current_end),
               p_current_end
             )
           ELSE rs.paid_through
         END,
         ended_at = CASE
           WHEN rs.last_event_at IS NULL OR p_event_created_at >= rs.last_event_at
             THEN COALESCE(p_ended_at, rs.ended_at)
           ELSE rs.ended_at
         END,
         last_payment_id = COALESCE(p_payment_id, rs.last_payment_id),
         last_payment_failed_at = CASE
           WHEN p_event_type IN ('subscription.pending', 'subscription.halted')
             THEN p_event_created_at
           WHEN p_payment_id IS NOT NULL
                AND (rs.last_event_at IS NULL OR p_event_created_at >= rs.last_event_at)
             THEN NULL
           ELSE rs.last_payment_failed_at
         END,
         last_event_at = GREATEST(
           COALESCE(rs.last_event_at, p_event_created_at),
           p_event_created_at
         ),
         updated_at = pg_catalog.now()
   WHERE rs.razorpay_subscription_id = p_subscription_id;

  RETURN 'recorded';
END;
$function$;

ALTER FUNCTION public.record_razorpay_subscription_event(
  TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ,
  TIMESTAMPTZ, TIMESTAMPTZ, TEXT, BIGINT, TEXT
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_razorpay_subscription_event(
  TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ,
  TIMESTAMPTZ, TIMESTAMPTZ, TEXT, BIGINT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_razorpay_subscription_event(
  TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ,
  TIMESTAMPTZ, TIMESTAMPTZ, TEXT, BIGINT, TEXT
) TO service_role;

DO $subscription_event_rpc_acl$
DECLARE
  event_rpc OID := 'public.record_razorpay_subscription_event(text,text,text,text,text,integer,timestamptz,timestamptz,timestamptz,timestamptz,text,bigint,text)'::regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_proc AS p
     WHERE p.oid = event_rpc
       AND p.proowner = 'postgres'::regrole::oid
       AND p.prosecdef
       AND EXISTS (
         SELECT 1
           FROM pg_catalog.pg_options_to_table(p.proconfig) AS option
          WHERE option.option_name = 'search_path'
            AND  option.option_value = '""'
       )
  ) THEN
    RAISE EXCEPTION 'Subscription event RPC must remain postgres-owned, SECURITY DEFINER, with an empty search_path';
  END IF;

  IF NOT pg_catalog.has_function_privilege('service_role', event_rpc, 'EXECUTE')
     OR pg_catalog.has_function_privilege('anon', event_rpc, 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', event_rpc, 'EXECUTE')
     OR EXISTS (
       SELECT 1
         FROM pg_catalog.pg_proc AS p
         CROSS JOIN LATERAL pg_catalog.unnest(
           COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
         ) AS acl_entry(item)
         CROSS JOIN LATERAL pg_catalog.aclexplode(ARRAY[acl_entry.item]) AS acl
        WHERE p.oid = event_rpc
          AND acl.privilege_type = 'EXECUTE'
          AND acl.grantee <> p.proowner
          AND acl.grantee <> 'service_role'::regrole::oid
     )
  THEN
    RAISE EXCEPTION 'Subscription event RPC execute permission must remain service_role-only';
  END IF;
END;
$subscription_event_rpc_acl$;

COMMIT;
