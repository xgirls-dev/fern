import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { AlertDialog as BaseAlertDialog } from "@base-ui/react/alert-dialog";
import type { ComponentProps, ReactNode } from "react";
import { isComposingKey } from "../../lib/keyboard";

type PopupProps = ComponentProps<typeof BaseDialog.Popup>;

export function Dialog({ children, onClose, className = "", variant = "default", initialFocus, finalFocus, alert = false }: {
  children: ReactNode;
  onClose: () => void;
  className?: string;
  variant?: "default" | "search";
  initialFocus?: PopupProps["initialFocus"];
  finalFocus?: PopupProps["finalFocus"];
  alert?: boolean;
}) {
  if (alert) {
    return <BaseAlertDialog.Root open onOpenChange={(open, details) => {
      if (open) return;
      if (details.reason === "escape-key" && isComposingKey(details.event)) {
        details.cancel();
        return;
      }
      onClose();
    }}>
      <BaseAlertDialog.Portal>
        <BaseAlertDialog.Backdrop className={`ui-dialog-backdrop${variant === "search" ? " ui-dialog-backdrop--search" : ""}`} />
        <BaseAlertDialog.Viewport className="ui-dialog-viewport">
          <BaseAlertDialog.Popup
            className={`ui-dialog${variant === "search" ? " ui-dialog--search" : ""} ui-dialog--alert ${className}`}
            aria-modal="true"
            initialFocus={initialFocus}
            finalFocus={finalFocus}
          >
            {children}
          </BaseAlertDialog.Popup>
        </BaseAlertDialog.Viewport>
      </BaseAlertDialog.Portal>
    </BaseAlertDialog.Root>;
  }
  return <BaseDialog.Root open onOpenChange={(open, details) => {
    if (open) return;
    if (details.reason === "escape-key" && isComposingKey(details.event)) {
      details.cancel();
      return;
    }
    onClose();
  }}>
    <BaseDialog.Portal>
      <BaseDialog.Backdrop className={`ui-dialog-backdrop${variant === "search" ? " ui-dialog-backdrop--search" : ""}`} />
      <BaseDialog.Viewport className="ui-dialog-viewport">
        <BaseDialog.Popup
          className={`ui-dialog${variant === "search" ? " ui-dialog--search" : ""} ${className}`}
          aria-modal="true"
          initialFocus={initialFocus}
          finalFocus={finalFocus}
        >
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Viewport>
    </BaseDialog.Portal>
  </BaseDialog.Root>;
}

export const DialogTitle = BaseDialog.Title;
export const DialogDescription = BaseDialog.Description;
export const DialogClose = BaseDialog.Close;
