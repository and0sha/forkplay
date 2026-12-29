"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, CheckCircle2, Clock, RefreshCw, XCircle } from "lucide-react";
import { api, type CheckoutSessionStatusResponse } from "@/lib/api";
import { HardwarePanel, LcdReadout } from "@/components/HardwarePrimitives";
import { useT } from "@/components/I18nProvider";
import { playKeyClick } from "@/lib/sfx";

interface StoredCheckoutMeta {
  slug?: string;
  kind?: "SUBSCRIPTION" | "DONATION";
  tierId?: string;
  amountUsdc?: string;
  curatorRefId?: string;
}

function CheckoutSuccessInner() {
  const searchParams = useSearchParams();
  const sessionId = searchParams.get("session_id")?.trim() || "";
  const { dict } = useT();

  const [session, setSession] = useState<CheckoutSessionStatusResponse | null>(null);
  const [finalized, setFinalized] = useState(false);
  const [loading, setLoading] = useState(Boolean(sessionId));
  const [pollingTimedOut, setPollingTimedOut] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const finalizedRef = useRef(false);

  const finalizeIfNeeded = useCallback(
    async (res: CheckoutSessionStatusResponse): Promise<boolean> => {
      if (res.consumed) {
        setFinalized(true);
        return true;
      }
      if (finalizedRef.current) return false;
      finalizedRef.current = true;

      let meta: StoredCheckoutMeta | null = null;
      try {
        const raw = window.sessionStorage.getItem(`forkplay_checkout_${res.externalPaymentId}`);
        if (raw) {
          meta = JSON.parse(raw) as StoredCheckoutMeta;
        }
      } catch {
        meta = null;
      }

      if (!meta || !res.projectSlug) {
        finalizedRef.current = false;
        return false;
      }

      try {
        if (res.kind === "SUBSCRIPTION" && meta.tierId) {
          await api.subscribe(res.projectSlug, {
            tierId: meta.tierId,
            paymentRail: "FIAT_ADAPTER",
            externalPaymentId: res.externalPaymentId,
            ...(meta.curatorRefId ? { curatorRefId: meta.curatorRefId } : {}),
          });
        } else if (res.kind === "DONATION" && meta.amountUsdc) {
          await api.donate(res.projectSlug, {
            paymentRail: "FIAT_ADAPTER",
            amountUsdc: meta.amountUsdc,
            externalPaymentId: res.externalPaymentId,
            ...(meta.curatorRefId ? { curatorRefId: meta.curatorRefId } : {}),
          });
        }
        try {
          window.sessionStorage.removeItem(`forkplay_checkout_${res.externalPaymentId}`);
        } catch {
          // Ignore storage errors
        }
        setFinalized(true);
        setSession((prev) => (prev ? { ...prev, consumed: true } : prev));
        return true;
      } catch (err) {
        finalizedRef.current = false;
        const latest = await api.getCheckoutSession(res.externalPaymentId).catch(() => null);
        if (latest?.consumed) {
          setSession(latest);
          setFinalized(true);
          return true;
        }
        setError(err instanceof Error ? err.message : dict.checkout.failedTitle);
        return false;
      }
    },
    [dict.checkout.failedTitle],
  );

  useEffect(() => {
    if (!sessionId) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    async function checkSession() {
      try {
        const res = await api.getCheckoutSession(sessionId);
        if (cancelled) return;
        setSession(res);
        setLoading(false);
        setError(null);

        if (res.status === "FAILED") {
          return;
        }

        if (res.status === "CONFIRMED") {
          const done = await finalizeIfNeeded(res);
          if (done || cancelled) return;
        }

        if (!res.consumed && attempts < 10) {
          attempts += 1;
          pollTimer = setTimeout(() => {
            void checkSession();
          }, 2000);
        } else if (!res.consumed) {
          setPollingTimedOut(true);
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : dict.checkout.failedTitle);
        setLoading(false);
      }
    }

    setPollingTimedOut(false);
    void checkSession();

    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [sessionId, refreshNonce, finalizeIfNeeded, dict.checkout.failedTitle]);

  const isFailed = session?.status === "FAILED" || Boolean(error);
  const isConfirmed = !isFailed && session?.status === "CONFIRMED";
  const statusBadge = isFailed
    ? dict.checkout.failedBadge
    : isConfirmed
      ? dict.checkout.confirmedBadge
      : dict.checkout.pendingBadge;
  const ledColor = isFailed ? "orange" : isConfirmed ? "green" : "yellow";

  const heading = !sessionId
    ? dict.checkout.missingSession
    : isFailed
      ? dict.checkout.failedTitle
      : isConfirmed
        ? dict.checkout.successTitle
        : dict.checkout.pendingTitle;

  const returnHref = session?.projectSlug
    ? `/projects/${encodeURIComponent(session.projectSlug)}`
    : "/";
  const returnLabel = session?.projectSlug ? dict.checkout.returnProject : dict.checkout.returnHome;

  return (
    <div className="mx-auto max-w-xl py-8">
      <HardwarePanel header={dict.checkout.sessionLabel} rivets>
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            {isFailed ? (
              <XCircle className="h-6 w-6 shrink-0 text-[#b81d35]" aria-hidden="true" />
            ) : isConfirmed ? (
              <CheckCircle2 className="h-6 w-6 shrink-0 text-[#0b6b49]" aria-hidden="true" />
            ) : (
              <Clock className="h-6 w-6 shrink-0 text-[#5c3d00]" aria-hidden="true" />
            )}
            <h1 className="text-2xl font-bold text-[#181a1d]">{heading}</h1>
          </div>

          <LcdReadout
            label={dict.checkout.statusLabel}
            value={loading ? dict.common.loading : statusBadge}
            sublabel={
              isConfirmed && !session?.consumed && !finalized
                ? dict.checkout.finalizing
                : sessionId
                  ? sessionId.slice(0, 16)
                  : undefined
            }
            ledColor={ledColor}
          />

          {error ? (
            <div
              role="alert"
              className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] px-4 py-3 text-xs font-medium text-[#841426]"
            >
              {error}
            </div>
          ) : null}

          {!isFailed && pollingTimedOut && !session?.consumed && !finalized ? (
            <div
              role="status"
              className="rounded-xl border border-[#c9a32a] bg-[#fff1b8] px-4 py-3 text-xs font-medium text-[#5c3d00]"
            >
              {dict.checkout.refreshHint}
            </div>
          ) : null}

          <div className="flex flex-wrap gap-3 pt-1">
            {sessionId && !isFailed && (!session?.consumed || pollingTimedOut) ? (
              <button
                type="button"
                onClick={() => {
                  playKeyClick();
                  setLoading(true);
                  setError(null);
                  setRefreshNonce((n) => n + 1);
                }}
                className="hw-btn-pill inline-flex min-h-10 items-center gap-2 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                {dict.common.refresh}
              </button>
            ) : null}
            <Link
              href={returnHref}
              onClick={playKeyClick}
              className="hw-btn-orange inline-flex min-h-10 items-center gap-2 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              {returnLabel}
            </Link>
          </div>
        </div>
      </HardwarePanel>
    </div>
  );
}

export default function CheckoutSuccessPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-xl py-8">
          <div className="hw-plate h-56 animate-pulse" />
        </div>
      }
    >
      <CheckoutSuccessInner />
    </Suspense>
  );
}
