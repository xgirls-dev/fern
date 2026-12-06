import { Fragment, memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { GitBranchIcon as GitBranch } from "@phosphor-icons/react/dist/csr/GitBranch";
import { InfoIcon as Info } from "@phosphor-icons/react/dist/csr/Info";
import { PencilSimpleIcon as Pencil } from "@phosphor-icons/react/dist/csr/PencilSimple";
import { ArrowCounterClockwiseIcon as RotateCcw } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { TrashIcon as Trash2 } from "@phosphor-icons/react/dist/csr/Trash";
import { chatSelectionIntersects } from "../hooks/useTextScroll";
import { useClipboardCopy } from "../hooks/useClipboardCopy";
import { useStreamingJob } from "../lib/streamingStore";
import { resolveAssetUrl } from "../lib/api";
import type { ChatSearchMatch } from "../lib/chatSearch";
import type { ChatDocumentSource } from "../lib/chatDocuments";
import { notify } from "../lib/notifications";
import { formatTextFailure } from "../lib/textFailure";
import { replyVersions, type TextMessage, type TextRuntimeTiming } from "../lib/textThreads";
import { ChatDocumentSourcePreview, ChatDocumentSources } from "./ChatDocuments";
import { TextMarkdown } from "./TextMarkdown";
import { TextMessageMenu, type MessageAction } from "./TextMessageMenu";
import { ToolCallCards } from "./ToolCallCards";
import { TooltipIconButton } from "./ui/Tooltip";
import { Disclosure } from "./ui/Disclosure";
import { InlineNotice } from "./ui/InlineNotice";
import { VersionStepper } from "./ui/VersionStepper";
import { Button, InlineConfirmation } from "./ui/controls";

const REPLY_TIMING_LABELS = [
  ["runtimeSetupMs", "Runtime setup"],
  ["deviceDiscoveryMs", "Device discovery"],
  ["modelReadyMs", "Model startup"],
  ["weightLoadMs", "Weight loading"],
  ["contextPreparationMs", "Conversation preparation"],
  ["firstOutputChunkMs", "Inference to first output"],
  ["decodeMs", "Decoding"],
] as const satisfies readonly (readonly [keyof TextRuntimeTiming, string])[];

function formatReplyDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function formatTokenRate(rate: number): string {
  return rate > 0 && rate < 0.05 ? "<0.1" : rate.toFixed(1);
}

export type TextReplyProgress = { kind: "status" | "reasoning" | "answer" | "image-check"; label: string };

function describeContextCount(count: number, subject: string, action: string) {
  return `${count.toLocaleString()} ${subject}${count === 1 ? " was" : "s were"} ${action}.`;
}

function useReplySelection(id: string, content: string, reasoning: string | undefined, streaming: boolean, preview: boolean) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const reasoningRef = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ replyId: string; pointerId: number } | null>(null);
  const renderAsStream = streaming && !preview;
  const committed = useRef({ content, reasoning, streaming: renderAsStream });
  const [heldReply, setHeldReply] = useState<string>();
  const holding = heldReply === id;

  // Native selection offsets refer to the rendered Markdown, including its text nodes.
  useLayoutEffect(() => {
    if (!holding) committed.current = { content, reasoning, streaming: renderAsStream };
  }, [content, holding, reasoning, renderAsStream]);

  useLayoutEffect(() => {
    if (!streaming && !holding) return;
    const checkSelection = () => setHeldReply(
      pointer.current?.replyId === id || chatSelectionIntersects(bodyRef.current, reasoningRef.current) ? id : undefined,
    );
    const release = (event: PointerEvent) => {
      if (pointer.current?.pointerId !== event.pointerId) return;
      pointer.current = null;
      checkSelection();
    };
    const blur = () => {
      pointer.current = null;
      checkSelection();
    };
    document.addEventListener("selectionchange", checkSelection);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("selectionchange", checkSelection);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", blur);
    };
  }, [holding, id, streaming]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!streaming || event.defaultPrevented || event.button !== 0 || event.pointerType === "touch"
      || !(event.target instanceof Element) || event.target.closest("button, a, input, textarea")) return;
    pointer.current = { replyId: id, pointerId: event.pointerId };
    setHeldReply(id);
  };
  const releaseSelection = () => {
    pointer.current = null;
    if (chatSelectionIntersects(bodyRef.current, reasoningRef.current)) window.getSelection()?.removeAllRanges();
    setHeldReply(undefined);
  };
  return { bodyRef, reasoningRef, onPointerDown, releaseSelection, holding,
    shown: holding ? committed.current : { content, reasoning, streaming: renderAsStream } };
}

