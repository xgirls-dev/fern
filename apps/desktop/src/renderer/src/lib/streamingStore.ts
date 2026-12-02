import { useCallback, useSyncExternalStore } from "react";
import type { TextJob } from "./textThreads";

export interface LiveStreamingSlice {
  jobId: string;
  partialText: string;
  partialReasoning?: string;
  phase?: string | null;
  tokensPerSecond?: number;
  updatedAt: number;
}

const MAX_CACHED_SNAPSHOTS = 32;
const snapshots = new Map<string, LiveStreamingSlice>();
const listeners = new Map<string, Set<() => void>>();
const pendingNotify = new Set<string>();
let scheduledFrame: number | null = null;

function flushNotifications() {
  scheduledFrame = null;
  const ids = Array.from(pendingNotify);
  pendingNotify.clear();
  for (const id of ids) {
    const subs = listeners.get(id);
    if (!subs) continue;
    for (const notify of subs) notify();
  }
}

function scheduleNotify(jobId: string) {
  pendingNotify.add(jobId);
  if (scheduledFrame === null && typeof window !== "undefined") {
    scheduledFrame = window.requestAnimationFrame(flushNotifications);
  }
}

function pruneSnapshots() {
  if (snapshots.size <= MAX_CACHED_SNAPSHOTS) return;
  for (const id of snapshots.keys()) {
    if (snapshots.size <= MAX_CACHED_SNAPSHOTS) break;
    if (!listeners.has(id)) {
      snapshots.delete(id);
    }
  }
}

export function publishStreamingJob(job: TextJob): void {
  if (!job.id) return;
  const previous = snapshots.get(job.id);
  const nextText = job.partialText ?? "";
  const nextReasoning = job.partialReasoning;
  const nextPhase = job.phase ?? null;
  if (
    previous &&
    previous.partialText === nextText &&
    previous.partialReasoning === nextReasoning &&
    previous.phase === nextPhase
  ) {
    return;
  }
  const now = performance.now();
  const startedMs = job.startedAt ? job.startedAt * 1000 : undefined;
  let tokensPerSecond = previous?.tokensPerSecond;
  if (startedMs && nextText.length > 12) {
    const elapsedSec = Math.max(0.25, (Date.now() - startedMs) / 1000);
    const estTokens = Math.max(1, Math.round((nextText.length + (nextReasoning?.length ?? 0)) / 4));
    tokensPerSecond = Math.round((estTokens / elapsedSec) * 10) / 10;
  }
  snapshots.set(job.id, {
    jobId: job.id,
    partialText: nextText,
    partialReasoning: nextReasoning,
    phase: nextPhase,
    tokensPerSecond,
    updatedAt: now,
  });
  pruneSnapshots();
  scheduleNotify(job.id);
}

export function clearStreamingJob(jobId: string | null | undefined): void {
  if (!jobId || !snapshots.has(jobId)) return;
  snapshots.delete(jobId);
  scheduleNotify(jobId);
}

function subscribe(jobId: string | undefined, callback: () => void): () => void {
  if (!jobId) return () => {};
  let subs = listeners.get(jobId);
  if (!subs) {
    subs = new Set();
    listeners.set(jobId, subs);
  }
  subs.add(callback);
  return () => {
    const set = listeners.get(jobId);
    if (!set) return;
    set.delete(callback);
    if (set.size === 0) listeners.delete(jobId);
  };
}

const getServerSnapshot = (): LiveStreamingSlice | undefined => undefined;

export function useStreamingJob(jobId: string | undefined, enabled: boolean): LiveStreamingSlice | undefined {
  const activeId = enabled ? jobId : undefined;
  const subscribeToJob = useCallback(
    (onStoreChange: () => void) => subscribe(activeId, onStoreChange),
    [activeId],
  );
  const getSnapshot = useCallback(
    () => (activeId ? snapshots.get(activeId) : undefined),
    [activeId],
  );
  return useSyncExternalStore(subscribeToJob, getSnapshot, getServerSnapshot);
}
