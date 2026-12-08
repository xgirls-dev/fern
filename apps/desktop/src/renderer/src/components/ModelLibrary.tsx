import { FilmSlateIcon as Clapperboard } from "@phosphor-icons/react/dist/csr/FilmSlate";
import { useEffect, useId, useRef, useState } from "react";
import { ImageIcon } from "@phosphor-icons/react/dist/csr/Image";
import { CaretDownIcon as ChevronDown } from "@phosphor-icons/react/dist/csr/CaretDown";
import { PlusIcon as Plus } from "@phosphor-icons/react/dist/csr/Plus";
import { Button, Checkbox, ErrorMessage, InlineConfirmation, Input, ModelCard, ModelCardActions, ModelCardHeading, ModelStatus, ProgressBar, Select } from "./ui/controls";
import { Disclosure } from "./ui/Disclosure";
import { getApiBaseUrl } from "../lib/api";
import { setExternalDownload } from "../lib/downloadActivity";
import { isKleinLoraModel } from "../lib/imageModels";
import type { DeviceId } from "../lib/types";
import { useReturnFocus } from "../hooks/useReturnFocus";
export interface InstalledModel {
  id: string;
  label: string;
  bytes: number;
  downloaded: number;
  installed: boolean;
  state: string;
  phase?: string;
  logs?: string[];
  runtimeReady?: boolean;
  category?: "image" | "video";
  quantization?: string;
  description?: string;
  memoryGiB?: number;
  defaultSteps?: number;
  setupUnavailableReason?: string | null;
  runtimeBackend?: string;
  checkingDevice?: boolean;
  minimumFreeBytes?: number;
  generationDevices?: Exclude<DeviceId, "AUTO">[];
  downloadIncludes?: string[];
  supportsReferenceImage?: boolean;
  addon?: boolean;
  editAddon?: {
    installed: boolean;
    bytes: number;
  };
  error?: string;
  family?: string;
  familyLabel?: string;
  sourceType?: "local" | "huggingface";
  repo?: string;
  repoId?: string;
  uncensoredTextEncoder?: {
    repoId: string;
    installed: boolean;
    enabled: boolean;
    state: string;
    downloaded: number;
    bytes: number;
    phase?: string;
    error?: string | null;
  };
}
interface CustomImageDownload {
  status: string;
  phase?: string;
  repoId?: string;
  downloaded?: number;
  bytes?: number;
  error?: string | null;
}
const generationDeviceLabels = {
  APPLE_GPU: "Apple GPU", INTEL_GPU: "Intel GPU", NVIDIA_GPU: "NVIDIA GPU (OpenVINO plugin)", CPU: "CPU",
};

function showDownloadRequirements(model: InstalledModel): model is InstalledModel & { minimumFreeBytes: number } {
  return !model.installed && !model.setupUnavailableReason && model.minimumFreeBytes !== undefined &&
    !["repair-needed", "checking-runtime", "runtime-unavailable"].includes(model.state);
}

