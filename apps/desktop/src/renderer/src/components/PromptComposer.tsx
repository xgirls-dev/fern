import { ComposerModelMenu, type ComposerModel } from "./ComposerModelMenu";
import { CircleNotchIcon as LoaderCircle } from "@phosphor-icons/react/dist/csr/CircleNotch";
import { DiceFiveIcon as Dices } from "@phosphor-icons/react/dist/csr/DiceFive";
import { ImagesSquareIcon as ImagePlus } from "@phosphor-icons/react/dist/csr/ImagesSquare";
import { ImageBrokenIcon } from "@phosphor-icons/react/dist/csr/ImageBroken";
import { MagicWandIcon as MagicWand } from "@phosphor-icons/react/dist/csr/MagicWand";
import { PencilSimpleIcon as Pencil } from "@phosphor-icons/react/dist/csr/PencilSimple";
import { SlidersHorizontalIcon as SlidersHorizontal } from "@phosphor-icons/react/dist/csr/SlidersHorizontal";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { ArrowLeftIcon as ArrowLeft } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { ArrowRightIcon as ArrowRight } from "@phosphor-icons/react/dist/csr/ArrowRight";
import { useEffect, useRef, useState } from "react";
import { enhanceImagePrompt } from "../lib/api";
import { normalizeQwenDimension } from "../lib/imageDimensions";
import { fixedImagePreset, isKleinLoraModel, maxReferenceImages } from "../lib/imageModels";
import { isComposingKey } from "../lib/keyboard";
import { notify } from "../lib/notifications";
import { readReference, type ReferenceAttachment } from "../lib/reference";
import type { StudioSettings } from "../lib/types";
import {
  ComposerActionButton,
  ComposerClearButton,
  ComposerDivider,
  ComposerEditor,
  ComposerExpandButton,
  ComposerQuickMenu,
  ComposerSpecPill,
  ComposerSurface,
  ComposerToolbar,
  togglePromptModifier,
  type QuickModifierGroup,
} from "./ui/Composer";
import { Button, IconButton, Input, Textarea } from "./ui/controls";
import { Popover } from "./ui/Popover";
import { TooltipIconButton, TooltipScope } from "./ui/Tooltip";

const IMAGE_MODIFIER_GROUPS: readonly QuickModifierGroup[] = [
  {
    label: "Lighting",
    items: [
      { label: "Natural daylight", value: "soft natural daylight" },
      { label: "Golden hour", value: "warm golden hour light" },
      { label: "Studio softbox", value: "clean studio softbox lighting" },
      { label: "Chiaroscuro", value: "dramatic chiaroscuro lighting" },
    ],
  },
  {
    label: "Camera",
    items: [
      { label: "35mm film", value: "shot on 35mm film" },
      { label: "Shallow DoF", value: "shallow depth of field" },
      { label: "Wide angle", value: "wide-angle composition" },
      { label: "Macro detail", value: "crisp macro detail" },
    ],
  },
  {
    label: "Style",
    items: [
      { label: "Editorial photo", value: "editorial photography" },
      { label: "Product studio", value: "minimalist studio product shot" },
      { label: "Isometric 3D", value: "clean isometric 3D render" },
      { label: "Architectural", value: "architectural visualization" },
    ],
  },
];

interface PromptComposerProps {
  onReferenceBusy: (busy: boolean) => void;
  settings: StudioSettings;
  installedModels?: ComposerModel[];
  hasTextModel?: boolean;
  hasLoadedTextModel?: boolean;
  loadedTextModelName?: string;
  onOpenModelLoader?: () => void;
  referenceImages: ReferenceAttachment[];
  restoringReferences: boolean;
  running: boolean;
  busyElsewhere: boolean;
  submitting: boolean;
  checkingPreviousRender: boolean;
  ready: boolean;
  inspectorOpen: boolean;
  onSettingsChange: (patch: Partial<StudioSettings>) => void;
  onReferencesChange: (references: ReferenceAttachment[]) => void | Promise<void>;
  onToggleInspector: () => void;
  onGenerate: () => void;
  onManageModels: () => void;
}

const DEFAULT_ENHANCER_HINT =
  "Rewrite the user's image prompt into a vivid, detailed visual prompt for an AI image generator. Preserve subject and intent, adding lighting, composition, texture, color palette, and style details. Return only the prompt.";

