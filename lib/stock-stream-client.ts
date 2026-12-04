import { fetchWithAuth } from "@/lib/supabase";

type AuthenticatedStockStreamOptions = {
  symbols: string;
  intervalMs?: number;
  onQuotes: (event: MessageEvent) => void;
  onReady?: () => void;
  onStatus?: (status: "connecting" | "live" | "offline") => void;
};

const RENEW_AFTER_MS = 3 * 60_000;
const RETRY_AFTER_MS = 5_000;

export function startAuthenticatedStockStream(options: AuthenticatedStockStreamOptions): () => void {
  let stopped = false;
  let connecting = false;
  let current: EventSource | null = null;
  let renewalTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    if (renewalTimer) clearTimeout(renewalTimer);
    if (retryTimer) clearTimeout(retryTimer);
    renewalTimer = undefined;
    retryTimer = undefined;
  };

  const scheduleRetry = () => {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void connect();
    }, RETRY_AFTER_MS);
  };

  const connect = async () => {
    if (stopped || connecting) return;
    connecting = true;
    options.onStatus?.("connecting");
    try {
      const response = await fetchWithAuth("/api/stocks/stream-ticket", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbols: options.symbols,
          intervalMs: options.intervalMs ?? 10_000,
        }),
      });
      if (!response.ok) throw new Error("Authenticated quote stream unavailable");
      const result = await response.json();
      if (stopped || typeof result.ticket !== "string") return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;

      const next = new EventSource(
        `/api/stocks/stream?ticket=${encodeURIComponent(result.ticket)}`,
      );
      next.addEventListener("ready", () => {
        if (stopped || current !== next) return;
        options.onReady?.();
        options.onStatus?.("live");
      });
      next.addEventListener("quotes", (event) => {
        if (!stopped && current === next) options.onQuotes(event as MessageEvent);
      });
      next.onerror = () => {
        if (stopped || current !== next) return;
        next.close();
        current = null;
        options.onStatus?.("offline");
        scheduleRetry();
      };

      const previous = current;
      current = next;
      previous?.close();
      if (renewalTimer) clearTimeout(renewalTimer);
      renewalTimer = setTimeout(() => {
        renewalTimer = undefined;
        void connect();
      }, RENEW_AFTER_MS);
    } catch {
      if (!stopped) {
        options.onStatus?.("offline");
        scheduleRetry();
      }
    } finally {
      connecting = false;
    }
  };

  void connect();

  return () => {
    stopped = true;
    clearTimers();
    current?.close();
    current = null;
  };
}
