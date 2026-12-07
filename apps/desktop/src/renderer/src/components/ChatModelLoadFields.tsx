import { useId, useRef, useState, type Ref } from "react";
import type { DeckSlotId } from "../lib/api";
import { chatTokenLimits, ggufLoadOptions, ggufLoadSettingsIssue, KV_CACHE_TYPES, kvValueNeedsFlashAttention, MAX_GPU_LAYERS,
  type ChatModelLoadSettings, type GgufLoadOptions, type TextModel } from "../lib/textThreads";
import { Button, Select } from "./ui/controls";
import { Disclosure } from "./ui/Disclosure";
import { NumberField } from "./ui/NumberField";
import { Slider } from "./ui/Slider";
import { ChatModelMemoryEstimate } from "./ChatModelMemoryEstimate";

const CONTEXT_PRESETS = [
  { tokens: 4096, label: "4K" },
  { tokens: 8192, label: "8K" },
  { tokens: 16384, label: "16K" },
  { tokens: 32768, label: "32K" },
  { tokens: 65536, label: "64K" },
] as const;

const TTL_OPTIONS = [
  { value: "0", label: "Never" },
  { value: "300", label: "5 min" },
  { value: "900", label: "15 min" },
  { value: "1800", label: "30 min" },
  { value: "3600", label: "60 min" },
] as const;

