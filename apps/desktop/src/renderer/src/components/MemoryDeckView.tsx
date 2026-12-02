import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowsClockwiseIcon as RefreshCw } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { ArrowsLeftRightIcon as SwapIcon } from "@phosphor-icons/react/dist/csr/ArrowsLeftRight";
import { ColumnsIcon as Columns } from "@phosphor-icons/react/dist/csr/Columns";
import { CpuIcon as Cpu } from "@phosphor-icons/react/dist/csr/Cpu";
import { CubeIcon as Cube } from "@phosphor-icons/react/dist/csr/Cube";
import { EjectIcon as Eject } from "@phosphor-icons/react/dist/csr/Eject";
import { EyeIcon as Eye } from "@phosphor-icons/react/dist/csr/Eye";
import { SparkleIcon as Sparkle } from "@phosphor-icons/react/dist/csr/Sparkle";
import {
  ejectDeckSlot,
  fetchModelDeck,
  loadDeckSlot,
  setDeckSpeculative,
  setModelIdleTtl,
  swapDeckSlots,
  type DeckCatalogModel,
  type DeckSlotId,
  type DeckSlotState,
  type ModelDeckSnapshot,
} from "../lib/api";
import { notify } from "../lib/notifications";
import { Button, PageHeader, SegmentedControl, Select } from "./ui/controls";
import "./MemoryDeckView.css";

const CONTEXT_OPTIONS = [
  { value: 4096, label: "4k" },
  { value: 8192, label: "8k" },
  { value: 16384, label: "16k" },
  { value: 32768, label: "32k" },
] as const;

const DEVICE_OPTIONS = [
  { value: "AUTO", label: "Auto" },
  { value: "GPU", label: "GPU" },
  { value: "CPU", label: "CPU" },
] as const;

const TTL_OPTIONS = [
  { value: 0, label: "Never" },
  { value: 300, label: "5 min" },
  { value: 900, label: "15 min" },
  { value: 1800, label: "30 min" },
  { value: 3600, label: "60 min" },
] as const;

