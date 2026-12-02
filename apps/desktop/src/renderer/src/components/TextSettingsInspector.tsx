import { useId, type ReactNode, type Ref, type RefObject } from "react";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import type { useTextChat } from "../hooks/useTextChat";
import { isComposingKey } from "../lib/keyboard";
import { notify } from "../lib/notifications";
import { MAX_IMAGE_PROMPT_SUFFIX, type ChatImageSettings } from "../lib/chatImageSettings";
import { maxReferenceImages, supportsImageLoras } from "../lib/imageModels";
import {
  KV_CACHE_TYPES,
  type GgufLoadOptions,
  type TextModel,
  type TextModelResidency,
  type TextThread,
} from "../lib/textThreads";
import { ChatImageReferenceFields } from "./ChatImageReferenceFields";
import { ChatPresets } from "./ChatPresets";
import { ImageBatchField, ImageCanvasFields, ImageSamplingFields } from "./ImageGenerationFields";
import { ImageLoraFields } from "./ImageLoraFields";
import { ImageStyleFields } from "./ImageStyleFields";
import { Button, SegmentedControl, Select, Textarea } from "./ui/controls";
import { Disclosure } from "./ui/Disclosure";
import { NumberField } from "./ui/NumberField";
import { Slider } from "./ui/Slider";
import { TooltipIconButton } from "./ui/Tooltip";

type TextStudio = ReturnType<typeof useTextChat>;

function TokenField({ label, value, min, max, disabled, help, inputRef, onChange }: {
  label: string; value: number; min: number; max: number; disabled: boolean; help?: string;
  inputRef?: Ref<HTMLInputElement>;
  onChange: (number: number) => void;
}) {
  return <NumberField label={label} value={value} min={min} max={max} integer disabled={disabled} help={help} inputRef={inputRef}
    invalidHelp={`Use a whole number from ${min.toLocaleString()} to ${max.toLocaleString()}.`}
    onChange={(next) => { if (next !== undefined) onChange(next); }} />;
}

const samplerNumberFields = [
  { key: "topK", label: "Top K", min: 0, max: 2_147_483_647, step: 1, placeholder: "Model default" },
  { key: "minP", label: "Min P", min: 0, max: 0.999999, step: 0.001, placeholder: "Model default" },
  { key: "repeatPenalty", label: "Repetition penalty", min: 0.001, max: 3.402823466e38, step: 0.01, placeholder: "Model default" },
  { key: "fixedSeed", label: "Text seed", min: 0, max: 2_147_483_647, step: 1, placeholder: "Random each response" },
] as const;

function SamplingNumberField({ field, value, disabled, onChange, compact = false }: {
  field: { label: string; min: number; max: number; step: number; placeholder: string };
  value?: number;
  disabled: boolean;
  compact?: boolean;
  onChange: (number?: number) => void;
}) {
  return <NumberField label={field.label} value={value} min={field.min} max={field.max} integer={field.step === 1}
    optional={!compact} hideLabel={compact} disabled={disabled} placeholder={field.placeholder} onChange={onChange} />;
}

function SamplingRangeField({ label, help, min, max, value, disabled, onChange }: {
  label: string; help: string; min: number; max: number; value: number; disabled: boolean;
  onChange: (value: number) => void;
}) {
  const id = useId();
  const step = 0.01;
  return <div className="field text-range-field">
    <label htmlFor={id}>{label}</label>
    <small className="text-setting-help" id={id + "-help"}>{help}</small>
    <div className="text-range-control">
      <Slider id={id} min={min} max={max} step={step} value={value} disabled={disabled} aria-describedby={id + "-help"}
        onChange={onChange} />
      <SamplingNumberField compact field={{ label: label + " value", min, max, step, placeholder: "" }}
        value={value} disabled={disabled} onChange={(next) => { if (next !== undefined) onChange(next); }} />
    </div>
  </div>;
}

