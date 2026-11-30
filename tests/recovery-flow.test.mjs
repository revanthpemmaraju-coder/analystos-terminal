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
