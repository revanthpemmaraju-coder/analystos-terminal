"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { fetchWithAuth } from "@/lib/supabase";

type ReconcileResult = {
  subscriptionId: string;
  outcome: "activated" | "already_paid" | "no_capture" | "mismatch" | "error";
  paidThrough?: string | null;
  reason?: string;
};

type RecoverSubscriptionButtonProps = {
  onRecovered?: () => void;
  className?: string;
};

export default function RecoverSubscriptionButton({
  onRecovered,
  className = "",
}: RecoverSubscriptionButtonProps) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [candidatePaymentId, setCandidatePaymentId] = useState("");

  const handleRecover = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const requestBody: { candidatePaymentId?: string } = {};
      const paymentId = candidatePaymentId.trim();
      if (paymentId) requestBody.candidatePaymentId = paymentId;

      const response = await fetchWithAuth("/api/payments/subscriptions/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });
      const data = (await response.json().catch(() => null)) as
        | { activated?: boolean; results?: ReconcileResult[]; error?: string }
        | null;

      if (response.status === 401) {
        throw new Error("Your session has expired. Please sign in again to re-sync your subscription.");
      }
      if (!response.ok) {
        throw new Error(data?.error || "Unable to re-sync subscription.");
      }

      const hasPaidAccess =
        Boolean(data?.activated) ||
        Boolean(data?.results?.some((r) => r.outcome === "activated" || r.outcome === "already_paid"));

      if (data?.activated) {
        setMessage("Access re-synced. Subscription is now active.");
      } else {
        const details = data?.results
          ?.map((r) => `${r.outcome}${r.reason ? `: ${r.reason}` : ""}`)
          .join("; ");
        setMessage(`Re-sync completed. ${details || "No pending subscription activated."}`);
      }

      if (hasPaidAccess) {
        window.dispatchEvent(new Event("aos_plan_changed"));
        onRecovered?.();
        router.refresh();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to re-sync subscription.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`flex flex-col items-end gap-1.5 ${className}`}>
      <label className="flex flex-col gap-1 text-left text-[10px] font-mono text-slate-400">
        <span>Payment ID (optional)</span>
        <input
          type="text"
          value={candidatePaymentId}
          onChange={(event) => setCandidatePaymentId(event.target.value)}
          placeholder="pay_..."
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-[11px] text-slate-200 placeholder:text-slate-600 disabled:opacity-50"
        />
      </label>
      <button
        type="button"
        disabled={busy}
        onClick={() => void handleRecover()}
        className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-300 transition-colors hover:bg-emerald-500/20 disabled:opacity-50"
      >
        {busy ? "Re-syncing..." : "Recover / re-sync access"}
      </button>
      {message && (
        <p role="status" className="text-[11px] font-sans text-emerald-300 text-right">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[11px] font-sans text-rose-300 text-right">
          {error}
        </p>
      )}
    </div>
  );
}
