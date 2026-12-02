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

test("recovery button sends only a non-empty candidate payment ID", () => {
  const component = readFileSync(
    resolve(root, "components/recover-subscription-button.tsx"),
    "utf8",
  );
  const signup = readFileSync(resolve(root, "app/signup/page.tsx"), "utf8");
  const navbar = readFileSync(resolve(root, "components/navbar.tsx"), "utf8");
  const dashboard = readFileSync(resolve(root, "app/dashboard/page.tsx"), "utf8");
  assert.match(component, /value=\{candidatePaymentId\}/);
  assert.match(component, /if \(paymentId\) requestBody\.candidatePaymentId = paymentId/);
  assert.match(component, /body:\s*JSON\.stringify\(requestBody\)/);
  assert.match(component, /fetchWithAuth\("\/api\/payments\/subscriptions\/reconcile"/);
  assert.match(component, /const requestBody: \{ candidatePaymentId\?: string \} = \{\}/);
  assert.doesNotMatch(signup, /\b(?:sub|pay)_[A-Za-z0-9]+\b/);
  assert.doesNotMatch(navbar, /\b(?:sub|pay)_[A-Za-z0-9]+\b/);
  assert.doesNotMatch(dashboard, /\b(?:sub|pay)_[A-Za-z0-9]+\b/);
  assert.match(dashboard, /body:\s*JSON\.stringify\(\{\}\)/);
});

test("candidate reconciliation derives the subscription ID from the fetched payment", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  assert.match(route, /verifyCandidateSubscriptionRecovery/);
  assert.match(route, /fetchProviderPayment: \(paymentId\) => razorpay\.payments\.fetch\(paymentId\)/);
  assert.match(route, /fetchProviderSubscription: \(subscriptionId\) =>/);
  assert.match(route, /fetchProviderPlan: \(planId\) => razorpay\.plans\.fetch\(planId\)/);
  assert.match(route, /candidatePaymentId/);
  assert.doesNotMatch(route, /requestBody\.subscriptionId/);
});

test("candidate recovery verifies ownership, configured plan, active status, and billing period before RPC", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  const helper = readFileSync(resolve(root, "lib/razorpay-subscriptions.ts"), "utf8");
  assert.match(helper, /notes\.userId !== authenticatedUserId/);
  assert.match(helper, /storedSubscription\.user_id !== authenticatedUserId/);
  assert.match(helper, /providerSubscription\.status !== "active"/);
  assert.match(helper, /providerPlan\.id !== configuredPlanId/);
  assert.match(helper, /providerPlan\.item\.amount !== productConfig\.amount/);
  assert.match(helper, /providerPlan\.item\.currency !== productConfig\.currency/);
  assert.match(helper, /payment\.id !== candidatePaymentId/);
  assert.match(helper, /payment\.captured !== true/);
  assert.match(helper, /payment\.subscription_id !== providerSubscription\.id/);
  assert.match(helper, /payment\.amount !== productConfig\.amount/);
  assert.match(helper, /payment\.currency !== productConfig\.currency/);
  assert.match(helper, /Date\.parse\(currentEnd\) <= Date\.parse\(currentStart\)/);
  const verifiedAt = route.indexOf("const verified = await verifyCandidateSubscriptionRecovery");
  const activationAt = route.indexOf('admin.rpc("record_razorpay_subscription_event"', verifiedAt);
  assert.ok(verifiedAt >= 0 && activationAt > verifiedAt);
});

test("empty candidate keeps the authenticated user's invoice and payment-list recovery path", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  assert.match(route, /if \(candidatePaymentId\)/);
  assert.match(route, /\.eq\("user_id", authUser\.id\)/);
  assert.match(route, /razorpay\.invoices\.all/);
  assert.match(route, /razorpay\.payments\.all/);
  assert.match(route, /if \(!captured \|\| !currentEnd\)/);
});

test("candidate recovery activates through the existing registration and idempotent event RPCs", () => {
  const route = readFileSync(resolve(root, "app/api/payments/subscriptions/reconcile/route.ts"), "utf8");
  assert.match(route, /record_razorpay_subscription_event/);
  assert.match(route, /p_event_type:\s*"subscription\.charged"/);
  assert.match(route, /p_payment_id:\s*verified\.paymentId/);
  assert.match(route, /p_payment_amount:\s*product\.amount/);
  assert.match(route, /register_razorpay_subscription/);
  // No direct table writes — registration and activation go through RPCs only.
  assert.doesNotMatch(route, /from\("razorpay_subscriptions"\)\.insert/);
  assert.doesNotMatch(route, /from\("razorpay_subscriptions"\)\.update/);
  assert.doesNotMatch(route, /requestBody\.user_id|requestBody\.plan|requestBody\.amount/);
});
