import { useRef } from "react";
import { WarningCircleIcon as WarningCircle } from "@phosphor-icons/react/dist/csr/WarningCircle";
import type { RuntimeStatus } from "../lib/types";
import { useModalFocus } from "../hooks/useModalFocus";
import { Button } from "./ui/controls";
import { Disclosure } from "./ui/Disclosure";

interface RuntimeLoadingDialogProps {
  onDismiss: () => void;
  runtime: RuntimeStatus | null;
  onRetry: () => void;
  retryLabel?: string;
  onOpenPreferences: () => void;
  connecting: boolean;
  connectionError?: string | null;
}

function formatDevice(device: string | null): string {
  switch (device) {
    case "INTEL_GPU":
      return "Intel GPU";
    case "NVIDIA_GPU":
      return "NVIDIA GPU";
    case "APPLE_GPU":
      return "Apple GPU";
    case "CPU":
      return "CPU";
    default:
      return "Available GPU";
  }
}

export function RuntimeLoadingDialog({
  onDismiss,
  runtime,
  onRetry,
  retryLabel,
  onOpenPreferences,
  connecting,
  connectionError,
}: RuntimeLoadingDialogProps) {
  const dialogRef = useRef<HTMLElement>(null);
  const failed = connecting ? !!connectionError : runtime?.status === "failed" || runtime?.status === "blocked";
  const message = connecting
    ? failed ? "Fern couldn’t reach the local service." : "Waiting for the local Fern service."
    : runtime?.message ?? "Checking the image runtime…";
  const device = runtime?.device ?? null;
  const logs = runtime?.logs ?? [];
  useModalFocus(true, dialogRef, onDismiss);

  return (
    <div className="dialog-backdrop runtime-loading-backdrop">
      <section
        ref={dialogRef}
        className="data-dialog runtime-loading-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="runtime-loading-title"
        tabIndex={-1}
      >
        <header className="data-dialog-header">
          <div>
            <h2 id="runtime-loading-title">
              {connecting ? failed ? "Connection interrupted" : "Connecting to Fern" : failed ? "Image generation unavailable" : "Preparing image generation"}
            </h2>
          </div>
          <Button variant="secondary" onClick={onDismiss}>
            Continue to workspace
          </Button>
        </header>

        <div
          className={`runtime-loading-content${failed ? " runtime-loading-content--failed" : ""}`}
          role={failed ? "alert" : "status"}
          aria-live="polite"
          aria-busy={!failed}
        >
          <span
            className={failed ? "runtime-failure-mark" : "spinner"}
            aria-hidden="true"
          >
            {failed ? <WarningCircle size={16} aria-hidden="true" /> : null}
          </span>
          <strong>{message}</strong>
          {!connecting && device ? <span className="runtime-loading-device">{formatDevice(device)}</span> : null}
        </div>

        {logs.length > 0 || (connecting && connectionError) ? (
          <Disclosure className="runtime-loading-log" label="Technical details">
            {connecting && connectionError ? <div>{connectionError}</div> : null}
            {logs.slice(-4).map((log, index) => (
              <div key={`${log}-${index}`}>{log}</div>
            ))}
          </Disclosure>
        ) : null}

        {failed ? (
          <div className="runtime-loading-actions">
            <div className="runtime-loading-buttons">
              <Button variant="primary" onClick={onRetry}>
                {retryLabel ?? (connecting ? "Retry connection" : "Check again")}
              </Button>
              {!connecting ? <Button variant="secondary" onClick={onOpenPreferences}>
                Open Preferences
              </Button> : null}
            </div>
          </div>
        ) : (
          <footer className="data-dialog-footer">
            The first load can take a little while. Keep Fern open.
          </footer>
        )}
      </section>
    </div>
  );
}