export function ChatModelLoadFields({ model, settings, onChange, disabled, cpuOnly, estimateEnabled,
  invalidNumbers, onNumberValidityChange, contextInput, slotId, residencyKey, showLoadImpact,
  idleTtlSeconds, onIdleTtlChange, idleTtlBusy }: {
  model: TextModel;
  settings: ChatModelLoadSettings;
  onChange: (settings: ChatModelLoadSettings) => void;
  disabled: boolean;
  cpuOnly: boolean;
  estimateEnabled: boolean;
  invalidNumbers: boolean;
  onNumberValidityChange: (id: string, valid: boolean) => void;
  contextInput?: Ref<HTMLInputElement>;
  slotId?: DeckSlotId;
  residencyKey?: string;
  showLoadImpact: boolean;
  idleTtlSeconds?: number;
  onIdleTtlChange?: (seconds: number) => void;
  idleTtlBusy?: boolean;
}) {
  const layersId = useId();
  const contextSliderId = useId();
  const cacheHelpId = useId();
  const offloadTrigger = useRef<HTMLButtonElement>(null);
  const limits = chatTokenLimits({ ...settings, maxNewTokens: 0 }, model);
  const options = ggufLoadOptions(settings.loadOptions, limits.contextSize);
  const needsFlash = kvValueNeedsFlashAttention(options.valueCacheType);
  const flashOff = options.flashAttention === "off";
  const [advancedOpen, setAdvancedOpen] = useState(() => !!ggufLoadSettingsIssue(options));
  const [batchRevision, setBatchRevision] = useState(0);
  const layers = model.blockCount === undefined ? MAX_GPU_LAYERS : Math.min(model.blockCount + 1, MAX_GPU_LAYERS);
  const initialCustomLayers = model.blockCount === undefined ? 1 : Math.max(1, Math.floor(layers / 2));
  const setOptions = (patch: Partial<GgufLoadOptions>) =>
    onChange({ ...settings, loadOptions: ggufLoadOptions({ ...options, ...patch }, limits.contextSize) });
  const setContext = (contextSize?: number) => {
    if (contextSize === undefined) return;
    onChange({ ...settings, contextSize, loadOptions: ggufLoadOptions(options, contextSize) });
  };
  const selectedLayers = options.gpuLayers;
  const customLayers = typeof selectedLayers === "number" ? Math.min(selectedLayers, layers) : initialCustomLayers;
  const setLayers = (gpuLayers?: number) => { if (gpuLayers !== undefined) setOptions({ gpuLayers }); };
  const layerRangeMessage = `Use a whole number from 1 to ${layers}.`;
  const microBatchMaximum = options.promptBatch ?? Math.min(2048, limits.contextSize);
  const batchRangeMessage = (max: number) => `Use a whole number from 1 to ${max.toLocaleString()}, or leave blank for the runtime default.`;
  const offload = selectedLayers === 0 ? "cpu" : selectedLayers === MAX_GPU_LAYERS ? "all"
    : typeof selectedLayers === "number" ? "custom" : "auto";
  const presets = CONTEXT_PRESETS.filter(({ tokens }) => tokens >= limits.contextMinimum && tokens <= limits.contextMaximum);

  return <div className="text-settings-grid">
    <div className="chat-model-context-field">
      <NumberField label="Context length (tokens)" value={limits.contextSize} min={limits.contextMinimum}
        max={limits.contextMaximum} integer disabled={disabled} inputRef={contextInput} onValidityChange={onNumberValidityChange}
        help={model.maxContextSize ? `Model supports up to ${limits.contextMaximum.toLocaleString()} tokens.` : "Larger contexts use more memory."}
        invalidHelp={`Use a whole number from ${limits.contextMinimum.toLocaleString()} to ${limits.contextMaximum.toLocaleString()}.`}
        onChange={setContext} />
      {limits.contextMaximum > limits.contextMinimum && (
        <Slider
          id={contextSliderId}
          aria-label="Context length slider"
          value={Math.min(limits.contextMaximum, Math.max(limits.contextMinimum, limits.contextSize))}
          min={limits.contextMinimum}
          max={limits.contextMaximum}
          step={limits.contextMaximum - limits.contextMinimum >= 4096 ? 1024 : 256}
          disabled={disabled}
          aria-valuetext={`${limits.contextSize.toLocaleString()} tokens`}
          onChange={setContext}
        />
      )}
      {presets.length > 0 && <div className="chat-model-presets" role="group" aria-label="Context length presets">
        {presets.map(({ tokens, label }) => (
          <button
            key={tokens}
            type="button"
            className="chat-model-preset-chip"
            aria-pressed={limits.contextSize === tokens}
            disabled={disabled}
            onClick={() => setContext(tokens)}
          >
            {label}
          </button>
        ))}
      </div>}
    </div>
    <label>GPU offload
      <Select ref={offloadTrigger} aria-label="GPU offload" value={cpuOnly && selectedLayers === undefined ? "cpu" : offload} disabled={disabled}
        options={[{ value: "auto", label: "Automatic fit" }, { value: "all", label: "All layers" },
          { value: "custom", label: "Custom layer count" }, { value: "cpu", label: "CPU only" }]}
        onChange={(mode) => setOptions({ gpuLayers: mode === "auto" ? undefined : mode === "all" ? MAX_GPU_LAYERS
          : mode === "cpu" ? 0 : initialCustomLayers })} />
      {cpuOnly && selectedLayers === undefined && <small className="text-setting-help">Default is CPU (from Preferences). Pick Automatic fit or All layers above to load on GPU.</small>}
    </label>
    {offload === "custom" && (model.blockCount && layers > 1 ? <div className="text-range-field">
      <label htmlFor={layersId}>GPU layer allocation</label>
      <div className="text-range-control chat-model-layer-control">
        <Slider id={layersId} value={customLayers} min={1} max={layers} step={1} disabled={disabled}
          aria-valuetext={`${customLayers} of ${layers} layers`} aria-describedby={layersId + "-help"}
          onChange={setLayers} />
        <NumberField label="Layers on GPU" value={customLayers} min={1} max={layers} integer hideLabel disabled={disabled}
          invalidHelp={layerRangeMessage} onChange={setLayers} onValidityChange={onNumberValidityChange} />
      </div>
      <small id={layersId + "-help"} className="text-setting-help">
        Up to {layers} layers. Remaining layers use CPU.
      </small>
    </div> : <NumberField label="Layers on GPU" value={customLayers} min={1} max={layers} integer disabled={disabled}
      help="Remaining layers use CPU." invalidHelp={layerRangeMessage} onChange={setLayers} onValidityChange={onNumberValidityChange} />)}
    {estimateEnabled && <ChatModelMemoryEstimate settings={settings} cpuOnly={cpuOnly && selectedLayers === undefined} slotId={slotId}
      residencyKey={residencyKey} paused={invalidNumbers} showLoadImpact={showLoadImpact}
      onChooseLayers={disabled ? undefined : (count) => { offloadTrigger.current?.focus(); setLayers(count); }} />}
    <Disclosure className="chat-advanced-settings chat-model-advanced" appearance="section" label="Advanced model loading"
      open={advancedOpen} onOpenChange={setAdvancedOpen}>
      <div className="text-settings-grid">
        {onIdleTtlChange !== undefined && <label>Idle auto-unload (TTL)
          <Select aria-label="Idle auto-unload timeout"
            value={String(Math.round(idleTtlSeconds ?? 0))}
            disabled={disabled || Boolean(idleTtlBusy)}
            options={TTL_OPTIONS}
            onChange={(value) => onIdleTtlChange(Number(value))} />
          <small className="text-setting-help">Automatically eject idle models to free GPU memory.</small>
        </label>}
        <label>Flash Attention
          <Select<NonNullable<GgufLoadOptions["flashAttention"]>> aria-label="Flash Attention"
            value={options.flashAttention ?? "auto"} disabled={disabled}
            aria-describedby={needsFlash ? cacheHelpId : undefined}
            aria-invalid={needsFlash && flashOff || undefined}
            options={[{ value: "auto", label: "Auto" }, { value: "on", label: "On" },
              { value: "off", label: "Off", disabled: needsFlash && !flashOff }]}
            onChange={(flashAttention) => setOptions({ flashAttention })} />
          {needsFlash && <small id={cacheHelpId} className="text-setting-help">Quantized KV values require Flash Attention.</small>}
        </label>
        <NumberField key={`prompt-${batchRevision}`} label="Prompt batch size" value={options.promptBatch} min={1} max={limits.contextSize}
          integer optional disabled={disabled} placeholder="Runtime default" invalidHelp={batchRangeMessage(limits.contextSize)}
          onValidityChange={onNumberValidityChange}
          onChange={(promptBatch) => setOptions({ promptBatch })} />
        <NumberField key={`micro-${batchRevision}`} label="Microbatch size" value={options.microBatch} min={1}
          max={microBatchMaximum} integer optional disabled={disabled} invalidHelp={batchRangeMessage(microBatchMaximum)}
          placeholder="Runtime default" onChange={(microBatch) => setOptions({ microBatch })} onValidityChange={onNumberValidityChange} />
        <label>KV cache placement
          <Select aria-label="KV cache placement" value={(cpuOnly && selectedLayers === undefined) || offload === "cpu" || options.offloadKvCache === false ? "ram" : "gpu"}
            disabled={disabled || (cpuOnly && selectedLayers === undefined) || offload === "cpu"}
            options={[{ value: "gpu", label: "GPU where possible" }, { value: "ram", label: "System RAM" }]}
            onChange={(placement) => setOptions({ offloadKvCache: placement === "ram" ? false : undefined })} />
          <small className="text-setting-help">System RAM can free GPU memory for model weights. Replies may be slower.</small>
        </label>
        {([{ key: "keyCacheType", label: "KV key precision" }, { key: "valueCacheType", label: "KV value precision" }] as const)
          .map(({ key, label }) => <label key={key}>{label}
            <Select aria-label={label} value={options[key] ?? ""} disabled={disabled}
              aria-invalid={key === "valueCacheType" && needsFlash && flashOff || undefined}
              aria-describedby={key === "valueCacheType" && flashOff && !needsFlash ? cacheHelpId : undefined}
              options={[{ value: "", label: "Runtime default" }, ...KV_CACHE_TYPES.map((type) => ({
                value: type, label: type,
                disabled: key === "valueCacheType" && flashOff && type !== options[key] && kvValueNeedsFlashAttention(type),
              }))]}
              onChange={(value) => setOptions({ [key]: value || undefined })} />
            {key === "valueCacheType" && flashOff && !needsFlash
              && <small id={cacheHelpId} className="text-setting-help">Choose Flash Attention Auto or On to use quantized KV values.</small>}
          </label>)}
        <Button variant="ghost" className="text-compute-link" disabled={disabled} onClick={() => {
          setBatchRevision((revision) => revision + 1);
          onChange({ ...settings, loadOptions: undefined });
        }}>Reset loading options</Button>
      </div>
    </Disclosure>
  </div>;
}
