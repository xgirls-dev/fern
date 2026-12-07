import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BackendFailure, BackendFailureStage } from "../../../preload/types";
import {
  ApiResponseError,
  clearLocalData,
  deleteThreadAssets,
  dismissImageRecord,
  invalidateImages,
  resolveAssetUrl,
  fetchStatus,
  setApiBaseUrl,
  startGeneration,
  stopGeneration as requestStopGeneration,
} from "../lib/api";
import {
  createImageThread,
  expectedImageReferences,
  hasImageThreadWork,
  IMAGE_REQUEST_TIMEOUT_MS,
  loadPendingImageRequest,
  loadThreadWorkspace,
  normalizeImageSettings,
  readThreadReferences,
  saveThreadWorkspace,
  savePendingImageRequest,
  threadTitle,
  writeThreadReference,
  type ThreadWorkspace,
  type PendingImageRequest,
} from "../lib/threads";
import type {
  DeviceId,
  FluxStatusResponse,
  GenerationPayload,
  ImageRecord,
  StudioSettings,
} from "../lib/types";

import { notify } from "../lib/notifications";
import { reuseUnchangedStatus } from "../lib/statusSnapshot";
import { readReference, restoreImageReferences, type ReferenceAttachment } from "../lib/reference";
import { imageDimensionLimits } from "../lib/imageDimensions";
import { APPLE_IMAGE_MODEL, fixedImagePreset, maxReferenceImages, selectedImageLoras, supportsImageLoras } from "../lib/imageModels";

const SETTINGS_KEY = "fern-studio-settings:v3";
const LEGACY_SETTINGS_KEYS = [
  "iris-studio-settings:v2",
  "iris-studio-settings",
];

const appleDesktop = window.studio?.platform === "darwin";
const DEFAULT_SETTINGS: StudioSettings = {
  prompt: "",
  model: appleDesktop ? APPLE_IMAGE_MODEL : "9b",
  device: "AUTO",
  width: appleDesktop ? 512 : 1024,
  height: appleDesktop ? 512 : 1024,
  steps: 4,
  guidance: 1,
  seed: 42,
  batchSize: 1,
  seedLocked: false,
  theme: "light",
};

function normalizeDevice(value: unknown): DeviceId {
  switch (
    String(value ?? "")
      .trim()
      .toUpperCase()
  ) {
    case "GPU":
    case "INTEL":
    case "INTEL_GPU":
    case "OPENVINO_GPU":
      return "INTEL_GPU";
    case "NVIDIA":
    case "CUDA":
    case "NVIDIA_GPU":
      return "NVIDIA_GPU";
    case "APPLE_GPU":
      return "APPLE_GPU";
    case "CPU":
      return "CPU";
    case "AUTO":
      return "AUTO";
    default:
      return "AUTO";
  }
}

function loadSettings(): StudioSettings {
  try {
    const raw =
      localStorage.getItem(SETTINGS_KEY) ??
      LEGACY_SETTINGS_KEYS.map((key) => localStorage.getItem(key)).find(
        Boolean,
      );
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<StudioSettings>;
    const merged = normalizeImageSettings({ ...DEFAULT_SETTINGS, ...parsed });
    const settings: StudioSettings = {
      prompt: merged.prompt,
      model: merged.model,
      device: normalizeDevice(merged.device),
      width: merged.width,
      height: merged.height,
      steps: merged.steps,
      guidance: merged.guidance,
      seed: merged.seed,
      batchSize: merged.batchSize,
      seedLocked: merged.seedLocked,
      ...(typeof merged.enhancerSystemPrompt === "string" && merged.enhancerSystemPrompt.trim()
        ? { enhancerSystemPrompt: merged.enhancerSystemPrompt.slice(0, 4000) }
        : {}),
      theme: merged.theme,
      loras: Array.isArray(merged.loras) ? merged.loras.filter((item) => item && typeof item.path === "string" && Number.isFinite(item.strength) && typeof item.enabled === "boolean").slice(0, 4) : [],
      lorasByModel: merged.lorasByModel,
    };
    saveSettings(settings);
    for (const key of LEGACY_SETTINGS_KEYS) localStorage.removeItem(key);
    return settings;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function saveSettings(settings: StudioSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // The app remains usable if storage is unavailable or full.
  }
}

function clearStoredSettings(): void {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index),
    );
    for (const key of keys) {
      if (key?.startsWith("fern-") || key?.startsWith("iris-")) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Reset still clears backend-managed data when browser storage is unavailable.
  }
}

function normalizeStartedAt(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return value > 1e12 ? value / 1000 : value;
}

function imageRecordChanged(previous: ImageRecord, next: ImageRecord): boolean {
  return (
    previous.mtime !== next.mtime ||
    previous.url !== next.url ||
    previous.unavailable !== next.unavailable ||
    previous.prompt !== next.prompt ||
    previous.seed !== next.seed ||
    previous.width !== next.width ||
    previous.height !== next.height ||
    previous.steps !== next.steps ||
    previous.guidance !== next.guidance ||
    previous.device !== next.device ||
    previous.generationTime !== next.generationTime
  );
}

const BACKEND_CONNECT_TIMEOUT_MS = 90_000;
const BACKEND_CONNECT_INTERVAL_MS = 500;

