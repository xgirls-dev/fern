import { ArrowDownIcon as ArrowDown } from "@phosphor-icons/react/dist/csr/ArrowDown";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { UploadSimpleIcon as Upload } from "@phosphor-icons/react/dist/csr/UploadSimple";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { BackendFailure } from "../../../preload/types";
import type { useQwen3Tts } from "../hooks/useQwen3Tts";
import type { AudioOutput, QwenTtsModel } from "../lib/ttsThreads";
import { Button, ChoiceCard, IconButton, Select, Textarea } from "./ui/controls";
import {
  ComposerClearButton,
  ComposerDivider,
  ComposerEditor,
  ComposerExpandButton,
  ComposerMetric,
  ComposerQuickMenu,
  ComposerSpecPill,
  ComposerSurface,
  ComposerToolbar,
  type QuickModifierGroup,
} from "./ui/Composer";
import { TooltipScope } from "./ui/Tooltip";
import { AudioFeed } from "./AudioFeed";
import { SpeechModelRequirements } from "./SpeechModelRequirements";
import { TtsJobProgress } from "./TtsJobProgress";
import { WorkspaceThreadTitle } from "./WorkspaceThreadTitle";
import { Disclosure } from "./ui/Disclosure";

type VoiceMode = "custom" | "clone" | "design";
const modes: Array<{ id: VoiceMode; title: string; summary: string }> = [
  { id: "custom", title: "Preset voice", summary: "Pick a built-in speaker" },
  { id: "clone", title: "Clone a voice", summary: "Use a reference clip" },
  { id: "design", title: "Design a voice", summary: "Describe a new voice" },
];
const models: Array<{ id: QwenTtsModel; mode: VoiceMode; size: "0.6B" | "1.7B"; label: string }> = [
  { id: "custom-0.6b", mode: "custom", size: "0.6B", label: "Preset voice · 0.6B" },
  { id: "custom-1.7b", mode: "custom", size: "1.7B", label: "Preset voice · 1.7B" },
  { id: "base-0.6b", mode: "clone", size: "0.6B", label: "Voice clone · 0.6B" },
  { id: "base-1.7b", mode: "clone", size: "1.7B", label: "Voice clone · 1.7B" },
  { id: "voice-design-1.7b", mode: "design", size: "1.7B", label: "Voice design · 1.7B" },
];
const languages = ["Auto", "Chinese", "English", "Japanese", "Korean", "French", "German", "Spanish", "Portuguese", "Russian", "Italian"];
const speakers = ["Vivian", "Serena", "Uncle_fu", "Dylan", "Eric", "Ryan", "Aiden", "Ono_anna", "Sohee"];
const SPEECH_DELIVERY_GROUPS: readonly QuickModifierGroup[] = [
  {
    label: "Delivery tone",
    items: [
      { label: "Warm & calm", value: "calm, warm, and measured" },
      { label: "Studio narrator", value: "crisp, clear studio narration at an even pace" },
      { label: "Conversational", value: "natural, relaxed, and conversational" },
      { label: "Expressive", value: "expressive storytelling with subtle pauses" },
    ],
  },
];
const outputLabel = (output: AudioOutput) => models.find((item) => item.id === output.model)?.label ?? "Qwen3-TTS";

