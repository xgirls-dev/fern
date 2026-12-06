import { memo, useRef } from "react";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CaretDownIcon as CaretDown } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CircleNotchIcon as CircleNotch } from "@phosphor-icons/react/dist/csr/CircleNotch";
import { GlobeIcon as Globe } from "@phosphor-icons/react/dist/csr/Globe";
import { ImagesSquareIcon as ImagePlus } from "@phosphor-icons/react/dist/csr/ImagesSquare";
import { MicrophoneIcon as Microphone } from "@phosphor-icons/react/dist/csr/Microphone";
import { PaperclipIcon as Paperclip } from "@phosphor-icons/react/dist/csr/Paperclip";
import { PlugIcon as Plug } from "@phosphor-icons/react/dist/csr/Plug";
import { SpeakerHighIcon as SpeakerHigh } from "@phosphor-icons/react/dist/csr/SpeakerHigh";
import { StopCircleIcon as StopCircle } from "@phosphor-icons/react/dist/csr/StopCircle";
import { CHAT_DOCUMENT_ACCEPT, MAX_CHAT_DOCUMENTS } from "../lib/chatDocuments";
import type { McpServerSummary } from "../lib/api";
import type { TextMode } from "../lib/textThreads";
import {
  ComposerActionButton,
  ComposerClearButton,
  ComposerDivider,
  ComposerExpandButton,
  ComposerToolbar,
} from "./ui/Composer";
import { Button } from "./ui/controls";
import { Popover } from "./ui/Popover";
import { Select } from "./ui/Select";
import { TooltipIconButton } from "./ui/Tooltip";

const RESPONSE_MODES = [{ value: "instant", label: "Instant" }, { value: "reasoning", label: "Reasoning" }] as const;

