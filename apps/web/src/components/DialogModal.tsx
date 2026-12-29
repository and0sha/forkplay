"use client";

import { useEffect, useId, useRef, type CSSProperties, type ReactNode } from "react";
import { X } from "lucide-react";
import { playKeyClick } from "@/lib/sfx";
import { useT } from "@/components/I18nProvider";

const MAX_WIDTH_MAP: Record<string, string> = {
  "max-w-xs": "20rem",
  "max-w-sm": "24rem",
  "max-w-md": "28rem",
  "max-w-lg": "32rem",
  "max-w-xl": "36rem",
  "max-w-2xl": "42rem",
  "max-w-3xl": "48rem",
  "max-w-4xl": "56rem",
  "max-w-5xl": "64rem",
  "max-w-6xl": "72rem",
  "max-w-7xl": "80rem",
};

interface DialogModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  error?: string | null;
  children: ReactNode;
  maxWidthClass?: string;
}

export function DialogModal({
  open,
  onClose,
  title,
  subtitle,
  error,
  children,
  maxWidthClass = "max-w-xl",
}: DialogModalProps) {
  const { dict } = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const pressedOutsideRef = useRef(false);
  const openRef = useRef(open);
  const resolvedMaxW = MAX_WIDTH_MAP[maxWidthClass] ?? "36rem";

  useEffect(() => {
    openRef.current = open;
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = "";
      if (openRef.current) {
        onClose();
      }
    };

    dialog.addEventListener("close", handleClose);
    return () => {
      dialog.removeEventListener("close", handleClose);
    };
  }, [onClose]);

  const isOutside = (e: React.PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
    const rect = dialog.getBoundingClientRect();
    return (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    );
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="fp-dialog"
      style={{ "--dialog-max-w": resolvedMaxW } as CSSProperties}
      {...({ closedby: "any" } as Record<string, string>)}
      onPointerDown={(e) => {
        const dialog = dialogRef.current;
        if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;
        pressedOutsideRef.current = isOutside(e, dialog);
      }}
      onPointerUp={(e) => {
        const dialog = dialogRef.current;
        if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;
        if (pressedOutsideRef.current && isOutside(e, dialog)) {
          dialog.close();
        }
        pressedOutsideRef.current = false;
      }}
    >
      <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[#c4c4bb] bg-[#e5e5de] px-5 py-4">
        <div className="min-w-0">
          <h2
            id={titleId}
            className="flex items-center gap-2 text-lg font-bold tracking-tight text-[#181a1d]"
          >
            <span
              className="inline-block h-2 w-2 shrink-0 rounded-full bg-[#c93b00]"
              aria-hidden="true"
            />
            <span className="truncate">{title}</span>
          </h2>
          {subtitle ? <p className="mt-1 text-xs text-[#45494f]">{subtitle}</p> : null}
        </div>
        <button
          type="button"
          onClick={() => {
            playKeyClick();
            dialogRef.current?.close();
          }}
          aria-label={dict.common.close}
          className="hw-btn-pill inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-lg text-[#181a1d]"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        {error ? (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-[#d67a8a] bg-[#fde2e6] px-3.5 py-2.5 text-xs font-medium text-[#841426]"
          >
            {error}
          </div>
        ) : null}
        {children}
      </div>
    </dialog>
  );
}