export function Qwen3TtsWorkspace({ studio, sidebarCollapsed, onOpenThreadSearch, backendFailure, backendConnecting, onRestartBackend, onOpenCompute, activity }: {
  studio: ReturnType<typeof useQwen3Tts>;
  sidebarCollapsed: boolean;
  onOpenThreadSearch: () => void;
  backendFailure: BackendFailure | null;
  backendConnecting: boolean;
  onRestartBackend?: () => Promise<void>;
  onOpenCompute: () => void;
  activity: ReactNode;
}) {
  const { activeThread, status, busy, error, stopping, jobRunning: working, updateThread } = studio;
  const setupRequirementsId = useId();
  const scriptCountId = useId();
  const setupFocusThread = useRef<string | undefined>(undefined);
  const script = useRef<HTMLTextAreaElement>(null);
  const referencePicker = useRef<HTMLInputElement>(null);
  const referenceErrorId = useId();
  const model = models.find((item) => item.id === activeThread.model) ?? models[0];
  const selectedModel = status.models.find((item) => item.id === model.id);
  const modelReady = selectedModel?.ready ?? selectedModel?.installed ?? false;
  const setupUnavailable = !modelReady ? status.setupUnavailableReason : null;
  const { checkingDevice, deviceIssue } = studio;
  const canChooseCpu = studio.computeDevice === "GPU" && status.deviceAvailability?.reasons.CPU === null;
  const setupNeeded = studio.statusLoaded && !studio.statusError && !modelReady && !setupUnavailable && !deviceIssue;
  const workingHere = working && status.threadId === activeThread.id;
  const diagnostics = status.threadId === activeThread.id ? status.diagnostics : undefined;
  const failedHere = status.threadId === activeThread.id && status.status === "failed";
  const availability = backendFailure ? "Audio unavailable"
    : backendConnecting ? "Connecting…"
    : studio.savePending ? "Take awaiting save"
    : studio.statusError ? "Audio unavailable"
    : !studio.statusLoaded ? "Checking audio"
    : failedHere ? status.operation === "setup" ? "Setup failed" : "Generation failed"
    : status.threadId === activeThread.id && status.status === "stopped" ? "Audio stopped"
    : checkingDevice ? "Checking speech device"
    : deviceIssue ? "Device unavailable"
    : modelReady ? "Ready"
    : setupUnavailable ? "Setup unavailable" : "Setup needed";
  const { referenceFile, missingReferenceName, referenceSaving } = studio;
  const [referencePreview, setReferencePreview] = useState<{ file: File; url: string }>();
  const [referenceMetadata, setReferenceMetadata] = useState<{ url: string; error: string | null }>();
  const referenceUrl = referencePreview?.file === referenceFile ? referencePreview?.url : undefined;
  const metadata = referenceMetadata?.url === referenceUrl ? referenceMetadata : undefined;
  const referenceReady = metadata?.error === null;
  const needsReferenceRepair = model.mode === "clone" && !!(missingReferenceName || metadata?.error);
  const fileError = studio.referenceError ?? metadata?.error ?? (missingReferenceName ? "The saved clip could not be opened." : null);
  const [dismissedCompletion, setDismissedCompletion] = useState<string | null>(null);
  const [retryingStatus, setRetryingStatus] = useState(false);
  useEffect(() => {
    if (!referenceFile) {
      setReferencePreview(undefined);
      return;
    }
    const url = URL.createObjectURL(referenceFile);
    setReferencePreview({ file: referenceFile, url });
    return () => URL.revokeObjectURL(url);
  }, [referenceFile]);
  const canGenerate = studio.statusLoaded && !studio.statusError && !deviceIssue && modelReady && !busy && !working && !!activeThread.text.trim() &&
    (model.mode !== "clone" || (!!referenceFile && referenceReady && !referenceSaving)) &&
    (model.mode !== "design" || !!activeThread.designInstruction.trim());
  const submitHint = stopping ? "Stopping the current audio job"
    : working ? workingHere ? "This take is in progress" : "Another audio thread is busy"
    : backendFailure ? "Audio service unavailable"
    : backendConnecting ? "Connecting to the local service…"
    : studio.savePending ? "Retry saving the previous take"
    : studio.statusError ? "Audio service unavailable · retry above"
    : !studio.statusLoaded ? "Checking audio models…"
    : setupUnavailable ? setupUnavailable
    : deviceIssue ? deviceIssue
    : !modelReady ? "Set up this model to continue"
    : !activeThread.text.trim() ? "Add a script to continue"
    : model.mode === "clone" && referenceSaving ? "Checking and saving the reference clip…"
    : model.mode === "clone" && studio.referenceLoading ? "Restoring reference clip…"
    : model.mode === "clone" && !referenceFile ? "Add a reference clip to continue"
    : model.mode === "clone" && !referenceReady ? "Checking the reference clip…"
    : model.mode === "design" && !activeThread.designInstruction.trim() ? "Describe the voice to continue"
    : `${window.studio.platform === "darwin" ? "Cmd" : "Ctrl"} + Enter to generate`;
  useEffect(() => {
    if (busy || !setupFocusThread.current) return;
    const finishedHere = status.operation === "setup" && status.status === "complete" &&
      status.threadId === activeThread.id && setupFocusThread.current === activeThread.id;
    setupFocusThread.current = undefined;
    if (finishedHere && document.activeElement === document.body) script.current?.focus({ preventScroll: true });
  }, [activeThread.id, busy, status.operation, status.status, status.threadId]);

  const chooseMode = (nextMode: VoiceMode) => {
    if (nextMode === model.mode) return;
    const options = models.filter((item) => item.mode === nextMode);
    const next = options.find((item) => status.models.some((available) => available.id === item.id && available.installed)) ?? options[0];
    updateThread(activeThread.id, { model: next.id });
  };
  const focusScript = () => window.setTimeout(() => document.getElementById("tts-script")?.focus(), 0);
  const viewTake = (name: string) => studio.revealTake(activeThread.id, name);
  const latestTake = activeThread.outputs[0];
  const recovered = studio.recoveredTake?.threadId === activeThread.id ? studio.recoveredTake : null;
  const finished = status.status === "complete" && status.operation === "generate" && status.threadId === activeThread.id
    && status.id && status.output ? { jobId: status.id, name: status.output.name } : null;
  const completion = finished ?? recovered;
  const showCompletion = completion && dismissedCompletion !== completion.jobId
    && activeThread.outputs.some((output) => output.name === completion.name);
  const reuseSetup = (output: AudioOutput) => {
    const cloneSetup = output.model?.startsWith("base-");
    if (cloneSetup && referenceSaving) return "Wait for the reference clip to finish saving, then load this take’s setup.";
    const patch: Partial<typeof activeThread> = { text: output.prompt };
    if (output.model) patch.model = output.model;
    if (output.language) patch.language = output.language;
    if (output.speaker) patch.speaker = output.speaker;
    if (output.instruction !== undefined) patch.instruction = output.instruction;
    if (output.designInstruction !== undefined) patch.designInstruction = output.designInstruction;
    if (output.referenceText !== undefined) patch.referenceText = output.referenceText;
    if (output.device) patch.device = output.device === "CPU" ? "AUTO" : output.device;
    const keepReference = referenceReady && referenceFile?.name === output.referenceFileName;
    if (cloneSetup && !keepReference) patch.referenceFileName = output.referenceFileName ?? null;
    updateThread(activeThread.id, patch);
    focusScript();
    if (cloneSetup) {
      if (keepReference) return "Script and settings loaded. The matching reference clip is still selected.";
      void studio.setReferenceFile(activeThread.id, null, output.referenceFileName);
      return "Script and settings loaded. Choose the reference voice clip again.";
    }
    return output.model ? "Script and voice settings loaded into the composer." : "Script and available settings loaded into the composer.";
  };

  return <section className="tts-workspace" aria-labelledby="tts-heading" onPlayCapture={(event) => {
    for (const audio of event.currentTarget.querySelectorAll("audio")) if (audio !== event.target) audio.pause();
  }} onKeyDown={(event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.nativeEvent.isComposing && canGenerate && !document.querySelector('[aria-modal="true"]')) {
      event.preventDefault();
      void studio.generate();
    }
  }}>
    <header className="tts-header workspace-header">
      <div className="workspace-heading">
        <WorkspaceThreadTitle
          id="tts-heading"
          title={activeThread.title}
          switchLabel="Open audio thread"
          sidebarCollapsed={sidebarCollapsed}
          onOpen={onOpenThreadSearch}
        />
        <span className="workspace-heading-divider" aria-hidden="true">/</span><span>Qwen3-TTS {model.size}</span>
      </div>
      {working ? <TtsJobProgress
        label={stopping ? "Stopping audio" : status.operation === "setup" ? "Setting up model" : "Generating take"}
        phase={status.phase} startedAt={status.startedAt} stopping={stopping} onStop={() => void studio.stopJob()}
      /> : <span className={`tts-header-meta${failedHere ? " tts-header-meta--failure" : availability === "Ready" ? " tts-header-meta--ready" : ""}`} role="status">
        {availability === "Ready" ? <span className="tts-ready-dot" aria-hidden="true" /> : null}
        {availability}
      </span>}
    </header>
    {working && !workingHere ? <div className="tts-elsewhere" role="status"><span>A Qwen3-TTS {status.operation === "setup" ? "setup" : "generation"} is running in another thread.</span>{status.threadId && studio.threads.some((thread) => thread.id === status.threadId) ? <Button variant="ghost" className="tts-view-thread" onClick={() => studio.selectThread(status.threadId!)}>View running thread</Button> : null}</div> : null}

    <div className={`tts-layout${activeThread.outputs.length ? "" : " tts-layout--empty"}`}>
      <AudioFeed
        key={activeThread.id}
        thread={activeThread}
        revealTake={studio.takeToReveal?.threadId === activeThread.id ? studio.takeToReveal : null}
        onRevealTakeHandled={studio.acknowledgeTakeReveal}
        modelLabel={outputLabel}
        completion={showCompletion ? <div className="tts-completion" role="status">
          <div><strong>{finished ? "Your take is ready" : "Recovered your audio take"}</strong></div>
          <Button variant="secondary" onClick={() => viewTake(completion.name)}>View take</Button>
          <IconButton aria-label="Dismiss take notification" onClick={() => setDismissedCompletion(completion.jobId)}><X size={16} /></IconButton>
        </div> : null}
        diagnostics={diagnostics?.length ? <Disclosure className="tts-job-diagnostics" label={`Technical diagnostics (${diagnostics.length})`}>
          <pre>{diagnostics.join("\n")}</pre>
        </Disclosure> : null}
        generating={workingHere && status.operation === "generate"}
        onUseText={(output) => { updateThread(activeThread.id, { text: output.prompt }); focusScript(); }}
        onReuseSetup={reuseSetup}
        onOpenComposer={focusScript}
        setupUnavailable={setupUnavailable}
        setupNeeded={!modelReady}
        audioReady={studio.statusLoaded || Boolean(studio.statusError)}
        availableOutputs={studio.availableOutputs}
        onRecheckOutputs={studio.retryStatus}
        onUpdateOutput={(name, patch) => studio.updateOutput(activeThread.id, name, patch)}
        onDeleteOutput={(name, recordOnly) => studio.deleteOutput(activeThread.id, name, recordOnly)}
      />

      <section className="tts-composer" aria-label="Speech generation settings">
        <div className="tts-composer-scroll">
        {latestTake ? (
          <div className="tts-section-heading">
            <Button variant="ghost" className="tts-latest-take" onClick={() => viewTake(latestTake.name)}>
              <ArrowDown size={14} aria-hidden="true" /> Latest take
            </Button>
          </div>
        ) : null}
        <div className="tts-control-group tts-script-group">
          <div className="tts-group-heading"><strong>Script</strong></div>
          <TooltipScope>
            <ComposerSurface asDiv variant="embedded" className="tts-script-composer">
              <ComposerEditor
                id="tts-script"
                ref={script}
                aria-label="Text to speak"
                aria-describedby={scriptCountId}
                value={activeThread.text}
                maxLength={10000}
                rows={5}
                placeholder="Write or paste your script…"
                onChange={(event) => updateThread(activeThread.id, { text: event.target.value })}
              />
              <ComposerToolbar
                left={
                  <>
                    {model.mode === "custom" ? (
                      <>
                        <ComposerQuickMenu
                          label="Delivery presets"
                          title="Delivery direction"
                          subtitle="Applies to preset"
                          side="bottom"
                          groups={SPEECH_DELIVERY_GROUPS}
                          currentValue={activeThread.instruction}
                          disabled={busy || working}
                          onToggle={(value) => {
                            const next = activeThread.instruction.trim().toLowerCase() === value.toLowerCase() ? "" : value;
                            updateThread(activeThread.id, { instruction: next });
                          }}
                        />
                        <ComposerDivider />
                      </>
                    ) : null}
                    <ComposerSpecPill hideNarrow>
                      {model.mode === "custom"
                        ? `${activeThread.speaker.replaceAll("_", " ")} · ${model.size}`
                        : model.mode === "clone"
                          ? `Clone · ${model.size}`
                          : `Design · ${model.size}`}
                    </ComposerSpecPill>
                  </>
                }
                right={
                  <>
                    {(() => {
                      const chars = activeThread.text.length;
                      const words = activeThread.text.trim() ? activeThread.text.trim().split(/\s+/).length : 0;
                      const estSec = words > 0 ? Math.max(1, Math.round((words / 150) * 60)) : 0;
                      const tone = chars >= 9800 ? "danger" : chars >= 8500 ? "warn" : undefined;
                      return (
                        <ComposerMetric
                          id={scriptCountId}
                          tone={tone}
                          title={words > 0 ? `${words} words · estimated ~${estSec}s spoken` : "Script character count"}
                        >
                          {words > 0 ? `${words}w · ~${estSec}s · ` : ""}{chars.toLocaleString()} / 10,000
                        </ComposerMetric>
                      );
                    })()}
                    <ComposerClearButton
                      visible={Boolean(activeThread.text.trim()) && !busy && !working}
                      label="Clear script"
                      onClear={() => {
                        updateThread(activeThread.id, { text: "" });
                        script.current?.focus({ preventScroll: true });
                      }}
                    />
                    <ComposerExpandButton visible={activeThread.text.length >= 160 || activeThread.text.split("\n").length >= 4} />
                  </>
                }
              />
            </ComposerSurface>
          </TooltipScope>
        </div>
        <div className="tts-control-group"><div className="tts-group-heading"><strong>Voice source</strong></div><div className="tts-mode-list" role="group" aria-label="Voice source">{modes.map((item) => <ChoiceCard key={item.id} className="tts-mode-option" selected={model.mode === item.id} disabled={busy || working} onClick={() => chooseMode(item.id)}>{model.mode === item.id && <Check className="tts-voice-selected" size={14} aria-hidden="true" />}<span><strong>{item.title}</strong><small>{item.summary}</small></span></ChoiceCard>)}</div></div>
        <div className="tts-control-group tts-voice-detail"><div className="tts-group-heading"><strong>{model.mode === "custom" ? "Speaker & delivery" : model.mode === "clone" ? "Reference voice" : "Voice direction"}</strong><small>{model.mode === "custom" ? "Pick a speaker and guide the performance." : model.mode === "clone" ? "Use a clear sample of the voice to match." : "Describe the voice you want to create."}</small></div>
          {model.mode === "custom" ? <div className="tts-control-stack"><label className="tts-field">Preset speaker<Select value={activeThread.speaker} onChange={(speaker) => updateThread(activeThread.id, { speaker })} options={speakers.map((speaker) => ({ value: speaker, label: speaker.replaceAll("_", " ") }))} /></label><label className="tts-field">Delivery direction <span className="tts-optional">Optional</span><Textarea value={activeThread.instruction} maxLength={2000} rows={2} placeholder="For example: calm, warm, and measured" onChange={(event) => updateThread(activeThread.id, { instruction: event.target.value })} /></label></div> : null}
          {model.mode === "design" ? <label className="tts-field">Voice description<Textarea value={activeThread.designInstruction} maxLength={2000} rows={3} placeholder="For example: a low, warm voice with a relaxed pace" onChange={(event) => updateThread(activeThread.id, { designInstruction: event.target.value })} /><small>A specific description gives the model more to work with.</small></label> : null}
          {model.mode === "clone" ? <div className="tts-control-stack">
            <div className="tts-reference">
              <label className="tts-reference-picker" htmlFor="tts-reference-file">
                <Upload size={16} aria-hidden="true" />
                <span>{referenceFile || missingReferenceName ? "Replace reference clip" : "Choose a reference clip"}</span>
              </label>
              <input key={activeThread.id} ref={referencePicker} id="tts-reference-file" type="file" accept=".wav,.flac,audio/wav,audio/flac"
                disabled={referenceSaving} aria-describedby={fileError ? referenceErrorId : undefined} onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                if (file) void studio.setReferenceFile(activeThread.id, file);
                event.currentTarget.value = "";
              }} />
              {referenceFile || missingReferenceName ? <div className="tts-reference-selected">
                <span title={referenceFile?.name ?? missingReferenceName ?? undefined}>{referenceFile
                  ? `${referenceFile.name} · ${(referenceFile.size / 1_000_000).toFixed(1)} MB`
                  : `${missingReferenceName} · unavailable`}</span>
                <IconButton disabled={referenceSaving} aria-label="Remove reference clip"
                  onClick={() => void studio.setReferenceFile(activeThread.id, null)}><X size={16} aria-hidden="true" /></IconButton>
              </div> : null}
              {referenceUrl ? <audio key={referenceUrl} className="tts-reference-preview" controls preload="metadata" src={referenceUrl}
                aria-label="Reference clip preview" onLoadedMetadata={(event) => {
                  const duration = event.currentTarget.duration;
                  const valid = Number.isFinite(duration) && duration > 0;
                  setReferenceMetadata({ url: referenceUrl, error: valid ? null : "This clip contains no playable audio. Choose another recording." });
                }} onError={() => setReferenceMetadata({ url: referenceUrl, error: "This clip could not be decoded. Choose a playable WAV or FLAC." })} /> : null}
              <small>WAV or FLAC, under 12 MB. Saved locally with this speech thread across restarts.</small>
              {fileError ? <small id={referenceErrorId} className="tts-error" role="alert">{fileError}</small> : null}
            </div>
            <label className="tts-field">Words spoken in the clip <span className="tts-optional">Optional</span>
              <Textarea value={activeThread.referenceText} maxLength={5000} rows={2} placeholder="Transcribe the reference clip for closer cloning" onChange={(event) => updateThread(activeThread.id, { referenceText: event.target.value })} />
              <small>A transcript helps Fern match how the sample is spoken.</small>
            </label>
          </div> : null}
        </div>
        <div className="tts-control-group tts-output-group">
          <div className="tts-group-heading"><strong>Output</strong><small>Language and model for this take.</small></div>
          <div className="tts-output-fields">
            <label className="tts-field">Language<Select value={activeThread.language} onChange={(language) => updateThread(activeThread.id, { language })}
              options={languages.map((language) => ({ value: language, label: language }))} /></label>
            <div className="tts-field"><span>Model size</span>
              <div className="tts-size-list" role="group" aria-label="Model size">
                {models.filter((item) => item.mode === model.mode).map((item) => {
                  const ready = status.models.some((candidate) => candidate.id === item.id && (candidate.ready ?? candidate.installed));
                  const readiness = backendFailure || studio.statusError ? "Unknown"
                    : !studio.statusLoaded || checkingDevice ? "Checking"
                    : ready ? deviceIssue ? "Installed" : "Ready"
                    : status.setupUnavailableReason ? "Unavailable" : "Set up";
                  return <ChoiceCard key={item.id} className="tts-size-option" selected={item.id === model.id} disabled={busy || working}
                    onClick={() => updateThread(activeThread.id, { model: item.id })}>
                    <span><strong>{item.size}</strong><small>{item.size === "0.6B" ? "Faster setup and generation · less memory" : "More voice detail · slower, more memory"}</small></span>
                    <em>{readiness}</em>
                  </ChoiceCard>;
                })}
              </div>
            </div>
          </div>
        </div>

        </div>
        <div className="tts-composer-footer">


          {backendFailure ? <div className="tts-footer-error" role="alert">
            <span>{backendFailure.message}</span>
            {onRestartBackend && <Button variant="secondary" onClick={() => {
              script.current?.focus();
              void onRestartBackend();
            }}>{backendFailure.stage === "running" ? "Restart local service" : "Retry starting Fern"}</Button>}
          </div> : !backendConnecting && (studio.statusError || error || (status.threadId === activeThread.id && status.status === "failed" && status.error)) ? <div className="tts-footer-error" role="alert"><span>{studio.statusError ?? error ?? status.error}</span>{studio.statusError ? <Button variant="secondary" className="tts-retry-status" loading={retryingStatus} onClick={() => {
            if (retryingStatus) return;
            setRetryingStatus(true);
            void studio.retryStatus().then((saved) => {
              if (saved && studio.savePending) script.current?.focus({ preventScroll: true });
            }).finally(() => setRetryingStatus(false));
          }}>{retryingStatus ? "Retrying…" : studio.savePending ? "Retry saving" : "Retry"}</Button> : null}</div> : null}
          {setupNeeded && !working ? <div className="tts-submit tts-submit--setup">
            <SpeechModelRequirements id={setupRequirementsId} model={selectedModel} device={studio.computeDevice}
              environmentReady={status.environmentReady} label={model.label} />
            <Button variant="primary" className="tts-generate-button" disabled={busy} aria-describedby={setupRequirementsId}
              onClick={() => { setupFocusThread.current = activeThread.id; void studio.setupModel(model.id); }}>Set up model</Button>
          </div> : <div className="tts-submit">
            {!deviceIssue && needsReferenceRepair && modelReady && !working && !studio.statusError && !referenceSaving ? (
              <Button variant="secondary" className="tts-replace-reference" aria-label="Replace unavailable reference clip"
                onClick={() => referencePicker.current?.click()}>Replace reference clip</Button>
            ) : <span role="status">{submitHint}</span>}
            {!backendFailure && !studio.statusError && !working && deviceIssue && canChooseCpu &&
              <Button variant="secondary" onClick={onOpenCompute}>Open compute settings</Button>}
            <Button variant="primary" className="tts-generate-button" disabled={!canGenerate} onClick={() => void studio.generate()}>{workingHere && status.operation === "generate" ? "Generating…" : "Generate speech"}</Button>
          </div>}
        </div>
      </section>
    </div>
    {activity}
  </section>;
}