export interface TextSettingsInspectorProps {
  inspectorId: string;
  fieldPrefix: string;
  panel: "settings" | "image";
  panelRef: RefObject<HTMLElement | null>;
  modelSetting: RefObject<HTMLButtonElement | null>;
  contextSetting: RefObject<HTMLInputElement | null>;
  manageModels: RefObject<HTMLButtonElement | null>;
  bindLoadModel: (button: HTMLButtonElement | null) => void;
  bindUnloadModel: (button: HTMLButtonElement | null) => void;
  showPanel: (view: "settings" | "image") => void;
  closePanel: () => void;
  chatErrorNotice: ReactNode;
  busy: boolean;
  loadingModel: boolean;
  activity: string;
  studio: TextStudio;
  activeThread: TextThread;
  threadId: string;
  selectedModel: string;
  selected?: TextModel;
  settingsModelOptions: Array<{ value: string; label: string; description?: string; disabled?: boolean }>;
  showLoad: boolean;
  canStop: boolean;
  stopping: boolean;
  reloadReason: string | null;
  loadedModel?: TextModelResidency | null;
  loadsOnNextReply?: boolean;
  unloading: boolean;
  tokenLimits: { contextSize: number; contextMinimum: number; contextMaximum: number; maxNewTokens: number; outputMaximum: number };
  loadOptions: GgufLoadOptions;
  updateLoadOptions: (update: Partial<GgufLoadOptions>) => void;
  updateSampling: (update: Partial<NonNullable<TextThread["sampling"]>>) => void;
  openModels: () => void;
  openImageSetup: () => void;
  onOpenCompute: () => void;
  onOpenPersonas: () => void;
  canUseImageSetup: boolean;
  imageModels: NonNullable<TextStudio["status"]["imageToolModels"]>;
  imageModel?: NonNullable<TextStudio["status"]["imageToolModels"]>[number];
  imageSettings?: ChatImageSettings;
  imageErrors?: Partial<Record<"width" | "height" | "steps" | "guidance" | "seed" | "loras", string>>;
  updateImageSettings: (update: Partial<ChatImageSettings>) => void;
}

