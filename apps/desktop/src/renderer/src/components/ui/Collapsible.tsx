import type { ReactNode } from "react";

export function Collapsible({
  open,
  className = "",
  children,
}: {
  open: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={`ui-collapsible${className ? ` ${className}` : ""}`}
      data-open={open || undefined}
      aria-hidden={!open || undefined}
      inert={!open ? true : undefined}
    >
      <div className="ui-collapsible-inner">{children}</div>
    </div>
  );
}
