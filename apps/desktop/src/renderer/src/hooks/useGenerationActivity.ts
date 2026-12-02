import { useEffect, useRef, useState } from "react";

interface ActivityJob {
  id: string;
  lines: string[];
}

const MAX_JOBS = 6;
const MAX_LINES = 80;
const MAX_LINE_LENGTH = 256;
const WRITE_DEBOUNCE_MS = 800;

function recentLines(lines: readonly string[]) {
  return lines.slice(-MAX_LINES).map((line) => line.slice(0, MAX_LINE_LENGTH));
}

function readActivity(storageKey: string): ActivityJob[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(saved)) {
      return saved.filter((job): job is ActivityJob => typeof job?.id === "string" &&
        Array.isArray(job.lines) && job.lines.every((line: unknown) => typeof line === "string"))
        .slice(-MAX_JOBS).map(({ id, lines }) => ({ id, lines: recentLines(lines) }));
    }
  } catch {
    // Activity is still available for this session if storage is unavailable.
  }
  return [];
}

export function useGenerationActivity(workspace: "image" | "video" | "speech", job: { id: string | null; logs?: readonly string[] } | undefined, resetRevision: number) {
  const storageKey = `fern-${workspace}-activity`;
  const [history, setHistory] = useState(() => readActivity(storageKey));
  const reset = useRef({ revision: resetRevision, ignoredJobId: null as string | null });

  useEffect(() => {
    if (reset.current.revision !== resetRevision) {
      reset.current = { revision: resetRevision, ignoredJobId: job?.id ?? null };
      setHistory([]);
      return;
    }
    if (!job?.id || job.id === reset.current.ignoredJobId || !job.logs?.length) return;
    const id = job.id;
    const lines = recentLines(job.logs);
    setHistory((current) => {
      const index = current.findIndex((entry) => entry.id === id);
      if (index === -1) return [...current, { id, lines }].slice(-MAX_JOBS);
      const previous = current[index].lines;
      if (previous.length === lines.length && previous.every((line, offset) => line === lines[offset])) return current;
      return current.map((entry, offset) => offset === index ? { id, lines } : entry);
    });
  }, [job, resetRevision]);

  const latestHistory = useRef(history);
  latestHistory.current = history;
  const dirty = useRef(false);
  const storageKeyRef = useRef(storageKey);
  storageKeyRef.current = storageKey;
  const flushRef = useRef<() => void>(() => {});
  flushRef.current = () => {
    if (!dirty.current) return;
    dirty.current = false;
    try {
      if (latestHistory.current.length) {
        localStorage.setItem(storageKeyRef.current, JSON.stringify(latestHistory.current));
      } else {
        localStorage.removeItem(storageKeyRef.current);
      }
    } catch {
      // The terminal keeps its in-memory scrollback.
    }
  };

  useEffect(() => {
    dirty.current = true;
    const timer = window.setTimeout(() => flushRef.current(), WRITE_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [history, storageKey]);

  useEffect(() => {
    const flush = () => flushRef.current();
    const onHidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHidden);
      flush();
    };
  }, [storageKey]);

  return history;
}
