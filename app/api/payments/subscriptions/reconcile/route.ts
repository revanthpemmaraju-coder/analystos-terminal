import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import Razorpay from "razorpay";
import { getAuthenticatedUser } from "@/lib/auth";
import { errorResponse } from "@/lib/api-utils";
import { createRateLimiter } from "@/lib/rate-limit";
import { getRazorpayClient } from "@/lib/razorpay";
import {
  getSubscriptionPlanId,
  isSubscriptionProduct,
  SUBSCRIPTION_PRODUCTS,
  SubscriptionValidationError,
  type StoredRazorpaySubscription,
  verifyCandidateSubscriptionRecovery,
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
  expectedAmount: number,
  expectedCurrency: string,
): Promise<{ id: string } | null> {
  const isMatchingCapturedPayment = (payment: unknown): payment is { id: string } =>
    isRecord(payment) &&
    payment.subscription_id === subscriptionId &&
    payment.status === "captured" &&
    payment.captured === true &&
    payment.amount === expectedAmount &&
    payment.currency === expectedCurrency &&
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

  let requestBody: Record<string, unknown> = {};
  try {
    const body = await req.text();
    if (body.trim()) {
      const parsed: unknown = JSON.parse(body);
      if (!isRecord(parsed)) throw new Error("Invalid body");
      requestBody = parsed;
    }
  } catch {
    return errorResponse("Invalid subscription reconciliation request.", 400);
  }
  const rawCandidatePaymentId = requestBody.candidatePaymentId;
  let candidatePaymentId: string | null = null;
  if (rawCandidatePaymentId !== undefined && rawCandidatePaymentId !== null) {
    if (typeof rawCandidatePaymentId !== "string") {
      return errorResponse("Invalid subscription reconciliation request.", 400);
    }
    const trimmedPaymentId = rawCandidatePaymentId.trim();
    if (trimmedPaymentId) {
      if (!isProviderId(trimmedPaymentId, "pay")) {
        return errorResponse("Invalid subscription reconciliation request.", 400);
      }
      candidatePaymentId = trimmedPaymentId;
    }
  }

  const razorpay = getRazorpayClient();
  if (candidatePaymentId) {
    try {
      const verified = await verifyCandidateSubscriptionRecovery(
        candidatePaymentId,
        authUser.id,
        {
          fetchProviderPayment: (paymentId) => razorpay.payments.fetch(paymentId),
          fetchProviderSubscription: (subscriptionId) =>
            razorpay.subscriptions.fetch(subscriptionId),
          fetchProviderPlan: (planId) => razorpay.plans.fetch(planId),
          getStoredSubscription: async (subscriptionId) => {
            const { data, error } = await admin
              .from("razorpay_subscriptions")
              .select(
                "razorpay_subscription_id,razorpay_plan_id,user_id,product,entitlement,amount,currency,status,paid_through",
              )
              .eq("razorpay_subscription_id", subscriptionId)
              .maybeSingle();
            if (error) throw error;
            return data as StoredRazorpaySubscription | null;
          },
          getConfiguredPlanId: (product) => getSubscriptionPlanId(product),
        },
      );

      if (
        verified.storedSubscription?.paid_through &&
        Date.parse(verified.storedSubscription.paid_through) > Date.now()
      ) {
        return NextResponse.json({
          activated: false,
          results: [{
            subscriptionId: verified.subscriptionId,
            outcome: "already_paid",
            paidThrough: verified.storedSubscription.paid_through,
          }],
        });
      }

      const product = SUBSCRIPTION_PRODUCTS[verified.product];
      if (!verified.storedSubscription) {
        const { error: registerError } = await admin.rpc("register_razorpay_subscription", {
          p_subscription_id: verified.subscriptionId,
          p_plan_id: verified.planId,
          p_user_id: authUser.id,
          p_product: verified.product,
          p_entitlement: product.entitlement,
          p_amount: product.amount,
          p_currency: product.currency,
          p_status: "created",
          p_total_count: 100,
        });
        if (registerError) {
          console.error(
            "[SUBSCRIPTION_CANDIDATE_REGISTER_FAILED]",
            JSON.stringify({ reason: "register_failed" }),
          );
          return errorResponse("Unable to register the verified subscription.", 503);
        }
      }

      const eventId = `evt_${createHash("sha256")
        .update(`reconcile:${verified.subscriptionId}:${verified.paymentId}`)
        .digest("hex")}`;
      const { error: rpcError } = await admin.rpc("record_razorpay_subscription_event", {
        p_event_id: eventId,
        p_event_type: "subscription.charged",
        p_subscription_id: verified.subscriptionId,
        p_provider_status: verified.providerStatus,
        p_plan_id: verified.planId,
        p_paid_count: verified.paidCount,
        p_current_start: verified.currentStart,
        p_current_end: verified.currentEnd,
        p_ended_at: verified.endedAt,
        p_event_created_at: new Date().toISOString(),
        p_payment_id: verified.paymentId,
        p_payment_amount: product.amount,
        p_currency: product.currency,
      });
      if (rpcError) {
        console.error(
          "[SUBSCRIPTION_CANDIDATE_RPC_FAILED]",
          JSON.stringify({ subscriptionId: verified.subscriptionId, reason: "rpc_failed" }),
        );
        return errorResponse("Unable to activate the verified subscription.", 503);
      }

      const { data: refreshed, error: refreshError } = await admin
        .from("razorpay_subscriptions")
        .select("paid_through")
        .eq("razorpay_subscription_id", verified.subscriptionId)
        .eq("user_id", authUser.id)
        .maybeSingle();
      if (refreshError) throw refreshError;

      return NextResponse.json({
        activated: true,
        results: [{
          subscriptionId: verified.subscriptionId,
          outcome: "activated",
          paidThrough: refreshed?.paid_through ?? verified.currentEnd,
        }],
      });
    } catch (error) {
      const validationError = error instanceof SubscriptionValidationError;
      console.error(
        "[SUBSCRIPTION_CANDIDATE_RECOVERY_FAILED]",
        JSON.stringify({
          reason: validationError ? error.message : "provider_or_database_error",
        }),
      );
      return errorResponse(
        validationError ? error.message : "Unable to verify the candidate payment.",
        validationError ? 400 : 503,
      );
    }
  }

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
      const configuredPlanId = getSubscriptionPlanId(stored.product);
      if (
        !configuredPlanId ||
        stored.razorpay_plan_id !== configuredPlanId ||
        stored.entitlement !== product.entitlement ||
        stored.amount !== product.amount ||
        stored.currency !== product.currency
      ) {
        results.push({ subscriptionId, outcome: "mismatch", reason: "plan_config_mismatch" });
        continue;
      }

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
      if (
        providerStatus !== "active" ||
        !currentStart ||
        !currentEnd ||
        Date.parse(currentEnd) <= Date.parse(currentStart)
      ) {
        results.push({ subscriptionId, outcome: "mismatch", reason: "invalid_billing_period" });
        continue;
      }

      // Razorpay's payments.all() ignores subscription_id in the Node SDK and only
      // returns recent account-wide payments. Query subscription invoices first
      // (which filters by subscription_id) and fetch each invoice's payment, then
      // fall back to payments.all() if no invoice payment matched.
      const isMatchingCapturedPayment = (payment: unknown): payment is { id: string } =>
        isRecord(payment) &&
        payment.subscription_id === subscriptionId &&
        payment.status === "captured" &&
        payment.captured === true &&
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

  const activated = results.some((entry) => entry.outcome === "activated");
  return NextResponse.json({ activated, results });
}