import { createHmac, timingSafeEqual } from "node:crypto";

type JsonRecord = Record<string, unknown>;

export const SUBSCRIPTION_PRODUCTS = {
  starter_node: {
    amount: 250000,
    currency: "INR",
    entitlement: "pro",
    planIdEnv: "RAZORPAY_STARTER_PLAN_ID",
  },
  ai_copilot: {
    amount: 750000,
    currency: "INR",
    entitlement: "analyst",
    planIdEnv: "RAZORPAY_COPILOT_PLAN_ID",
  },
} as const;

export type SubscriptionProduct = keyof typeof SUBSCRIPTION_PRODUCTS;
export type EntitlementPlan = (typeof SUBSCRIPTION_PRODUCTS)[SubscriptionProduct]["entitlement"];

export const SUBSCRIPTION_CYCLE_COUNT = 100;

export interface StoredRazorpaySubscription {
  razorpay_subscription_id: string;
  razorpay_plan_id: string;
  user_id: string;
  product: SubscriptionProduct;
  entitlement: EntitlementPlan;
  amount: number;
  currency: string;
  status: string;
  paid_through: string | null;
}

export interface RazorpaySubscriptionEvent {
  eventId: string;
  eventType: string;
  subscriptionId: string;
  providerStatus: string;
  planId: string;
  paidCount: number;
  currentStart: string | null;
  currentEnd: string | null;
  endedAt: string | null;
  eventCreatedAt: string;
  paymentId: string | null;
  paymentAmount: number | null;
  currency: string;
}

export type SubscriptionWebhookDependencies = {
  getStoredSubscription: (subscriptionId: string) => Promise<StoredRazorpaySubscription | null>;
  fetchProviderSubscription: (subscriptionId: string) => Promise<unknown>;
  fetchProviderPayment: (paymentId: string) => Promise<unknown>;
  recordEvent: (event: RazorpaySubscriptionEvent) => Promise<"recorded" | "duplicate">;
};

const SUBSCRIPTION_EVENTS = new Set([
  "subscription.authenticated",
  "subscription.activated",
  "subscription.charged",
  "subscription.completed",
  "subscription.updated",
  "subscription.pending",
  "subscription.halted",
  "subscription.cancelled",
  "subscription.paused",
  "subscription.resumed",
]);

const SUBSCRIPTION_STATUSES = new Set([
  "created",
  "authenticated",
  "active",
  "pending",
  "halted",
  "cancelled",
  "paused",
  "resumed",
  "completed",
  "expired",
]);

export class SubscriptionValidationError extends Error {}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProviderId(value: unknown, prefix: string): value is string {
  return typeof value === "string" && new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(value);
}

export interface VerifiedCandidateSubscriptionRecovery {
  paymentId: string;
  subscriptionId: string;
  product: SubscriptionProduct;
  planId: string;
  providerStatus: "active";
  paidCount: number;
  currentStart: string;
  currentEnd: string;
  endedAt: string | null;
  storedSubscription: StoredRazorpaySubscription | null;
}

export interface CandidateSubscriptionRecoveryDependencies {
  fetchProviderPayment: (paymentId: string) => Promise<unknown>;
  fetchProviderSubscription: (subscriptionId: string) => Promise<unknown>;
  fetchProviderPlan: (planId: string) => Promise<unknown>;
  getStoredSubscription: (subscriptionId: string) => Promise<StoredRazorpaySubscription | null>;
  getConfiguredPlanId: (product: SubscriptionProduct) => string | null;
}

function providerTimestampToIso(value: unknown): string | null {
  if (value === null || value === undefined || (typeof value === "number" && value <= 0)) {
    return null;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new SubscriptionValidationError("Subscription returned an invalid period timestamp.");
  }
  const date = new Date(value * 1000);
  if (!Number.isFinite(date.getTime())) {
    throw new SubscriptionValidationError("Subscription returned an invalid period timestamp.");
  }
  return date.toISOString();
}

