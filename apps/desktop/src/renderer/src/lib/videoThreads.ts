export const PREVIOUS_VIDEO_THREAD = "video-previous";
const KEY = "fern-video-threads:v1";
const PENDING_KEY = "fern-video-pending:v1";
const VIDEO_THREAD_ID = /^video-(?:previous|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const VIDEO_REQUEST_ID = /^[0-9]{13}-[a-f0-9]{8}$/;

const draftDefaults = {
  prompt: "",
  seed: "42",
  selectedModelId: "",
  qualityPreset: "balanced",
  enableAudio: true,
  aspectPreset: "auto",
  width: 512,
  height: 320,
};

export interface VideoThread extends Readonly<typeof draftDefaults> {
  id: string;
  title: string;
  renamed?: boolean;
  selectedFrames?: number;
  stepOverride?: string;
  referenceLabel?: string;
}

export interface VideoThreadWorkspace {
  activeId: string;
  threads: VideoThread[];
}

export interface PendingVideoRequest {
  id: string;
  threadId: string;
  admitBefore: number;
  admitted: boolean;
}

export function loadPendingVideoRequest(): PendingVideoRequest | null {
  try {
    const request = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "null");
    if (request && typeof request.id === "string" && VIDEO_REQUEST_ID.test(request.id) &&
        typeof request.threadId === "string" && VIDEO_THREAD_ID.test(request.threadId) &&
        Number.isSafeInteger(request.admitBefore) && typeof request.admitted === "boolean") return request;
  } catch {
    // A damaged receipt must not prevent reopening the video workspace.
  }
  return null;
}

export function savePendingVideoRequest(request: PendingVideoRequest | null) {
  if (request) localStorage.setItem(PENDING_KEY, JSON.stringify(request));
  else localStorage.removeItem(PENDING_KEY);
}

export function createVideoThread(id = `video-${crypto.randomUUID()}`): VideoThread {
  return { id, title: "New video", ...draftDefaults };
}

export function videoThreadTitle(prompt: string): string {
  return prompt.trim().replace(/\s+/g, " ").slice(0, 60).trimEnd() || "New video";
}

export function restoreVideoThreads(value: unknown): VideoThreadWorkspace | undefined {
  if (!value || typeof value !== "object") return;
  const { activeId, threads } = value as Partial<VideoThreadWorkspace>;
  if (!Array.isArray(threads) || !threads.every((thread) => (
    thread && typeof thread.id === "string" && VIDEO_THREAD_ID.test(thread.id) && typeof thread.title === "string"
    && Object.entries(draftDefaults).every(([key, fallback]) => typeof thread[key as keyof VideoThread] === typeof fallback)
    && (thread.selectedFrames === undefined || Number.isInteger(thread.selectedFrames))
    && (thread.stepOverride === undefined || typeof thread.stepOverride === "string")
  ))) return;
  const ids = new Set(threads.map(({ id }) => id));
  if (typeof activeId === "string" && ids.has(activeId) && ids.size === threads.length) {
    return {
      activeId,
      threads: threads.map((thread) =>
        thread.referenceLabel === undefined || typeof thread.referenceLabel === "string"
          ? thread : { ...thread, referenceLabel: undefined }),
    };
  }
}

export function loadVideoThreads(): VideoThreadWorkspace {
  try {
    const stored = restoreVideoThreads(JSON.parse(localStorage.getItem(KEY) ?? "null"));
    if (stored) return stored;
  } catch {
    // An unreadable draft must not prevent access to saved videos.
  }
  return { activeId: PREVIOUS_VIDEO_THREAD, threads: [createVideoThread(PREVIOUS_VIDEO_THREAD)] };
}

export function saveVideoThreads(workspace: VideoThreadWorkspace): void {
  localStorage.setItem(KEY, JSON.stringify(workspace));
}
