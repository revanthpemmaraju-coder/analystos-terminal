/* eslint-disable */
"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { supabase, fetchWithAuth } from "@/lib/supabase";
import { LogOut, Shield, User, Wallet } from "lucide-react";

export default function Navbar() {
  const pathname = usePathname();
  const router = useRouter();
  const [user, setUser] = useState<any>(null);
  const [profile, setProfile] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [logoutError, setLogoutError] = useState("");
  const [recovering, setRecovering] = useState(false);
  const [recoverError, setRecoverError] = useState("");
  const [lang, setLang] = useState<string>("en");

  useEffect(() => {
    if (typeof window !== "undefined") {
      setLang(localStorage.getItem("aos_lang") || "en");
    }
  }, []);

  const handleLangChange = (newLang: string) => {
    setLang(newLang);
    if (typeof window !== "undefined") {
      localStorage.setItem("aos_lang", newLang);
      window.dispatchEvent(new Event("aos_lang_changed"));
    }
  };

  useEffect(() => {
    async function fetchSession() {
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.user) {
        setUser(session.user);
        
        const { data: effectivePlan, error } = await supabase.rpc(
          "get_effective_user_plan",
        );
        if (error) console.error("Unable to load subscription plan:", error.message);
        setProfile({
          plan: typeof effectivePlan === "string" ? effectivePlan : "free",
          name: session.user.user_metadata?.full_name || ""
        });
      }
      setLoading(false);
    }

    fetchSession();

    // Listen for auth state revisions
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (event, session) => {
        if (session?.user) {
          setUser(session.user);
          const { data: effectivePlan, error } = await supabase.rpc(
            "get_effective_user_plan",
          );
          if (error) console.error("Unable to load subscription plan:", error.message);
          setProfile({
            plan: typeof effectivePlan === "string" ? effectivePlan : "free",
            name: session.user.user_metadata?.full_name || ""
          });
        } else {
          setUser(null);
          setProfile(null);
        }
      }
    );

    const handlePlanChanged = () => {
      void fetchSession();
    };
    window.addEventListener("aos_plan_changed", handlePlanChanged);

    return () => {
      subscription.unsubscribe();
      window.removeEventListener("aos_plan_changed", handlePlanChanged);
    };
  }, []);

  // Recover an existing Razorpay subscription for the already authenticated
  // user. The browser supplies only its session; ownership, plan, amount, and
  // the captured payment are all verified server-side by the recovery endpoint.
  const recoverSubscription = async () => {
    if (recovering) return;
    setRecovering(true);
    setRecoverError("");
    try {
      const response = await fetchWithAuth("/api/payments/subscriptions/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscriptionId: "sub_U4KEhznOepCi7z" }),
      });
      const data = (await response.json().catch(() => null)) as
        | { activated?: boolean; results?: Array<{ outcome: string }>; error?: string }
        | null;
      if (response.status === 401) {
        throw new Error(
          "Your session has expired. Please sign in again to re-sync your subscription.",
        );
      }
      if (!response.ok) {
        throw new Error(data?.error || "Unable to recover subscription.");
      }
      const activated =
        Boolean(data?.activated) ||
        Boolean(
          data?.results?.some(
            (r) => r.outcome === "activated" || r.outcome === "already_paid",
          ),
        );
      if (activated) {
        window.dispatchEvent(new Event("aos_plan_changed"));
        await router.refresh();
      } else {
        setRecoverError(
          "No recoverable subscription was found on this account. Please contact support if you believe this is in error.",
        );
      }
    } catch (cause) {
      setRecoverError(
        cause instanceof Error ? cause.message : "Unable to recover subscription.",
      );
    } finally {
      setRecovering(false);
    }
  };

  const handleLogout = async () => {
    setLogoutError("");
    let remoteSignOutFailed = false;
    try {
      const { error } = await supabase.auth.signOut();
      remoteSignOutFailed = !!error;
    } catch {
      remoteSignOutFailed = true;
    }

    if (remoteSignOutFailed) {
      try {
        const { error: localSignOutError } = await supabase.auth.signOut({ scope: "local" });
        if (localSignOutError) {
          setLogoutError("Unable to clear this session. Please retry.");
          return;
        }
      } catch {
        setLogoutError("Unable to clear this session. Please retry.");
        return;
      }
      setLogoutError("Signed out on this device; other sessions could not be revoked.");
    }
    setUser(null);
    setProfile(null);
    router.replace("/login");
  };

  const navLinks = [
    { label: "Dashboard", href: "/dashboard" },
    { label: "AI Analyst", href: "/analyst" },
    { label: "Forex AI", href: "/forex" },
    { label: "Analyst Feed", href: "/feed" },
    { label: "DCF Sandbox", href: "/dcf" },
    { label: "Paper Trading", href: "/portfolio" },
    { label: "Flows", href: "/flow" }
  ];

  return (
    <nav className="w-full bg-[#0b0f19] border-b border-[#00f0ff]/12 px-6 py-3.5 flex items-center justify-between font-mono z-40">
      <div className="flex items-center space-x-8">
        <Link href="/" className="text-lg font-bold tracking-tight text-white flex items-center space-x-1.5">
          <span>AnalystOS</span>
          <span className="pulse-blue"></span>
        </Link>
        
        <div className="hidden md:flex items-center space-x-6 text-sm">
          {navLinks.map((link) => {
            const isActive = pathname === link.href;
            return (
              <Link
                key={link.href}
                href={link.href}
                className={`transition-colors hover:text-[#00f0ff] ${
                  isActive ? "text-[#00f0ff] font-bold" : "text-slate-400"
                }`}
              >
                [{link.label.toUpperCase()}]
              </Link>
            );
          })}
        </div>
      </div>

      <div className="flex items-center space-x-4">
        {logoutError && (
          <span role="alert" className="text-[10px] text-[#ff3860]">
            {logoutError}
          </span>
        )}
        {/* Language Selector Dropdown */}
        <div className="relative flex items-center">
          <span className="text-slate-500 text-[8px] mr-1.5 font-bold font-mono">LANG:</span>
          <select
            value={lang}
            onChange={(e) => handleLangChange(e.target.value)}
            className="bg-[#05070a] border border-white/10 hover:border-[#00f0ff]/40 px-2 py-1 rounded text-[9px] text-[#00f0ff] font-mono font-bold outline-none focus:border-[#00f0ff] uppercase cursor-pointer transition-colors"
          >
            <option value="en">EN</option>
            <option value="ja">JA</option>
            <option value="zh">ZH</option>
            <option value="hi">HI</option>
            <option value="es">ES</option>
            <option value="fr">FR</option>
            <option value="de">DE</option>
            <option value="ar">AR</option>
          </select>
        </div>
        {loading ? (
          <span className="text-xs text-slate-500">CONNECTING_SECURE_NODE...</span>
        ) : user ? (
          <div className="flex items-center space-x-3 text-xs">
            <div className="hidden lg:flex flex-col text-right">
              <span className="text-slate-300 font-medium">{profile?.name || user.email}</span>
              <span className="text-[#00e676] font-bold uppercase tracking-wider text-[10px]">
                Plan: {profile?.plan || "free"}
              </span>
            </div>
            
            <div className="flex items-center bg-[#05070a] border border-[#00f0ff]/15 px-2.5 py-1.5 rounded-md space-x-2">
              <Shield className="w-3.5 h-3.5 text-[#00f0ff]" />
              <span className="text-slate-400 font-bold uppercase text-[10px]">
                {profile?.plan || "FREE"}
              </span>
            </div>

            {profile?.plan === "free" && (
              <>
                <button
                  type="button"
                  disabled={recovering}
                  onClick={() => void recoverSubscription()}
                  className="rounded border border-emerald-900 px-3 py-2 text-xs text-emerald-300 disabled:opacity-50"
                >
                  {recovering ? "Recovering..." : "RECOVER SUBSCRIPTION"}
                </button>
                {recoverError && (
                  <span role="alert" className="text-[10px] text-[#ff3860]">
                    {recoverError}
                  </span>
                )}
              </>
            )}

            <button
              onClick={handleLogout}
              className="text-slate-400 hover:text-[#ff3860] transition-colors p-1.5 rounded hover:bg-red-500/10 border border-transparent hover:border-[#ff3860]/20"
              title="Disconnect Session"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        ) : (
          <div className="flex items-center space-x-3 text-xs">
            <Link href="/login" className="text-slate-400 hover:text-white transition-colors">
              [LOG_IN]
            </Link>
            <Link
              href="/signup"
              className="bg-[#00f0ff] hover:bg-[#00f0ff]/80 text-[#05070a] font-bold px-3 py-1.5 rounded transition-colors"
            >
              [SIGN_UP]
            </Link>
          </div>
        )}
      </div>
    </nav>
  );
}
