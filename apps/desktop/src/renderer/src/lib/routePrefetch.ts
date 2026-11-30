/**
 * Zero-latency route chunk prefetcher for Fern workspaces.
 * Shares memoized dynamic import promises between React.lazy(), sidebar pointer/focus
 * hover prefetch, and post-paint idle warming so every destination opens instantaneously.
 */

export type PrefetchableRoute =
  | "storage"
  | "preferences"
  | "tts"
  | "video"
  | "chat"
  | "models"
  | "deck"
  | "developer";

export const loadStorageView = () => import("../components/StorageView");
export const loadPreferencesView = () => import("../components/PreferencesView");
export const loadQwen3TtsWorkspace = () => import("../components/Qwen3TtsWorkspace");
export const loadVideoWorkspace = () => import("../components/VideoWorkspace");
export const loadChatWorkspace = () => import("../components/ChatWorkspace");
export const loadModelsView = () => import("../components/ModelsView");
export const loadMemoryDeckView = () => import("../components/MemoryDeckView");
export const loadDeveloperView = () => import("../components/DeveloperView");

const LOADERS: Record<PrefetchableRoute, () => Promise<unknown>> = {
  storage: loadStorageView,
  preferences: loadPreferencesView,
  tts: loadQwen3TtsWorkspace,
  video: loadVideoWorkspace,
  chat: loadChatWorkspace,
  models: loadModelsView,
  deck: loadMemoryDeckView,
  developer: loadDeveloperView,
};

const warmed = new Set<PrefetchableRoute>();

export function prefetchRoute(route: PrefetchableRoute): void {
  if (warmed.has(route)) return;
  warmed.add(route);
  void LOADERS[route]().catch(() => {
    warmed.delete(route);
  });
}

/** Gently warms high-frequency destination chunks during browser idle time after initial paint. */
export function scheduleIdleRouteWarmup(): () => void {
  const priorityOrder: PrefetchableRoute[] = [
    "chat",
    "models",
    "deck",
    "preferences",
    "developer",
    "tts",
    "video",
    "storage",
  ];
  let cancelled = false;
  let idx = 0;
  let timeoutHandle: number | undefined;
  let idleHandle: number | undefined;
  const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  const cic = (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;

  const scheduleNext = (delayMs: number, idleTimeoutMs: number) => {
    if (ric) {
      idleHandle = ric(step, { timeout: idleTimeoutMs });
    } else {
      timeoutHandle = window.setTimeout(step, delayMs);
    }
  };

  const step = () => {
    idleHandle = undefined;
    timeoutHandle = undefined;
    if (cancelled || idx >= priorityOrder.length) return;
    prefetchRoute(priorityOrder[idx++]);
    if (idx < priorityOrder.length) {
      scheduleNext(450, 2500);
    }
  };

  timeoutHandle = window.setTimeout(() => {
    timeoutHandle = undefined;
    if (cancelled) return;
    scheduleNext(300, 2000);
  }, 600);

  return () => {
    cancelled = true;
    if (idleHandle !== undefined && cic) {
      cic(idleHandle);
      idleHandle = undefined;
    }
    if (timeoutHandle !== undefined) {
      window.clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
    }
  };
}
