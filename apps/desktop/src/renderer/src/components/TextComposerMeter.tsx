import { useEffect, useMemo, useRef, useState } from "react";
import type { TextMessage } from "../lib/textThreads";

function formatCompactTokens(count: number) {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

export function TextComposerMeter({ jobId, liveCharacters, messages, draftCharacters, systemCharacters, contextSize }: {
  jobId: string | null;
  liveCharacters: number;
  messages: readonly TextMessage[];
  draftCharacters: number;
  systemCharacters: number;
  contextSize?: number;
}) {
  const timing = useRef<{ jobId: string; startedAt: number; firstTokenAt: number | null }>(null);
  const [live, setLive] = useState<{ jobId: string; ttft: string; tps: string; tokens: number } | null>(null);
  const hasBudget = contextSize !== undefined && contextSize > 0;
  const { historyCharacters, lastMeasuredTokens } = useMemo(() => {
    let historyCharacters = 0;
    let lastMeasuredTokens = 0;
    if (!hasBudget) return { historyCharacters, lastMeasuredTokens };
    for (const message of messages) {
      historyCharacters += message.content.length + (message.reasoning?.length ?? 0) + 16;
      if (message.status === "complete") {
        lastMeasuredTokens = (message.metrics?.inputTokens ?? 0) + (message.metrics?.outputTokens ?? 0);
      }
    }
    return { historyCharacters, lastMeasuredTokens };
  }, [hasBudget, messages]);

  useEffect(() => {
    if (!jobId) {
      timing.current = null;
      return;
    }
    const now = performance.now();
    if (timing.current?.jobId !== jobId) {
      timing.current = { jobId, startedAt: now, firstTokenAt: null };
    }
    if (!liveCharacters) return;

    const firstTokenAt = timing.current.firstTokenAt ?? now;
    timing.current.firstTokenAt = firstTokenAt;
    const firstTokenSeconds = Math.max(0.01, (firstTokenAt - timing.current.startedAt) / 1000);
    const decodeSeconds = Math.max(0.05, (now - firstTokenAt) / 1000);
    const tokens = Math.max(1, Math.round(liveCharacters / 4));
    setLive({ jobId, ttft: `${firstTokenSeconds.toFixed(firstTokenSeconds < 10 ? 2 : 1)}s`,
      tps: (tokens / decodeSeconds).toFixed(1), tokens });
  }, [jobId, liveCharacters]);

  if (live && live.jobId === jobId && liveCharacters) {
    return <span className="text-context-meter" title="Live streaming speed">
      <span>TTFT {live.ttft} · ~{live.tps} tok/s · ~{live.tokens} tok</span>
    </span>;
  }
  if (!hasBudget || (!messages.length && !draftCharacters)) return null;
  const estimate = Math.ceil((historyCharacters + draftCharacters + systemCharacters) / 4);
  const contextTokens = lastMeasuredTokens > 0
    ? Math.max(estimate, lastMeasuredTokens + Math.ceil(draftCharacters / 4))
    : estimate;
  const usage = Math.min(100, Math.round(contextTokens / contextSize * 100));
  const level = usage >= 90 ? "high" : usage >= 75 ? "warn" : "normal";
  return <span className="text-context-meter" data-level={level}
    title={`Estimated context usage: ~${contextTokens.toLocaleString()} of ${contextSize.toLocaleString()} tokens (${usage}%)`}>
    <span>~{formatCompactTokens(contextTokens)} / {formatCompactTokens(contextSize)} ctx</span>
    <span className="text-context-meter-bar" aria-hidden="true">
      <span className="text-context-meter-fill" style={{ width: `${usage}%` }} />
    </span>
  </span>;
}
