import { useEffect, useId, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { FilmSlateIcon as Clapperboard } from "@phosphor-icons/react/dist/csr/FilmSlate";
import { DownloadSimpleIcon as Download } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { ImagesSquareIcon as ImagePlus } from "@phosphor-icons/react/dist/csr/ImagesSquare";
import { PlayIcon as Play } from "@phosphor-icons/react/dist/csr/Play";
import { StopIcon as Square } from "@phosphor-icons/react/dist/csr/Stop";
import { TrashIcon as Trash2 } from "@phosphor-icons/react/dist/csr/Trash";
import type { BackendFailure } from "../../../preload/types";
import { cacheVideoPoster, getApiBaseUrl, resolveAssetUrl, videoPosterUrl } from "../lib/api";
import { notify } from "../lib/notifications";
import { readReference } from "../lib/reference";
import { alignVideoDimension, dimensionsForAspect, MAX_VIDEO_STEPS, MIN_VIDEO_STEPS, VIDEO_ASPECT_RATIOS, type useVideo } from "../hooks/useVideo";
import { isComposingKey } from "../lib/keyboard";
import { ClipThumbnail, ClipVideo } from "./ClipVideo";
import { GenerationTimer } from "./GenerationTimer";
import { Button, Checkbox, ErrorMessage, InlineConfirmation, Input, ProgressBar, Select } from "./ui/controls";
import { Disclosure } from "./ui/Disclosure";
import {
  ComposerClearButton,
  ComposerEditor,
  ComposerExpandButton,
  ComposerMetric,
  ComposerQuickMenu,
  ComposerSurface,
  ComposerToolbar,
  togglePromptModifier,
  type QuickModifierGroup,
} from "./ui/Composer";
import { TooltipScope } from "./ui/Tooltip";
import "./VideoWorkspace.css";

const VIDEO_RENDER_STAGES = [
  ["weightLoadMs", "Model load"],
  ["promptEncodingMs", "Prompt encoding"],
  ["samplingMs", "Sampling"],
  ["videoDecodeMs", "Video decoding"],
  ["audioDecodeMs", "Audio decoding"],
  ["mp4EncodeMs", "MP4 encoding"],
  ["posterExtractionMs", "Preview frame"],
] as const;

const VIDEO_MOTION_GROUPS: readonly QuickModifierGroup[] = [
  {
    label: "Camera movement",
    items: [
      { label: "Slow dolly in", value: "slow smooth dolly in" },
      { label: "Pan left", value: "gentle pan to the left" },
      { label: "Subtle orbit", value: "subtle slow orbital camera move" },
      { label: "Locked tripod", value: "locked tripod shot, steady frame" },
    ],
  },
  {
    label: "Scene motion",
    items: [
      { label: "Ambient breeze", value: "gentle ambient breeze and natural movement" },
      { label: "Handheld drift", value: "subtle cinematic handheld drift" },
      { label: "Soft parallax", value: "subtle depth parallax motion" },
      { label: "Slow zoom", value: "slow continuous cinematic zoom" },
    ],
  },
];

export function VideoWorkspace({ active = true, video, device, busyElsewhere, openModels, openCompute, backendFailure, backendConnecting, onRestartBackend, activity }: {
  active?: boolean;
  video: ReturnType<typeof useVideo>;
  device: "GPU" | "CPU";
  busyElsewhere: boolean;
  openModels: () => void;
  openCompute: () => void;
  backendFailure: BackendFailure | null;
  backendConnecting: boolean;
  onRestartBackend?: () => Promise<void>;
  activity: ReactNode;
}) {
  const { activeClips: clips, activeJob: job, activeRunning: running, activeThread, model, models, modelId,
    selectedClipId, setSelectedClipId, setSelectedModelId, available, recovering, pending, interrupted, error, connectionError, reference, frames, jobThreadId } = video;
  const format = model?.videoFormat;
  const requiresReference = format?.requiresReferenceImage !== false;
  const referenceLabel = reference?.label ?? activeThread.referenceLabel;
  const modelLabel = model?.label ?? (modelId === "ltx23-distilled" ? "LTX-2.3 Distilled · Light" : "Wan 2.2 Turbo");
  const download = model?.download;
  const downloadInProgress = !!download && ["downloading", "verifying", "preparing"].includes(download.state);
  const needsGpu = device === "CPU" && model?.platformSupported && !model.setupUnavailableReason;
  const canDownload = !needsGpu && !model?.installed && model?.platformSupported && !model.setupUnavailableReason &&
    download?.state !== "repair-needed" && download?.state !== "removing";
  const downloadDetailsId = useId();
  const [removing, setRemoving] = useState<string | null>(null);
  const [loadingImage, setLoadingImage] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const firstFrameButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [installingModel, setInstallingModel] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const attemptedPoster = useRef<string | undefined>(undefined);
  const [widthDraft, setWidthDraft] = useState(() => String(video.width));
  const [heightDraft, setHeightDraft] = useState(() => String(video.height));
  useEffect(() => {
    setWidthDraft(String(video.width));
  }, [activeThread.id, video.width]);
  useEffect(() => {
    setHeightDraft(String(video.height));
  }, [activeThread.id, video.height]);

  async function installVideoModel() {
    if (!canDownload || installingModel || downloadInProgress || busyElsewhere) return;
    setInstallingModel(true);
    video.setError("");
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/models/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: modelId }),
        signal: AbortSignal.timeout(30_000),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not start video model download.");
      notify(`Started downloading ${modelLabel}.`);
    } catch (cause) {
      video.setError(cause instanceof Error ? cause.message : "Could not start video model download.");
    } finally {
      setInstallingModel(false);
    }
  }
  const allClips = job?.output && !clips?.some((clip) => clip.id === job.output?.id)
    ? [job.output, ...(clips ?? [])] : clips ?? [];
  const clip = allClips.find((item) => item.id === selectedClipId) ?? allClips[0];
  const renderStages = VIDEO_RENDER_STAGES.flatMap(([key, label]) => {
    const ms = clip?.runtimeTiming?.[key];
    return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? [{ key, label, ms }] : [];
  });
  const canGenerate = available && model?.runtimeReady && device !== "CPU" && !running && !busyElsewhere
    && !pending && !video.loadingReference && !video.referenceUnavailable && video.stepsValid;
  const stepSummary = video.stepsValid && video.steps !== undefined ? ` · ${video.steps} steps` : "";
  const serviceStatus = backendConnecting ? "Connecting to the local service…"
    : video.starting ? "Starting video…" : recovering ? "Checking for your last clip…" : null;
  useEffect(() => heading.current?.focus(), []);

  function capturePreview(element: HTMLVideoElement) {
    if (!active || !available || !clip || clip.posterFromClip || attemptedPoster.current === clip.id
      || !element.videoWidth || !element.videoHeight) return;
    const id = clip.id;
    attemptedPoster.current = id;
    const scale = Math.min(1, 480 / Math.max(element.videoWidth, element.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(element.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(element.videoHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) return;
    try {
      context.drawImage(element, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((jpeg) => {
        if (jpeg) void cacheVideoPoster(id, jpeg).catch(() => {
          if (attemptedPoster.current === id) attemptedPoster.current = undefined;
        });
      }, "image/jpeg", 0.85);
    } catch {
      // The playable clip remains available if its preview cannot be captured.
    }
  }

  async function attach(file: File | undefined) {
    if (!file || running) return;
    setLoadingImage(true);
    video.setError("");
    try {
      video.setReference({ dataUrl: await readReference(file), label: file.name }, activeThread.id, video.referenceVersion);
    } catch (cause) {
      video.setError(cause instanceof Error ? cause.message : "The image could not be read.");
    } finally {
      setLoadingImage(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (canGenerate && !connectionError && !loadingImage) {
      setSelectedClipId(null);
      video.generate();
    }
  }

  async function exportClip() {
    if (!clip || clip.unavailable || saving) return;
    setSaving(true);
    try {
      const path = await window.studio.saveOutputVideo(clip.name);
      if (path) notify("Saved video.");
    } catch (cause) {
      video.setError(cause instanceof Error ? cause.message : "The video could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  async function openOutputFolder() {
    try {
      const message = await window.studio.openOutputsFolder();
      if (message) video.setError(message);
    } catch {
      video.setError("The output folder could not be opened.");
    }
  }

  const ratioStyle = {
    ...(format?.width && format?.height ? { "--video-ratio": `${format.width} / ${format.height}` } : {}),
    ...(clip?.width && clip?.height ? { "--video-clip-ratio": `${clip.width} / ${clip.height}` } : {}),
  } as CSSProperties;

  const statusBadge = !available
    ? { tone: "", label: backendConnecting ? "Connecting…" : "Checking runtime…" }
    : model?.runtimeReady
      ? device === "CPU"
        ? { tone: "ui-mono-badge--warn", label: "CPU selected" }
        : { tone: "ui-mono-badge--brand", label: `${window.studio.platform === "darwin" ? "Apple" : "Intel"} GPU Ready` }
      : { tone: "", label: "Setup required" };

  return <section className="shell-page video-workspace" hidden={!active} aria-labelledby="video-heading" style={ratioStyle}>
    <header className="workspace-header video-workspace-header">
      <div className="workspace-heading">
        <h2 id="video-heading" ref={heading} tabIndex={-1} title={activeThread.title}>{activeThread.title}</h2>
        <span className="workspace-heading-divider" aria-hidden="true">/</span>
        <span>{model?.label ?? "Local video"}</span>
      </div>
      <div className="workspace-header-actions">
        <span className={`ui-mono-badge ${statusBadge.tone}`}>
          <span className="video-status-dot" aria-hidden="true" />
          {statusBadge.label}
        </span>
      </div>
    </header>
    <div className="shell-page-body video-body">
      <div className="video-columns">
        <form className="video-form" onSubmit={submit}>
          <div className="video-card-header">
            <h3>Create a clip</h3>
            <span className="ui-mono-badge">
              {video.resolvedDims
                ? `${video.resolvedDims.width} × ${video.resolvedDims.height}${stepSummary} · ${format?.fps ?? 16} fps`
                : `Match image${stepSummary} · ${format?.fps ?? 16} fps`}
            </span>
          </div>
          <fieldset disabled={running || pending || loadingImage}>
            {models.length > 1 ? (
              <div className="video-field">
                <label htmlFor="video-model">Video model</label>
                <Select
                  id="video-model"
                  value={modelId}
                  disabled={running || pending || loadingImage}
                  options={models.map((item) => {
                    const id = item.id ?? item.selectedModel ?? "wan22-turbo";
                    const name = item.label ?? id;
                    return {
                      value: id,
                      label: item.installed ? name : `${name} (not installed)`,
                    };
                  })}
                  onChange={(next) => {
                    setSelectedModelId(next);
                    video.setFrames(undefined);
                  }}
                />
              </div>
            ) : null}
            <input ref={input} hidden type="file" accept="image/png,image/jpeg,image/webp" aria-label="Choose first frame"
              onChange={(event) => { void attach(event.target.files?.[0]); event.target.value = ""; }} />
            <div className="video-field">
              <span className="video-field-label" id="video-reference-label">
                {requiresReference ? "First frame" : "First frame (optional · leave blank for text-to-video)"}
              </span>
              <button ref={firstFrameButton} type="button" className={`video-reference${reference ? " has-reference" : ""}`}
                aria-label={reference || video.referenceUnavailable ? "Replace first frame" : "Choose first frame"}
                onClick={() => input.current?.click()} onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => { event.preventDefault(); void attach(event.dataTransfer.files[0]); }}>
                {reference ? <img alt="First frame cropped to the output dimensions" src={reference.dataUrl} /> :
                  <><ImagePlus size={20} aria-hidden="true" /><span>{video.referenceUnavailable ? "Replace or drop an image" : "Choose or drop an image"}</span>
                    <small>PNG, JPEG, or WebP · up to 10 MB</small></>}
              </button>
              {video.loadingReference ? <p className="video-status" role="status">Restoring first frame…</p> : null}
              {video.referenceUnavailable ? <ErrorMessage>The saved first frame is unavailable. Replace it or remove it.</ErrorMessage> : null}
              {reference || video.referenceUnavailable ? <div className="video-reference-caption">
                {referenceLabel ? <span title={referenceLabel}>{referenceLabel}</span> : null}
                <Button variant="ghost" className="ui-button--sm" onClick={() => {
                  video.setReference(undefined);
                  firstFrameButton.current?.focus({ preventScroll: true });
                }}>Remove</Button></div> : null}
            </div>
            <div className="video-field">
              <label htmlFor="video-prompt">Motion prompt</label>
              <TooltipScope>
                <ComposerSurface asDiv variant="embedded" className="video-prompt-composer">
                  <ComposerEditor
                    id="video-prompt"
                    value={video.prompt}
                    onChange={(event) => video.setPrompt(event.target.value)}
                    maxLength={2000}
                    rows={3}
                    placeholder="Describe how the subject and camera move…"
                    onKeyDown={(event) => {
                      if (isComposingKey(event.nativeEvent)) return;
                      if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && canGenerate && !connectionError && !loadingImage && (!requiresReference || reference) && video.prompt.trim()) {
                        event.preventDefault();
                        setSelectedClipId(null);
                        video.generate();
                      }
                    }}
                  />
                  <ComposerToolbar
                    left={
                      <ComposerQuickMenu
                        label="Camera & motion cues"
                        title="Motion craft"
                        subtitle="Click to toggle"
                        side="bottom"
                        groups={VIDEO_MOTION_GROUPS}
                        currentValue={video.prompt}
                        disabled={running || pending || loadingImage}
                        onToggle={(value) => video.setPrompt(togglePromptModifier(video.prompt, value))}
                      />
                    }
                    right={
                      <>
                        <ComposerMetric tone={video.prompt.length >= 1800 ? "warn" : undefined}>
                          {video.prompt.length.toLocaleString()} / 2,000
                        </ComposerMetric>
                        <ComposerClearButton
                          visible={Boolean(video.prompt.trim()) && !running && !pending && !loadingImage}
                          label="Clear motion prompt"
                          onClear={() => video.setPrompt("")}
                        />
                        <ComposerExpandButton visible={video.prompt.length >= 120 || video.prompt.split("\n").length >= 3} />
                      </>
                    }
                  />
                </ComposerSurface>
              </TooltipScope>
            </div>
            <div className="video-format-row">
              <div className="video-field">
                <label htmlFor="video-duration">Duration</label>
                {format && frames !== undefined ? (
                  <Select id="video-duration" value={frames} onChange={video.setFrames} disabled={running || pending || loadingImage}
                    options={format.frameOptions.map((count) => ({ value: count,
                      label: `${Math.max(1, Math.round((count - 1) / format.fps))} s`,
                    }))} />
                ) : (
                  <Select id="video-duration" value={0} onChange={() => {}} disabled
                    options={[{ value: 0, label: "Loading…" }]} />
                )}
              </div>
              <div className="video-field">
                <label htmlFor="video-steps">Steps</label>
                <Input id="video-steps" type="number" inputMode="numeric" min={MIN_VIDEO_STEPS} max={MAX_VIDEO_STEPS}
                  step={1} disabled={!format} value={video.stepInput} placeholder={video.suggestedSteps?.toString()}
                  aria-invalid={!video.stepsValid} aria-describedby={video.stepsValid ? undefined : "video-steps-error"}
                  onChange={(event) => video.setStepOverride(event.target.value)}
                  onBlur={() => { if (!video.stepInput) video.setStepOverride(undefined); }} />
                {!video.stepsValid && <small id="video-steps-error" className="field-error">
                  Enter a whole number from {MIN_VIDEO_STEPS} to {MAX_VIDEO_STEPS}.
                </small>}
              </div>
            </div>
            <div className="video-format-row">
              {video.qualityPresets.length > 0 && <div className="video-field">
                <label htmlFor="video-quality">{video.hasResolutionPresets ? "Resolution preset" : "Step preset"}</label>
                <Select id="video-quality" value={video.qualityPreset}
                  disabled={running || pending || loadingImage}
                  options={video.qualityPresets.map(({ id, label }) => ({ value: id, label }))}
                  onChange={video.setQualityPreset} />
              </div>}
              <div className="video-field">
                <label htmlFor="video-seed">Seed</label>
                <Input id="video-seed" value={video.seed} onChange={(event) => video.setSeed(event.target.value)}
                  type="number" inputMode="numeric" min={0} max={2147483647} step={1} required />
              </div>
            </div>
            {format?.supportsAudio ? (
              <div className="video-field">
                <label className="video-checkbox-label">
                  <Checkbox
                    checked={video.enableAudio}
                    disabled={running || pending || loadingImage}
                    onChange={(event) => video.setEnableAudio(event.target.checked)}
                  />
                  <span>Generate synced audio</span>
                </label>
              </div>
            ) : null}
            <div className="video-field">
              <label htmlFor="video-aspect">Aspect ratio &amp; size</label>
              <Select
                id="video-aspect"
                value={video.aspectPreset}
                disabled={running || pending || loadingImage}
                options={VIDEO_ASPECT_RATIOS.map((preset) => {
                  if (preset.value === "auto") {
                    return {
                      value: preset.value,
                      label: reference ? "Auto (match image)" : "Auto (model default)",
                    };
                  }
                  if (preset.ratioW > 0 && preset.ratioH > 0) {
                    const dims = dimensionsForAspect(preset.ratioW, preset.ratioH, video.targetPixels, video.dimensionStep);
                    return {
                      value: preset.value,
                      label: `${preset.label} (${dims.width} × ${dims.height})`,
                    };
                  }
                  return { value: preset.value, label: preset.label };
                })}
                onChange={(next) => {
                  video.setAspectPreset(next);
                  const found = VIDEO_ASPECT_RATIOS.find((p) => p.value === next);
                  if (found && found.ratioW > 0 && found.ratioH > 0) {
                    const dims = dimensionsForAspect(found.ratioW, found.ratioH, video.targetPixels, video.dimensionStep);
                    video.setWidth(dims.width);
                    video.setHeight(dims.height);
                  }
                }}
              />
            </div>
            {video.aspectPreset === "custom" ? (
              <div className="video-format-row">
                <div className="video-field">
                  <label htmlFor="video-width">Width</label>
                  <Input
                    id="video-width"
                    type="number"
                    inputMode="numeric"
                    min={256}
                    max={1280}
                    step={video.dimensionStep}
                    aria-describedby="video-dimension-help"
                    value={widthDraft}
                    onChange={(event) => {
                      const raw = event.target.value;
                      setWidthDraft(raw);
                      const v = Number(raw);
                      if (raw.trim() && Number.isFinite(v) && v >= 256 && v <= 1280) {
                        video.setWidth(v);
                      }
                    }}
                    onBlur={() => {
                      const parsed = Number(widthDraft);
                      const clamped = alignVideoDimension(Number.isFinite(parsed) && parsed > 0 ? parsed : video.width, video.dimensionStep);
                      video.setWidth(clamped);
                      setWidthDraft(String(clamped));
                    }}
                  />
                </div>
                <div className="video-field">
                  <label htmlFor="video-height">Height</label>
                  <Input
                    id="video-height"
                    type="number"
                    inputMode="numeric"
                    min={256}
                    max={1280}
                    step={video.dimensionStep}
                    aria-describedby="video-dimension-help"
                    value={heightDraft}
                    onChange={(event) => {
                      const raw = event.target.value;
                      setHeightDraft(raw);
                      const v = Number(raw);
                      if (raw.trim() && Number.isFinite(v) && v >= 256 && v <= 1280) {
                        video.setHeight(v);
                      }
                    }}
                    onBlur={() => {
                      const parsed = Number(heightDraft);
                      const clamped = alignVideoDimension(Number.isFinite(parsed) && parsed > 0 ? parsed : video.height, video.dimensionStep);
                      video.setHeight(clamped);
                      setHeightDraft(String(clamped));
                    }}
                  />
                </div>
                <small id="video-dimension-help" className="video-status video-dimension-help">
                  Dimensions round up to multiples of {video.dimensionStep} px.
                </small>
              </div>
            ) : null}
            {format && frames !== format.defaultFrames ? (
              <span className="video-status">Longer clips take more time and GPU memory.</span>
            ) : null}
          </fieldset>
          {backendFailure ? <div className="video-setup">
            <ErrorMessage>{backendFailure.message}</ErrorMessage>
            {onRestartBackend && <Button loading={restarting || backendConnecting} onClick={() => {
              if (restarting || backendConnecting) return;
              heading.current?.focus({ preventScroll: true });
              setRestarting(true);
              void onRestartBackend().finally(() => setRestarting(false));
            }}>{restarting || backendConnecting
              ? (backendFailure.stage === "running" ? "Restarting…" : "Retrying…")
              : (backendFailure.stage === "running" ? "Restart local service" : "Retry starting Fern")}</Button>}
          </div> : serviceStatus ? <p role="status" className="video-status">{connectionError || serviceStatus}</p>
            : !model && !connectionError ? <p role="status" className="video-status">Checking local video model…</p> : null}
          {available && needsGpu ? <div className="video-setup">
            <p>Video generation requires a GPU. Select GPU in Preferences.</p>
            <Button onClick={openCompute}>Open compute settings</Button>
          </div> : available && model && !model.runtimeReady ? <div className="video-setup">
            {!downloadInProgress && <p>{model.runtimeNote}</p>}
            {canDownload && download && <dl className="model-download-requirements" id={downloadDetailsId}>
              <dt>Download</dt><dd>{(download.bytes / 1e9).toFixed(2)} GB</dd>
              <dt>Device</dt><dd>Intel GPU · Vulkan</dd>
              <dt>Free space</dt><dd>At least {(Math.ceil(download.minimumFreeBytes / 1e7) / 100).toFixed(2)} GB for a fresh install</dd>
              {download.downloadIncludes.length > 0 && <><dt>Includes</dt><dd>{download.downloadIncludes.join(", ")}</dd></>}
            </dl>}
            {downloadInProgress && download ? (
              <div role="status">
                <p>{download.phase || `Downloading ${modelLabel}…`}</p>
                <ProgressBar aria-label={`${modelLabel} download`} max={download.bytes}
                  value={download.state === "downloading" ? download.downloaded : null} />
              </div>
            ) : null}
            {download?.state === "failed" && download.error ? <ErrorMessage>{download.error}</ErrorMessage> : null}
            {model.platformSupported && !model.installed && !model.setupUnavailableReason ? (
              <div className="video-setup-actions">
                {canDownload && !downloadInProgress ? <Button variant="primary" disabled={installingModel || busyElsewhere}
                  aria-describedby={download ? downloadDetailsId : undefined} onClick={() => void installVideoModel()}>
                  <Download size={14} aria-hidden="true" />
                  {installingModel ? "Starting download…" : download?.state === "paused" ? "Resume download" : `Download ${modelLabel}`}
                </Button> : null}
                <Button variant="secondary" onClick={openModels}>Open video models</Button>
              </div>
            ) : null}
          </div> : null}
          {available && busyElsewhere && !running ? (
            video.running && jobThreadId && video.threads.some(({ id }) => id === jobThreadId)
              ? <Button variant="ghost" onClick={() => video.selectThread(jobThreadId)}>View running video thread</Button>
              : <p className="video-status">Finish or stop the active job to generate a video.</p>
          ) : null}
          {!backendFailure && !serviceStatus && (error || connectionError || job?.error)
            ? <ErrorMessage>{error || connectionError || job?.error}</ErrorMessage> : null}
          <div className="video-actions">
            {running ? <Button loading={job?.status === "stopping"} onClick={() => void video.update("stop")} disabled={!available || pending || job?.status === "stopping"}>
              {job?.status !== "stopping" ? <Square size={14} weight="fill" aria-hidden="true" /> : null} {job?.status === "stopping" ? "Stopping…" : "Stop"}
            </Button> : <Button type="submit" variant="primary"
              disabled={!canGenerate || Boolean(connectionError) || (requiresReference && !reference) || !video.prompt.trim() || loadingImage}>
              <Play size={14} weight="fill" aria-hidden="true" /> Generate video
            </Button>}
            <span className="video-status" role="status">{loadingImage ? "Reading first frame…" : available && (running ? job?.phase
              : interrupted ? "Video generation was interrupted. Generate again to retry this clip."
              : job?.status === "cancelled" ? "Generation stopped." : "")}</span>
            {active && available && running && job?.startedAt != null && <GenerationTimer startedAt={job.startedAt} />}
          </div>
        </form>

        <section className="video-results" aria-labelledby="video-preview-heading">
          <div className="video-card-header">
            <h3 id="video-preview-heading">Preview</h3>
            {clip?.unavailable ? (
              <Button variant="secondary" onClick={() => void openOutputFolder()}>Open output folder</Button>
            ) : clip ? (
              <Button loading={saving} onClick={() => void exportClip()} disabled={saving}>
                {!saving ? <Download size={14} aria-hidden="true" /> : null}
                {saving ? "Saving…" : clip.name.endsWith(".mp4") ? "Save MP4" : "Save WebM"}
              </Button>
            ) : null}
          </div>
          {clip ? <>
            {clip.unavailable ? <div className="video-preview video-preview-empty" role="status">
              <Clapperboard size={20} aria-hidden="true" />
              <strong>Video file unavailable</strong>
              <span>Restore the original file to the output folder to play it again.</span>
            </div> : <div className="video-preview">
              <ClipVideo key={clip.id} controls playsInline preload="metadata" crossOrigin="anonymous" src={resolveAssetUrl(clip.url)}
                poster={videoPosterUrl(clip)} aria-label="Generated video" onError={() => setPlaybackError(clip.id)}
                onLoadedData={(event) => capturePreview(event.currentTarget)}
                onLoadedMetadata={() => setPlaybackError((previous) => previous === clip.id ? null : previous)} />
            </div>}
            {available && !clip.unavailable && playbackError === clip.id ? <ErrorMessage>Video playback failed. You can still save the file.</ErrorMessage> : null}
            <p className="video-clip-prompt">{clip.prompt}</p>
            <dl className="video-details-grid" aria-label="Video details">
              <div>
                <dt>Model</dt>
                <dd>{clip.modelLabel}</dd>
              </div>
              <div>
                <dt>Dimensions</dt>
                <dd>{clip.width} × {clip.height}</dd>
              </div>
              <div>
                <dt>Duration</dt>
                <dd>{clip.duration.toFixed(2)} s{clip.fps ? ` · ${clip.fps} fps` : ""}</dd>
              </div>
              {clip.steps ? (
                <div>
                  <dt>Steps</dt>
                  <dd>{clip.steps}</dd>
                </div>
              ) : null}
              <div>
                <dt>Format</dt>
                <dd>{(clip.format ?? (clip.name.endsWith(".mp4") ? "mp4" : "webm")).toUpperCase()}</dd>
              </div>
              {clip.enableAudio !== undefined ? (
                <div>
                  <dt>Audio</dt>
                  <dd>{clip.enableAudio ? "Synced audio" : "Silent"}</dd>
                </div>
              ) : null}
              {Number.isFinite(clip.generationTime) ? (
                <div>
                  <dt>Render time</dt>
                  <dd>{clip.generationTime >= 60
                    ? `${Math.floor(clip.generationTime / 60)}m ${Math.round(clip.generationTime % 60)}s`
                    : `${clip.generationTime.toFixed(1)}s`}</dd>
                </div>
              ) : null}
              <div>
                <dt>Seed</dt>
                <dd>{clip.seed}</dd>
              </div>
            </dl>
            {renderStages.length > 0 && <Disclosure key={clip.id} label="Render details">
              <dl className="video-details-grid" aria-label="Render stages">
                {renderStages.map(({ key, label, ms }) => <div key={key}>
                  <dt>{label}</dt>
                  <dd>{ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`}</dd>
                </div>)}
              </dl>
            </Disclosure>}
            <div className="video-clip-details">
              <span className="video-spec-line">{clip.name}</span>
              <Button ref={deleteButton} variant="ghost" className="ui-button--sm" disabled={!available} onClick={() => setRemoving(clip.id)}>
                <Trash2 size={14} aria-hidden="true" /> Delete
              </Button>
            </div>
            {removing === clip.id ? <InlineConfirmation confirmLabel="Delete clip" disabled={!available || pending}
              onCancel={() => { setRemoving(null); deleteButton.current?.focus(); }}
              onConfirm={async () => { await video.update("remove", { id: clip.id }); setRemoving(null); heading.current?.focus(); }}>
              Permanently delete this video from Fern?
            </InlineConfirmation> : null}
          </> : <div className="video-preview video-preview-empty">
            <Clapperboard size={20} aria-hidden="true" />
            <span>{available && running ? "Rendering your first clip…" : "Generated clips appear here."}</span>
          </div>}
          {allClips.length > 0 ? <section className="video-history" aria-labelledby="video-history-heading">
            <h3 id="video-history-heading">Clips</h3>
            <div className="video-history-list">
              {allClips.map((item) => <button key={item.id} type="button" className="video-history-clip"
                aria-label={item.unavailable ? `${item.prompt} · file unavailable` : item.prompt} aria-pressed={clip?.id === item.id}
                onClick={() => { setSelectedClipId(item.id); setRemoving(null); }}>
                {item.unavailable || item.posterFromClip ? <span className="video-history-thumbnail" aria-hidden="true">
                  <img src={videoPosterUrl(item)} alt="" loading="lazy" />
                </span> : <ClipThumbnail src={resolveAssetUrl(item.url)} poster={videoPosterUrl(item)} />}
                <span className="video-history-title" title={item.prompt}>{item.prompt}</span>
              </button>)}
            </div>
          </section> : null}
        </section>
      </div>
    </div>
    {activity}
  </section>;
}
