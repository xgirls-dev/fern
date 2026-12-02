import { Progress } from "@base-ui/react/progress";

export interface ProgressBarProps {
  /** Current value; omit or pass `null` for indeterminate progress. */
  value?: number | null;
  /** Maximum value (defaults to 100). */
  max?: number;
  "aria-label": string;
  className?: string;
}

/**
 * Canonical design-system progress bar built on `@base-ui/react/progress`.
 * Replaces raw HTML `<progress>` elements across all model/download surfaces.
 */
export function ProgressBar({
  value,
  max = 100,
  className = "",
  "aria-label": ariaLabel,
}: ProgressBarProps) {
  const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
  const resolvedValue =
    typeof value === "number" && Number.isFinite(value)
      ? Math.max(0, Math.min(safeMax, value))
      : null;

  return (
    <Progress.Root
      value={resolvedValue}
      max={safeMax}
      aria-label={ariaLabel}
      className={`ui-progress${className ? ` ${className}` : ""}`}
    >
      <Progress.Track className="ui-progress-track">
        <Progress.Indicator className="ui-progress-indicator" />
      </Progress.Track>
    </Progress.Root>
  );
}
