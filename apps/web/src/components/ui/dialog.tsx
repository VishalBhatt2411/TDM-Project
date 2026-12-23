import * as React from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface DialogIds {
  titleId: string;
  descriptionId: string;
}

const DialogIdsContext = React.createContext<DialogIds | null>(null);

/**
 * Minimal hand-rolled modal (matches this project's no-Radix UI convention) — a backdrop plus a centered panel, closable via backdrop click, Escape, or an explicit control.
 * Portaled to <body> so an ancestor with a transform/filter (e.g. the sticky header's backdrop blur) can't become its containing block and clip it.
 * Keyboard: focus moves into the panel on open, Tab cycles inside it, and focus returns to the trigger on close.
 */
export function Dialog({ open, onOpenChange, children }: DialogProps) {
  const panelRef = React.useRef<HTMLDivElement>(null);
  const id = React.useId();
  const ids = React.useMemo(() => ({ titleId: `${id}-title`, descriptionId: `${id}-description` }), [id]);

  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onOpenChange(false);
        return;
      }
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusable.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      // Focus can fall outside the panel when the control that held it unmounts (e.g. a step change inside the dialog).
      if (!panel.contains(active) || (e.shiftKey && active === first)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  // Depends on `open` only: re-running on every parent render would pull focus back from the field being typed in.
  React.useEffect(() => {
    if (!open) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    if (!panel) return;
    // Prefer the first control in the content (a field or the safe action) over the corner close button.
    const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
    (focusable.find((el) => !el.hasAttribute("data-dialog-close")) ?? focusable[0] ?? panel).focus();
    return () => {
      if (trigger?.isConnected) trigger.focus();
    };
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-background/80 backdrop-blur-sm" onClick={() => onOpenChange(false)} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={ids.titleId}
        aria-describedby={ids.descriptionId}
        tabIndex={-1}
        className="relative z-10 w-full max-w-md rounded-lg border bg-card p-6 text-card-foreground shadow-lg focus:outline-none"
      >
        <button
          type="button"
          data-dialog-close
          onClick={() => onOpenChange(false)}
          className="absolute right-4 top-4 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="Close"
        >
          <X className="h-4 w-4" />
        </button>
        <DialogIdsContext.Provider value={ids}>{children}</DialogIdsContext.Provider>
      </div>
    </div>,
    document.body,
  );
}

export function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("mb-4 space-y-1.5 pr-6", className)} {...props} />;
}

export function DialogTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  const ids = React.useContext(DialogIdsContext);
  return <h3 id={ids?.titleId} className={cn("text-lg font-semibold leading-none tracking-tight", className)} {...props} />;
}

export function DialogDescription({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  const ids = React.useContext(DialogIdsContext);
  return <p id={ids?.descriptionId} className={cn("text-sm text-muted-foreground", className)} {...props} />;
}

export function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)} {...props} />;
}
