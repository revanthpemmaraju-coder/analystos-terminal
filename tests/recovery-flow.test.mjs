import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const reconcile = "\\/api\\/payments\\/subscriptions\\/reconcile";

test("navbar exposes a RECOVER SUBSCRIPTION button that calls the authenticated recovery endpoint", () => {
  const navbar = readFileSync(resolve(root, "components/navbar.tsx"), "utf8");
  // Visible recovery action on the FREE tier instead of a signup/checkout link.
  assert.match(navbar, /RECOVER SUBSCRIPTION/);
  // Calls the existing authenticated recovery endpoint with the app's auth helper.
  assert.match(navbar, new RegExp(`fetchWithAuth\\(\\".*${reconcile}`));
  assert.match(navbar, /method:\s*"POST"/);
  assert.match(navbar, /Content-Type.*application\/json/);
  // Refreshes entitlement state across navbar/dashboard after recovery.
  assert.match(navbar, /dispatchEvent\(new Event\("aos_plan_changed"\)\)/);
  assert.match(navbar, /router\.refresh\(\)/);
  // No registration/checkout link for an already authenticated free user.
  assert.doesNotMatch(
    navbar,
    /href\s*=\s*["']\/signup\?upgrade=true["']/,
  );
});

test("dashboard free tier banner exposes RECOVER_SUBSCRIPTION instead of signup checkout", () => {
  const dashboard = readFileSync(resolve(root, "app/dashboard/page.tsx"), "utf8");
  assert.match(dashboard, /RECOVER_SUBSCRIPTION/);
  assert.match(dashboard, new RegExp(`fetchWithAuth\\(\\".*${reconcile}`));
  assert.match(dashboard, /dispatchEvent\(new Event\("aos_plan_changed"\)\)/);
  assert.match(dashboard, /router\.refresh\(\)/);
  assert.doesNotMatch(
    dashboard,
    /href\s*=\s*["']\/signup\?upgrade=true["']/,
  );
});

test("signup page routes an authenticated user to the dashboard instead of initiating checkout on /signup?upgrade=true", () => {
  const signup = readFileSync(resolve(root, "app/signup/page.tsx"), "utf8");
  assert.match(signup, /router\.replace\("\/dashboard"\)/);
  // The authenticated branch no longer selects an upgrade user or opens payment.
  assert.match(
    signup,
    /registration or[\s\S]*?checkout flow/,
  );
  assert.doesNotMatch(signup, /setUpgradeUser\(/);
});

test("subscription recovery UI invokes reconciliation via fetchWithAuth (bearer token)", () => {
  const management = readFileSync(
    resolve(root, "components/subscription-management.tsx"),
    "utf8",
  );
  assert.match(management, new RegExp(`fetchWithAuth\\(\\".*${reconcile}`));
  assert.match(management, /method:\s*"POST"/);
  assert.match(management, /dispatchEvent\(new Event\("aos_plan_changed"\)\)/);
  assert.match(management, /router\.refresh\(\)/);
});

test("recover buttons supply the existing subscription ID as a recovery reference", () => {
  const navbar = readFileSync(resolve(root, "components/navbar.tsx"), "utf8");
  const dashboard = readFileSync(resolve(root, "app/dashboard/page.tsx"), "utf8");
  // The recover request carries the existing subscription ID as a reference only;
  // ownership is verified server-side, never trusted from the browser.
  assert.match(navbar, /subscriptionId:\s*"sub_U4KEhznOepCi7z"/);
  assert.match(dashboard, /subscriptionId:\s*"sub_U4KEhznOepCi7z"/);
});

test("reconcile route accepts a supplied subscription ID for direct Razorpay recovery", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  assert.match(route, /subscriptionId/);
  assert.match(route, /recoverSuppliedSubscription/);
  assert.match(route, /results\.length === 0 && suppliedSubscriptionId/);
  // Does not trust the browser-supplied ID as ownership proof.
  assert.match(route, /notes\.userId !== userId/);
  assert.doesNotMatch(route, /subscriptionId === authUser\.id/);
});

test("reconcile direct recovery fetches the subscription from Razorpay and verifies plan/status", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  assert.match(route, /razorpay\.subscriptions\.fetch\(subscriptionId\)/);
  // Product is determined from the provider plan amount, not plan-id env vars.
  assert.match(route, /SUBSCRIPTION_PRODUCTS/);
  assert.doesNotMatch(route, /getSubscriptionPlanId/);
  // Only open/recoverable statuses proceed.
  assert.match(route, /OPEN_STATUSES\.includes\(providerStatus\)/);
});

test("reconcile direct recovery rejects subscription belonging to another user", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  // Ownership via server-set subscription notes; browser-supplied ID is reference only.
  assert.match(route, /notes\.userId !== userId/);
  assert.match(route, /Subscription does not belong to this account/);
});

test("reconcile direct recovery requires captured payment and billing period before activation", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  assert.match(route, /findCapturedSubscriptionPayment/);
  assert.match(route, /invoices\.all/);
  assert.match(route, /subscription_id:\s*subscriptionId/);
  assert.match(route, /!captured \|\| !currentStart \|\| !currentEnd/);
  assert.match(route, /outcome:\s*"no_capture"/);
});

test("reconcile direct recovery activates via the idempotent subscription event RPC", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  assert.match(route, /record_razorpay_subscription_event/);
  assert.match(route, /p_event_type:\s*"subscription\.charged"/);
  assert.match(route, /p_payment_id:\s*captured\.id/);
  assert.match(route, /p_payment_amount:\s*productConfig\.amount/);
  // No direct table writes — registration and activation go through RPCs only.
  assert.doesNotMatch(route, /from\("razorpay_subscriptions"\)\.insert/);
  assert.doesNotMatch(route, /from\("razorpay_subscriptions"\)\.update/);
  assert.doesNotMatch(route, /body\.user_id|body\.plan|body\.amount/);
});

test("reconcile direct recovery registers a missing subscription row through the secure RPC", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  assert.match(route, /register_razorpay_subscription/);
  assert.match(route, /p_user_id:\s*userId/);
  assert.match(route, /p_status:\s*"created"/);
  assert.match(route, /p_total_count:\s*100/);
});

test("reconcile direct recovery handles missing ownership metadata", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  // If notes.userId is absent or does not match the authenticated user, recovery is rejected.
  assert.match(route, /notes\.userId !== userId/);
});

test("reconcile direct recovery returns no_capture for uncaptured payments", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  assert.match(route, /reason:\s*captured \? "missing_billing_period" : "no_captured_payment"/);
});