// Reply chunks change the transcript without changing these action controls.
export const TextComposerControls = memo(function TextComposerControls({
  busy, canAttach, canSend, cancellingLoad, documentCount, draftLong, hasDraft, imageTooltip,
  mcpServers, selectedMcpServers, onToggleMcpServer, onOpenMcpSettings,
  webGrounding, onToggleWebGrounding,
  voiceMode, onToggleVoiceMode,
  voiceOpening, voiceRecording, voiceTranscribing, onToggleVoice,
  mode, modelName, responding, searchingWeb, sendTooltip, stopping,
  onAttachDocuments, onAttachImage, onChangeMode, onClearDraft, onOpenModelPicker, onStop, stopRef,
}: {
  busy: boolean;
  canAttach: boolean;
  canSend: boolean;
  cancellingLoad: boolean;
  documentCount: number;
  draftLong?: boolean;
  hasDraft?: boolean;
  imageTooltip: string;
  mcpServers?: readonly McpServerSummary[];
  selectedMcpServers?: readonly string[];
  onToggleMcpServer?: (name: string) => void;
  onOpenMcpSettings?: () => void;
  webGrounding?: boolean;
  onToggleWebGrounding?: () => void;
  voiceMode?: boolean;
  onToggleVoiceMode?: () => void;
  voiceOpening?: boolean;
  voiceRecording?: boolean;
  voiceTranscribing?: boolean;
  onToggleVoice?: () => void;
  mode?: TextMode;
  modelName?: string;
  responding: boolean;
  searchingWeb?: boolean;
  sendTooltip: string;
  stopping: boolean;
  onAttachDocuments: (files: File[]) => void;
  onAttachImage: (files: File[]) => void;
  onChangeMode: (mode: TextMode) => void;
  onClearDraft?: () => void;
  onOpenModelPicker: () => void;
  onStop: () => void;
  stopRef: (button: HTMLButtonElement | null) => void;
}) {
  const documentInput = useRef<HTMLInputElement>(null);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const documentsFull = documentCount >= MAX_CHAT_DOCUMENTS;
  const stopLabel = cancellingLoad ? "Cancel model load" : "Stop generation";
  const actionLabel = responding ? stopLabel : "Send message";
  const stopTooltip = stopping ? (cancellingLoad ? "Cancelling model load…" : "Stopping generation…") : `${stopLabel} · Esc`;
  const enabledMcp = (mcpServers ?? []).filter((srv) => srv.enabled);
  const activeMcpCount = (selectedMcpServers ?? []).filter((name) => enabledMcp.some((srv) => srv.name === name)).length;
  const activeToolCount = activeMcpCount + (webGrounding ? 1 : 0);

  return (
    <ComposerToolbar
      className="text-composer-bottom"
      left={
        <div className="text-composer-model-controls">
          <input ref={documentInput} type="file" accept={CHAT_DOCUMENT_ACCEPT} aria-label="Chat document files" hidden multiple
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              onAttachDocuments(files);
            }} />
          <TooltipIconButton aria-label="Attach documents" tooltip={documentsFull ? "This chat has eight documents" : "Attach documents for this chat"}
            disabled={busy || documentsFull} onClick={() => documentInput.current?.click()}><Paperclip size={16} aria-hidden="true" /></TooltipIconButton>
          <input ref={attachmentInput} type="file" accept="image/png,image/jpeg,image/webp" aria-label="Chat image file" hidden
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              onAttachImage(files);
            }} />
          <TooltipIconButton aria-label="Attach chat image" tooltip={imageTooltip} disabled={!canAttach}
            onClick={() => attachmentInput.current?.click()}><ImagePlus size={16} aria-hidden="true" /></TooltipIconButton>
          {onToggleVoice ? (
            <TooltipIconButton
              aria-label={voiceOpening ? "Opening microphone" : voiceRecording ? "Stop voice dictation" : "Voice dictation"}
              aria-pressed={Boolean(voiceRecording)}
              aria-busy={voiceOpening || voiceTranscribing || undefined}
              aria-disabled={voiceOpening || undefined}
              tooltip={voiceOpening ? "Opening microphone…" : voiceTranscribing ? "Transcribing locally…" : voiceRecording ? `Click to stop recording · ${window.studio.platform === "darwin" ? "Cmd" : "Ctrl"}+Shift+M` : `Push-to-talk local voice dictation · ${window.studio.platform === "darwin" ? "Cmd" : "Ctrl"}+Shift+M`}
              loading={Boolean(voiceTranscribing)}
              disabled={busy || voiceTranscribing}
              onClick={voiceOpening ? undefined : onToggleVoice}
            >
              {voiceOpening ? <CircleNotch className="spinner composer-microphone-spinner" aria-hidden="true" /> : voiceRecording
                ? <StopCircle size={16} weight="fill" aria-hidden="true" /> : <Microphone size={16} aria-hidden="true" />}
            </TooltipIconButton>
          ) : null}
          {onToggleVoiceMode ? (
            <TooltipIconButton
              className={voiceMode ? "is-voice-mode-active" : undefined}
              aria-label={voiceMode ? "Disable read replies aloud" : "Enable read replies aloud"}
              aria-pressed={Boolean(voiceMode)}
              tooltip={voiceMode ? "Read replies aloud on · use mic for push-to-talk" : "Voice mode · push-to-talk + read replies aloud"}
              disabled={busy}
              onClick={onToggleVoiceMode}
            >
              <SpeakerHigh size={16} weight={voiceMode ? "fill" : "regular"} aria-hidden="true" />
            </TooltipIconButton>
          ) : null}
          {(onToggleMcpServer || onToggleWebGrounding) ? (
            <Popover
              label="Chat tools and MCP servers"
              className="ui-composer-quick-menu"
              side="top"
              triggerTooltip={activeToolCount ? `${activeToolCount} active tool${activeToolCount === 1 ? "" : "s"}` : "MCP servers & web grounding"}
              trigger={
                <Button
                  variant="ghost"
                  className={activeToolCount > 0 ? "ui-composer-pill" : "ui-icon-button"}
                  aria-label="Chat tools and MCP servers"
                  disabled={busy}
                >
                  <Plug size={15} aria-hidden="true" />
                  {activeToolCount > 0 ? <span>{activeToolCount}</span> : null}
                </Button>
              }
            >
              <div className="ui-composer-quick-header">
                <strong>Chat tools</strong>
                <span>Local MCP &amp; grounding</span>
              </div>
              {onToggleWebGrounding ? (
                <div className="ui-composer-quick-group">
                  <span className="ui-composer-quick-group-label">Grounding</span>
                  <div className="ui-composer-quick-chips">
                    <button
                      type="button"
                      className="ui-composer-quick-chip"
                      aria-pressed={Boolean(webGrounding)}
                      data-applied={webGrounding || undefined}
                      onClick={onToggleWebGrounding}
                    >
                      {webGrounding ? <Check size={12} weight="bold" aria-hidden="true" /> : <Globe size={12} aria-hidden="true" />}
                      <span>Web search</span>
                    </button>
                  </div>
                </div>
              ) : null}
              {onToggleMcpServer ? (
                <div className="ui-composer-quick-group">
                  <span className="ui-composer-quick-group-label">Local MCP servers</span>
                  {enabledMcp.length > 0 ? (
                    <div className="ui-composer-quick-chips">
                      {enabledMcp.map((srv) => {
                        const selected = Boolean(selectedMcpServers?.includes(srv.name));
                        return (
                          <button
                            key={srv.name}
                            type="button"
                            className="ui-composer-quick-chip"
                            aria-pressed={selected}
                            data-applied={selected || undefined}
                            onClick={() => onToggleMcpServer(srv.name)}
                          >
                            {selected ? <Check size={12} weight="bold" aria-hidden="true" /> : <Plug size={12} aria-hidden="true" />}
                            <span>{srv.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="ui-composer-quick-group">
                      <span className="ui-composer-quick-group-label">No enabled MCP servers configured.</span>
                      {onOpenMcpSettings ? (
                        <Button variant="secondary" className="ui-button--sm" onClick={onOpenMcpSettings}>
                          Configure MCP in Developer
                        </Button>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : null}
            </Popover>
          ) : null}
          {mode ? (
            <>
              <ComposerDivider />
              <Select appearance="toolbar" className="text-response-mode" aria-label="Response mode" value={mode} disabled={busy}
                options={RESPONSE_MODES} onChange={onChangeMode} />
            </>
          ) : null}
        </div>
      }
      right={
        <div className="composer-send-tools">
          {onClearDraft ? (
            <ComposerClearButton
              visible={Boolean(hasDraft && !busy && !responding)}
              onClear={onClearDraft}
            />
          ) : null}
          <ComposerExpandButton visible={Boolean(draftLong)} />
          <Button variant="ghost" className="composer-model-trigger text-menu-trigger"
            aria-label={`Text model: ${modelName ?? "Choose a model"}`} aria-haspopup="dialog" onClick={onOpenModelPicker}>
            <span>{modelName ?? "Choose a model"}</span><CaretDown size={14} aria-hidden="true" />
          </Button>
          <ComposerActionButton
            buttonRef={responding ? stopRef : undefined}
            mode={responding ? "stop" : "submit"}
            loading={responding ? stopping : Boolean(searchingWeb)}
            disabled={responding ? stopping : !canSend}
            onStop={onStop}
            ariaKeyShortcuts={responding ? "Escape" : undefined}
            ariaLabel={actionLabel}
            tooltip={responding ? stopTooltip : sendTooltip}
            dismissTooltipOn={actionLabel}
          />
        </div>
      }
    />
  );
});
