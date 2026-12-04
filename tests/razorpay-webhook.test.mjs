import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  processCapturedPayment,
  validateCheckoutPayment,
  verifyRazorpaySignature,
  verifyCheckoutSignature,
  WebhookValidationError,
} from "../lib/razorpay-payments.ts";
import {
  getSubscriptionPlanId,
  processCapturedSubscriptionPayment,
  processSubscriptionWebhook,
  SUBSCRIPTION_CYCLE_COUNT,
  SUBSCRIPTION_PRODUCTS,
  SubscriptionValidationError,
  validateProviderSubscription,
  verifyCandidateSubscriptionRecovery,
  verifySubscriptionSignature,
} from "../lib/razorpay-subscriptions.ts";
import { getRazorpayErrorDetails } from "../lib/razorpay.ts";
import { getBearerToken } from "../lib/auth-utils.ts";

const userId = "9a7b6c5d-4e3f-2a1b-8c7d-6e5f4a3b2c1d";
const recoverySubscriptionId = "sub_U4KEhznOepCi7z";
const recoveryPaymentId = "pay_U4KRC6a843FG6n";
const recoveryPlanId = "plan_StarterNode123";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const payload = {
  id: "evt_capture123",
  event: "payment.captured",
  payload: {
    payment: {
      entity: {
        id: "pay_capture123",
        order_id: "order_test123",
        amount: 49900,
        currency: "INR",
        status: "captured",
        captured: true,
      },
    },
  },
};

test("Razorpay subscription error logs expose normalized provider diagnostics only", () => {
  const details = getRazorpayErrorDetails({
    statusCode: 400,
    error: {
      code: "BAD_REQUEST_ERROR",
      description: "The selected plan is invalid.",
      source: "business",
      step: "subscription_create",
      reason: "invalid_plan",
      metadata: { credential: "must-not-be-logged" },
    },
    config: { headers: { Authorization: "must-not-be-logged" } },
  });

  assert.deepEqual(details, {
    statusCode: 400,
    code: "BAD_REQUEST_ERROR",
    description: "The selected plan is invalid.",
    source: "business",
    step: "subscription_create",
    reason: "invalid_plan",
  });

  const fallback = getRazorpayErrorDetails(
    new Error("Unable to reach Razorpay."),
  );
  assert.equal(fallback.name, "Error");
  assert.equal(fallback.message, "Unable to reach Razorpay.");
  assert.equal(getRazorpayErrorDetails({ toString: "not callable" }).message, undefined);
});

function storedOrder(overrides = {}) {
  return {
    razorpay_order_id: "order_test123",
    user_id: userId,
    plan: "pro",
    amount: 49900,
    currency: "INR",
    status: "created",
    razorpay_payment_id: null,
    event_id: null,
    ...overrides,
  };
}

function providerOrder(overrides = {}) {
  return {
    id: "order_test123",
    amount: 49900,
    amount_paid: 49900,
    currency: "INR",
    status: "paid",
    notes: { userId, plan: "pro" },
    ...overrides,
  };
}

function deps(overrides = {}) {
  return {
    getStoredOrder: async () => storedOrder(),
    fetchProviderOrder: async () => providerOrder(),
    recordCapture: async () => "recorded",
    ...overrides,
  };
}

const subscriptionRow = {
  razorpay_subscription_id: "sub_test123",
  razorpay_plan_id: "plan_starter123",
  user_id: userId,
  product: "starter_node",
  entitlement: "pro",
  amount: 250000,
  currency: "INR",
  status: "created",
  paid_through: null,
};

function providerSubscription(overrides = {}) {
  return {
    id: subscriptionRow.razorpay_subscription_id,
    plan_id: subscriptionRow.razorpay_plan_id,
    status: "active",
    current_start: 1794700000,
    current_end: 1797292000,
    ended_at: null,
    paid_count: 1,
    notes: { userId, product: "starter_node", entitlement: "pro" },
    ...overrides,
  };
}

function subscriptionWebhook(event, overrides = {}) {
  const payment = event === "subscription.charged"
    ? {
        id: "pay_subscription123",
        amount: 250000,
        currency: "INR",
        status: "captured",
        captured: "1",
      }
    : undefined;
  return {
    id: "evt_subscription123",
    event,
    created_at: 1794700100,
    payload: {
      subscription: { entity: { id: subscriptionRow.razorpay_subscription_id } },
      ...(payment ? { payment: { entity: payment } } : {}),
    },
    ...overrides,
  };
}

function subscriptionPaymentCaptured(paymentOverrides = {}, overrides = {}) {
  return {
    id: "evt_paymentcapture123",
    event: "payment.captured",
    created_at: 1794700100,
    payload: {
      payment: {
        entity: {
          id: "pay_subscription123",
          subscription_id: "sub_test123",
          amount: 250000,
          currency: "INR",
          status: "captured",
          captured: true,
          ...paymentOverrides,
        },
      },
    },
    ...overrides,
  };
}

async function withStarterPlanId(callback) {
  const previousPlanId = process.env.RAZORPAY_STARTER_PLAN_ID;
  process.env.RAZORPAY_STARTER_PLAN_ID = subscriptionRow.razorpay_plan_id;
  try {
    return await callback();
  } finally {
    if (previousPlanId === undefined) {
      delete process.env.RAZORPAY_STARTER_PLAN_ID;
    } else {
      process.env.RAZORPAY_STARTER_PLAN_ID = previousPlanId;
    }
  }
}

test("webhook signature verifies the exact raw body and rejects invalid signatures", () => {
  const rawBody = JSON.stringify(payload);
  const valid = createHmac("sha256", "test-secret").update(rawBody).digest("hex");
  assert.equal(verifyRazorpaySignature(rawBody, valid, "test-secret"), true);
  assert.equal(verifyRazorpaySignature(rawBody, "0".repeat(64), "test-secret"), false);
  assert.equal(verifyRazorpaySignature(rawBody, null, "test-secret"), false);
});

test("checkout signature verifies order_id|payment_id and rejects invalid values", () => {
  const orderId = "order_test123";
  const paymentId = "pay_capture123";
  const secret = "checkout-test-secret";
  const signature = createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

  assert.equal(verifyCheckoutSignature(orderId, paymentId, signature, secret), true);
  assert.equal(verifyCheckoutSignature(orderId, paymentId, "0".repeat(64), secret), false);
  assert.equal(verifyCheckoutSignature(orderId, paymentId, signature, "wrong-secret"), false);
  assert.equal(verifyCheckoutSignature("order_wrong", paymentId, signature, secret), false);
  assert.equal(verifyCheckoutSignature(orderId, paymentId, "bad-signature", secret), false);
});

test("checkout verification accepts only matching captured payments or pending captures", () => {
  const captured = {
    id: "pay_capture123",
    order_id: "order_test123",
    amount: 49900,
    currency: "INR",
    status: "captured",
    captured: true,
  };
  assert.deepEqual(
    validateCheckoutPayment(
      captured,
      providerOrder(),
      storedOrder(),
      userId,
      "order_test123",
      "pay_capture123",
    ),
    { userId, plan: "pro", captured: true },
  );

  assert.deepEqual(
    validateCheckoutPayment(
      { ...captured, status: "authorized", captured: false },
      providerOrder({ status: "attempted", amount_paid: 0 }),
      storedOrder(),
      userId,
      "order_test123",
      "pay_capture123",
    ),
    { userId, plan: "pro", captured: false },
  );
  assert.throws(
    () =>
      validateCheckoutPayment(
        captured,
        providerOrder(),
        storedOrder(),
        "11111111-1111-4111-8111-111111111111",
        "order_test123",
        "pay_capture123",
      ),
    WebhookValidationError,
  );
  assert.throws(
    () =>
      validateCheckoutPayment(
        { ...captured, status: "failed", captured: false },
        providerOrder(),
        storedOrder(),
        userId,
        "order_test123",
        "pay_capture123",
      ),
    WebhookValidationError,
  );
});

