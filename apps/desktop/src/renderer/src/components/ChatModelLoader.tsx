import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftIcon as ArrowLeft } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { CompassIcon as Compass } from "@phosphor-icons/react/dist/csr/Compass";
import { CubeIcon as Cube } from "@phosphor-icons/react/dist/csr/Cube";
import { DownloadSimpleIcon as Download } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { EjectIcon as Eject } from "@phosphor-icons/react/dist/csr/Eject";
import { FolderOpenIcon as FolderOpen } from "@phosphor-icons/react/dist/csr/FolderOpen";
import { SlidersHorizontalIcon as SlidersHorizontal } from "@phosphor-icons/react/dist/csr/SlidersHorizontal";
import { TrashIcon as Trash } from "@phosphor-icons/react/dist/csr/Trash";
import { WarningCircleIcon as WarningCircle } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import type { useTextChat } from "../hooks/useTextChat";
import { ejectDeckSlot, fetchModelDeck, setModelIdleTtl, type DeckSlotId, type ModelDeckSnapshot } from "../lib/api";
import { isComposingKey } from "../lib/keyboard";
import { notify } from "../lib/notifications";
import { commandSearchRank, normalizeCommandSearch } from "../lib/commandSearch";
import { isTextGpuUnavailable } from "../lib/textFailure";
import {
  canRelinkTextModel, chatTokenLimits, formatTextModelDownloadSize, formatTextModelFreeSpace, ggufLoadOptions,
  ggufLoadSettingsIssue, isTextModelInstalling, metalChatDeviceLabel, modelDefaultsFromThread, recommendedTextModelIssue,
  residentTextModel, resolveTextModel, sameGgufLoadOptions, textModelDownloadSpaceNotice, textModelReadiness,
  textModelTransferPercent, type ChatModelLoadSettings, type TextModel, type TextModelResidency, type TextThread,
} from "../lib/textThreads";
import { ChatModelLoadFields } from "./ChatModelLoadFields";
import { HubModelDiscovery } from "./HubModelDiscovery";
import { Button, Checkbox, ErrorMessage, IconButton, InlineConfirmation, ProgressBar } from "./ui/controls";
import { Dialog, DialogClose, DialogTitle } from "./ui/Dialog";
import { SearchDialogField } from "./ui/SearchDialogField";
import { useChatModelPickerWindow } from "./useChatModelPickerWindow";
import "./ChatModelLoader.css";

const MANUAL_PARAMS_KEY = "fern-loader-manual-params";

function readManualParamsPref(): boolean {
  try {
    return localStorage.getItem(MANUAL_PARAMS_KEY) === "1";
  } catch {
    return false;
  }
}