export async function verifyCandidateSubscriptionRecovery(
  candidatePaymentId: string,
  authenticatedUserId: string,
  dependencies: CandidateSubscriptionRecoveryDependencies,
): Promise<VerifiedCandidateSubscriptionRecovery> {
  if (!isProviderId(candidatePaymentId, "pay")) {
    throw new SubscriptionValidationError("Candidate payment ID is invalid.");
  }

  const payment = await dependencies.fetchProviderPayment(candidatePaymentId);
  if (
    !isRecord(payment) ||
    payment.id !== candidatePaymentId ||
    payment.status !== "captured" ||
    payment.captured !== true ||
    !isProviderId(payment.subscription_id, "sub")
  ) {
    throw new SubscriptionValidationError("Candidate payment is not a verified subscription capture.");
  }

  const subscriptionId = payment.subscription_id;
  const [providerSubscription, storedSubscription] = await Promise.all([
    dependencies.fetchProviderSubscription(subscriptionId),
    dependencies.getStoredSubscription(subscriptionId),
  ]);
  if (
    !isRecord(providerSubscription) ||
    providerSubscription.id !== subscriptionId ||
    providerSubscription.status !== "active" ||
    !isProviderId(providerSubscription.plan_id, "plan")
  ) {
    throw new SubscriptionValidationError("Provider subscription is not active or valid.");
  }

  const notes = isRecord(providerSubscription.notes) ? providerSubscription.notes : {};
  if (
    notes.userId !== authenticatedUserId ||
    (storedSubscription !== null && storedSubscription.user_id !== authenticatedUserId)
  ) {
    throw new SubscriptionValidationError("Subscription does not belong to this account.");
  }

  const products: SubscriptionProduct[] = ["starter_node", "ai_copilot"];
  let product: SubscriptionProduct | null = null;
  if (storedSubscription) {
    if (!isSubscriptionProduct(storedSubscription.product)) {
      throw new SubscriptionValidationError("Stored subscription product is invalid.");
    }
    product = storedSubscription.product;
  } else {
    product =
      products.find(
        (candidate) =>
          dependencies.getConfiguredPlanId(candidate) === providerSubscription.plan_id,
      ) ?? null;
  }
  if (!product) {
    throw new SubscriptionValidationError("Subscription plan does not match an allowed product.");
  }

  const productConfig = SUBSCRIPTION_PRODUCTS[product];
  const configuredPlanId = dependencies.getConfiguredPlanId(product);
  if (
    !configuredPlanId ||
    providerSubscription.plan_id !== configuredPlanId ||
    notes.product !== product ||
    notes.entitlement !== productConfig.entitlement ||
    (storedSubscription !== null &&
      (storedSubscription.razorpay_plan_id !== configuredPlanId ||
        storedSubscription.product !== product ||
        storedSubscription.entitlement !== productConfig.entitlement ||
        storedSubscription.amount !== productConfig.amount ||
        storedSubscription.currency !== productConfig.currency))
  ) {
    throw new SubscriptionValidationError("Subscription does not match the configured product plan.");
  }

  const providerPlan = await dependencies.fetchProviderPlan(configuredPlanId);
  if (
    !isRecord(providerPlan) ||
    providerPlan.id !== configuredPlanId ||
    providerPlan.period !== "monthly" ||
    providerPlan.interval !== 1 ||
    !isRecord(providerPlan.item) ||
    providerPlan.item.amount !== productConfig.amount ||
    providerPlan.item.currency !== productConfig.currency
  ) {
    throw new SubscriptionValidationError("Provider plan does not match the configured product.");
  }

  if (
    payment.subscription_id !== providerSubscription.id ||
    payment.amount !== productConfig.amount ||
    payment.currency !== productConfig.currency
  ) {
    throw new SubscriptionValidationError("Candidate payment does not match the configured subscription plan.");
  }

  const currentStart = providerTimestampToIso(providerSubscription.current_start);
  const currentEnd = providerTimestampToIso(providerSubscription.current_end);
  if (
    !currentStart ||
    !currentEnd ||
    Date.parse(currentEnd) <= Date.parse(currentStart)
  ) {
    throw new SubscriptionValidationError("Subscription billing period is invalid.");
  }

  const paidCount = providerSubscription.paid_count;
  return {
    paymentId: candidatePaymentId,
    subscriptionId,
    product,
    planId: configuredPlanId,
    providerStatus: "active",
    paidCount:
      typeof paidCount === "number" &&
      Number.isSafeInteger(paidCount) &&
      paidCount >= 0 &&
      paidCount <= SUBSCRIPTION_CYCLE_COUNT
        ? paidCount
        : 0,
    currentStart,
    currentEnd,
    endedAt: providerTimestampToIso(providerSubscription.ended_at),
    storedSubscription,
  };
}

function unixSecondsToIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new SubscriptionValidationError("Subscription returned an invalid period timestamp.");
  }
  // 0 (and other non-positive values) are the provider's "unset" sentinel for
  // timestamps such as ended_at on an active subscription. Treat them as absent
  // instead of aborting verification of an otherwise valid subscription.
  if (value <= 0) return null;
  return new Date(value * 1000).toISOString();
}

export function isSubscriptionProduct(value: unknown): value is SubscriptionProduct {
  return value === "starter_node" || value === "ai_copilot";
}

export function getSubscriptionPlanId(
  product: SubscriptionProduct,
  environment: NodeJS.ProcessEnv = process.env,
): string | null {
  const planId = environment[SUBSCRIPTION_PRODUCTS[product].planIdEnv]?.trim();
  return planId && /^plan_[A-Za-z0-9]+$/.test(planId) ? planId : null;
}

export function verifySubscriptionSignature(
  paymentId: string,
  subscriptionId: string,
  signature: string,
  secret: string,
): boolean {
  if (
    !isProviderId(paymentId, "pay") ||
    !isProviderId(subscriptionId, "sub") ||
    !/^[a-f0-9]{64}$/i.test(signature) ||
    !secret
  ) {
    return false;
  }

  const expected = createHmac("sha256", secret)
    .update(`${paymentId}|${subscriptionId}`)
    .digest();
  const received = Buffer.from(signature, "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function validateProviderSubscription(
  providerSubscription: unknown,
  storedSubscription: StoredRazorpaySubscription,
  authenticatedUserId: string,
): { status: string; currentStart: string | null; currentEnd: string | null; endedAt: string | null } {
  if (!isRecord(providerSubscription) || !isSubscriptionProduct(storedSubscription.product)) {
    throw new SubscriptionValidationError("Subscription record is invalid.");
  }

  const product = SUBSCRIPTION_PRODUCTS[storedSubscription.product];
  const notes = isRecord(providerSubscription.notes) ? providerSubscription.notes : {};
  const currentStart = unixSecondsToIso(providerSubscription.current_start);
  const currentEnd = unixSecondsToIso(providerSubscription.current_end);
  const endedAt = unixSecondsToIso(providerSubscription.ended_at);

  if (
    !isProviderId(storedSubscription.razorpay_subscription_id, "sub") ||
    providerSubscription.id !== storedSubscription.razorpay_subscription_id ||
    providerSubscription.plan_id !== storedSubscription.razorpay_plan_id ||
    notes.userId !== authenticatedUserId ||
    notes.product !== storedSubscription.product ||
    notes.entitlement !== storedSubscription.entitlement ||
    storedSubscription.user_id !== authenticatedUserId ||
    storedSubscription.entitlement !== product.entitlement ||
    storedSubscription.amount !== product.amount ||
    storedSubscription.currency !== product.currency ||
    !SUBSCRIPTION_STATUSES.has(String(providerSubscription.status))
  ) {
    throw new SubscriptionValidationError("Provider subscription does not match the registered account.");
  }

  if (currentStart && currentEnd && Date.parse(currentEnd) <= Date.parse(currentStart)) {
    throw new SubscriptionValidationError("Subscription billing period is invalid.");
  }

  return {
    status: String(providerSubscription.status),
    currentStart,
    currentEnd,
    endedAt,
  };
}

function parseCapturedPayment(
  value: unknown,
  expectedAmount: number,
  requirePlanAmount: boolean,
): { id: string; amount: number } | null {
  if (!isRecord(value)) return null;
  const isCaptured =
    value.status === "captured" &&
    (value.captured === true || value.captured === 1 || value.captured === "1");
  if (!isCaptured) return null;
  if (
    typeof value.amount !== "number" ||
    !Number.isSafeInteger(value.amount) ||
    value.currency !== "INR"
  ) {
    throw new SubscriptionValidationError("Subscription payment data is invalid.");
  }
  if (!requirePlanAmount && value.amount !== expectedAmount) return null;
  if (
    !isProviderId(value.id, "pay") ||
    value.amount !== expectedAmount
  ) {
    throw new SubscriptionValidationError("Captured subscription payment does not match its plan.");
  }
  return { id: value.id, amount: value.amount };
}

export function parseSubscriptionWebhook(
  payload: unknown,
  storedSubscription: StoredRazorpaySubscription,
  providerSubscription: unknown,
): RazorpaySubscriptionEvent | null {
  if (!isRecord(payload)) throw new SubscriptionValidationError("Invalid subscription webhook payload.");
  if (typeof payload.event !== "string" || !SUBSCRIPTION_EVENTS.has(payload.event)) return null;
  if (!isProviderId(payload.id, "evt")) {
    throw new SubscriptionValidationError("Missing subscription webhook event ID.");
  }

  const payloadData = isRecord(payload.payload) ? payload.payload : null;
  const subscriptionData = payloadData && isRecord(payloadData.subscription) ? payloadData.subscription : null;
  const subscription = subscriptionData && isRecord(subscriptionData.entity) ? subscriptionData.entity : null;
  if (!subscription || !isProviderId(subscription.id, "sub")) {
    throw new SubscriptionValidationError("Missing subscription webhook entity.");
  }
  if (!isRecord(providerSubscription)) {
    throw new SubscriptionValidationError("Unable to validate subscription with the provider.");
  }

  if (!isSubscriptionProduct(storedSubscription.product)) {
    throw new SubscriptionValidationError("Subscription product is invalid.");
  }
  const product = SUBSCRIPTION_PRODUCTS[storedSubscription.product];
  const notes = isRecord(providerSubscription.notes) ? providerSubscription.notes : {};
  if (
    providerSubscription.id !== subscription.id ||
    providerSubscription.plan_id !== storedSubscription.razorpay_plan_id ||
    notes.userId !== storedSubscription.user_id ||
    notes.product !== storedSubscription.product ||
    notes.entitlement !== storedSubscription.entitlement ||
    storedSubscription.entitlement !== product.entitlement ||
    storedSubscription.amount !== product.amount ||
    storedSubscription.currency !== product.currency ||
    !SUBSCRIPTION_STATUSES.has(String(providerSubscription.status))
  ) {
    throw new SubscriptionValidationError("Webhook subscription does not match the registered payment.");
  }

  const paymentData = payloadData && isRecord(payloadData.payment) ? payloadData.payment : null;
  const payment = paymentData && isRecord(paymentData.entity) ? paymentData.entity : null;
  const paymentCanExtendAccess = [
    "subscription.activated",
    "subscription.charged",
    "subscription.completed",
  ].includes(payload.event);
  const capturedPayment = paymentCanExtendAccess
    ? parseCapturedPayment(
        payment,
        product.amount,
        payload.event === "subscription.charged" ||
          payload.event === "subscription.completed",
      )
    : null;
  if (payload.event === "subscription.charged" && !capturedPayment) {
    throw new SubscriptionValidationError("A recurring charge event must contain a captured plan payment.");
  }

  if (typeof payload.created_at !== "number" || !Number.isSafeInteger(payload.created_at)) {
    throw new SubscriptionValidationError("Subscription webhook timestamp is invalid.");
  }
  const providerStatus = String(providerSubscription.status);
  const paidCount = providerSubscription.paid_count;
  if (
    typeof paidCount !== "number" ||
    !Number.isSafeInteger(paidCount) ||
    paidCount < 0 ||
    paidCount > SUBSCRIPTION_CYCLE_COUNT
  ) {
    throw new SubscriptionValidationError("Subscription billing count is invalid.");
  }
  const currentStart = unixSecondsToIso(providerSubscription.current_start);
  const currentEnd = unixSecondsToIso(providerSubscription.current_end);
  if (payload.event === "subscription.charged" && (!currentStart || !currentEnd)) {
    throw new SubscriptionValidationError("A recurring charge must include a provider-confirmed billing period.");
  }

  return {
    eventId: payload.id,
    eventType: payload.event,
    subscriptionId: subscription.id,
    providerStatus,
    planId: String(providerSubscription.plan_id),
    paidCount,
    currentStart,
    currentEnd,
    endedAt: unixSecondsToIso(providerSubscription.ended_at),
    eventCreatedAt: new Date(payload.created_at * 1000).toISOString(),
    paymentId: capturedPayment?.id ?? null,
    paymentAmount: capturedPayment?.amount ?? null,
    currency: product.currency,
  };
}

function validateProviderCapturedPayment(
  value: unknown,
  paymentId: string,
  subscriptionId: string,
  amount: number,
  currency: string,
): void {
  if (
    !isRecord(value) ||
    value.id !== paymentId ||
    value.subscription_id !== subscriptionId ||
    value.status !== "captured" ||
    !(
      value.captured === true ||
      value.captured === 1 ||
      value.captured === "1"
    ) ||
    value.amount !== amount ||
    value.currency !== currency
  ) {
    throw new SubscriptionValidationError(
      "Recurring payment could not be verified against its subscription.",
    );
  }
}

export async function processCapturedSubscriptionPayment(
  payload: unknown,
  dependencies: SubscriptionWebhookDependencies,
): Promise<"ignored" | "recorded" | "duplicate"> {
  if (!isRecord(payload)) {
    throw new SubscriptionValidationError("Invalid payment webhook payload.");
  }
  if (payload.event !== "payment.captured") return "ignored";

  const payloadData = isRecord(payload.payload) ? payload.payload : null;
  const paymentData = payloadData && isRecord(payloadData.payment) ? payloadData.payment : null;
  const payment = paymentData && isRecord(paymentData.entity) ? paymentData.entity : null;
  if (!payment) {
    throw new SubscriptionValidationError("Missing captured payment data.");
  }
  if (payment.subscription_id === null || payment.subscription_id === undefined) {
    return "ignored";
  }

  const subscriptionId = payment.subscription_id;
  const paymentId = payment.id;
  if (
    !isProviderId(payload.id, "evt") ||
    !isProviderId(subscriptionId, "sub") ||
    !isProviderId(paymentId, "pay") ||
    payment.status !== "captured" ||
    !(
      payment.captured === true ||
      payment.captured === 1 ||
      payment.captured === "1"
    )
  ) {
    throw new SubscriptionValidationError("Invalid subscription payment capture.");
  }
  if (
    typeof payload.created_at !== "number" ||
    !Number.isSafeInteger(payload.created_at)
  ) {
    throw new SubscriptionValidationError("Payment webhook timestamp is invalid.");
  }
  const eventDate = new Date(payload.created_at * 1000);
  if (!Number.isFinite(eventDate.getTime())) {
    throw new SubscriptionValidationError("Payment webhook timestamp is invalid.");
  }

  const storedSubscription = await dependencies.getStoredSubscription(subscriptionId);
  if (!storedSubscription || !isSubscriptionProduct(storedSubscription.product)) {
    throw new SubscriptionValidationError("Subscription was not registered for an AnalystOS account.");
  }
  const product = SUBSCRIPTION_PRODUCTS[storedSubscription.product];
  const expectedPlanId = getSubscriptionPlanId(storedSubscription.product);
  if (!expectedPlanId) {
    throw new Error("Razorpay subscription plan is not configured.");
  }
  if (storedSubscription.razorpay_plan_id !== expectedPlanId) {
    throw new SubscriptionValidationError("Subscription plan configuration does not match.");
  }
  if (
    payment.amount !== product.amount ||
    payment.currency !== product.currency
  ) {
    throw new SubscriptionValidationError(
      "Captured subscription payment does not match its plan.",
    );
  }

  const providerSubscription = await dependencies.fetchProviderSubscription(subscriptionId);
  const providerState = validateProviderSubscription(
    providerSubscription,
    storedSubscription,
    storedSubscription.user_id,
  );
  if (!providerState.currentEnd) {
    throw new SubscriptionValidationError(
      "A captured subscription payment requires a confirmed billing-period end.",
    );
  }
  if (
    !isRecord(providerSubscription) ||
    typeof providerSubscription.paid_count !== "number" ||
    !Number.isSafeInteger(providerSubscription.paid_count) ||
    providerSubscription.paid_count < 0 ||
    providerSubscription.paid_count > SUBSCRIPTION_CYCLE_COUNT
  ) {
    throw new SubscriptionValidationError("Subscription billing count is invalid.");
  }

  const providerPayment = await dependencies.fetchProviderPayment(paymentId);
  validateProviderCapturedPayment(
    providerPayment,
    paymentId,
    subscriptionId,
    product.amount,
    product.currency,
  );

  return dependencies.recordEvent({
    eventId: payload.id,
    eventType: "subscription.charged",
    subscriptionId,
    providerStatus: providerState.status,
    planId: expectedPlanId,
    paidCount: providerSubscription.paid_count,
    currentStart: providerState.currentStart,
    currentEnd: providerState.currentEnd,
    endedAt: providerState.endedAt,
    eventCreatedAt: eventDate.toISOString(),
    paymentId,
    paymentAmount: product.amount,
    currency: product.currency,
  });
}

export async function processSubscriptionWebhook(
  payload: unknown,
  dependencies: SubscriptionWebhookDependencies,
): Promise<"ignored" | "recorded" | "duplicate"> {
  if (!isRecord(payload)) throw new SubscriptionValidationError("Invalid subscription webhook payload.");
  if (payload.event === "payment.captured") {
    return processCapturedSubscriptionPayment(payload, dependencies);
  }
  if (typeof payload.event !== "string" || !SUBSCRIPTION_EVENTS.has(payload.event)) return "ignored";
  if (!isProviderId(payload.id, "evt")) {
    throw new SubscriptionValidationError("Missing subscription webhook event ID.");
  }

  const payloadData = isRecord(payload.payload) ? payload.payload : null;
  const subscriptionData = payloadData && isRecord(payloadData.subscription) ? payloadData.subscription : null;
  const subscription = subscriptionData && isRecord(subscriptionData.entity) ? subscriptionData.entity : null;
  if (!subscription || !isProviderId(subscription.id, "sub")) {
    throw new SubscriptionValidationError("Missing subscription webhook entity.");
  }

  const storedSubscription = await dependencies.getStoredSubscription(subscription.id);
  if (!storedSubscription) {
    throw new SubscriptionValidationError("Subscription was not registered for an AnalystOS account.");
  }
  const providerSubscription = await dependencies.fetchProviderSubscription(subscription.id);
  const event = parseSubscriptionWebhook(payload, storedSubscription, providerSubscription);
  if (!event) return "ignored";
  if (event.paymentId) {
    if (event.paymentAmount === null) {
      throw new SubscriptionValidationError(
        "Recurring payment amount is missing from the verified event.",
      );
    }
    const providerPayment = await dependencies.fetchProviderPayment(event.paymentId);
    validateProviderCapturedPayment(
      providerPayment,
      event.paymentId,
      event.subscriptionId,
      event.paymentAmount,
      event.currency,
    );
  }
  return dependencies.recordEvent(event);
}