const CUSTOM_IMAGE_FAMILIES = [
  ["stable-diffusion", "Stable Diffusion 1.x / 2.x"],
  ["sdxl", "Stable Diffusion XL"],
  ["sd3", "Stable Diffusion 3"],
  ["flux", "FLUX.1"],
  ["flux2-klein", "FLUX.2 Klein"],
  ["lcm", "Latent Consistency Model"],
] as const;
const CUSTOM_GGUF_FAMILIES = [
  ["sdxl-gguf", "Stable Diffusion XL · GGUF"],
  ["sdxl-gguf-split", "Stable Diffusion XL · split GGUF"],
] as const;
export function ModelLibrary({ active = true, recommendedId, category = "image", onCatalogChange }: {
  active?: boolean;
  category?: "image" | "video";
  recommendedId?: string;
  onCatalogChange?: (models: InstalledModel[]) => void;
}) {
  const [models, setModels] = useState<InstalledModel[]>([]);
  const cardPrefix = useId();
  useEffect(() => onCatalogChange?.(models), [models, onCatalogChange]);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState<string | null>(null);
  const [removeEncoder, setRemoveEncoder] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const toggleDetails = (id: string) => setExpandedIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const removalFocus = useReturnFocus();
  const [customFamily, setCustomFamily] = useState<string>("sdxl");
  const customGguf = CUSTOM_GGUF_FAMILIES.some(([family]) => family === customFamily);
  const [customRepo, setCustomRepo] = useState("");
  const [customDownload, setCustomDownload] = useState<CustomImageDownload>({ status: "idle" });
  const [addingCustom, setAddingCustom] = useState(false);
  const [customAddError, setCustomAddError] = useState("");
  const [startingDownload, setStartingDownload] = useState(false);
  const customDetails = useRef<HTMLDetailsElement>(null);
  const encoderDetails = useRef(new Map<string, HTMLDetailsElement>());
  const encoderState = models.find((model) => model.id === "4b")?.uncensoredTextEncoder?.state;
  useEffect(() => {
    if (["downloading", "verifying", "removing"].includes(encoderState ?? "")) for (const details of encoderDetails.current.values()) details.open = true;
  }, [encoderState]);
  useEffect(() => {
    if (["checking", "downloading", "validating", "failed"].includes(customDownload.status) && customDetails.current) customDetails.current.open = true;
  }, [customDownload.status]);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const poll = async () => {
      if (!alive || document.hidden) {
        if (alive) timer = setTimeout(poll, 4_000);
        return;
      }
      let setupActive = false;
      let customDownloadActive = false;
      let encoderDownloadActive = false;
      try {
        const response = await fetch(`${getApiBaseUrl()}/api/models`, {
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error("Could not load models. Retrying…");
        const data = await response.json();
        if (!Array.isArray(data.models)) throw new Error("Model status response is invalid.");
        failures = 0;
        setupActive = data.models.some((model: InstalledModel) => model.checkingDevice || ["downloading", "verifying", "preparing", "installing", "checking-runtime"].includes(model.state));
        encoderDownloadActive = data.models.some((model: InstalledModel) => ["downloading", "verifying", "removing"].includes(model.uncensoredTextEncoder?.state ?? ""));
        customDownloadActive = ["checking", "downloading", "validating"].includes(data.customImageDownload?.status);
        if (alive) {
          setModels(data.models);
          if (data.customImageDownload) setCustomDownload(data.customImageDownload);
          setError("");
        }
      } catch (error) {
        failures += 1;
        if (alive)
          setError("Model status is unavailable. Reconnecting…");
      } finally {
        if (alive) {
          const delay = failures
            ? Math.min(30_000, 3_000 * 2 ** Math.min(failures - 1, 3))
            : setupActive || customDownloadActive || encoderDownloadActive ? 1_500 : 8_000;
          timer = setTimeout(poll, delay);
        }
      }
    };
    void poll();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [active, customDownload.status]);
  const action = async (id: string, operation: string) => {
    setBusy(true);
    setActionError("");
    try {
      const response = await fetch(
        `${getApiBaseUrl()}/api/models/${operation}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(120_000),
          body: JSON.stringify({ model: id }),
        },
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Model operation failed. Try again.");
      if (!Array.isArray(data.models)) throw new Error("The model service returned an invalid status response.");
      setModels(data.models);
      setError("");
      setRemove(null);
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : "Model operation failed.",
      );
    } finally {
      setBusy(false);
    }
  };
  const customDownloadActive = ["checking", "downloading", "validating"].includes(customDownload.status);
  const downloading = models.some((model) =>
    ["downloading", "verifying", "preparing", "removing", "installing"].includes(model.state),
  ) || models.some((model) => ["downloading", "verifying", "removing"].includes(model.uncensoredTextEncoder?.state ?? "")) || customDownloadActive;

  useEffect(() => {
    const activeStates = new Set(["downloading", "verifying", "preparing", "installing"]);
    const activeImage = models.find((m) => (m.category ?? "image") === "image" && activeStates.has(m.state));
    const activeEncoder = models.find((m) => ["downloading", "verifying"].includes(m.uncensoredTextEncoder?.state ?? ""));
    if (activeImage) {
      const pct = activeImage.bytes > 0 && activeImage.downloaded > 0
        ? `${Math.min(100, Math.round((activeImage.downloaded / activeImage.bytes) * 100))}%`
        : activeImage.phase?.replace("FERN_QWEN_PROGRESS:", "") || undefined;
      setExternalDownload("image", { label: `Installing ${activeImage.label}`, detail: pct, category: "image" });
    } else if (customDownloadActive) {
      const pct = customDownload.bytes && customDownload.downloaded
        ? `${Math.min(100, Math.round((customDownload.downloaded / customDownload.bytes) * 100))}%`
        : customDownload.phase || undefined;
      setExternalDownload("image", {
        label: `Downloading ${customDownload.repoId || "custom image model"}`,
        detail: pct,
        category: "image",
      });
    } else if (activeEncoder?.uncensoredTextEncoder) {
      const enc = activeEncoder.uncensoredTextEncoder;
      const pct = enc.bytes > 0 && enc.downloaded > 0 ? `${Math.min(100, Math.round((enc.downloaded / enc.bytes) * 100))}%` : enc.phase || undefined;
      setExternalDownload("image", { label: "Downloading text encoder", detail: pct, category: "image" });
    } else {
      setExternalDownload("image", null);
    }

    const activeVideo = models.find((m) => m.category === "video" && activeStates.has(m.state));
    if (activeVideo) {
      const pct = activeVideo.bytes > 0 && activeVideo.downloaded > 0
        ? `${Math.min(100, Math.round((activeVideo.downloaded / activeVideo.bytes) * 100))}%`
        : activeVideo.phase || undefined;
      setExternalDownload("video", { label: `Installing ${activeVideo.label}`, detail: pct, category: "video" });
    } else {
      setExternalDownload("video", null);
    }
  }, [customDownload.bytes, customDownload.downloaded, customDownload.phase, customDownload.repoId, customDownloadActive, models]);

  useEffect(() => () => {
    setExternalDownload("image", null);
    setExternalDownload("video", null);
  }, []);
  const displayed = models.filter((model) => (model.category ?? "image") === category);
  const actionsUnavailable = busy || Boolean(error);
  const addCustomModel = async () => {
    setAddingCustom(true);
    setCustomAddError("");
    setActionError("");
    try {
      const path = await window.studio.pickCustomImageModel(customGguf ? "gguf" : "folder");
      if (!path) return;
      const response = await fetch(`${getApiBaseUrl()}/api/models/custom/add`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ path, family: customFamily }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not add this model.");
      if (!Array.isArray(data.models)) throw new Error("The model service returned an invalid status response.");
      setModels(data.models);
      setError("");
    } catch (error) {
      setCustomAddError(error instanceof Error ? error.message : "Could not add this model.");
    } finally {
      setAddingCustom(false);
    }
  };
  const downloadCustomModel = async () => {
    if (startingDownload || downloading || busy) return;
    setStartingDownload(true);
    setActionError("");
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/models/custom/download`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ repoId: customRepo.trim(), family: customFamily }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not start the Hugging Face download.");
      if (data.customImageDownload) setCustomDownload(data.customImageDownload);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not start the Hugging Face download.");
    } finally {
      setStartingDownload(false);
    }
  };
  const [cancellingCustom, setCancellingCustom] = useState(false);
  const cancelCustomDownload = async () => {
    if (cancellingCustom) return;
    setCancellingCustom(true);
    setActionError("");
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/models/custom/cancel`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(10_000), body: "{}",
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not cancel the download.");
      if (data.customImageDownload) setCustomDownload(data.customImageDownload);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not cancel the download.");
    } finally {
      setCancellingCustom(false);
    }
  };
  const textEncoderAction = async (operation: string, body?: Record<string, unknown>) => {
    setBusy(true);
    setActionError("");
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/models/4b/text-encoder/${operation}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify(body ?? {}),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not update the FLUX.2 Klein 4B text encoder.");
      if (!Array.isArray(data.models)) throw new Error("The model service returned an invalid status response.");
      setModels(data.models);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not update the FLUX.2 Klein 4B text encoder.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="preferences-section" aria-labelledby="models-title">
      <div className="preferences-section-heading">
        <div>
          <h3 id="models-title">{category === "video" ? "Video models" : "Image models"}</h3>
          <p>
            {category === "video" ? "Generate short clips from a still image." : "Install the image models you need. They load when you generate."}
          </p>
        </div>
      </div>
      {category === "image" && window.studio.platform !== "darwin" ? <details className="model-library-custom" ref={customDetails}>
      <summary className="ui-disclosure-trigger model-library-custom-trigger"><Plus size={16} aria-hidden="true" />Add custom model<ChevronDown className="model-library-custom-chevron" size={14} aria-hidden="true" /></summary>
      <div className="model-library-import">
        <label>
          <span>Model family</span>
          <Select aria-label="Custom image model family" value={customFamily} disabled={addingCustom || startingDownload || downloading || busy}
            options={[...CUSTOM_IMAGE_FAMILIES, ...(window.studio.platform === "win32" ? CUSTOM_GGUF_FAMILIES : [])].map(([value, label]) => ({ value, label }))}
            onChange={(family) => { setCustomFamily(family); setCustomAddError(""); }} />
        </label>
        {!customGguf ? <div className="model-library-hub-repo">
          <label htmlFor="custom-model-repository">Hugging Face repository</label>
          <div className="model-library-download-row">
            <Input id="custom-model-repository" name="repository" autoComplete="off" spellCheck={false} placeholder="owner/model or Hugging Face URL…" value={customRepo} disabled={startingDownload || downloading || busy} onChange={(event) => { setCustomRepo(event.target.value); setCustomAddError(""); setActionError(""); }} onKeyDown={(event) => { if (event.key === "Enter" && customRepo.trim() && !startingDownload && !downloading && !busy && !addingCustom && !error) void downloadCustomModel(); }} />
            {customDownloadActive ? (
              <Button loading={cancellingCustom} disabled={busy || cancellingCustom} onClick={() => void cancelCustomDownload()}>{cancellingCustom ? "Cancelling…" : "Cancel download"}</Button>
            ) : (
              <Button variant="primary" loading={startingDownload} disabled={!customRepo.trim() || startingDownload || addingCustom || downloading || busy || Boolean(error)} onClick={() => void downloadCustomModel()}>{startingDownload ? "Starting…" : "Download"}</Button>
            )}
          </div>
        </div> : null}
        <div className="model-library-local-source">
          <div>
            <strong>{customGguf ? "Link an SDXL model" : "Already have an export?"}</strong>
            <p>{customFamily === "sdxl-gguf-split"
              ? "Keep clip_l, clip_g, and vae (.gguf or .safetensors) beside the diffusion file. Uses Intel Vulkan."
              : customGguf ? "Links a complete checkpoint in place. Uses Intel Vulkan."
                : "Link a local folder without copying its files."}</p>
          </div>
          <Button disabled={addingCustom || startingDownload || downloading || busy || Boolean(error)} onClick={() => void addCustomModel()}>
            {addingCustom ? "Validating…" : customGguf ? "Add GGUF file" : "Add local folder"}
          </Button>
        </div>
        {customAddError ? <ErrorMessage>{customAddError}</ErrorMessage> : null}
        {customDownload.status !== "idle" ? (
          <div className="model-library-download-status" role="status" aria-live="polite">
            <span>{customDownload.phase || customDownload.status}{customDownload.repoId ? ` · ${customDownload.repoId}` : ""}</span>
            {["checking", "downloading", "validating"].includes(customDownload.status) ? (
              customDownload.status === "downloading" && (customDownload.bytes ?? 0) > 0 ? (
                <><ProgressBar aria-label="Custom OpenVINO model download" value={customDownload.downloaded ?? 0} max={customDownload.bytes} /><small>{((customDownload.downloaded ?? 0) / 1e9).toFixed(2)} / {((customDownload.bytes ?? 0) / 1e9).toFixed(2)} GB</small></>
              ) : <ProgressBar aria-label="Custom model setup is in progress" />
            ) : null}
            {customDownload.error ? <ErrorMessage>{customDownload.error}</ErrorMessage> : null}
          </div>
        ) : null}
      </div>
      </details> : null}
      {!models.length && !error ? (
        <p role="status">Checking installed models…</p>
      ) : null}
      {error ? <ErrorMessage>{error}</ErrorMessage> : null}
      {actionError ? <ErrorMessage>{actionError}</ErrorMessage> : null}
      <div className="model-library-grid">
        {(recommendedId ? [...displayed].sort((a, b) => Number(b.id === recommendedId) - Number(a.id === recommendedId)) : displayed).map((model) => {
          const isActiveJob = ["downloading", "verifying", "preparing", "installing", "checking-runtime"].includes(model.state);
          const isExpanded = expandedIds.has(model.id) || isActiveJob || remove === model.id;
          const hasExpandableDetails = showDownloadRequirements(model)
            || Boolean(model.quantization && model.description)
            || model.id.startsWith("custom-")
            || model.id.startsWith("tame-pony-")
            || isKleinLoraModel(model.id)
            || model.id === "qwen21-turbo"
            || (["4b", "4b-lora"].includes(model.id) && Boolean(model.uncensoredTextEncoder));
          return (
          <ModelCard
            className={`model-card-compact ${model.id === "qwen21-turbo" ? "model-library-card-qwen" : model.id.startsWith("tame-pony-") || model.id.startsWith("custom-") ? "model-library-card-sdxl" : ""}`.trim()}
            key={model.id}
            aria-busy={isActiveJob || undefined}
          >
            <ModelCardHeading icon={category === "video" ? <Clapperboard size={16} /> : <ImageIcon size={16} />}>
              <div className="model-card-heading">
                <h4 id={`${cardPrefix}${model.id}-name`} title={model.label}>{model.label}</h4>
                {model.id === recommendedId && !model.installed && <span className="model-card-badge">Recommended</span>}
              </div>
            </ModelCardHeading>
            <p>
              {model.quantization ? model.quantization : model.id.startsWith("custom-")
              ? `${model.familyLabel ?? model.family ?? "Custom model"} · ${model.sourceType === "huggingface" ? "Hugging Face" : model.id.startsWith("custom-gguf-") ? "Local file" : "Local folder"}`
              : model.id === "qwen21-turbo"
              ? "8 steps · INT8"
                : model.id.startsWith("tame-pony-")
                  ? `SDXL · ${model.id.endsWith("-int8") ? "INT8" : "FP16"}`
                  : isKleinLoraModel(model.id) ? "LoRA-ready" : model.id === "4b" ? "Smaller download and lower memory use" : "Larger model"}
              {model.bytes > 0 && !model.id.startsWith("custom-") ? ` · ${(model.bytes / 1e9).toFixed(2)} GB` : null}
            </p>
            {isExpanded && showDownloadRequirements(model) && (
              <dl className="model-download-requirements" id={`${cardPrefix}${model.id}-requirements`}>
                <dt>{["paused", "failed"].includes(model.state) ? "Full download" : "Download"}</dt><dd>{(model.bytes / 1e9).toFixed(2)} GB</dd>
                {!!model.generationDevices?.length && <><dt>Device</dt><dd>{model.generationDevices.map((device) => generationDeviceLabels[device]).join(", ")}</dd></>}
                <dt>Free space</dt><dd>At least {(Math.ceil(model.minimumFreeBytes / 1e7) / 100).toFixed(2)} GB for a fresh install</dd>
                {!!model.downloadIncludes?.length && <><dt>Includes</dt><dd>{model.downloadIncludes.join(", ")}</dd></>}
              </dl>
            )}
            {isExpanded && model.quantization ? <p className="model-library-note">{model.description}{model.memoryGiB ? ` Recommended GPU memory budget: ${model.memoryGiB} GiB.` : ""}</p> : null}
            {isExpanded && model.id.startsWith("custom-") ? (
              <p className="model-library-note" title={model.repoId}>Text to image · {model.sourceType === "huggingface" ? model.repoId : "Linked in place; source files are kept on removal."}</p>
            ) : isExpanded && model.id.startsWith("tame-pony-") ? (
              <p className="model-library-note">Text to image · 1024 × 1024 · 30 steps · guidance 7.0. Licensed under FAIPL-1.0-SD.</p>
            ) : null}
            {isExpanded && isKleinLoraModel(model.id) ? <p className="model-library-note">Use LoRAs trained for this model size.{model.repo ? <> <a className="ui-link" href={`https://huggingface.co/${model.repo}`} target="_blank" rel="noreferrer">Model details</a></> : null}</p> : null}
            {isExpanded && model.id === "qwen21-turbo" ? (
              <div className="model-library-note">
                <p>Qwen Research License · non-commercial research/evaluation only.</p>
                <p>Setup needs additional disk space. Fern uses an available GPU automatically; CPU can be enabled in Preferences. One image per request.</p>
              </div>
            ) : null}
            {isExpanded && model.id === "flux3-klein" ? (
              <p className="model-library-note">FLUX Kommunity License · includes LICENSE.md and NOTICE.md.</p>
            ) : null}
            {isExpanded && ["4b", "4b-lora"].includes(model.id) && model.uncensoredTextEncoder ? (
              <details className="model-library-encoder-option" ref={(element) => { if (element) encoderDetails.current.set(model.id, element); else encoderDetails.current.delete(model.id); }}>
                <summary><span>Uncensored text encoder</span><span className="model-library-encoder-summary">{model.uncensoredTextEncoder.enabled ? "Enabled" : model.uncensoredTextEncoder.installed ? "Downloaded" : "+ 2.1 GB"}</span><ChevronDown className="model-library-encoder-chevron" size={16} aria-hidden="true" /></summary>
                <div className="model-library-encoder-content">
                <p className="model-library-note">Use one optional encoder with FLUX.2 Klein 4B and FLUX.2 Klein 4B · LoRA. The standard encoders stay available. <a className="ui-link" href={`https://huggingface.co/${model.uncensoredTextEncoder.repoId}`} target="_blank" rel="noreferrer">Model details and license</a></p>
                {!model.installed ? (
                  <p className="model-library-note">Install this model first.</p>
                ) : model.uncensoredTextEncoder.installed ? (
                  <>
                    <label className="model-library-encoder-toggle">
                      <Checkbox
                        aria-label={`Use uncensored text encoder for ${model.label}`}
                        checked={model.uncensoredTextEncoder.enabled}
                        disabled={actionsUnavailable || downloading}
                        onChange={(event) => void textEncoderAction("setting", { enabled: event.target.checked })}
                      />
                      Use uncensored text encoder
                    </label>
                    {removeEncoder === model.id ? (
                      <InlineConfirmation confirmLabel="Remove encoder" disabled={actionsUnavailable || downloading} onCancel={() => { setRemoveEncoder(null); removalFocus.restore(`encoder-${model.id}`); }} onConfirm={() => { setRemoveEncoder(null); void textEncoderAction("remove"); }}>
                        Remove the shared optional encoder? Both models and their standard encoders stay installed.
                      </InlineConfirmation>
                    ) : <Button ref={removalFocus.register(`encoder-${model.id}`)} type="button" disabled={actionsUnavailable || downloading} onClick={() => setRemoveEncoder(model.id)}>Remove optional encoder</Button>}
                  </>
                ) : ["downloading", "verifying"].includes(model.uncensoredTextEncoder.state) ? (
                  <>
                    <p className="model-library-status" role="status">{model.uncensoredTextEncoder.phase || "Downloading optional text encoder…"}</p>
                    {model.uncensoredTextEncoder.bytes > 0 ? <><ProgressBar aria-label="Uncensored Klein text encoder download" value={model.uncensoredTextEncoder.downloaded} max={model.uncensoredTextEncoder.bytes} /><small>{(model.uncensoredTextEncoder.downloaded / 1e9).toFixed(2)} / {(model.uncensoredTextEncoder.bytes / 1e9).toFixed(2)} GB</small></> : <ProgressBar aria-label="Checking model download access" />}
                    <Button  type="button" disabled={actionsUnavailable} onClick={() => void textEncoderAction("pause")}>Cancel download</Button>
                  </>
                ) : (
                  <>
                    {model.uncensoredTextEncoder.error ? <ErrorMessage>{model.uncensoredTextEncoder.error}</ErrorMessage> : null}
                    <Button  type="button" disabled={actionsUnavailable || downloading} onClick={() => void textEncoderAction("install")}>
                      {model.uncensoredTextEncoder.state === "paused" ? "Resume download" : model.uncensoredTextEncoder.state === "failed" ? "Retry download" : "Download · about 2.1 GB"}
                    </Button>
                  </>
                )}
                </div>
              </details>
            ) : null}
            <ModelStatus installed={model.state === "installed"} aria-live="polite">
              {model.state === "preparing" ? model.phase || "Preparing Intel GPU runtime…"
                : model.state === "installed" && model.quantization ? (window.studio.platform === "darwin" ? "Installed · Apple GPU" : "Installed · Intel GPU")
                : model.state === "not-installed"
                ? "Not installed"
                : model.state === "installed"
                  ? model.runtimeBackend
                    ? model.setupUnavailableReason ? "Installed" : `Installed · ${model.runtimeBackend}`
                    : model.id.startsWith("custom-gguf-")
                    ? "Installed · local GGUF linked"
                    : model.id.startsWith("custom-")
                    ? model.sourceType === "huggingface" ? "Installed · Hugging Face export downloaded" : "Installed · local OpenVINO export linked"
                    : model.id.startsWith("tame-pony-")
                      ? "Installed · OpenVINO SDXL files present"
                      : "Installed · OpenVINO runtime ready"
                  : model.state === "installing"
                    ? model.phase?.replace("FERN_QWEN_PROGRESS:", "") || "Setting up official Qwen Turbo…"
                    : model.state === "checking-runtime"
                      ? "Checking OpenVINO runtime and available devices…"
                    : model.state === "repair-needed"
                      ? model.id.startsWith("custom-") ? "Model folder unavailable. Add the export folder again." : "Incomplete model files. Remove them, then install again."
                      : model.state === "runtime-unavailable"
                        ? model.id.startsWith("custom-")
                            ? "Model files are present, but OpenVINO GenAI is unavailable."
                            : model.id.startsWith("tame-pony-")
                            ? "Model files are present, but this Fern runtime cannot load OpenVINO SDXL."
                            : "Model files are present, but this Fern runtime cannot load OpenVINO Qwen."
                    : model.state}
            </ModelStatus>
            {model.state === "preparing" ? <ProgressBar aria-label={`${model.label} setup`} /> : null}
            {model.id === "qwen21-turbo" && model.state === "installing" ? (
              model.downloaded > 0 && model.downloaded < model.bytes ? (
                <>
                  <ProgressBar
                    aria-label="Qwen Turbo model download"
                    value={model.downloaded}
                    max={model.bytes}
                  />
                  <p>
                    {(model.downloaded / 1e9).toFixed(2)} / {(model.bytes / 1e9).toFixed(2)} GB
                  </p>
                </>
              ) : (
                <ProgressBar aria-label="Qwen Turbo setup is in progress" />
              )
            ) : null}
            {model.id === "qwen21-turbo" && model.installed ? (
              <p className="model-library-note">
                The current OpenVINO graph runs without the checkpoint’s KV cache. Fern keeps it warm for about 5 minutes after generation.
              </p>
            ) : null}
            {["downloading", "verifying", "paused"].includes(model.state) ? (() => {
              const targetBytes = model.addon && model.editAddon ? model.editAddon.bytes : model.bytes;
              return (
                <>
                  <ProgressBar
                    aria-label={`${model.label} download`}
                    value={model.downloaded}
                    max={targetBytes}
                  />
                  <p>
                    {(model.downloaded / 1e9).toFixed(2)} /{" "}
                    {(targetBytes / 1e9).toFixed(2)} GB
                  </p>
                </>
              );
            })() : null}
            {model.error && model.state === "repair-needed" && model.id.startsWith("custom-") ? (
              <Disclosure className="model-library-error-details" label="Technical details">
                <pre>{model.error}</pre>
              </Disclosure>
            ) : model.error ? <ErrorMessage>{model.error}</ErrorMessage> : null}
            {model.id === "qwen21-turbo" && model.logs?.length ? (
              <Disclosure className="model-library-details" label="Setup details">
                <ul>{model.logs.slice(-8).map((line, index) => <li key={`${index}-${line}`}>{line.replace("FERN_QWEN_PROGRESS:", "")}</li>)}</ul>
              </Disclosure>
            ) : null}
            {model.setupUnavailableReason ? <p>{model.setupUnavailableReason}</p> : null}
            <ModelCardActions>
              {model.id.startsWith("custom-") ? (
                remove === model.id ? (
                  <InlineConfirmation confirmLabel="Remove model" disabled={actionsUnavailable || downloading} onCancel={() => { setRemove(null); removalFocus.restore(model.id); }} onConfirm={() => void action(model.id, "remove")}>
                    {model.sourceType === "huggingface" ? "Remove the downloaded model files from Fern?" : "Remove this model from Fern? Its files stay untouched."}
                  </InlineConfirmation>
                ) : <Button ref={removalFocus.register(model.id)} disabled={actionsUnavailable || downloading} onClick={() => setRemove(model.id)}>Remove</Button>
              ) : model.state === "installing" && model.id === "qwen21-turbo" ? (
                <Button

                  disabled={actionsUnavailable}
                  onClick={() => void action(model.id, "pause")}
                >
                  Cancel setup
                </Button>
              ) : ["downloading", "verifying", "preparing"].includes(model.state) ? (
                <Button

                  disabled={actionsUnavailable}
                  onClick={() => void action(model.id, "pause")}
                >
                  {model.state === "preparing" ? "Cancel setup" : "Pause"}
                </Button>
              ) : !model.installed && !model.setupUnavailableReason && !["repair-needed", "checking-runtime"].includes(model.state) ? (
                <Button
                  variant={model.id === recommendedId ? "primary" : "secondary"}
                  aria-describedby={isExpanded && showDownloadRequirements(model) ? `${cardPrefix}${model.id}-name ${cardPrefix}${model.id}-requirements` : undefined}
                  disabled={actionsUnavailable || downloading}
                  onClick={() => void action(model.id, "install")}
                >
                  {model.id === "qwen21-turbo"
                    ? model.state === "paused"
                      ? "Resume setup"
                      : model.state === "failed"
                        ? "Retry setup"
                        : model.state === "runtime-unavailable"
                          ? "Repair runtime"
                          : "Install"
                    : ["paused", "failed"].includes(model.state)
                      ? "Resume download"
                      : "Install"}
                </Button>
              ) : model.installed && model.editAddon && !model.editAddon.installed && !model.setupUnavailableReason && model.state === "installed" ? (
                <Button
                  variant="secondary"
                  disabled={actionsUnavailable || downloading}
                  onClick={() => void action(model.id, "install")}
                >
                  {`Add image editing (${Math.round(model.editAddon.bytes / 1e6)} MB)`}
                </Button>
              ) : null}
              {!model.id.startsWith("custom-") &&
              (model.installed ||
                ["failed", "paused", "repair-needed", "runtime-unavailable"].includes(model.state)) ? (
                remove === model.id ? (
                  <InlineConfirmation confirmLabel="Remove model" disabled={actionsUnavailable || downloading} onCancel={() => { setRemove(null); removalFocus.restore(model.id); }} onConfirm={() => void action(model.id, "remove")}>
                    {category === "video" ? "Remove model files? Your saved clips stay." : "Remove model files? Your images and threads stay."}
                  </InlineConfirmation>
                ) : (
                  <Button
                    ref={removalFocus.register(model.id)}
                    disabled={actionsUnavailable || downloading}
                    onClick={() => setRemove(model.id)}
                  >
                    Remove
                  </Button>
                )
              ) : null}
              {hasExpandableDetails ? (
                <Button variant="ghost" className="ui-button--sm model-card-details-toggle" aria-expanded={isExpanded} onClick={() => toggleDetails(model.id)}>
                  <span>{isExpanded ? "Hide details" : "Details"}</span>
                  <ChevronDown size={13} className="ui-caret-flip" data-open={isExpanded || undefined} aria-hidden="true" />
                </Button>
              ) : null}
            </ModelCardActions>
          </ModelCard>
        ); })}
      </div>
    </section>
  );
}
