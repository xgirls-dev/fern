import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fetchVideoStatus, mutateVideo, type VideoSnapshot } from "../lib/api";
import type { ReferenceAttachment } from "../lib/reference";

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
  const [prompt, setPrompt] = useState("");
  const [seed, setSeed] = useState("42");
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const [selectedFrames, setFrames] = useState<number>();
  const [qualityPreset, setQualityPreset] = useState<string>("balanced");
  const [enableAudio, setEnableAudio] = useState<boolean>(true);
  const [aspectPreset, setAspectPreset] = useState<string>("auto");
  const [width, setWidth] = useState<number>(512);
  const [height, setHeight] = useState<number>(320);
  const [reference, setReference] = useState<ReferenceAttachment>();
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [pending, setPending] = useState(false);
  const [statusConfirmed, setStatusConfirmed] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const operation = useRef<number | null>(null);
  const revision = useRef(0);
  const needsHistory = useRef(false);
  const job = snapshot?.job;
  const jobId = job?.id;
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
  const activeQuality = qualityPresets.find((preset) => preset.id === qualityPreset)
    ?? qualityPresets.find((preset) => preset.id === "balanced")
    ?? qualityPresets[0];
  const steps = activeQuality?.steps ?? format?.defaultSteps;
  const dimensionStep = format?.dimensionStep ?? 16;
  const targetPixels = activeQuality?.targetPixels
    ?? (format ? format.width * format.height : 512 * 320);
  const selectedRatio = VIDEO_ASPECT_RATIOS.find((item) => item.value === aspectPreset);
  const resolvedDims = aspectPreset === "custom"
    ? { width, height }
    : selectedRatio && selectedRatio.ratioW > 0 && selectedRatio.ratioH > 0
      ? dimensionsForAspect(selectedRatio.ratioW, selectedRatio.ratioH, targetPixels, dimensionStep)
      : !reference && format
        ? dimensionsForAspect(format.width, format.height, targetPixels, dimensionStep)
        : null;
  const running = job?.status === "running" || job?.status === "stopping";
  const available = ready && statusConfirmed;

  useLayoutEffect(() => {
    if (ready) return;
    revision.current += 1;
    operation.current = null;
    needsHistory.current = true;
    setPending(false);
    setStatusConfirmed(false);
    setConnectionError("");
    setError("");
  }, [ready]);

  useEffect(() => {
    if (!ready || (!visible && !running)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!active) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void poll(); }, running ? 900 : 4000);
    };
    async function poll() {
      if (!active) return;
      if (typeof document !== "undefined" && document.hidden && !running) {
        return;
      }
      const current = revision.current;
      try {
        const data = await fetchVideoStatus(running && !needsHistory.current);
        if (!active || current !== revision.current || operation.current !== null) return;
        if (needsHistory.current) {
          // A clip may have reached disk before the service could report completion.
          setInterrupted(Boolean(running && jobId && data.job.id !== jobId && !data.clips?.some((clip) => clip.id === jobId)));
          needsHistory.current = false;
        }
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
        if (active && (running || typeof document === "undefined" || !document.hidden)) {
          schedule();
        }
      }
    }
    const onVisibilityChange = () => {
      if (!active) return;
      if (!document.hidden) {
        clearTimeout(timer);
        void poll();
      } else if (!running) {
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
  }, [ready, visible, running, jobId]);

  const update = useCallback(async (action: "generate" | "stop" | "remove", payload?: object): Promise<boolean> => {
    if (!available || operation.current !== null) return false;
    const request = ++revision.current;
    operation.current = request;
    setPending(true);
    setError("");
    if (action === "generate") setInterrupted(false);
    try {
      const data = await mutateVideo(action, payload);
      if (operation.current === request) {
        setSnapshot((old) => (old ? { ...old, ...data } : old));
      }
      return true;
    } catch (cause) {
      if (operation.current === request) setError(cause instanceof Error ? cause.message : "The video operation failed.");
      return false;
    } finally {
      if (operation.current === request) {
        operation.current = null;
        setPending(false);
      }
    }
  }, [available]);

  const generate = () => {
    const requiresReference = format?.requiresReferenceImage !== false;
    if ((requiresReference && !reference) || !prompt.trim()) return;
    const value = Number(seed);
    if (!seed.trim() || !Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
      setError("Use a whole-number seed from 0 to 2,147,483,647.");
      return;
    }
    void update("generate", {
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
    setPending(false);
    setStatusConfirmed(false);
    setInterrupted(false);
    setSnapshot(undefined);
    setReference(undefined);
    setPrompt("");
    setSeed("42");
    setSelectedModelId("");
    setFrames(undefined);
    setQualityPreset("balanced");
    setEnableAudio(true);
    setAspectPreset("auto");
    setWidth(512);
    setHeight(320);
    setError("");
  }, []);

  return {
    clips: snapshot?.clips, model: activeModel, models, modelId, setSelectedModelId, job, running, available, recovering: ready && !available && !!snapshot,
    pending, interrupted, error,
    connectionError, setError, prompt, setPrompt, seed, setSeed, frames, setFrames,
    qualityPreset: activeQuality?.id ?? qualityPreset, setQualityPreset, activeQuality, steps,
    targetPixels, dimensionStep, resolvedDims,
    enableAudio, setEnableAudio,
    aspectPreset, setAspectPreset, width, setWidth, height, setHeight,
    reference, setReference, generate, update, reset,
  };
}
