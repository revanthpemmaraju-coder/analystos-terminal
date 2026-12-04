import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { fetchWithAccessToken, getBearerToken } from "../lib/auth-utils.ts";
import {
  getAuthErrorMessage,
  validateLoginInput,
  validateSignupInput,
} from "../lib/auth-errors.ts";
import { getLimit } from "../lib/entitlements.ts";
import { issueStockStreamTicket, verifyStockStreamTicket } from "../lib/stock-stream-ticket.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("stock stream tickets are signed, short-lived, and tamper-resistant", () => {
  const originalSecret = process.env.STOCK_STREAM_TICKET_SECRET;
  process.env.STOCK_STREAM_TICKET_SECRET = "unit-test-stock-stream-secret-with-sufficient-length";
  try {
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);
    const ticket = issueStockStreamTicket(
      "123e4567-e89b-42d3-a456-426614174000",
      ["AAPL", "MSFT"],
      10_000,
      now,
    );
    const claims = verifyStockStreamTicket(ticket, now + 1_000);
    assert.equal(claims?.sub, "123e4567-e89b-42d3-a456-426614174000");
    assert.deepEqual(claims?.symbols, ["AAPL", "MSFT"]);
    assert.equal(claims?.intervalMs, 10_000);
    assert.equal(verifyStockStreamTicket(ticket, now + 61_000), null);
    assert.equal(
      verifyStockStreamTicket(`${ticket.split(".")[0]}.YmFk`, now + 1_000),
      null,
    );
  } finally {
    if (originalSecret === undefined) delete process.env.STOCK_STREAM_TICKET_SECRET;
    else process.env.STOCK_STREAM_TICKET_SECRET = originalSecret;
  }
});