test("duplicate capture deliveries return duplicate and do not grant the plan twice", async () => {
  let order = storedOrder();
  let grants = 0;
  const dependencies = deps({
    getStoredOrder: async () => order,
    recordCapture: async (payment, user, plan) => {
      if (order.status === "captured") return "duplicate";
      order = storedOrder({
        status: "captured",
        razorpay_payment_id: payment.paymentId,
        event_id: payload.id,
      });
      assert.equal(user, userId);
      assert.equal(plan, "pro");
      grants += 1;
      return "recorded";
    },
  });

  assert.equal(await processCapturedPayment(payload, dependencies), "recorded");
  assert.equal(await processCapturedPayment(payload, dependencies), "duplicate");
  assert.equal(grants, 1);
});

test("incorrect payment amount is rejected before recording", async () => {
  const wrongAmount = structuredClone(payload);
  wrongAmount.payload.payment.entity.amount = 50000;
  await assert.rejects(
    processCapturedPayment(wrongAmount, deps()),
    WebhookValidationError,
  );
});

test("incorrect currency and failed captures are rejected before recording", async () => {
  const wrongCurrency = structuredClone(payload);
  wrongCurrency.payload.payment.entity.currency = "USD";
  await assert.rejects(processCapturedPayment(wrongCurrency, deps()), WebhookValidationError);

  const failedPayment = structuredClone(payload);
  failedPayment.payload.payment.entity.status = "failed";
  failedPayment.payload.payment.entity.captured = false;
  await assert.rejects(processCapturedPayment(failedPayment, deps()), WebhookValidationError);
});

test("the same payment delivered with another event ID cannot grant a second time", async () => {
  let recordedPaymentId;
  let grants = 0;
  const dependencies = deps({
    recordCapture: async (payment) => {
      if (recordedPaymentId === payment.paymentId) return "duplicate";
      recordedPaymentId = payment.paymentId;
      grants += 1;
      return "recorded";
    },
  });
  const laterEvent = { ...payload, id: "evt_capture456" };
  assert.equal(await processCapturedPayment(payload, dependencies), "recorded");
  assert.equal(await processCapturedPayment(laterEvent, dependencies), "duplicate");
  assert.equal(grants, 1);
});

test("order metadata for a different user is rejected", async () => {
  await assert.rejects(
    processCapturedPayment(
      payload,
      deps({ fetchProviderOrder: async () => providerOrder({ notes: { userId: "11111111-1111-4111-8111-111111111111", plan: "pro" } }) }),
    ),
    WebhookValidationError,
  );
});

test("missing webhook or order metadata is rejected", async () => {
  const missingEvent = { ...payload, id: undefined };
  await assert.rejects(
    processCapturedPayment(missingEvent, deps()),
    WebhookValidationError,
  );
  await assert.rejects(
    processCapturedPayment(
      payload,
      deps({ fetchProviderOrder: async () => providerOrder({ notes: {} }) }),
    ),
    WebhookValidationError,
  );
});

test("database failure is propagated so the provider can retry", async () => {
  await assert.rejects(
    processCapturedPayment(payload, deps({
      recordCapture: async () => {
        throw new Error("database unavailable");
      },
    })),
    /database unavailable/,
  );
});

test("unexpected events are acknowledged without touching payment state", async () => {
  const dependencies = deps({
    getStoredOrder: async () => {
      throw new Error("should not query");
    },
  });
  assert.equal(await processCapturedPayment({ id: "evt_refund123", event: "refund.created" }, dependencies), "ignored");
});

test("migration enforces canonical plans, payment idempotency, RLS and atomic capture", () => {
  const migration = readFileSync(
    resolve(root, "supabase/migrations/20261104_razorpay_payment_idempotency.sql"),
    "utf8",
  );
  assert.match(migration, /index_count <> 2/);
  assert.match(migration, /index_table\.relname = 'user_plans_pkey'/);
  assert.match(migration, /index_table\.relname = 'user_plans_user_id_unique_idx'/);
  assert.match(migration, /user_id_index_predicate_mismatch/);
  assert.doesNotMatch(migration, /CREATE UNIQUE INDEX user_plans_user_id_unique_idx/);
  assert.match(migration, /CREATE TABLE public\.payments/);
  assert.match(migration, /DO \$existing_objects_preflight\$/);
  assert.match(migration, /Existing public\.payments constraints do not match the ten validated production constraints/);
  assert.match(migration, /payments_user_id_created_at_idx/);
  assert.match(migration, /service_role must retain SELECT and INSERT on payments/);
  assert.doesNotMatch(migration, /has the expected column shape but already exists; inspect constraints/);
  assert.match(migration, /DO \$create_payments_if_absent\$/);
  assert.match(migration, /DO \$create_ai_usage_if_absent\$/);
  assert.match(migration, /Existing public\.ai_usage constraints do not match/);
  assert.match(migration, /ai_usage_pkey/);
  assert.match(migration, /ai_usage_questions_used_check/);
  assert.match(migration, /ai_usage_user_id_fkey/);
  assert.match(migration, /object_rls_forced/);
  assert.match(migration, /relforcerowsecurity/);
  assert.match(migration, /information_schema\.role_table_grants/);
  assert.match(migration, /information_schema\.column_privileges/);
  assert.match(migration, /ai_usage table ACL must match the postgres-only seven grantable privilege inventory/);
  assert.match(migration, /ai_usage column ACL must match postgres INSERT\/REFERENCES\/SELECT\/UPDATE grantable on every column/);
  assert.match(migration, /usage_acl_count <> 7 OR usage_acl_distinct_count <> 7/);
  assert.match(migration, /usage_acl_count <> 12 OR usage_acl_distinct_count <> 12/);
  assert.match(migration, /pg_options_to_table\(p\.proconfig\)/);
  assert.match(migration, /consume_function_owner <> 'postgres'::regrole::oid/);
  assert.match(migration, /capture_function_owner <> 'postgres'::regrole::oid/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.consume_ai_question\(\) TO authenticated, service_role/);
  assert.match(migration, /has_function_privilege\('service_role', 'public\.consume_ai_question\(\)', 'EXECUTE'\)/);
  assert.match(migration, /has_function_privilege\('authenticated', p\.oid, 'EXECUTE'\)/);
  assert.match(migration, /NOT pg_catalog\.has_function_privilege\('authenticated', p\.oid, 'EXECUTE'\)/);
  assert.match(migration, /razorpay_payment_id TEXT UNIQUE/);
  assert.match(migration, /razorpay_order_id TEXT NOT NULL UNIQUE/);
  assert.match(migration, /event_id TEXT UNIQUE/);
  assert.match(migration, /CREATE TABLE public\.ai_usage/);
  assert.match(migration, /REVOKE ALL PRIVILEGES ON TABLE public\.user_plans FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /policy\.roles = ARRAY\['authenticated'\]::name\[\]/);
  assert.match(migration, /policy\.cmd = 'SELECT'/);
  assert.match(migration, /regexp_replace\(policy\.qual, '\[\[:space:\]\]\+', '', 'g'\)/);
  assert.match(migration, /policy\.with_check IS NULL/);
  assert.match(migration, /user_plans_policy_count <> 1/);
  assert.doesNotMatch(migration, /DROP POLICY "own plan"/);
  assert.doesNotMatch(migration, /CREATE POLICY "own plan"/);
  assert.match(migration, /ALTER TABLE public\.payments ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /REVOKE ALL PRIVILEGES ON TABLE public\.payments FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.record_razorpay_capture/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.record_razorpay_capture[\s\S]+TO service_role/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.consume_ai_question/);
  assert.match(migration, /SET search_path = ''/);
  assert.match(migration, /constraint_count <> 3/);
  assert.match(migration, /pg_get_expr\(c\.conbin, c\.conrelid\)/);
  assert.match(migration, /COALESCE\(\(%s\), TRUE\) IS DISTINCT FROM probe\.expected/);
  assert.match(migration, /user_plans_valid_plan_ck/);
  assert.doesNotMatch(migration, /pg_get_constraintdef\(c\.oid,\s*TRUE\)/);
  assert.doesNotMatch(migration, /ADD CONSTRAINT user_plans_valid_plan_ck/);
  assert.doesNotMatch(migration, /UPDATE\s+public\.profiles/);
});