export function useStudio(computeDevice: "GPU" | "CPU" = "GPU") {
  const [ready, setReady] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [backendFailure, setBackendFailure] = useState<BackendFailure | null>(null);
  const backendConnection = useRef<AbortController | null>(null);
  const [workspace, setWorkspace] = useState(() =>
    loadThreadWorkspace(loadSettings()),
  );
  const activeThread = workspace.threads.find(
    (thread) => thread.id === workspace.activeId,
  )!;
  const settings = activeThread.settings;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const computeDeviceRef = useRef(computeDevice);
  computeDeviceRef.current = computeDevice;
  const [status, setStatus] = useState<FluxStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [persistenceError, setPersistenceError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const workspaceDirty = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [referenceImages, setReferenceImagesState] = useState<ReferenceAttachment[]>([]);
  const referenceImagesRef = useRef<ReferenceAttachment[]>([]);
  const referenceImage = referenceImages[0]?.dataUrl ?? "";
  const setReferenceImageState = useCallback((image: string) => {
    const next = image ? [{ dataUrl: image, label: "Reference image" }] : [];
    referenceImagesRef.current = next;
    setReferenceImagesState(next);
  }, []);
  const referenceLabel = referenceImages.length > 1 ? `${referenceImages.length} reference images` : referenceImages[0]?.label ?? activeThread.referenceLabel;
  const [referenceLoading, setReferenceLoading] = useState(true);
  const referenceRevision = useRef(0);
  const [preview, setPreviewState] = useState<ImageRecord | null>(null);
  const previewedJobIdRef = useRef("");
  const receivedImageStatus = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [pendingImage, setPendingImage] = useState(loadPendingImageRequest);
  const pendingImageRef = useRef(pendingImage);
  const [requestIssue, setRequestIssue] = useState<{ threadId: string; message: string } | null>(null);
  const forgetImageRequest = useCallback(() => {
    pendingImageRef.current = null;
    setPendingImage(null);
    try { savePendingImageRequest(null); } catch { /* The finished request can be checked again on reopen. */ }
  }, []);
  const [stopping, setStopping] = useState(false);
  const [localStartedAt, setLocalStartedAt] = useState<number | null>(null);
  const [resetRevision, setResetRevision] = useState(0);
  const settingsRef = useRef(settings);
  const previewRef = useRef(preview);
  const previousJobStatusRef = useRef<string>("idle");
  const refreshingRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const recheckImagesRef = useRef(false);
  const refreshRef = useRef<() => Promise<boolean | undefined>>(() => Promise.resolve(false));
  const imagePollingActiveRef = useRef(true);
  const [imagePollingActive, setImagePollingActiveState] = useState(true);
  settingsRef.current = settings;
  previewRef.current = preview;

  const commitWorkspace = useCallback(
    (update: (current: ThreadWorkspace) => ThreadWorkspace) => {
      const next = update(workspaceRef.current);
      workspaceRef.current = next;
      setWorkspace(next);
      workspaceDirty.current = true;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => {
        saveTimer.current = null;
        try {
          saveThreadWorkspace(workspaceRef.current);
          saveSettings(settingsRef.current);
          workspaceDirty.current = false;
          setPersistenceError(null);
        } catch {
          setPersistenceError(
            "Could not save your threads. Free local storage before closing Fern.",
          );
        }
      }, 250);
    },
    [],
  );
  useEffect(() => {
    const flush = () => {
      if (!workspaceDirty.current) return;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      try {
        saveThreadWorkspace(workspaceRef.current);
        saveSettings(settingsRef.current);
        workspaceDirty.current = false;
      } catch {
        setPersistenceError(
          "Could not save your threads. Free local storage before closing Fern.",
        );
      }
    };
    window.addEventListener("pagehide", flush);
    const hidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      flush();
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, []);

  const updateThreadSettings = useCallback(
    (id: string, patch: Partial<StudioSettings>) => {
      commitWorkspace((current) => ({
        ...current,
        threads: current.threads.map((thread) => {
          if (thread.id !== id)
            return patch.theme
              ? {
                  ...thread,
                  settings: { ...thread.settings, theme: patch.theme },
                }
              : thread;
          const nextSettings = { ...thread.settings, ...patch };
          if (patch.loras && supportsImageLoras(nextSettings.model)) {
            nextSettings.loras = thread.settings.loras;
            nextSettings.lorasByModel = { ...thread.settings.lorasByModel, [nextSettings.model]: patch.loras };
          }
          return {
            ...thread,
            settings: nextSettings,
            configured: thread.configured || (Object.keys(patch) as Array<keyof StudioSettings>).some((key) =>
              key !== "prompt" && key !== "theme" && !Object.is(thread.settings[key], patch[key])),
            updatedAt: thread.updatedAt,
            title: thread.title,
          };
        }),
      }));
    },
    [commitWorkspace],
  );

  const updateSettings = useCallback(
    (
      patch: Partial<StudioSettings>,
      threadId = workspaceRef.current.activeId,
    ) => {
      const nextPatch = { ...patch };
      setFieldErrors((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([key]) => !(key in nextPatch)),
        ),
      );
      setError(null);
      updateThreadSettings(threadId, nextPatch);
    },
    [updateThreadSettings],
  );

  useEffect(() => {
    const id = activeThread.id;
    const revision = ++referenceRevision.current;
    const owner = workspaceRef.current.threads.find((thread) => thread.id === id);
    const labels = owner ? expectedImageReferences(owner) : [];
    setReferenceImageState("");
    setReferenceLoading(true);
    readThreadReferences(id)
      .catch(() => labels.length ? [] : [{ dataUrl: "", label: "Saved reference" }])
      .then((saved) => restoreImageReferences(saved, labels))
      .then((images) => {
        if (
          workspaceRef.current.activeId === id &&
          referenceRevision.current === revision
        ) {
          referenceImagesRef.current = images;
          setReferenceImagesState(images);
        }
      })
      .finally(() => {
        if (
          workspaceRef.current.activeId === id &&
          referenceRevision.current === revision
        )
          setReferenceLoading(false);
      });
  }, [activeThread.id]);

  const setReferenceImages = useCallback(
    async (images: ReferenceAttachment[]) => {
      const id = activeThread.id;
      if (workspaceRef.current.activeId !== id) return;
      const revision = ++referenceRevision.current;
      const next = images.slice(0, 4);
      setReferenceLoading(true);
      try {
        // Persist the owning thread before exposing saved attachments. A reload
        // must not create a new first-run thread or abort an unfinished write.
        saveThreadWorkspace(workspaceRef.current);
        await writeThreadReference(id, next);
        commitWorkspace((current) => ({
          ...current,
          threads: current.threads.map((thread) => thread.id === id ? {
            ...thread,
            referenceLabel: next.length > 1 ? `${next.length} reference images` : next[0]?.label ?? "No reference image.",
            referenceLabels: next.map(({ label }) => label),
          } : thread),
        }));
        if (workspaceRef.current.activeId === id && referenceRevision.current === revision) {
          referenceImagesRef.current = next;
          setReferenceImagesState(next);
        }
      } catch {
        if (workspaceRef.current.activeId === id && referenceRevision.current === revision) {
          setError("Could not save the reference images for this thread.");
        }
      } finally {
        if (workspaceRef.current.activeId === id && referenceRevision.current === revision) {
          setReferenceLoading(false);
        }
      }
    },
    [activeThread.id, commitWorkspace],
  );
  const setPreview = useCallback(
    (image: ImageRecord | null) => {
      setPreviewState(image);
      commitWorkspace((current) => ({
        ...current,
        threads: current.threads.map((thread) =>
          thread.id === current.activeId
            ? {
                ...thread,
                previewName: image?.name ?? null,
                imageNames: image
                  ? [...new Set([...thread.imageNames, image.name])]
                  : thread.imageNames,
              }
            : thread,
        ),
      }));
    },
    [commitWorkspace],
  );

  const selectThread = useCallback(
    (id: string, image?: ImageRecord) => {
      const thread = workspaceRef.current.threads.find(
        (candidate) => candidate.id === id,
      );
      if (!thread) return;
      const switching = id !== workspaceRef.current.activeId;
      if (!switching && !image) return;
      commitWorkspace((current) => ({
        ...current,
        activeId: id,
        threads: image ? current.threads.map((candidate) =>
          candidate === thread ? { ...candidate, previewName: image.name } : candidate,
        ) : current.threads,
      }));
      setPreviewState(image ?? null);
      if (!switching) return;
      setReferenceImageState("");
      setReferenceLoading(true);
      setError(null);
    },
    [commitWorkspace],
  );

  const newThread = useCallback(() => {
    const current = workspaceRef.current;
    const previous = current.threads.find(
      (thread) => thread.id === current.activeId,
    )!;
    const untouched = current.threads.find((thread) => !thread.archived && !hasImageThreadWork(thread) &&
      (thread.id !== current.activeId || !referenceImagesRef.current.length));
    if (untouched) {
      if (untouched.id === current.activeId) commitWorkspace((workspace) => workspace);
      else selectThread(untouched.id);
      setError(null);
      return untouched.id;
    }
    const thread = createImageThread(previous.settings);
    commitWorkspace((value) => ({
      ...value,
      activeId: thread.id,
      threads: [thread, ...value.threads],
    }));
    setPreviewState(null);
    setReferenceImageState("");
    setReferenceLoading(true);
    setError(null);
    return thread.id;
  }, [commitWorkspace, selectThread]);

  const renameThread = useCallback(
    (id: string, title: string) => {
      const trimmed = title.trim().slice(0, 80);
      if (!trimmed) return;
      commitWorkspace((current) => ({
        ...current,
        threads: current.threads.map((thread) =>
          thread.id === id
            ? { ...thread, title: trimmed, renamed: true }
            : thread,
        ),
      }));
    },
    [commitWorkspace],
  );

  const deleteThread = useCallback(
    async (id: string) => {
      if (
        submitting ||
        pendingImageRef.current?.threadId === id ||
        (status?.job.status === "running" && status.job.threadId === id)
      )
        return false;
      const removed = workspaceRef.current.threads.find(
        (thread) => thread.id === id,
      );
      if (!removed) return false;
      try {
        const names = await deleteThreadAssets(id, removed.imageNames);
        await writeThreadReference(id, "");
        commitWorkspace((current) => {
          const remaining = current.threads
            .filter((thread) => thread.id !== id)
            .map((thread) => ({
              ...thread,
              imageNames: thread.imageNames.filter(
                (name) => !names.includes(name),
              ),
              previewName: names.includes(thread.previewName ?? "")
                ? null
                : thread.previewName,
            }));
          if (!remaining.length)
            remaining.push(
              createImageThread({
                ...DEFAULT_SETTINGS,
                theme: removed.settings.theme,
              }),
            );
          return {
            activeId:
              current.activeId === id ? remaining[0].id : current.activeId,
            threads: remaining,
          };
        });
        setStatus((current) =>
          current
            ? {
                ...current,
                images: current.images.filter(
                  (image) => !names.includes(image.name),
                ),
                job:
                  current.job.threadId === id
                    ? { ...current.job, threadId: null, output: null, logs: [] }
                    : current.job,
              }
            : current,
        );
        if (names.includes(previewRef.current?.name ?? ""))
          setPreviewState(null);
        return true;
      } catch (error) {
        notify(
          error instanceof Error
            ? error.message
            : "Could not delete this thread. Try again.",
          "error",
        );
        return false;
      }
    },
    [commitWorkspace, status?.job.status, status?.job.threadId, submitting],
  );

  const refresh = useCallback(async () => {
    const connection = backendConnection.current?.signal;
    if (!connection || connection.aborted) return false;
    if (refreshingRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    refreshingRef.current = true;
    refreshQueuedRef.current = false;
    const recheck = recheckImagesRef.current;
    recheckImagesRef.current = false;
    const requestedDevice = computeDeviceRef.current === "CPU" ? "CPU" : "AUTO";
    const requestedModel = settingsRef.current.model;
    const waiting = pendingImageRef.current;
    const polledAt = Date.now();

    try {
      const data = await fetchStatus(
        requestedDevice,
        requestedModel,
        imagePollingActiveRef.current,
        waiting,
        connection,
        recheck,
      );
      if (connection.aborted) return false;
      if (
        requestedDevice !== (computeDeviceRef.current === "CPU" ? "CPU" : "AUTO") ||
        requestedModel !== settingsRef.current.model
      ) {
        refreshQueuedRef.current = true;
        return false;
      }
      setStatus((current) => reuseUnchangedStatus(current, data));
      setConnectionError(null);
      const firstStatus = !receivedImageStatus.current;
      receivedImageStatus.current = true;

      let recovered = null;
      if (waiting && waiting === pendingImageRef.current) {
        const job = data.requestJob ?? (data.job.id === waiting.id && data.job.threadId === waiting.threadId ? data.job : null);
        if (job && job.status !== "running") {
          recovered = job;
          if (job.status === "interrupted") {
            const saved = job.savedCount ?? 0;
            const partial = saved ? ` ${saved} ${saved === 1 ? "image was" : "images were"} saved.` : "";
            setRequestIssue({ threadId: waiting.threadId, message: `Image generation was interrupted.${partial} Generate again to retry.` });
          } else if (job.status === "failed" && job.error) {
            setRequestIssue({ threadId: waiting.threadId, message: job.error });
          }
          forgetImageRequest();
        } else if (!job && polledAt >= waiting.admitBefore) {
          setRequestIssue({ threadId: waiting.threadId, message: "The image request expired before it could start. Generate again to retry." });
          forgetImageRequest();
        }
      }

      const selected = workspaceRef.current.threads.find(
        (thread) => thread.id === workspaceRef.current.activeId,
      )!;
      const imageNames = new Set(selected.imageNames);
      const images = data.images.filter(
        (image) => image.threadId === selected.id || imageNames.has(image.name),
      );
      const output = recovered?.output ?? data.job.output;
      const outputJobId = recovered?.output ? recovered.id : data.job.id;
      if (output && outputJobId !== previewedJobIdRef.current) {
        previewedJobIdRef.current = outputJobId ?? "";
        const owner = workspaceRef.current.threads.find((thread) => thread.id === output.threadId);
        // A completed job can remain in the service snapshot after a renderer reload.
        const keepSavedPreview = firstStatus && !recovered && data.job.status !== "running" && owner?.previewName;
        if (owner && !keepSavedPreview) {
          commitWorkspace((current) => ({
            ...current,
            threads: current.threads.map((thread) =>
              thread.id === owner.id
                ? { ...thread, previewName: output.name, updatedAt: Date.now() }
                : thread,
            ),
          }));
        }
        if (!keepSavedPreview && output.threadId === selected.id) {
          setPreviewState(output);
          return true;
        }
      }
      const currentPreview = previewRef.current;
      const refreshed = images.find(
        (image) => image.name === currentPreview?.name,
      );
      if (refreshed && currentPreview) {
        if (imageRecordChanged(currentPreview, refreshed))
          setPreviewState(refreshed);
      } else {
        setPreviewState(
          images.find((image) => image.name === selected.previewName) ??
            images[0] ??
            null,
        );
      }
      return true;
    } catch (err) {
      if (connection.aborted) return false;
      const message =
        err instanceof Error ? err.message : "Status refresh failed";
      if (err instanceof DOMException && err.name === "AbortError") return false;
      if (
        (err instanceof DOMException && err.name === "TimeoutError") ||
        message.toLowerCase().includes("signal timed out")
      ) {
        setConnectionError(null);
        return false;
      }
      setConnectionError((current) =>
        current === message ? current : message,
      );
      return false;
    } finally {
      refreshingRef.current = false;
      if (refreshQueuedRef.current) {
        refreshQueuedRef.current = false;
        queueMicrotask(() => void refreshRef.current());
      }
    }
  }, [commitWorkspace, forgetImageRequest]);
  refreshRef.current = refresh;
  const recheckImages = useCallback(() => {
    recheckImagesRef.current = true;
    return refresh();
  }, [refresh]);

  const setImagePollingActive = useCallback((active: boolean) => {
    if (imagePollingActiveRef.current === active) return;
    imagePollingActiveRef.current = active;
    setImagePollingActiveState(active);
    if (active) invalidateImages();
  }, []);

  const connectBackend = useCallback(async (signal?: AbortSignal) => {
    setConnecting(true);
    setError(null);

    const deadline = Date.now() + BACKEND_CONNECT_TIMEOUT_MS;
    while (!signal?.aborted && Date.now() < deadline) {
      try {
        const connected = await refresh();
        if (signal?.aborted) return false;
        if (connected) {
          setConnecting(false);
          return true;
        }
      } catch (err) {
        if (signal?.aborted) return false;
        const message =
          err instanceof Error ? err.message : "Backend connection failed";
        if (
          !message.includes("fetch") &&
          !message.includes("Failed to fetch")
        ) {
          setError(message);
          setConnecting(false);
          return false;
        }
      }
      await new Promise((resolve) =>
        setTimeout(resolve, BACKEND_CONNECT_INTERVAL_MS),
      );
    }

    if (signal?.aborted) return false;
    setConnecting(false);
    setError(
      "Timed out waiting for the Fern AI backend. Quit other Fern instances and try again.",
    );
    return false;
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    let reportedFailure = false;
    let connectedUrl: string | null = null;
    let connection: AbortController | undefined;
    const connected = (url: string) => {
      if (cancelled || connectedUrl === url) return;
      connection?.abort();
      connection = new AbortController();
      backendConnection.current = connection;
      connectedUrl = url;
      reportedFailure = false;
      setApiBaseUrl(url);
      setBackendFailure(null);
      setReady(true);
      void connectBackend(connection.signal);
    };
    const failed = (message: string, stage: BackendFailureStage = "startup") => {
      if (cancelled) return;
      connection?.abort();
      reportedFailure = true;
      connectedUrl = null;
      setBackendFailure({ message, stage });
      setReady(false);
      setStatus((current) => current?.job.status === "running" ? { ...current, job: { ...current.job, status: "idle" } } : current);
      setConnecting(false);
    };
    void window.studio.getApiBaseUrl().then(connected, (err: unknown) => {
      if (!reportedFailure) failed(err instanceof Error ? err.message : "Could not start Fern’s local service.");
    });
    const unsubscribeUrl = window.studio.onApiBaseUrl(connected);
    const unsubscribeError = window.studio.onBackendError(failed);

    return () => {
      cancelled = true;
      connection?.abort();
      unsubscribeUrl();
      unsubscribeError();
    };
  }, [connectBackend]);

  const restartBackend = useCallback(async () => {
    if (!window.studio.retryBackend) return;
    setBackendFailure(null);
    setConnectionError(null);
    setConnecting(true);
    try {
      await window.studio.retryBackend();
    } catch (error) {
      setBackendFailure({ message: error instanceof Error ? error.message : "Could not restart Fern’s local service.", stage: "startup" });
      setConnecting(false);
    }
  }, []);

  const running = ready && status?.job.status === "running";
  const runtimeStatus = status?.runtime ?? null;
  const runtimeLoading =
    runtimeStatus?.status === "pending" || runtimeStatus?.status === "loading";
  const runtimeNeedsAttention =
    runtimeStatus?.status === "blocked" || runtimeStatus?.status === "failed";
  const runtimeDialogOpen = runtimeLoading || runtimeNeedsAttention;

  useEffect(() => {
    if (!ready) return;
    const intervalMs = running || pendingImage ? 750 : imagePollingActive || runtimeLoading ? 3000 : 12000;
    const timer = setInterval(() => {
      if (document.hidden && !running && !pendingImage) return;
      void refresh();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [imagePollingActive, pendingImage, ready, refresh, running, runtimeLoading]);

  useEffect(() => {
    if (ready) void refresh();
  }, [activeThread.id, computeDevice, ready, refresh, settings.model]);

  useEffect(() => {
    if (running) return;
    setLocalStartedAt(null);
  }, [running]);

  useEffect(() => {
    const jobStatus = status?.job.status;
    if (!jobStatus) return;
    const previousStatus = previousJobStatusRef.current;
    if (previousStatus === "running" && jobStatus === "cancelled") {
      const title =
        workspaceRef.current.threads.find(
          (thread) => thread.id === status.job.threadId,
        )?.title ?? "Thread";
      notify(`${title}: generation stopped.`, "info");
    } else if (previousStatus === "running" && jobStatus === "complete") {
      const title =
        workspaceRef.current.threads.find(
          (thread) => thread.id === status.job.threadId,
        )?.title ?? "Thread";
      notify(`${title}: generation complete.`, "success", {
        label: "View images",
        run: () =>
          window.dispatchEvent(
            new CustomEvent("fern-open-thread", {
              detail: status.job.threadId,
            }),
          ),
      });
    } else if (previousStatus === "running" && jobStatus === "failed") {
      const title =
        workspaceRef.current.threads.find(
          (thread) => thread.id === status.job.threadId,
        )?.title ?? "Thread";
      notify(`${title}: ${status.job.error ?? "Generation failed."}`, "error", {
        label: "View thread",
        run: () =>
          window.dispatchEvent(
            new CustomEvent("fern-open-thread", {
              detail: status.job.threadId,
            }),
          ),
      });
    }
    previousJobStatusRef.current = jobStatus;
  }, [status?.job.error, status?.job.status]);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute(
        "content",
        settings.theme === "dark" ? "#111111" : "#fafafa",
      );
    void window.studio.setTheme(settings.theme);
  }, [settings.theme]);

  useEffect(() => {
    const unsubscribe = window.studio.onThemeChanged((theme) => {
      updateSettings({ theme });
    });
    return unsubscribe;
  }, [updateSettings]);

  const modelInstalled = Boolean(
    status?.model.runtimeReady &&
    status.model.selectedModel === (settings.model ?? "9b"),
  );

  const retryRuntime = useCallback(async () => {
    setError(null);
    setNotice(null);
    await refresh();
  }, [refresh]);

  const chooseDevice = useCallback(
    (device: DeviceId) => {
      updateSettings({ device });
      setError(null);
      setNotice(null);
    },
    [updateSettings],
  );

  const generate = useCallback(async () => {
    const connection = backendConnection.current?.signal;
    if (!ready || connecting || !connection || connection.aborted || submitting || running || referenceLoading ||
      pendingImageRef.current || referenceImagesRef.current.some(({ dataUrl }) => !dataUrl)) return;
    const generationThreadId = workspaceRef.current.activeId;
    if (!settings.prompt.trim()) {
      setError("Prompt is required.");
      return;
    }
    const maxReferences = maxReferenceImages(settings.model);
    if (referenceImages.length > maxReferences) {
      setError(maxReferences ? `This model supports up to ${maxReferences} reference image${maxReferences === 1 ? "" : "s"}. Remove extra attachments or select Klein.` : "This model generates from text only. Remove the references or select Klein to edit them.");
      return;
    }
    const invalid: Record<string, string> = {};
    const limits = imageDimensionLimits(settings.model, status?.model);
    const dimensionMultiple = limits.multiple;
    for (const key of ["width", "height"] as const) {
      const value = settings[key];
      if (
        !Number.isInteger(value) ||
        value < limits.minimum ||
        value > limits.maximum ||
        value % dimensionMultiple !== 0
      )
        invalid[key] = `Use a multiple of ${dimensionMultiple} between ${limits.minimum} and ${limits.maximum}.`;
    }
    const maximumSteps = fixedImagePreset(settings.model)?.maximumSteps ?? 50;
    if (
      !Number.isInteger(settings.steps) ||
      settings.steps < 1 ||
      settings.steps > maximumSteps
    )
      invalid.steps = `Use 1 to ${maximumSteps.toLocaleString()} whole steps.`;
    if (
      !Number.isFinite(settings.guidance) ||
      settings.guidance < 0 ||
      settings.guidance > (settings.model?.startsWith("custom-") ? 20 : 10)
    )
      invalid.guidance = `Use guidance from 0 to ${settings.model?.startsWith("custom-") ? 20 : 10}.`;
    if (!Number.isSafeInteger(settings.seed))
      invalid.seed = "Use a whole-number seed.";
    const loras = selectedImageLoras(settings);
    if (loras.some((lora) => !Number.isFinite(lora.strength) || lora.strength < -4 || lora.strength > 4))
      invalid.loras = "Use LoRA strengths between -4 and 4.";
    if (
      !Number.isInteger(settings.batchSize) ||
      settings.batchSize < 1 ||
      settings.batchSize > 4
    )
      invalid.batchSize = "Choose 1–4 images.";
    setFieldErrors(invalid);
    if (Object.keys(invalid).length) {
      window.dispatchEvent(
        new CustomEvent("fern-validation", { detail: Object.keys(invalid)[0] }),
      );
      return;
    }

    const now = Date.now();
    const request: PendingImageRequest = {
      id: `${now}-${crypto.randomUUID().slice(0, 8)}`, threadId: generationThreadId, admitBefore: now + IMAGE_REQUEST_TIMEOUT_MS,
    };
    try {
      saveThreadWorkspace(workspaceRef.current);
      savePendingImageRequest(request);
    } catch {
      setError("Could not save this image request. Free local storage before generating.");
      return;
    }
    pendingImageRef.current = request;
    setPendingImage(request);
    setRequestIssue(null);
    setSubmitting(true);
    setError(null);
    setNotice(null);
    setLocalStartedAt(Date.now() / 1000);

    const payload: GenerationPayload = {
      requestId: request.id,
      admitBefore: request.admitBefore,
      thread_id: generationThreadId,
      prompt: settings.prompt.trim(),
      model: settings.model ?? "9b",
      device: computeDevice === "CPU" ? "CPU" : "AUTO",
      width: settings.width,
      height: settings.height,
      steps: settings.steps,
      guidance: settings.guidance,
      seed: settings.seedLocked
        ? settings.seed
        : Math.floor(Math.random() * 1_000_000_000),
      batch_size: settings.batchSize,
      loras: loras.map(({ path, strength, enabled }) => ({ path, strength, enabled })),
    };

    if (referenceImages.length) {
      payload.reference_images = referenceImages.map((image) => image.dataUrl);
    }

    try {
      const job = await startGeneration(payload, connection);
      if (connection.aborted) return;
      if ((!job || job.id !== request.id) && pendingImageRef.current === request) forgetImageRequest();
      commitWorkspace((current) => ({
        ...current,
        threads: current.threads.map((thread) =>
          thread.id === generationThreadId && !thread.renamed
            ? { ...thread, title: threadTitle(payload.prompt), renamed: true }
            : thread,
        ),
      }));
      if (!settings.seedLocked) {
        updateThreadSettings(generationThreadId, {
          seed: Math.floor(Math.random() * 1_000_000_000),
        });
      }
      await refresh();
    } catch (err) {
      if (connection.aborted) return;
      if (err instanceof ApiResponseError && err.status >= 400 && err.status < 500) {
        if (pendingImageRef.current === request) forgetImageRequest();
        setError(err.message);
      } else {
        await refresh();
      }
    } finally {
      setSubmitting(false);
    }
  }, [
    referenceImages,
    referenceLoading,
    commitWorkspace,
    forgetImageRequest,
    refresh,
    running,
    computeDevice,
    connecting,
    ready,
    settings,
    submitting,
    updateThreadSettings,
  ]);

  useEffect(() => {
    if (!running) setStopping(false);
  }, [running]);

  const stopGeneration = useCallback(async () => {
    const jobId = status?.job.id;
    const connection = backendConnection.current?.signal;
    if (!running || stopping || !jobId || !connection || connection.aborted) return;
    setStopping(true);
    setError(null);
    setNotice("Stopping generation...");
    try {
      await requestStopGeneration(jobId, connection);
      if (!connection.aborted) await refresh();
    } catch (err) {
      if (connection.aborted) return;
      setError(
        err instanceof Error ? err.message : "Could not stop generation",
      );
      setStopping(false);
    }
  }, [refresh, running, status?.job.id, stopping]);

  const dismissNotice = useCallback(() => {
    setNotice(null);
  }, []);

  const remixImage = useCallback(
    async (image: ImageRecord) => {
      const source = workspaceRef.current.threads.find(
        (thread) => thread.id === image.threadId,
      );
      const thread = createImageThread(normalizeImageSettings({
        ...settingsRef.current,
        prompt: image.prompt ?? "",
        seed: image.seed ?? 42,
        seedLocked: true,
        width: image.width ?? 1024,
        height: image.height ?? 1024,
        steps: image.steps ?? 4,
        guidance: image.guidance ?? 1,
        model: (image.model ?? (image.modelPath?.includes("4b") ? "4b" : "9b")) as StudioSettings["model"],
        device: normalizeDevice(image.device),
        batchSize: 1,
      }));
      thread.settings.prompt = image.prompt ?? "";
      thread.title = `${threadTitle(image.prompt ?? source?.title ?? "Image")} · variation`;
      thread.renamed = true;
      thread.imageNames = [image.name];
      thread.previewName = image.name;
      const referenceUrls = image.referenceUrls?.length ? image.referenceUrls : image.referenceUrl ? [image.referenceUrl] : [];
      if (referenceUrls.length) {
        const references = await Promise.all(referenceUrls.slice(0, 4).map(async (referenceUrl, index) => {
          const label = `Original reference ${index + 1}`;
          try {
            const response = await fetch(resolveAssetUrl(referenceUrl), { signal: AbortSignal.timeout(10_000) });
            if (response.ok) {
              const blob = await response.blob();
              return { label, dataUrl: await readReference(new File([blob], label, { type: blob.type })) };
            }
          } catch { /* Preserve the numbered slot when the original cannot be opened. */ }
          return { label, dataUrl: "" };
        }));
        thread.referenceLabels = references.map(({ label }) => label);
        thread.referenceLabel = `Original render · ${references.length} reference${references.length === 1 ? "" : "s"}`;
        try {
          await writeThreadReference(thread.id, references);
        } catch {
          notify("Could not save the original references for this variation.", "error");
        }
      } else if (image.referenceUsed) {
        thread.referenceLabels = ["Original reference"];
        thread.referenceLabel = "Original reference";
      } else if (image.referenceUsed === undefined) {
        notify(
          "Reference history is unavailable for this image. The variation starts without a reference.",
          "info",
        );
      }
      commitWorkspace((current) => ({
        ...current,
        activeId: thread.id,
        threads: [thread, ...current.threads],
      }));
      setReferenceImageState("");
      setReferenceLoading(true);
      setPreviewState(image);
      setError(null);
    },
    [commitWorkspace],
  );

  const archiveThread = useCallback(
    (id: string) => {
      commitWorkspace((current) => ({
        ...current,
        threads: current.threads.map((thread) =>
          thread.id === id ? { ...thread, archived: !thread.archived } : thread,
        ),
      }));
    },
    [commitWorkspace],
  );

  const deleteImage = useCallback(
    async (image: ImageRecord, recordOnly = Boolean(image.unavailable)) => {
      if (!recordOnly) await window.studio.deleteOutputImage(image.name);
      await dismissImageRecord(image.name, recordOnly);
      invalidateImages();
      setStatus((current) =>
        current
          ? {
              ...current,
              images: current.images.filter((item) => item.name !== image.name),
              job: {
                ...current.job,
                output:
                  current.job.output?.name === image.name
                    ? null
                    : current.job.output,
              },
            }
          : current,
      );
      commitWorkspace((current) => ({
        ...current,
        threads: current.threads.map((thread) => ({
          ...thread,
          imageNames: thread.imageNames.filter((name) => name !== image.name),
          previewName:
            thread.previewName === image.name ? null : thread.previewName,
        })),
      }));
      if (previewRef.current?.name === image.name) setPreviewState(null);
      await refresh();
    },
    [commitWorkspace, refresh],
  );

  const resetLocalData = useCallback(async () => {
    if (running || submitting || pendingImageRef.current) {
      throw new Error("Wait for the current generation to finish.");
    }
    await Promise.all([
      clearLocalData(),
      writeThreadReference(null, ""),
      window.studio.clearWebCache().catch(() => undefined),
    ]);
    clearStoredSettings();
    const thread = createImageThread({
      ...DEFAULT_SETTINGS,
      theme: settingsRef.current.theme,
    });
    commitWorkspace(() => ({ activeId: thread.id, threads: [thread] }));
    setReferenceImageState("");
    setPreviewState(null);
    previewedJobIdRef.current = "";
    setError(null);
    setNotice(null);
    setRequestIssue(null);
    setResetRevision((value) => value + 1);
    await refresh();
  }, [commitWorkspace, refresh, running, submitting]);

  const startedAt = useMemo(() => {
    if (!running) return null;
    return normalizeStartedAt(status?.job.startedAt) ?? normalizeStartedAt(localStartedAt);
  }, [localStartedAt, running, status?.job.startedAt]);

  const threadImages = useMemo(() => {
    const imageNames = new Set(activeThread.imageNames);
    return (status?.images ?? []).filter(
      (image) => image.threadId === activeThread.id || imageNames.has(image.name),
    );
  }, [status?.images, activeThread.id, activeThread.imageNames]);

  type ThreadRow = Pick<typeof activeThread, "id" | "title" | "archived" | "updatedAt"> & { hasWork: boolean };
  const navigationCache = useRef<{ source: ThreadRow[]; sorted: ThreadRow[] } | null>(null);
  const threads = useMemo(() => {
    const previous = navigationCache.current;
    const source = workspace.threads.map((thread, index) => {
      const hasWork = hasImageThreadWork(thread);
      const row = previous?.source[index];
      if (row && row.id === thread.id && row.title === thread.title &&
          row.archived === thread.archived && row.updatedAt === thread.updatedAt && row.hasWork === hasWork) {
        return row;
      }
      const { id, title, archived, updatedAt } = thread;
      return { id, title, archived, updatedAt, hasWork };
    });
    if (previous && previous.source.length === source.length &&
        source.every((row, index) => row === previous.source[index])) {
      return previous.sorted;
    }
    const sorted = [...source].sort((a, b) => b.updatedAt - a.updatedAt);
    navigationCache.current = { source, sorted };
    return sorted;
  }, [workspace.threads]);

  const searchThreads = useCallback(() => {
    const excerpts = new Map(workspace.threads.map((thread) => [thread.id, thread.settings.prompt.trim().slice(0, 160)]));
    return threads.map((thread) => ({ ...thread, excerpt: excerpts.get(thread.id) }));
  }, [threads, workspace.threads]);

  return {
    threads,
    workspaceSnapshot: () => workspaceRef.current,
    searchThreads,
    activeThread,
    threadImages,
    activeThreadRunning: running && status?.job.threadId === activeThread.id,
    referenceLoading,
    newThread,
    selectThread,
    renameThread,
    deleteThread,
    ready,
    connecting,
    backendFailure,
    restartBackend: window.studio.retryBackend ? restartBackend : undefined,
    settings,
    updateSettings,
    status,
    error: persistenceError ?? connectionError ?? error ?? (requestIssue?.threadId === activeThread.id ? requestIssue.message : null),
    connectionError,
    fieldErrors,
    dismissError: () => {
      setError(null);
      setConnectionError(null);
      setPersistenceError(null);
      setRequestIssue(null);
    },
    archiveThread,
    deleteImage,
    notice,
    dismissNotice,
    referenceImage,
    referenceImages,
    setReferenceImages,
    referenceLabel,
    preview,
    setPreview,
    submitting: submitting || (ready && !!pendingImage && !running),
    checkingPreviousRender: ready && !!pendingImage && !running && !submitting,
    stopping,
    running,
    runtimeLoading,
    runtimeNeedsAttention,
    runtimeDialogOpen,
    runtimeStatus,
    modelInstalled,
    startedAt,
    generate,
    stopGeneration,
    remixImage,
    resetLocalData,
    resetRevision,
    refresh,
    recheckImages,
    setImagePollingActive,
    retryRuntime,
    chooseDevice,
    reconnect: connectBackend,
  };
}
