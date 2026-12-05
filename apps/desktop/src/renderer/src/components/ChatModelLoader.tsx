import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftIcon as ArrowLeft } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { CubeIcon as Cube } from "@phosphor-icons/react/dist/csr/Cube";
import { EjectIcon as Eject } from "@phosphor-icons/react/dist/csr/Eject";
import { SlidersHorizontalIcon as SlidersHorizontal } from "@phosphor-icons/react/dist/csr/SlidersHorizontal";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import type { useTextChat } from "../hooks/useTextChat";
import type { DeckSlotId } from "../lib/api";
import { isComposingKey } from "../lib/keyboard";
import { notify } from "../lib/notifications";
import { commandSearchRank, normalizeCommandSearch } from "../lib/commandSearch";
import { isTextGpuUnavailable } from "../lib/textFailure";
import {
  chatTokenLimits, formatTextModelDownloadSize, ggufLoadOptions, ggufLoadSettingsIssue, metalChatDeviceLabel, modelDefaultsFromThread,
  residentTextModel, resolveTextModel, sameGgufLoadOptions, textModelReadiness, type ChatModelLoadSettings, type TextModel,
  type TextModelResidency, type TextThread,
} from "../lib/textThreads";
import { ChatModelLoadFields } from "./ChatModelLoadFields";
import { Button, Checkbox, ErrorMessage, IconButton } from "./ui/controls";
import { Dialog, DialogClose, DialogTitle } from "./ui/Dialog";
import { SearchDialogField } from "./ui/SearchDialogField";
import { useChatModelPickerWindow } from "./useChatModelPickerWindow";
import "./ChatModelLoader.css";

type TextStudio = ReturnType<typeof useTextChat>;

