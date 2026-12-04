import { NextRequest } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { fetchQuoteRealtime } from "@/lib/market-data";
import { verifyStockStreamTicket, type StockStreamTicketClaims } from "@/lib/stock-stream-ticket";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_STREAM_MS = 4 * 60_000;
const MAX_TICKS = 24;

function isSameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return new Response("forbidden origin", { status: 403 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return new Response("quote streaming is not configured", { status: 503 });
  }

  const ticket = new URL(req.url).searchParams.get("ticket") || "";
  let claims: StockStreamTicketClaims | null;
  try {
    claims = verifyStockStreamTicket(ticket);
  } catch {
    return new Response("quote stream signing is not configured", { status: 503 });
  }
  if (!claims) {
    return new Response("valid, unexpired stream ticket required", { status: 401 });
  }

  // The database RPC atomically enforces one-time ticket use and a durable,
  // cross-instance limit of six stream starts per user per rolling minute.
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: allowed, error: claimError } = await admin.rpc(
    "consume_stock_stream_ticket",
    { p_user_id: claims.sub, p_nonce: claims.nonce },
  );
  if (claimError) {
    console.error("Stock stream ticket claim failed:", claimError.message);
    return new Response("quote streaming security is not ready", { status: 503 });
  }
  if (allowed !== true) {
    return new Response("stream ticket already used or rate limit exceeded", { status: 429 });
  }

  const symbols = claims.symbols;
  const intervalMs = claims.intervalMs;
  const encoder = new TextEncoder();
  let closeStream: (() => void) | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let inFlight = false;
      let ticks = 0;
      let intervalId: ReturnType<typeof setInterval> | undefined;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;

      const close = () => {
        if (closed) return;
        closed = true;
        if (intervalId) clearInterval(intervalId);
        if (timeoutId) clearTimeout(timeoutId);
        req.signal.removeEventListener("abort", close);
        void admin.rpc("release_stock_stream_ticket", {
          p_user_id: claims.sub,
          p_nonce: claims.nonce,
        }).then(({ error }) => {
          if (error) console.error("Stock stream lease release failed:", error.message);
        });
        try {
          controller.close();
        } catch {
          // The client may already have disconnected.
        }
      };

      closeStream = close;

      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          close();
        }
      };

      const tick = async () => {
        if (closed || inFlight || ticks >= MAX_TICKS) {
          if (ticks >= MAX_TICKS) close();
          return;
        }
        inFlight = true;
        ticks += 1;
        try {
          const now = new Date().toISOString();
          const quotes = await Promise.all(
            symbols.map(async (symbol) => {
              try {
                const quote = await fetchQuoteRealtime(symbol);
                return quote
                  ? { ok: true, quote, ts: now }
                  : { ok: false, symbol, ts: now };
              } catch {
                return { ok: false, symbol, ts: now };
              }
            }),
          );
          send("quotes", quotes);
        } finally {
          inFlight = false;
          if (ticks >= MAX_TICKS) close();
        }
      };

      send("ready", { symbols, intervalMs, maxStreamMs: MAX_STREAM_MS, ts: Date.now() });
      void tick();
      intervalId = setInterval(() => void tick(), intervalMs);
      timeoutId = setTimeout(close, MAX_STREAM_MS);
      req.signal.addEventListener("abort", close, { once: true });
      if (req.signal.aborted) close();
    },
    cancel() {
      closeStream?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-cache, no-transform, private",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "Referrer-Policy": "no-referrer",
    },
  });
}
