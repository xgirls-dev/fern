import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChatCircleIcon as MessageSquare } from "@phosphor-icons/react/dist/csr/ChatCircle";
import { Button, ErrorMessage, InlineConfirmation, ModelCard, ModelCardActions, ModelCardHeading, ModelStatus } from "./ui/controls";
import { HubModelDiscovery } from "./HubModelDiscovery";
import type { useTextChat } from "../hooks/useTextChat";
import { useReturnFocus } from "../hooks/useReturnFocus";
import { formatTextModelDownloadSize, isTextModelInstalling, recommendedTextModelIssue, textModelReadiness } from "../lib/textThreads";

function gigabytes(bytes: number) {
  return `${(bytes / 1e9).toFixed(2)} GB`;
}

export function TextModelLibrary({ studio, recommendedId }: { studio: ReturnType<typeof useTextChat>; recommendedId?: string }) {
  const [removing, setRemoving] = useState<string | null>(null);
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
  const runtime = { ...status, residentModel: studio.statusError ? undefined : status.residentModel,
    runningModelId: status.job.status === "running" ? status.job.modelId : null };
  const unloading = studio.unloadingModel;
  const recommendations = status.recommendedModels ?? [];
  const ordered = recommendedId ? [...recommendations].sort((a, b) => Number(b.id === recommendedId) - Number(a.id === recommendedId)) : recommendations;
  const error = (studio.actionError?.threadId ? undefined : studio.actionError?.message) ?? studio.statusError ?? status.registryError;
  return <section aria-label="Text models">
    <div className="models-section-heading"><div><h3 ref={heading} tabIndex={-1}>Text models</h3><p>Run private conversations on your device.</p></div><div className="text-model-import-actions">
      {window.studio.platform !== "darwin" && <Button type="button" disabled={busy} onClick={() => void studio.importModel()}>Add local model</Button>}
      {status.ggufAvailable && <Button type="button" disabled={busy} onClick={() => void studio.importModel("gguf")}>Import GGUF</Button>}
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
        const capabilities = model.projectorBytes ? model.supportsTools ? "Chat, vision and image tools" : "Chat and vision" : "Text only";
        const showRequirements = !model.installed && !unavailable;
        const canDownload = !unavailable && !installing && (!model.installed || canRepair);
        const actionLabel = canRepair ? canResume ? "Resume repair" : needsRepair ? "Repair model" : "Check and repair"
          : canResume ? "Resume download" : "Download";
        const requirementsId = `${requirementsPrefix}${model.id}-requirements`;
        const modelNameId = `${requirementsPrefix}${model.id}-name`;
        const device = studio.computeDevice === "CPU" ? "CPU" : gguf && window.studio.platform === "darwin" ? "Apple GPU" : "Intel GPU";
        return <ModelCard key={model.id}>
          <ModelCardHeading icon={<MessageSquare size={16} />}><div className="model-card-heading"><h4 id={modelNameId}>{model.name}</h4>
            {model.id === recommendedId && <span className="model-card-badge">{needsRepair ? "Current chat" : "Recommended"}</span>}</div></ModelCardHeading>
          <p>{!showRequirements && `${formatTextModelDownloadSize(model.bytes)} · `}{gguf ? "GGUF" : "OpenVINO"} · {capabilities}</p>
          {showRequirements && <dl className="model-download-requirements" id={requirementsId}>
            <dt>{canResume || needsRepair ? "Full download" : "Download"}</dt><dd>{formatTextModelDownloadSize(model.bytes)}</dd>
            {model.recommendedDevices?.length
              ? <><dt>Verified on</dt><dd>{model.recommendedDevices.join(", ")}</dd></>
              : <><dt>Device</dt><dd>{device}</dd></>}
            {model.minimumFreeBytes !== undefined && <><dt>Free space</dt>
              <dd>{gigabytes(Math.ceil(model.minimumFreeBytes / 1e7) * 1e7)} for a fresh install</dd></>}
            {model.projectorBytes !== undefined && <><dt>Includes</dt><dd>Vision projector · {formatTextModelDownloadSize(model.projectorBytes)}</dd></>}
            {!gguf && <><dt>Files</dt><dd>Fern prepares the tokenizer and detokenizer</dd></>}
          </dl>}
          {needsRepair && !installing && !paused && <p>Fern checks the download and replaces files that are missing or damaged.</p>}
          {showRequirements && gguf && <p>Fern may download the GGUF runtime on first use.</p>}
          <ModelStatus installed={model.installed && readiness?.usable !== false && !installing && !paused} role="status">
            {paused ? repairing ? "Repair paused" : "Download paused" :
              installing ? install.phase || (repairing ? "Repairing…" : "Installing…") :
              model.installed ? readiness?.label ?? "Installed" :
              needsRepair ? "Needs repair" : "Not installed"}
          </ModelStatus>
          {repairing && install.status === "complete" && model.installed && <p>Repaired and verified.</p>}
          {paused ? <p>Downloaded files are kept for when you resume.</p> : null}
          {install?.status === "failed" ? <ErrorMessage>{install.error}</ErrorMessage> : null}
          {installing ? <progress aria-label="Text model installation" /> : null}
          {unavailable && !model.installed ? <p>{unavailable}</p> : null}
          <ModelCardActions>
            {pauseId || pausing || canDownload ? <Button variant={canDownload && !model.installed && model.id === recommendedId ? "primary" : "secondary"}
              aria-describedby={canDownload && showRequirements ? `${modelNameId} ${requirementsId}` : undefined}
              aria-disabled={pausing || (!!pauseId && !!studio.modelAction) || undefined}
              disabled={canDownload && (busy || !studio.statusLoaded || Boolean(studio.statusError))}
              onClick={() => {
                if (pauseId && !studio.modelAction) void studio.pauseRecommendedModel(pauseId);
                else if (canDownload) void studio.installRecommendedModel(model.id, canRepair);
              }}>{pausing ? "Pausing…" : pauseId ? repairing ? "Pause repair" : "Pause download" : actionLabel}</Button> : null}
          </ModelCardActions>
        </ModelCard>;
      })}
    </div>
    {status.models.length ? <div className="models-installed-list"><h3>Local text models</h3>{status.models.map((model) => {
      const managed = model.ownership === "managed";
      const label = managed ? "Remove download" : "Unlink model";
      const format = model.format === "gguf" ? model.supportsVision ? "GGUF · Text and vision" : "GGUF · Text" : "OpenVINO";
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
    <HubModelDiscovery ggufAvailable={Boolean(status.ggufAvailable)} onModelInstalled={() => void refreshModels()} />
  </section>;
}
