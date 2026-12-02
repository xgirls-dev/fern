import { useSyncExternalStore } from "react";

export type ExternalDownloadSource = "image" | "video" | "hub";

export interface ExternalDownloadEntry {
  source: ExternalDownloadSource;
  label: string;
  detail?: string;
  category: "image" | "video" | "discover";
}

const activeDownloads = new Map<ExternalDownloadSource, ExternalDownloadEntry>();
const listeners = new Set<() => void>();
let cachedSnapshot: readonly ExternalDownloadEntry[] = [];

function emit(): void {
  cachedSnapshot = Array.from(activeDownloads.values());
  for (const listener of listeners) listener();
}

export function setExternalDownload(
  source: ExternalDownloadSource,
  entry: Omit<ExternalDownloadEntry, "source"> | null,
): void {
  const prev = activeDownloads.get(source);
  if (!entry) {
    if (!prev) return;
    activeDownloads.delete(source);
    emit();
    return;
  }
  if (
    prev
    && prev.label === entry.label
    && prev.detail === entry.detail
    && prev.category === entry.category
  ) {
    return;
  }
  activeDownloads.set(source, { source, ...entry });
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): readonly ExternalDownloadEntry[] {
  return cachedSnapshot;
}

export function useExternalDownloads(): readonly ExternalDownloadEntry[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
