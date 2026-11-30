import type { ReactNode } from "react";
import { CircleNotchIcon as LoaderCircle } from "@phosphor-icons/react/dist/csr/CircleNotch";

export function ProgressLabel({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <span className={`ui-progress-label ${className}`}>
    <LoaderCircle className="spinner" size={16} aria-hidden="true" />
    <span>{children}</span>
  </span>;
}
