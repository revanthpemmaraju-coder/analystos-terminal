import { NextRequest } from "next/server";
import { fetchQuoteRealtime } from "@/lib/market-data";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// This endpoint is intentionally public because native EventSource cannot attach
// Supabase bearer headers. Keep provider usage bounded until ticket-based auth
// or a shared rate-limit store is introduced.
const MAX_SYMBOLS = 10;
const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 30_000;
const MAX_STREAM_MS = 4 * 60_000;
const MAX_TICKS = 24;

function parseSymbols(param: string | null): string[] {
  if (!param) return [];
  return Array.from(
    new Set(
      param
        .split(",")
        .map((symbol) => symbol.trim().toUpperCase())
        .filter((symbol) => /^[A-Z0-9.^_-]{1,24}$/.test(symbol)),
    ),
  ).slice(0, MAX_SYMBOLS);
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const symbols = parseSymbols(searchParams.get("symbols"));
  const intervalMsRaw = Number(searchParams.get("intervalMs") || MIN_INTERVAL_MS);
  const intervalMs = Number.isFinite(intervalMsRaw)
    ? Math.min(Math.max(intervalMsRaw, MIN_INTERVAL_MS), MAX_INTERVAL_MS)
    : MIN_INTERVAL_MS;

  if (symbols.length === 0) {
    return new Response("valid symbols required", { status: 400 });
  }

  // Reject cross-origin browser requests. Same-origin EventSource requests
  // remain compatible; non-browser clients without an Origin are still bounded.
  const origin = req.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).host !== new URL(req.url).host) {
        return new Response("forbidden origin", { status: 403 });
      }
    } catch {
      return new Response("invalid origin", { status: 403 });
    }
  }

  const encoder = new TextEncoder();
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
        try {
          controller.close();
        } catch {
          // The client may already have disconnected.
        }
      };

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
      // Stream cancellation is also handled through the request abort signal.
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