test("staging migrations bootstrap an empty canonical plan table in order", () => {
  const migrationDirectory = resolve(root, "supabase/migrations");
  const migrationFiles = readdirSync(migrationDirectory)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  assert.deepEqual(migrationFiles, [
    "20261010_auth_profile_security.sql",
    "20261103_staging_user_plans_baseline.sql",
    "20261104_razorpay_payment_idempotency.sql",
    "20261115_razorpay_recurring_subscriptions.sql",
    "20261201_razorpay_subscription_event_idempotency.sql",
    "20261204_stock_stream_security.sql",
  ]);

  const baseline = readFileSync(
    resolve(migrationDirectory, "20261103_staging_user_plans_baseline.sql"),
    "utf8",
  );
  assert.match(baseline, /CREATE TABLE public\.user_plans/);
  assert.match(baseline, /user_plans_valid_plan_ck/);
  assert.match(baseline, /user_plans_user_id_unique_idx/);
  assert.match(baseline, /ALTER TABLE public\.user_plans ENABLE ROW LEVEL SECURITY/);
  assert.match(baseline, /CREATE POLICY "own plan"[\s\S]+TO authenticated/);
  assert.match(baseline, /REVOKE ALL PRIVILEGES[\s\S]+FROM PUBLIC, anon, authenticated, service_role/);
  assert.doesNotMatch(baseline, /^\s*(?:INSERT|UPDATE|DELETE)\s+/im);
});

test("checkout requires a verified user and derives all price fields server-side", () => {
  const route = readFileSync(resolve(root, "app/api/payments/route.ts"), "utf8");
  assert.match(route, /getAuthenticatedUser\(req\)/);
  assert.match(route, /if \(!authUser\) return errorResponse\("Unauthorized", 401\)/);
  assert.match(route, /SUBSCRIPTION_PRODUCTS\[product\]/);
  assert.match(route, /razorpay\.subscriptions\.create/);
  assert.match(route, /register_razorpay_subscription/);
  assert.doesNotMatch(route, /body\.amount|body\.user_id|body\.userId/);
});

test("subscription creation validates provider plan and keeps legacy one-time order creation", () => {
  const route = readFileSync(resolve(root, "app/api/payments/route.ts"), "utf8");
  assert.match(route, /if \(!authUser\) return errorResponse\("Unauthorized", 401\)/);
  assert.match(route, /providerPlan\.period !== "monthly"/);
  assert.match(route, /providerPlan\.interval !== 1/);
  assert.match(route, /total_count: SUBSCRIPTION_CYCLE_COUNT/);
  assert.match(route, /register_razorpay_subscription/);
  assert.match(route, /p_user_id: authUser\.id/);
  assert.match(route, /orders\.create/);
  assert.match(route, /RAZORPAY_PLANS\[plan\]/);
  assert.match(route, /\.from\("payments"\)\.insert/);
  assert.doesNotMatch(route, /body\.userId|body\.user_id|body\.amount/);
});

test("subscription RPC argument names match the migration", () => {
  const route = readFileSync(resolve(root, "app/api/payments/webhook/route.ts"), "utf8");
  const migration = readFileSync(
    resolve(root, "supabase/migrations/20261115_razorpay_recurring_subscriptions.sql"),
    "utf8",
  );
  for (const parameter of [
    "p_event_id",
    "p_event_type",
    "p_subscription_id",
    "p_provider_status",
    "p_plan_id",
    "p_paid_count",
    "p_current_start",
    "p_current_end",
    "p_ended_at",
    "p_event_created_at",
    "p_payment_id",
    "p_payment_amount",
    "p_currency",
  ]) {
    assert.match(route, new RegExp(`${parameter}:`));
    assert.match(migration, new RegExp(`${parameter} `));
  }
});

