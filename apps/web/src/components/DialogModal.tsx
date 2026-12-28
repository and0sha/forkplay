"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { playKeyClick } from "@/lib/sfx";

interface DialogModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: ReactNode;
  maxWidthClass?: string;
}

export function DialogModal({
  open,
  onClose,
  title,
  subtitle,
  children,
  maxWidthClass = "max-w-xl",
}: DialogModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const pressedOutsideRef = useRef(false);
  const openRef = useRef(open);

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
      className={`fp-dialog ${maxWidthClass}`}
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
      <div className="flex items-start justify-between gap-4 border-b border-[#c4c4bb] bg-[#e5e5de] px-5 py-4">
        <div>
          <h2
            id={titleId}
            className="flex items-center gap-2 text-lg font-bold tracking-tight text-[#181a1d]"
          >
            <span className="inline-block h-2 w-2 rounded-full bg-[#c93b00]" aria-hidden="true" />
            <span>{title}</span>
          </h2>
          {subtitle ? <p className="mt-1 text-xs text-[#45494f]">{subtitle}</p> : null}
        </div>
        <button
          type="button"
          onClick={() => {
            playKeyClick();
            dialogRef.current?.close();
          }}
          aria-label="Close dialog"
          className="hw-btn-pill inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg text-[#181a1d]"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="max-h-[75dvh] overflow-y-auto p-5">{children}</div>
    </dialog>
  );
}
