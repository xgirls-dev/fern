import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiResponseError, fetchVideoStatus, mutateVideo, VIDEO_REQUEST_TIMEOUT_MS, type VideoSnapshot } from "../lib/api";
import { validateReference, type ReferenceAttachment } from "../lib/reference";
import { notify } from "../lib/notifications";
import { readThreadReferences, writeThreadReference } from "../lib/threads";
import {
  createVideoThread, loadPendingVideoRequest, loadVideoThreads, PREVIOUS_VIDEO_THREAD,
  savePendingVideoRequest, saveVideoThreads, videoThreadTitle, type PendingVideoRequest, type VideoThread,
} from "../lib/videoThreads";

export const MIN_VIDEO_STEPS = 1;
export const MAX_VIDEO_STEPS = 20;

type VideoReference = ReferenceAttachment | "unavailable" | null;

export function alignVideoDimension(value: number, step: number): number {
  return Math.max(256, Math.min(1280, Math.ceil(value / step) * step));
}

export const VIDEO_ASPECT_RATIOS = [
  { value: "auto", label: "Auto (match image)", ratioW: 0, ratioH: 0 },
  { value: "1:1", label: "1:1 Square", ratioW: 1, ratioH: 1 },
  { value: "16:9", label: "16:9 Landscape", ratioW: 16, ratioH: 9 },
  { value: "9:16", label: "9:16 Portrait", ratioW: 9, ratioH: 16 },
  { value: "4:3", label: "4:3 Landscape", ratioW: 4, ratioH: 3 },
  { value: "3:4", label: "3:4 Portrait", ratioW: 3, ratioH: 4 },
  { value: "custom", label: "Custom dimensions", ratioW: 0, ratioH: 0 },
] as const;

export function dimensionsForAspect(ratioW: number, ratioH: number, targetPixels: number, step: number): { width: number; height: number } {
  const safeStep = Math.max(16, step || 16);
  const scale = Math.sqrt(Math.max(65536, targetPixels) / Math.max(1, ratioW * ratioH));
  const width = Math.max(256, Math.min(1280, Math.round((ratioW * scale) / safeStep) * safeStep));
  const height = Math.max(256, Math.min(1280, Math.round((ratioH * scale) / safeStep) * safeStep));
  return { width, height };
}

