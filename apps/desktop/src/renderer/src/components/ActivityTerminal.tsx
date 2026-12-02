import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CaretUpIcon as ChevronUp } from "@phosphor-icons/react/dist/csr/CaretUp";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { TerminalWindowIcon as Terminal } from "@phosphor-icons/react/dist/csr/TerminalWindow";
import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Input } from "./ui/controls";
import { ResizeHandle } from "./ui/ResizeHandle";

function lineSeverity(line: string): "error" | "warn" | "success" | undefined {
  if (/\b(error|failed|exception|traceback|oom|out of memory)\b/i.test(line)) return "error";
  if (/\b(warn|warning|fallback|retrying)\b/i.test(line)) return "warn";
  if (/\b(ready|complete|completed|saved|finished)\b/i.test(line)) return "success";
  return undefined;
}

interface ActivityTerminalProps {
  jobs: readonly { id: string; lines: readonly string[] }[];
  running: boolean;
  scrollbackLabel: string;
}

const EXPANDED_KEY = "fern-terminal-expanded";
const HEIGHT_KEY = "fern-terminal-height";
const LEGACY_EXPANDED_KEY = "iris-terminal-expanded";
const LEGACY_HEIGHT_KEY = "iris-terminal-height";
const DEFAULT_HEIGHT = 180;
const MIN_HEIGHT = 96;
const MAX_HEIGHT = 420;
const COLLAPSED_HEIGHT = 32;

export const ActivityTerminal = memo(function ActivityTerminal({ jobs, running, scrollbackLabel }: ActivityTerminalProps) {
  const [expanded, setExpanded] = useState(() => {
    try {
      return (
        (localStorage.getItem(EXPANDED_KEY) ??
          localStorage.getItem(LEGACY_EXPANDED_KEY)) === "true"
      );
    } catch {
      return false;
    }
  });
  const [height, setHeight] = useState(() => {
    try {
      const stored = Number(
        localStorage.getItem(HEIGHT_KEY) ??
          localStorage.getItem(LEGACY_HEIGHT_KEY),
      );
      if (
        Number.isFinite(stored) &&
        stored >= MIN_HEIGHT &&
        stored <= MAX_HEIGHT
      ) {
        return stored;
      }
    } catch {
      // ignore
    }
    return DEFAULT_HEIGHT;
  });
  const [following, setFollowing] = useState(true);
  const [filter, setFilter] = useState("");
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);
  const panelRef = useRef<HTMLElement>(null);
  const panelId = useId();

  useEffect(() => {
    const collapse = () => setExpanded(false);
    window.addEventListener("fern-collapse-activity", collapse);
    return () => window.removeEventListener("fern-collapse-activity", collapse);
  }, []);

  useEffect(() => {
    localStorage.setItem(EXPANDED_KEY, String(expanded));
  }, [expanded]);

  useEffect(() => {
    localStorage.setItem(HEIGHT_KEY, String(height));
  }, [height]);

  useLayoutEffect(() => {
    if (!expanded || !bodyRef.current) return;
    const body = bodyRef.current;
    if (following) body.scrollTop = body.scrollHeight;
    else body.scrollTop = scrollTop.current;
  }, [expanded, jobs, following]);

  const previewHeight = (next: number) => panelRef.current?.style.setProperty("height", `${next}px`);

  const lineCount = jobs.reduce((count, job) => count + job.lines.length, 0);
  const panelHeight = expanded ? height : COLLAPSED_HEIGHT;

  return (
    <section
      id={panelId}
      ref={panelRef}
      className={`activity-terminal-panel${expanded ? " is-expanded" : " is-collapsed"}`}
      style={{ height: panelHeight }}
      aria-label="Activity terminal"
    >
      {expanded && (
        <ResizeHandle
          className="activity-terminal-resize-handle"
          label="Resize activity terminal"
          controls={panelId}
          orientation="horizontal"
          value={height}
          min={MIN_HEIGHT}
          max={MAX_HEIGHT}
          step={12}
          inverted
          formatValue={(size) => `${size} pixels`}
          onPreview={previewHeight}
          onCommit={(size) => { previewHeight(size); setHeight(size); }}
          onCancel={() => previewHeight(height)}
        />
      )}

      <button
        type="button"
        className="activity-terminal-header"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
      >
        <div className="activity-terminal-title">
          <Terminal size={14} aria-hidden="true" />
          <span>Activity</span>
          {lineCount > 0 && (
            <span className="activity-terminal-count">{lineCount}</span>
          )}
          {running && <span className="activity-terminal-live">live</span>}
        </div>
        <ChevronUp size={14} className="ui-caret-flip" data-open={expanded || undefined} aria-hidden="true" />
      </button>

      <span className="sr-only" role="status" aria-live="polite">
        {running
          ? "Generation activity is updating."
          : lineCount > 0
            ? `${lineCount} activity entries available.`
            : "No generation activity yet."}
      </span>

      {expanded && (
        <div
          className="activity-terminal-body"
          ref={bodyRef}
          tabIndex={0}
          role="region"
          aria-label={scrollbackLabel}
          onScroll={(event) => {
            const el = event.currentTarget;
            scrollTop.current = el.scrollTop;
            setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
          }}
        >
          {lineCount > 0 ? (
            <div className="activity-terminal-toolbar">
              <Input
                type="search"
                aria-label="Filter activity log"
                placeholder="Filter log…"
                value={filter}
                className="ui-field--sm activity-terminal-filter"
                onChange={(event) => setFilter(event.target.value)}
              />
              <Button
                variant="ghost"
                className="ui-button--sm"
                onClick={async () => {
                  const allText = jobs.flatMap((j) => j.lines).join("\n");
                  try {
                    await navigator.clipboard.writeText(allText);
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1500);
                  } catch {
                    // Ignore clipboard restrictions.
                  }
                }}
              >
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                {copied ? "Copied" : "Copy all"}
              </Button>
            </div>
          ) : null}
          {!following ? (
            <Button
              variant="secondary"
              className="jump-latest"
              onClick={() => setFollowing(true)}
            >
              Jump to latest
            </Button>
          ) : null}
          {lineCount === 0 ? (
            <div className="activity-terminal-line activity-terminal-line--muted">
              {running ? "Waiting for generation activity…" : "No generation activity yet."}
            </div>
          ) : (
            jobs.map((job) => {
              const q = filter.trim().toLowerCase();
              const visibleLines = q ? job.lines.filter((line) => line.toLowerCase().includes(q)) : job.lines;
              if (!visibleLines.length) return null;
              return (
                <div key={job.id} className="activity-terminal-job">
                  {visibleLines.map((line, index) => (
                    <div key={index} className="activity-terminal-line" data-severity={lineSeverity(line)}>
                      {line}
                    </div>
                  ))}
                </div>
              );
            })
          )}
        </div>
      )}
    </section>
  );
});
