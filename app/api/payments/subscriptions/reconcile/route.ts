import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import Razorpay from "razorpay";
import { getAuthenticatedUser } from "@/lib/auth";
import { errorResponse } from "@/lib/api-utils";
import { createRateLimiter } from "@/lib/rate-limit";
import { getRazorpayClient } from "@/lib/razorpay";
import {
  isSubscriptionProduct,
  SUBSCRIPTION_PRODUCTS,
  SubscriptionValidationError,
  type StoredRazorpaySubscription,
  type SubscriptionProduct,
} from "@/lib/razorpay-subscriptions";

export const dynamic = "force-dynamic";

const rateLimiter = createRateLimiter({ windowMs: 60 * 1000, maxRequests: 6 });

const OPEN_STATUSES = [
  "created",
  "authenticated",
  "active",
  "pending",
  "halted",
  "paused",
  "resumed",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProviderId(value: unknown, prefix: string): value is string {
  return typeof value === "string" && new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(value);
}

function unixSecondsToIso(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return null;
  return new Date(value * 1000).toISOString();
}

async function findCapturedSubscriptionPayment(
  razorpay: Razorpay,
  subscriptionId: string,
  expectedAmount: number
): Promise<{ id: string } | null> {
  const isMatchingCapturedPayment = (payment: unknown): payment is { id: string } =>
    isRecord(payment) &&
    payment.subscription_id === subscriptionId &&
    payment.status === "captured" &&
    (payment.captured === true || payment.captured === 1 || payment.captured === "1") &&
    payment.amount === expectedAmount &&
    payment.currency === "INR" &&
    typeof payment.id === "string" &&
    /^pay_[A-Za-z0-9]+$/.test(payment.id);

  try {
    const invoiceList = (await (
      razorpay.invoices.all as unknown as (params: Record<string, unknown>) => Promise<{ items?: unknown[] }>
    )({ subscription_id: subscriptionId, count: 100 }));
    const invoiceItems = Array.isArray(invoiceList?.items) ? invoiceList.items : [];
    for (const invoice of invoiceItems) {
      if (
        !isRecord(invoice) ||
        typeof invoice.payment_id !== "string" ||
        !/^pay_[A-Za-z0-9]+$/.test(invoice.payment_id)
      ) {
        continue;
      }
      const payment = await razorpay.payments.fetch(invoice.payment_id);
      if (isMatchingCapturedPayment(payment)) return { id: payment.id };
    }
  } catch {
    // Invoice lookup failed; fall through to payments.all() fallback below.
  }

  const paymentList = (await (
    razorpay.payments.all as unknown as (params: Record<string, unknown>) => Promise<{ items?: unknown[] }>
  )({ count: 100 }));
  const items = Array.isArray(paymentList?.items) ? paymentList.items : [];
  return items.find(isMatchingCapturedPayment) ?? null;
}

// Direct, server-side recovery for a Razorpay subscription that was never
// registered (or whose registration row is missing) for the authenticated user.
// The subscriptionId is only a recovery reference supplied by the browser;
// ownership, plan, amount, status, and the captured payment are all verified
// server-side against Razorpay before any database write.
async function recoverSuppliedSubscription(
  razorpay: Razorpay,
  admin: SupabaseClient,
  userId: string,
  subscriptionId: string
): Promise<ReconcileResult> {
  const providerSubscription = await razorpay.subscriptions.fetch(subscriptionId);
  if (!isRecord(providerSubscription) || providerSubscription.id !== subscriptionId) {
    throw new SubscriptionValidationError("Subscription was not found at the provider.");
  }

  // Determine the AnalystOS product from the provider plan's amount. The
  // plan_id is stored as a reference only; the amount is the authoritative
  // product signal and does not depend on plan-id env vars being present.
  const plan = isRecord(providerSubscription.plan) ? providerSubscription.plan : {};
  const planAmount = typeof plan.amount === "number" ? plan.amount : 0;
  const productEntry = Object.entries(SUBSCRIPTION_PRODUCTS).find(
    ([, config]) => config.amount === planAmount
  );
  if (!productEntry) {
    throw new SubscriptionValidationError("Subscription plan does not match a known AnalystOS product.");
  }
  const [product] = productEntry as [SubscriptionProduct, (typeof SUBSCRIPTION_PRODUCTS)[SubscriptionProduct]];
  const productConfig = SUBSCRIPTION_PRODUCTS[product];

  if (!isProviderId(providerSubscription.plan_id, "plan")) {
    throw new SubscriptionValidationError("Subscription plan identifier is invalid.");
  }

  // Ownership is established through the subscription notes, which are set
  // server-side at subscription creation time and cannot be forged by the
  // browser. The subscription ID alone is never treated as proof of ownership.
  const notes = isRecord(providerSubscription.notes) ? providerSubscription.notes : {};
  if (notes.userId !== userId) {
    throw new SubscriptionValidationError("Subscription does not belong to this account.");
  }

  const providerStatus = String(providerSubscription.status);
  if (!OPEN_STATUSES.includes(providerStatus)) {
    throw new SubscriptionValidationError("Subscription is not in a recoverable state.");
  }

  // Register the subscription in our database if it is missing. The RPC is
  // idempotent: it rejects duplicate registrations for the same user and is
  // guarded by the unique razorpay_subscription_id constraint.
  const { error: registerError } = await admin.rpc("register_razorpay_subscription", {
    p_subscription_id: subscriptionId,
    p_plan_id: providerSubscription.plan_id,
    p_user_id: userId,
    p_product: product,
    p_entitlement: productConfig.entitlement,
    p_amount: productConfig.amount,
    p_currency: productConfig.currency,
    p_status: "created",
    p_total_count: 100,
  });
  if (registerError) {
    const message = String(registerError.message || "");
    // "already has a subscription" means the row already exists for this user;
    // proceed to activation. A unique-violation on razorpay_subscription_id
    // means it exists under another user — ownership was already checked above
    // via notes.userId, so this is unexpected but treated as non-fatal.
    if (
      !message.includes("already has a subscription") &&
      !message.includes("already exists") &&
      !message.includes("duplicate")
    ) {
      return { subscriptionId, outcome: "error", reason: "register_failed" };
    }
  }

  // Verify a captured payment and billing period through invoice-based lookup.
  const captured = await findCapturedSubscriptionPayment(razorpay, subscriptionId, productConfig.amount);
  const currentStart = unixSecondsToIso(providerSubscription.current_start);
  const currentEnd = unixSecondsToIso(providerSubscription.current_end);
  if (!captured || !currentStart || !currentEnd) {
    return {
      subscriptionId,
      outcome: "no_capture",
      reason: captured ? "missing_billing_period" : "no_captured_payment",
    };
  }

  const paidCount =
    typeof providerSubscription.paid_count === "number" &&
    Number.isSafeInteger(providerSubscription.paid_count) &&
    providerSubscription.paid_count >= 0 &&
    providerSubscription.paid_count <= 100
      ? providerSubscription.paid_count
      : 0;

  const eventId = `evt_${createHash("sha256").update(`recover:${subscriptionId}:${captured.id}`).digest("hex")}`;

  const { error: rpcError } = await admin.rpc("record_razorpay_subscription_event", {
    p_event_id: eventId,
    p_event_type: "subscription.charged",
    p_subscription_id: subscriptionId,
    p_provider_status: providerStatus,
    p_plan_id: providerSubscription.plan_id,
    p_paid_count: paidCount,
    p_current_start: currentStart,
    p_current_end: currentEnd,
    p_ended_at: unixSecondsToIso(providerSubscription.ended_at),
    p_event_created_at: new Date().toISOString(),
    p_payment_id: captured.id,
    p_payment_amount: productConfig.amount,
    p_currency: productConfig.currency,
  });
  if (rpcError) {
    return { subscriptionId, outcome: "error", reason: "rpc_failed" };
  }

  return { subscriptionId, outcome: "activated", paidThrough: currentEnd };
}

type ReconcileResult = {
  subscriptionId: string;
  outcome: "activated" | "already_paid" | "no_capture" | "mismatch" | "error";
  paidThrough?: string | null;
  reason?: string;
};

// Authenticated, server-side reconciliation for subscriptions whose activation
// never landed (delayed/missing webhook, or a verify callback that 400'd before
// c91354). It re-verifies every open subscription directly with Razorpay and, only
// when a real captured payment and a valid current billing period exist, activates
// the matching user through the same idempotent SECURITY DEFINER RPC the webhook
// uses. The browser supplies nothing but its own session; plan id, amount, status,
// ownership, and the payment are all verified server-side. Safe by default: no
// captured payment => no write.
export async function POST(req: NextRequest) {
  const ip = req.headers.get("x-forwarded-for") || "127.0.0.1";
  if (!rateLimiter.check(ip).allowed) {
    return errorResponse("Too Many Requests", 429);
  }

  const authUser = await getAuthenticatedUser(req);
  if (!authUser) return errorResponse("Unauthorized", 401);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey || !process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    return errorResponse("Subscription reconciliation is not configured.", 503);
  }

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  let requestBody: Record<string, unknown>;
  try {
    requestBody = (await req.json()) as Record<string, unknown>;
    if (!requestBody || typeof requestBody !== "object") {
      throw new Error("Invalid body");
    }
  } catch {
    return errorResponse("Invalid subscription reconciliation request.", 400);
  }
  const suppliedSubscriptionId =
    typeof requestBody.subscriptionId === "string" &&
    /^sub_[A-Za-z0-9]+$/.test(requestBody.subscriptionId)
      ? requestBody.subscriptionId
      : null;

  const { data: rows, error: rowsError } = await admin
    .from("razorpay_subscriptions")
    .select(
      "razorpay_subscription_id,razorpay_plan_id,user_id,product,entitlement,amount,currency,status,paid_through",
    )
    .eq("user_id", authUser.id)
    .in("status", OPEN_STATUSES)
    .order("created_at", { ascending: true });
  if (rowsError) {
    console.error("[SUBSCRIPTION_RECONCILE_QUERY_FAILED]", JSON.stringify({ reason: rowsError.message }));
    return errorResponse("Unable to reconcile subscriptions right now.", 503);
  }

  const results: ReconcileResult[] = [];
  const razorpay = getRazorpayClient();

  for (const raw of rows ?? []) {
    const stored = raw as StoredRazorpaySubscription;
    const subscriptionId = stored.razorpay_subscription_id;
    try {
      if (stored.paid_through && Date.parse(stored.paid_through) > Date.now()) {
        results.push({ subscriptionId, outcome: "already_paid", paidThrough: stored.paid_through });
        continue;
      }
      if (!isSubscriptionProduct(stored.product)) {
        results.push({ subscriptionId, outcome: "mismatch", reason: "invalid_product" });
        continue;
      }
      const product = SUBSCRIPTION_PRODUCTS[stored.product];

      const subscription = await razorpay.subscriptions.fetch(subscriptionId);
      const notes = isRecord(subscription.notes) ? subscription.notes : {};
      if (
        subscription.id !== stored.razorpay_subscription_id ||
        subscription.plan_id !== stored.razorpay_plan_id ||
        notes.userId !== authUser.id ||
        notes.product !== stored.product ||
        notes.entitlement !== stored.entitlement
      ) {
        results.push({ subscriptionId, outcome: "mismatch", reason: "provider_account_mismatch" });
        continue;
      }

      const plan = await razorpay.plans.fetch(stored.razorpay_plan_id);
      if (
        plan.id !== stored.razorpay_plan_id ||
        plan.period !== "monthly" ||
        plan.interval !== 1 ||
        plan.item.amount !== product.amount ||
        plan.item.currency !== product.currency
      ) {
        results.push({ subscriptionId, outcome: "mismatch", reason: "plan_config_mismatch" });
        continue;
      }

      const currentStart = unixSecondsToIso(subscription.current_start);
      const currentEnd = unixSecondsToIso(subscription.current_end);
      const endedAt = unixSecondsToIso(subscription.ended_at);
      const providerStatus = String(subscription.status);

      // Razorpay's payments.all() ignores subscription_id in the Node SDK and only
      // returns recent account-wide payments. Query subscription invoices first
      // (which filters by subscription_id) and fetch each invoice's payment, then
      // fall back to payments.all() if no invoice payment matched.
      const isMatchingCapturedPayment = (payment: unknown): payment is { id: string } =>
        isRecord(payment) &&
        payment.subscription_id === subscriptionId &&
        payment.status === "captured" &&
        (payment.captured === true || payment.captured === 1 || payment.captured === "1") &&
        payment.amount === product.amount &&
        payment.currency === product.currency &&
        typeof payment.id === "string" &&
        /^pay_[A-Za-z0-9]+$/.test(payment.id);

      let captured: { id: string } | undefined;
      try {
        const invoiceList = (await (
          razorpay.invoices.all as unknown as (params: Record<string, unknown>) => Promise<{ items?: unknown[] }>
        )({ subscription_id: subscriptionId, count: 100 }));
        const invoiceItems = Array.isArray(invoiceList?.items) ? invoiceList.items : [];
        for (const invoice of invoiceItems) {
          if (!isRecord(invoice) || typeof invoice.payment_id !== "string" || !/^pay_[A-Za-z0-9]+$/.test(invoice.payment_id)) {
            continue;
          }
          const payment = await razorpay.payments.fetch(invoice.payment_id);
          if (isMatchingCapturedPayment(payment)) {
            captured = payment;
            break;
          }
        }
      } catch (invoiceError) {
        console.warn(
          "[SUBSCRIPTION_RECONCILE_INVOICE_LOOKUP_FAILED]",
          JSON.stringify({
            subscriptionId,
            reason: invoiceError instanceof Error ? invoiceError.message : "unknown",
          }),
        );
      }

      if (!captured) {
        const paymentList = (await (
          razorpay.payments.all as unknown as (params: Record<string, unknown>) => Promise<{ items?: unknown[] }>
        )({ count: 100 }));
        const items = Array.isArray(paymentList?.items) ? paymentList.items : [];
        captured = items.find(isMatchingCapturedPayment);
      }

      if (!captured || !currentEnd) {
        results.push({
          subscriptionId,
          outcome: "no_capture",
          reason: captured ? "missing_billing_period" : "no_captured_payment",
        });
        continue;
      }

      const paymentId = (captured as { id: string }).id;
      const eventId = `evt_${createHash("sha256")
        .update(`reconcile:${subscriptionId}:${paymentId}`)
        .digest("hex")}`;
      const paidCount =
        Number.isSafeInteger(subscription.paid_count) &&
        (subscription.paid_count as number) >= 0 &&
        (subscription.paid_count as number) <= 100
          ? (subscription.paid_count as number)
          : 0;

      const { error: rpcError } = await admin.rpc("record_razorpay_subscription_event", {
        p_event_id: eventId,
        p_event_type: "subscription.charged",
        p_subscription_id: subscriptionId,
        p_provider_status: providerStatus,
        p_plan_id: stored.razorpay_plan_id,
        p_paid_count: paidCount,
        p_current_start: currentStart,
        p_current_end: currentEnd,
        p_ended_at: endedAt,
        p_event_created_at: new Date().toISOString(),
        p_payment_id: paymentId,
        p_payment_amount: product.amount,
        p_currency: product.currency,
      });
      if (rpcError) {
        console.error(
          "[SUBSCRIPTION_RECONCILE_RPC_FAILED]",
          JSON.stringify({ subscriptionId, reason: rpcError.message }),
        );
        results.push({ subscriptionId, outcome: "error", reason: "rpc_failed" });
        continue;
      }

      const { data: refreshed } = await admin
        .from("razorpay_subscriptions")
        .select("paid_through")
        .eq("razorpay_subscription_id", subscriptionId)
        .eq("user_id", authUser.id)
        .maybeSingle();
      const paidThrough = refreshed?.paid_through ?? currentEnd;
      results.push({ subscriptionId, outcome: "activated", paidThrough });
    } catch (error) {
      const reason =
        error instanceof SubscriptionValidationError ? error.message : "provider_error";
      console.error(
        "[SUBSCRIPTION_RECONCILE_ERROR]",
        JSON.stringify({ subscriptionId, reason }),
      );
      results.push({ subscriptionId, outcome: "error", reason });
    }
  }

  // If no database rows were found for this user and the caller supplied a
  // subscription ID, attempt direct Razorpay recovery. This handles the case
  // where the subscription was never registered (or its row is missing) but
  // a valid captured payment exists at the provider. The subscription ID is
  // only a recovery reference; ownership, plan, amount, status, and payment
  // are all verified server-side against Razorpay before any database write.
  if (results.length === 0 && suppliedSubscriptionId) {
    try {
      const result = await recoverSuppliedSubscription(
        razorpay,
        admin,
        authUser.id,
        suppliedSubscriptionId
      );
      results.push(result);
    } catch (error) {
      const reason =
        error instanceof SubscriptionValidationError ? error.message : "provider_error";
      console.error(
        "[SUBSCRIPTION_RECOVER_DIRECT_ERROR]",
        JSON.stringify({ subscriptionId: suppliedSubscriptionId, reason }),
      );
      results.push({ subscriptionId: suppliedSubscriptionId, outcome: "error", reason });
    }
  }

  const activated = results.some((entry) => entry.outcome === "activated");
  return NextResponse.json({ activated, results });
}