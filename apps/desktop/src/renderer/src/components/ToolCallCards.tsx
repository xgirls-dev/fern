import { memo, useState } from "react";
import { CaretDownIcon as ChevronDown } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretRightIcon as ChevronRight } from "@phosphor-icons/react/dist/csr/CaretRight";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CircleNotchIcon as LoaderCircle } from "@phosphor-icons/react/dist/csr/CircleNotch";
import { PlugIcon as Plug } from "@phosphor-icons/react/dist/csr/Plug";
import { ShieldCheckIcon as ShieldCheck } from "@phosphor-icons/react/dist/csr/ShieldCheck";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import type { ChatToolCallEvent } from "../lib/textThreads";
import { approveChatToolCall } from "../lib/api";
import { notify } from "../lib/notifications";
import { Button } from "./ui/controls";
import "./ToolCallCards.css";

interface ToolCallCardsProps {
  jobId?: string;
  events?: readonly ChatToolCallEvent[];
}

export const ToolCallCards = memo(function ToolCallCards({ jobId, events }: ToolCallCardsProps) {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [deciding, setDeciding] = useState<{ id: string; decision: "allow" | "always" | "deny" } | null>(null);

  if (!events?.length) return null;

  const toggle = (id: string) =>
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));

  const decide = async (callId: string, decision: "allow" | "always" | "deny") => {
    if (!jobId) return;
    setDeciding({ id: callId, decision });
    try {
      await approveChatToolCall(jobId, callId, decision);
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not send tool approval decision.", "error");
    } finally {
      setDeciding((cur) => (cur?.id === callId ? null : cur));
    }
  };

  return (
    <div className="tool-call-list" role="region" aria-label="Tool calls">
      {events.map((event) => {
        const isPending = event.status === "pending_approval";
        const isRunning = event.status === "running";
        const isError = event.status === "error" || event.status === "denied";
        const isComplete = event.status === "complete";
        const expanded = isPending || Boolean(expandedIds[event.id]);
        const argsJson = event.args && Object.keys(event.args).length > 0
          ? JSON.stringify(event.args, null, 2)
          : null;

        return (
          <div
            key={event.id}
            className={`tool-call-card tool-call-card--${event.status}`}
            data-tool-status={event.status}
          >
            <button
              type="button"
              className="tool-call-header"
              aria-expanded={expanded}
              onClick={() => toggle(event.id)}
            >
              <span className="tool-call-chevron" aria-hidden="true">
                {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </span>
              <span className={`tool-call-status-icon tool-call-status-icon--${event.status}`} aria-hidden="true">
                {isRunning ? <LoaderCircle size={13} className="spin" /> : null}
                {isPending ? <ShieldCheck size={13} /> : null}
                {isComplete ? <Check size={13} weight="bold" /> : null}
                {isError ? <X size={13} weight="bold" /> : null}
              </span>
              <span className="tool-call-name">
                <Plug size={12} aria-hidden="true" />
                <span className="tool-call-server">{event.server}</span>
                <span className="tool-call-sep">·</span>
                <span className="tool-call-fn">{event.tool}</span>
              </span>
              <span className="tool-call-meta">
                {isPending ? "Approval required" : null}
                {isRunning ? "Running…" : null}
                {event.status === "denied" ? "Denied" : null}
                {event.status === "error" ? "Failed" : null}
                {isComplete && event.latencyMs != null ? `${Math.round(event.latencyMs)} ms` : null}
              </span>
            </button>

            {isPending && jobId ? (
              <div className="tool-call-approval" role="group" aria-label={`Approve ${event.server} ${event.tool}`}>
                <span className="tool-call-approval-copy">Allow this local tool call?</span>
                <div className="tool-call-approval-actions">
                  <Button
                    variant="primary"
                    className="ui-button--sm"
                    loading={deciding?.id === event.id && deciding.decision === "allow"}
                    disabled={deciding?.id === event.id}
                    onClick={() => void decide(event.id, "allow")}
                  >
                    Allow once
                  </Button>
                  <Button
                    variant="secondary"
                    className="ui-button--sm"
                    loading={deciding?.id === event.id && deciding.decision === "always"}
                    disabled={deciding?.id === event.id}
                    onClick={() => void decide(event.id, "always")}
                  >
                    Always allow
                  </Button>
                  <Button
                    variant="ghost"
                    className="ui-button--sm"
                    loading={deciding?.id === event.id && deciding.decision === "deny"}
                    disabled={deciding?.id === event.id}
                    onClick={() => void decide(event.id, "deny")}
                  >
                    Deny
                  </Button>
                </div>
              </div>
            ) : null}

            {expanded ? (
              <div className="tool-call-body">
                {argsJson ? (
                  <div className="tool-call-section">
                    <div className="tool-call-section-label">Arguments</div>
                    <pre className="tool-call-pre">{argsJson}</pre>
                  </div>
                ) : null}
                {event.output ? (
                  <div className="tool-call-section">
                    <div className="tool-call-section-label">Output</div>
                    <pre className="tool-call-pre">{event.output}</pre>
                  </div>
                ) : null}
                {event.error ? (
                  <div className="tool-call-section tool-call-section--error">
                    <div className="tool-call-section-label">Error</div>
                    <pre className="tool-call-pre">{event.error}</pre>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
});