export function TextSettingsInspector({
  inspectorId, fieldPrefix, panel, panelRef, modelSetting, contextSetting, manageModels,
  bindLoadModel, bindUnloadModel, showPanel, closePanel, chatErrorNotice, busy, loadingModel,
  activity, studio, activeThread, threadId, selectedModel, selected, settingsModelOptions,
  showLoad, canStop, stopping, reloadReason, loadedModel, loadsOnNextReply, unloading,
  tokenLimits, loadOptions, updateLoadOptions, updateSampling, openModels, openImageSetup,
  onOpenCompute, onOpenPersonas, canUseImageSetup, imageModels, imageModel, imageSettings,
  imageErrors, updateImageSettings,
}: TextSettingsInspectorProps) {
  const { status } = studio;
  return (
    <aside
      id={inspectorId}
      className="generation-inspector text-inspector"
      ref={panelRef}
      tabIndex={-1}
      aria-label="Chat settings panel"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !isComposingKey(event.nativeEvent)) {
          event.preventDefault();
          closePanel();
        }
      }}
    >
      <div className="inspector-heading">
        <SegmentedControl label="Chat inspector views" value={panel}
          options={[{ value: "settings", label: "Model" }, { value: "image", label: "Image" }]} onChange={showPanel} />
        <TooltipIconButton aria-label="Close chat settings" tooltip="Close chat settings" tooltipSide="bottom" onClick={closePanel}><X size={16} aria-hidden="true" /></TooltipIconButton>
      </div>
      {panel === "settings" && <div className="text-inspector-body">
        <p className="text-panel-description">System prompt, maximum output, and sampling apply to the next reply.</p>
        {chatErrorNotice}
        {busy && !loadingModel && <p className="text-panel-description" role="status">{activity || studio.modelAction || "Settings are locked while a response is generating."}</p>}
        <div className="text-settings-grid">
          <label>Model<Select ref={modelSetting} aria-label="Settings model" value={selectedModel || null} placeholder="Choose a model" disabled={busy}
            options={settingsModelOptions}
            onChange={(id) => studio.selectModel(activeThread.id, id)} /></label>
          <div className="text-model-setting-actions">
            {showLoad && <Button ref={bindLoadModel} variant="secondary"
              disabled={busy && !loadingModel} aria-disabled={loadingModel && (!canStop || stopping) || undefined}
              onClick={() => {
                if (loadingModel) {
                  if (canStop && !stopping) studio.stop(threadId);
                } else if (!busy) void studio.loadModel(threadId);
              }}>
              {loadingModel ? stopping ? "Cancelling…" : "Cancel load" : reloadReason ? "Reload model" : "Load model"}
            </Button>}
            <Button ref={manageModels} variant="ghost" onClick={openModels}>Manage models</Button>
            {status.supportsModelUnload && loadedModel && <Button ref={bindUnloadModel} variant="ghost" disabled={busy && !unloading}
              aria-disabled={unloading || undefined} onClick={() => { if (!busy) void studio.unloadModel(loadedModel.modelId, threadId); }}>
              {unloading ? "Unloading…" : "Unload model"}
            </Button>}
          </div>
          {(loadingModel || selected?.format === "gguf" || loadsOnNextReply || (status.supportsModelLoad && loadedModel)) && <p role="status" className="text-setting-help text-model-load-note">
            {loadingModel ? activity : reloadReason
              ? <><strong>Reloads on the next reply.</strong> {reloadReason}</>
              : status.supportsModelLoad && loadedModel ? "Model loaded."
                : loadsOnNextReply ? status.supportsModelLoad
                  ? selected?.supportsVision ? "The vision projector loads with the first image." : "Sending a message also loads the model."
                  : "The model loads on the next reply."
                : "Changing context length or advanced loading options reloads a loaded model on the next reply."}
          </p>}
          {selected?.format === "gguf" && <TokenField key={`context-${activeThread.id}-${selected.id}`}
            inputRef={contextSetting}
            label="Context length (tokens)" value={tokenLimits.contextSize} min={tokenLimits.contextMinimum}
            max={tokenLimits.contextMaximum} disabled={busy}
            help={(selected.maxContextSize ? `Model limit ${tokenLimits.contextMaximum.toLocaleString()} tokens. ` : "") +
              "Larger contexts use more memory."}
            onChange={(contextSize) => studio.updateThread(activeThread.id, { contextSize })}
          />}
          {selected?.format === "gguf" && <Disclosure className="chat-advanced-settings" appearance="section" label="Advanced model loading">
            <div className="text-settings-grid">
              <label>Flash Attention
                <Select<NonNullable<GgufLoadOptions["flashAttention"]>> aria-label="Flash Attention" value={loadOptions.flashAttention ?? "auto"} disabled={busy}
                  options={[{ value: "auto", label: "Auto" }, { value: "on", label: "On" }, { value: "off", label: "Off" }]}
                  onChange={(flashAttention) => updateLoadOptions({ flashAttention })} />
              </label>
              <SamplingNumberField key={`prompt-batch-${activeThread.id}`}
                field={{ label: "Prompt batch size", min: 1, max: tokenLimits.contextSize, step: 1, placeholder: "Runtime default" }}
                value={loadOptions.promptBatch} disabled={busy} onChange={(promptBatch) => updateLoadOptions({ promptBatch })} />
              <SamplingNumberField key={`micro-batch-${activeThread.id}`}
                field={{ label: "Microbatch size", min: 1, max: loadOptions.promptBatch ?? Math.min(2048, tokenLimits.contextSize), step: 1, placeholder: "Runtime default" }}
                value={loadOptions.microBatch} disabled={busy} onChange={(microBatch) => updateLoadOptions({ microBatch })} />
              {([{ key: "keyCacheType", label: "KV key precision" }, { key: "valueCacheType", label: "KV value precision" }] as const)
                .map(({ key, label }) => <label key={key}>{label}
                  <Select aria-label={label} value={loadOptions[key] ?? ""} disabled={busy}
                    options={[{ value: "", label: "Runtime default" }, ...KV_CACHE_TYPES.map((type) => ({ value: type, label: type }))]}
                    onChange={(value) => updateLoadOptions({ [key]: value || undefined })} />
                </label>)}
              <Button variant="ghost" className="text-compute-link" disabled={busy}
                onClick={() => studio.updateThread(activeThread.id, { loadOptions: undefined })}>Reset model loading</Button>
            </div>
          </Disclosure>}
          <div className="field">
            <div className="text-system-prompt-header">
              <label htmlFor={fieldPrefix + "system-prompt"}>System prompt</label>
              <Button variant="ghost" className="ui-button--sm" disabled={busy} onClick={onOpenPersonas}>
                Manage personas
              </Button>
            </div>
            <Textarea id={fieldPrefix + "system-prompt"} rows={3} maxLength={10_000} placeholder="Optional instructions for the model" value={activeThread.systemPrompt} disabled={busy} onChange={(event) => studio.updateThread(activeThread.id, { systemPrompt: event.target.value })} />
          </div>
          <ChatPresets presets={studio.chatPresets ?? []} disabled={busy}
            onApply={(id) => studio.applyChatPreset(activeThread.id, id)}
            onSave={(name, id) => studio.saveChatPreset(activeThread.id, name, id)} onDelete={studio.deleteChatPreset} />
          <NumberField key={`output-${activeThread.id}-${selectedModel}`}
            label="Maximum output (tokens)"
            value={tokenLimits.maxNewTokens > 0 ? tokenLimits.maxNewTokens : undefined}
            min={1} max={tokenLimits.outputMaximum} integer optional placeholder="Auto (model default)"
            disabled={busy} onChange={(next) => studio.updateThread(activeThread.id, { maxNewTokens: next ?? 0 })}
            help={selected?.format === "gguf" ? "Leave blank for model default. The prompt and response share the context window." : "Leave blank to let the model decide when to finish."}
          />
          <SamplingRangeField key={activeThread.id + "-temperature"} label="Temperature" value={activeThread.temperature}
            help="Lower for focused answers, higher for variety." min={0} max={2} disabled={busy}
            onChange={(temperature) => studio.updateThread(activeThread.id, { temperature })} />
          <SamplingRangeField key={activeThread.id + "-top-p"} label="Top P" value={activeThread.topP}
            help="Limits the range of words the model considers." min={0.01} max={1} disabled={busy}
            onChange={(topP) => studio.updateThread(activeThread.id, { topP })} />
          <Disclosure className="chat-advanced-settings" appearance="section" label="Advanced sampling">
            <div className="text-settings-grid">
              {samplerNumberFields.map((field) => <SamplingNumberField key={`${activeThread.id}-${field.key}`}
                field={field} value={activeThread.sampling?.[field.key]} disabled={busy}
                onChange={(value) => updateSampling({ [field.key]: value })} />)}
              <label>Stop sequences
                <Textarea rows={2} maxLength={8192} placeholder="One sequence per line" value={activeThread.sampling?.stopText ?? ""}
                  disabled={busy} onChange={(event) => updateSampling({ stopText: event.target.value })} />
              </label>
              <Button variant="ghost" className="text-compute-link" disabled={busy} onClick={() => studio.updateThread(activeThread.id, {
                temperature: 0.7, topP: 0.9, maxNewTokens: 0, sampling: undefined,
              })}>Reset sampling</Button>
            </div>
          </Disclosure>
          <Disclosure className="chat-advanced-settings" appearance="section" label="Structured output (JSON Schema)">
            <div className="text-settings-grid">
              <div className="field">
                <label htmlFor={fieldPrefix + "json-schema"}>JSON Schema (GGUF strict grammar)</label>
                <Textarea
                  id={fieldPrefix + "json-schema"}
                  rows={4}
                  maxLength={16_000}
                  placeholder={'{\n  "type": "object",\n  "properties": { "summary": { "type": "string" } },\n  "required": ["summary"]\n}'}
                  value={activeThread.jsonSchemaText ?? ""}
                  disabled={busy}
                  onChange={(event) => studio.updateThread(activeThread.id, { jsonSchemaText: event.target.value || undefined })}
                />
              </div>
              {activeThread.jsonSchemaText ? (
                <Button variant="ghost" className="text-compute-link" disabled={busy}
                  onClick={() => studio.updateThread(activeThread.id, { jsonSchemaText: undefined })}>
                  Clear JSON Schema
                </Button>
              ) : null}
            </div>
          </Disclosure>
          {selected && <div className="chat-model-defaults">
            <Button variant="secondary" disabled={busy} onClick={() => {
              studio.saveModelDefaults(activeThread.id, selected.id);
              notify(`Saved defaults for ${selected.name}.`);
            }}>Save model defaults</Button>
            {studio.modelDefaults?.[selected.id] && <Button variant="ghost" className="text-compute-link" disabled={busy}
              onClick={() => studio.clearModelDefaults(selected.id)}>Clear defaults</Button>}
          </div>}
        </div>
      </div>}
      {panel === "image" && <div className="text-inspector-body">
        {!selected?.supportsTools || !selected.supportsVision ? <p className="text-panel-description">Choose a chat model with vision and tool calling to create images here.</p> : <div className="text-settings-grid">
          <label>Image generation model
            <Select aria-label="Image generation model" value={activeThread.imageModel} disabled={busy || !canUseImageSetup}
              options={[
                { value: "auto", label: imageModels.length ? `Auto · ${imageModels[0].label}` : "Auto" },
                ...imageModels.map((model) => ({ value: model.id, label: model.label })),
                ...(activeThread.imageModel !== "auto" && activeThread.imageModel !== "off" && !imageModel
                  ? [{ value: activeThread.imageModel, label: "Model unavailable", disabled: true }] : []),
                { value: "off", label: "Off" },
              ]}
              onChange={(imageModel) => studio.updateThread(activeThread.id, { imageModel })} />
          </label>
          {!canUseImageSetup ? <Button variant="ghost" className="text-compute-link" onClick={onOpenCompute}>Open compute settings</Button>
            : !imageModels.length ? <Button variant="ghost" className="text-compute-link" onClick={openImageSetup}>Browse image models</Button>
            : imageModel && imageSettings ? <>
              <ImageCanvasFields key={imageModel.id} model={imageModel.id} modelStatus={imageModel} settings={imageSettings} errors={imageErrors}
                disabled={busy} idPrefix={fieldPrefix + "image-"} onChange={updateImageSettings} />
              <ImageBatchField model={imageModel.id} value={imageSettings.batchSize} disabled={busy} id={fieldPrefix + "image-batch-size"}
                onChange={(batchSize) => updateImageSettings({ batchSize })} />
              <ImageSamplingFields model={imageModel.id} settings={imageSettings} errors={imageErrors}
                disabled={busy} idPrefix={fieldPrefix + "image-"} onChange={updateImageSettings} />
              <Disclosure className="chat-advanced-settings" appearance="section" label="Image style">
                <div className="text-settings-grid">
                  <div className="field">
                    <label htmlFor={fieldPrefix + "image-prompt-suffix"}>Image prompt additions</label>
                    <Textarea id={fieldPrefix + "image-prompt-suffix"} rows={3} maxLength={MAX_IMAGE_PROMPT_SUFFIX} value={imageSettings.promptSuffix} disabled={busy}
                      onChange={(event) => updateImageSettings({ promptSuffix: event.currentTarget.value })} />
                  </div>
                  <ImageStyleFields value={imageSettings.promptSuffix} disabled={busy} maxLength={MAX_IMAGE_PROMPT_SUFFIX}
                    onChange={(promptSuffix) => updateImageSettings({ promptSuffix })} />
                </div>
              </Disclosure>
              {supportsImageLoras(imageModel.id) && <ImageLoraFields key={`loras-${imageModel.id}`} loras={imageSettings.loras ?? []}
                error={imageErrors?.loras} disabled={busy} onChange={(loras) => updateImageSettings({ loras })} />}
              {maxReferenceImages(imageModel.id) > 0 && <ChatImageReferenceFields key={`refs-${imageModel.id}`} settings={imageSettings}
                limit={maxReferenceImages(imageModel.id)} disabled={busy} onChange={updateImageSettings} />}
            </> : null}
        </div>}
      </div>}
    </aside>
  );
}