export const TextChatMessage = memo(function TextChatMessage({ message, selectionId, initialReasoningOpen, contextVersionId, findMatch, progress, previewWhileStreaming = false, generatedImage, includedImageLabel, contextChanged, editor, promptVersions, editingAnother, onEdit, onBranch, onFork, canFork, onDelete, onDeleteRequested, canDelete, confirmDelete, deleteTurn, onRetry, canRetry, failureRecovery, onContinue, canContinue, onSelectVersion, busy, latest }: {
  message: TextMessage;
  selectionId?: string;
  initialReasoningOpen?: boolean;
  contextVersionId?: string;
  findMatch?: ChatSearchMatch;
  progress?: TextReplyProgress;
  previewWhileStreaming?: boolean;
  generatedImage?: ReactNode;
  includedImageLabel?: string;
  contextChanged?: boolean;
  editor?: ReactNode;
  promptVersions?: ReactNode;
  editingAnother?: boolean;
  onEdit?: (message: TextMessage) => void;
  onFork?: (message: TextMessage) => void;
  canFork: boolean;
  onBranch?: (message: TextMessage) => void;
  onDelete?: (id: string, versionId?: string) => void;
  onDeleteRequested?: (id: string | null, versionId?: string) => void;
  canDelete: boolean;
  confirmDelete?: { versionId?: string };
  deleteTurn?: boolean;
  onRetry?: () => void;
  canRetry?: boolean;
  failureRecovery?: { label: string; run: () => void };
  onContinue?: (id: string) => void;
  canContinue?: boolean;
  onSelectVersion?: (messageId: string, versionId: string) => void;
  busy?: boolean;
  latest: boolean;
}) {
  const [detailsFor, setDetailsFor] = useState<{ id: string; placement: "context" | "actions" }>();
  const [documentPreview, setDocumentPreview] = useState<{ replyId: string; source: ChatDocumentSource; trigger: HTMLButtonElement }>();
  const documentSources = message.metrics?.documentSources;
  const openDocumentSource = useCallback((source: ChatDocumentSource, trigger: HTMLButtonElement) => {
    setDocumentPreview({ replyId: message.id, source, trigger });
  }, [message.id]);
  const [reasoningOpen, setReasoningOpen] = useState(!!initialReasoningOpen);
  const [reasoningMounted, setReasoningMounted] = useState(!!initialReasoningOpen);
  const menuButton = useRef<HTMLButtonElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const wasEditing = useRef(false);
  const editing = !!editor;
  const findSection = findMatch?.savedPromptId ? undefined : findMatch?.section;
  const revealReasoning = findSection === "reasoning";
  const reasoningExpanded = revealReasoning || reasoningOpen;
  const renderReasoningBody = reasoningExpanded || reasoningMounted;
  const streaming = !!progress;
  const liveStream = useStreamingJob(message.jobId, streaming);
  const liveContent = liveStream && liveStream.partialText.length >= message.content.length
    ? liveStream.partialText
    : message.content;
  const liveReasoning = liveStream?.partialReasoning &&
    liveStream.partialReasoning.length >= (message.reasoning?.length ?? 0)
    ? liveStream.partialReasoning
    : message.reasoning;
  const assistant = message.role === "assistant";
  const { bodyRef, reasoningRef, onPointerDown, releaseSelection, holding, shown } = useReplySelection(
    selectionId ?? message.id, liveContent, liveReasoning, streaming, previewWhileStreaming,
  );
  const { content, reasoning } = shown;
  const hasAnswer = !!content.trim();
  const showingLiveAnswer = progress?.kind === "answer" && hasAnswer && shown.streaming;
  const reasoningInProgress = progress?.kind === "reasoning" && !!reasoning && !previewWhileStreaming;
  const checkingImageInCaption = progress?.kind === "image-check" && !!generatedImage;
  const indicator = progress && <span className="text-thinking text-reply-stage">{progress.label}</span>;
  const stoppedNote = hasAnswer ? "Stopped · Partial response" : message.generatedImage ? "Stopped · Image saved"
    : message.reasoning ? "Stopped during reasoning" : "Stopped before any text was generated";
  const failed = message.status === "failed";
  const memoryFailure = failed && message.errorCode === "out-of-memory";
  const showRetry = !!onRetry && (failed || message.status === "stopped");
  const recoveryNote = memoryFailure ? "The model ran out of memory."
    : failed ? message.error || "Generation failed."
    : message.status === "stopped" ? stoppedNote
    : message.status === "complete" && message.metrics?.finishReason === "length" ? "Reached the output limit" : null;
  const modelName = message.modelName ?? message.metrics?.modelName;
  const versions = onSelectVersion && message.alternatives?.length ? replyVersions(message) : [];
  const version = versions.findIndex((item) => item.id === message.id);
  const contextVersion = versions.findIndex((item) => item.id === contextVersionId);
  const versionToDelete = confirmDelete?.versionId ? versions.findIndex((item) => item.id === confirmDelete.versionId) : -1;
  const showDetails = !streaming && detailsFor?.id === message.id;
  const showContextDetails = showDetails && detailsFor?.placement === "context";
  const requestContext = message.requestContext;
  const runtimeContext = message.metrics?.context;
  const reusedImage = !streaming && runtimeContext?.reusedImageName;
  const omittedDocuments = !streaming ? message.metrics?.omittedDocumentNames : undefined;
  const omittedDocumentCount = omittedDocuments?.length ?? 0;
  const contextNotice = contextChanged || reusedImage || omittedDocumentCount ? [
    contextChanged && (requestContext?.omittedMessages || runtimeContext?.omittedMessages) && "Some earlier messages were left out.",
    contextChanged && requestContext?.shortenedMessages && "Some messages were shortened.",
    contextChanged && requestContext?.omittedAttachments && "Some earlier image attachments were left out.",
    contextChanged && runtimeContext?.compactedMessages && "Earlier messages were summarized to fit this response.",
    contextChanged && runtimeContext?.omittedImages && "Some earlier images were left out of the model context.",
    contextChanged && runtimeContext?.unavailableImages && "Some earlier images were unavailable.",
    reusedImage && "The selected image was included.",
    omittedDocumentCount === 1 && "One attached document was left out.",
    omittedDocumentCount > 1 && `${omittedDocumentCount} attached documents were left out.`,
  ].filter(Boolean).join(" ") : "";
  const { copied, copy } = useClipboardCopy(streaming || editing ? undefined : message.content,
    "Could not copy the message. You can select and copy its text.", message.id);
  const rawContent = message.content;
  // A reply's arrival changes history permissions without changing these controls.
  const copyControl = useMemo(() => !streaming && !editing && rawContent.trim() ?
    <TooltipIconButton className="text-icon-button" aria-label={copied ? "Copied" : "Copy message"}
      tooltip={copied ? "Copied" : "Copy message"} tooltipSide="bottom" onClick={() => void copy(rawContent)}>
      {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
    </TooltipIconButton> : null, [copied, copy, editing, rawContent, streaming]);
  const editControl = useMemo(() => onEdit ? <TooltipIconButton ref={editButton} className="text-icon-button" aria-label="Edit message"
    tooltip={editingAnother ? "Finish or cancel the open prompt edit first" : "Edit message"} tooltipSide="bottom"
    disabled={editingAnother} onClick={() => onEdit(message)}><Pencil size={16} aria-hidden="true" /></TooltipIconButton>
    : null, [editingAnother, message, onEdit]);
  const targetId = contextVersionId ?? message.id;
  useLayoutEffect(() => {
    if (wasEditing.current && !editing) editButton.current?.focus({ preventScroll: true });
    wasEditing.current = editing;
  }, [editing]);

  const cancelDelete = () => {
    onDeleteRequested?.(null);
    menuButton.current?.focus({ preventScroll: true });
  };
  const actions: MessageAction[] = [];
  if (onBranch) actions.push({ label: "Branch from response", icon: GitBranch, run: () => onBranch(message) });
  if (assistant) actions.push({ label: showDetails ? "Hide response details" : "Response details", icon: Info,
    run: () => setDetailsFor(showDetails ? undefined : { id: message.id, placement: "actions" }) });
  if (assistant && failed) actions.push({
    label: "Copy reply diagnostics",
    icon: Copy,
    run: () => {
      void window.studio.copyText(formatTextFailure(message.failureDiagnostics, message.errorCode)).then(
        () => notify("Reply diagnostics copied."),
        () => notify("Couldn’t copy reply diagnostics.", "error"),
      );
    },
  });
  if (versions.length > 1 && onDelete && onDeleteRequested) actions.push({ label: "Delete this version", icon: Trash2,
    run: () => onDeleteRequested(targetId, message.id), destructive: true, disabled: !canDelete });
  if (onDelete && onDeleteRequested) actions.push({ label: assistant ? "Delete reply" : "Delete message", icon: Trash2,
    run: () => onDeleteRequested(targetId), destructive: true, disabled: !canDelete });

  const decodeRate = message.metrics?.runtimeTiming?.decodeTokensPerSecond;
  const tokenRate = message.metrics?.outputTokens ? formatTokenRate(decodeRate ?? message.metrics.tokensPerSecond) : undefined;
  const rateLabel = decodeRate === undefined ? "Overall generation speed" : "Decode speed";
  const timing = showDetails ? message.metrics?.runtimeTiming : undefined;
  const promptDetails = timing && [
    timing.prefillMs === undefined ? undefined : `Prompt processing ${formatReplyDuration(timing.prefillMs)}`,
    timing.evaluatedPromptTokens === undefined ? undefined : `${timing.evaluatedPromptTokens.toLocaleString()} ${timing.evaluatedPromptTokens === 1 ? "token" : "tokens"} processed`,
    timing.cachedPromptTokens === undefined ? undefined : `${timing.cachedPromptTokens.toLocaleString()} ${timing.cachedPromptTokens === 1 ? "token" : "tokens"} reused`,
  ].filter(Boolean).join(" · ");
  const replyStages = timing && REPLY_TIMING_LABELS.flatMap(([key, label]) => {
    const ms = timing[key];
    return ms === undefined ? [] : [{ key, label, ms }];
  });
  const contextDetails = showDetails && runtimeContext && [
    runtimeContext.size === undefined ? undefined : `${runtimeContext.size.toLocaleString()} token context`,
    runtimeContext.images === undefined ? undefined : `${runtimeContext.images} ${runtimeContext.images === 1 ? "image" : "images"}`,
  ].filter(Boolean).join(" · ");
  const detailPanel = showDetails ? <div className={`text-response-details${showContextDetails ? " text-response-details--context" : ""}`} id={detailsId} role="region" aria-label="Response details">
    <span className="text-message-label">{modelName ?? "Local model"}</span>
    {message.metrics && <span>
      {[message.metrics.backend, message.metrics.device, `${message.metrics.inputTokens} in / ${message.metrics.outputTokens} out`,
        tokenRate && `${tokenRate} tokens/s ${decodeRate === undefined ? "overall" : "decoding"}`,
        `${message.metrics.generationSeconds.toFixed(1)} s`].filter(Boolean).join(" · ")}
      {promptDetails && <><br />{promptDetails}</>}
      <br />Temperature {message.metrics.temperature ?? "unknown"} · Top P {message.metrics.topP ?? "unknown"} · Seed {message.metrics.seed ?? "unknown"} · Max tokens {message.metrics.maxNewTokens ?? "unknown"}
      {contextDetails && <><br />{contextDetails}</>}
    </span>}
    {!!replyStages?.length && <dl className="text-reply-timings" aria-label="Reply timings">
      {replyStages.map(({ key, label, ms }) => <Fragment key={key}>
        <dt>{label}</dt><dd>{formatReplyDuration(ms)}</dd>
      </Fragment>)}
    </dl>}
    {(requestContext || runtimeContext?.compactedMessages || runtimeContext?.omittedMessages || runtimeContext?.omittedImages ||
      runtimeContext?.unavailableImages || reusedImage || omittedDocumentCount > 0) ? <ul className="text-context-details-list">
      {!!requestContext?.omittedMessages && <li>{describeContextCount(requestContext.omittedMessages, "earlier message", "left out of the request")}</li>}
      {!!requestContext?.shortenedMessages && <li>{describeContextCount(requestContext.shortenedMessages, "long message", "shortened in the request")}</li>}
      {!!requestContext?.unansweredPrompts && <li>{describeContextCount(requestContext.unansweredPrompts, "unanswered prompt", "left out of the request")}</li>}
      {!!requestContext?.omittedAttachments && <li>{describeContextCount(requestContext.omittedAttachments, "earlier image attachment", "left out of the request")}</li>}
      {!!runtimeContext?.compactedMessages && <li>{describeContextCount(runtimeContext.compactedMessages, "earlier message", "summarized by the model")}</li>}
      {!!runtimeContext?.omittedMessages && <li>{describeContextCount(runtimeContext.omittedMessages, "earlier message", "left out to make room for documents")}</li>}
      {!!runtimeContext?.omittedImages && <li>{describeContextCount(runtimeContext.omittedImages, "earlier image", "left out of the model context")}</li>}
      {!!runtimeContext?.unavailableImages && <li>{describeContextCount(runtimeContext.unavailableImages, "earlier image", "unavailable when this reply ran")}</li>}
      {reusedImage && <li>{includedImageLabel ? `Selected image used for this reply · ${includedImageLabel}` : "The selected image was used for this reply."}</li>}
      {omittedDocuments?.map((name, index) => <li key={`${index}-${name}`}>No excerpt was sent from <bdi>{name}</bdi>.</li>)}
    </ul> : null}
  </div> : null;

  const reasoningDuration = !streaming && message.metrics?.generationSeconds != null
    ? (message.metrics.generationSeconds < 10
      ? `${message.metrics.generationSeconds.toFixed(1)}s`
      : `${Math.round(message.metrics.generationSeconds)}s`)
    : null;
  const reasoningLabel = reasoningInProgress
    ? indicator
    : reasoningDuration
      ? <><span>Reasoning</span><span className="text-reasoning-meta"> · {reasoningDuration}</span></>
      : "Reasoning";

  const body = <>
    {message.image && <img className="text-message-image" src={resolveAssetUrl(`/references/${message.image}`)} alt="Attached chat image" />}
    {message.includedImage && <p className="text-context-note">Selected image: {includedImageLabel ?? message.includedImage}</p>}
    {generatedImage}
    {assistant && message.toolEvents?.length ? (
      <ToolCallCards jobId={message.jobId} events={message.toolEvents} />
    ) : null}
    {reasoning && <Disclosure className="text-reasoning" label={reasoningLabel}
      open={reasoningOpen} lockOpen={revealReasoning} onOpenChange={(next) => {
        if (next) setReasoningMounted(true);
        setReasoningOpen(next);
      }}>
      {renderReasoningBody && <div ref={reasoningRef} onPointerDown={onPointerDown} data-find-target={revealReasoning || undefined}>
        <TextMarkdown content={reasoning} streaming={shown.streaming} stopped={message.status === "stopped"} preserveSelection={holding} />
      </div>}
    </Disclosure>}
    {editing && findSection === "body" && <div className="text-find-original"><span>Current prompt</span><p data-find-target>{message.content}</p></div>}
    {editing ? editor : <div ref={bodyRef} onPointerDown={onPointerDown} className="text-message-content" data-find-target={findSection === "body" || undefined}>
      {assistant ? (streaming || content) && <TextMarkdown content={content} streaming={shown.streaming} receivingReply={streaming}
        stopped={message.status === "stopped"}
        preserveSelection={holding} documentSources={documentSources} onOpenSource={openDocumentSource} /> : content}
      {!showingLiveAnswer && !reasoningInProgress && !checkingImageInCaption && indicator}
    </div>}
    {assistant && message.webSources?.length ? (
      <div className="text-web-sources" role="list" aria-label="Web sources">
        {message.webSources.map((src, idx) => {
          let safeHref: string | null = null;
          let host = "";
          try {
            const parsed = new URL(src.url);
            if (parsed.protocol === "https:" || parsed.protocol === "http:") {
              safeHref = parsed.href;
              host = parsed.hostname.replace(/^www\./, "");
            }
          } catch {
            safeHref = null;
          }
          if (!safeHref) return null;
          return (
            <a
              key={`${safeHref}-${idx}`}
              role="listitem"
              className="text-web-source-chip"
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              title={src.snippet ? `${src.title}\n${src.snippet}` : src.title}
            >
              <span className="text-web-source-index">[{idx + 1}]</span>
              <span className="text-web-source-title">{src.title}</span>
              {host ? <span className="text-web-source-host">{host}</span> : null}
            </a>
          );
        })}
      </div>
    ) : null}
  </>;

  return (
    <article className={`text-message text-message--${message.role}${streaming ? " text-message--streaming" : ""}${editing ? " text-message--editing" : ""}`} tabIndex={-1} aria-live={streaming || editing ? "off" : undefined} data-chat-message={targetId} data-find-match={!!findMatch || undefined}
      data-actions-persistent={latest || showDetails || copied || confirmDelete || undefined}
      aria-label={streaming ? "Response in progress" : assistant ? "Model response" : "Your message"}>
      {assistant && (
        <div className="text-response-author">
          <span>{previewWhileStreaming ? "Previous reply" : modelName ?? "Assistant"}</span>
        </div>
      )}
      {contextNotice && <div className="text-context-note text-reply-context-note">
        <span>{contextNotice}</span>
        <Button variant="ghost" aria-expanded={showContextDetails} aria-controls={showContextDetails ? detailsId : undefined}
          onClick={() => setDetailsFor(showContextDetails ? undefined : { id: message.id, placement: "context" })}>Context details</Button>
      </div>}
      {showContextDetails && detailPanel}
      {assistant ? body : <div className="text-user-bubble">{body}</div>}
      {!!documentSources?.length && <ChatDocumentSources sources={documentSources} onOpen={openDocumentSource} />}
      {documentPreview?.replyId === message.id && <ChatDocumentSourcePreview source={documentPreview.source} trigger={documentPreview.trigger}
        onClose={() => setDocumentPreview(undefined)} />}
      {!streaming && recoveryNote && <InlineNotice className="text-reply-recovery" tone={failed ? "error" : "neutral"}
        actions={(failureRecovery || onContinue || showRetry) && <>
          {failureRecovery && <Button variant="secondary" onClick={failureRecovery.run}>{failureRecovery.label}</Button>}
          {onContinue && <Button variant={failureRecovery ? "ghost" : "secondary"} disabled={!canContinue} onClick={() => onContinue(message.id)}>Continue response</Button>}
          {showRetry && <Button variant={failureRecovery || onContinue ? "ghost" : "secondary"} disabled={!canRetry} onClick={onRetry}>Retry response</Button>}
        </>}>
        <span>{recoveryNote}</span>
        {memoryFailure && <span> Close other apps or try a smaller model.</span>}
        {failed && message.errorCode === "intel-vulkan-driver" && window.studio.platform === "win32" && <>
          {" "}<a className="ui-link" href="https://www.intel.com/content/www/us/en/support/detect.html" target="_blank" rel="noreferrer">Get Intel graphics drivers</a>
        </>}
      </InlineNotice>}
      {!streaming && !editing && <div className="text-message-tools">
        <div className="text-message-actions">
          {copyControl}
          {editControl}
          {onFork && <TooltipIconButton className="text-icon-button" aria-label="Fork chat here"
            tooltip="Fork chat here" tooltipSide="bottom" disabled={!canFork} onClick={() => onFork(message)}><GitBranch size={16} aria-hidden="true" /></TooltipIconButton>}
          {onRetry && !showRetry && <TooltipIconButton className="text-icon-button" aria-label="Regenerate response"
            tooltip={canRetry ? "Regenerate response" : "Select a model that can use the last prompt to retry"} tooltipSide="bottom"
            disabled={!canRetry} onClick={onRetry}><RotateCcw size={16} aria-hidden="true" /></TooltipIconButton>}
          {actions.length > 0 && <TextMessageMenu actions={actions} trigger={menuButton} align={assistant ? "start" : "end"} />}
          {tokenRate && <span className="text-response-speed" title={rateLabel} aria-label={`${rateLabel} ${tokenRate} tokens per second`}>
            {tokenRate} tok/s{decodeRate === undefined ? " avg" : ""}
          </span>}
        </div>
        {versions.length > 1 && <div className="text-response-versions">
          <VersionStepper label="Response versions" previousLabel="Previous response version"
            nextLabel="Next response version" index={version} count={versions.length} disabled={busy || !!confirmDelete}
            onChange={(index) => {
              releaseSelection();
              onSelectVersion?.(contextVersionId ?? message.id, versions[index].id);
            }} />
          {contextVersion >= 0 && contextVersion !== version && <span className="text-response-preview" role="status">Chat uses version {contextVersion + 1}</span>}
        </div>}
        <span className="sr-only" role="status">{copied ? "Message copied" : ""}</span>
      </div>}
      {promptVersions}
      {!editing && confirmDelete && onDelete && <InlineConfirmation className="text-message-delete"
        label="Confirm message deletion" confirmLabel="Delete" onCancel={cancelDelete}
        disabled={!!confirmDelete.versionId && versionToDelete < 0} onConfirm={() => onDelete(targetId, confirmDelete.versionId)}>
        {versionToDelete >= 0 ? `Delete reply version ${versionToDelete + 1}?`
          : confirmDelete.versionId ? "This reply version is no longer available."
          : deleteTurn ? "Delete this message and its reply?" : assistant && message.alternatives?.length
          ? "Delete this reply and its other versions?" : assistant ? "Delete this reply?" : "Delete this message?"}
      </InlineConfirmation>}
      {!showContextDetails && detailPanel}
    </article>
  );
});