test("checkout callback is authenticated, signature-verified, and uses the capture RPC", () => {
  const route = readFileSync(resolve(root, "app/api/payments/verify/route.ts"), "utf8");
  assert.match(route, /const eventId = `evt_checkout\$\{paymentId\.slice\(4\)\}`/);
  const paymentId = "pay_capture123";
  const eventId = `evt_checkout${paymentId.slice(4)}`;
  assert.match(eventId, /^evt_[A-Za-z0-9]+$/);
  assert.equal(eventId, `evt_checkout${paymentId.slice(4)}`);
  assert.match(route, /getAuthenticatedUser\(req\)/);
  assert.match(route, /verifyCheckoutSignature\(orderId, paymentId, signature, keySecret\)/);
  assert.match(route, /\.eq\("user_id", authUser\.id\)/);
  assert.match(route, /razorpay\.payments\.fetch\(paymentId\)/);
  assert.match(route, /razorpay\.orders\.fetch\(orderId\)/);
  assert.match(route, /supabase\.rpc\("record_razorpay_capture"/);
  assert.match(route, /p_payment_id:/);
  assert.match(route, /p_order_id:/);
  assert.match(route, /p_event_id:/);
  assert.match(route, /p_user_id:/);
  assert.match(route, /p_plan:/);
  assert.match(route, /p_amount:/);
  assert.match(route, /p_currency:/);
});

test("paid signup resumes after email confirmation and checkout waits for verification", () => {
  const signup = readFileSync(resolve(root, "app/signup/page.tsx"), "utf8");
  const login = readFileSync(resolve(root, "app/login/page.tsx"), "utf8");
  assert.match(signup, /login\?upgrade=true&plan=\$\{selectedPlan\}/);
  assert.match(signup, /fetchWithAuth\("\/api\/payments\/subscriptions\/verify"/);
  assert.match(signup, /verification\?\.status === "active"/);
  assert.match(signup, /Subscription activation is still pending/);
  assert.match(login, /getPostLoginPath/);
  assert.match(login, /signup\?upgrade=true&plan=\$\{plan\}/);
});

test("cancelled checkout does not grant paid access", () => {
  const signup = readFileSync(resolve(root, "app/signup/page.tsx"), "utf8");
  const dismissHandler = signup.match(/ondismiss:\s*\(\)\s*=>\s*\{([\s\S]*?)\n\s*\},/);
  assert.ok(dismissHandler);
  assert.match(dismissHandler[1], /account remains on its current plan/i);
  assert.doesNotMatch(dismissHandler[1], /plan\s*=|user_plans|record_razorpay_capture/);
});

test("original monthly products map to existing entitlements at exact paise prices", () => {
  assert.deepEqual(SUBSCRIPTION_PRODUCTS.starter_node, {
    amount: 250000,
    currency: "INR",
    entitlement: "pro",
    planIdEnv: "RAZORPAY_STARTER_PLAN_ID",
  });
  assert.deepEqual(SUBSCRIPTION_PRODUCTS.ai_copilot, {
    amount: 750000,
    currency: "INR",
    entitlement: "analyst",
    planIdEnv: "RAZORPAY_COPILOT_PLAN_ID",
  });
  assert.equal(SUBSCRIPTION_CYCLE_COUNT, 100);
  assert.equal(
    getSubscriptionPlanId("starter_node", { RAZORPAY_STARTER_PLAN_ID: "plan_starter123" }),
    "plan_starter123",
  );
  assert.equal(getSubscriptionPlanId("ai_copilot", {}), null);
});

test("Institutional is custom-priced and has no self-service destination", () => {
  const pricing = readFileSync(resolve(root, "components/pricing-coin.tsx"), "utf8");
  const envExample = readFileSync(resolve(root, ".env.example"), "utf8");
  assert.match(pricing, /title: "INSTITUTIONAL"/);
  assert.match(pricing, /price: "Custom"/);
  assert.match(pricing, /cta: "CONTACT SALES"/);
  assert.match(pricing, /href: null/);
  assert.match(pricing, /aria-disabled=\{!card\.href\}/);
  assert.match(envExample, /^RAZORPAY_STARTER_PLAN_ID=/m);
  assert.match(envExample, /^RAZORPAY_COPILOT_PLAN_ID=/m);
});

test("subscription callback signature verifies payment_id|subscription_id", () => {
  const secret = "subscription-test-secret";
  const paymentId = "pay_subscription123";
  const subscriptionId = "sub_test123";
  const signature = createHmac("sha256", secret)
    .update(`${paymentId}|${subscriptionId}`)
    .digest("hex");

  assert.equal(verifySubscriptionSignature(paymentId, subscriptionId, signature, secret), true);
  assert.equal(verifySubscriptionSignature(paymentId, subscriptionId, "0".repeat(64), secret), false);
  assert.equal(verifySubscriptionSignature(paymentId, subscriptionId, signature, "wrong-secret"), false);
  assert.equal(verifySubscriptionSignature("pay_bad", subscriptionId, signature, secret), false);
});

test("browser callback verification only activates through the hardened subscription RPC", () => {
  const route = readFileSync(
    resolve(root, "app/api/payments/subscriptions/verify/route.ts"),
    "utf8",
  );
  // Authenticated, signature-verified, and ownership-bound to the caller.
  assert.match(route, /getAuthenticatedUser\(req\)/);
  assert.match(route, /verifySubscriptionSignature/);
  assert.match(route, /\.eq\("user_id", authUser\.id\)/);
  // The provider subscription/plan/payment are re-fetched and validated.
  assert.match(route, /validateProviderSubscription/);
  // Activation is persisted only through the same idempotent SECURITY DEFINER RPC
  // the webhook uses; the browser endpoint never writes tables directly.
  assert.match(route, /record_razorpay_subscription_event/);
  assert.match(route, /p_event_id:/);
  assert.match(route, /p_payment_id:/);
  // Supabase table writes are forbidden (the createHash().update() string arg is
  // not an object write and is intentionally allowed).
  assert.doesNotMatch(route, /\.update\(\s*\{/);
  assert.doesNotMatch(route, /\.insert\(/);
  assert.doesNotMatch(route, /\.upsert\(/);
  // No browser-supplied plan, amount, or user id is trusted for the write.
  assert.doesNotMatch(route, /body\.plan|body\.amount|body\.user_id/);
  // The authoritative paid-through is read back after activation.
  assert.match(route, /stored\.paid_through/);
});

test("verify callback activates a paid subscription instead of leaving it on FREE", () => {
  const route = readFileSync(
    resolve(root, "app/api/payments/subscriptions/verify/route.ts"),
    "utf8",
  );
  // Only a captured payment with a confirmed billing period advances access.
  assert.match(route, /providerPayment\.status === "captured"/);
  assert.match(route, /providerState\.currentEnd/);
  // Deterministic, idempotent event id so a later real webhook is a no-op.
  assert.match(route, /createHash\("sha256"\)/);
  assert.match(route, /p_event_type:\s*"subscription\.charged"/);
  // The freshly written paid-through is read back and drives the response.
  assert.match(route, /paidThrough = refreshed\.paid_through/);
  assert.match(route, /Date\.parse\(paidThrough\) > Date\.now\(\)/);
});

test("recurring activation is idempotent across webhook retries for one payment", async () => {
  const seenEvents = new Set();
  const seenPayments = new Set();
  let grants = 0;
  const recordEvent = async (event) => {
    if (seenEvents.has(event.eventId)) return "duplicate";
    if (event.paymentId) {
      if (seenPayments.has(event.paymentId)) return "duplicate";
      seenPayments.add(event.paymentId);
      grants += 1;
    }
    seenEvents.add(event.eventId);
    return "recorded";
  };
  const dependencies = {
    getStoredSubscription: async () => subscriptionRow,
    fetchProviderSubscription: async () => providerSubscription(),
    fetchProviderPayment: async () => ({
      id: "pay_subscription123",
      subscription_id: "sub_test123",
      amount: 250000,
      currency: "INR",
      status: "captured",
      captured: true,
    }),
    recordEvent,
  };

  assert.equal(
    await processSubscriptionWebhook(subscriptionWebhook("subscription.charged"), dependencies),
    "recorded",
  );
  // A retried delivery of the same event is a no-op and grants access only once.
  assert.equal(
    await processSubscriptionWebhook(subscriptionWebhook("subscription.charged"), dependencies),
    "duplicate",
  );
  assert.equal(grants, 1);
});

test("subscription webhook duplicate delivery records payment access only once", async () => {
  const processed = new Set();
  let grants = 0;
  const dependencies = {
    getStoredSubscription: async () => subscriptionRow,
    fetchProviderSubscription: async () => providerSubscription(),
    fetchProviderPayment: async () => ({
      id: "pay_subscription123",
      subscription_id: "sub_test123",
      amount: 250000,
      currency: "INR",
      status: "captured",
      captured: true,
    }),
    recordEvent: async (event) => {
      if (processed.has(event.eventId)) return "duplicate";
      processed.add(event.eventId);
      assert.equal(event.eventType, "subscription.charged");
      assert.equal(event.paymentId, "pay_subscription123");
      assert.equal(event.paymentAmount, 250000);
      grants += 1;
      return "recorded";
    },
  };

  assert.equal(
    await processSubscriptionWebhook(subscriptionWebhook("subscription.charged"), dependencies),
    "recorded",
  );
  assert.equal(
    await processSubscriptionWebhook(subscriptionWebhook("subscription.charged"), dependencies),
    "duplicate",
  );
  assert.equal(grants, 1);
});

test("recurring capture rejects mismatched server-fetched payment details", async () => {
  const invalidPayments = [
    { subscription_id: "sub_another123" },
    { amount: 249999 },
    { currency: "USD" },
    { status: "authorized", captured: false },
  ];

  for (const invalidPayment of invalidPayments) {
    let recorded = false;
    await assert.rejects(
      processSubscriptionWebhook(subscriptionWebhook("subscription.charged"), {
        getStoredSubscription: async () => subscriptionRow,
        fetchProviderSubscription: async () => providerSubscription(),
        fetchProviderPayment: async () => ({
          id: "pay_subscription123",
          subscription_id: "sub_test123",
          amount: 250000,
          currency: "INR",
          status: "captured",
          captured: true,
          ...invalidPayment,
        }),
        recordEvent: async () => {
          recorded = true;
          return "recorded";
        },
      }),
      SubscriptionValidationError,
    );
    assert.equal(recorded, false);
  }
});

test("subscription-linked payment.captured is verified and recorded as a recurring charge", async () => {
  let recordedEvent;
  const result = await withStarterPlanId(() =>
    processCapturedSubscriptionPayment(
      subscriptionPaymentCaptured(),
      {
        getStoredSubscription: async () => subscriptionRow,
        fetchProviderSubscription: async () => providerSubscription(),
        fetchProviderPayment: async () => ({
          id: "pay_subscription123",
          subscription_id: "sub_test123",
          amount: 250000,
          currency: "INR",
          status: "captured",
          captured: true,
        }),
        recordEvent: async (event) => {
          recordedEvent = event;
          return "recorded";
        },
      },
    ),
  );

  assert.equal(result, "recorded");
  assert.equal(recordedEvent.eventId, "evt_paymentcapture123");
  assert.equal(recordedEvent.eventType, "subscription.charged");
  assert.equal(recordedEvent.subscriptionId, "sub_test123");
  assert.equal(recordedEvent.planId, "plan_starter123");
  assert.equal(recordedEvent.paymentId, "pay_subscription123");
  assert.equal(recordedEvent.paymentAmount, 250000);
  assert.equal(recordedEvent.currency, "INR");
  assert.equal(
    recordedEvent.currentEnd,
    new Date(1797292000 * 1000).toISOString(),
  );
});

test("subscription-linked payment.captured rejects mismatches and never records them", async () => {
  const invalidCases = [
    {
      payload: subscriptionPaymentCaptured({ amount: 249999 }),
      providerPayment: { amount: 250000, currency: "INR" },
    },
    {
      payload: subscriptionPaymentCaptured({ currency: "USD" }),
      providerPayment: { amount: 250000, currency: "INR" },
    },
    {
      payload: subscriptionPaymentCaptured(),
      providerPayment: { amount: 249999, currency: "INR" },
    },
    {
      payload: subscriptionPaymentCaptured(),
      providerPayment: { amount: 250000, currency: "USD" },
    },
    {
      payload: subscriptionPaymentCaptured(),
      providerPayment: { subscription_id: "sub_other123" },
    },
  ];

  await withStarterPlanId(async () => {
    for (const invalidCase of invalidCases) {
      let recorded = false;
      await assert.rejects(
        processCapturedSubscriptionPayment(invalidCase.payload, {
          getStoredSubscription: async () => subscriptionRow,
          fetchProviderSubscription: async () => providerSubscription(),
          fetchProviderPayment: async () => ({
            id: "pay_subscription123",
            subscription_id: "sub_test123",
            amount: 250000,
            currency: "INR",
            status: "captured",
            captured: true,
            ...invalidCase.providerPayment,
          }),
          recordEvent: async () => {
            recorded = true;
            return "recorded";
          },
        }),
        SubscriptionValidationError,
      );
      assert.equal(recorded, false);
    }
  });
});

test("subscription-linked payment.captured requires ownership metadata and a billing-period end", async () => {
  await withStarterPlanId(async () => {
    for (const providerState of [
      providerSubscription({
        notes: { userId: "00000000-0000-0000-0000-000000000000", product: "starter_node", entitlement: "pro" },
      }),
      providerSubscription({ current_end: 0 }),
    ]) {
      let recorded = false;
      await assert.rejects(
        processCapturedSubscriptionPayment(subscriptionPaymentCaptured(), {
          getStoredSubscription: async () => subscriptionRow,
          fetchProviderSubscription: async () => providerState,
          fetchProviderPayment: async () => ({
            id: "pay_subscription123",
            subscription_id: "sub_test123",
            amount: 250000,
            currency: "INR",
            status: "captured",
            captured: true,
          }),
          recordEvent: async () => {
            recorded = true;
            return "recorded";
          },
        }),
        SubscriptionValidationError,
      );
      assert.equal(recorded, false);
    }
  });
});

test("ordinary payment.captured keeps the existing one-time payment route", () => {
  const route = readFileSync(
    resolve(root, "app/api/payments/webhook/route.ts"),
    "utf8",
  );
  assert.match(
    route,
    /eventType === "payment\.captured" && hasSubscriptionLinkedPayment\(parsedPayload\)/,
  );
  assert.match(route, /isSubscriptionEvent \|\| isSubscriptionCapture[\s\S]*?processSubscriptionWebhook[\s\S]*?processCapturedPayment/);
  assert.match(
    readFileSync(resolve(root, "lib/razorpay-subscriptions.ts"), "utf8"),
    /payload\.event === "payment\.captured"\)[\s\S]*?processCapturedSubscriptionPayment/,
  );
  assert.match(route, /fetchProviderOrder: \(orderId\) => getRazorpayClient\(\)\.orders\.fetch\(orderId\)/);
  assert.match(route, /record_razorpay_capture/);
});

test("failed renewals update status without advancing paid access", async () => {
  const event = subscriptionWebhook("subscription.pending");
  let recordedEvent;
  assert.equal(
    await processSubscriptionWebhook(event, {
      getStoredSubscription: async () => ({
        ...subscriptionRow,
        status: "active",
        paid_through: "2026-12-01T00:00:00.000Z",
      }),
      fetchProviderSubscription: async () => providerSubscription({ status: "pending" }),
      recordEvent: async (value) => {
        recordedEvent = value;
        return "recorded";
      },
    }),
    "recorded",
  );
  assert.equal(recordedEvent.providerStatus, "pending");
  assert.equal(recordedEvent.paymentId, null);
  assert.equal(recordedEvent.paymentAmount, null);
  assert.equal(
    recordedEvent.currentEnd,
    new Date(1797292000 * 1000).toISOString(),
  );
});

test("cancellation, pause, resume, and completion events preserve the confirmed paid period", async () => {
  for (const [eventType, providerStatus] of [
    ["subscription.cancelled", "cancelled"],
    ["subscription.paused", "paused"],
    ["subscription.resumed", "resumed"],
    ["subscription.completed", "completed"],
  ]) {
    let eventRecorded;
    await processSubscriptionWebhook(subscriptionWebhook(eventType), {
      getStoredSubscription: async () => ({
        ...subscriptionRow,
        status: "active",
        paid_through: "2026-12-01T00:00:00.000Z",
      }),
      fetchProviderSubscription: async () => providerSubscription({ status: providerStatus }),
      recordEvent: async (event) => {
        eventRecorded = event;
        return "recorded";
      },
    });
    assert.equal(eventRecorded.providerStatus, providerStatus);
    assert.equal(eventRecorded.paymentId, null);
  }
});

test("legacy one-time payment verification remains wired to the existing capture RPC", () => {
  const route = readFileSync(resolve(root, "app/api/payments/verify/route.ts"), "utf8");
  const webhook = readFileSync(resolve(root, "app/api/payments/webhook/route.ts"), "utf8");
  assert.match(route, /supabase\.rpc\("record_razorpay_capture"/);
  assert.match(webhook, /processCapturedPayment/);
  assert.match(webhook, /supabase\.rpc\("record_razorpay_capture"/);
});

test("new migration adds subscriptions without changing one-time payment history", () => {
  const migration = readFileSync(
    resolve(root, "supabase/migrations/20261115_razorpay_recurring_subscriptions.sql"),
    "utf8",
  );
  assert.match(migration, /CREATE TABLE public\.razorpay_subscriptions/);
  assert.match(migration, /CREATE TABLE public\.razorpay_subscription_events/);
  assert.match(migration, /record_razorpay_subscription_event/);
  assert.match(migration, /register_razorpay_subscription/);
  assert.match(migration, /get_effective_user_plan/);
  assert.match(migration, /paid_through > pg_catalog\.statement_timestamp\(\)/);
  assert.match(migration, /WHEN 'starter_node' THEN 250000/);
  assert.match(migration, /WHEN 'ai_copilot' THEN 750000/);
  assert.match(migration, /WHERE up\.user_id = current_user_id/);
  assert.match(migration, /UNION ALL/);
  assert.match(migration, /ALTER TABLE public\.razorpay_subscriptions OWNER TO postgres/);
  assert.match(migration, /ALTER TABLE public\.razorpay_subscription_events OWNER TO postgres/);
  assert.equal((migration.match(/^BEGIN;$/gm) || []).length, 1);
  assert.match(migration, /COMMIT;\s*$/);
  assert.doesNotMatch(migration, /UPDATE\s+public\.user_plans/);
  assert.doesNotMatch(
    migration,
    /\bDROP\s+TABLE\b|\bTRUNCATE\s+(?:TABLE\s+)?public\.|\bDELETE\s+FROM\s+public\./i,
  );
  assert.doesNotMatch(migration, /CREATE OR REPLACE FUNCTION public\.record_razorpay_capture/);
});

test("subscription management requests authenticate ownership and preserve paid periods", () => {
  const route = readFileSync(
    resolve(root, "app/api/payments/subscriptions/manage/route.ts"),
    "utf8",
  );
  const component = readFileSync(
    resolve(root, "components/subscription-management.tsx"),
    "utf8",
  );
  assert.match(route, /getAuthenticatedUser\(req\)/);
  assert.match(route, /\.eq\("user_id", authUser\.id\)/);
  assert.match(route, /export async function GET/);
  assert.match(route, /subscriptions\.cancel\(subscriptionId, paidPeriodRemains\)/);
  assert.match(route, /subscriptions\.pause\(subscriptionId, \{ pause_at: "now" \}\)/);
  assert.match(route, /subscriptions\.resume\(subscriptionId, \{ resume_at: "now" \}\)/);
  assert.match(component, /Cancel subscription/);
  assert.match(component, /already-paid period remains accessible/);
  assert.match(component, /manage\("pause"\)/);
  assert.match(component, /manage\("resume"\)/);
});

test("paid subscription prices never silently revert to legacy one-time prices", () => {
  const page = readFileSync(resolve(root, "app/page.tsx"), "utf8");
  const pricingCoin = readFileSync(resolve(root, "components/pricing-coin.tsx"), "utf8");
  assert.match(page, /₹2,500/);
  assert.match(page, /₹7,500/);
  assert.doesNotMatch(page, /₹499/);
  assert.doesNotMatch(page, /₹1,499/);
  assert.match(pricingCoin, /₹2,500\/mo/);
  assert.match(pricingCoin, /₹7,500\/mo/);
  assert.doesNotMatch(pricingCoin, /₹499/);
  assert.doesNotMatch(pricingCoin, /₹1,499/);
  assert.deepEqual(SUBSCRIPTION_PRODUCTS.starter_node.amount, 250000);
  assert.deepEqual(SUBSCRIPTION_PRODUCTS.ai_copilot.amount, 750000);
});

test("subscription route surfaces actionable provider configuration errors", () => {
  const route = readFileSync(resolve(root, "app/api/payments/route.ts"), "utf8");
  assert.match(route, /function paymentsUnavailable/);
  assert.match(route, /PAYMENTS_NOT_CONFIGURED/);
  assert.match(route, /PAYMENTS_PLAN_NOT_CONFIGURED/);
  assert.match(route, /PAYMENTS_AUTH_FAILED/);
  assert.match(route, /authentication failed/i);
  assert.match(route, /details\.statusCode === 401/);
  assert.match(route, /rzp_\(test\|live\)_/);
});

test("missing or malformed plan ids are rejected before any provider call", () => {
  assert.equal(getSubscriptionPlanId("starter_node", {}), null);
  assert.equal(getSubscriptionPlanId("ai_copilot", {}), null);
  assert.equal(getSubscriptionPlanId("starter_node", { RAZORPAY_STARTER_PLAN_ID: "bad" }), null);
  assert.equal(
    getSubscriptionPlanId("starter_node", { RAZORPAY_STARTER_PLAN_ID: "plan_starter123" }),
    "plan_starter123",
  );
  const route = readFileSync(resolve(root, "app/api/payments/route.ts"), "utf8");
  assert.match(route, /if \(!planId\)/);
  assert.match(route, /PAYMENTS_PLAN_NOT_CONFIGURED/);
});

test("checkout surfaces the server error and guards duplicate initialization", () => {
  const signup = readFileSync(resolve(root, "app/signup/page.tsx"), "utf8");
  assert.match(signup, /checkoutInFlight/);
  assert.match(signup, /if \(checkoutInFlight\.current\) return/);
  assert.match(signup, /subscription\?\.error/);
  assert.match(signup, /getElementById\("razorpay-checkout-js"\)/);
  assert.match(signup, /if \(\(window as any\)\.Razorpay\)/);
});

test("subscription webhook validates signatures and is idempotent per event", () => {
  const validBody = JSON.stringify({ id: "evt_sub123", event: "subscription.activated" });
  const signature = createHmac("sha256", "secret").update(validBody).digest("hex");
  assert.equal(verifyRazorpaySignature(validBody, signature, "secret"), true);
  assert.equal(verifyRazorpaySignature(validBody, "deadbeef", "secret"), false);
  assert.equal(verifyRazorpaySignature(validBody, null, "secret"), false);
  const migration = readFileSync(
    resolve(root, "supabase/migrations/20261201_razorpay_subscription_event_idempotency.sql"),
    "utf8",
  );
  assert.match(migration, /ON CONFLICT \(event_id\) DO NOTHING/);
  assert.match(migration, /RETURN 'duplicate'/);
  assert.doesNotMatch(migration, /ON CONFLICT DO NOTHING/);
});

test("subscription RPC treats only compatible event and payment replays as duplicates", () => {
  const migration = readFileSync(
    resolve(root, "supabase/migrations/20261201_razorpay_subscription_event_idempotency.sql"),
    "utf8",
  );
  assert.match(migration, /existing_event\.subscription_id IS DISTINCT FROM p_subscription_id/);
  assert.match(migration, /existing_event\.event_type IS DISTINCT FROM p_event_type/);
  assert.match(migration, /existing_event\.payment_id IS DISTINCT FROM p_payment_id/);
  assert.match(migration, /Payment ID is already associated with a conflicting subscription event/);
  assert.match(migration, /EXCEPTION WHEN unique_violation/);
  assert.doesNotMatch(migration, /CREATE UNIQUE (?:INDEX|CONSTRAINT).*payment_id/i);
});

test("subscription RPC requires a billing-period end and preserves paid_through for NULL periods", () => {
  const migration = readFileSync(
    resolve(root, "supabase/migrations/20261201_razorpay_subscription_event_idempotency.sql"),
    "utf8",
  );
  assert.match(migration, /OR p_current_end IS NULL/);
  assert.match(
    migration,
    /WHEN p_payment_id IS NOT NULL AND p_current_end IS NOT NULL\s+THEN GREATEST\(/,
  );
  assert.match(migration, /ELSE rs\.paid_through\s+END/);
  assert.match(migration, /SECURITY DEFINER\s+SET search_path = ''/);
  assert.match(migration, /ALTER FUNCTION public\.record_razorpay_subscription_event[\s\S]*OWNER TO postgres/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.record_razorpay_subscription_event[\s\S]*FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.record_razorpay_subscription_event[\s\S]*TO service_role/);
  assert.match(migration, /Subscription event RPC execute permission must remain service_role-only/);
});

test("subscription verification rejects provider payment amount and currency mismatches", () => {
  const route = readFileSync(
    resolve(root, "app/api/payments/subscriptions/verify/route.ts"),
    "utf8",
  );
  assert.match(route, /providerPayment\.amount !== product\.amount/);
  assert.match(route, /providerPayment\.currency !== product\.currency/);
});

test("active subscription verification tolerates the provider's unset (0) ended_at", () => {
  const stored = {
    razorpay_subscription_id: "sub_test123",
    razorpay_plan_id: "plan_test123",
    user_id: userId,
    product: "starter_node",
    entitlement: "pro",
    amount: 250000,
    currency: "INR",
    status: "created",
    paid_through: null,
  };
  const providerActive = {
    id: "sub_test123",
    plan_id: "plan_test123",
    status: "active",
    notes: { userId, product: "starter_node", entitlement: "pro" },
    current_start: 1794700000,
    current_end: 1797292000,
    ended_at: 0,
  };
  const result = validateProviderSubscription(providerActive, stored, userId);
  assert.equal(result.status, "active");
  assert.equal(result.endedAt, null);
  assert.equal(result.currentStart, new Date(1794700000 * 1000).toISOString());
});

test("provider subscription validation still rejects malformed timestamps and mismatches", () => {
  const stored = {
    razorpay_subscription_id: "sub_test123",
    razorpay_plan_id: "plan_test123",
    user_id: userId,
    product: "starter_node",
    entitlement: "pro",
    amount: 250000,
    currency: "INR",
    status: "created",
    paid_through: null,
  };
  const base = {
    id: "sub_test123",
    plan_id: "plan_test123",
    status: "active",
    notes: { userId, product: "starter_node", entitlement: "pro" },
    current_start: 1794700000,
    current_end: 1797292000,
    ended_at: null,
  };
  assert.throws(
    () => validateProviderSubscription({ ...base, current_end: "not-a-number" }, stored, userId),
    SubscriptionValidationError,
  );
  assert.throws(
    () => validateProviderSubscription({ ...base, notes: { userId: "other" } }, stored, userId),
    SubscriptionValidationError,
  );
});

test("subscription verify route logs a safe rejection reason and returns 400", () => {
  const verify = readFileSync(
    resolve(root, "app/api/payments/subscriptions/verify/route.ts"),
    "utf8",
  );
  assert.match(verify, /\[SUBSCRIPTION_VERIFY_REJECTED\]/);
  assert.match(verify, /error instanceof SubscriptionValidationError/);
  assert.match(verify, /errorResponse\(error\.message, 400\)/);
  assert.doesNotMatch(verify, /razorpay_signature[^\n]*console\.error/);
});

test("reconcile endpoint re-verifies with Razorpay and activates via the secure RPC", () => {
  const route = readFileSync(
    resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"),
    "utf8",
  );
  // Authenticated and ownership-bound; the browser supplies only its session.
  assert.match(route, /getAuthenticatedUser\(req\)/);
  assert.match(route, /\.eq\("user_id", authUser\.id\)/);
  // Provider subscription, plan, and payments are re-fetched and validated.
  assert.match(route, /razorpay\.subscriptions\.fetch\(subscriptionId\)/);
  assert.match(route, /razorpay\.plans\.fetch\(stored\.razorpay_plan_id\)/);
  assert.match(route, /razorpay\.payments\.all/);
  assert.match(route, /subscription_id:\s*subscriptionId/);
  // Only a captured payment with a billing period activates, via the same RPC.
  assert.match(route, /if \(!captured \|\| !currentEnd\)/);
  assert.match(route, /record_razorpay_subscription_event/);
  assert.match(route, /p_event_type:\s*"subscription\.charged"/);
  // No direct table writes and no browser-supplied identifiers.
  assert.doesNotMatch(route, /\.update\(\s*\{/);
  assert.doesNotMatch(route, /\.insert\(/);
  assert.doesNotMatch(route, /body\.plan|body\.amount|body\.user_id|body\.razorpay_subscription_id/);
  // No captured payment is a safe no-op, never an activation.
  assert.match(route, /outcome:\s*"no_capture"/);
});

test("reconcile requires the configured product plan and ignores browser subscription IDs", () => {
  const route = readFileSync(
    resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"),
    "utf8",
  );
  assert.match(route, /getSubscriptionPlanId/);
  assert.match(route, /stored\.razorpay_plan_id/);
  assert.doesNotMatch(route, /requestBody\.subscriptionId/);
});

test("verify and webhook converge on one activation for the same payment in either order", async () => {
  // Simulate the DB's ON CONFLICT guarantees: dedupe by event id AND by payment id,
  // exactly as razorpay_subscription_events (PRIMARY KEY event_id, UNIQUE payment_id).
  const seenEvents = new Set();
  const seenPayments = new Set();
  let grants = 0;
  const recordEvent = async (event) => {
    if (event.paymentId && seenPayments.has(event.paymentId)) return "duplicate";
    if (seenEvents.has(event.eventId)) return "duplicate";
    seenEvents.add(event.eventId);
    if (event.paymentId) {
      seenPayments.add(event.paymentId);
      grants += 1;
    }
    return "recorded";
  };
  const deps = {
    getStoredSubscription: async () => subscriptionRow,
    fetchProviderSubscription: async () => providerSubscription(),
    fetchProviderPayment: async () => ({
      id: "pay_subscription123",
      subscription_id: "sub_test123",
      amount: 250000,
      currency: "INR",
      status: "captured",
      captured: true,
    }),
    recordEvent,
  };

  // Webhook first (real evt_ id), then a verify-style activation for the same
  // payment under a different deterministic evt_ id.
  assert.equal(
    await processSubscriptionWebhook(subscriptionWebhook("subscription.charged"), deps),
    "recorded",
  );
  const verifyStyleEvent = {
    ...subscriptionWebhook("subscription.charged"),
    id: "evt_verifydeterministic0000000000000000000000000000000000000000",
  };
  assert.equal(
    await processSubscriptionWebhook(verifyStyleEvent, deps),
    "duplicate",
  );
  assert.equal(grants, 1);
});

test("reconcile endpoint requires bearer authentication and returns 401 otherwise", () => {
  const route = readFileSync(
    resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"),
    "utf8",
  );
  // Uses the same getAuthenticatedUser pattern as every other protected route.
  assert.match(route, /getAuthenticatedUser\(req\)/);
  // Returns 401 when no authenticated user (missing/invalid bearer token).
  assert.match(route, /if \(!authUser\) return errorResponse\("Unauthorized", 401\)/);
  // Does not accept cookie credentials or query-string user ids.
  assert.doesNotMatch(route, /credentials.*include/);
  assert.doesNotMatch(route, /req\.headers\.get\(["']cookie/);
});

test("subscription management UI invokes reconciliation via fetchWithAuth (bearer token)", () => {
  const component = readFileSync(
    resolve(root, "components/subscription-management.tsx"),
    "utf8",
  );
  // Uses the repo's authenticated fetch helper, which attaches Authorization header.
  assert.match(component, /fetchWithAuth\(".*\/api\/payments\/subscriptions\/reconcile"/);
  assert.match(component, /method:\s*"POST"/);
  assert.match(component, /Content-Type.*application\/json/);
  // Recover button shown when subscription exists but has no paid-through date.
  assert.match(component, /needsRecovery/);
  assert.match(component, /Recover \/ re-sync access/);
});

test("getBearerToken returns null for cookie-style requests and missing headers", async () => {
  assert.equal(getBearerToken(null), null);
  assert.equal(getBearerToken(""), null);
  assert.equal(getBearerToken("Bearer valid-token"), "valid-token");
  assert.equal(getBearerToken("Bearer "), null);
  // Cookie credentials or query params are not recognized — proves the 401 cause.
  assert.equal(getBearerToken("session=abc; __session=def"), null);
});

test("reconcile endpoint queries subscription invoices and verifies captured payments", () => {
  const route = readFileSync(
    resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"),
    "utf8",
  );
  // Queries invoices filtered by subscription_id and fetches each invoice's payment.
  assert.match(route, /razorpay\.invoices\.all/);
  assert.match(route, /subscription_id:\s*subscriptionId/);
  assert.match(route, /razorpay\.payments\.fetch\(invoice\.payment_id\)/);
  // Rejects wrong ownership, wrong plan id, and uncaptured payments.
  assert.match(route, /notes\.userId !== authUser\.id/);
  assert.match(route, /subscription\.plan_id !== stored\.razorpay_plan_id/);
  assert.match(route, /payment\.status === "captured"/);
  assert.match(route, /plan\.period !== "monthly"/);
  assert.match(route, /plan\.interval !== 1/);
  assert.match(route, /plan\.item\.amount !== product\.amount/);
  assert.match(route, /plan\.item\.currency !== product\.currency/);
  assert.match(route, /payment\.amount === product\.amount/);
  assert.match(route, /payment\.currency === product\.currency/);
});

function candidatePaymentResponse(overrides = {}) {
  return {
    id: recoveryPaymentId,
    subscription_id: recoverySubscriptionId,
    status: "captured",
    captured: true,
    amount: 250000,
    currency: "INR",
    ...overrides,
  };
}

function candidateSubscriptionResponse(overrides = {}) {
  return {
    id: recoverySubscriptionId,
    plan_id: recoveryPlanId,
    status: "active",
    current_start: 1763164800,
    current_end: 1765756800,
    ended_at: 0,
    paid_count: 1,
    notes: { userId, product: "starter_node", entitlement: "pro" },
    ...overrides,
  };
}

function storedRecoverySubscription(overrides = {}) {
  return {
    razorpay_subscription_id: recoverySubscriptionId,
    razorpay_plan_id: recoveryPlanId,
    user_id: userId,
    product: "starter_node",
    entitlement: "pro",
    amount: 250000,
    currency: "INR",
    status: "created",
    paid_through: null,
    ...overrides,
  };
}

function candidateRecoveryDependencies(overrides = {}) {
  const calls = [];
  const payment = overrides.payment ?? candidatePaymentResponse();
  const subscription = overrides.subscription ?? candidateSubscriptionResponse();
  const plan = overrides.plan ?? {
    id: recoveryPlanId,
    period: "monthly",
    interval: 1,
    item: { amount: 250000, currency: "INR" },
  };
  const storedSubscription =
    overrides.storedSubscription === undefined
      ? storedRecoverySubscription()
      : overrides.storedSubscription;

  return {
    calls,
    dependencies: {
      fetchProviderPayment: async (paymentId) => {
        calls.push(["payment", paymentId]);
        return payment;
      },
      fetchProviderSubscription: async (subscriptionId) => {
        calls.push(["subscription", subscriptionId]);
        return subscription;
      },
      fetchProviderPlan: async (planId) => {
        calls.push(["plan", planId]);
        return plan;
      },
      getStoredSubscription: async (subscriptionId) => {
        calls.push(["stored", subscriptionId]);
        return storedSubscription;
      },
      getConfiguredPlanId: (product) =>
        product === "starter_node" ? recoveryPlanId : "plan_Copilot123",
    },
  };
}

test("candidate recovery verifies and accepts a captured payment for the user's active subscription", async () => {
  const { calls, dependencies } = candidateRecoveryDependencies();
  const result = await verifyCandidateSubscriptionRecovery(
    recoveryPaymentId,
    userId,
    dependencies,
  );
  assert.equal(result.paymentId, recoveryPaymentId);
  assert.equal(result.subscriptionId, recoverySubscriptionId);
  assert.equal(result.product, "starter_node");
  assert.equal(result.providerStatus, "active");
  assert.ok(Date.parse(result.currentEnd) > Date.parse(result.currentStart));
  assert.deepEqual(calls[0], ["payment", recoveryPaymentId]);
  assert.ok(calls.some(([kind, id]) => kind === "subscription" && id === recoverySubscriptionId));
  assert.ok(calls.some(([kind, id]) => kind === "plan" && id === recoveryPlanId));
});

test("candidate recovery rejects a subscription owned by another user", async () => {
  const { dependencies } = candidateRecoveryDependencies({
    storedSubscription: storedRecoverySubscription({ user_id: "other-user" }),
  });
  await assert.rejects(
    verifyCandidateSubscriptionRecovery(recoveryPaymentId, userId, dependencies),
    SubscriptionValidationError,
  );
});

test("candidate recovery rejects a provider subscription on the wrong configured plan", async () => {
  const { dependencies } = candidateRecoveryDependencies({
    subscription: candidateSubscriptionResponse({ plan_id: "plan_Wrong123" }),
  });
  await assert.rejects(
    verifyCandidateSubscriptionRecovery(recoveryPaymentId, userId, dependencies),
    SubscriptionValidationError,
  );
});

test("candidate recovery rejects an amount mismatch", async () => {
  const { dependencies } = candidateRecoveryDependencies({
    payment: candidatePaymentResponse({ amount: 249900 }),
  });
  await assert.rejects(
    verifyCandidateSubscriptionRecovery(recoveryPaymentId, userId, dependencies),
    SubscriptionValidationError,
  );
});

test("candidate recovery rejects a currency mismatch", async () => {
  const { dependencies } = candidateRecoveryDependencies({
    payment: candidatePaymentResponse({ currency: "USD" }),
  });
  await assert.rejects(
    verifyCandidateSubscriptionRecovery(recoveryPaymentId, userId, dependencies),
    SubscriptionValidationError,
  );
});

test("candidate recovery rejects an uncaptured payment", async () => {
  const { dependencies } = candidateRecoveryDependencies({
    payment: candidatePaymentResponse({ status: "authorized", captured: false }),
  });
  await assert.rejects(
    verifyCandidateSubscriptionRecovery(recoveryPaymentId, userId, dependencies),
    SubscriptionValidationError,
  );
});

test("candidate recovery rejects a provider response with a different payment ID", async () => {
  const { dependencies } = candidateRecoveryDependencies({
    payment: candidatePaymentResponse({ id: "pay_Different123" }),
  });
  await assert.rejects(
    verifyCandidateSubscriptionRecovery(recoveryPaymentId, userId, dependencies),
    SubscriptionValidationError,
  );
});

test("candidate recovery rejects an inactive subscription", async () => {
  const { dependencies } = candidateRecoveryDependencies({
    subscription: candidateSubscriptionResponse({ status: "paused" }),
  });
  await assert.rejects(
    verifyCandidateSubscriptionRecovery(recoveryPaymentId, userId, dependencies),
    SubscriptionValidationError,
  );
});

test("candidate recovery rejects an invalid billing period", async () => {
  const { dependencies } = candidateRecoveryDependencies({
    subscription: candidateSubscriptionResponse({
      current_start: 1765756800,
      current_end: 1763164800,
    }),
  });
  await assert.rejects(
    verifyCandidateSubscriptionRecovery(recoveryPaymentId, userId, dependencies),
    SubscriptionValidationError,
  );
});

test("candidate recovery verifies ownership from trusted provider notes when no row exists yet", async () => {
  const { dependencies } = candidateRecoveryDependencies({ storedSubscription: null });
  const result = await verifyCandidateSubscriptionRecovery(
    recoveryPaymentId,
    userId,
    dependencies,
  );
  assert.equal(result.storedSubscription, null);
  assert.equal(result.subscriptionId, recoverySubscriptionId);
});

test("subscription verification rejects wrong ownership, wrong plan id, and uncaptured payments", () => {
  const stored = {
    razorpay_subscription_id: "sub_TestSub12345678",
    razorpay_plan_id: "plan_StarterNode123",
    user_id: userId,
    product: "starter_node",
    entitlement: "pro",
    amount: 250000,
    currency: "INR",
    status: "created",
    paid_through: null,
  };

  assert.throws(
    () =>
      validateProviderSubscription(
        {
          id: "sub_TestSub12345678",
          plan_id: "plan_StarterNode123",
          status: "active",
          current_start: 1763164800,
          current_end: 1765756800,
          ended_at: 0,
          notes: {
            userId: "00000000-0000-0000-0000-000000000000",
            product: "starter_node",
            entitlement: "pro",
          },
        },
        stored,
        userId,
      ),
    SubscriptionValidationError,
  );

  assert.throws(
    () =>
      validateProviderSubscription(
        {
          id: "sub_TestSub12345678",
          plan_id: "plan_WrongPlan999",
          status: "active",
          current_start: 1763164800,
          current_end: 1765756800,
          ended_at: 0,
          notes: {
            userId,
            product: "starter_node",
            entitlement: "pro",
          },
        },
        stored,
        userId,
      ),
    SubscriptionValidationError,
  );

  const verifyRoute = readFileSync(
    resolve(root, "app/api/payments/subscriptions/verify/route.ts"),
    "utf8",
  );
  assert.match(verifyRoute, /if \(providerPayment\.status === "captured" && providerState\.currentEnd\)/);
});

test("frontend refreshes effective plan across navbar and upgrade views after recovery", () => {
  const management = readFileSync(
    resolve(root, "components/subscription-management.tsx"),
    "utf8",
  );
  const navbar = readFileSync(resolve(root, "components/navbar.tsx"), "utf8");
  const signup = readFileSync(resolve(root, "app/signup/page.tsx"), "utf8");

  assert.match(management, /response\.status === 401/);
  assert.match(management, /Your session has expired\. Please sign in again/);
  assert.match(management, /dispatchEvent\(new Event\("aos_plan_changed"\)\)/);
  assert.match(management, /router\.refresh\(\)/);
  assert.match(navbar, /addEventListener\("aos_plan_changed"/);
  assert.match(signup, /dispatchEvent\(new Event\("aos_plan_changed"\)\)/);
  assert.match(signup, /<SubscriptionManagement \/>/);
});