export interface ChatModelLoaderOptions {
  modelId?: string;
  focusContext?: boolean;
  returnFocus?: HTMLElement | null;
  editDefaults?: boolean;
  anchored?: boolean;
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
  busyElsewhere, deckTarget, onBrowse, onOpenDeck, onOpenCompute, onClose }: {
  studio: TextStudio;
  thread: TextThread;
  initialModelId?: string;
  focusContext?: boolean;
  returnFocus?: HTMLElement | null;
  editDefaults?: boolean;
  anchored?: boolean;
  busyElsewhere: boolean;
  deckTarget?: {
    slotId: DeckSlotId;
    label: string;
    settings?: ChatModelLoadSettings;
    cpuOnly?: boolean;
    load: (settings: ChatModelLoadSettings, cpuOnly: boolean) => Promise<void>;
  };
  onBrowse: () => void;
  onOpenDeck?: () => void;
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
  const [quickLoad, setQuickLoad] = useState<{ settings: ChatModelLoadSettings; requestId?: string }>();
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
    if (configuring || editDefaults) return [];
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
      .sort((a, b) => b.rank - a.rank
        || Number(b.model.installed) - Number(a.model.installed)
        || Number(b.model.id === threadModel) - Number(a.model.id === threadModel)
        || Number(loaded.has(b.model.id)) - Number(loaded.has(a.model.id))
        || a.model.name.localeCompare(b.model.name)
        || a.path.localeCompare(b.path));
  }, [catalog, configuring, editDefaults, normalized, residentModel, residentModels, threadModel]);
  const activeIndex = choices.length ? Math.max(0, choices.findIndex(({ model }) => model.id === activeId)) : -1;
  const active = choices[activeIndex]?.model;
  const pickerWindow = useChatModelPickerWindow(choices, activeIndex, active?.id);
  const openingQuickLoad = quickLoad?.settings === settings && !!quickLoad;

  useLayoutEffect(() => {
    if (editDefaults) return;
    const field = configuring
      ? openingQuickLoad ? primaryAction.current : contextFocusPending.current ? context.current : back.current
      : search.current;
    contextFocusPending.current = false;
    field?.focus({ preventScroll: true });
  }, [configuring, editDefaults, openingQuickLoad]);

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
  const destination = (loadHere ? activeLoad?.loadSlotId : undefined) ?? loadSlotId;
  const showKeepLoaded = status.supportsModelLoadSlot && selected?.format === "gguf" && !editDefaults && !deckTarget
    && (destination === "slot-b" || (!!primaryResident && !secondaryResident && !current));
  const secondaryConflict = destination === "slot-b" && secondaryResident && secondaryResident.modelId !== selected?.id;
  const retrySecondaryModelId = attempt?.failure && attempt.loadSlotId ? attempt.settings.modelId : undefined;
  const readiness = selected && textModelReadiness(runtime, selected);
  const ready = statusLoaded && !statusError && !!readiness?.usable;
  const cpuOnly = !editDefaults && !deckTarget && studio.computeDevice === "CPU";
  const canEditDefaults = statusLoaded && !statusError && !!selected?.installed && selected.format === "gguf";
  const settingsIssue = ggufLoadSettingsIssue(settings?.loadOptions);
  const loadedMatches = !!selected && !!settings && matchesResidentProfile(selected, settings, current, cpuOnly);
  const explicitLoad = status.supportsModelLoad && !loadedMatches;
  const loadedProfile = !editDefaults && !deckTarget && selected?.format === "gguf" && current?.gguf
    ? modelLoadSettings(selected, current.gguf) : undefined;
  const canUseLoadedProfile = !!selected && !!loadedProfile && explicitLoad && ready
    && matchesResidentProfile(selected, loadedProfile, current, cpuOnly) && !ggufLoadSettingsIssue(loadedProfile.loadOptions);
  const { allocatedTokens, maxTokens } = current?.runtimeContext ?? {};
  const statusLabel = current?.modelPlacement
    ? `${current.modelPlacement.gpuLayers} of ${current.modelPlacement.totalLayers} layers on GPU`
    : current?.device === "CPU" ? "Loaded on CPU"
      : current?.backend === "metal" ? `Loaded on ${metalChatDeviceLabel(window.studio.architecture)}` : readiness?.label;
  const openSettings = (model: TextModel) => {
    setQuickLoad(undefined);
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
  const activateModel = (model: TextModel) => {
    if (!canUseModel(model)) {
      openSettings(model);
      return;
    }
    const { profile, needsLoad, review } = modelAction(model);
    if (review) {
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
    && !cpuOnly && attempt?.settings.loadOptions?.gpuLayers !== 0 && settings?.loadOptions?.gpuLayers !== 0;
  const openComputeRecovery = gpuUnavailable && !cpuOnly && !editDefaults && !deckTarget && selected?.format !== "gguf"
    ? onOpenCompute : undefined;
  const primaryDisabled = editDefaults ? !canEditDefaults || invalidSettings : loadHere ? stopping : cannotLoad;
  const primaryLabel = editDefaults ? "Save defaults" : deckTarget ? slotSubmitting ? "Starting load…" : `Load in ${deckTarget.label}`
    : loadHere ? stopping ? "Cancelling…" : "Cancel load"
      : explicitLoad ? destination ? "Load in Slot B" : current ? "Reload model" : "Load model" : "Use in chat";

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
          setSettings(undefined);
        }}>
          <ArrowLeft aria-hidden="true" size={16} />
        </IconButton>}
        <div className="chat-model-loader-title">
          <strong>{selected.name}</strong>
          <span role={loadStatus ? "status" : undefined} title={loadStatus ?? undefined}>
            {loadStatus ?? [editDefaults ? "Load defaults" : selection?.format, selected.quantization,
              !editDefaults && (deckTarget?.label ?? (loadedProfile ? undefined : statusLabel))].filter(Boolean).join(" · ")}
          </span>
          {selection?.source && <span title={selected.path}>{selection.source}</span>}
        </div>
        <DialogClose render={<IconButton ref={close} aria-label={editDefaults ? "Close model load defaults" : "Close chat model loader"}><X size={16} aria-hidden="true" /></IconButton>} />
      </div>
      <div className="chat-model-loader-content">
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
        {!editDefaults && readiness?.detail && <p className="text-setting-help">{readiness.detail}</p>}
        {showKeepLoaded && <div className="chat-model-loader-destination">
          <label className="chat-model-loader-compute">
            <Checkbox checked={!!destination} disabled={busy || !ready}
              aria-describedby={secondaryConflict ? loadSlotHelpId : undefined}
              onChange={(event) => setLoadSlotId(event.target.checked ? "slot-b" : undefined)} />
            {primaryResidentLabel ? `Keep ${primaryResidentLabel} loaded` : "Load in Slot B"}
          </label>
          {secondaryConflict && <p className="text-setting-help" id={loadSlotHelpId}>
            Slot B is occupied. Free it in Model Deck or clear this option.
          </p>}
        </div>}
        {selected.format === "gguf" ? <ChatModelLoadFields key={`${selected.id}:${fieldRevision}`} model={selected} settings={settings}
          disabled={editDefaults ? !canEditDefaults : busy || !ready} cpuOnly={cpuOnly}
          estimateEnabled={!settingsIssue && (editDefaults ? canEditDefaults : ready)} contextInput={context}
          invalidNumbers={invalidNumbers} onNumberValidityChange={reportNumberValidity}
          slotId={deckTarget?.slotId ?? destination} residencyKey={JSON.stringify(status.residentModels ?? status.residentModel)}
          showLoadImpact={!editDefaults && !loadHere && !!(deckTarget || explicitLoad)} onChange={setSettings} />
          : deckTarget && <label className="chat-model-loader-compute">
            <Checkbox checked={deckCpuOnly} disabled={busy || !ready}
              onChange={(event) => setDeckCpuOnly(event.target.checked)} /> Use CPU
          </label>}
        {(settingsIssue ?? error) && <ErrorMessage>{settingsIssue ?? error}</ErrorMessage>}
        {restoredModel && <p className="text-setting-help">{restoredModel.label} is loaded again.</p>}
        {canRetryOnCpu && <Button disabled={cannotLoad} onClick={() => {
          const profile = { ...settings, loadOptions: { ...settings.loadOptions, gpuLayers: 0 } };
          primaryAction.current?.focus({ preventScroll: true });
          setSettings(profile);
          void studio.loadModel(thread.id, profile, destination);
        }}>Retry on CPU</Button>}
        {openComputeRecovery && <Button disabled={busy} onClick={() => {
          onClose();
          openComputeRecovery();
        }}>Open compute settings</Button>}
      </div>
      <div className="chat-model-loader-footer">
        {invalidNumbers && <p className="chat-model-validation" id={validationId} role="status">Correct the highlighted load settings to continue.</p>}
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
              else if (explicitLoad) void studio.loadModel(thread.id, settings, destination);
              else {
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
      <SearchDialogField ref={search} closeLabel="Close chat model loader" aria-label="Search chat models"
        placeholder="Search by model, file, or quantization…" value={query}
        role="combobox" aria-expanded={true} aria-haspopup="grid" aria-autocomplete="list" aria-controls={listId}
        aria-keyshortcuts="Enter Shift+Enter"
        aria-activedescendant={active && modelCellId(active.id)}
        onChange={(event) => { pickerWindow.resetScroll(); setQuery(event.target.value); setActiveId(undefined); }}
        onKeyDown={(event) => {
          if (!active || event.defaultPrevented || isComposingKey(event.nativeEvent)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            if (event.repeat) return;
            if (event.shiftKey) openSettings(active);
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
              model.id === threadModel && "Current chat", placement].filter(Boolean).join(" · ");
            const replacement = status.supportsModelLoad && availability.usable && !deckTarget ? replacementNote(model) : undefined;
            const description = [detail, replacement].filter(Boolean).join(" · ");
            return <div className="chat-model-loader-row" key={model.id} role="row" aria-rowindex={index + 1}
              style={pickerWindow.virtual ? { insetBlockStart: pickerWindow.offsets[index],
                blockSize: pickerWindow.offsets[index + 1] - pickerWindow.offsets[index] } : undefined}>
              <div className="chat-model-loader-model-cell" role="gridcell" id={modelCellId(model.id)}
                aria-label={label} aria-description={description} aria-selected={active?.id === model.id}>
                <button className="chat-model-loader-option" type="button" tabIndex={-1} aria-label={label}
                  aria-description={description} title={replacement}
                  onClick={() => activateModel(model)}>
                  <Cube size={17} aria-hidden="true" />
                  <span className="chat-model-loader-option-copy">
                    <strong>{model.name}</strong>
                    <span>{detail}</span>
                    {source && <span title={model.path}>{source}</span>}
                  </span>
                </button>
              </div>
              <div className="chat-model-loader-configure-cell" role="gridcell">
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
      {!choices.length && <p className="chat-model-loader-empty" role="status">{statusError || (!statusLoaded
        ? "Checking local models…" : query ? "No models match your search." : "No chat models installed.")}</p>}
      {loadStatus && <p className="chat-model-loader-empty" role="status">{loadStatus}</p>}
      {unloadingLabel && <p className="chat-model-loader-empty" role="status">Unloading {unloadingLabel}…</p>}
      {unloadError && !deckTarget && <ErrorMessage>{unloadError.message}</ErrorMessage>}
      <div className="chat-model-loader-footer">
        {activeReplacement && <p className="chat-model-loader-replacement" id={replacementId}>{activeReplacement}</p>}
        {onOpenDeck && <Button variant="ghost" onClick={onOpenDeck}>Model Deck</Button>}
        <Button variant="ghost" onClick={onBrowse}>Browse models</Button>
        <div className="chat-model-loader-actions">
          {active && <Button variant="ghost" aria-keyshortcuts="Shift+Enter" onClick={() => openSettings(active)}>
            Configure <kbd aria-hidden="true">⇧ ↵</kbd>
          </Button>}
          {loadHere ? <Button variant="secondary" aria-disabled={stopping || undefined}
            onClick={() => { if (!stopping) studio.stop(thread.id); }}>
            {stopping ? "Cancelling…" : "Cancel load"}
          </Button> : active && activeAction && <Button variant="primary" aria-keyshortcuts="Enter"
            aria-describedby={activeReplacement ? replacementId : undefined} onClick={() => activateModel(active)}>
            {activeAction.label} <kbd aria-hidden="true">↵</kbd>
          </Button>}
        </div>
      </div>
    </>}
  </Dialog>;
}
