import { useCallback, useEffect, useId, useRef, useState } from "react";
import { CaretDownIcon as ChevronDown } from "@phosphor-icons/react/dist/csr/CaretDown";
import { ChatCircleIcon as MessageSquare } from "@phosphor-icons/react/dist/csr/ChatCircle";
import { Button, ErrorMessage, InlineConfirmation, ModelCard, ModelCardActions, ModelCardHeading, ModelStatus, ProgressBar } from "./ui/controls";
import { Dropdown, DropdownItem, useDropdownActions } from "./ui/Dropdown";
import type { useTextChat } from "../hooks/useTextChat";
import { useReturnFocus } from "../hooks/useReturnFocus";
import { canRelinkTextModel, formatTextModelDownloadSize, formatTextModelFreeSpace, isTextModelInstalling, metalChatDeviceLabel, recommendedTextModelIssue, textModelDownloadSpaceNotice, textModelReadiness, textModelTransferPercent } from "../lib/textThreads";

export function TextModelLibrary({ studio, recommendedId, onOpenDiscover, onEditLoadDefaults }: {
  studio: ReturnType<typeof useTextChat>; recommendedId?: string; onOpenDiscover?: () => void;
  onEditLoadDefaults: (modelId: string, returnFocus: HTMLElement) => void;
}) {
  const [removing, setRemoving] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const toggleDetails = (id: string) => setExpandedIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const importMenu = useDropdownActions({ dismissOnResize: true });
  const removalFocus = useReturnFocus();
  const heading = useRef<HTMLHeadingElement | null>(null);
  const unloadControl = useRef<HTMLButtonElement | null>(null);
  const bindUnloadControl = useCallback((button: HTMLButtonElement | null) => {
    if (!button && unloadControl.current === document.activeElement) heading.current?.focus({ preventScroll: true });
    unloadControl.current = button;
  }, []);
  const requirementsPrefix = useId();
  const { status, busy, refreshModels } = studio;
  useEffect(() => { void refreshModels(); }, [refreshModels]);
  const runtime = { ...status, ...(studio.statusError && { residentModel: null, residentModels: undefined }),
    runningModelId: status.job.status === "running" ? status.job.modelId : null };
  const unloading = studio.unloadingModel;
  const recommendations = status.recommendedModels ?? [];
  const ordered = recommendedId ? [...recommendations].sort((a, b) => Number(b.id === recommendedId) - Number(a.id === recommendedId)) : recommendations;
  const error = (studio.actionError?.threadId ? undefined : studio.actionError?.message) ?? studio.statusError ?? status.registryError;
  const canImportOpenVino = window.studio.platform !== "darwin";
  const canImportGguf = Boolean(status.ggufAvailable);
  return <section aria-label="Text models">
    <div className="models-section-heading"><div><h3 ref={heading} tabIndex={-1}>Text models</h3><p>Run private conversations on your device.</p></div><div className="text-model-import-actions">
      {onOpenDiscover ? (
        <Button type="button" variant="ghost" onClick={onOpenDiscover}>
          Discover on Hugging Face
        </Button>
      ) : null}
      {(canImportGguf || canImportOpenVino) && (
        canImportGguf && canImportOpenVino ? (
          <Dropdown
            align="end"
            side="bottom"
            label="Add local model"
            {...importMenu.menuProps}
            trigger={
              <Button ref={importMenu.trigger} type="button" variant="secondary" disabled={busy}>
                <span>Add local model</span>
                <ChevronDown size={14} aria-hidden="true" />
              </Button>
            }
          >
            <DropdownItem disabled={busy} onClick={() => importMenu.choose(() => void studio.importModel("gguf"))}>
              Import GGUF file (.gguf)
            </DropdownItem>
            <DropdownItem disabled={busy} onClick={() => importMenu.choose(() => void studio.importModel())}>
              Import OpenVINO folder
            </DropdownItem>
          </Dropdown>
        ) : (
          <Button type="button" variant="secondary" disabled={busy} onClick={() => void studio.importModel(canImportGguf ? "gguf" : undefined)}>
            Add local model
          </Button>
        )
      )}
    </div></div>
    {error ? <ErrorMessage>{error}</ErrorMessage> : null}
    <div className="model-library-grid" style={!studio.statusLoaded ? { minHeight: 240 } : undefined}>
      {!studio.statusLoaded && !ordered.length ? (
        <p className="model-library-note" role="status">Checking text models…</p>
      ) : null}
      {ordered.map((model) => {
        const install = status.modelInstall?.modelId === model.id ? status.modelInstall : undefined;
        const installing = isTextModelInstalling(install);
        const paused = install?.status === "paused";
        const pausing = install?.status === "pausing";
        const pauseId = install?.status === "downloading" ? install.id : null;
        const canResume = paused || model.hasPartialDownload;
        const registered = status.models.find((entry) => entry.id === (model.registeredModelId ?? model.repairModelId));
        const readiness = registered && textModelReadiness(runtime, registered);
        const canRepair = Boolean(model.repairModelId);
        const needsRepair = canRepair && !model.installed;
        const repairing = install?.operation === "repair";
        const gguf = model.format === "gguf";
        const unavailable = recommendedTextModelIssue(status, model);
        const spaceNotice = unavailable || installing ? undefined : textModelDownloadSpaceNotice(model);
        const capabilities = (model.projectorBytes || model.supportsVision) ? model.supportsTools ? "Chat, vision & image tools" : "Chat & vision" : "Text only";
        const showRequirements = !model.installed && !unavailable;
        const canDownload = !unavailable && !installing && (!model.installed || canRepair);
        const actionLabel = canRepair ? canResume ? "Resume repair" : needsRepair ? "Repair model" : "Check and repair"
          : canResume ? "Resume download" : "Download";
        const requirementsId = `${requirementsPrefix}${model.id}-requirements`;
        const modelNameId = `${requirementsPrefix}${model.id}-name`;
        const spaceNoticeId = `${requirementsPrefix}${model.id}-free-space`;
        const device = studio.computeDevice === "CPU" ? "CPU"
          : gguf && window.studio.platform === "darwin" ? metalChatDeviceLabel(window.studio.architecture) : "Intel GPU";
        const hasDetails = showRequirements || needsRepair || Boolean(unavailable && !model.installed);
        const isExpanded = expandedIds.has(model.id) || installing || paused;
        return <ModelCard key={model.id} className="model-card-compact">
          <ModelCardHeading icon={<MessageSquare size={16} />}><div className="model-card-heading"><h4 id={modelNameId}>{model.name}</h4>
            {model.id === recommendedId && <span className="model-card-badge">{needsRepair ? "Current chat" : "Recommended"}</span>}</div></ModelCardHeading>
          <p>{formatTextModelDownloadSize(model.bytes)} · {gguf ? "GGUF" : "OpenVINO"} · {capabilities}{model.experimental ? " · Experimental" : ""}</p>
          {isExpanded && showRequirements && <dl className="model-download-requirements" id={requirementsId}>
            <dt>{canResume || needsRepair ? "Full download" : "Download"}</dt><dd>{formatTextModelDownloadSize(model.bytes)}</dd>
            {model.recommendedDevices?.length
              ? <><dt>{model.experimental ? "Target device" : "Verified on"}</dt>
                <dd>{model.recommendedDevices.map(item => item === "GPU" ? model.verifiedGpuName ?? item : item).join(", ")}</dd></>
              : <><dt>Device</dt><dd>{device}</dd></>}
            {model.minimumFreeBytes !== undefined && <><dt>Free space</dt>
              <dd>{formatTextModelFreeSpace(model.minimumFreeBytes)} for a fresh install</dd></>}
            {model.projectorBytes !== undefined && <><dt>Includes</dt><dd>Vision projector · {formatTextModelDownloadSize(model.projectorBytes)}</dd></>}
            {model.format === "openvino-vlm" ? <><dt>Includes</dt><dd>Vision, tokenizer, and a dedicated OpenVINO runtime</dd></>
              : !gguf && <><dt>Files</dt><dd>Fern prepares the tokenizer and detokenizer</dd></>}
          </dl>}
          {isExpanded && needsRepair && !installing && !paused && <p>Fern checks the download and replaces files that are missing or damaged.</p>}
          {isExpanded && showRequirements && gguf && <p>Fern installs the GGUF runtime alongside the model.</p>}
          <ModelStatus installed={model.installed && readiness?.usable !== false && !installing && !paused} role="status">
            {paused ? repairing ? "Repair paused" : "Download paused" :
              installing ? install.phase || (repairing ? "Repairing…" : "Installing…") :
              model.installed ? readiness?.label ?? "Installed" :
              needsRepair ? "Needs repair" : "Not installed"}
          </ModelStatus>
          {repairing && install.status === "complete" && model.installed && <p>Repaired and verified.</p>}
          {paused ? <p>Downloaded files are kept for when you resume.</p> : null}
          {spaceNotice ? <p id={spaceNoticeId} role="status">{spaceNotice}</p> : null}
          {install?.status === "failed" ? <ErrorMessage>{install.error}</ErrorMessage> : null}
          {installing ? <ProgressBar aria-label="Text model installation" value={textModelTransferPercent(install)} /> : null}
          {isExpanded && unavailable && !model.installed ? <p>{unavailable}</p> : null}
          <ModelCardActions>
            {pauseId || pausing || canDownload ? <Button variant={canDownload && !model.installed && model.id === recommendedId ? "primary" : "secondary"}
              aria-describedby={canDownload && (spaceNotice || showRequirements && isExpanded)
                ? [modelNameId, showRequirements && isExpanded && requirementsId, spaceNotice && spaceNoticeId].filter(Boolean).join(" ") : undefined}
              aria-disabled={pausing || (!!pauseId && !!studio.modelAction) || undefined}
              disabled={canDownload && (busy || !studio.statusLoaded || Boolean(studio.statusError) || !!spaceNotice)}
              onClick={() => {
                if (pauseId && !studio.modelAction) void studio.pauseRecommendedModel(pauseId);
                else if (canDownload) void studio.installRecommendedModel(model.id, canRepair);
              }}>{pausing ? "Pausing…" : pauseId ? repairing ? "Pause repair" : "Pause download" : actionLabel}</Button> : null}
            {hasDetails ? (
              <Button variant="ghost" className="ui-button--sm model-card-details-toggle" aria-expanded={isExpanded} onClick={() => toggleDetails(model.id)}>
                <span>{isExpanded ? "Hide details" : "Details"}</span>
                <ChevronDown size={13} className="ui-caret-flip" data-open={isExpanded || undefined} aria-hidden="true" />
              </Button>
            ) : null}
          </ModelCardActions>
        </ModelCard>;
      })}
    </div>
    {status.models.length ? <div className="models-installed-list"><h3>Local text models</h3>{status.models.map((model) => {
      const managed = model.ownership === "managed";
      const label = managed ? "Remove download" : "Unlink model";
      const format = model.format === "gguf" ? model.supportsVision ? "GGUF · Text and vision" : "GGUF · Text"
        : model.supportsVision ? "OpenVINO · Text and vision" : "OpenVINO";
      const readiness = textModelReadiness(runtime, model);
      return <article className="models-installed-row" key={model.id}>
        <div>
          <strong title={model.name}>{model.name}</strong>
          <small title={model.path}>{managed ? "Downloaded by Fern" : "Linked files"} · {format}</small>
          <small>{readiness.label}{readiness.detail ? ` · ${readiness.detail}` : ""}</small>
        </div>
        {removing === model.id ? <InlineConfirmation confirmLabel={label} disabled={busy}
          onCancel={() => { setRemoving(null); removalFocus.restore(model.id); }}
          onConfirm={async () => {
            if (await studio.deleteModel(model.id, managed ? "remove-download" : "unlink")) {
              setRemoving(null);
              heading.current?.focus({ preventScroll: true });
            }
          }}>
          {managed ? "Delete this download from disk? Your chats and drafts stay." : "Unlink this model? Its files stay on disk."}
        </InlineConfirmation> : <div className="models-installed-actions">
          {readiness.runtimeMissing && <Button variant="primary" disabled={busy}
            aria-label={`Install runtime for ${model.name}`}
            onClick={() => void studio.installRuntime(model.id, model.runtimeBackend ?? undefined)}>Install runtime</Button>}
          {canRelinkTextModel(status, model) && <Button variant="secondary" aria-disabled={busy || undefined}
            aria-label={`Locate files for ${model.name}`} onClick={async () => {
              if (!busy && await studio.importModel("gguf", model.id)) heading.current?.focus({ preventScroll: true });
            }}>Locate files</Button>}
          {model.installed && model.format === "gguf" && <Button variant="ghost" aria-label={`Edit load defaults for ${model.name}`}
            onClick={(event) => onEditLoadDefaults(model.id, event.currentTarget)}>Load defaults</Button>}
          {status.supportsModelUnload && runtime.residentModel?.modelId === model.id &&
            <Button ref={bindUnloadControl} variant="ghost" disabled={busy && !unloading} aria-disabled={unloading || undefined}
              aria-label={unloading ? `Unloading ${model.name}` : `Unload ${model.name}`}
              onClick={() => { if (!busy) void studio.unloadModel(model.id); }}>{unloading ? "Unloading…" : "Unload model"}</Button>}
          <Button ref={removalFocus.register(model.id)} type="button" disabled={busy}
            aria-label={managed ? `Remove download for ${model.name}` : `Unlink ${model.name}`}
            onClick={() => setRemoving(model.id)}>{label}</Button>
        </div>}
      </article>;
    })}</div> : null}
  </section>;
}
