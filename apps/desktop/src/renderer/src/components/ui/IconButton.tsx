import type { ComponentProps, Ref } from "react";
import { CircleNotchIcon as CircleNotch } from "@phosphor-icons/react/dist/csr/CircleNotch";

export function IconButton({ variant = "default", shape = "square", loading = false, disabled, className = "", type = "button", ref, children, ...props }: ComponentProps<"button"> & {
  variant?: "default" | "primary" | "danger";
  shape?: "square" | "circle";
  loading?: boolean;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={`ui-icon-button ui-icon-button--${variant} ui-icon-button--${shape}${loading ? " is-loading" : ""} ${className}`}
      {...props}
    >
      {loading ? <CircleNotch size={14} className="spinner" aria-hidden="true" /> : children}
    </button>
  );
}