export function PromptComposer({
  onReferenceBusy,
  settings,
  installedModels,
  hasTextModel = false,
  hasLoadedTextModel = false,
  loadedTextModelName,
  onOpenModelLoader,
  referenceImages,
  restoringReferences,
  running,
  busyElsewhere,
  submitting,
  checkingPreviousRender,
  ready,
  inspectorOpen,
  onSettingsChange,
  onReferencesChange,
  onToggleInspector,
  onGenerate,
  onManageModels,
}: PromptComposerProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const replacementSlot = useRef<number | null>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const enhancerPromptInput = useRef<HTMLTextAreaElement>(null);
  const preSpecialSettings = useRef<Pick<StudioSettings, "width" | "height" | "steps" | "guidance" | "batchSize" | "device"> | null>(null);
  const [seedDraft, setSeedDraft] = useState(String(settings.seed));
  const [seedPopoverOpen, setSeedPopoverOpen] = useState(false);
  const [enhancerPopoverOpen, setEnhancerPopoverOpen] = useState(false);
  const [modifiersOpen, setModifiersOpen] = useState(false);
  const composerSurface = useRef<HTMLElement>(null);
  const composerToolbar = useRef<HTMLDivElement>(null);
  const seedInput = useRef<HTMLInputElement>(null);
  const hasReferences = referenceImages.length > 0;
  const hasCustomEnhancerPrompt = Boolean(settings.enhancerSystemPrompt?.trim());
  const generateModifier = window.studio.platform === "darwin" ? "Cmd" : "Ctrl";
  const submitStatus = running ? "Generation in progress"
    : checkingPreviousRender ? "Checking previous render"
    : submitting ? "Starting generation"
    : null;
  const maxReferences = maxReferenceImages(settings.model);
  const referencesInvalid = referenceImages.length > maxReferences;
  const missingReference = referenceImages.some(({ dataUrl }) => !dataUrl);
  useEffect(() => setSeedDraft(String(settings.seed)), [settings.seed]);
  const [loadingReference, setLoadingReference] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [referenceError, setReferenceError] = useState("");

  const handleEnhancePrompt = async () => {
    const trimmed = settings.prompt.trim();
    if (!trimmed || enhancing || running || submitting) return;
    if (!hasTextModel) {
      notify("Download a text model in Models to use Enhance prompt.", "error");
      return;
    }
    setEnhancing(true);
    try {
      const result = await enhanceImagePrompt(trimmed, settings.enhancerSystemPrompt);
      if (result.prompt && result.prompt !== trimmed) {
        onSettingsChange({ prompt: result.prompt });
        const modelLabel = result.modelName ? ` with ${result.modelName}` : " with local model";
        notify(result.source === "llm" ? `Prompt enhanced${modelLabel}.` : "Prompt enhanced.");
        promptInput.current?.focus({ preventScroll: true });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not enhance prompt.";
      const needsModelLoad = /no text model is loaded|load a text model/i.test(message);
      notify(
        message,
        "error",
        needsModelLoad && onOpenModelLoader ? { label: "Load model", run: onOpenModelLoader } : undefined,
      );
    } finally {
      setEnhancing(false);
    }
  };

  const canSubmit =
    ready &&
    Boolean(settings.prompt.trim()) &&
    !running &&
    !submitting &&
    !busyElsewhere &&
    !referencesInvalid &&
    !missingReference &&
    !loadingReference;

  const promptLong =
    settings.prompt.length >= 90 || settings.prompt.split("\n").length >= 3;

  const openReferencePicker = (index: number | null = null) => {
    if (!fileInput.current) return;
    replacementSlot.current = index;
    fileInput.current.multiple = index === null && maxReferences > 1;
    fileInput.current.click();
  };

  const loadReferences = async (files: File[], replacement: number | null = null) => {
    if (!files.length || !maxReferences || loadingReference || restoringReferences) return;
    setReferenceError("");
    if (replacement === null && files.length + referenceImages.length > maxReferences) {
      setReferenceError(`This model accepts up to ${maxReferences} reference image${maxReferences === 1 ? "" : "s"}. Remove an attachment before adding more.`);
      return;
    }
    setLoadingReference(true);
    onReferenceBusy(true);
    try {
      const added = await Promise.all((replacement === null ? files : files.slice(0, 1)).map(async (file) => ({ dataUrl: await readReference(file), label: file.name })));
      await onReferencesChange(replacement === null ? [...referenceImages, ...added] :
        referenceImages.map((reference, index) => index === replacement ? added[0] : reference));
    } catch (error) {
      setReferenceError(
        error instanceof Error ? error.message : "Could not read that image.",
      );
    } finally {
      setLoadingReference(false);
      onReferenceBusy(false);
    }
  };

  return (
    <TooltipScope><div className="composer-dock">
      <ComposerSurface
        surfaceRef={composerSurface}
        variant="dock"
        className={`prompt-composer${dragging ? " is-dragging" : ""}`}
        dropActive={dragging}
        dropLabel={maxReferences > 1 ? `Drop up to ${maxReferences} reference images` : "Drop reference image"}
        aria-label="Create an image"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) onGenerate();
        }}
        onDragOver={(event) => {
          if (restoringReferences || !maxReferences || !event.dataTransfer.types.includes("Files"))
            return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void loadReferences(Array.from(event.dataTransfer.files));
        }}
        onPaste={(event) => {
          if (maxReferences && event.clipboardData.files.length) {
            event.preventDefault();
            void loadReferences(Array.from(event.clipboardData.files));
          }
        }}
      >
        {referenceImages.length ? <div className="composer-references" aria-label="Reference images">
          {referenceImages.map((reference, index) => <div className={`composer-reference${reference.dataUrl ? "" : " is-unavailable"}`} key={`${index}-${reference.label}`}>
            {reference.dataUrl ? <img
              src={reference.dataUrl}
              alt={`Reference ${index + 1}`}
              width={40}
              height={40}
            /> : <div className="composer-missing-reference" aria-hidden="true"><ImageBrokenIcon size={20} /></div>}
            <span>
              <strong>Image {index + 1}{reference.dataUrl ? "" : " unavailable"}</strong>
              <small title={reference.label}>{reference.label}</small>
            </span>
            {!reference.dataUrl && maxReferences > 0 ? <TooltipIconButton
              aria-label={`Replace reference ${index + 1}`}
              tooltip="Replace reference"
              disabled={loadingReference || restoringReferences}
              onClick={() => openReferencePicker(index)}
            ><ImagePlus size={16} aria-hidden="true" /></TooltipIconButton> : null}
            {reference.dataUrl && referenceImages.length > 1 ? <div className="composer-reference-order">
              <TooltipIconButton disabled={index === 0 || loadingReference} aria-label={`Move reference ${index + 1} earlier`} tooltip="Move earlier" onClick={() => { const next = [...referenceImages]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; onReferencesChange(next); }}><ArrowLeft size={14} aria-hidden="true" /></TooltipIconButton>
              <TooltipIconButton disabled={index === referenceImages.length - 1 || loadingReference} aria-label={`Move reference ${index + 1} later`} tooltip="Move later" onClick={() => { const next = [...referenceImages]; [next[index + 1], next[index]] = [next[index], next[index + 1]]; onReferencesChange(next); }}><ArrowRight size={14} aria-hidden="true" /></TooltipIconButton>
            </div> : null}
            <TooltipIconButton
              aria-label={`Remove reference ${index + 1}`}
              tooltip="Remove reference"
              disabled={loadingReference}
              onClick={() => onReferencesChange(referenceImages.filter((_, itemIndex) => index !== itemIndex))}
            >
              <X size={14} aria-hidden="true" />
            </TooltipIconButton>
          </div>)}
          {maxReferences > 0 ? <p className="composer-reference-hint">{referenceImages.length} of {maxReferences} reference images. {maxReferences > 1 ? "Use Image 1, Image 2, and so on in your prompt." : ""}</p> : null}
        </div> : null}
        <label className="sr-only" htmlFor="prompt">
          Image prompt
        </label>
        <ComposerEditor
          ref={promptInput}
          className="prompt-textarea"
          id="prompt"
          name="prompt"
          rows={1}
          value={settings.prompt}
          required
          autoComplete="off"
          spellCheck={true}
          placeholder={
            hasReferences
              ? referenceImages.length > 1 ? "Describe how to combine or edit these images…" : "Describe how you want to change this image…"
              : "Describe an image…"
          }
          onChange={(event) => onSettingsChange({ prompt: event.target.value })}
          onKeyDown={(event) => {
            if (isComposingKey(event.nativeEvent)) return;
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && canSubmit) {
              event.preventDefault();
              onGenerate();
            }
          }}
        />
        {loadingReference ? <p className="ui-composer-metric" role="status">Loading reference…</p> : null}
        <ComposerToolbar
          ref={composerToolbar}
          className="composer-toolbar"
          left={
            <div className="composer-options">
              {maxReferences ? (
                <>
                  <input
                    ref={fileInput}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    multiple={maxReferences > 1}
                    hidden
                    aria-label="Reference image file"
                    onChange={(event) => {
                      const index = replacementSlot.current;
                      replacementSlot.current = null;
                      void loadReferences(Array.from(event.target.files ?? []), index);
                      event.target.value = "";
                      event.target.multiple = maxReferences > 1;
                    }}
                  />
                  <TooltipIconButton
                    className="composer-tool"
                    tooltip={`Add reference images (${referenceImages.length}/${maxReferences})`}
                    aria-label="Add reference image"
                    disabled={loadingReference || restoringReferences || referenceImages.length >= maxReferences}
                    onClick={() => openReferencePicker()}
                  >
                    <ImagePlus size={16} aria-hidden="true" />
                  </TooltipIconButton>
                </>
              ) : null}
              <TooltipIconButton
                className="composer-tool"
                onClick={onToggleInspector}
                aria-expanded={inspectorOpen}
                aria-controls="generation-inspector"
                tooltip="Image settings"
                aria-label="Image settings"
              >
                <SlidersHorizontal size={16} aria-hidden="true" />
              </TooltipIconButton>
              <div className="seed-popover-anchor ui-composer-tool-wrap">
                <Popover label="Seed settings" className="seed-popover" side="top" anchor={composerSurface}
                  open={seedPopoverOpen} onOpenChange={(open) => { setSeedPopoverOpen(open); if (open) { setModifiersOpen(false); setEnhancerPopoverOpen(false); } }} initialFocus={seedInput}
                  triggerTooltip={settings.seedLocked ? `Fixed seed · ${settings.seed}` : "Seed settings"}
                  trigger={<IconButton className="composer-settings" aria-label="Seed settings" data-active={settings.seedLocked || undefined}>
                    <Dices size={16} aria-hidden="true" />
                  </IconButton>}
                >
                  <Button
                    variant="secondary"
                    className="seed-mode"
                    aria-pressed={settings.seedLocked}
                    onClick={() =>
                      onSettingsChange({ seedLocked: !settings.seedLocked })
                    }
                  >
                    {settings.seedLocked ? "Fixed seed" : "Random seed"}
                  </Button>
                  <label className="seed-popover-input">
                    <span>Seed</span>
                    <Input
                      ref={seedInput}
                      className="seed-input"
                      aria-label="Seed"
                      inputMode="numeric"
                      type="text"
                      value={seedDraft}
                      onChange={(event) => {
                        const value = event.target.value;
                        setSeedDraft(value);
                        if (
                          /^\d+$/.test(value) &&
                          Number.isSafeInteger(Number(value))
                        )
                          onSettingsChange({
                            seed: Number(value),
                            seedLocked: true,
                          });
                      }}
                      onBlur={() => setSeedDraft(String(settings.seed))}
                    />
                  </label>
                  <TooltipIconButton
                    tooltip="Randomize seed"
                    aria-label="Randomize seed"
                    onClick={() =>
                      onSettingsChange({
                        seed: Math.floor(Math.random() * 1_000_000_000),
                        seedLocked: true,
                      })
                    }
                  >
                    <Dices size={16} aria-hidden="true" />
                  </TooltipIconButton>
                </Popover>
                {settings.seedLocked ? <span className="ui-composer-tool-dot" aria-hidden="true" /> : null}
              </div>
              <TooltipIconButton
                className="composer-tool"
                tooltip={
                  !hasTextModel
                    ? "Download a text model in Models to enhance prompts"
                    : enhancing
                      ? "Enhancing prompt…"
                      : hasLoadedTextModel
                        ? `Enhance prompt${loadedTextModelName ? ` with ${loadedTextModelName}` : ""}`
                        : "Enhance prompt (load a text model in the top bar first)"
                }
                aria-label="Enhance prompt"
                disabled={!hasTextModel || enhancing || running || submitting || !settings.prompt.trim()}
                onClick={() => void handleEnhancePrompt()}
              >
                {enhancing ? (
                  <LoaderCircle className="spinner" size={16} aria-hidden="true" />
                ) : (
                  <MagicWand size={16} aria-hidden="true" />
                )}
              </TooltipIconButton>
              <div className="ui-composer-tool-wrap">
                <Popover
                  label="Prompt enhancer system prompt"
                  className="enhancer-popover"
                  side="top"
                  anchor={composerSurface}
                  open={enhancerPopoverOpen}
                  onOpenChange={(open) => {
                    setEnhancerPopoverOpen(open);
                    if (open) {
                      setSeedPopoverOpen(false);
                      setModifiersOpen(false);
                    }
                  }}
                  initialFocus={enhancerPromptInput}
                  triggerTooltip={hasCustomEnhancerPrompt ? "Prompt enhancer system prompt (custom)" : "Prompt enhancer system prompt"}
                  trigger={
                    <IconButton
                      className="composer-tool"
                      aria-label="Prompt enhancer system prompt"
                      data-active={hasCustomEnhancerPrompt || undefined}
                    >
                      <Pencil size={15} aria-hidden="true" />
                    </IconButton>
                  }
                >
                  <div className="enhancer-popover-header">
                    <strong>Prompt enhancer instructions</strong>
                    <span>
                      System prompt sent to your loaded LLM{loadedTextModelName ? ` (${loadedTextModelName})` : ""} when enhancing image prompts.
                    </span>
                  </div>
                  <Textarea
                    ref={enhancerPromptInput}
                    className="enhancer-popover-textarea"
                    aria-label="Prompt enhancer system prompt"
                    placeholder={DEFAULT_ENHANCER_HINT}
                    maxLength={4000}
                    value={settings.enhancerSystemPrompt ?? ""}
                    onChange={(event) => onSettingsChange({ enhancerSystemPrompt: event.target.value })}
                  />
                  <div className="enhancer-popover-actions">
                    <Button
                      variant="ghost"
                      className="ui-button--sm"
                      disabled={!hasCustomEnhancerPrompt}
                      onClick={() => onSettingsChange({ enhancerSystemPrompt: "" })}
                    >
                      Reset to default
                    </Button>
                    {!hasLoadedTextModel && onOpenModelLoader ? (
                      <Button
                        variant="secondary"
                        className="ui-button--sm"
                        onClick={() => {
                          setEnhancerPopoverOpen(false);
                          onOpenModelLoader();
                        }}
                      >
                        Load model
                      </Button>
                    ) : (
                      <Button
                        variant="primary"
                        className="ui-button--sm"
                        disabled={!hasTextModel || enhancing || running || submitting || !settings.prompt.trim()}
                        onClick={() => {
                          setEnhancerPopoverOpen(false);
                          void handleEnhancePrompt();
                        }}
                      >
                        Enhance now
                      </Button>
                    )}
                  </div>
                </Popover>
                {hasCustomEnhancerPrompt ? <span className="ui-composer-tool-dot" aria-hidden="true" /> : null}
              </div>
              <ComposerQuickMenu
                label="Prompt modifiers"
                title="Prompt craft"
                subtitle="Click to toggle"
                groups={IMAGE_MODIFIER_GROUPS}
                currentValue={settings.prompt}
                disabled={running || submitting}
                anchor={composerSurface}
                open={modifiersOpen}
                onOpenChange={(open) => { setModifiersOpen(open); if (open) { setSeedPopoverOpen(false); setEnhancerPopoverOpen(false); } }}
                onToggle={(value) => {
                  onSettingsChange({ prompt: togglePromptModifier(settings.prompt, value) });
                  promptInput.current?.focus({ preventScroll: true });
                }}
              />
              <ComposerDivider />
              <ComposerSpecPill
                hideNarrow
                ariaLabel={`Canvas ${settings.width} by ${settings.height}, ${settings.steps} steps`}
                onClick={onToggleInspector}
              >
                {settings.width}×{settings.height} · {settings.steps}s{settings.batchSize > 1 ? ` · ×${settings.batchSize}` : ""}
              </ComposerSpecPill>
            </div>
          }
          right={
            <div className="composer-send-tools">
              <ComposerClearButton
                visible={Boolean(settings.prompt.trim()) && !running && !submitting}
                label="Clear prompt"
                onClear={() => {
                  onSettingsChange({ prompt: "" });
                  promptInput.current?.focus({ preventScroll: true });
                }}
              />
              <ComposerExpandButton visible={promptLong} />
              <ComposerModelMenu
                onManageModels={onManageModels}
                models={installedModels ?? []}
                loading={installedModels === undefined}
                value={settings.model ?? "9b"}
                disabled={running || submitting || busyElsewhere || loadingReference}
                onChange={(model) => {
                  if (isKleinLoraModel(model)) {
                    onSettingsChange({ model, guidance: 1, device: "AUTO" });
                    return;
                  }
                  const isCustom = model.startsWith("custom-");
                  const isSpecial = model === "qwen21-turbo" || model === "tame-pony-v25-sdxl" || model === "tame-pony-v25-sdxl-int8" || isCustom || Boolean(fixedImagePreset(model));
                  const currentIsSpecial = settings.model === "qwen21-turbo" || settings.model === "tame-pony-v25-sdxl" || settings.model === "tame-pony-v25-sdxl-int8" || settings.model?.startsWith("custom-") || Boolean(fixedImagePreset(settings.model));
                  if (isSpecial) {
                    if (!currentIsSpecial && preSpecialSettings.current === null) {
                      preSpecialSettings.current = {
                        width: settings.width,
                        height: settings.height,
                        steps: settings.steps,
                        guidance: settings.guidance,
                        batchSize: settings.batchSize,
                        device: settings.device,
                      };
                    }
                    if (model === "qwen21-turbo") {
                      onSettingsChange({
                        model,
                        width: normalizeQwenDimension(settings.width),
                        height: normalizeQwenDimension(settings.height),
                        steps: 8,
                        guidance: 1,
                        batchSize: 1,
                        device: "AUTO",
                      });
                    } else if (isCustom) {
                      const customModel = installedModels?.find((candidate) => candidate.id === model);
                      onSettingsChange({
                        model,
                        width: customModel?.defaultWidth ?? 1024,
                        height: customModel?.defaultHeight ?? 1024,
                        steps: customModel?.defaultSteps ?? 30,
                        guidance: customModel?.defaultGuidance ?? 7,
                        batchSize: 1,
                        device: "AUTO",
                      });
                    } else {
                      const selectedModel = installedModels?.find((candidate) => candidate.id === model);
                      onSettingsChange({
                        model,
                        width: selectedModel?.defaultWidth ?? 1024,
                        height: selectedModel?.defaultHeight ?? 1024,
                        steps: selectedModel?.defaultSteps ?? 30,
                        guidance: selectedModel?.defaultGuidance ?? 7,
                        batchSize: 1,
                        device: "AUTO",
                      });
                    }
                    return;
                  }
                  const restore = currentIsSpecial
                    ? preSpecialSettings.current ?? { steps: 4, guidance: 1, batchSize: 1, device: "AUTO" }
                    : undefined;
                  preSpecialSettings.current = null;
                  onSettingsChange({ model, ...restore });
                }}
                onOpen={() => { setSeedPopoverOpen(false); setModifiersOpen(false); }}
              />
              <ComposerActionButton
                mode="submit"
                loading={running || submitting}
                disabled={!canSubmit}
                ariaBusy={running || submitting}
                ariaLabel={submitStatus ?? "Generate image"}
                tooltip={submitStatus ?? (ready ? `Generate image · ${generateModifier} Enter` : "Generate image")}
              />
            </div>
          }
        />
      </ComposerSurface>
      {referenceError ? (
        <p className="composer-error" role="alert">
          {referenceError}
        </p>
      ) : null}
      {referencesInvalid ? <p className="composer-error" role="alert">{maxReferences ? `This model supports ${maxReferences} reference image. Remove extra attachments or switch to Klein.` : "This model generates from text only. Remove the references or select Klein to edit them."}</p> : null}
      {missingReference && !referencesInvalid ? <p className="composer-error" role="alert">Replace or remove unavailable reference images to generate.</p> : null}
      <div className="composer-caption">
        <span>
          {busyElsewhere ? "Another thread is rendering on this device" : running ? "" : "Your prompts and images stay on this device"}
        </span>
        {ready && !missingReference && !running && !busyElsewhere ? (
          <span className="composer-keyboard-hint"><span className="ui-composer-kbd">{generateModifier}+Enter</span> to generate</span>
        ) : null}
      </div>
    </div></TooltipScope>
  );
}