function formatGb(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "0.0 GB";
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function estimateForContext(model: DeckCatalogModel, contextSize: number): number {
  const cached = model.contextEstimates?.[String(contextSize)];
  if (typeof cached === "number" && cached > 0) return cached;
  return model.estimatedTotalBytes;
}

export interface MemoryDeckViewProps {
  active: boolean;
  embedded?: boolean;
  onOpenModels: () => void;
  onOpenSplitChat: (slotAModelId: string | null, slotBModelId: string | null) => void;
  onDeckChanged?: (snapshot: ModelDeckSnapshot) => void;
}

export function MemoryDeckView({
  active,
  embedded = false,
  onOpenModels,
  onOpenSplitChat,
  onDeckChanged,
}: MemoryDeckViewProps) {
  const [deck, setDeck] = useState<ModelDeckSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [targetContext, setTargetContext] = useState<number>(8192);
  const [targetDevice, setTargetDevice] = useState<"AUTO" | "GPU" | "CPU">("AUTO");
  const [hoveredModelId, setHoveredModelId] = useState<string | null>(null);

  const refresh = useCallback(
    async (force = false) => {
      try {
        const snap = await fetchModelDeck(force);
        setDeck(snap);
        setLoadError(null);
        onDeckChanged?.(snap);
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : "Could not reach Fern’s Model Deck service.");
      }
    },
    [onDeckChanged],
  );

  useEffect(() => {
    if (!active) return;
    setLoading(true);
    void refresh(true).finally(() => setLoading(false));
  }, [active, refresh]);

  const anySlotLoading = Boolean(deck?.slots?.some((s) => s.status === "loading"));

  useEffect(() => {
    if (!active) return;
    const intervalMs = anySlotLoading ? 800 : 3500;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, anySlotLoading, refresh]);

  const handleLoad = async (
    slotId: DeckSlotId,
    modelId: string,
    device: "AUTO" | "GPU" | "CPU" = targetDevice,
    contextSize: number = targetContext,
  ) => {
    setBusyAction(`load:${slotId}:${modelId}`);
    try {
      const snap = await loadDeckSlot({ slotId, modelId, device, contextSize });
      setDeck(snap);
      onDeckChanged?.(snap);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleEject = async (slotId: DeckSlotId | "image" | "all") => {
    setBusyAction(`eject:${slotId}`);
    try {
      const snap = await ejectDeckSlot(slotId);
      setDeck(snap);
      onDeckChanged?.(snap);
      notify(
        slotId === "all"
          ? "Ejected all resident models."
          : slotId === "image"
            ? "Unloaded resident image model."
            : `Ejected ${slotId === "slot-a" ? "Slot A" : "Slot B"}.`,
      );
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwap = async () => {
    setBusyAction("swap");
    try {
      const snap = await swapDeckSlots();
      setDeck(snap);
      onDeckChanged?.(snap);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleTtlChange = async (seconds: number) => {
    if (busyAction !== null) return;
    setBusyAction("ttl");
    try {
      const res = await setModelIdleTtl(seconds);
      setDeck((prev) => (prev ? { ...prev, idleTtlSeconds: res.idleTtlSeconds } : prev));
      notify(seconds > 0 ? `Idle auto-unload set to ${Math.round(seconds / 60)} min.` : "Idle auto-unload disabled.");
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const ggufModels = useMemo(
    () => (deck?.installedModels ?? []).filter((m) => m.format.toLowerCase() === "gguf"),
    [deck?.installedModels],
  );
  const speculative = deck?.speculative;

  const handleSpeculativeChange = async (enabled: boolean, draftModelId: string | null) => {
    setBusyAction("speculative");
    try {
      const snap = await setDeckSpeculative({ enabled, draftModelId });
      setDeck(snap);
      onDeckChanged?.(snap);
      notify(
        snap.speculative?.enabled
          ? `Speculative decoding enabled with ${snap.speculative.draftModelName}.`
          : "Speculative decoding disabled.",
      );
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const budget = deck?.budget;
  const slots = deck?.slots;
  const slotA = slots?.[0];
  const slotB = slots?.[1];

  const hoveredModel = useMemo(() => {
    if (!hoveredModelId || !deck) return null;
    const found = deck.installedModels?.find((m) => m.id === hoveredModelId);
    if (!found || found.loadedSlot) return null;
    return found;
  }, [deck, hoveredModelId]);

  const gaugeMetrics = useMemo(() => {
    const total = Math.max(budget?.gpuAvailableBytes || 1, 1);
    const aBytes = budget?.slotABytes || 0;
    const bBytes = budget?.slotBBytes || 0;
    const imgBytes = deck?.residentImageModel?.estimatedTotalBytes || 0;
    const aPct = Math.min(100, (aBytes / total) * 100);
    const bPct = Math.min(Math.max(0, 100 - aPct), (bBytes / total) * 100);
    const imgPct = Math.min(Math.max(0, 100 - aPct - bPct), (imgBytes / total) * 100);
    const usedPct = aPct + bPct + imgPct;

    let previewBytes = 0;
    let previewPct = 0;
    let previewFit: "fits" | "partial" | "over" | null = null;
    let previewLabel = "";

    if (hoveredModel && budget) {
      previewBytes = targetDevice === "CPU" ? 0 : estimateForContext(hoveredModel, targetContext);
      const remaining = budget.remainingGpuBytes;
      const projectedUsed = budget.usedByModelsBytes + previewBytes;
      if (targetDevice === "CPU") {
        previewFit = "fits";
        previewLabel = `${hoveredModel.name} · CPU RAM (${formatGb(estimateForContext(hoveredModel, targetContext))})`;
      } else if (previewBytes <= remaining * 0.94) {
        previewFit = "fits";
        const left = Math.max(0, budget.gpuAvailableBytes - projectedUsed);
        previewLabel = `+${formatGb(previewBytes)} (${hoveredModel.name}) · ${formatGb(left)} GPU left`;
      } else if (remaining > 0 && previewBytes <= remaining * 1.35) {
        previewFit = "partial";
        const spill = Math.max(0, projectedUsed - budget.gpuAvailableBytes);
        previewLabel = `+${formatGb(previewBytes)} (${hoveredModel.name}) · ~${formatGb(spill)} RAM offload`;
      } else {
        previewFit = "over";
        const shortBy = Math.max(0, projectedUsed - budget.gpuAvailableBytes);
        previewLabel = `+${formatGb(previewBytes)} (${hoveredModel.name}) · needs ${formatGb(shortBy)} — eject a slot`;
      }
      previewPct = Math.min(Math.max(0, 100 - usedPct), (previewBytes / total) * 100);
    }

    return { aPct, bPct, imgPct, imgBytes, previewPct, previewFit, previewLabel };
  }, [budget, deck?.residentImageModel?.estimatedTotalBytes, hoveredModel, targetContext, targetDevice]);

  const anyLoadedOrLoading = Boolean(slots?.some((s) => s.status === "loaded" || s.status === "loading") || deck?.residentImageModel);
  const canSwap = Boolean(slots && (slotA?.status === "loaded" || slotB?.status === "loaded") && !anySlotLoading);
  const canOpenSplit = Boolean(slotA?.status === "loaded" && slotB?.status === "loaded");

  const renderSlotCard = (slot: DeckSlotState | undefined, fallbackId: DeckSlotId) => {
    const slotId = slot?.slotId ?? fallbackId;
    const isA = slotId === "slot-a";
    const status = slot?.status ?? "empty";
    const isLoaded = status === "loaded";
    const isLoading = status === "loading";
    const isError = status === "error";

    return (
      <article
        className={`deck-slot-card${status === "empty" ? " is-empty" : ""}${isLoaded ? " is-loaded" : ""}`}
        key={slotId}
        aria-label={slot?.label ?? (isA ? "Slot A · Primary" : "Slot B · Secondary")}
      >
        <div className="deck-slot-top">
          <span className="deck-slot-tag">
            <span className={`deck-swatch ${isA ? "deck-swatch--a" : "deck-swatch--b"}`} aria-hidden="true" />
            {slot?.label ?? (isA ? "Slot A · Primary" : "Slot B · Secondary")}
          </span>
          <span className="deck-slot-status">
            <span
              className={`deck-status-dot${
                isLoaded
                  ? " deck-status-dot--live"
                  : isLoading
                    ? " deck-status-dot--loading"
                    : isError
                      ? " deck-status-dot--error"
                      : ""
              }`}
              aria-hidden="true"
            />
            {isLoaded ? "Resident" : isLoading ? "Loading" : isError ? "Failed" : "Empty"}
          </span>
        </div>

        {isLoaded && slot ? (
          <>
            <div className="deck-slot-model">
              <h4 className="deck-slot-model-name" title={slot.modelName || slot.modelId || ""}>
                {slot.modelName || slot.modelId}
              </h4>
              <div className="deck-slot-specs">
                <span className="ui-mono-badge">{(slot.format || "gguf").toUpperCase()}</span>
                <span className="ui-mono-badge">
                  {slot.backend ? `${slot.backend.toUpperCase()} · ` : ""}
                  {slot.device || "GPU"}
                </span>
                <span>
                  {formatGb(slot.weightsBytes)} weights + {formatGb(slot.kvCacheBytes)} KV ={" "}
                  <strong>{formatGb(slot.estimatedTotalBytes)}</strong>
                </span>
              </div>
            </div>
            <div className="deck-slot-controls">
              <div className="deck-slot-pickers">
                <SegmentedControl
                  label={`${slot.label} context length`}
                  value={String(slot.contextSize || 8192)}
                  options={CONTEXT_OPTIONS.map((opt) => ({ value: String(opt.value), label: opt.label }))}
                  onChange={(next) => {
                    if (slot.modelId) {
                      void handleLoad(
                        slotId,
                        slot.modelId,
                        (slot.device === "CPU" ? "CPU" : "GPU") as "AUTO" | "GPU" | "CPU",
                        Number(next),
                      );
                    }
                  }}
                />
              </div>
              <Button
                variant="secondary"
                className="ui-button--sm"
                disabled={busyAction !== null}
                onClick={() => void handleEject(slotId)}
              >
                <Eject size={14} weight="fill" aria-hidden="true" />
                Eject
              </Button>
            </div>
          </>
        ) : isLoading && slot ? (
          <>
            <div className="deck-slot-model">
              <h4 className="deck-slot-model-name">{slot.modelName || slot.modelId}</h4>
              <span className="text-thinking">{slot.phase || "Loading model weights…"}</span>
              <div className="deck-slot-specs">
                <span>Projected {formatGb(slot.estimatedTotalBytes)}</span>
                <span>·</span>
                <span>{Math.round((slot.contextSize || 8192) / 1024)}k ctx</span>
              </div>
            </div>
            <div className="deck-slot-controls">
              <span className="ui-mono-badge">{slot.device || "AUTO"}</span>
              <Button
                variant="ghost"
                className="ui-button--sm"
                loading={busyAction === `eject:${slotId}`}
                disabled={busyAction !== null}
                onClick={() => void handleEject(slotId)}
              >
                {busyAction === `eject:${slotId}` ? "Cancelling…" : "Cancel"}
              </Button>
            </div>
          </>
        ) : isError && slot ? (
          <>
            <div className="deck-slot-model">
              <h4 className="deck-slot-model-name">{slot.modelName || slot.modelId || "Load failed"}</h4>
              <p className="deck-slot-error">{slot.error || "Could not load model into this slot."}</p>
            </div>
            <div className="deck-slot-controls">
              <span />
              <Button
                variant="secondary"
                className="ui-button--sm"
                loading={busyAction === `eject:${slotId}`}
                disabled={busyAction !== null}
                onClick={() => void handleEject(slotId)}
              >
                {busyAction === `eject:${slotId}` ? "Clearing…" : "Clear slot"}
              </Button>
            </div>
          </>
        ) : (
          <div className="deck-slot-empty-copy">
            <strong>{isA ? "Primary slot open" : "Secondary slot open"}</strong>
            <span>
              {budget
                ? `${formatGb(budget.remainingGpuBytes)} GPU headroom ready. Pick a model below to load.`
                : "Inspecting local GPU memory…"}
            </span>
          </div>
        )}
      </article>
    );
  };

  const headerActions = (
    <div className="deck-header-actions">
      <Button
        variant="primary"
        disabled={!canOpenSplit}
        title={
          canOpenSplit
            ? "Open Split Chat with Slot A and Slot B side-by-side"
            : "Load models into both Slot A and Slot B to launch dual-model Split Chat"
        }
        onClick={() => onOpenSplitChat(slotA?.modelId ?? null, slotB?.modelId ?? null)}
      >
        <Columns size={14} aria-hidden="true" />
        Open Split Chat
      </Button>
      {anyLoadedOrLoading ? (
        <Button
          variant="secondary"
          loading={busyAction === "eject:all"}
          disabled={busyAction !== null}
          onClick={() => void handleEject("all")}
        >
          {busyAction !== "eject:all" ? <Eject size={14} weight="fill" aria-hidden="true" /> : null}
          {busyAction === "eject:all" ? "Ejecting…" : "Eject all"}
        </Button>
      ) : null}
      <Button
        variant="ghost"
        disabled={loading}
        aria-busy={loading || undefined}
        aria-label="Refresh GPU telemetry"
        onClick={() => {
          setLoading(true);
          void refresh(true).finally(() => setLoading(false));
        }}
      >
        <RefreshCw size={14} className={loading ? "spin" : undefined} aria-hidden="true" />
        Refresh
      </Button>
    </div>
  );

  return (
    <section
      className={embedded ? "deck-embedded" : "shell-page deck-view"}
      hidden={!active}
      aria-labelledby="deck-heading"
    >
      {embedded ? (
        <div className="deck-embedded-header">
          <div>
            <h3 id="deck-heading">GPU Memory &amp; Active Slots</h3>
            <p>Load up to two local models into Slot A and Slot B, swap active slots, or launch Split Chat.</p>
          </div>
          {headerActions}
        </div>
      ) : (
        <PageHeader
          className="shell-page-header"
          id="deck-heading"
          title="Model Deck"
          description="Manage dual-slot GPU memory, load or eject local models, and launch Split Chat."
          actions={headerActions}
        />
      )}

      <div className={embedded ? "deck-embedded-body" : "shell-page-body deck-body"}>
        {loadError && !deck ? (
          <div className="deck-error-banner" role="alert">
            <span>{loadError}</span>
            <Button
              variant="secondary"
              className="ui-button--sm"
              loading={loading}
              onClick={() => {
                setLoading(true);
                void refresh(true).finally(() => setLoading(false));
              }}
            >
              {loading ? "Retrying…" : "Retry"}
            </Button>
          </div>
        ) : null}

        {/* Hero GPU Fuel Gauge */}
        <section className="deck-gauge-card" aria-label="GPU memory allocation">
          <div className="deck-gauge-top">
            <div className="deck-gpu-identity">
              <Cpu size={16} aria-hidden="true" />
              <h3>{budget?.gpuName ?? (loadError ? "Hardware telemetry unavailable" : "Probing GPU hardware…")}</h3>
              {budget ? (
                <span className="ui-mono-badge">
                  {budget.gpuVendor === "cpu"
                    ? "CPU RAM"
                    : budget.gpuIntegrated
                      ? `${budget.gpuDeviceType} · Shared`
                      : budget.gpuDeviceType}
                </span>
              ) : null}
            </div>
            <div className="deck-gpu-numbers">
              <span className="deck-gpu-used">
                {budget
                  ? `${formatGb(budget.usedByModelsBytes)} / ${formatGb(budget.gpuAvailableBytes)}`
                  : "— / —"}
              </span>
              <span
                className="deck-gpu-free"
                data-tone={
                  budget?.overBudget
                    ? "danger"
                    : (budget?.utilizationPct ?? 0) >= 82
                      ? "warn"
                      : undefined
                }
              >
                {budget
                  ? budget.overBudget
                    ? `Over budget (${budget.utilizationPct}%)`
                    : `${formatGb(budget.remainingGpuBytes)} free · ${budget.utilizationPct}%`
                  : ""}
              </span>
            </div>
          </div>

          <div
            className="deck-bar-track"
            role="meter"
            aria-label="Allocated GPU memory"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.min(100, budget?.utilizationPct ?? 0)}
          >
            {gaugeMetrics.aPct > 0 ? (
              <div
                className="deck-bar-seg deck-bar-seg--a"
                style={{ width: `${gaugeMetrics.aPct}%` }}
                title={`Slot A: ${formatGb(budget?.slotABytes)}`}
              />
            ) : null}
            {gaugeMetrics.bPct > 0 ? (
              <div
                className="deck-bar-seg deck-bar-seg--b"
                style={{ width: `${gaugeMetrics.bPct}%` }}
                title={`Slot B: ${formatGb(budget?.slotBBytes)}`}
              />
            ) : null}
            {gaugeMetrics.imgPct > 0 ? (
              <div
                className="deck-bar-seg deck-bar-seg--img"
                style={{ width: `${gaugeMetrics.imgPct}%` }}
                title={`Image GPU: ${formatGb(gaugeMetrics.imgBytes)}`}
              />
            ) : null}
            {gaugeMetrics.previewPct > 0 && gaugeMetrics.previewFit ? (
              <div
                className="deck-bar-seg deck-bar-seg--preview"
                data-fit={gaugeMetrics.previewFit}
                style={{ width: `${gaugeMetrics.previewPct}%` }}
              />
            ) : null}
          </div>

          <div className="deck-gauge-legend">
            <div className="deck-legend-items">
              <span className="deck-legend-item">
                <span className="deck-swatch deck-swatch--a" aria-hidden="true" />
                Slot A: {formatGb(budget?.slotABytes)}
              </span>
              <span className="deck-legend-item">
                <span className="deck-swatch deck-swatch--b" aria-hidden="true" />
                Slot B: {formatGb(budget?.slotBBytes)}
              </span>
              {gaugeMetrics.imgBytes > 0 ? (
                <span className="deck-legend-item">
                  <span className="deck-swatch deck-swatch--img" aria-hidden="true" />
                  Image: {formatGb(gaugeMetrics.imgBytes)}
                </span>
              ) : null}
              <span className="deck-legend-item">
                <span className="deck-swatch deck-swatch--free" aria-hidden="true" />
                Free: {formatGb(budget?.remainingGpuBytes)}
              </span>
              {budget?.gpuTotalBytes && budget.gpuTotalBytes > budget.gpuAvailableBytes ? (
                <span className="deck-legend-item">
                  {budget.gpuIntegrated ? "Shared GPU cap" : "VRAM"}: {formatGb(budget.gpuTotalBytes)}
                </span>
              ) : null}
              {budget?.ramTotalBytes ? (
                <span className="deck-legend-item">
                  System RAM: {formatGb(budget.ramAvailableBytes)} free / {formatGb(budget.ramTotalBytes)} total
                </span>
              ) : null}
            </div>
            {gaugeMetrics.previewLabel && gaugeMetrics.previewFit ? (
              <span className="deck-preview-caption" data-fit={gaugeMetrics.previewFit}>
                {gaugeMetrics.previewLabel}
              </span>
            ) : (
              <span className="deck-preview-caption">
                Hover any model below to preview its GPU footprint
              </span>
            )}
          </div>
        </section>

        {/* Dual-Slot Hardware Rack */}
        <section className="deck-slots-section" aria-label="Active model slots">
          <div className="deck-slots-header">
            <h3 className="deck-section-title">
              Active Slots ({(slotA?.status === "loaded" ? 1 : 0) + (slotB?.status === "loaded" ? 1 : 0)} / 2
              {deck?.residentImageModel ? " · +1 Image" : ""})
            </h3>
            <Button
              variant="ghost"
              className="ui-button--sm"
              disabled={!canSwap || busyAction !== null}
              onClick={() => void handleSwap()}
            >
              <SwapIcon size={14} aria-hidden="true" />
              Swap A / B
            </Button>
          </div>
          <div className="deck-slots-grid">
            {renderSlotCard(slotA, "slot-a")}
            {renderSlotCard(slotB, "slot-b")}
            {deck?.residentImageModel ? (
              <article className="deck-slot-card is-loaded" aria-label="Resident Image Model">
                <div className="deck-slot-top">
                  <span className="deck-slot-tag">
                    <span className="deck-status-dot deck-status-dot--live" aria-hidden="true" />
                    Image GPU Slot
                  </span>
                  <span className="ui-mono-badge ui-mono-badge--brand">Loaded</span>
                </div>
                <div className="deck-slot-model">
                  <h4 className="deck-slot-model-name">{deck.residentImageModel.modelName}</h4>
                  <div className="deck-slot-specs">
                    <span>{deck.residentImageModel.backend}</span>
                    <span>·</span>
                    <span>{deck.residentImageModel.device}</span>
                    <span>·</span>
                    <span>{formatGb(deck.residentImageModel.estimatedTotalBytes)}</span>
                  </div>
                </div>
                <div className="deck-slot-controls">
                  <span className="ui-mono-badge">Image</span>
                  <Button
                    variant="secondary"
                    className="ui-button--sm"
                    loading={busyAction === "eject:image"}
                    disabled={busyAction !== null}
                    onClick={() => void handleEject("image")}
                  >
                    {busyAction !== "eject:image" ? <Eject size={14} weight="fill" aria-hidden="true" /> : null}
                    {busyAction === "eject:image" ? "Ejecting…" : "Eject"}
                  </Button>
                </div>
              </article>
            ) : null}
          </div>
        </section>

        {/* Installed Models Quick-Load Table */}
        <section className="deck-catalog-card" aria-label="Installed local models">
          <div className="deck-catalog-header">
            <div>
              <h3 className="deck-section-title">Installed Models</h3>
              <p className="deck-catalog-subtitle">
                Fit verdicts calculate against your remaining GPU headroom at the selected context length.
              </p>
            </div>
            <div className="deck-slot-pickers">
              <SegmentedControl
                label="Target load context"
                value={String(targetContext)}
                options={CONTEXT_OPTIONS.map((opt) => ({ value: String(opt.value), label: opt.label }))}
                onChange={(v) => setTargetContext(Number(v))}
              />
              <SegmentedControl
                label="Target load device"
                value={targetDevice}
                options={DEVICE_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
                onChange={(v) => setTargetDevice(v as "AUTO" | "GPU" | "CPU")}
              />
            </div>
          </div>

          {!deck ? (
            <div className="deck-empty-catalog" role="status" style={{ minHeight: 156 }}>
              <span>Loading installed local models and GPU memory budget…</span>
            </div>
          ) : deck.installedModels?.length ? (
            <div className="deck-catalog-list">
              {deck.installedModels.map((model) => {
                const estBytes = estimateForContext(model, targetContext);
                const remGpu = budget?.remainingGpuBytes ?? 0;
                const availGpu = budget?.gpuAvailableBytes ?? 0;
                const loadedSlot = model.loadedSlot;

                let fitClass = "ui-mono-badge";
                let fitText = model.remainingFit.label;
                if (loadedSlot) {
                  fitClass = "ui-mono-badge ui-mono-badge--brand";
                  fitText = loadedSlot === "slot-a" ? "In Slot A" : "In Slot B";
                } else if (targetDevice === "CPU") {
                  fitClass = "ui-mono-badge";
                  fitText = "CPU RAM";
                } else if (availGpu > 0 && estBytes <= remGpu * 0.94) {
                  fitClass = "ui-mono-badge ui-mono-badge--brand";
                  fitText = "Fits remaining GPU";
                } else if (remGpu > 0 && estBytes <= remGpu * 1.35) {
                  fitClass = "ui-mono-badge ui-mono-badge--warn";
                  fitText = "Partial offload";
                } else if (availGpu > 0 && estBytes <= availGpu * 0.94) {
                  fitClass = "ui-mono-badge ui-mono-badge--warn";
                  fitText = "Fits after eject";
                } else {
                  fitClass = "ui-mono-badge ui-mono-badge--danger";
                  fitText = "Exceeds GPU";
                }

                return (
                  <div
                    className="deck-model-row"
                    key={model.id}
                    onMouseEnter={() => setHoveredModelId(model.id)}
                    onMouseLeave={() => setHoveredModelId((cur) => (cur === model.id ? null : cur))}
                    onFocus={() => setHoveredModelId(model.id)}
                    onBlur={() => setHoveredModelId((cur) => (cur === model.id ? null : cur))}
                  >
                    <div className="deck-model-info">
                      <div className="deck-model-name-row">
                        <strong>{model.name}</strong>
                        <span className="ui-mono-badge">{model.format.toUpperCase()}</span>
                        {model.supportsVision ? (
                          <span title="Supports vision">
                            <Eye size={14} aria-hidden="true" />
                          </span>
                        ) : null}
                        {model.supportsReasoning ? (
                          <span title="Supports reasoning">
                            <Sparkle size={14} aria-hidden="true" />
                          </span>
                        ) : null}
                      </div>
                      <div className="deck-model-sub">
                        <span>{formatGb(model.weightsBytes)} on disk</span>
                        <span>·</span>
                        <span>{Math.round(targetContext / 1024)}k ctx estimate</span>
                      </div>
                    </div>

                    <span className="deck-model-footprint">{formatGb(estBytes)}</span>
                    <span className={fitClass}>{fitText}</span>

                    <div className="deck-model-actions">
                      {loadedSlot ? (
                        <Button
                          variant="secondary"
                          className="ui-button--sm"
                          disabled={busyAction !== null}
                          onClick={() => void handleEject(loadedSlot)}
                        >
                          <Eject size={14} weight="fill" aria-hidden="true" />
                          Eject {loadedSlot === "slot-a" ? "A" : "B"}
                        </Button>
                      ) : (
                        <>
                          <Button
                            variant="secondary"
                            className="ui-button--sm"
                            disabled={busyAction !== null}
                            onClick={() => void handleLoad("slot-a", model.id)}
                          >
                            Load A
                          </Button>
                          <Button
                            variant="secondary"
                            className="ui-button--sm"
                            disabled={busyAction !== null}
                            onClick={() => void handleLoad("slot-b", model.id)}
                          >
                            Load B
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="deck-empty-catalog">
              <Cube size={20} aria-hidden="true" />
              <span>No local text models installed yet. Download GGUF or OpenVINO models in Models to load them here.</span>
              <Button variant="secondary" onClick={onOpenModels}>
                Browse Models
              </Button>
            </div>
          )}
        </section>

        {/* Speculative Decoding (Draft Model Pairing) */}
        <section className="deck-footer-bar" aria-label="Speculative decoding">
          <div className="deck-footer-copy">
            <strong>
              Speculative Decoding (Draft Pairing)
              {speculative?.enabled ? (
                <span className="ui-mono-badge ui-mono-badge--brand">Active · 1.5–2.2×</span>
              ) : null}
            </strong>
            <span>
              Pair a small GGUF draft model (0.5B–3B) to accelerate token generation on larger GGUF models without quality loss.
            </span>
          </div>
          <div className="deck-footer-controls">
            <Select<string>
              aria-label="Draft model"
              value={speculative?.draftModelId ?? ""}
              disabled={busyAction !== null || ggufModels.length < 2}
              placeholder={ggufModels.length < 2 ? "Need 2+ GGUF models" : "Select draft model"}
              options={[
                { value: "", label: "Disabled" },
                ...ggufModels.map((m) => ({
                  value: m.id,
                  label: `${m.name} (${formatGb(m.weightsBytes)})`,
                })),
              ]}
              onChange={(draftId) => {
                void handleSpeculativeChange(Boolean(draftId), draftId || null);
              }}
            />
          </div>
        </section>

        {/* Idle Auto-Unload TTL Bar */}
        <footer className="deck-footer-bar">
          <div className="deck-footer-copy">
            <strong>Idle Auto-Unload (Both Slots)</strong>
            <span>Automatically ejects idle resident models to reclaim GPU VRAM after inactivity.</span>
          </div>
          <SegmentedControl
            label="Idle auto-unload timeout"
            value={String(Math.round(deck?.idleTtlSeconds ?? 0))}
            options={TTL_OPTIONS.map((opt) => ({ value: String(opt.value), label: opt.label }))}
            onChange={(v) => void handleTtlChange(Number(v))}
          />
        </footer>
      </div>
    </section>
  );
}
