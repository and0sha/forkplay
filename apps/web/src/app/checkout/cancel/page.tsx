"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { ArrowLeft, XCircle } from "lucide-react";
import { HardwarePanel, LcdReadout } from "@/components/HardwarePrimitives";
import { useT } from "@/components/I18nProvider";
import { playKeyClick } from "@/lib/sfx";

function CheckoutCancelInner() {
  const searchParams = useSearchParams();
  const slugParam = searchParams.get("slug")?.trim() || searchParams.get("project")?.trim() || "";
  const { dict } = useT();

  const returnHref = slugParam ? `/projects/${encodeURIComponent(slugParam)}` : "/";
  const returnLabel = slugParam ? dict.checkout.returnProject : dict.checkout.returnHome;

  return (
    <div className="mx-auto max-w-xl py-8">
      <HardwarePanel header={dict.checkout.sessionLabel} rivets>
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <XCircle className="h-6 w-6 shrink-0 text-[#841426]" aria-hidden="true" />
            <h1 className="text-2xl font-bold text-[#181a1d]">{dict.checkout.cancelTitle}</h1>
          </div>

          <LcdReadout
            label={dict.checkout.statusLabel}
            value={dict.checkout.cancelledBadge}
            ledColor="orange"
          />

          <div className="flex flex-wrap gap-3 pt-1">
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

export default function CheckoutCancelPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-xl py-8">
          <div className="hw-plate h-56 animate-pulse" />
        </div>
      }
    >
      <CheckoutCancelInner />
    </Suspense>
  );
}