export function useVideo(ready: boolean, visible: boolean, computeDevice: "AUTO" | "GPU" | "CPU" = "AUTO") {
  const [snapshot, setSnapshot] = useState<VideoSnapshot>();
  const [workspace, setWorkspace] = useState(loadVideoThreads);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const { activeId, threads } = workspace;
  const draft = threads.find((thread) => thread.id === activeId) ?? threads[0];
  const { prompt, seed, selectedModelId, selectedFrames, stepOverride, qualityPreset, enableAudio, aspectPreset, width, height } = draft;
  const [references, setReferences] = useState<Record<string, VideoReference>>({});
  const savedReference = references[activeId];
  const reference = savedReference === "unavailable" ? undefined : savedReference ?? undefined;
  const referenceUnavailable = savedReference === "unavailable";
  const loadingReference = !Object.hasOwn(references, activeId);
  const [threadError, setThreadError] = useState<{ id: string; message: string }>();
  const error = threadError?.id === activeId ? threadError.message : "";
  const setError = (message: string) => setThreadError({ id: activeId, message });
  const [connectionError, setConnectionError] = useState("");
  const [mutating, setMutating] = useState(false);
  const [rememberedRequest, setRememberedRequest] = useState(loadPendingVideoRequest);
  const pendingRequest = useRef(rememberedRequest);
  const rememberRequest = useCallback((request: PendingVideoRequest | null) => {
    pendingRequest.current = request;
    setRememberedRequest(request);
    try { savePendingVideoRequest(request); } catch { /* The current window can still track the request. */ }
  }, []);
  const [statusConfirmed, setStatusConfirmed] = useState(false);
  const [interruptedThreadId, setInterruptedThreadId] = useState<string | null>(null);
  const operation = useRef<number | null>(null);
  const revision = useRef(0);
  const needsHistory = useRef(false);
  const referenceRevision = useRef(0);
  const removedThreadIds = useRef(new Set<string>());
  const job = snapshot?.job;
  const jobId = job?.id;
  const jobThreadId = jobId ? job?.threadId ?? PREVIOUS_VIDEO_THREAD : null;
  const checkingReceipt = !!rememberedRequest && rememberedRequest.id !== jobId;
  const pending = mutating || checkingReceipt;
  const activeJob = jobThreadId === activeId ? job : undefined;
  const activeClips = snapshot?.clips.filter((clip) => (clip.threadId ?? PREVIOUS_VIDEO_THREAD) === activeId);
  const hasPreviousClips = snapshot?.clips.some((clip) => !clip.threadId || clip.threadId === PREVIOUS_VIDEO_THREAD);
  const namedThreads = hasPreviousClips ? threads.map((thread) => (
    thread.id === PREVIOUS_VIDEO_THREAD && !thread.renamed && !thread.prompt.trim()
      ? { ...thread, title: "Previous clips" } : thread
  )) : threads;
  const activeThread = namedThreads.find((thread) => thread.id === activeId) ?? draft;
  const models = snapshot?.models ?? (snapshot?.model ? [snapshot.model] : []);
  const activeModel = (selectedModelId
    ? models.find((m) => (m.id ?? m.selectedModel) === selectedModelId)
    : undefined)
    ?? models.find((m) => m.runtimeReady)
    ?? snapshot?.model;
  const modelId = activeModel?.id ?? activeModel?.selectedModel ?? "wan22-turbo";
  const format = activeModel?.videoFormat;
  const frames = selectedFrames !== undefined && format?.frameOptions.includes(selectedFrames)
    ? selectedFrames : format?.defaultFrames;
  const qualityPresets = format?.qualityPresets ?? [];
  const hasResolutionPresets = qualityPresets.some((preset) => preset.targetPixels !== undefined);
  const activeQuality = qualityPresets.find((preset) => preset.id === qualityPreset)
    ?? qualityPresets.find((preset) => preset.id === "balanced")
    ?? qualityPresets[0];
  const suggestedSteps = activeQuality?.steps ?? format?.defaultSteps;
  const steps = stepOverride ? Number(stepOverride) : suggestedSteps;
  const stepsValid = steps === undefined || (Number.isInteger(steps) && steps >= MIN_VIDEO_STEPS && steps <= MAX_VIDEO_STEPS);
  const dimensionStep = format?.dimensionStep ?? 16;
  const targetPixels = activeQuality?.targetPixels
    ?? (format ? format.width * format.height : 512 * 320);
  const selectedRatio = VIDEO_ASPECT_RATIOS.find((item) => item.value === aspectPreset);
  const resolvedDims = aspectPreset === "custom"
    ? { width: alignVideoDimension(width, dimensionStep), height: alignVideoDimension(height, dimensionStep) }
    : selectedRatio && selectedRatio.ratioW > 0 && selectedRatio.ratioH > 0
      ? dimensionsForAspect(selectedRatio.ratioW, selectedRatio.ratioH, targetPixels, dimensionStep)
      : !reference && format
        ? dimensionsForAspect(format.width, format.height, targetPixels, dimensionStep)
        : null;
  const running = job?.status === "running" || job?.status === "stopping";
  const available = ready && statusConfirmed;

  useEffect(() => {
    try { saveVideoThreads(workspace); }
    catch { notify("Could not save video threads.", "error"); }
  }, [workspace]);

  useEffect(() => {
    if (!loadingReference) return;
    const version = referenceRevision.current;
    let current = true;
    const finish = (attachment: VideoReference) => {
      if (!current || version !== referenceRevision.current) return;
      setReferences((old) => Object.hasOwn(old, activeId) ? old : { ...old, [activeId]: attachment });
    };
    void readThreadReferences(activeId).then(async ([saved]) => {
      if (!saved) {
        finish(draft.referenceLabel ? "unavailable" : null);
      } else if (/^data:image\/(?:png|jpeg|webp);base64,/i.test(saved.dataUrl)) {
        await validateReference(saved.dataUrl);
        finish(saved);
      } else {
        finish("unavailable");
      }
    }).catch(() => finish("unavailable"));
    return () => { current = false; };
  }, [activeId, draft.referenceLabel, loadingReference]);

  const newThread = useCallback(() => {
    const thread = createVideoThread();
    setWorkspace((old) => ({ activeId: thread.id, threads: [thread, ...old.threads] }));
    setReferences((old) => ({ ...old, [thread.id]: null }));
    return thread.id;
  }, []);

  const selectThread = useCallback((id: string) => {
    setWorkspace((old) => old.activeId === id || !old.threads.some((item) => item.id === id)
      ? old : { ...old, activeId: id });
  }, []);

  const updateThread = (id: string, changes: (thread: VideoThread) => Partial<VideoThread>) => {
    setWorkspace((old) => ({
      ...old, threads: old.threads.map((thread) => thread.id === id ? { ...thread, ...changes(thread) } : thread),
    }));
  };

  const setReference = (value?: ReferenceAttachment, id = activeId, version = referenceRevision.current) => {
    if (version !== referenceRevision.current || removedThreadIds.current.has(id)) return;
    setReferences((old) => ({ ...old, [id]: value ?? null }));
    updateThread(id, () => ({ referenceLabel: value?.label }));
    void writeThreadReference(id, value ? [value] : []).catch(() => notify("Could not save the video’s first frame.", "error"));
  };

  const setField = <K extends keyof VideoThread>(key: K, value: VideoThread[K]) => {
    updateThread(activeId, () => ({ [key]: value }));
  };

  const renameThread = (id: string, title: string) => {
    if (title.trim()) updateThread(id, () => ({ title: title.trim().slice(0, 80), renamed: true }));
  };

  const deleteThread = (id: string) => {
    if (pending || (running && jobThreadId === id)) return;
    const fallback = createVideoThread();
    setReference(undefined, id);
    removedThreadIds.current.add(id);
    setWorkspace((old) => {
      const remaining = old.threads.filter((thread) => thread.id !== id);
      return { activeId: old.activeId === id ? remaining[0]?.id ?? fallback.id : old.activeId, threads: remaining.length ? remaining : [fallback] };
    });
  };

  useLayoutEffect(() => {
    if (ready) return;
    revision.current += 1;
    operation.current = null;
    needsHistory.current = true;
    setMutating(false);
    setStatusConfirmed(false);
    setConnectionError("");
    setThreadError(undefined);
  }, [ready]);

  useEffect(() => {
    if (!ready || (!visible && !running && !rememberedRequest)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!active) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void poll(); }, running || checkingReceipt ? 900 : 4000);
    };
    async function poll() {
      if (!active) return;
      if (typeof document !== "undefined" && document.hidden && !running && !rememberedRequest) {
        return;
      }
      if (operation.current !== null) {
        schedule();
        return;
      }
      const current = revision.current;
      try {
        const waiting = pendingRequest.current;
        const startedPollAt = Date.now();
        const data = await fetchVideoStatus(running && !needsHistory.current && !checkingReceipt);
        if (!active || current !== revision.current || operation.current !== null || waiting !== pendingRequest.current) return;
        if (waiting && data.job.id === waiting.id && data.job.threadId === waiting.threadId) {
          if (data.job.status === "running" || data.job.status === "stopping") {
            if (!waiting.admitted) rememberRequest({ ...waiting, admitted: true });
          } else {
            rememberRequest(null);
          }
        } else if (waiting && data.clips) {
          const saved = data.clips.some((clip) => clip.id === waiting.id && clip.threadId === waiting.threadId);
          if (saved || waiting.admitted || startedPollAt >= waiting.admitBefore) {
            setInterruptedThreadId(saved ? null : waiting.threadId);
            rememberRequest(null);
          }
        } else if (!waiting && needsHistory.current) {
          // A clip may have reached disk before the service could report completion.
          setInterruptedThreadId(running && jobId && data.job.id !== jobId && !data.clips?.some((clip) => clip.id === jobId)
            ? jobThreadId : null);
        }
        needsHistory.current = false;
        setSnapshot((prev) => {
          const next = { ...data, clips: data.clips ?? prev?.clips ?? [] };
          if (prev && JSON.stringify(prev) === JSON.stringify(next)) return prev;
          return next;
        });
        setStatusConfirmed(true);
        setConnectionError("");
      } catch {
        if (active && current === revision.current) setConnectionError("Video status is unavailable. Reconnecting…");
      } finally {
        if (active && (running || rememberedRequest || typeof document === "undefined" || !document.hidden)) {
          schedule();
        }
      }
    }
    const onVisibilityChange = () => {
      if (!active) return;
      if (!document.hidden) {
        clearTimeout(timer);
        void poll();
      } else if (!running && !rememberedRequest) {
        clearTimeout(timer);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [ready, visible, running, checkingReceipt, rememberedRequest, jobId, jobThreadId, rememberRequest]);

  const update = useCallback(async (action: "generate" | "stop" | "remove", payload?: object): Promise<boolean> => {
    if (!available || operation.current !== null) return false;
    if (action === "stop" && (!running || !jobId)) return false;
    if (action === "generate" && pendingRequest.current) return false;
    const request = ++revision.current;
    operation.current = request;
    setMutating(true);
    setThreadError(undefined);
    let receipt: PendingVideoRequest | undefined;
    if (action === "generate") {
      const now = Date.now();
      receipt = { id: `${now}-${crypto.randomUUID().slice(0, 8)}`, threadId: activeId,
        admitBefore: now + VIDEO_REQUEST_TIMEOUT_MS, admitted: false };
      rememberRequest(receipt);
      setInterruptedThreadId(null);
    }
    try {
      const data = await mutateVideo(action, action === "stop" ? { jobId }
        : receipt ? { ...payload, requestId: receipt.id, admitBefore: receipt.admitBefore } : payload);
      if (operation.current === request) {
        const waiting = pendingRequest.current;
        if (waiting && data.job.id === waiting.id && data.job.threadId === waiting.threadId) {
          const stillRunning = data.job.status === "running" || data.job.status === "stopping";
          if (!stillRunning) rememberRequest(null);
          else if (!waiting.admitted) rememberRequest({ ...waiting, admitted: true });
        }
        setSnapshot((old) => (old ? { ...old, ...data } : old));
      }
      return true;
    } catch (cause) {
      if (operation.current === request) {
        const requestRejected = cause instanceof ApiResponseError &&
          (cause.code === "video-request-storage" || (cause.status >= 400 && cause.status < 500));
        if (!receipt || requestRejected) {
          if (receipt) rememberRequest(null);
          setThreadError({ id: activeId, message: cause instanceof Error ? cause.message : "The video operation failed." });
        }
      }
      return false;
    } finally {
      if (operation.current === request) {
        operation.current = null;
        setMutating(false);
      }
    }
  }, [activeId, available, jobId, running, rememberRequest]);

  const generate = () => {
    const requiresReference = format?.requiresReferenceImage !== false;
    if (running || loadingReference || referenceUnavailable || !stepsValid || (requiresReference && !reference) || !prompt.trim()) return;
    const value = Number(seed);
    if (!seed.trim() || !Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
      setError("Use a whole-number seed from 0 to 2,147,483,647.");
      return;
    }
    void update("generate", {
      threadId: activeId,
      model: modelId,
      prompt,
      seed: value,
      ...(reference ? { referenceImage: reference.dataUrl } : {}),
      device: computeDevice,
      frames,
      ...(steps !== undefined ? { steps } : {}),
      ...(format?.supportsAudio ? { enableAudio } : {}),
      ...(resolvedDims ? { width: resolvedDims.width, height: resolvedDims.height } : { targetPixels }),
    });
  };

  const reset = useCallback(() => {
    revision.current += 1;
    operation.current = null;
    setMutating(false);
    rememberRequest(null);
    setStatusConfirmed(false);
    setInterruptedThreadId(null);
    setSnapshot(undefined);
    setSelectedClipId(null);
    referenceRevision.current += 1;
    removedThreadIds.current.clear();
    for (const thread of threads) void writeThreadReference(thread.id, []).catch(() => undefined);
    const thread = createVideoThread(PREVIOUS_VIDEO_THREAD);
    setReferences({ [thread.id]: null });
    setWorkspace({ activeId: thread.id, threads: [thread] });
    setThreadError(undefined);
  }, [rememberRequest, threads]);

  return {
    workspace, activeThread, threads: namedThreads,
    newThread, selectThread, renameThread, deleteThread, hasPreviousClips,
    clips: snapshot?.clips, activeClips, selectedClipId, setSelectedClipId, model: activeModel, models, modelId, job, running, available,
    activeJob, jobThreadId, activeRunning: running && jobThreadId === activeId,
    starting: mutating && checkingReceipt,
    recovering: ready && ((!mutating && checkingReceipt) || (!available && !!snapshot)),
    pending, interrupted: interruptedThreadId === activeId, error,
    connectionError, setError, prompt, seed, frames,
    setPrompt: (value: string) => updateThread(activeId, (thread) => ({
      prompt: value, ...(thread.renamed ? {} : { title: videoThreadTitle(value) }),
    })),
    setSeed: (value: string) => setField("seed", value),
    setSelectedModelId: (value: string) => setField("selectedModelId", value),
    setFrames: (value?: number) => setField("selectedFrames", value),
    qualityPresets, hasResolutionPresets, qualityPreset: activeQuality?.id ?? qualityPreset,
    setQualityPreset: (value: string) => updateThread(activeId, () => ({
      qualityPreset: value, ...(hasResolutionPresets ? {} : { stepOverride: undefined }),
    })),
    steps, stepsValid, suggestedSteps, stepInput: stepOverride ?? suggestedSteps?.toString() ?? "",
    setStepOverride: (value?: string) => setField("stepOverride", value),
    targetPixels, dimensionStep, resolvedDims,
    enableAudio, setEnableAudio: (value: boolean) => setField("enableAudio", value),
    aspectPreset, setAspectPreset: (value: string) => setField("aspectPreset", value),
    width, setWidth: (value: number) => setField("width", value),
    height, setHeight: (value: number) => setField("height", value),
    reference, loadingReference, referenceUnavailable, setReference, referenceVersion: referenceRevision.current, generate, update, reset,
  };
}
