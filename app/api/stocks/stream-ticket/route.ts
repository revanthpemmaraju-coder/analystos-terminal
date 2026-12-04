import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth";
import { issueStockStreamTicket } from "@/lib/stock-stream-ticket";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_SYMBOLS = 10;
const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 30_000;

function isSameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

function parseSymbols(value: unknown): string[] | null {
  if (typeof value !== "string") return null;
  const raw = value.split(",").map((symbol) => symbol.trim().toUpperCase());
  if (raw.length < 1 || raw.length > MAX_SYMBOLS) return null;
  const symbols = [...new Set(raw)];
  if (symbols.some((symbol) => !/^[A-Z0-9.^_-]{1,24}$/.test(symbol))) return null;
  return symbols;
}

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
  }

  const authUser = await getAuthenticatedUser(req);
  if (!authUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    const raw = await req.text();
    if (raw.length > 2048) return NextResponse.json({ error: "Request too large" }, { status: 413 });
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }
  const input = body as Record<string, unknown>;
  const symbols = parseSymbols(input.symbols);
  if (!symbols) return NextResponse.json({ error: "Invalid symbols" }, { status: 400 });

  const requestedInterval = Number(input.intervalMs ?? MIN_INTERVAL_MS);
  const intervalMs = Number.isFinite(requestedInterval)
    ? Math.min(Math.max(Math.floor(requestedInterval), MIN_INTERVAL_MS), MAX_INTERVAL_MS)
    : MIN_INTERVAL_MS;

  try {
    const ticket = issueStockStreamTicket(authUser.id, symbols, intervalMs);
    return NextResponse.json({ ticket, expiresInSeconds: 60 }, {
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    console.error("Stock stream ticket signing is not configured:", error);
    return NextResponse.json({ error: "Quote streaming is not configured" }, { status: 503 });
  }
}