test("Supabase public config is resolved lazily by the shared client", async () => {
  const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  try {
    const { getSupabasePublicConfig } = await import("../lib/supabase-config.ts?no-runtime-config");
    assert.throws(getSupabasePublicConfig, /Supabase public credentials are missing/);
    const supabase = readFileSync(resolve(root, "lib/supabase.ts"), "utf8");
    assert.match(supabase, /export function getSupabaseClient\(\)/);
    assert.match(supabase, /client = createClient\(/);
    assert.doesNotMatch(supabase, /(?:const|let)\s+supabase\s*=\s*createClient\(/);
  } finally {
    if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
    if (originalAnonKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = originalAnonKey;
  }
});

test("bearer parsing rejects absent, malformed, and empty credentials", () => {
  assert.equal(getBearerToken(null), null);
  assert.equal(getBearerToken(""), null);
  assert.equal(getBearerToken("Basic token"), null);
  assert.equal(getBearerToken("Bearer   "), null);
  assert.equal(getBearerToken("bEaReR valid-token"), "valid-token");
});

test("authenticated fetch forwards the current token and preserves request headers", async () => {
  let captured;
  const fetcher = async (_input, init) => {
    captured = init;
    return new Response(null, { status: 204 });
  };

  await fetchWithAccessToken(
    "/api/private",
    { headers: { "Content-Type": "application/json", Authorization: "Bearer stale-token" } },
    "current-token",
    fetcher,
    "https://analystos.example/dashboard",
  );

  assert.equal(captured.headers.get("authorization"), "Bearer current-token");
  assert.equal(captured.headers.get("content-type"), "application/json");
});

test("authenticated fetch removes caller-supplied credentials when no session exists", async () => {
  let captured;
  const fetcher = async (_input, init) => {
    captured = init;
    return new Response(null, { status: 204 });
  };

  await fetchWithAccessToken(
    "/api/private",
    { headers: { Authorization: "Bearer forged-token" } },
    undefined,
    fetcher,
    "https://analystos.example/",
  );

  assert.equal(captured.headers.has("authorization"), false);
});

test("authenticated fetch never sends credentials to a different origin", async () => {
  let fetched = false;
  const fetcher = async () => {
    fetched = true;
    return new Response(null);
  };

  await assert.rejects(
    fetchWithAccessToken(
      "https://attacker.example/collect",
      {},
      "current-token",
      fetcher,
      "https://analystos.example/",
    ),
    /current origin/,
  );
  assert.equal(fetched, false);
});

test("signup and login validation require valid credentials", () => {
  assert.equal(validateSignupInput("", "person@example.com", "long-enough"), "All fields are required.");
  assert.equal(validateSignupInput("Analyst", "not-an-email", "long-enough"), "Enter a valid email address.");
  assert.equal(validateSignupInput("Analyst", "person@example.com", "short"), "Password must be at least 8 characters.");
  assert.equal(validateSignupInput("Analyst", " person@example.com ", "long-enough"), null);
  assert.equal(validateLoginInput("", "secret"), "Email and password are required.");
  assert.equal(validateLoginInput("person@example.com", "secret"), null);
});

test("auth provider errors produce actionable, non-secret messages", () => {
  assert.match(getAuthErrorMessage({ code: "invalid_credentials" }, "login"), /incorrect/);
  assert.match(getAuthErrorMessage({ code: "email_not_confirmed" }, "login"), /Confirm your email/);
  assert.match(getAuthErrorMessage({ code: "user_already_exists" }, "signup"), /already exists/);
  assert.match(getAuthErrorMessage({ code: "over_email_send_rate_limit" }, "signup"), /Too many/);
  assert.match(getAuthErrorMessage(new TypeError("Failed to fetch"), "login"), /connection/);
  assert.match(
    getAuthErrorMessage(new Error("Checkout was closed before payment confirmation."), "signup"),
    /Checkout was closed/,
  );
});

test("AI question limits match the database quota behavior", () => {
  assert.equal(getLimit("free", "ai_questions"), 5);
  assert.equal(getLimit("pro", "ai_questions"), 100);
  assert.equal(getLimit("analyst", "ai_questions"), 500);
});

test("signup and login require a real Supabase session before redirecting", () => {
  const signup = readFileSync(resolve(root, "app/signup/page.tsx"), "utf8");
  const login = readFileSync(resolve(root, "app/login/page.tsx"), "utf8");
  assert.match(signup, /supabase\.auth\.signUp/);
  assert.match(signup, /if \(!data\.session\)/);
  assert.match(signup, /emailRedirectTo:/);
  assert.doesNotMatch(signup, /\.from\(["']profiles["']\)\s*\.upsert/);
  assert.match(login, /supabase\.auth\.signInWithPassword/);
  assert.match(login, /if \(!data\.session\?\.user\)/);
});

test("all protected API routes reject requests without a verified user", () => {
  const routes = [
    "app/api/ai/route.ts",
    "app/api/stocks/ai/route.ts",
    "app/api/feed/generate/route.ts",
    "app/api/payments/route.ts",
    "app/api/payments/subscriptions/verify/route.ts",
    "app/api/payments/subscriptions/manage/route.ts",
  ];

  for (const path of routes) {
    const source = readFileSync(resolve(root, path), "utf8");
    assert.match(source, /getAuthenticatedUser\(req\)/, `${path} must verify the bearer token`);
    assert.match(
      source,
      /if\s*\(!authUser\)\s*(?:\{\s*)?return errorResponse\("Unauthorized", 401\)/,
      `${path} must reject an unauthenticated request`,
    );
  }
});

test("feed and payment writes derive ownership from the verified session", () => {
  const feedRoute = readFileSync(resolve(root, "app/api/feed/generate/route.ts"), "utf8");
  const paymentRoute = readFileSync(resolve(root, "app/api/payments/route.ts"), "utf8");
  assert.match(feedRoute, /const userId = authUser\.id/);
  assert.doesNotMatch(feedRoute, /body\.userId/);
  assert.match(paymentRoute, /notes:\s*\{\s*userId:\s*authUser\.id,[\s\S]*product/);
  assert.doesNotMatch(paymentRoute, /body\.userId/);
});

test("paid plan activation depends on a verified payment webhook", () => {
  const signup = readFileSync(resolve(root, "app/signup/page.tsx"), "utf8");
  const webhook = readFileSync(resolve(root, "app/api/payments/webhook/route.ts"), "utf8");
  const webhookSecurity = readFileSync(resolve(root, "lib/razorpay-payments.ts"), "utf8");
  assert.match(signup, /fetchWithAuth\(["']\/api\/payments["']/);
  assert.match(webhook, /verifyRazorpaySignature/);
  assert.match(webhookSecurity, /timingSafeEqual/);
  assert.match(webhook, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(webhook, /RAZORPAY_WEBHOOK_SECRET/);
  assert.doesNotMatch(webhook, /webhookSecret\s*===\s*["']/);
  assert.doesNotMatch(webhook, /NEXT_PUBLIC_SUPABASE_ANON_KEY/);
});

test("the retired profile migration cannot recreate duplicate entitlement state", () => {
  const migration = readFileSync(resolve(root, "supabase/migrations/20261010_auth_profile_security.sql"), "utf8");
  assert.match(migration, /RETIRED/);
  assert.doesNotMatch(migration, /^\s*CREATE\s+(?:TABLE|OR REPLACE FUNCTION)/im);
});

test("waitlist failures are explicit and cannot produce simulated success", () => {
  const route = readFileSync(resolve(root, "app/api/waitlist/route.ts"), "utf8");
  const page = readFileSync(resolve(root, "app/page.tsx"), "utf8");
  assert.match(route, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.doesNotMatch(route, /simulat|fallbackPosition|Math\.random/i);
  assert.match(route, /status:\s*503/);
  assert.match(page, /if \(!res\.ok\) \{\s*setWaitlistError\(errorMessage\);\s*return;/);
  assert.match(page, /catch \{\s*setWaitlistError\(/);
  assert.doesNotMatch(page, /waitlistPosition \|\| 248/);
});

test("subscription checks use the server-derived effective entitlement", () => {
  const auth = readFileSync(resolve(root, "lib/auth.ts"), "utf8");
  const navbar = readFileSync(resolve(root, "components/navbar.tsx"), "utf8");
  assert.match(auth, /\.rpc\(\s*'get_effective_user_plan'/);
  assert.doesNotMatch(auth, /\.from\('profiles'\)/);
  assert.match(navbar, /\.rpc\(\s*"get_effective_user_plan"/);
  assert.match(navbar, /user_metadata\?\.full_name/);
});

test("the AI quota RPC remains atomic and enforces plan-specific daily limits", () => {
  const migration = readFileSync(
    resolve(root, "supabase/migrations/20261104_razorpay_payment_idempotency.sql"),
    "utf8",
  );
  assert.match(migration, /FOR UPDATE/);
  assert.match(migration, /WHEN 'pro' THEN 100/);
  assert.match(migration, /WHEN 'analyst' THEN 500/);
  assert.match(migration, /ELSE 5/);
  assert.match(migration, /used_today >= daily_limit/);
  assert.match(migration, /questions_used = au\.questions_used \+ 1/);
  assert.match(migration, /CREATE TABLE public\.ai_usage/);
  assert.match(migration, /subscription_function_acl_cleanup/);
  assert.match(migration, /Unexpected direct EXECUTE grant remains/);
  assert.match(migration, /has_any_column_privilege\('service_role', usage_oid, 'REFERENCES'\)/);
});


test("quote streams require authenticated one-time tickets and durable global rate limiting", () => {
  const ticketRoute = readFileSync(resolve(root, "app/api/stocks/stream-ticket/route.ts"), "utf8");
  const route = readFileSync(resolve(root, "app/api/stocks/stream/route.ts"), "utf8");
  const ticketLib = readFileSync(resolve(root, "lib/stock-stream-ticket.ts"), "utf8");
  const migration = readFileSync(resolve(root, "supabase/migrations/20261204_stock_stream_security.sql"), "utf8");
  const chart = readFileSync(resolve(root, "components/live-stock-chart.tsx"), "utf8");
  const stockPage = readFileSync(resolve(root, "app/stocks/[ticker]/page.tsx"), "utf8");
  const client = readFileSync(resolve(root, "lib/stock-stream-client.ts"), "utf8");

  assert.match(ticketRoute, /getAuthenticatedUser\(req\)/);
  assert.match(ticketRoute, /if \(!authUser\)/);
  assert.match(ticketRoute, /MAX_SYMBOLS = 10/);
  assert.match(ticketRoute, /issueStockStreamTicket\(authUser\.id/);
  assert.match(ticketRoute, /Cache-Control.*no-store/);
  assert.match(ticketLib, /createHmac\("sha256"/);
  assert.match(ticketLib, /timingSafeEqual/);
  assert.match(ticketLib, /randomUUID\(\)/);
  assert.match(ticketLib, /exp: Math\.floor\(now \/ 1000\) \+ 60/);
  assert.match(ticketLib, /claims\.exp <= Math\.floor\(now \/ 1000\)/);

  assert.match(route, /verifyStockStreamTicket\(ticket\)/);
  assert.match(route, /consume_stock_stream_ticket/);
  assert.match(route, /allowed !== true/);
  assert.match(route, /MAX_STREAM_MS = 4 \* 60_000/);
  assert.match(route, /MAX_TICKS = 24/);
  assert.match(route, /if \(closed \|\| inFlight \|\| ticks >= MAX_TICKS\)/);
  assert.match(route, /req\.signal\.addEventListener\("abort", close/);
  assert.doesNotMatch(route, /searchParams\.get\("symbols"\)/);

  assert.match(migration, /stock_stream_ticket_claims/);
  assert.match(migration, /stock_stream_rate_limits/);
  assert.match(migration, /on conflict \(nonce\) do nothing/i);
  assert.match(migration, /request_count \+ 1/);
  assert.match(migration, /v_count > 6/);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /v_active_count > 2/);
  assert.match(migration, /expires_at > v_now/);
  assert.match(migration, /create or replace function public\.release_stock_stream_ticket/);
  assert.match(route, /release_stock_stream_ticket/);
  assert.match(migration, /grant execute on function public\.consume_stock_stream_ticket\(uuid, uuid\) to service_role/i);
  assert.match(migration, /revoke all on function public\.consume_stock_stream_ticket\(uuid, uuid\) from public, anon, authenticated/i);

  assert.match(client, /fetchWithAuth\("\/api\/stocks\/stream-ticket"/);
  assert.match(client, /new EventSource/);
  assert.match(client, /RENEW_AFTER_MS = 3 \* 60_000/);
  assert.match(client, /RETRY_AFTER_MS = 5_000/);
  assert.match(client, /previous\?\.close\(\)/);
  assert.match(chart, /startAuthenticatedStockStream/);
  assert.match(stockPage, /startAuthenticatedStockStream/);
});

test("stock detail does not invent zero fundamentals and uses quote currency", () => {
  const page = readFileSync(resolve(root, "app/stocks/[ticker]/page.tsx"), "utf8");
  assert.doesNotMatch(page, /stock\.(?:pe|pb|evEbitda|roe|debtEquity) \|\| 0/);
  assert.match(page, /Verified fundamentals data not connected/);
  assert.match(page, /liveQuote\?\.currency \|\| stock\.currency/);
  assert.match(page, /stock\.currency/);
});