function formatMemoryGb(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "0.0 GB";
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

type TextStudio = ReturnType<typeof useTextChat>;
type LoaderTab = "local" | "install" | "discover";
type SortMode = "recent" | "size";

export interface ChatModelLoaderOptions {
  modelId?: string;
  focusContext?: boolean;
  returnFocus?: HTMLElement | null;
  editDefaults?: boolean;
  anchored?: boolean;
  initialTab?: LoaderTab;
}

function normalizeModelSearch(value: string) {
  return normalizeCommandSearch(value.replace(/[._@/\\-]+/g, " "));
}

function indexChatModels(models: TextModel[]) {
  const entries = models.map((model) => {
    const parts = model.path?.split(/[\\/]/).filter(Boolean) ?? [];
    const filename = parts.at(-1) ?? "";
    const shortPath = parts.slice(-2).join("/");
    const format = model.format === "gguf" ? "GGUF" : "OpenVINO";
    return { model, format, filename, shortPath, name: normalizeModelSearch(model.name),
      details: normalizeModelSearch([shortPath, model.architecture, model.quantization, format].filter(Boolean).join(" ")),
      path: normalizeModelSearch(model.path ?? ""), file: normalizeModelSearch(filename) };
  });
  const groups = new Map<string, typeof entries>();
  for (const entry of entries) {
    const group = groups.get(entry.name);
    if (group) group.push(entry);
    else groups.set(entry.name, [entry]);
  }
  return entries.map((entry) => {
    const peers = groups.get(entry.name)!.filter(({ model }) => model.id !== entry.model.id);
    let source: string | undefined;
    if (peers.length) {
      source = entry.filename || entry.model.id;
      if (peers.some(({ file }) => file === entry.file)) source = entry.shortPath;
      if (peers.some(({ shortPath }) => shortPath === entry.shortPath)) source = entry.model.path || entry.model.id;
    }
    return { ...entry, source, label: [entry.model.name, source].filter(Boolean).join(" · ") };
  });
}

function modelLoadSettings(model: TextModel, source: Pick<TextThread, "contextSize" | "loadOptions">): ChatModelLoadSettings {
  const { contextSize } = chatTokenLimits({ contextSize: source.contextSize, maxNewTokens: 0 }, model);
  return { modelId: model.id, contextSize,
    loadOptions: model.format === "gguf" ? ggufLoadOptions(source.loadOptions, contextSize) : undefined };
}

function matchesResidentProfile(
  model: TextModel, settings: ChatModelLoadSettings, resident: TextModelResidency | null | undefined, cpuOnly: boolean,
) {
  if (!resident) return false;
  const offload = settings.loadOptions?.gpuLayers;
  const requiresCpu = cpuOnly || offload === 0;
  const deviceMatches = requiresCpu ? resident.device === "CPU"
    : resident.device === "GPU" || offload === undefined || offload === "auto";
  if (!deviceMatches) return false;
  if (model.format !== "gguf") return true;
  return resident.gguf?.contextSize === settings.contextSize &&
    sameGgufLoadOptions(resident.gguf.loadOptions, settings.loadOptions, settings.contextSize);
}

export function ChatModelLoader({ studio, thread, initialModelId, focusContext, returnFocus, editDefaults = false, anchored = false,
  initialTab = "local", busyElsewhere, deckTarget, onBrowse, onOpenCompute, onClose }: {
  studio: TextStudio;
  thread: TextThread;
  initialModelId?: string;
  focusContext?: boolean;
  returnFocus?: HTMLElement | null;
  editDefaults?: boolean;
  anchored?: boolean;
  initialTab?: LoaderTab;
  busyElsewhere: boolean;
  deckTarget?: {
    slotId: DeckSlotId;
    label: string;
    settings?: ChatModelLoadSettings;
    cpuOnly?: boolean;
    load: (settings: ChatModelLoadSettings, cpuOnly: boolean) => Promise<void>;
  };
  onBrowse?: () => void;
  onOpenCompute?: () => void;
  onClose: () => void;
}) {
  const { status, statusError, statusLoaded } = studio;
  const threadModel = resolveTextModel(status, thread);
  const makeSettings = (model: TextModel): ChatModelLoadSettings => {
    const preset = studio.modelDefaults?.[model.id];
    if (editDefaults) return modelLoadSettings(model, preset ?? modelDefaultsFromThread({}));
    const warm = !deckTarget && !statusError ? residentTextModel(status, model.id)?.gguf : undefined;
    const defaults = preset ?? { ...modelDefaultsFromThread({}), ...warm };
    const source = deckTarget?.settings?.modelId === model.id ? { ...defaults, ...deckTarget.settings }
      : !deckTarget && model.id === threadModel ? thread : defaults;
    const profile = modelLoadSettings(model, source);
    if (deckTarget?.cpuOnly && deckTarget.settings === undefined && profile.loadOptions && profile.loadOptions.gpuLayers === undefined) {
      profile.loadOptions.gpuLayers = 0;
    }
    return profile;
  };
  const attempt = !editDefaults && !deckTarget ? studio.modelLoadAttempts.get(thread.id) : undefined;
  const initialModel = status.models.find((model) => model.id === (initialModelId ?? attempt?.settings.modelId));
  const [settings, setSettings] = useState(() => initialModel
    ? attempt?.settings.modelId === initialModel.id ? attempt.settings : makeSettings(initialModel)
    : undefined);
  const [loadSlotId, setLoadSlotId] = useState<"slot-b" | undefined>(() =>
    attempt?.settings.modelId === initialModel?.id ? attempt?.loadSlotId : undefined);
  const [loaderTab, setLoaderTab] = useState<LoaderTab>(initialTab);
  const [sortMode, setSortMode] = useState<SortMode>("recent");
  const [rememberOnLoad, setRememberOnLoad] = useState(false);
  const [removingModelId, setRemovingModelId] = useState<string | null>(null);
  const [fieldRevision, setFieldRevision] = useState(0);
  const [invalidFieldIds, setInvalidFieldIds] = useState<ReadonlySet<string>>(() => new Set());
  const reportNumberValidity = useCallback((id: string, valid: boolean) => {
    setInvalidFieldIds((current) => {
      const invalid = !valid;
      if (current.has(id) === invalid) return current;
      const next = new Set(current);
      if (invalid) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState(initialModel?.id);
  const [deckCpuOnly, setDeckCpuOnly] = useState(() => deckTarget?.cpuOnly ?? studio.computeDevice === "CPU");
  const [slotSubmitting, setSlotSubmitting] = useState(false);
  const [slotError, setSlotError] = useState<string>();
  const [unloadingId, setUnloadingId] = useState<string>();
  const [ejectingAll, setEjectingAll] = useState(false);
  const [manualParams, setManualParams] = useState<boolean>(readManualParamsPref);
  const [deckSnapshot, setDeckSnapshot] = useState<ModelDeckSnapshot | null>(null);
  const [ttlBusy, setTtlBusy] = useState(false);
  const [quickLoad, setQuickLoad] = useState<{ settings: ChatModelLoadSettings; requestId?: string }>();
  const residentSignature = JSON.stringify(status.residentModels ?? status.residentModel ?? null);

  const toggleManualParams = (checked: boolean) => {
    setManualParams(checked);
    try { localStorage.setItem(MANUAL_PARAMS_KEY, checked ? "1" : "0"); } catch { /* ignore */ }
  };

  useEffect(() => {
    if (editDefaults || deckTarget || !statusLoaded || statusError) return;
    let activeFetch = true;
    void fetchModelDeck(false).then((snap) => {
      if (activeFetch) setDeckSnapshot(snap);
    }).catch(() => { /* deck telemetry is optional in the loader */ });
    return () => { activeFetch = false; };
  }, [deckTarget, editDefaults, residentSignature, statusError, statusLoaded]);

  const handleIdleTtlChange = async (seconds: number) => {
    if (ttlBusy) return;
    setTtlBusy(true);
    try {
      const result = await setModelIdleTtl(seconds);
      setDeckSnapshot((prev) => prev ? { ...prev, idleTtlSeconds: result.idleTtlSeconds } : prev);
      notify(seconds > 0 ? `Idle auto-unload set to ${Math.round(seconds / 60)} min.` : "Idle auto-unload disabled.");
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : "Could not update idle auto-unload.", "error");
    } finally {
      setTtlBusy(false);
    }
  };

  const handleEjectAll = async () => {
    if (busy || ejectingAll) return;
    setEjectingAll(true);
    try {
      const snap = await ejectDeckSlot("all");
      setDeckSnapshot(snap);
      void studio.refreshModels();
      notify("Unloaded all models from memory.");
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : "Could not unload models.", "error");
    } finally {
      setEjectingAll(false);
    }
  };
  const search = useRef<HTMLInputElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const context = useRef<HTMLInputElement>(null);
  const primaryAction = useRef<HTMLButtonElement>(null);
  const contextFocusPending = useRef(focusContext);
  const listId = useId();
  const validationId = useId();
  const replacementId = useId();
  const loadSlotHelpId = useId();
  const modelCellId = (id: string) => `${listId}-model-${id}`;
  const catalog = useMemo(() => indexChatModels(status.models), [status.models]);
  const selection = catalog.find(({ model }) => model.id === settings?.modelId);
  const selected = selection?.model;
  const configuring = !!selected;
  const activeLoad = !editDefaults && !deckTarget && studio.activeModelLoad?.threadId === thread.id
    ? studio.activeModelLoad : null;
  const loadHere = !!activeLoad && (!selected || !activeLoad.modelId || activeLoad.modelId === selected.id);
  const stopping = activeLoad?.stopping ?? false;
  const busy = studio.busy || busyElsewhere || slotSubmitting;
  const runtime = { ...status, ...(statusError && { residentModel: null, residentModels: undefined }),
    runningModelId: status.job.status === "running" ? status.job.modelId : null };
  const normalized = normalizeModelSearch(query);
  const { residentModel, residentModels } = runtime;
  const choices = useMemo(() => {
    if (configuring || editDefaults || loaderTab !== "local") return [];
    const words = normalized ? normalized.split(" ") : [];
    const loaded = new Set(residentModels?.map(({ modelId }) => modelId));
    if (residentModel) loaded.add(residentModel.modelId);
    return catalog.map((entry) => {
      if (normalized && normalized === entry.path) return { ...entry, rank: 6 };
      if (normalized && normalized === entry.file) return { ...entry, rank: 5 };
      const searchable = ` ${entry.name} ${entry.details} `;
      // A quantization suffix such as the M in Q4_K_M is a separate token.
      const missingSuffix = words.length > 1 && words.some((word) => word.length === 1 && !searchable.includes(` ${word} `));
      return { ...entry, rank: missingSuffix ? 0 : commandSearchRank(normalized, words, entry.name, entry.details) };
    }).filter(({ rank }) => rank > 0)
      .sort((a, b) => {
        if (sortMode === "size") {
          return b.rank - a.rank
            || (b.model.bytes ?? 0) - (a.model.bytes ?? 0)
            || a.model.name.localeCompare(b.model.name);
        }
        return b.rank - a.rank
          || Number(b.model.installed) - Number(a.model.installed)
          || Number(b.model.id === threadModel) - Number(a.model.id === threadModel)
          || Number(loaded.has(b.model.id)) - Number(loaded.has(a.model.id))
          || a.model.name.localeCompare(b.model.name)
          || a.path.localeCompare(b.path);
      });
  }, [catalog, configuring, editDefaults, loaderTab, normalized, residentModel, residentModels, sortMode, threadModel]);

  const recommendations = status.recommendedModels ?? [];
  const filteredRecommendations = useMemo(() => {
    if (!normalized) return recommendations;
    const words = normalized.split(" ");
    return recommendations.filter((item) => {
      const text = normalizeModelSearch([item.name, item.repo, item.format, item.verifiedGpuName].filter(Boolean).join(" "));
      return words.every((word) => text.includes(word));
    });
  }, [normalized, recommendations]);

  const activeIndex = choices.length ? Math.max(0, choices.findIndex(({ model }) => model.id === activeId)) : -1;
  const active = choices[activeIndex]?.model;
  const pickerWindow = useChatModelPickerWindow(choices, activeIndex, active?.id);
  const openingQuickLoad = quickLoad?.settings === settings && !!quickLoad;

  useLayoutEffect(() => {
    if (editDefaults) return;
    if (loaderTab === "discover" && !configuring) return;
    const field = configuring
      ? openingQuickLoad ? primaryAction.current : contextFocusPending.current ? context.current : back.current
      : search.current;
    contextFocusPending.current = false;
    field?.focus({ preventScroll: true });
  }, [configuring, editDefaults, loaderTab, openingQuickLoad]);

  useEffect(() => {
    if (!quickLoad?.requestId || quickLoad.settings !== settings || status.job.id !== quickLoad.requestId) return;
    if (status.job.modelLoad && status.job.status === "complete") onClose();
  }, [onClose, quickLoad, settings, status.job]);

  const loadStatus = loadHere ? activeLoad?.phase : undefined;
  const failure = attempt?.settings.modelId === selected?.id ? attempt?.failure : undefined;
  const restoredModel = failure?.restoredModelId ? catalog.find(({ model }) => model.id === failure.restoredModelId) : undefined;
  const actionError = studio.actionError?.threadId === thread.id ? studio.actionError : null;
  const unloadError = actionError?.recovery === "model-unload" ? actionError : undefined;
  const showActionError = actionError?.recovery === "model-load" ? !attempt && actionError.modelId === selected?.id
    : !unloadError || unloadError.modelId === selected?.id;
  const error = editDefaults ? statusError : deckTarget ? slotError ?? statusError
    : failure?.message ?? (showActionError ? actionError?.message : undefined) ?? statusError;
  const current = selected && residentTextModel(runtime, selected.id);
  const primaryResident = runtime.residentModels
    ? runtime.residentModels.find(({ slotId }) => slotId === "slot-a") : runtime.residentModel;
  const primaryResidentLabel = primaryResident
    ? catalog.find(({ model }) => model.id === primaryResident.modelId)?.label ?? "the loaded model" : undefined;
  const secondaryResident = runtime.residentModels?.find(({ slotId }) => slotId === "slot-b");
  const secondaryResidentLabel = secondaryResident
    ? catalog.find(({ model }) => model.id === secondaryResident.modelId)?.label ?? "Slot B model" : undefined;
  const loadedCount = runtime.residentModels?.length ?? (runtime.residentModel ? 1 : 0);
  const destination = (loadHere ? activeLoad?.loadSlotId : undefined) ?? loadSlotId;
  const showKeepLoaded = status.supportsModelLoadSlot && selected?.format === "gguf" && !editDefaults && !deckTarget
    && (destination === "slot-b" || (!!primaryResident && !secondaryResident && !current));
  const secondaryConflict = destination === "slot-b" && secondaryResident && secondaryResident.modelId !== selected?.id;
  const retrySecondaryModelId = attempt?.failure && attempt.loadSlotId ? attempt.settings.modelId : undefined;
  const readiness = selected && textModelReadiness(runtime, selected);
  const runtimeMissing = Boolean(readiness?.runtimeMissing);
  const runtimeInstalling = status.runtimeInstall?.status === "installing";
  const runtimeInstallError = status.runtimeInstall?.status === "failed" ? status.runtimeInstall.error : undefined;
  const activeModelInstall = status.modelInstall && isTextModelInstalling(status.modelInstall) ? status.modelInstall : undefined;
  const ready = statusLoaded && !statusError && !!readiness?.usable;
  const cpuOnly = !editDefaults && !deckTarget && studio.computeDevice === "CPU";
  const effectiveDeviceOverride: "AUTO" | "CPU" | undefined = !editDefaults && !deckTarget
    ? selected?.format === "gguf"
      ? settings?.loadOptions?.gpuLayers === 0 ? "CPU"
        : settings?.loadOptions?.gpuLayers !== undefined ? "AUTO" : undefined
      : deckCpuOnly ? "CPU" : "AUTO"
    : undefined;
  const effectiveCpuOnly = effectiveDeviceOverride === "CPU" || (effectiveDeviceOverride === undefined && cpuOnly);
  const canEditDefaults = statusLoaded && !statusError && !!selected?.installed && selected.format === "gguf";
  const settingsIssue = ggufLoadSettingsIssue(settings?.loadOptions);
  const loadedMatches = !!selected && !!settings && matchesResidentProfile(selected, settings, current, effectiveCpuOnly);
  const explicitLoad = status.supportsModelLoad && !loadedMatches;
  const loadedProfile = !editDefaults && !deckTarget && selected?.format === "gguf" && current?.gguf
    ? modelLoadSettings(selected, current.gguf) : undefined;
  const canUseLoadedProfile = !!selected && !!loadedProfile && explicitLoad && ready
    && matchesResidentProfile(selected, loadedProfile, current, effectiveCpuOnly) && !ggufLoadSettingsIssue(loadedProfile.loadOptions);
  const { allocatedTokens, maxTokens } = current?.runtimeContext ?? {};
  const statusLabel = current?.modelPlacement
    ? `${current.modelPlacement.gpuLayers} of ${current.modelPlacement.totalLayers} layers on GPU`
    : current?.device === "CPU" ? "Loaded on CPU"
      : current?.backend === "metal" ? `Loaded on ${metalChatDeviceLabel(window.studio.architecture)}` : readiness?.label;
  const openSettings = (model: TextModel) => {
    setQuickLoad(undefined);
    setRemovingModelId(null);
    setRememberOnLoad(false);
    setActiveId(model.id);
    setLoadSlotId(attempt?.settings.modelId === model.id ? attempt.loadSlotId : undefined);
    setSettings(attempt?.settings.modelId === model.id ? attempt.settings : makeSettings(model));
  };
  const canUseModel = (model: TextModel) => !deckTarget && !busy && statusLoaded && !statusError
    && textModelReadiness(runtime, model).usable;
  const modelAction = (model: TextModel) => {
    const profile = makeSettings(model);
    const review = model.id === retrySecondaryModelId || !!ggufLoadSettingsIssue(profile.loadOptions);
    const resident = residentTextModel(runtime, model.id);
    const needsLoad = status.supportsModelLoad && !matchesResidentProfile(model, profile, resident, cpuOnly);
    return { profile, needsLoad, review,
      label: review ? "Review load settings" : needsLoad ? resident ? "Reload model" : "Load model" : "Use in chat" };
  };
  const activeAction = active && canUseModel(active) ? modelAction(active) : undefined;
  const replacementNote = (model: TextModel) => primaryResidentLabel && model.id !== retrySecondaryModelId && !residentTextModel(runtime, model.id)
    ? `Replaces ${primaryResidentLabel} in Slot A.` : undefined;
  const activeReplacement = active && activeAction?.needsLoad && !activeAction.review ? replacementNote(active) : undefined;
  const unloadingLabel = unloadingId ? catalog.find(({ model }) => model.id === unloadingId)?.label : undefined;
  const unloadFromList = async (modelId: string) => {
    if (busy || unloadingId) return;
    setActiveId(modelId);
    search.current?.focus({ preventScroll: true });
    setUnloadingId(modelId);
    try { await studio.unloadModel(modelId, thread.id); }
    finally { setUnloadingId(undefined); }
  };
  const activateModel = (model: TextModel, forceConfigure = false) => {
    if (forceConfigure || !canUseModel(model)) {
      openSettings(model);
      return;
    }
    const { profile, needsLoad, review } = modelAction(model);
    if (review || (manualParams && needsLoad)) {
      openSettings(model);
      return;
    }
    if (!needsLoad) {
      studio.applyModelLoadSettings(thread.id, profile);
      onClose();
      return;
    }
    setActiveId(model.id);
    setLoadSlotId(undefined);
    setSettings(profile);
    setQuickLoad({ settings: profile });
    void studio.loadModel(thread.id, profile).then((requestId) => {
      setQuickLoad((pending) => pending?.settings === profile
        ? requestId ? { settings: profile, requestId } : undefined
        : pending);
    });
  };
  const submitSlot = async (settings: ChatModelLoadSettings) => {
    if (!deckTarget || slotSubmitting) return;
    setSlotSubmitting(true);
    setSlotError(undefined);
    try {
      await deckTarget.load(settings, selected?.format === "gguf" ? settings.loadOptions?.gpuLayers === 0 : deckCpuOnly);
      onClose();
    } catch (cause) {
      setSlotError(cause instanceof Error ? cause.message : "Could not load into Model Deck.");
    } finally {
      setSlotSubmitting(false);
    }
  };
  const invalidNumbers = invalidFieldIds.size > 0;
  const invalidSettings = invalidNumbers || !!settingsIssue;
  const cannotApply = busy || !ready || invalidSettings;
  const cannotLoad = cannotApply || !!secondaryConflict;
  const gpuUnavailable = isTextGpuUnavailable(failure?.code);
  const canRetryOnCpu = (failure?.code === "out-of-memory" || gpuUnavailable) && failure?.device !== "CPU" && selected?.format === "gguf"
    && !effectiveCpuOnly && attempt?.settings.loadOptions?.gpuLayers !== 0 && settings?.loadOptions?.gpuLayers !== 0;
  const canRetryOpenVinoOnCpu = gpuUnavailable && !effectiveCpuOnly && !editDefaults && !deckTarget && selected?.format !== "gguf";
  const primaryDisabled = editDefaults ? !canEditDefaults || invalidSettings : loadHere ? stopping : cannotLoad;
  const primaryLabel = editDefaults ? "Save defaults" : deckTarget ? slotSubmitting ? "Starting load…" : `Load in ${deckTarget.label}`
    : loadHere ? stopping ? "Cancelling…" : "Cancel load"
      : explicitLoad ? destination ? "Load in Slot B" : current ? "Reload model" : "Load model" : "Use in chat";
  const gpuBudget = deckSnapshot?.budget;
  const showDeckSummary = !editDefaults && !deckTarget && loadedCount > 0;
  const canImportOpenVino = window.studio.platform !== "darwin";
  const canImportGguf = Boolean(status.ggufAvailable);
  const showInlineTabs = !editDefaults && !deckTarget;
  const availableInstallCount = recommendations.filter((item) => !item.installed).length;
  const isMac = window.studio.platform === "darwin";
  const optionKeyHint = isMac ? "⌥" : "Alt";

  return <Dialog onClose={onClose} variant="search" className={`chat-model-loader${anchored ? " chat-model-loader--anchored" : ""}`}
    initialFocus={editDefaults ? () => configuring && context.current && !context.current.disabled ? context.current : close.current
      : configuring ? (focusContext ? context : back) : search}
    finalFocus={returnFocus ? () => returnFocus.isConnected ? returnFocus : true : undefined}>
    <DialogTitle className="sr-only">{editDefaults ? "Model load defaults" : "Chat model loader"}</DialogTitle>
    {selected && settings ? <>
      <div className="chat-model-loader-heading">
        {!editDefaults && <IconButton ref={back} aria-label="Back to chat models" onClick={() => {
          setQuickLoad(undefined);
          setLoadSlotId(undefined);
          setRemovingModelId(null);
          setSettings(undefined);
        }}>
          <ArrowLeft aria-hidden="true" size={16} />
        </IconButton>}
        <div className="chat-model-loader-title">
          <span className="chat-model-loader-name-line">
            <strong>{selected.name}</strong>
            {selected.bytes ? <span className="chat-model-pill-size">{formatTextModelDownloadSize(selected.bytes)}</span> : null}
          </span>
          <span role={loadStatus ? "status" : undefined} title={loadStatus ?? undefined}>
            {loadStatus ?? [editDefaults ? "Load defaults" : selection?.format, selected.quantization,
              !editDefaults && (deckTarget?.label ?? (loadedProfile ? undefined : statusLabel))].filter(Boolean).join(" · ")}
          </span>
          {selection?.source && <span title={selected.path}>{selection.source}</span>}
        </div>
        <DialogClose render={<IconButton ref={close} aria-label={editDefaults ? "Close model load defaults" : "Close chat model loader"}><X size={16} aria-hidden="true" /></IconButton>} />
        {loadHere && <div className="chat-model-loader-heading-progress" aria-hidden="true">
          <ProgressBar aria-label={`Loading ${selected.name}`} />
        </div>}
      </div>
      <div className="chat-model-loader-content">
        {!editDefaults && !deckTarget && <div className="chat-model-loader-config-bar">
          <span className="chat-model-loader-config-subtitle">Configure the model load parameters</span>
          <div className="chat-model-loader-config-actions">
            {canRelinkTextModel(status, selected) && (
              <Button variant="secondary" className="ui-button--sm" disabled={busy}
                onClick={() => void studio.importModel("gguf", selected.id)}>
                <FolderOpen size={13} aria-hidden="true" /> Locate files
              </Button>
            )}
            {removingModelId !== selected.id && (
              <Button variant="ghost" className="ui-button--sm" disabled={busy}
                aria-label={selected.ownership === "managed" ? `Remove download for ${selected.name}` : `Unlink ${selected.name}`}
                onClick={() => setRemovingModelId(selected.id)}>
                <Trash size={13} aria-hidden="true" />
                {selected.ownership === "managed" ? "Remove" : "Unlink"}
              </Button>
            )}
          </div>
        </div>}
        {removingModelId === selected.id && (
          <div className="chat-model-loader-remove-confirm">
            <InlineConfirmation
              confirmLabel={selected.ownership === "managed" ? "Remove download" : "Unlink model"}
              disabled={busy}
              onCancel={() => setRemovingModelId(null)}
              onConfirm={async () => {
                const mode = selected.ownership === "managed" ? "remove-download" : "unlink";
                if (await studio.deleteModel(selected.id, mode)) {
                  setRemovingModelId(null);
                  setSettings(undefined);
                }
              }}
            >
              {selected.ownership === "managed"
                ? "Delete this download from disk? Your chats and drafts stay."
                : "Unlink this model? Its files stay on disk."}
            </InlineConfirmation>
          </div>
        )}
        {!editDefaults && runtimeMissing && <div className="chat-model-loader-runtime-alert" role="status">
          <div className="chat-model-loader-runtime-copy">
            <strong><WarningCircle size={15} aria-hidden="true" /> {selected.runtimeLabel ?? "Model"} runtime missing</strong>
            <p>{readiness?.detail ?? "Install the required runtime before loading or chatting with this model."}</p>
          </div>
          <Button variant="primary" disabled={busy || runtimeInstalling} loading={runtimeInstalling}
            onClick={() => void studio.installRuntime(selected.id, selected.runtimeBackend ?? undefined)}>
            {!runtimeInstalling && <Download size={14} aria-hidden="true" />}
            {runtimeInstalling ? "Installing…" : "Install runtime"}
          </Button>
        </div>}
        {runtimeInstalling && <div className="chat-model-loader-progress" role="status">
          <span>{status.runtimeInstall?.phase || "Installing runtime…"}</span>
          <ProgressBar aria-label="Runtime installation" />
        </div>}
        {runtimeInstallError && <ErrorMessage>{runtimeInstallError}</ErrorMessage>}
        {loadedProfile && current?.gguf && <div className="chat-model-loader-resident">
          <div>
            <strong>Loaded now</strong>
            <p>{current.gguf.contextSize.toLocaleString()} tokens configured · {current.device === "CPU" ? "CPU"
              : current.modelPlacement ? statusLabel : "GPU"}</p>
            {allocatedTokens != null && allocatedTokens !== current.gguf.contextSize && (
              <p>{allocatedTokens.toLocaleString()} tokens allocated by runtime</p>
            )}
            {maxTokens != null && maxTokens < current.gguf.contextSize && (
              <p>The runtime limits this context to {maxTokens.toLocaleString()} tokens.</p>
            )}
          </div>
          {canUseLoadedProfile && <Button disabled={busy} onClick={() => {
            studio.applyModelLoadSettings(thread.id, loadedProfile);
            onClose();
          }}>Use loaded model</Button>}
        </div>}
        {!editDefaults && !runtimeMissing && readiness?.detail && <p className="text-setting-help">{readiness.detail}</p>}
        {showKeepLoaded && <div className="chat-model-loader-destination">
          <label className="chat-model-loader-compute">
            <Checkbox checked={!!destination} disabled={busy || !ready}
              aria-describedby={secondaryConflict ? loadSlotHelpId : undefined}
              onChange={(event) => setLoadSlotId(event.target.checked ? "slot-b" : undefined)} />
            {primaryResidentLabel ? `Keep ${primaryResidentLabel} loaded` : "Load in Slot B"}
          </label>
          {secondaryConflict && secondaryResident && <div className="chat-model-loader-slot-conflict" id={loadSlotHelpId}>
            <p className="text-setting-help">Slot B currently holds {secondaryResidentLabel}.</p>
            <Button variant="secondary" className="ui-button--sm" disabled={busy}
              onClick={() => void studio.unloadModel(secondaryResident.modelId, thread.id)}>
              <Eject size={13} aria-hidden="true" /> Eject Slot B
            </Button>
          </div>}
        </div>}
        {selected.format === "gguf" ? <ChatModelLoadFields key={`${selected.id}:${fieldRevision}`} model={selected} settings={settings}
          disabled={editDefaults ? !canEditDefaults : busy || !ready} cpuOnly={cpuOnly}
          estimateEnabled={!settingsIssue && (editDefaults ? canEditDefaults : ready)} contextInput={context}
          invalidNumbers={invalidNumbers} onNumberValidityChange={reportNumberValidity}
          slotId={deckTarget?.slotId ?? destination} residencyKey={residentSignature}
          showLoadImpact={!editDefaults && !loadHere && !!(deckTarget || explicitLoad)}
          idleTtlSeconds={!editDefaults && !deckTarget ? deckSnapshot?.idleTtlSeconds : undefined}
          onIdleTtlChange={!editDefaults && !deckTarget && deckSnapshot ? (s) => void handleIdleTtlChange(s) : undefined}
          idleTtlBusy={ttlBusy}
          onChange={setSettings} />
          : !editDefaults && <label className="chat-model-loader-compute">
            <Checkbox checked={deckCpuOnly} disabled={busy || !ready}
              onChange={(event) => setDeckCpuOnly(event.target.checked)} /> Load on CPU
          </label>}
        {(settingsIssue ?? error) && <ErrorMessage>{settingsIssue ?? error}</ErrorMessage>}
        {restoredModel && <p className="text-setting-help">{restoredModel.label} is loaded again.</p>}
        {canRetryOnCpu && <Button disabled={cannotLoad} onClick={() => {
          const profile = { ...settings, loadOptions: { ...settings.loadOptions, gpuLayers: 0 } };
          primaryAction.current?.focus({ preventScroll: true });
          setSettings(profile);
          void studio.loadModel(thread.id, profile, destination, "CPU");
        }}>Retry on CPU</Button>}
        {canRetryOpenVinoOnCpu && <Button disabled={cannotLoad} onClick={() => {
          setDeckCpuOnly(true);
          primaryAction.current?.focus({ preventScroll: true });
          void studio.loadModel(thread.id, settings, destination, "CPU");
        }}>Retry on CPU</Button>}
        {gpuUnavailable && !effectiveCpuOnly && !editDefaults && !deckTarget && selected.format !== "gguf" && onOpenCompute && (
          <Button disabled={busy} onClick={() => {
            onClose();
            onOpenCompute();
          }}>Open compute settings</Button>
        )}
      </div>
      <div className="chat-model-loader-footer">
        {invalidNumbers && <p className="chat-model-validation" id={validationId} role="status">Correct the highlighted load settings to continue.</p>}
        {!editDefaults && !deckTarget && selected.format === "gguf" && explicitLoad && (
          <label className="chat-model-loader-remember">
            <Checkbox checked={rememberOnLoad} disabled={cannotApply}
              onChange={(event) => setRememberOnLoad(event.target.checked)} />
            <span>Remember settings for {selected.name}</span>
          </label>
        )}
        {editDefaults && <Button variant="ghost" disabled={!canEditDefaults} onClick={() => {
          setFieldRevision((revision) => revision + 1);
          setSettings(modelLoadSettings(selected, modelDefaultsFromThread({})));
        }}>Reset load settings</Button>}
        {!editDefaults && selected.format === "gguf" && <Button variant="ghost" disabled={cannotApply} onClick={() => {
          studio.saveModelDefaults(settings, deckTarget ? undefined : thread.id);
          notify(`Saved defaults for ${selected.name}.`);
        }}>Save as default</Button>}
        {!editDefaults && studio.modelDefaults?.[selected.id] && <Button variant="ghost" disabled={busy || !ready}
          onClick={() => { studio.clearModelDefaults(selected.id); notify(`Cleared defaults for ${selected.name}.`); }}>Clear default</Button>}
        <div className="chat-model-loader-actions">
          {!editDefaults && !deckTarget && current && status.supportsModelUnload && <Button variant="ghost" disabled={busy}
            onClick={() => { back.current?.focus(); void studio.unloadModel(selected.id, thread.id); }}>Unload model</Button>}
          {!editDefaults && !deckTarget && explicitLoad && !destination && <Button variant="ghost" disabled={cannotApply} onClick={() => {
            studio.applyModelLoadSettings(thread.id, settings);
            onClose();
          }}>Use on next reply</Button>}
          <Button ref={primaryAction} variant={loadHere ? "secondary" : "primary"} aria-disabled={primaryDisabled || undefined}
            aria-describedby={invalidNumbers ? validationId : undefined}
            onClick={() => {
              if (primaryDisabled) return;
              if (editDefaults) {
                studio.saveModelDefaults(settings);
                notify(`Saved load defaults for ${selected.name}.`);
                onClose();
              } else if (deckTarget) void submitSlot(settings);
              else if (loadHere) studio.stop(thread.id);
              else if (explicitLoad) {
                if (rememberOnLoad && selected.format === "gguf") {
                  studio.saveModelDefaults(settings, thread.id);
                }
                void studio.loadModel(thread.id, settings, destination, effectiveDeviceOverride);
              } else {
                studio.applyModelLoadSettings(thread.id, settings);
                onClose();
              }
            }}>{primaryLabel}</Button>
        </div>
      </div>
    </> : editDefaults ? <>
      <p className="chat-model-loader-empty" role="status">{statusError || "This model is unavailable."}</p>
      <div className="chat-model-loader-footer">
        <DialogClose render={<Button ref={close}>Close</Button>} />
      </div>
    </> : <>
      {loaderTab !== "discover" ? (
        <SearchDialogField ref={search} closeLabel="Close chat model loader" aria-label="Search chat models"
          placeholder={loaderTab === "install" ? "Filter curated models to install…" : "Type to filter by model, file, or quantization…"}
          value={query}
          role="combobox" aria-expanded={loaderTab === "local"} aria-haspopup="grid" aria-autocomplete="list" aria-controls={listId}
          aria-keyshortcuts="Enter Shift+Enter"
          aria-activedescendant={loaderTab === "local" && active ? modelCellId(active.id) : undefined}
          onChange={(event) => { pickerWindow.resetScroll(); setQuery(event.target.value); setActiveId(undefined); }}
          onKeyDown={(event) => {
            if (loaderTab !== "local" || !active || event.defaultPrevented || isComposingKey(event.nativeEvent)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              if (event.repeat) return;
              if (event.shiftKey || event.altKey) openSettings(active);
              else activateModel(active);
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const index = (activeIndex + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
              const nextId = choices[index].model.id;
              setActiveId(nextId);
              if (!pickerWindow.virtual) document.getElementById(modelCellId(nextId))?.scrollIntoView({ block: "nearest" });
            } else if (event.key === "PageDown" || event.key === "PageUp") {
              event.preventDefault();
              const delta = event.key === "PageDown" ? pickerWindow.pageSize() : -pickerWindow.pageSize();
              const model = choices[Math.max(0, Math.min(choices.length - 1, activeIndex + delta))].model;
              setActiveId(model.id);
              if (!pickerWindow.virtual) document.getElementById(modelCellId(model.id))?.scrollIntoView({ block: "nearest" });
            }
          }} />
      ) : (
        <div className="chat-model-loader-heading chat-model-loader-heading--discover">
          <div className="chat-model-loader-title">
            <strong>Discover models on Hugging Face</strong>
            <span>Search and install GGUF, OpenVINO, or Apple MLX models without leaving chat.</span>
          </div>
          <DialogClose render={<IconButton ref={close} aria-label="Close chat model loader"><X size={16} aria-hidden="true" /></IconButton>} />
        </div>
      )}

      {loaderTab === "local" && (
        <>
          {runtimeInstalling && <div className="chat-model-loader-progress chat-model-loader-progress--inline" role="status">
            <span>{status.runtimeInstall?.phase || "Installing runtime…"}</span>
            <ProgressBar aria-label="Runtime installation" />
          </div>}
          {runtimeInstallError && <ErrorMessage>{runtimeInstallError}</ErrorMessage>}
          {activeModelInstall && (
            <div className="chat-model-loader-progress chat-model-loader-progress--inline" role="status">
              <div className="chat-model-loader-progress-row">
                <span>{activeModelInstall.phase || "Downloading model…"}</span>
                {activeModelInstall.status === "downloading" && activeModelInstall.id && (
                  <Button variant="ghost" className="ui-button--sm" disabled={!!studio.modelAction}
                    onClick={() => void studio.pauseRecommendedModel(activeModelInstall.id!)}>
                    Pause
                  </Button>
                )}
              </div>
              <ProgressBar aria-label="Text model installation" value={textModelTransferPercent(activeModelInstall)} />
            </div>
          )}
          <div className={`chat-model-loader-results${pickerWindow.virtual ? " chat-model-loader-results--virtual" : ""}`}
            ref={pickerWindow.list} onScroll={pickerWindow.virtual ? (event) => pickerWindow.readViewport(event.currentTarget) : undefined}
            id={listId} role="grid" aria-label="Local chat models" aria-rowcount={choices.length}
            aria-busy={!statusLoaded && !statusError}>
            <div className={pickerWindow.virtual ? "chat-model-loader-window" : undefined} role="rowgroup"
              style={pickerWindow.virtual ? { blockSize: pickerWindow.offsets.at(-1) } : undefined}>
              {pickerWindow.indices.map((index) => {
                const { model, format, source, label } = choices[index];
                const availability = textModelReadiness(runtime, model);
                const resident = residentTextModel(runtime, model.id);
                const slot = runtime.residentModels?.find(({ modelId }) => modelId === model.id)?.slotId;
                const placement = availability.label === "Loaded" && slot
                  ? `Loaded in ${slot === "slot-a" ? "Slot A" : "Slot B"}` : availability.label;
                const detail = [format, model.quantization, model.bytes && formatTextModelDownloadSize(model.bytes),
                  model.id === threadModel && "Current chat", !availability.runtimeMissing && !resident && placement].filter(Boolean).join(" · ");
                const replacement = status.supportsModelLoad && availability.usable && !deckTarget ? replacementNote(model) : undefined;
                const description = [detail, availability.runtimeMissing ? "Runtime missing" : undefined, resident ? placement : undefined, replacement].filter(Boolean).join(" · ");
                return <div className="chat-model-loader-row" key={model.id} role="row" aria-rowindex={index + 1}
                  style={pickerWindow.virtual ? { insetBlockStart: pickerWindow.offsets[index],
                    blockSize: pickerWindow.offsets[index + 1] - pickerWindow.offsets[index] } : undefined}>
                  <div className="chat-model-loader-model-cell" role="gridcell" id={modelCellId(model.id)}
                    aria-label={label} aria-description={description} aria-selected={active?.id === model.id}>
                    <button className="chat-model-loader-option" type="button" tabIndex={-1} aria-label={label}
                      aria-description={description} title={replacement}
                      onClick={(event) => activateModel(model, event.altKey || event.shiftKey)}>
                      <Cube size={17} aria-hidden="true" className={resident ? "chat-model-loader-icon--live" : availability.runtimeMissing ? "chat-model-loader-icon--warn" : undefined} />
                      <span className="chat-model-loader-option-copy">
                        <span className="chat-model-loader-name-line">
                          <span className={`chat-model-pill-format chat-model-pill-format--${model.format === "gguf" ? "gguf" : "ov"}`}>{format}</span>
                          {model.architecture && <span className="chat-model-pill-arch">{model.architecture}</span>}
                          <strong>{model.name}</strong>
                          {model.quantization && <span className="chat-model-pill-quant">{model.quantization}</span>}
                          {resident && <span className="chat-model-badge chat-model-badge--live">{slot ? (slot === "slot-a" ? "Loaded · A" : "Loaded · B") : "Loaded"}</span>}
                          {availability.runtimeMissing && <span className="chat-model-badge chat-model-badge--warn">Runtime missing</span>}
                        </span>
                        <span className="chat-model-loader-meta-line">
                          <span>{[
                            model.id === threadModel && "Current chat",
                            availability.runtimeMissing ? (availability.detail ?? "Install runtime before loading")
                              : !resident && placement,
                            source,
                          ].filter(Boolean).join(" · ") || (resident ? placement : "Ready")}</span>
                          {model.bytes ? <span className="chat-model-pill-size">{formatTextModelDownloadSize(model.bytes)}</span> : null}
                        </span>
                      </span>
                    </button>
                  </div>
                  <div className="chat-model-loader-configure-cell" role="gridcell">
                    {availability.runtimeMissing && <Button variant="secondary" className="ui-button--sm" tabIndex={-1}
                      disabled={busy || runtimeInstalling}
                      onClick={() => void studio.installRuntime(model.id, model.runtimeBackend ?? undefined)}>
                      Install runtime
                    </Button>}
                    {canRelinkTextModel(status, model) && <Button variant="secondary" className="ui-button--sm" tabIndex={-1}
                      disabled={busy}
                      onClick={() => void studio.importModel("gguf", model.id)}>
                      Locate
                    </Button>}
                    {!deckTarget && status.supportsModelUnload && resident && <IconButton
                      tabIndex={active?.id === model.id ? 0 : -1}
                      aria-label={`Unload ${label}`} title={`Unload ${label} from memory`}
                      disabled={busy || !statusLoaded} loading={unloadingId === model.id}
                      onClick={() => void unloadFromList(model.id)}>
                      <Eject size={16} aria-hidden="true" />
                    </IconButton>}
                    <IconButton tabIndex={-1} aria-label={`Configure ${label}`} title={`Configure ${label}`}
                      onClick={() => openSettings(model)}><SlidersHorizontal size={16} aria-hidden="true" /></IconButton>
                  </div>
                </div>;
              })}
            </div>
          </div>
          {!choices.length && (
            <div className="chat-model-loader-empty-state">
              <p className="chat-model-loader-empty" role="status">{statusError || (!statusLoaded
                ? "Checking local models…" : query ? "No models match your search." : "No chat models installed yet.")}</p>
              {statusLoaded && !statusError && showInlineTabs && (
                <div className="chat-model-loader-empty-actions">
                  <Button variant="primary" className="ui-button--sm" onClick={() => setLoaderTab("install")}>
                    <Download size={14} aria-hidden="true" /> Install curated models
                  </Button>
                  <Button variant="secondary" className="ui-button--sm" onClick={() => setLoaderTab("discover")}>
                    <Compass size={14} aria-hidden="true" /> Search Hugging Face
                  </Button>
                  {canImportGguf && (
                    <Button variant="ghost" className="ui-button--sm" disabled={busy}
                      onClick={() => void studio.importModel("gguf")}>
                      <FolderOpen size={14} aria-hidden="true" /> Import GGUF
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          {loadStatus && <p className="chat-model-loader-empty" role="status">{loadStatus}</p>}
          {unloadingLabel && <p className="chat-model-loader-empty" role="status">Unloading {unloadingLabel}…</p>}
          {unloadError && !deckTarget && <ErrorMessage>{unloadError.message}</ErrorMessage>}
        </>
      )}

      {loaderTab === "install" && (
        <div className="chat-model-loader-content chat-model-loader-install-body">
          <div className="chat-model-loader-import-bar">
            <div className="chat-model-loader-import-copy">
              <strong>Add local model files</strong>
              <span>Sideload a .gguf file{canImportOpenVino ? " or OpenVINO folder" : ""} from disk.</span>
            </div>
            <div className="chat-model-loader-import-buttons">
              {canImportGguf && (
                <Button variant="secondary" className="ui-button--sm" disabled={busy}
                  onClick={() => void studio.importModel("gguf").then((ok) => { if (ok) setLoaderTab("local"); })}>
                  <FolderOpen size={14} aria-hidden="true" /> Import GGUF (.gguf)
                </Button>
              )}
              {canImportOpenVino && (
                <Button variant="ghost" className="ui-button--sm" disabled={busy}
                  onClick={() => void studio.importModel().then((ok) => { if (ok) setLoaderTab("local"); })}>
                  Import OpenVINO folder
                </Button>
              )}
            </div>
          </div>

          {statusError && <ErrorMessage>{statusError}</ErrorMessage>}
          {filteredRecommendations.length > 0 ? (
            <div className="chat-model-loader-catalog-list" aria-label="Recommended models to install">
              {filteredRecommendations.map((model) => {
                const install = status.modelInstall?.modelId === model.id ? status.modelInstall : undefined;
                const installing = isTextModelInstalling(install);
                const paused = install?.status === "paused";
                const pausing = install?.status === "pausing";
                const pauseId = install?.status === "downloading" ? install.id : null;
                const canResume = paused || model.hasPartialDownload;
                const registered = status.models.find((entry) => entry.id === (model.registeredModelId ?? model.repairModelId));
                const modelReadiness = registered && textModelReadiness(runtime, registered);
                const canRepair = Boolean(model.repairModelId);
                const needsRepair = canRepair && !model.installed;
                const repairing = install?.operation === "repair";
                const gguf = model.format === "gguf";
                const unavailable = recommendedTextModelIssue(status, model);
                const spaceNotice = unavailable || installing ? undefined : textModelDownloadSpaceNotice(model);
                const capabilities = (model.projectorBytes || model.supportsVision)
                  ? model.supportsTools ? "Chat, vision & tools" : "Chat & vision"
                  : "Text";
                const canDownload = !unavailable && !installing && (!model.installed || canRepair);
                const actionLabel = canRepair
                  ? canResume ? "Resume repair" : needsRepair ? "Repair" : "Verify"
                  : canResume ? "Resume" : "Download";
                return (
                  <article className="chat-model-loader-catalog-card" key={model.id}>
                    <div className="chat-model-loader-catalog-main">
                      <div className="chat-model-loader-name-line">
                        <span className={`chat-model-pill-format chat-model-pill-format--${gguf ? "gguf" : "ov"}`}>
                          {gguf ? "GGUF" : "OpenVINO"}
                        </span>
                        <strong>{model.name}</strong>
                        <span className="chat-model-pill-size">{formatTextModelDownloadSize(model.bytes)}</span>
                        {model.experimental && <span className="chat-model-badge">Experimental</span>}
                        {model.installed && !needsRepair && <span className="chat-model-badge chat-model-badge--live">Installed</span>}
                        {needsRepair && <span className="chat-model-badge chat-model-badge--warn">Needs repair</span>}
                      </div>
                      <p className="chat-model-loader-catalog-meta">
                        {[
                          capabilities,
                          model.verifiedGpuName ? `Verified on ${model.verifiedGpuName}` : undefined,
                          model.minimumFreeBytes !== undefined && !model.installed
                            ? `${formatTextModelFreeSpace(model.minimumFreeBytes)} free needed` : undefined,
                          model.projectorBytes ? `+${formatTextModelDownloadSize(model.projectorBytes)} vision` : undefined,
                        ].filter(Boolean).join(" · ")}
                      </p>
                      {unavailable && !model.installed && <p className="chat-model-loader-catalog-note">{unavailable}</p>}
                      {spaceNotice && <p className="chat-model-loader-catalog-note">{spaceNotice}</p>}
                      {paused && <p className="chat-model-loader-catalog-note">Download paused — partial files kept to resume.</p>}
                      {install?.status === "failed" && <ErrorMessage>{install.error}</ErrorMessage>}
                      {installing && (
                        <div className="chat-model-loader-progress">
                          <span>{install.phase || (repairing ? "Repairing…" : "Installing…")}</span>
                          <ProgressBar aria-label={`Installing ${model.name}`} value={textModelTransferPercent(install)} />
                        </div>
                      )}
                    </div>
                    <div className="chat-model-loader-catalog-actions">
                      {registered && model.installed && modelReadiness?.usable && (
                        <Button variant="primary" className="ui-button--sm" disabled={busy}
                          onClick={() => { setLoaderTab("local"); activateModel(registered); }}>
                          Load
                        </Button>
                      )}
                      {registered && model.installed && (
                        <IconButton aria-label={`Configure ${model.name}`} title={`Configure ${model.name}`}
                          onClick={() => openSettings(registered)}>
                          <SlidersHorizontal size={15} aria-hidden="true" />
                        </IconButton>
                      )}
                      {(pauseId || pausing || canDownload) && (
                        <Button
                          variant={canDownload && !model.installed ? "primary" : "secondary"}
                          className="ui-button--sm"
                          disabled={canDownload && (busy || !statusLoaded || Boolean(statusError) || !!spaceNotice)}
                          aria-disabled={pausing || (!!pauseId && !!studio.modelAction) || undefined}
                          onClick={() => {
                            if (pauseId && !studio.modelAction) void studio.pauseRecommendedModel(pauseId);
                            else if (canDownload) void studio.installRecommendedModel(model.id, canRepair);
                          }}
                        >
                          {!pauseId && !pausing && canDownload && !model.installed && <Download size={13} aria-hidden="true" />}
                          {pausing ? "Pausing…" : pauseId ? "Pause" : actionLabel}
                        </Button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <p className="chat-model-loader-empty" role="status">
              {query ? "No curated models match your search. Try the Discover tab for Hugging Face." : "No curated models listed."}
            </p>
          )}
        </div>
      )}

      {loaderTab === "discover" && (
        <div className="chat-model-loader-content chat-model-loader-discover-body">
          <HubModelDiscovery
            ggufAvailable={canImportGguf}
            onModelInstalled={() => {
              void studio.refreshModels();
              setLoaderTab("local");
            }}
          />
        </div>
      )}

      {showInlineTabs && (
        <div className="chat-model-loader-toolbar">
          <div className="chat-model-loader-tabs" role="tablist" aria-label="Model loader sections">
            <button type="button" role="tab" aria-selected={loaderTab === "local"}
              className="chat-model-loader-tab" onClick={() => setLoaderTab("local")}>
              My Models <span className="chat-model-loader-tab-count">{status.models.length}</span>
            </button>
            <button type="button" role="tab" aria-selected={loaderTab === "install"}
              className="chat-model-loader-tab" onClick={() => setLoaderTab("install")}>
              <Download size={13} aria-hidden="true" /> Install
              {availableInstallCount > 0 && <span className="chat-model-loader-tab-count">{availableInstallCount}</span>}
            </button>
            <button type="button" role="tab" aria-selected={loaderTab === "discover"}
              className="chat-model-loader-tab" onClick={() => setLoaderTab("discover")}>
              <Compass size={13} aria-hidden="true" /> Discover
            </button>
          </div>
          {loaderTab === "local" && (
            <div className="chat-model-loader-sort" role="group" aria-label="Sort local models">
              <button type="button" className="chat-model-sort-pill" aria-pressed={sortMode === "recent"}
                onClick={() => setSortMode("recent")}>
                Recent
              </button>
              <button type="button" className="chat-model-sort-pill" aria-pressed={sortMode === "size"}
                onClick={() => setSortMode("size")}>
                Size
              </button>
            </div>
          )}
        </div>
      )}

      {loaderTab === "local" && (
        <div className="chat-model-loader-strip">
          <label className="chat-model-loader-manual-toggle">
            <Checkbox checked={manualParams} onChange={(event) => toggleManualParams(event.target.checked)} />
            <span>Manually choose model load parameters <span className="chat-model-loader-hint">(or hold <kbd>{optionKeyHint}</kbd>)</span></span>
          </label>
          {showDeckSummary && <div className="chat-model-loader-memory-summary">
            {gpuBudget && gpuBudget.gpuAvailableBytes > 0 && (
              <span className="chat-model-loader-vram-pill" title={gpuBudget.gpuName}>
                {formatMemoryGb(gpuBudget.usedByModelsBytes)} / {formatMemoryGb(gpuBudget.gpuAvailableBytes)} GPU
              </span>
            )}
            {loadedCount > 1 && <Button variant="ghost" className="ui-button--sm" disabled={busy || ejectingAll}
              onClick={() => void handleEjectAll()}>
              <Eject size={13} aria-hidden="true" /> Eject all
            </Button>}
          </div>}
        </div>
      )}

      <div className="chat-model-loader-footer">
        {loaderTab === "local" && activeReplacement && <p className="chat-model-loader-replacement" id={replacementId}>{activeReplacement}</p>}
        {loaderTab === "local" ? (
          <Button variant="ghost" onClick={() => {
            if (showInlineTabs) setLoaderTab("install");
            else onBrowse?.();
          }}>Browse models</Button>
        ) : (
          <Button variant="ghost" onClick={() => setLoaderTab("local")}>
            <ArrowLeft size={14} aria-hidden="true" /> Back to My Models
          </Button>
        )}
        <div className="chat-model-loader-actions">
          {loaderTab === "local" && active && <Button variant="ghost" aria-keyshortcuts="Shift+Enter" onClick={() => openSettings(active)}>
            Configure <kbd aria-hidden="true">⇧ ↵</kbd>
          </Button>}
          {loaderTab === "local" && (loadHere ? <Button variant="secondary" aria-disabled={stopping || undefined}
            onClick={() => { if (!stopping) studio.stop(thread.id); }}>
            {stopping ? "Cancelling…" : "Cancel load"}
          </Button> : active && activeAction && <Button variant="primary" aria-keyshortcuts="Enter"
            aria-describedby={activeReplacement ? replacementId : undefined} onClick={() => activateModel(active)}>
            {manualParams && activeAction.needsLoad ? "Configure & load" : activeAction.label} <kbd aria-hidden="true">↵</kbd>
          </Button>)}
        </div>
      </div>
    </>}
  </Dialog>;
}
