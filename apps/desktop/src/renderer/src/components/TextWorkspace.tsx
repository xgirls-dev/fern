import { useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { PlusIcon as Plus } from "@phosphor-icons/react/dist/csr/Plus";
import { ArrowDownIcon as ArrowDown } from "@phosphor-icons/react/dist/csr/ArrowDown";
import { ArrowCounterClockwiseIcon as RotateCcw } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { ImageBrokenIcon as ImageOff } from "@phosphor-icons/react/dist/csr/ImageBroken";
import { WaveformIcon as AudioLines } from "@phosphor-icons/react/dist/csr/Waveform";
import { ImagesSquareIcon as ImagePlus } from "@phosphor-icons/react/dist/csr/ImagesSquare";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { ColumnsIcon as Columns2 } from "@phosphor-icons/react/dist/csr/Columns";
import { ArrowsLeftRightIcon as ArrowLeftRight } from "@phosphor-icons/react/dist/csr/ArrowsLeftRight";
import { MagnifyingGlassIcon as Search } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { GitBranchIcon as GitBranch } from "@phosphor-icons/react/dist/csr/GitBranch";
import { PencilSimpleIcon as Pencil } from "@phosphor-icons/react/dist/csr/PencilSimple";
import { DownloadSimpleIcon as Download } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { BroadcastIcon as Broadcast } from "@phosphor-icons/react/dist/csr/Broadcast";
import { isComposingKey } from "../lib/keyboard";
import { chatUndoShortcut, matchesShortcut, shortcutAriaLabel, shortcutLabel } from "../lib/workspaceNavigation";
import { MAX_CHAT_DOCUMENTS } from "../lib/chatDocuments";
import { isTextGpuUnavailable } from "../lib/textFailure";
import { TextChatMessage, type TextReplyProgress } from "./TextChatMessage";
import { TextComposerControls } from "./TextComposerControls";
import { TextComposerMeter } from "./TextComposerMeter";
import { TextPromptEditor } from "./TextPromptEditor";
import { TextPromptVersions } from "./TextPromptVersions";
import { TextReplyAnnouncement } from "./TextReplyAnnouncement";
import { TEXT_TRANSCRIPT_WINDOW_THRESHOLD, TextTranscriptWindow, estimateTextRowHeight } from "./TextTranscriptWindow";
import { TextFindBar } from "./TextFindBar";
import { Button, IconButton, ProgressBar, Select } from "./ui/controls";
import { Dialog, DialogDescription, DialogTitle } from "./ui/Dialog";
import { ComposerEditor, ComposerPopoverList, ComposerSurface } from "./ui/Composer";
import { InlineNotice } from "./ui/InlineNotice";
import { ProgressLabel } from "./ui/ProgressLabel";
import { Tooltip, TooltipIconButton } from "./ui/Tooltip";
import { WorkspaceThreadTitle } from "./WorkspaceThreadTitle";
import { ChatDocumentAttachments } from "./ChatDocuments";
import { ArtifactDrawer, type ChatArtifact } from "./ArtifactDrawer";
import { PersonaDialog } from "./PersonaDialog";
import { ProjectSettingsDialog } from "./ProjectSettingsDialog";
import type { ChatModelLoaderOptions } from "./ChatModelLoader";
import { TextSettingsInspector } from "./TextSettingsInspector";
import { loadChatPersonas } from "../lib/chatPersonas";

import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { SlidersHorizontalIcon as Settings2 } from "@phosphor-icons/react/dist/csr/SlidersHorizontal";
import { CircleNotchIcon as LoaderCircle } from "@phosphor-icons/react/dist/csr/CircleNotch";
import type { useTextChat } from "../hooks/useTextChat";
import { useTextScroll } from "../hooks/useTextScroll";
import { useTextDraftField } from "../hooks/useTextDraftField";
import {
  fetchMcpServers,
  fetchUrlMarkdown,
  getApiBaseUrl,
  listProjectFiles,
  readProjectFile,
  resolveAssetUrl,
  searchWebLocal,
  subscribeToApiBaseUrl,
  type McpServerSummary,
  type ProjectWorkspaceFile,
} from "../lib/api";
import { useVoiceDictation } from "../hooks/useVoiceDictation";
import { useVoiceMode } from "../hooks/useVoiceMode";
import type { ChatSearchMatch } from "../lib/chatSearch";
import type { ChatImageSourceRequest } from "../lib/chatImageSource";
import { notify } from "../lib/notifications";
import { canContinueTextReply, canRelinkTextModel, countTextPromptCharacters, findChatImage, formatTextModelDownloadSize, formatTextModelFreeSpace, latestTextPrompt, matchesTextMessage, messageImages, replyVersions, resolveTextModel, savedVersionForDeletedReply, showReplyVersion, smallestRecommendedTextDownload, TEXT_MESSAGE_CHARACTER_LIMIT, textModelReadiness, textPromptExceedsLimit, textSetupDownloads, type GeneratedChatImage, type TextMessage } from "../lib/textThreads";
import type { BackendFailure } from "../../../preload/types";
import { chatImageErrors, chatImageSettings, type ChatImageSettings } from "../lib/chatImageSettings";
import { chatTokenLimits, isTextModelInstalling, textModelDownloadSpaceNotice, textModelTransferPercent, type ChatPane, type TextMode, type TextSamplingSettings, type TextThread } from "../lib/textThreads";
import type { SetupTask } from "../lib/modelSetup";
import type { ImageRecord } from "../lib/types";

type TextStudio = ReturnType<typeof useTextChat>;
const PROMPT_COUNT_THRESHOLD = TEXT_MESSAGE_CHARACTER_LIMIT - 2_000;
const PROMPT_LIMIT_MESSAGE = `OpenVINO accepts up to ${TEXT_MESSAGE_CHARACTER_LIMIT.toLocaleString()} characters per message.`;

function canDropChatFiles(data: DataTransfer, canAttachImage: boolean, canAttachDocuments: boolean) {
  const types = Array.from(data.items).filter((item) => item.kind === "file").map((item) => item.type);
  // Some desktop file managers withhold the MIME type until the drop.
  if (!types.length || types.some((type) => !type)) return canAttachImage || canAttachDocuments;
  return types.every((type) => type.startsWith("image/")) ? canAttachImage : canAttachDocuments;
}

interface TranscriptRow {
  message: TextMessage;
  messageId: string;
  contextChanged: boolean;
  key: string;
  estimatedHeight: number;
}

interface StoredTranscript {
  threadId: string;
  messages: readonly TextMessage[];
  display: readonly TextMessage[];
  rows: TranscriptRow[];
}

interface ModelReadiness {
  label: string;
  detail?: string | null;
  tone?: "pending" | "error";
  action?: { label: string; run: () => void };
}

function ChatModelReadiness({ notice, actionRef }: { notice: ModelReadiness; actionRef: (node: HTMLButtonElement | null) => void }) {
  return <div className="text-model-readiness" data-tone={notice.tone}>
    <div className="text-model-readiness-message" role={notice.tone === "error" ? "alert" : "status"} aria-atomic="true">
      {notice.tone === "pending" ? <ProgressLabel>{notice.label}{notice.detail && <small>{notice.detail}</small>}</ProgressLabel>
        : <div><span>{notice.label}</span>{notice.detail && <small>{notice.detail}</small>}</div>}
    </div>
    {notice.action && <Button ref={actionRef} variant="secondary" onClick={notice.action.run}>{notice.action.label}</Button>}
  </div>;
}

function chatImageRecord(image: GeneratedChatImage, mtime: number): ImageRecord {
  return { ...image, url: `/outputs/${encodeURIComponent(image.name)}`, mtime };
}

function ChatImage({ image, ordinal, unavailable, checked, checkStatus, onOpen, onRetryCheck, canRetryCheck, contextLabel, onInclude, showFindCaption }: {
  image: GeneratedChatImage;
  ordinal: number;
  unavailable?: boolean;
  checked?: boolean;
  checkStatus?: string;
  onOpen?: () => void;
  onRetryCheck?: () => void;
  canRetryCheck?: boolean;
  contextLabel?: string;
  onInclude?: () => void;
  showFindCaption?: boolean;
}) {
  const origin = useSyncExternalStore(subscribeToApiBaseUrl, getApiBaseUrl);
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const source = origin ? resolveAssetUrl(`/outputs/${encodeURIComponent(image.name)}`, String(revision)) : null;
  const failed = source !== null && (source === failedSource || (unavailable && revision === 0));
  const subject = image.prompt.trim().slice(0, 140) || image.name;
  const imageSize = image.width > 0 && image.height > 0 ? {
    "--chat-image-width": `${image.width}px`, "--chat-image-ratio": image.width / image.height,
  } as CSSProperties : undefined;
  const preview = source && !failed ? <img src={source} alt={`Generated image ${ordinal}. Prompt: ${subject}`} width={image.width} height={image.height}
    style={imageSize} onError={() => setFailedSource(source)} /> : null;
  return <figure className="text-generated-artifact" data-chat-image={image.name} tabIndex={-1}>
    {!source ? <div className="text-generated-unavailable" role="status">Opening saved image…</div> : failed ? <div className="text-generated-unavailable">
      <ImageOff size={16} aria-hidden="true" />
      <span role="status">Image unavailable. The file may have been moved or deleted.</span>
      <Button variant="secondary" onClick={() => setRevision((value) => value + 1)}>Retry preview</Button>
    </div> : onOpen ? <button type="button" className="text-generated-image" aria-label={`Review image ${ordinal}: ${subject}`} onClick={onOpen}>
      {preview}
    </button> : <div className="text-generated-image text-generated-image--static">{preview}</div>}
    {!failed && <figcaption>
      {(checked || checkStatus || onRetryCheck || contextLabel) && <span className="text-artifact-status">
        {checked && <span><Check size={14} aria-hidden="true" /> Image checked</span>}
        {checkStatus && <ProgressLabel className="text-artifact-progress">{checkStatus}</ProgressLabel>}
        {onRetryCheck && !checkStatus && <span>Image check incomplete</span>}
        {contextLabel && <span className="text-artifact-context">{contextLabel}</span>}
      </span>}
      <span className="text-artifact-metadata">{[image.modelLabel, `${image.width} × ${image.height}`].filter(Boolean).join(" · ")}</span>
    </figcaption>}
    {showFindCaption && <p className="text-find-image-caption" data-find-target>{image.prompt}</p>}
    {source && !failed && !checkStatus && (onRetryCheck || onInclude) ? <div className="text-artifact-actions">
      {onRetryCheck ? <Button variant="secondary" disabled={!canRetryCheck} onClick={(event) => {
        event.currentTarget.closest<HTMLElement>("[data-chat-message]")?.focus({ preventScroll: true });
        onRetryCheck();
      }}>Retry image check</Button> : null}
      {onInclude ? <Button variant="ghost" onClick={onInclude}>Include this image again</Button> : null}
    </div> : null}
  </figure>;
}

export interface TextWorkspaceProps {
  active?: boolean;
  studio: TextStudio;
  thread: TextThread;
  pane: ChatPane;
  focused: boolean;
  split: boolean;
  replyAnnouncementRoot: HTMLDivElement | null;
  onChooseChat: () => void;
  onOpenThreadSearch: () => void;
  onClosePane: () => void;
  onOpenRunningChat: (id: string) => void;
  sidebarCollapsed?: boolean;
  backendFailure?: BackendFailure | null;
  backendRestarting?: boolean;
  onRestartBackend?: () => void;
  onSetupModels: (task: SetupTask, threadId: string) => void;
  onOpenModelLoader: (threadId: string, options?: ChatModelLoaderOptions) => void;
  focusRequested: boolean;
  onFocusRequestHandled: () => void;
  findRequest?: { threadId: string; query: string } | null;
  onFindRequestHandled: () => void;
  imageSourceRequest?: ChatImageSourceRequest | null;
  onImageSourceRequestHandled?: () => void;
  imageGpuAvailable?: boolean;
  onOpenImage: (image: ImageRecord, images: ImageRecord[]) => void;
  onNewChat: () => void;
  onCreateImage: () => void;
  onCreateSpeech: () => void;
  onOpenCompute: () => void;
  onOpenDeveloper?: () => void;
  arenaActive?: boolean;
  arenaRunning?: boolean;
  arenaReplyId?: string;
  arenaReplyPhase?: string | null;
  onToggleArena?: () => void;
}

export function TextWorkspace({ active = true, studio, thread: activeThread, pane, focused, split, replyAnnouncementRoot, onChooseChat, onOpenThreadSearch, onClosePane, onOpenRunningChat,
  sidebarCollapsed = false, backendFailure, backendRestarting, onRestartBackend, onSetupModels, onOpenModelLoader, focusRequested, onFocusRequestHandled,
  findRequest, onFindRequestHandled, imageSourceRequest, onImageSourceRequestHandled, imageGpuAvailable,
  onOpenImage, onNewChat, onCreateImage, onCreateSpeech, onOpenCompute, onOpenDeveloper,
  arenaActive = false, arenaRunning = false, arenaReplyId, arenaReplyPhase, onToggleArena }: TextWorkspaceProps) {
  const { status, statusError, actionError } = studio;
  const busy = studio.busy || arenaRunning;
  const { id: threadId, messages, draftImage, draftContextImage: draftContextName } = activeThread;
  const fieldPrefix = useId() + "-";
  const inspectorId = fieldPrefix + "chat-inspector";
  const deletionStatusId = fieldPrefix + "deletion-status";
  const draftLimitId = fieldPrefix + "draft-limit";
  const stopping = studio.isStopping(activeThread);
  const pendingReplyOutput = studio.pendingReplyOutput(activeThread);
  const documents = activeThread.documents ?? [];
  const [panel, setPanel] = useState<"settings" | "image" | null>(null);
  const [activeArtifact, setActiveArtifact] = useState<ChatArtifact | null>(null);
  const [projectSettingsFolderId, setProjectSettingsFolderId] = useState<string | null>(null);
  const [personaDialogOpen, setPersonaDialogOpen] = useState(false);
  const [personaVersion, setPersonaVersion] = useState(0);
  const [workspaceFiles, setWorkspaceFiles] = useState<ProjectWorkspaceFile[]>([]);
  const activeFolder = activeThread.folderId
    ? studio.folders.find((item) => item.id === activeThread.folderId)
    : undefined;
  const projectSettingsFolder = projectSettingsFolderId
    ? studio.folders.find((item) => item.id === projectSettingsFolderId)
    : undefined;
  useEffect(() => {
    if (pane !== "primary") return;
    const win = window as unknown as { __fernPendingProjectSettingsFolderId?: string | null };
    if (win.__fernPendingProjectSettingsFolderId) {
      setProjectSettingsFolderId(win.__fernPendingProjectSettingsFolderId);
      win.__fernPendingProjectSettingsFolderId = null;
    }
    const onOpenProjectSettings = (event: Event) => {
      const folderId = (event as CustomEvent<{ folderId?: string }>).detail?.folderId;
      if (folderId) {
        win.__fernPendingProjectSettingsFolderId = null;
        setProjectSettingsFolderId(folderId);
      }
    };
    window.addEventListener("fern-open-project-settings", onOpenProjectSettings);
    return () => window.removeEventListener("fern-open-project-settings", onOpenProjectSettings);
  }, [pane]);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    void fetchMcpServers()
      .then((res) => {
        if (alive && Array.isArray(res?.servers)) setMcpServers(res.servers);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [active]);
  const [queuedPrompt, setQueuedPrompt] = useState<{ threadId: string; text: string } | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  useEffect(() => {
    if (!focused) return;
    const onOpenArtifact = (event: Event) => {
      const detail = (event as CustomEvent<ChatArtifact>).detail;
      if (!detail?.source) return;
      setPanel(null);
      setActiveArtifact(detail);
    };
    window.addEventListener("fern-open-artifact", onOpenArtifact);
    return () => window.removeEventListener("fern-open-artifact", onOpenArtifact);
  }, [focused]);
  useEffect(() => {
    setActiveArtifact(null);
  }, [activeThread.id]);
  const inspectorOpen = panel !== null;
  const openModels = useCallback(() => {
    setPanel(null);
    onSetupModels(draftImage || draftContextName ? "chat-vision" : "chat", threadId);
  }, [draftContextName, draftImage, onSetupModels, threadId]);
  const openImageSetup = () => { setPanel(null); onSetupModels("chat-image", activeThread.id); };
  const panelRef = useRef<HTMLElement>(null);
  const panelTrigger = useRef<HTMLButtonElement>(null);
  const findTrigger = useRef<HTMLButtonElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const [findThreadId, setFindThreadId] = useState<string | null>(null);
  const [findInitialQuery, setFindInitialQuery] = useState("");
  const [findRevision, setFindRevision] = useState(0);
  const [findMatch, setFindMatch] = useState<ChatSearchMatch | null>(null);
  const [replyPreviews, setReplyPreviews] = useState<Record<string, string>>({});
  const [savedImageSource, setSavedImageSource] = useState<ChatImageSourceRequest | null>(null);
  const requestedImageSource = active && focused && imageSourceRequest?.source.threadId === threadId ? imageSourceRequest : null;
  const requestedSourceMessageId = requestedImageSource?.source.visibleMessageId;
  const findOpen = findThreadId === activeThread.id;
  const activeMatch = findOpen && !requestedImageSource ? findMatch : null;
  const handledFind = useRef<ChatSearchMatch | null>(null);
  const previousFindPreview = useRef<{ threadId: string; messageId: string } | undefined>(undefined);
  const closeFind = useCallback(() => {
    setFindThreadId(null);
    findTrigger.current?.focus({ preventScroll: true });
  }, []);
  const { feedRef, transcriptRef, historyVisible, followingLatest, showScrollButton, restoreAnchorId, restoreReasoningId, jumpToLatest, keepFollowingTail, revealMessage,
    onScroll, onFocus: onHistoryFocus, onKeyDown: onHistoryKeyDown } = useTextScroll(activeThread.id, { paneFocused: focused });
  const { fieldRef: inputRef, bindField: bindDraftField } = useTextDraftField(`composer:${activeThread.id}`, activeThread.draft, 200);
  const modelActionControl = useRef<HTMLButtonElement | null>(null);
  const bindModelAction = useCallback((button: HTMLButtonElement | null) => {
    if (!button && modelActionControl.current === document.activeElement) inputRef.current?.focus({ preventScroll: true });
    modelActionControl.current = button;
  }, []);
  const stopControl = useRef<HTMLButtonElement | null>(null);
  const bindStopControl = useCallback((button: HTMLButtonElement | null) => {
    // The ref is detached when the control switches back to Send.
    if (!button && stopControl.current === document.activeElement) inputRef.current?.focus({ preventScroll: true });
    stopControl.current = button;
  }, []);
  const scrollLatestControl = useRef<HTMLButtonElement | null>(null);
  const bindScrollLatestControl = useCallback((button: HTMLButtonElement | null) => {
    if (!button && scrollLatestControl.current === document.activeElement) inputRef.current?.focus({ preventScroll: true });
    scrollLatestControl.current = button;
  }, [inputRef]);
  const undoButton = useRef<HTMLButtonElement>(null);
  const focusUndoFor = useRef<string | undefined>(undefined);
  const [focusJump, setFocusJump] = useState<{ threadId: string; messageId: string; block?: "start" } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ threadId: string; messageId: string; versionId?: string } | null>(null);
  const [fileOver, setFileOver] = useState(false);
  const dragDepth = useRef(0);
  const focusBranchId = useRef<string | undefined>(undefined);
  const focusAfterRevision = useRef<string | undefined>(undefined);
  const [editJump, setEditJump] = useState<{ threadId: string; messageId: string } | null>(null);
  useLayoutEffect(() => {
    if (!focused || !focusRequested) return;
    if (findRequest || requestedImageSource || document.activeElement?.closest('[role="menu"], [aria-haspopup="menu"][aria-expanded="true"], [aria-modal="true"]')) {
      onFocusRequestHandled();
      return;
    }
    if (panel) { setPanel(null); return; }
    setFindThreadId(null);
    inputRef.current?.focus({ preventScroll: true });
    onFocusRequestHandled();
  }, [findRequest, focusRequested, focused, onFocusRequestHandled, panel, requestedImageSource]);
  useEffect(() => {
    if (findRequest?.threadId !== activeThread.id) return;
    setPanel(null);
    setFindInitialQuery(findRequest.query);
    setFindThreadId(activeThread.id);
    setFindRevision((value) => value + 1);
    onFindRequestHandled();
  }, [activeThread.id, findRequest, onFindRequestHandled]);
  const loadingJob = status.job.status === "running" && status.job.modelLoad ? status.job : null;
  const loadingHere = loadingJob?.threadId === threadId;
  const startingLoadHere = studio.submittingModelLoad?.threadId === threadId;
  const loadingModel = loadingHere || startingLoadHere;
  const runningHere = status.job.status === "running" && !loadingJob && status.job.threadId === threadId;
  const canFind = activeThread.messages.length > 0 || runningHere;
  useEffect(() => {
    if (!canFind || !focused) return;
    const onFind = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingKey(event) || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f"
        || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      if (findOpen) {
        findInput.current?.focus({ preventScroll: true });
        findInput.current?.select();
      } else {
        setPanel(null);
        setFindInitialQuery("");
        setFindThreadId(activeThread.id);
      }
    };
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, [activeThread.id, canFind, findOpen, focused]);
  const sourceChat = activeThread.sourceThreadId ? studio.threads.find((thread) => thread.id === activeThread.sourceThreadId) : undefined;
  const promptEdit = activeThread.promptEdit;
  const deletions = studio.messageDeletions.get(activeThread.id);
  const deletion = deletions?.at(-1);
  const deletionCount = deletions?.length ?? 0;
  const dismissDeletionLabel = deletionCount > 1 ? "Dismiss undo for all deletions" : "Dismiss deletion notice";
  const { models, residentModel } = status;
  const installedModels = useMemo(() => models.filter((model) => model.installed), [models]);
  const selectedModel = resolveTextModel(status, activeThread) ?? "";
  const modelRecord = models.find((model) => model.id === selectedModel);
  const selected = modelRecord?.installed ? modelRecord : undefined;
  const modelAvailable = !!selected;
  const selectedReadiness = selected ? textModelReadiness(status, selected) : undefined;
  const runtimeMissing = Boolean(selectedReadiness?.runtimeMissing);
  const runtimeInstalling = status.runtimeInstall?.status === "installing";
  const runtimeIssue = selectedReadiness?.detail ?? null;
  const attachment = studio.draftAttachments.get(activeThread.id);
  const attachingImage = attachment?.status === "saving";
  const attachmentRetry = attachment?.status === "failed" ? attachment.retryFile : undefined;
  const hasDraftImage = !!(activeThread.draftImage || activeThread.draftContextImage);
  const incompatibleImages = !selected?.supportsVision && hasDraftImage;
  const lastMessage = activeThread?.messages.at(-1);
  const replaceablePrompt = latestTextPrompt(activeThread.messages);
  const lastPrompt = useMemo(() => messages[messages.map((message) => message.role).lastIndexOf("user")], [messages]);
  const [searchingWeb, setSearchingWeb] = useState(false);
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [readingProjectFile, setReadingProjectFile] = useState(false);
  const refreshStatus = useCallback(() => {
    if (refreshingStatus) return;
    setRefreshingStatus(true);
    void Promise.resolve(studio.refresh()).finally(() => setRefreshingStatus(false));
  }, [refreshingStatus, studio]);
  const promptNeedsVision = !!(lastPrompt?.image || lastPrompt?.includedImage);
  const canRetry = studio.attachmentReady && !searchingWeb && modelAvailable && !runtimeIssue && (selected.supportsVision || !promptNeedsVision);
  const hasPromptLimit = !!selected && selected.format !== "gguf";
  const draftCharacters = useMemo(() => hasPromptLimit && activeThread.draft.length >= PROMPT_COUNT_THRESHOLD
    ? countTextPromptCharacters(activeThread.draft, TEXT_MESSAGE_CHARACTER_LIMIT + 1) : undefined,
  [activeThread.draft, hasPromptLimit]);
  const draftTooLong = (draftCharacters ?? 0) > TEXT_MESSAGE_CHARACTER_LIMIT;
  const revisionTooLong = useMemo(() => hasPromptLimit && textPromptExceedsLimit(promptEdit?.content ?? ""),
    [hasPromptLimit, promptEdit?.content]);
  const canAttach = studio.attachmentReady && !attachingImage && !activeThread.draftContextImage;
  const canAttachDocuments = studio.attachmentReady && !busy && documents.length < MAX_CHAT_DOCUMENTS;
  useEffect(() => { dragDepth.current = 0; setFileOver(false); }, [activeThread.id]);
  const imageModels = status.imageToolModels ?? [];
  const imageModelAvailable = imageModels.some((model) => activeThread?.imageModel === "auto" || activeThread?.imageModel === model.id);
  const canUseImageSetup = studio.computeDevice === "GPU" && imageGpuAvailable !== false;
  const canCreateImage = canUseImageSetup && !runtimeIssue && selected?.supportsVision && selected.supportsTools && imageModelAvailable;
  const phase = runningHere ? status.job.phase ?? "" : "";
  const empty = !activeThread?.messages.length && !runningHere;
  const checking = !studio.statusLoaded && !statusError;
  const catalogError = statusError ?? status.registryError;
  const install = status.modelInstall;
  const installing = isTextModelInstalling(install);
  const repairing = install?.operation === "repair";
  const repairTarget = status.recommendedModels?.find((model) => model.repairModelId && model.repairModelId === selectedModel &&
    (model.format === "gguf" ? status.ggufAvailable === true : status.runtimeAvailable));
  const installName = status.recommendedModels?.find((model) => model.id === install?.modelId)?.name
    ?? models.find((model) => model.id === install?.modelId)?.name;
  const availableAlternatives = installedModels.filter((model) => model.id !== selectedModel && textModelReadiness(status, model).usable);
  const hasAlternativeModel = availableAlternatives.length > 0;
  const hasAlternativeVisionModel = availableAlternatives.some((model) => model.supportsVision);
  const modelSetupAction = {
    label: hasAlternativeModel ? "Choose another model" : "Browse models",
    run: hasAlternativeModel ? () => onOpenModelLoader(threadId) : openModels,
  };
  const unavailableModelAction = repairTarget ? { label: "Repair model", run: openModels }
    : canRelinkTextModel(status, modelRecord) ? { label: "Locate model files", run: () => void studio.importModel("gguf", modelRecord.id) }
    : modelSetupAction;
  const pendingHere = !!activeThread?.pendingJobId && !runningHere;
  const responseHere = runningHere || pendingHere;
  const deferredBusy = useDeferredValue(busy);
  const deferredResponseHere = useDeferredValue(responseHere);
  // Disable these actions immediately. Re-enabling history controls can wait
  // until the final reply and composer have updated.
  const canForkReplies = !busy && !deferredBusy;
  const canDeleteMessages = !responseHere && !deferredResponseHere;
  const displayJobId = activeThread.pendingJobId ?? (runningHere ? status.job.id : null);
  const serviceUnavailable = !!backendFailure || backendRestarting;
  const stopJobId = loadingHere ? loadingJob.id : startingLoadHere ? studio.submittingModelLoad?.id : displayJobId;
  const failedStop = stopJobId && !serviceUnavailable && !stopping && studio.stopFailure?.id === stopJobId ? studio.stopFailure : null;
  const inspectionMessageId = useMemo(() => displayJobId ? messages.find((message) => message.inspectionJobId === displayJobId)?.id : undefined,
    [displayJobId, messages]);
  const liveJob = displayJobId && status.job.id === displayJobId && status.job.threadId === activeThread.id ? status.job : null;
  const restoringReply = pendingHere && !liveJob && !studio.submitting;
  const canStop = (responseHere || loadingHere || (startingLoadHere && status.supportsPendingStop === true))
    && !serviceUnavailable && studio.statusLoaded && !restoringReply;
  const restorationLabel = studio.statusLoaded ? inspectionMessageId ? "Recovering image check…" : "Recovering response…"
    : "Checking for the previous response…";
  const replyContent = pendingReplyOutput?.content || liveJob?.partialText || "";
  const replyReasoning = pendingReplyOutput?.reasoning ?? liveJob?.partialReasoning;
  const replyImages = liveJob?.images ?? pendingReplyOutput?.generatedImages;
  const replyImage = liveJob?.image ?? replyImages?.[0] ?? pendingReplyOutput?.generatedImage;
  const replyToolEvents = liveJob?.toolEvents ?? pendingReplyOutput?.toolEvents;
  useEffect(() => { setDeleteTarget(null); }, [activeThread.id, responseHere]);
  const runningThread = status.job.status === "running" && !loadingJob ? studio.threads.find((thread) => thread.id === status.job.threadId) : undefined;
  const otherResponseThread = responseHere ? undefined : runningThread ?? studio.threads.find((thread) => thread.pendingJobId);
  const reconnecting = !serviceUnavailable && !!statusError && (responseHere || !!otherResponseThread);
  const creatingImage = phase.startsWith("Generating image") || phase.startsWith("Generating an image");
  const replyPaused = runningHere && studio.replyPaused;
  const imageReleaseLabel = phase === "Releasing the image model…"
    ? replyPaused ? "Still releasing the image model…" : phase : null;
  // Image batches publish previews before generation finishes. An existing
  // preview only implies review after the image generation phase ends.
  const checkingImage = responseHere && !serviceUnavailable && !restoringReply && !reconnecting && !stopping && !creatingImage && !imageReleaseLabel &&
    (!!inspectionMessageId || runningHere && (/^Checking (the (generated )?)?image\b/.test(phase) || !!liveJob?.inspection || !!replyImage));
  const inspectionCaption = reconnecting ? (stopping ? "Reconnecting to stop…" : "Reconnecting to check the image…")
    : stopping ? "Stopping image check…" : restoringReply ? restorationLabel : imageReleaseLabel ?? "Checking image…";
  const checkingStarterGpu = studio.computeDevice === "GPU" && status.checkingStarterGpu && !hasDraftImage;
  const starterModel = useMemo(() => {
    if (modelAvailable || !studio.statusLoaded || checkingStarterGpu) return undefined;
    return smallestRecommendedTextDownload(textSetupDownloads(status, hasDraftImage), studio.computeDevice, status.defaultModelId);
  }, [checkingStarterGpu, hasDraftImage, modelAvailable, status, studio.computeDevice, studio.statusLoaded]);
  const starterDeviceName = studio.computeDevice === "CPU" ? "CPU" : starterModel?.verifiedGpuName ?? "local GPU";
  const starterInstall = starterModel && install?.modelId === starterModel.id ? install : undefined;
  const starterSpaceNotice = textModelDownloadSpaceNotice(starterModel);
  const starterRequirements = starterModel && [
    starterModel.minimumFreeBytes === undefined ? null : `${formatTextModelFreeSpace(starterModel.minimumFreeBytes)} free for a fresh install`,
    starterModel.projectorBytes === undefined ? null : `Vision projector · ${formatTextModelDownloadSize(starterModel.projectorBytes)} included`,
  ].filter(Boolean).join(" · ");
  const starterSummaryId = fieldPrefix + "starter-summary";
  const starterRequirementsId = fieldPrefix + "starter-requirements";
  const starterSpaceNoticeId = fieldPrefix + "starter-free-space";
  const showFtueStarter = Boolean(
    empty &&
    starterModel &&
    !modelAvailable &&
    !selectedModel &&
    !checking &&
    !catalogError &&
    !backendFailure &&
    !backendRestarting,
  );
  const modelNotice: ModelReadiness | null = backendFailure
    ? { label: backendFailure.stage === "running" ? backendFailure.message : "Fern couldn’t start its local service.",
        detail: backendFailure.stage === "startup" ? backendFailure.message : undefined, tone: "error",
        action: onRestartBackend ? { label: backendFailure.stage === "running" ? "Restart local service" : "Retry starting Fern", run: onRestartBackend } : undefined }
    : backendRestarting ? { label: "Restarting local service…", tone: "pending" }
    : responseHere || otherResponseThread ? null
    : installing ? { label: `${repairing ? "Repairing" : "Installing"} ${installName ?? "a chat model"}`, detail: install.phase,
        tone: "pending", action: { label: repairing ? "View model repair" : "View model download", run: openModels } }
    : runtimeInstalling ? { label: "Installing model runtime", detail: status.runtimeInstall?.phase ?? "Preparing runtime…", tone: "pending" }
    : studio.modelAction ? { label: studio.modelAction, tone: "pending" }
    : checking ? { label: "Checking local models…", tone: "pending" }
    : catalogError && !modelAvailable ? { label: "Could not check local models.", detail: catalogError, tone: "error",
        action: { label: refreshingStatus ? "Checking…" : "Retry checking models", run: refreshStatus } }
    : install?.status === "failed" && !modelAvailable && (!selectedModel || selectedModel === install.modelId || repairTarget?.id === install.modelId)
      ? { label: repairing ? "Model repair failed." : "Model download failed.", detail: install.error, tone: "error", action: { label: "Open model setup", run: openModels } }
    : install?.status === "paused" && !modelAvailable
      ? { label: repairing ? "Model repair paused." : "Model download paused.", detail: "Downloaded files are kept.",
        action: { label: repairing ? "Resume model repair" : "Resume model download", run: openModels } }
    : selectedModel && !modelAvailable ? { label: modelRecord ? `${modelRecord.name} is unavailable.` : "This chat’s model is unavailable.",
        detail: modelRecord?.error, tone: "error", action: unavailableModelAction }
    : incompatibleImages && !runtimeIssue ? { label: "Choose a vision model or remove the attachment",
        action: { label: "Choose a vision model", run: openModels } }
    : checkingStarterGpu && !modelAvailable ? { label: "Checking GPU compatibility…", tone: "pending" }
    : !modelAvailable ? { label: "Download a local model to start chatting.", action: { label: "Browse models", run: openModels } }
    : runtimeMissing && selected ? {
        label: `${selected.runtimeLabel ?? "Model"} runtime missing`,
        detail: runtimeIssue ?? "Install the required runtime before sending a message.",
        tone: "error",
        action: { label: "Install runtime", run: () => void studio.installRuntime(selected.id, selected.runtimeBackend ?? undefined) },
      }
    : runtimeIssue ? { label: "The selected model can’t run right now.", detail: runtimeIssue, tone: "error", action: modelSetupAction }
    : null;
  const actionErrorHere = actionError && (actionError.threadId ? actionError.threadId === threadId : focused) ? actionError : null;
  const loadAttempt = studio.modelLoadAttempts.get(threadId);
  const failedLoad = loadAttempt?.failure;
  const localError = actionErrorHere ?? (failedLoad && {
    message: failedLoad.message, recovery: "model-load" as const, modelId: loadAttempt.settings.modelId, code: failedLoad.code,
  });
  const gpuSelected = studio.computeDevice === "GPU";
  const loadNeedsCompute = gpuSelected && localError?.recovery === "model-load" && isTextGpuUnavailable(localError.code);
  const catalogNotice = reconnecting || modelNotice?.tone === "error" ? null : catalogError;
  const undoBlocked = responseHere;
  const startingLabel = replyPaused ? "Still starting the response…" : "Starting response…";
  const reportingModelSetup = /^(Preparing (?:Apple|Metal) GPU|Checking model memory|Loading model weights|Preparing model context|Warming up model)…$/.test(phase);
  const statusLabel = serviceUnavailable && responseHere ? "Response interrupted."
    : reconnecting ? stopping ? "Reconnecting to stop…" : "Reconnecting to the text runtime…"
    : stopping ? "Stopping…"
    : restoringReply ? restorationLabel
    : pendingHere ? liveJob && liveJob.status !== "idle" ? "Finishing response…" : "Starting response…"
    : phase === "Queued…" || phase === "Starting the text worker…" ? startingLabel
    : creatingImage ? "Creating an image…"
    : imageReleaseLabel ? imageReleaseLabel
    : phase.startsWith("Finding document") ? phase
    : phase.includes("Compacting") ? replyPaused ? "Still summarizing earlier messages…" : "Summarizing earlier messages…"
    : /download/i.test(phase) ? replyPaused ? "Still downloading the text runtime…" : "Downloading the text runtime…"
    : phase.startsWith("Checking hardware") ? replyPaused ? "Still checking hardware…" : "Checking hardware…"
    : reportingModelSetup ? replyPaused ? `Still ${phase.charAt(0).toLowerCase()}${phase.slice(1)}` : phase
    : /^loading/i.test(phase) ? replyPaused ? "Still loading the model…" : "Loading model…" : null;
  const hasReplyContent = !!replyContent.trim();
  const hasReplyReasoning = !!replyReasoning?.trim();
  const waitingLabel = phase.startsWith("Processing prompt")
    ? replyPaused ? phase.replace("Processing prompt", "Still processing prompt") : phase
    : phase.startsWith("Waiting for") ? replyPaused ? "Still waiting for the first token…" : "Waiting for the first token…"
    : phase === "Preparing conversation…" || phase === "Model ready. Preparing the conversation…"
      ? replyPaused ? "Still preparing the conversation…" : "Preparing conversation…"
      : startingLabel;
  const replyProgress = useMemo<TextReplyProgress>(() => checkingImage ? { kind: "image-check", label: "Checking the image…" }
    : statusLabel ? { kind: "status", label: statusLabel }
    : hasReplyContent ? { kind: "answer", label: replyPaused ? "Waiting for more text…" : "Responding…" }
    : hasReplyReasoning ? { kind: "reasoning", label: replyPaused ? "Still reasoning…" : "Reasoning…" }
    : { kind: "status", label: waitingLabel },
  [checkingImage, hasReplyContent, hasReplyReasoning, replyPaused, statusLabel, waitingLabel]);
  const unavailableReason = modelNotice?.label ?? (!modelAvailable ? "Choose an installed model to send" : incompatibleImages ? "Choose a vision model or remove the attachment" : "");
  const activity = responseHere ? replyProgress.label
    : loadingJob && !serviceUnavailable ? statusError ? "Reconnecting to the model load…"
      : loadingJob.phase === "Stopping generation…" || (loadingHere && stopping) ? "Cancelling model load…"
      : loadingJob.phase || "Loading model…"
    : startingLoadHere ? stopping ? "Cancelling model load…" : "Preparing model…"
    : reconnecting ? "Reconnecting to the running chat…"
    : searchingWeb ? "Searching web…"
    : readingProjectFile ? "Reading project file…"
    : studio.attachingDocument ? "Reading documents…"
    : otherResponseThread ? runningThread ? "A response is running in another chat" : "A response is starting in another chat" : "";
  const streamId = displayJobId && !liveJob?.inspection && !inspectionMessageId ? `response-${displayJobId}` : null;
  const replyStartedAt = (liveJob?.startedAt ?? 0) * 1000;
  const replyModelName = models.find((model) => model.id === liveJob?.modelId)?.name ?? selected?.name;
  const streamingMessage = useMemo<TextMessage | null>(() => streamId ? {
    id: streamId, jobId: displayJobId ?? undefined, role: "assistant", createdAt: replyStartedAt,
    modelName: replyModelName,
    content: replyContent,
    reasoning: replyReasoning,
    toolEvents: replyToolEvents,
    generatedImage: replyImage,
    generatedImages: replyImages,
  } : null, [displayJobId, replyContent, replyImage, replyImages, replyModelName, replyReasoning, replyStartedAt, replyToolEvents, streamId]);
  const foundMessageId = activeMatch?.savedPromptId ? undefined : activeMatch?.messageId;
  const foundVersionId = foundMessageId ? activeMatch?.versionId : undefined;
  const displayMessages = useMemo(() => {
    if (!foundVersionId && !Object.keys(replyPreviews).length) return messages;
    return messages.map((message) => {
      if (!message.alternatives?.length || message.id === requestedSourceMessageId) return message;
      const previewId = foundMessageId === message.id ? foundVersionId : replyPreviews[`${threadId}:${message.id}`];
      return showReplyVersion(message, previewId);
    });
  }, [foundMessageId, foundVersionId, messages, replyPreviews, requestedSourceMessageId, threadId]);
  const committedTranscript = useRef<StoredTranscript | null>(null);
  const storedTranscript = useMemo<StoredTranscript>(() => {
    const previous = committedTranscript.current;
    let unchanged = 0;
    if (previous?.threadId === threadId) {
      const limit = Math.min(displayMessages.length, previous.display.length);
      while (unchanged < limit && messages[unchanged] === previous.messages[unchanged] &&
          displayMessages[unchanged] === previous.display[unchanged]) unchanged += 1;
    }
    // A row's context notice depends on the last stored answer before it.
    let lastAnswer = unchanged - 1;
    while (lastAnswer >= 0 && messages[lastAnswer].role !== "assistant") lastAnswer -= 1;
    const previousRequest = messages[lastAnswer]?.requestContext;
    const previousContext = messages[lastAnswer]?.metrics?.context;
    let previouslyTrimmed = !!(previousRequest?.omittedMessages || previousRequest?.shortenedMessages ||
      previousRequest?.omittedAttachments || previousContext?.omittedMessages);
    let previouslySummarized = !!previousContext?.compactedMessages;
    let previouslyOmittedImages = !!previousContext?.omittedImages;
    let previouslyUnavailableImages = !!previousContext?.unavailableImages;
    const rows = previous?.rows.slice(0, unchanged) ?? [];
    for (let index = unchanged; index < displayMessages.length; index += 1) {
      const message = displayMessages[index];
      const stored = messages[index];
      const context = stored.requestContext;
      const runtimeContext = stored.metrics?.context;
      const trimmed = !!(context?.omittedMessages || context?.shortenedMessages || context?.omittedAttachments || runtimeContext?.omittedMessages);
      const summarized = !!runtimeContext?.compactedMessages;
      const omittedImages = !!runtimeContext?.omittedImages;
      const unavailableImages = !!runtimeContext?.unavailableImages;
      const contextChanged = (trimmed && !previouslyTrimmed) || (summarized && !previouslySummarized) ||
        (omittedImages && !previouslyOmittedImages) || (unavailableImages && !previouslyUnavailableImages);
      if (stored.role === "assistant") {
        previouslyTrimmed = trimmed;
        previouslySummarized = summarized;
        previouslyOmittedImages = omittedImages;
        previouslyUnavailableImages = unavailableImages;
      }
      const versionAnchor = message.alternatives?.length ? replyVersions(message)[0].id : message.id;
      rows.push({ message, messageId: stored.id, contextChanged, key: `${threadId}:${versionAnchor}`, estimatedHeight: estimateTextRowHeight(message) });
    }
    return { threadId, messages, display: displayMessages, rows };
  }, [threadId, messages, displayMessages]);
  useLayoutEffect(() => { committedTranscript.current = storedTranscript; }, [storedTranscript]);
  const storedRows = storedTranscript.rows;
  // Retry leaves the selected answer in history until its replacement settles.
  // Keep that answer's row mounted across the wait, stream, and final version.
  const retryRow = streamId && lastMessage?.role === "assistant" ? storedRows.at(-1) : undefined;
  const showPreviousReply = !!retryRow && (
    (!hasReplyContent && !hasReplyReasoning && !replyImage) || activeMatch?.messageId === retryRow.messageId ||
    requestedSourceMessageId === retryRow.messageId
  );
  const liveKey = streamId ? retryRow?.key ?? `${threadId}:${streamId}` : undefined;
  const liveMessageId = showPreviousReply ? retryRow?.messageId : streamId;
  const latestReplyId = liveMessageId ?? (lastMessage?.role === "assistant" ? lastMessage.id : undefined);
  const transcript = useMemo(() => {
    if (!liveKey || !liveMessageId) return storedRows;
    return [...(retryRow ? storedRows.slice(0, -1) : storedRows), { key: liveKey, messageId: liveMessageId, estimatedHeight: 0 }];
  }, [liveKey, liveMessageId, retryRow, storedRows]);
  const windowed = transcript.length > TEXT_TRANSCRIPT_WINDOW_THRESHOLD;
  const requestedEdit = editJump?.threadId === activeThread.id && editJump.messageId === promptEdit?.messageId ? editJump.messageId : undefined;
  const requestedFocus = focusJump?.threadId === activeThread.id ? focusJump : null;
  const requestedMessageId = requestedFocus?.messageId;
  const focusedMessageId = requestedMessageId && (requestedMessageId === liveMessageId ? liveMessageId
    : messages.find((message) => matchesTextMessage(message, requestedMessageId))?.id);
  const revealId = requestedSourceMessageId ?? focusedMessageId ?? requestedEdit ?? activeMatch?.messageId;
  const revealIndex = revealId ? transcript.findIndex(({ messageId }) => messageId === revealId) : -1;
  const revealKey = transcript[revealIndex]?.key;
  const restoreIndex = useMemo(() => restoreAnchorId ? transcript.findIndex(({ messageId }, index) =>
    messageId === restoreAnchorId || messages[index]?.id === restoreAnchorId,
  ) : -1, [messages, restoreAnchorId, transcript]);

  useLayoutEffect(() => {
    if (requestedImageSource) {
      if (requestedSourceMessageId && (!historyVisible || !feedRef.current?.clientHeight)) return;
      previousFindPreview.current = undefined;
      handledFind.current = null;
      setFindThreadId(null);
      setPanel(null);
      setFocusJump(null);
      setEditJump(null);
      const row = requestedSourceMessageId && feedRef.current?.querySelector(`[data-chat-message="${CSS.escape(requestedSourceMessageId)}"]`);
      const artifact = row ? row.querySelector<HTMLElement>(`[data-chat-image="${CSS.escape(requestedImageSource.source.image.name)}"]`) : null;
      if (artifact && requestedSourceMessageId) {
        const key = `${threadId}:${requestedSourceMessageId}`;
        setReplyPreviews((current) => {
          const { [key]: chosen, ...rest } = current;
          return chosen ? rest : current;
        });
        revealMessage(requestedSourceMessageId);
        artifact.scrollIntoView({ block: "nearest" });
        const control = artifact.querySelector<HTMLElement>("button.text-generated-image, .text-generated-unavailable button");
        (control ?? artifact).focus({ preventScroll: true });
      } else {
        setSavedImageSource(requestedImageSource);
      }
      onImageSourceRequestHandled?.();
      return;
    }
    const previous = previousFindPreview.current;
    const find = !focusedMessageId && !requestedEdit ? activeMatch : null;
    if (find && (!historyVisible || !feedRef.current?.clientHeight)) return;
    const shouldScroll = !find || handledFind.current !== find;
    if (!find) handledFind.current = null;
    const preview = find && (find.savedPromptId || find.versionId !== find.messageId || find.section !== "body" || promptEdit?.messageId === find.messageId);
    previousFindPreview.current = preview && revealId ? { threadId: activeThread.id, messageId: revealId } : undefined;
    const stopWatching = revealId ? revealMessage(revealId, find ?? undefined, requestedFocus?.block, shouldScroll,
      find ? () => { handledFind.current = find; } : undefined) : undefined;
    if (!revealId && previous?.threadId === activeThread.id) revealMessage(previous.messageId);
    if (focusedMessageId) {
      feedRef.current?.querySelector<HTMLElement>(`[data-chat-message="${CSS.escape(focusedMessageId)}"]`)?.focus({ preventScroll: true });
      setFocusJump(null);
    }
    return stopWatching;
  }, [activeMatch, activeThread.id, feedRef, focusedMessageId, historyVisible, onImageSourceRequestHandled, promptEdit?.messageId,
    requestedEdit, requestedFocus?.block, requestedImageSource, requestedSourceMessageId, revealId, revealIndex, revealKey,
    revealMessage, threadId, windowed]);

  useLayoutEffect(() => {
    if (!deletion || focusUndoFor.current !== activeThread.id) return;
    focusUndoFor.current = undefined;
    undoButton.current?.focus({ preventScroll: true });
  }, [activeThread.id, deletion]);

  useLayoutEffect(() => {
    const openedBranch = focusBranchId.current === activeThread.id;
    const sentRevision = focusAfterRevision.current === activeThread.id && !promptEdit;
    if (!openedBranch && !sentRevision) return;
    if (openedBranch) focusBranchId.current = undefined;
    if (sentRevision) focusAfterRevision.current = undefined;
    inputRef.current?.focus({ preventScroll: true });
  }, [activeThread.id, promptEdit]);

  const closePanel = () => {
    setPanel(null);
    panelTrigger.current?.focus();
  };

  useEffect(() => {
    if (focused && inspectorOpen) panelRef.current?.focus();
  }, [focused, inspectorOpen]);

  const openRecoverySetting = useCallback((target: "context" | "model") => {
    onOpenModelLoader(threadId, { focusContext: target === "context" });
  }, [onOpenModelLoader, threadId]);
  const openComposerModelLoader = useCallback(() => onOpenModelLoader(threadId), [onOpenModelLoader, threadId]);

  const [fetchingUrl, setFetchingUrl] = useState(false);
  const canSend = studio.attachmentReady && !busy && !attachingImage && !searchingWeb && modelAvailable && !runtimeIssue && !incompatibleImages && !draftTooLong && (!!activeThread.draft.trim() || hasDraftImage);
  const voiceMode = useVoiceMode();
  const voice = useVoiceDictation(useCallback((spoken: string) => {
    if (voiceMode.enabled && !busy && modelAvailable && !runtimeIssue) {
      jumpToLatest();
      void studio.send(activeThread.id, spoken);
      return;
    }
    const existing = activeThread.draft;
    const sep = existing && !/\s$/.test(existing) ? " " : "";
    studio.updateThread(activeThread.id, { draft: `${existing}${sep}${spoken}` });
    inputRef.current?.focus({ preventScroll: true });
  }, [activeThread.draft, activeThread.id, busy, jumpToLatest, modelAvailable, runtimeIssue, studio, voiceMode.enabled]));

  // Stop active TTS / mic when Chat workspace is hidden, and prevent thread switches from speaking historical replies.
  useEffect(() => {
    if (!active) {
      voiceMode.stopSpeaking();
      voice.stop();
    }
  }, [active, voice, voiceMode]);

  useEffect(() => {
    voiceMode.markSpoken(lastMessage?.id ?? null);
    voiceMode.stopSpeaking();
  }, [activeThread.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Speak settled assistant replies aloud and auto-listen for the next turn when Voice Mode is enabled.
  useEffect(() => {
    if (!active || !voiceMode.enabled || busy || runningHere) return;
    if (lastMessage?.role === "assistant" && lastMessage.status === "complete" && lastMessage.content.trim()) {
      voiceMode.speakReply(lastMessage.id, lastMessage.content, () => {
        if (active && voiceMode.enabled && !voice.recording && !voice.transcribing) {
          void voice.start();
        }
      });
    }
  }, [active, busy, lastMessage, runningHere, voice, voiceMode]);

  const toggleVoiceMode = useCallback(() => {
    voiceMode.toggle(lastMessage?.id ?? null);
  }, [lastMessage?.id, voiceMode]);

  useEffect(() => {
    if (!focused) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        voice.toggle();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [focused, voice]);

  const detectedDraftUrl = useMemo(() => {
    const match = activeThread.draft.match(/https?:\/\/[^\s<>)"']+/i);
    if (!match) return null;
    try {
      const parsed = new URL(match[0]);
      return { url: parsed.href, host: parsed.hostname };
    } catch {
      return null;
    }
  }, [activeThread.draft]);

  const attachFetchedUrl = async (url: string, host: string) => {
    if (fetchingUrl || busy) return;
    setFetchingUrl(true);
    try {
      const res = await fetchUrlMarkdown(url);
      const safeName = `${host.replace(/[^a-z0-9.-]+/gi, "_")}.md`;
      const header = `# ${res.title}\nSource: ${res.url}\n\n`;
      const file = new File([`${header}${res.markdown}`], safeName, { type: "text/markdown" });
      const attached = await studio.attachDocuments(threadId, [file]);
      if (attached) {
        notify(`Fetched ${res.title} (${res.chars.toLocaleString()} chars) as context.`);
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not fetch URL.", "error");
    } finally {
      setFetchingUrl(false);
    }
  };

  const submit = () => {
    const rawDraft = activeThread.draft;
    if (responseHere && rawDraft.trim() && !draftTooLong && !hasDraftImage) {
      setQueuedPrompt({ threadId: activeThread.id, text: rawDraft.trim() });
      studio.updateThread(activeThread.id, { draft: "" });
      inputRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!canSend || searchingWeb) return;
    jumpToLatest();
    inputRef.current?.focus({ preventScroll: true });
    if (activeThread.webGrounding && rawDraft.trim()) {
      setSearchingWeb(true);
      void searchWebLocal(rawDraft.trim(), 5)
        .then((res) => {
          if (res.results?.length) {
            const cites = res.results
              .map((item, idx) => `[${idx + 1}] ${item.title} (${item.url})\n${item.snippet}`)
              .join("\n\n");
            const webContext = `Web search context (cite sources inline as [1], [2], etc. when relevant):\n${cites}`;
            void studio.send(activeThread.id, rawDraft, undefined, { webSources: res.results, webContext });
          } else {
            void studio.send(activeThread.id, rawDraft);
          }
        })
        .catch(() => {
          notify("Web search unavailable — sending locally without web context.", "info");
          void studio.send(activeThread.id, rawDraft);
        })
        .finally(() => setSearchingWeb(false));
      return;
    }
    void studio.send(activeThread.id, rawDraft);
  };

  const activeQueued = queuedPrompt?.threadId === activeThread.id ? queuedPrompt : null;
  useEffect(() => {
    if (!activeQueued || busy || responseHere || !studio.attachmentReady || !modelAvailable || !!runtimeIssue) return;
    const nextText = activeQueued.text;
    setQueuedPrompt(null);
    jumpToLatest();
    void studio.send(activeThread.id, nextText);
  }, [activeQueued, activeThread.id, busy, jumpToLatest, modelAvailable, responseHere, runtimeIssue, studio]);

  const stageAttachment = useCallback((files: File[]) => {
    if (!files.length) return;
    inputRef.current?.focus({ preventScroll: true });
    void studio.attachImages(threadId, files);
  }, [inputRef, studio.attachImages, threadId]);
  const stageDocuments = useCallback((files: File[], replacementId?: string) => {
    if (!files.length) return;
    inputRef.current?.focus({ preventScroll: true });
    void studio.attachDocuments(threadId, files, replacementId);
  }, [inputRef, studio.attachDocuments, threadId]);
  const changeMode = useCallback((mode: TextMode) => {
    studio.updateThread(threadId, { mode, ...(mode === "reasoning" && activeThread.maxNewTokens === 512 ? { maxNewTokens: 1024 } : {}) });
  }, [activeThread.maxNewTokens, studio.updateThread, threadId]);
  const changeModel = useCallback((id: string) => studio.selectModel(threadId, id), [studio.selectModel, threadId]);

  const retry = useCallback(() => {
    jumpToLatest();
    inputRef.current?.focus({ preventScroll: true });
    if (activeThread.webGrounding) {
      const lastUserMsg = [...activeThread.messages].reverse().find((m) => m.role === "user" && m.content.trim());
      if (lastUserMsg) {
        setSearchingWeb(true);
        void searchWebLocal(lastUserMsg.content.trim(), 5)
          .then((res) => {
            if (res.results?.length) {
              const cites = res.results
                .map((item, idx) => `[${idx + 1}] ${item.title} (${item.url})\n${item.snippet}`)
                .join("\n\n");
              const webContext = `Web search context (cite sources inline as [1], [2], etc. when relevant):\n${cites}`;
              void studio.retry(activeThread.id, { webSources: res.results, webContext });
            } else {
              void studio.retry(activeThread.id);
            }
          })
          .catch(() => {
            notify("Web search unavailable — retrying locally without web context.", "info");
            void studio.retry(activeThread.id);
          })
          .finally(() => setSearchingWeb(false));
        return;
      }
    }
    void studio.retry(activeThread.id);
  }, [activeThread.id, activeThread.messages, activeThread.webGrounding, inputRef, jumpToLatest, studio.retry]);
  const continueReply = useCallback((id: string) => {
    jumpToLatest();
    inputRef.current?.focus({ preventScroll: true });
    void studio.continueReply(activeThread.id, id);
  }, [activeThread.id, inputRef, jumpToLatest, studio.continueReply]);
  const stopFromComposer = useCallback(() => {
    setQueuedPrompt((current) => (current?.threadId === threadId ? null : current));
    inputRef.current?.focus({ preventScroll: true });
    studio.stop(threadId);
  }, [inputRef, studio.stop, threadId]);

  const selectVersion = useCallback((messageId: string, versionId: string) => {
    if (messageId === lastMessage?.id) {
      studio.selectReply(activeThread.id, messageId, versionId);
      return;
    }
    setReplyPreviews((current) => ({ ...current, [`${activeThread.id}:${messageId}`]: versionId }));
  }, [activeThread.id, lastMessage?.id, studio.selectReply]);

  const branchReply = useCallback((message: TextMessage) => {
    setPanel(null);
    focusBranchId.current = studio.copyThread(activeThread.id, message.id);
  }, [activeThread.id, studio.copyThread]);
  const forkReply = useCallback((message: TextMessage) => {
    studio.copyThread(activeThread.id, message.id, true);
  }, [activeThread.id, studio.copyThread]);
  const editMessage = useCallback((message: TextMessage) => {
    setDeleteTarget(null);
    revealMessage(message.id);
    setEditJump({ threadId: activeThread.id, messageId: message.id });
    studio.updateThread(activeThread.id, { promptEdit: { messageId: message.id, content: message.content } });
  }, [activeThread.id, revealMessage, studio.updateThread]);
  const clearEditFocus = useCallback(() => setEditJump(null), []);
  const applyRevision = useCallback((sendNow: boolean) => {
    if (!promptEdit) return;
    setPanel(null);
    const action = !sendNow ? "draft" : promptEdit.messageId === replaceablePrompt?.id ? "replace" : "branch";
    const chatId = studio.revisePrompt(activeThread.id, promptEdit.messageId, promptEdit.content, action);
    if (action === "replace" && chatId) {
      focusAfterRevision.current = chatId;
      setFindThreadId(null);
      jumpToLatest();
    } else if (chatId) focusBranchId.current = chatId;
  }, [activeThread.id, jumpToLatest, promptEdit, replaceablePrompt?.id, studio.revisePrompt]);
  const resendRevision = useCallback(() => {
    if (!promptEdit) return;
    setPanel(null);
    setFindThreadId(null);
    focusAfterRevision.current = threadId;
    jumpToLatest();
    void studio.send(threadId, promptEdit.content, promptEdit.messageId);
  }, [jumpToLatest, promptEdit, studio.send, threadId]);
  const requestDelete = useCallback((messageId: string | null, versionId?: string) => {
    setDeleteTarget(messageId ? { threadId: activeThread.id, messageId, versionId } : null);
  }, [activeThread.id]);
  const deleteMessage = useCallback((id: string, versionId?: string) => {
    setDeleteTarget(null);
    focusUndoFor.current = activeThread.id;
    studio.deleteMessage(activeThread.id, id, versionId);
  }, [activeThread.id, studio.deleteMessage]);
  const undoDeletion = () => {
    if (!deletion || undoBlocked) return;
    studio.undoMessageDeletion(activeThread.id);
    setFindThreadId(null);
    if (deletion.snapshotId) {
      inputRef.current?.focus({ preventScroll: true });
      const restored = deletion.replyVersion ? "Reply version" : deletion.messages.length > 1 ? "Message and reply"
        : deletion.messages[0].role === "assistant" ? "Reply" : "Message";
      notify(`${restored} restored in conversation history.`);
      return;
    }
    const prompt = activeThread.messages.find((message) => message.id === deletion.beforeId);
    const savedPrompt = prompt && savedVersionForDeletedReply(prompt, deletion) ? prompt : undefined;
    const survivor = deletion.replyVersion?.survivingId;
    const restoredId = deletion.messages[0].id;
    if (!survivor || savedPrompt || messages.some((message) => matchesTextMessage(message, survivor) || matchesTextMessage(message, restoredId))) {
      setFocusJump({ threadId: activeThread.id, messageId: savedPrompt?.id ?? restoredId });
    } else {
      inputRef.current?.focus({ preventScroll: true });
    }
    if (savedPrompt) notify("Reply restored to Prompt versions.");
  };
  const undoFromKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!deletion || undoBlocked || deleteTarget || event.defaultPrevented || event.repeat ||
        !matchesShortcut(event.nativeEvent, chatUndoShortcut)) return;
    const target = event.target;
    if (!(target instanceof Element) || !event.currentTarget.contains(target) ||
        target.closest("input, textarea, select, [contenteditable], .text-prompt-editor")) return;
    event.preventDefault();
    undoDeletion();
  };
  const dismissDeletion = () => {
    if (!deletion) return;
    studio.dismissMessageDeletion(activeThread.id);
    const feed = feedRef.current;
    if (!showScrollButton || !feed) {
      inputRef.current?.focus({ preventScroll: true });
      return;
    }
    const viewport = feed.getBoundingClientRect();
    const visible = [...feed.querySelectorAll<HTMLElement>("[data-chat-message]")].filter((row) => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    });
    for (const id of [deletion.replyVersion?.survivingId, deletion.afterId, deletion.beforeId]) {
      if (!id) continue;
      const message = activeThread.messages.find((item) => matchesTextMessage(item, id));
      const neighbor = visible.find((row) => row.dataset.chatMessage === message?.id);
      if (neighbor) { neighbor.focus({ preventScroll: true }); return; }
    }
    (visible[0] ?? feed).focus({ preventScroll: true });
  };

  const savedImages = useMemo(() => {
    const images: ImageRecord[] = [];
    for (const message of displayMessages) {
      if (!message.generatedImage && !message.generatedImages?.length) continue;
      for (const image of messageImages(message)) images.push(chatImageRecord(image, message.createdAt));
    }
    return images;
  }, [displayMessages]);
  const imageCollection = useMemo(() => {
    if (!streamId || (!replyImage && !replyImages?.length)) return savedImages;
    const liveImages = replyImages?.length ? replyImages : replyImage ? [replyImage] : [];
    return [...savedImages, ...liveImages.filter((image) => !savedImages.some((saved) => saved.name === image.name))
      .map((image) => chatImageRecord(image, replyStartedAt))];
  }, [replyImage, replyImages, replyStartedAt, savedImages, streamId]);
  const draftArtifact = findChatImage(activeThread, activeThread.draftContextImage);
  const draftContextImage = imageCollection.find((image) => image.name === activeThread.draftContextImage) ?? (draftArtifact && chatImageRecord(draftArtifact, 0));
  const latestContext = useMemo(() => [...messages].reverse().find((message) => message.status === "complete")?.metrics?.context, [messages]);
  const tokenLimits = chatTokenLimits(activeThread, selected);

  const slashMatch = useMemo(() => {
    if (busy || slashDismissed || !activeThread.draft.startsWith("/") || /\s/.test(activeThread.draft)) return null;
    return activeThread.draft.slice(1).toLowerCase();
  }, [activeThread.draft, busy, slashDismissed]);
  const slashCommands = useMemo(() => {
    if (slashMatch === null) return [];
    const all = [
      ...(selected?.supportsReasoning ? [
        { name: "/reasoning", description: "Switch response mode to Reasoning", run: () => { changeMode("reasoning"); notify("Switched to Reasoning mode."); } },
        { name: "/instant", description: "Switch response mode to Instant", run: () => { changeMode("instant"); notify("Switched to Instant mode."); } },
      ] : []),
      { name: "/models", description: "Open Text Model Library & Hugging Face discovery", run: () => window.dispatchEvent(new CustomEvent("fern-models", { detail: "text" })) },
      { name: "/developer", description: "Open Local AI Server, telemetry & MCP tools", run: () => window.dispatchEvent(new CustomEvent("fern-developer")) },
      ...(messages.length ? [
        { name: "/export", description: "Copy chat transcript as Markdown", run: () => void studio.exportTranscript(activeThread.id, "clipboard") },
      ] : []),
      ...(status.supportsModelUnload && residentModel ? [
        { name: "/unload", description: "Unload resident model from memory", run: () => void studio.unloadModel(residentModel.modelId, activeThread.id) },
      ] : []),
      { name: "/new", description: "Start a new chat thread", run: () => onNewChat() },
      { name: "/clear", description: "Clear the current message draft", run: () => {} },
      { name: "/persona:manage", description: "Create, apply, or delete custom chat personas", run: () => setPersonaDialogOpen(true) },
      ...loadChatPersonas().map((persona) => ({
        name: `/persona:${persona.slug}`,
        description: `${persona.name} — ${persona.description}`,
        run: () => {
          studio.updateThread(activeThread.id, { systemPrompt: persona.systemPrompt });
          notify(`Applied "${persona.name}" persona to this chat.`);
        },
      })),
    ];
    return all.filter((cmd) => cmd.name.slice(1).includes(slashMatch));
  }, [activeThread.id, changeMode, messages.length, onNewChat, personaVersion, residentModel, selected?.supportsReasoning, slashMatch, status.supportsModelUnload, studio]);
  useEffect(() => {
    setSlashDismissed(false);
    setMentionDismissed(false);
  }, [activeThread.draft, activeThread.id]);
  useEffect(() => {
    setSlashIndex(0);
  }, [slashMatch]);
  const runSlashCommand = useCallback((cmd: { name: string; run: () => void }) => {
    studio.updateThread(activeThread.id, { draft: "" });
    cmd.run();
    inputRef.current?.focus({ preventScroll: true });
  }, [activeThread.id, inputRef, studio]);

  const handleToggleMcpServer = useCallback((name: string) => {
    const current = activeThread.mcpServers ?? [];
    const next = current.includes(name) ? current.filter((item) => item !== name) : [...current, name];
    studio.updateThread(threadId, { mcpServers: next.length ? next : undefined });
  }, [activeThread.mcpServers, studio.updateThread, threadId]);

  const handleToggleWebGrounding = useCallback(() => {
    studio.updateThread(threadId, { webGrounding: !activeThread.webGrounding });
  }, [activeThread.webGrounding, studio.updateThread, threadId]);

  const handleClearDraft = useCallback(() => {
    studio.updateThread(threadId, { draft: "" });
    inputRef.current?.focus({ preventScroll: true });
  }, [inputRef, studio.updateThread, threadId]);

  // @ mentions popover for attached documents, project workspace files & installed models
  const mentionMatch = useMemo(() => {
    if (busy || mentionDismissed || slashMatch !== null) return null;
    const match = activeThread.draft.match(/(?:^|\s)@([^\s@]{0,32})$/);
    if (!match) return null;
    return { query: match[1].toLowerCase(), tokenLength: match[1].length + 1 };
  }, [activeThread.draft, busy, mentionDismissed, slashMatch]);
  useEffect(() => {
    const root = activeFolder?.workspacePath?.trim();
    if (!mentionMatch || !root) {
      setWorkspaceFiles([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void listProjectFiles(root, mentionMatch.query, 10)
        .then((res) => {
          if (!cancelled && Array.isArray(res?.files)) setWorkspaceFiles(res.files);
        })
        .catch(() => {
          if (!cancelled) setWorkspaceFiles([]);
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeFolder?.workspacePath, mentionMatch]);
  const mentionItems = useMemo(() => {
    if (!mentionMatch) return [];
    const q = mentionMatch.query;
    const items: Array<{ key: string; kind: "doc" | "file" | "model"; label: string; detail: string; apply: () => void }> = [];
    for (const doc of documents) {
      if (!q || doc.name.toLowerCase().includes(q)) {
        items.push({
          key: `doc:${doc.id}`,
          kind: "doc",
          label: `@${doc.name}`,
          detail: "Attached document",
          apply: () => {
            const prefix = activeThread.draft.slice(0, activeThread.draft.length - mentionMatch.tokenLength);
            studio.updateThread(activeThread.id, { draft: `${prefix}"${doc.name}" ` });
            inputRef.current?.focus({ preventScroll: true });
          },
        });
      }
    }
    const workspaceRoot = activeFolder?.workspacePath?.trim();
    if (workspaceRoot) {
      for (const wf of workspaceFiles) {
        items.push({
          key: `file:${wf.path}`,
          kind: "file",
          label: `@${wf.path}`,
          detail: "Project file · attach",
          apply: () => {
            if (readingProjectFile) return;
            const prefix = activeThread.draft.slice(0, activeThread.draft.length - mentionMatch.tokenLength);
            inputRef.current?.focus({ preventScroll: true });
            setReadingProjectFile(true);
            void readProjectFile(workspaceRoot, wf.path)
              .then(async (res) => {
                const ext = res.name.includes(".") ? res.name.split(".").pop()?.toLowerCase() ?? "" : "";
                const alreadySupported = ext === "md" || ext === "txt";
                const safeName = alreadySupported
                  ? res.name
                  : `${res.path.replace(/[\\/]+/g, "__")}.md`;
                const truncatedNote = res.truncated ? "\n\n_(Truncated to 120 KB limit.)_" : "";
                const body = alreadySupported
                  ? `${res.content}${truncatedNote}`
                  : `# ${res.path}\n\n\`\`\`${ext}\n${res.content}\n\`\`\`${truncatedNote}\n`;
                const file = new File([body], safeName, { type: "text/markdown" });
                const attached = await studio.attachDocuments(threadId, [file]);
                if (attached) {
                  studio.updateThread(activeThread.id, { draft: `${prefix}"${wf.path}" ` });
                  notify(
                    res.truncated
                      ? `Attached ${res.path} (truncated to 120 KB) from project workspace.`
                      : `Attached ${res.path} from project workspace.`,
                  );
                }
              })
              .catch((err) => {
                notify(err instanceof Error ? err.message : `Could not read ${wf.path}.`, "error");
              })
              .finally(() => setReadingProjectFile(false));
          },
        });
      }
    }
    for (const m of installedModels) {
      if (!q || m.name.toLowerCase().includes(q)) {
        items.push({
          key: `model:${m.id}`,
          kind: "model",
          label: `@${m.name}`,
          detail: m.id === selectedModel ? "Active model" : "Switch chat model",
          apply: () => {
            const prefix = activeThread.draft.slice(0, activeThread.draft.length - mentionMatch.tokenLength);
            studio.updateThread(activeThread.id, { draft: prefix });
            changeModel(m.id);
            notify(`Switched chat model to ${m.name}.`);
            inputRef.current?.focus({ preventScroll: true });
          },
        });
      }
    }
    return items.slice(0, 10);
  }, [activeFolder?.workspacePath, activeThread.draft, activeThread.id, changeModel, documents, inputRef, installedModels, mentionMatch, readingProjectFile, selectedModel, stageDocuments, studio, threadId, workspaceFiles]);
  useEffect(() => {
    setMentionIndex(0);
  }, [mentionMatch?.query]);
  const canReduceContext = selected?.format === "gguf" && tokenLimits.contextSize > tokenLimits.contextMinimum;
  const imageModel = activeThread.imageModel === "auto" ? imageModels[0] : imageModels.find((item) => item.id === activeThread.imageModel);
  const imageSettings = imageModel ? chatImageSettings(imageModel, activeThread.imageRenderSettings?.[imageModel.id]) : undefined;
  const imageErrors = imageModel && imageSettings ? chatImageErrors(imageModel, imageSettings) : undefined;
  const updateImageSettings = (update: Partial<ChatImageSettings>) => {
    if (!imageModel || !imageSettings) return;
    studio.updateThread(activeThread.id, { imageRenderSettings: {
      ...activeThread.imageRenderSettings, [imageModel.id]: { ...imageSettings, ...update },
    } });
  };
  const updateSampling = (update: Partial<TextSamplingSettings>) =>
    studio.updateThread(activeThread.id, { sampling: { ...activeThread.sampling, ...update } });
  const showPanel = (view: "settings" | "image") => setPanel(view);
  const renderChatImage = useCallback((image: GeneratedChatImage, message?: TextMessage, { preview = false, reviewOnly = false, showFindCaption = false }: {
    preview?: boolean; reviewOnly?: boolean; showFindCaption?: boolean;
  } = {}) => {
    const existing = imageCollection.findIndex((item) => item.name === image.name);
    const collection = existing < 0 ? [...imageCollection, chatImageRecord(image, message?.createdAt ?? 0)] : imageCollection;
    const index = existing < 0 ? collection.length - 1 : existing;
    const firstImage = image.name === (message ? messageImages(message)[0]?.name : replyImage?.name);
    const canRecover = message && firstImage && !preview && (message.status === "failed" || message.status === "stopped") && !message.metrics?.visionChecked;
    const checkStatus = !firstImage ? undefined : message
      ? message.inspectionJobId && message.inspectionJobId === displayJobId ? inspectionCaption : undefined
      : checkingImage ? "Checking image…" : undefined;
    return <ChatImage key={image.name} image={image} ordinal={index + 1} showFindCaption={showFindCaption}
      checked={firstImage && message?.metrics?.visionChecked} checkStatus={checkStatus}
      onRetryCheck={canRecover ? () => void studio.retryInspection(threadId, message.id) : undefined}
      canRetryCheck={studio.attachmentReady && !busy && !!selected?.supportsVision && !runtimeIssue}
      contextLabel={draftContextName === image.name
        ? "Selected for next message"
        : message && latestContext?.imageNames?.includes(image.name) ? "Used in the latest response" : undefined}
      onInclude={message && !reviewOnly && !attachingImage && !draftImage && draftContextName !== image.name ? () => {
        studio.clearAttachment(threadId);
        studio.updateThread(threadId, { draftContextImage: image.name, draftContextImageThreadId: image.originThreadId ?? message.imageThreadId });
        inputRef.current?.focus();
      } : undefined}
      onOpen={() => onOpenImage(collection[index], collection)} />;
  }, [attachingImage, busy, checkingImage, displayJobId, draftContextName, draftImage, imageCollection, inputRef, inspectionCaption, latestContext, onOpenImage, replyImage?.name,
    runtimeIssue, selected?.supportsVision, studio.attachmentReady, studio.clearAttachment, studio.retryInspection, studio.updateThread, threadId]);

  const renderRow = useCallback((row: TranscriptRow, index: number, live?: { progress: TextReplyProgress; previous: boolean }) => {
    const { message } = row;
    const contextMessage = messages[index];
    const preview = !!contextMessage && row.messageId === contextMessage.id && contextMessage.id !== message.id;
    const match = activeMatch?.messageId === row.messageId ? activeMatch : undefined;
    const savedMatch = match?.savedPromptId ? match : undefined;
    const images = messageImages(message);
    const latest = contextMessage === lastMessage;
    const user = message.role === "user";
    const editing = user && promptEdit?.messageId === message.id;
    const replaceLatest = user && message.id === replaceablePrompt?.id;
    const hasImage = !!(message.image || message.includedImage);
    const editUnavailable = busy ? "Finish the current response before sending this revision."
      : !modelAvailable ? "Choose an installed model to send this revision."
      : runtimeIssue || !studio.attachmentReady ? "The text runtime is unavailable."
      : hasImage && !selected?.supportsVision ? "Choose a vision model to send this image."
      : revisionTooLong ? PROMPT_LIMIT_MESSAGE : "";
    const recoverable = latest && !preview && !live && !user && !busy && message.status === "failed";
    const failureRecovery = !recoverable ? undefined
      : gpuSelected && isTextGpuUnavailable(message.errorCode)
        ? { label: "Open compute settings", run: onOpenCompute }
        : message.errorCode === "out-of-memory"
          ? canReduceContext && !message.generatedImage
            ? { label: "Adjust context", run: () => openRecoverySetting("context") }
            : (promptNeedsVision || message.generatedImage ? hasAlternativeVisionModel : hasAlternativeModel)
              ? { label: "Choose model", run: () => openRecoverySetting("model") }
              : { label: "Browse models", run: openModels }
          : undefined;
    return <TextChatMessage
      key={row.key}
      selectionId={row.key}
      message={message}
      latest={latest}
      initialReasoningOpen={!!restoreReasoningId && row.messageId === restoreReasoningId}
      contextVersionId={row.messageId}
      findMatch={match}
      progress={live?.progress}
      previewWhileStreaming={live?.previous}
      contextChanged={row.contextChanged && !preview}
      generatedImage={images.length ? images.map((image, index) => renderChatImage(image, live && !live.previous ? undefined : message,
        { preview, showFindCaption: !savedMatch && match?.imageIndex === index })) : undefined}
      includedImageLabel={findChatImage({ messages }, message.includedImage ?? message.metrics?.context?.reusedImageName)?.prompt}
      editor={editing && <TextPromptEditor draftKey={`revision:${threadId}:${message.id}`} content={promptEdit.content} original={message.content} replaceLatest={replaceLatest}
        focusRequested={requestedEdit === message.id}
        onFocusHandled={clearEditFocus} hasImage={hasImage} sendUnavailable={editUnavailable} invalid={revisionTooLong}
        onChange={(content) => studio.updateThread(threadId, { promptEdit: { messageId: message.id, content } })}
        onCancel={() => {
          if (focusAfterRevision.current === threadId) focusAfterRevision.current = undefined;
          studio.updateThread(threadId, { promptEdit: undefined });
        }} onApply={applyRevision}
        onResend={!replaceLatest ? resendRevision : undefined} />}
      promptVersions={user && (!editing || savedMatch) && !!message.promptAlternatives?.length && <TextPromptVersions alternatives={message.promptAlternatives}
        searchMatch={savedMatch} onCloseSearch={closeFind}
        busy={busy} onRestore={replaceLatest ? (id) => studio.restorePromptVersion(threadId, message.id, id) : undefined}
        renderImages={(reply, matchedIndex) => messageImages(reply).map((image, index) => renderChatImage(image, reply,
          { preview: true, reviewOnly: !!savedMatch, showFindCaption: matchedIndex === index }))} />}
      onEdit={!live && user ? editMessage : undefined}
      editingAnother={user && !!promptEdit && !editing}
      onFork={!live && !user ? forkReply : undefined}
      canFork={canForkReplies}
      onBranch={!live && !user && (message.content.trim() || message.generatedImage) ? branchReply : undefined}
      onDelete={!live ? deleteMessage : undefined}
      onDeleteRequested={!live ? requestDelete : undefined}
      canDelete={canDeleteMessages}
      confirmDelete={canDeleteMessages && deleteTarget?.threadId === threadId && deleteTarget.messageId === contextMessage?.id ? deleteTarget : undefined}
      deleteTurn={user && messages[index + 1]?.role === "assistant"}
      onRetry={latest && !preview && !live && !user && !busy && (!message.generatedImage || message.status === "complete") ? retry : undefined}
      canRetry={latest && canRetry}
      failureRecovery={failureRecovery}
      onContinue={latest && !preview && !live && canContinueTextReply(message) ? continueReply : undefined}
      canContinue={studio.attachmentReady && latest && !busy && modelAvailable && !runtimeIssue}
      onSelectVersion={!user && !live && message.alternatives?.length ? selectVersion : undefined}
      busy={(latest && busy) || !!match}
    />;
  }, [activeMatch, applyRevision, branchReply, busy, canDeleteMessages, canForkReplies, canReduceContext, canRetry, clearEditFocus, closeFind, continueReply,
    deleteMessage, deleteTarget, editMessage, forkReply, gpuSelected, hasAlternativeModel, hasAlternativeVisionModel, lastMessage, messages,
    modelAvailable, onOpenCompute, openModels, openRecoverySetting, promptEdit, promptNeedsVision, revisionTooLong, renderChatImage,
    replaceablePrompt?.id, requestDelete, requestedEdit, resendRevision, restoreReasoningId, retry, runtimeIssue, selectVersion, selected?.supportsVision,
    studio.attachmentReady, studio.restorePromptVersion, studio.updateThread, threadId]);
  const renderStoredRow = useCallback((index: number) => {
    const row = storedRows[index];
    if (row.message.id !== arenaReplyId || row.message.status) return renderRow(row, index);
    const progress: TextReplyProgress = row.message.content.trim() ? { kind: "answer", label: "Responding…" }
      : row.message.reasoning ? { kind: "reasoning", label: "Thinking…" }
        : { kind: "status", label: arenaReplyPhase || "Starting…" };
    return renderRow(row, index, { progress, previous: false });
  }, [arenaReplyId, arenaReplyPhase, renderRow, storedRows]);
  const liveReply = useMemo(() => {
    if (!streamingMessage || !liveKey || !liveMessageId) return;
    const row = showPreviousReply && retryRow ? retryRow : {
      key: liveKey, messageId: liveMessageId, message: streamingMessage, contextChanged: false, estimatedHeight: 0,
    };
    return renderRow(row, transcript.length - 1, { progress: replyProgress, previous: showPreviousReply });
  }, [liveKey, liveMessageId, renderRow, replyProgress, retryRow, showPreviousReply, streamingMessage, transcript.length]);

  const inlinePhase = historyVisible && liveReply &&
    (replyProgress.kind === "status" || replyProgress.kind === "reasoning")
    ? `${liveKey}:${replyProgress.label}` : null;
  const [phaseVisibility, setPhaseVisibility] = useState<{ phase: string; visible: boolean }>();
  useEffect(() => {
    if (!inlinePhase) return;
    const feed = feedRef.current;
    const stage = feed?.querySelector(".text-message--streaming .text-reply-stage");
    if (!feed || !stage) return;
    const threshold = 0.98;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      if (!entry) return;
      const visible = entry.isIntersecting && entry.intersectionRatio >= threshold;
      setPhaseVisibility((previous) => previous?.phase === inlinePhase && previous.visible === visible
        ? previous : { phase: inlinePhase, visible });
    }, { root: feed, threshold });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [feedRef, inlinePhase]);
  // The footer still announces phases and keeps them visible when reading elsewhere.
  const showPhaseInReply = inlinePhase !== null &&
    (phaseVisibility?.phase === inlinePhase ? phaseVisibility.visible : followingLatest);
  const showDraftCount = !draftTooLong && draftCharacters !== undefined && draftCharacters >= PROMPT_COUNT_THRESHOLD;
  const stopHint = canStop && !stopping ? (loadingModel ? "Esc to cancel" : "Esc to stop") : "";
  const composerHint = showDraftCount ? `${draftCharacters.toLocaleString()} / ${TEXT_MESSAGE_CHARACTER_LIMIT.toLocaleString()}`
    : loadingModel || responseHere ? stopHint
    : busy || attachingImage || modelNotice || incompatibleImages || draftTooLong ? "" : "Enter to send · Shift + Enter for newline";
  const chatErrorNotice = (failedStop || localError) && <InlineNotice tone="error" announce actions={<>
    {failedStop && <Button variant="secondary" onClick={() => {
      if (panel === "settings") {
        panelRef.current?.focus({ preventScroll: true });
        studio.stop(threadId);
      } else stopFromComposer();
    }}>{loadingModel ? "Try cancelling again" : "Try stopping again"}</Button>}
    {!failedStop && localError?.recovery === "image-settings" && <Button variant="secondary" onClick={() => {
      setFindThreadId(null);
      setPanel("image");
      panelRef.current?.focus({ preventScroll: true });
      studio.dismissActionError(localError);
    }}>Open image settings</Button>}
    {!failedStop && loadNeedsCompute && <Button variant="secondary" onClick={onOpenCompute}>Open compute settings</Button>}
    {!failedStop && (localError?.recovery === "model-settings" || localError?.recovery === "model-load") &&
      <Button variant={loadNeedsCompute ? "ghost" : "secondary"} onClick={() => {
        onOpenModelLoader(threadId, {
          modelId: localError.recovery === "model-load" ? localError.modelId : selected?.id,
          returnFocus: inputRef.current,
        });
        if (actionErrorHere?.recovery === "model-settings") studio.dismissActionError(actionErrorHere);
      }}>Open model load settings</Button>}
    <Button variant="ghost" onClick={() => {
      const focus = panel === "settings" ? panelRef.current : inputRef.current;
      focus?.focus({ preventScroll: true });
      if (failedStop) studio.dismissStopFailure(failedStop.id);
      else if (actionErrorHere) studio.dismissActionError(actionErrorHere);
      else if (failedLoad) studio.clearModelLoadAttempt(threadId, loadAttempt.id);
    }}>Dismiss error</Button>
  </>}>{failedStop?.message ?? localError?.message}</InlineNotice>;
  const paneName = split ? pane === "primary" ? "Left chat" : "Right chat" : undefined;

  return (
    <section className={`text-workspace${empty ? " text-workspace--empty" : ""}`} aria-label={paneName ?? "Text conversation"}>
      <header className="workspace-header text-header">
        <div className="workspace-heading">
          <WorkspaceThreadTitle
            title={activeThread.title}
            switchLabel="Open text thread"
            sidebarCollapsed={sidebarCollapsed && !split}
            onOpen={split ? undefined : onOpenThreadSearch}
          />
          {activeFolder && (
            <Tooltip content={`Configure project "${activeFolder.name}" (system prompt, default model, MCP tools)`} side="bottom">
              <Button
                variant="ghost"
                className="text-branch-source"
                aria-label={`Project settings for ${activeFolder.name}`}
                onClick={() => setProjectSettingsFolderId(activeFolder.id)}
              >
                <span>{activeFolder.name}{activeFolder.systemPrompt || activeFolder.mcpServerNames?.length ? " · Project" : ""}</span>
              </Button>
            </Tooltip>
          )}
          {sourceChat && <Tooltip content={`Open original chat · ${sourceChat.title}`} side="bottom"><Button variant="ghost" className="text-branch-source" aria-label="Open original chat" onClick={() => {
            focusBranchId.current = sourceChat.id;
            studio.selectThread(sourceChat.id);
          }}><GitBranch size={14} aria-hidden="true" /><span>Original chat</span></Button></Tooltip>}
        </div>
        <div className="text-header-actions">
          {activeThread.messages.length > 0 && <TooltipIconButton tooltip="Duplicate chat" tooltipSide="bottom" aria-label="Duplicate chat" disabled={busy}
            onClick={() => { studio.copyThread(activeThread.id); }}><Copy size={16} aria-hidden="true" /></TooltipIconButton>}
          {!!activeThread.versions?.length && <Select className="chat-version-select" aria-label="Conversation versions"
            value={null} placeholder="Versions" disabled={busy}
            options={activeThread.versions.map(({ id, label }) => ({ value: id, label }))}
            onChange={(id) => {
              jumpToLatest();
              studio.restoreVersion(activeThread.id, id);
            }} />}
          <Tooltip content={split ? "Choose another chat for this pane" : "Open split chat"} side="bottom">
            <IconButton aria-label={split ? "Choose another chat for this pane" : "Open split chat"} onClick={onChooseChat}>
              {split ? <ArrowLeftRight size={16} aria-hidden="true" /> : <Columns2 size={16} aria-hidden="true" />}
            </IconButton>
          </Tooltip>
          {onToggleArena ? <TooltipIconButton aria-label="Compare models" aria-pressed={arenaActive}
            className="chat-compare-toggle" tooltip={arenaActive ? "Close comparison" : "Compare models"}
            tooltipSide="bottom" data-inactive={!focused || undefined} disabled={arenaActive && busy}
            onClick={onToggleArena}>
            <Broadcast size={16} aria-hidden="true" />
          </TooltipIconButton> : null}
          {promptEdit && windowed && <TooltipIconButton aria-label="Resume prompt edit" tooltip="Resume prompt edit" tooltipSide="bottom" onClick={() => {
            setPanel(null);
            setFindThreadId(null);
            setEditJump({ threadId: activeThread.id, messageId: promptEdit.messageId });
          }}><Pencil size={16} aria-hidden="true" /></TooltipIconButton>}
          {canFind && <Tooltip content="Find in chat" side="bottom">
            <IconButton ref={findTrigger} aria-label="Find in chat" aria-expanded={findOpen} onClick={() => { setPanel(null); setFindInitialQuery(""); setFindThreadId(findOpen ? null : activeThread.id); }}><Search size={16} aria-hidden="true" /></IconButton>
          </Tooltip>}
          <Tooltip content="New chat" side="bottom"><IconButton aria-label="New chat" onClick={onNewChat}><Plus size={16} aria-hidden="true" /></IconButton></Tooltip>
          <Button ref={panelTrigger} variant="secondary" className="workspace-settings-button" aria-label="Chat settings" aria-expanded={panel !== null} aria-controls={panel ? inspectorId : undefined} onClick={() => { if (panel) closePanel(); else { setFindThreadId(null); setPanel("settings"); } }}><Settings2 size={16} aria-hidden="true" /><span>Chat settings</span></Button>
          {split && <TooltipIconButton tooltip="Close pane" tooltipSide="bottom" aria-label="Close pane" onClick={onClosePane}><X size={16} aria-hidden="true" /></TooltipIconButton>}
        </div>
      </header>

      <div className={`text-layout${panel ? " text-layout--inspecting" : ""}`}>
      <div className="text-main" onKeyDown={(event) => {
        if (event.key !== "Escape" || !canStop || stopping || event.defaultPrevented || event.repeat
          || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isComposingKey(event.nativeEvent)) return;
        const target = event.target;
        if (!(target instanceof Element) || !event.currentTarget.contains(target)) return;
        if (target !== inputRef.current && target.closest("input, textarea, select, [contenteditable], [role=dialog], [role=menu], [role=listbox]")) return;
        event.preventDefault();
        void studio.stop(threadId);
      }}>
      {findOpen && <TextFindBar key={`${activeThread.id}:${findRevision}`} input={findInput} initialQuery={findInitialQuery}
        messages={activeThread.messages} liveMessage={streamingMessage} onMatch={setFindMatch} onClose={closeFind} />}
      <div className="text-conversation" ref={feedRef} onScroll={onScroll} onFocusCapture={onHistoryFocus} onKeyDown={(event) => {
        undoFromKeyboard(event);
        if (!event.defaultPrevented) onHistoryKeyDown(event);
      }} data-following={followingLatest || undefined} tabIndex={0} role="log" aria-label="Conversation" aria-live="off">
        <div className="text-transcript" ref={transcriptRef}>
        {!activeThread.messages.length && !runningHere ? (
          <div className="text-empty-state">
            <h3>{showFtueStarter ? "Welcome to Fern" : "What can I help with?"}</h3>
            {showFtueStarter && starterModel ? (
              <div className="text-ftue-card" role="region" aria-label="Starter chat model">
                <div className="text-ftue-card-copy">
                  <strong>{installing ? installName ?? "Chat model download" : starterModel.name}</strong>
                  <p id={starterSummaryId} role={starterInstall?.status === "failed" ? "alert" : undefined}>
                    {installing
                      ? (install?.phase || "Downloading model files…")
                      : starterInstall?.status === "paused"
                        ? "Download paused — resume whenever you are ready."
                        : starterInstall?.status === "failed"
                          ? (starterInstall.error || "Download interrupted. Retry to continue.")
                          : `${formatTextModelDownloadSize(starterModel.bytes)} · ${starterModel.format === "gguf" ? "GGUF" : "OpenVINO"} · ${starterModel.projectorBytes || starterModel.supportsVision ? "Chat & vision" : "Fast local chat"} · Matched to your ${starterDeviceName}`}
                  </p>
                  {!installing && starterRequirements ? <p id={starterRequirementsId}>{starterRequirements}</p> : null}
                  {!installing && starterSpaceNotice ? <p id={starterSpaceNoticeId} role="status">{starterSpaceNotice}</p> : null}
                  {installing ? (
                    <div className="text-ftue-progress" role="status" aria-live="polite">
                      <ProgressBar aria-label={installName ? `${installName} download progress` : "Chat model download progress"}
                        value={textModelTransferPercent(install)} />
                    </div>
                  ) : null}
                </div>
                <div className="text-ftue-card-actions">
                  {installing ? (
                    <>
                      {install?.status !== "preparing" ? <Button
                        variant="secondary"
                        disabled={Boolean(studio.modelAction) || !install?.id || install.status === "pausing"}
                        onClick={() => {
                          if (install?.id) void studio.pauseRecommendedModel(install.id);
                        }}
                      >
                        {install?.status === "pausing" ? "Pausing…" : "Pause"}
                      </Button> : null}
                      <Button ref={bindModelAction} variant="ghost" onClick={openModels}>
                        View in Models
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        variant="primary"
                        loading={Boolean(studio.modelAction)}
                        disabled={busy || Boolean(studio.modelAction) || attachingImage || !!starterSpaceNotice}
                        aria-describedby={[starterSummaryId, starterRequirements && starterRequirementsId, starterSpaceNotice && starterSpaceNoticeId].filter(Boolean).join(" ")}
                        onClick={() => {
                          inputRef.current?.focus({ preventScroll: true });
                          void studio.installRecommendedModel(starterModel.id, false);
                        }}
                      >
                        {!studio.modelAction ? <Download size={15} aria-hidden="true" /> : null}
                        <span>
                          {starterInstall?.status === "paused" || starterModel.hasPartialDownload
                            ? "Resume download"
                            : starterInstall?.status === "failed"
                              ? "Retry download"
                              : "Download & start chatting"}
                        </span>
                      </Button>
                      <Button ref={bindModelAction} variant="secondary" onClick={openModels}>
                        Browse models
                      </Button>
                    </>
                  )}
                </div>
              </div>
            ) : (
              modelNotice && <ChatModelReadiness notice={modelNotice} actionRef={bindModelAction} />
            )}
            {!hasDraftImage && studio.statusLoaded && !catalogError && !installing && !studio.modelAction && !runtimeIssue && modelNotice?.tone !== "error" && canUseImageSetup && status.ggufAvailable === true && !canCreateImage &&
              <Button variant="ghost" onClick={openImageSetup}>Set up images in chat</Button>}
            {canCreateImage && <Button variant="ghost" onClick={() => {
              if (!activeThread.draft.trim()) studio.updateThread(activeThread.id, { draft: "Create a small poster with a red circle on cream, then describe what you see." });
              inputRef.current?.focus();
            }}>Try creating a poster</Button>}
          </div>
        ) : null}

        <TextTranscriptWindow key={threadId} threadId={threadId} items={transcript} revealIndex={revealIndex} restoreIndex={restoreIndex}
          renderItem={renderStoredRow} liveReply={liveReply} keepFollowingTail={keepFollowingTail} />
        {lastMessage?.role === "user" && !busy && <Button variant="secondary" className="text-retry" disabled={!canRetry} onClick={retry}><RotateCcw size={16} aria-hidden="true" />Retry response</Button>}

        </div>
      </div>

      <footer className="text-composer-area" hidden={arenaActive}>
        {studio.storageError && <InlineNotice tone="error" announce
          actions={<Button variant="secondary" onClick={studio.retryStorage}>Retry saving chats</Button>}>
          {studio.storageError}
        </InlineNotice>}
        {chatErrorNotice ? (panel !== "settings" && chatErrorNotice)
          : catalogNotice && <InlineNotice tone="error" announce
            actions={<Button variant="secondary" loading={refreshingStatus} onClick={refreshStatus}>{refreshingStatus ? "Refreshing…" : "Refresh status"}</Button>}>
            {catalogNotice}
          </InlineNotice>}
        {!empty && modelNotice && <ChatModelReadiness notice={modelNotice} actionRef={bindModelAction} />}
        {deletion && <div className="text-deletion-notice" onKeyDown={undoFromKeyboard}>
          <span id={deletionStatusId} role="status">{deletion.replyVersion ? "Reply version deleted." : deletion.messages.length > 1 ? "Message and reply deleted." : deletion.messages[0].role === "assistant" ? "Reply deleted." : "Message deleted."}
            {deletionCount > 1 && ` ${deletionCount} deletions to undo.`}
            {undoBlocked && " Undo is available after the response."}</span>
          <Button ref={undoButton} variant="ghost" aria-describedby={deletionStatusId} aria-keyshortcuts={shortcutAriaLabel(chatUndoShortcut)}
            title={`${shortcutLabel(chatUndoShortcut)} in the conversation`} disabled={undoBlocked} onClick={undoDeletion}>Undo deletion</Button>
          <TooltipIconButton aria-label={dismissDeletionLabel} tooltip={dismissDeletionLabel}
            onClick={dismissDeletion}><X size={14} aria-hidden="true" /></TooltipIconButton>
        </div>}
        <ComposerSurface
          variant="dock"
          className={`text-composer${fileOver ? " is-file-over" : ""}`}
          dropActive={fileOver}
          dropLabel="Drop images or documents to attach"
          popover={
            <>
              <ComposerPopoverList
                ariaLabel="Slash commands"
                heading="Slash commands"
                activeIndex={slashIndex}
                items={slashCommands.map((cmd) => ({
                  key: cmd.name,
                  label: cmd.name,
                  description: cmd.description,
                  onSelect: () => runSlashCommand(cmd),
                }))}
              />
              <ComposerPopoverList
                ariaLabel="Context and model mentions"
                heading="Context & models"
                activeIndex={mentionIndex}
                items={mentionItems.map((item) => ({
                  key: item.key,
                  label: item.label,
                  description: item.detail,
                  onSelect: () => item.apply(),
                }))}
              />
            </>
          }
          onSubmit={(event) => { event.preventDefault(); submit(); }}
          onDragEnter={(event) => {
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            dragDepth.current += 1;
            setFileOver(canDropChatFiles(event.dataTransfer, canAttach, canAttachDocuments));
          }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            const acceptsFiles = canDropChatFiles(event.dataTransfer, canAttach, canAttachDocuments);
            event.dataTransfer.dropEffect = acceptsFiles ? "copy" : "none";
            setFileOver(acceptsFiles);
          }}
          onDragLeave={() => { if (--dragDepth.current <= 0) { dragDepth.current = 0; setFileOver(false); } }}
          onDrop={(event) => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            dragDepth.current = 0;
            setFileOver(false);
            const files = Array.from(event.dataTransfer.files);
            if (files.every((file) => file.type.startsWith("image/"))) {
              if (canAttach) stageAttachment(files);
            } else if (canAttachDocuments) {
              stageDocuments(files);
            }
          }}>
          {attachment?.status === "saving" && <div className="text-attachment-notice">
            <LoaderCircle className="spinner" size={16} aria-hidden="true" />
            <span className="text-attachment-status" role="status"><span title={attachment.filename}>{attachment.filename}</span><small>Attaching image…</small></span>
            <TooltipIconButton aria-label="Cancel image attachment" tooltip="Cancel image attachment" onClick={() => {
              studio.clearAttachment(activeThread.id);
              inputRef.current?.focus({ preventScroll: true });
            }}><X size={14} aria-hidden="true" /></TooltipIconButton>
          </div>}
          {attachment?.status === "failed" && <div className="text-attachment-notice text-attachment-notice--error">
            <span role="alert">{attachment.message}</span>
            {attachmentRetry && <Button variant="ghost" aria-label="Retry image attachment" onClick={() => stageAttachment([attachmentRetry])}>Retry</Button>}
            <TooltipIconButton aria-label="Dismiss attachment message" tooltip="Dismiss attachment message" onClick={() => {
              studio.clearAttachment(activeThread.id);
              inputRef.current?.focus({ preventScroll: true });
            }}><X size={14} aria-hidden="true" /></TooltipIconButton>
          </div>}
          {activeThread.draftContextImage ? <div className="text-draft-image text-draft-context">
            {draftContextImage && <img src={resolveAssetUrl(draftContextImage.url, draftContextImage.mtime)} alt="" onError={(event) => { event.currentTarget.hidden = true; }} key={draftContextImage.name} />}
            <span>Selected for next message: {draftContextImage?.prompt || activeThread.draftContextImage}</span>
            <IconButton aria-label="Remove selected conversation image" onClick={() => {
              studio.updateThread(activeThread.id, { draftContextImage: undefined, draftContextImageThreadId: undefined });
              inputRef.current?.focus({ preventScroll: true });
            }}><X size={14} aria-hidden="true" /></IconButton>
          </div> : null}
          {activeThread.draftImage && <div className="text-draft-image">
            <img src={resolveAssetUrl(`/references/${activeThread.draftImage}`)} alt="Image to send" />
            <IconButton aria-label="Remove chat image" disabled={attachingImage} onClick={() => {
              studio.updateThread(activeThread.id, { draftImage: undefined });
              inputRef.current?.focus({ preventScroll: true });
            }}><X size={14} aria-hidden="true" /></IconButton>
          </div>}
          {latestReplyId && <Button className="text-latest-reply-link" onClick={() => {
            setFindThreadId(null);
            setFocusJump({ threadId, messageId: latestReplyId, block: "start" });
          }}>Go to latest reply</Button>}
          {documents.length > 0 && <ChatDocumentAttachments key={`documents-${threadId}`} documents={documents} disabled={busy}
            onReplace={(id, file) => stageDocuments([file], id)} onRemove={(id) => {
              studio.removeDocument(threadId, id);
              inputRef.current?.focus({ preventScroll: true });
            }} />}
          {detectedDraftUrl && !busy && documents.length < MAX_CHAT_DOCUMENTS && (
            <div className="text-queued-pill" role="region" aria-label="Fetch pasted URL">
              <div className="text-queued-pill-copy">
                <span className="text-queued-pill-tag">URL</span>
                <span className="text-queued-pill-text" title={detectedDraftUrl.url}>
                  Fetch {detectedDraftUrl.host} as readable context
                </span>
              </div>
              <div className="text-queued-pill-actions">
                <Button
                  variant="secondary"
                  className="ui-button--sm"
                  disabled={fetchingUrl}
                  onClick={() => void attachFetchedUrl(detectedDraftUrl.url, detectedDraftUrl.host)}
                >
                  {fetchingUrl ? "Fetching…" : "Fetch page"}
                </Button>
              </div>
            </div>
          )}
          {voiceMode.enabled && (
            <div className="text-queued-pill" role="region" aria-label="Voice mode status">
              <div className="text-queued-pill-copy">
                <span className="text-queued-pill-tag">Voice</span>
                <span className="text-queued-pill-text">
                  {voice.recording
                    ? "Listening… click mic to send"
                    : voiceMode.speaking
                      ? "Speaking reply aloud…"
                      : "Hands-free Voice Mode · auto-send dictation & read replies"}
                </span>
              </div>
              <div className="text-queued-pill-actions">
                {voiceMode.speaking && (
                  <Button variant="ghost" className="ui-button--sm" onClick={voiceMode.stopSpeaking}>
                    Mute
                  </Button>
                )}
                <Button variant="ghost" className="ui-button--sm" onClick={toggleVoiceMode}>
                  Exit
                </Button>
              </div>
            </div>
          )}
          {activeQueued && <div className="text-queued-pill" role="status">
            <div className="text-queued-pill-copy">
              <span className="text-queued-pill-tag">Queued next</span>
              <span className="text-queued-pill-text" title={activeQueued.text}>{activeQueued.text}</span>
            </div>
            <div className="text-queued-pill-actions">
              <Button variant="ghost" onClick={() => {
                studio.updateThread(activeThread.id, { draft: activeQueued.text });
                setQueuedPrompt(null);
                inputRef.current?.focus({ preventScroll: true });
              }}>Edit</Button>
              <IconButton aria-label="Cancel queued message" onClick={() => setQueuedPrompt(null)}>
                <X size={14} aria-hidden="true" />
              </IconButton>
            </div>
          </div>}
          <ComposerEditor
            key={activeThread.id}
            ref={bindDraftField}
            autosize
            aria-label="Message"
            aria-invalid={draftTooLong || undefined}
            aria-describedby={draftTooLong ? draftLimitId : undefined}
            name="message"
            autoComplete="off"
            placeholder={responseHere ? "Type a follow-up to queue…" : hasDraftImage ? "Ask about this image…" : "Write a message… (or type / for commands)"}
            rows={1}
            value={activeThread.draft}
            onChange={(event) => studio.updateThread(activeThread.id, { draft: event.target.value })}
            onPaste={(event) => {
              const images = Array.from(event.clipboardData.files).filter((item) => item.type.startsWith("image/"));
              if (!images.length) return;
              if (!event.clipboardData.getData("text/plain")) event.preventDefault();
              void studio.attachImages(activeThread.id, images);
            }}
            onKeyDown={(event) => {
              if (isComposingKey(event.nativeEvent)) return;
              if (slashCommands.length > 0) {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setSlashIndex((i) => (i + 1) % slashCommands.length);
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setSlashIndex((i) => (i - 1 + slashCommands.length) % slashCommands.length);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  setSlashDismissed(true);
                  return;
                }
                if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
                  event.preventDefault();
                  runSlashCommand(slashCommands[Math.min(slashIndex, slashCommands.length - 1)]);
                  return;
                }
              }
              if (mentionItems.length > 0 && !mentionDismissed) {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setMentionIndex((i) => (i + 1) % mentionItems.length);
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setMentionIndex((i) => (i - 1 + mentionItems.length) % mentionItems.length);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  setMentionDismissed(true);
                  return;
                }
                if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
                  event.preventDefault();
                  mentionItems[Math.min(mentionIndex, mentionItems.length - 1)].apply();
                  return;
                }
              }
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                if (!event.repeat) submit();
              }
            }}
          />
          <TextComposerControls busy={busy} canAttach={canAttach} canSend={canSend} cancellingLoad={loadingModel} documentCount={documents.length}
            draftLong={activeThread.draft.length >= 90 || activeThread.draft.split("\n").length >= 3}
            hasDraft={activeThread.draft.trim().length > 0}
            imageTooltip={activeThread.draftContextImage ? "Remove the selected conversation image to attach a new file"
              : attachingImage ? "Attaching image…" : "Attach chat image · Paste or drop an image"}
            mcpServers={mcpServers}
            selectedMcpServers={activeThread.mcpServers}
            onToggleMcpServer={handleToggleMcpServer}
            onOpenMcpSettings={onOpenDeveloper}
            webGrounding={activeThread.webGrounding}
            onToggleWebGrounding={handleToggleWebGrounding}
            voiceMode={voiceMode.enabled}
            onToggleVoiceMode={toggleVoiceMode}
            voiceOpening={voice.opening}
            voiceRecording={voice.recording}
            voiceTranscribing={voice.transcribing}
            onToggleVoice={voice.toggle}
            mode={selected?.supportsReasoning ? activeThread.mode : undefined} modelName={modelRecord?.name}
            responding={canStop} searchingWeb={searchingWeb} stopping={stopping} stopRef={bindStopControl}
            sendTooltip={responseHere ? "" : attachingImage ? "Attaching image…"
              : activity || unavailableReason || (draftTooLong ? PROMPT_LIMIT_MESSAGE : "Send message")}
            onAttachDocuments={stageDocuments} onAttachImage={stageAttachment} onChangeMode={changeMode}
            onClearDraft={handleClearDraft}
            onOpenModelPicker={openComposerModelLoader} onStop={stopFromComposer} />
        </ComposerSurface>
        {draftTooLong && <p id={draftLimitId} role="status" className="text-composer-limit">{PROMPT_LIMIT_MESSAGE} Shorten the draft or choose a GGUF model.</p>}
        <div className="text-composer-hint">
          <div className="text-composer-hint-copy">
            <span className={showPhaseInReply ? "sr-only" : undefined} role="status" aria-atomic="true">
              {modelNotice ? "" : activity || unavailableReason}</span>
            {otherResponseThread && <Button variant="ghost" className="text-open-running" onClick={() => onOpenRunningChat(otherResponseThread.id)}>Open running chat</Button>}
            {composerHint && <span className="text-keyboard-hint" data-essential={showDraftCount || !!stopHint || undefined}>{composerHint}</span>}
            <TextComposerMeter jobId={runningHere ? displayJobId ?? null : null}
              liveCharacters={replyContent.length + (replyReasoning?.length ?? 0)}
              messages={messages} draftCharacters={activeThread.draft.length}
              systemCharacters={activeThread.systemPrompt.length} contextSize={selected?.format === "gguf" ? tokenLimits.contextSize : undefined} />
          </div>
          {showScrollButton && <TooltipIconButton ref={bindScrollLatestControl} shape="circle" className="text-scroll-latest"
            aria-label="Jump to latest message" tooltip="Jump to latest message" onClick={() => {
              jumpToLatest();
              inputRef.current?.focus({ preventScroll: true });
            }}><ArrowDown size={16} aria-hidden="true" /></TooltipIconButton>}
        </div>
        <TextReplyAnnouncement key={activeThread.id} jobId={displayJobId} inspectionMessageId={inspectionMessageId} comparisonReplyId={arenaReplyId}
          messages={activeThread.messages} conversation={feedRef} root={replyAnnouncementRoot} paneName={paneName} />
        {empty && <div className="text-empty-footer">
          {modelAvailable && !runtimeIssue && modelNotice?.tone !== "error" && !catalogError && !hasDraftImage && !activeThread.draft.trim() && (
            <div className="text-starter-chips" role="group" aria-label="Prompt starters">
              {[
                { label: "Explain a concept", seed: "Explain how " },
                { label: "Debug code", seed: "Help me debug this issue:\n\n" },
                { label: "Write & edit", seed: "Rewrite this to be clearer and more concise:\n\n" },
                { label: "Brainstorm", seed: "Brainstorm five sharp ideas for " },
              ].map((starter) => (
                <Button
                  key={starter.label}
                  variant="secondary"
                  className="text-starter-chip"
                  onClick={() => {
                    studio.updateThread(activeThread.id, { draft: starter.seed });
                    requestAnimationFrame(() => {
                      const el = inputRef.current;
                      if (!el) return;
                      el.focus({ preventScroll: true });
                      el.setSelectionRange(starter.seed.length, starter.seed.length);
                    });
                  }}
                >
                  {starter.label}
                </Button>
              ))}
            </div>
          )}
          <div className="text-empty-actions" role="group" aria-label="Creation workspaces">
            <Button variant="ghost" onClick={onCreateImage}><ImagePlus size={16} aria-hidden="true" /> Create image</Button>
            <Button variant="ghost" onClick={onCreateSpeech}><AudioLines size={16} aria-hidden="true" /> Create speech</Button>
          </div>
        </div>}
      </footer>
      </div>
      {active && activeArtifact && !panel && <ArtifactDrawer artifact={activeArtifact} onClose={() => setActiveArtifact(null)} />}
      {active && focused && savedImageSource?.source.threadId === threadId && <Dialog className="chat-image-source-dialog"
        onClose={() => setSavedImageSource(null)} finalFocus={inputRef}>
        <DialogTitle>Image source</DialogTitle>
        <DialogDescription>{[savedImageSource.source.versionLabel, savedImageSource.record.name].filter(Boolean).join(" · ")}</DialogDescription>
        {savedImageSource.source.prompt && <div className="chat-image-source-prompt">
          <strong>Prompt</strong>
          <p>{savedImageSource.source.prompt}</p>
        </div>}
        <TextChatMessage message={savedImageSource.source.reply} canFork={false} canDelete={false} latest={false}
          generatedImage={<ChatImage image={savedImageSource.source.image} ordinal={savedImageSource.source.ordinal}
            unavailable={savedImageSource.record.unavailable} />} />
        <div className="ui-dialog-actions"><Button onClick={() => setSavedImageSource(null)}>Back to chat</Button></div>
      </Dialog>}
      {panel && (
        <TextSettingsInspector
          inspectorId={inspectorId}
          fieldPrefix={fieldPrefix}
          panel={panel}
          panelRef={panelRef}
          showPanel={showPanel}
          closePanel={closePanel}
          chatErrorNotice={chatErrorNotice}
          busy={busy}
          activity={activity}
          studio={studio}
          activeThread={activeThread}
          selectedModel={selectedModel}
          selected={selected}
          tokenLimits={tokenLimits}
          updateSampling={updateSampling}
          openModelLoader={() => onOpenModelLoader(threadId, { modelId: selected?.id })}
          openImageSetup={openImageSetup}
          onOpenCompute={onOpenCompute}
          onOpenPersonas={() => setPersonaDialogOpen(true)}
          canUseImageSetup={canUseImageSetup}
          imageModels={imageModels}
          imageModel={imageModel}
          imageSettings={imageSettings}
          imageErrors={imageErrors}
          updateImageSettings={updateImageSettings}
        />
      )}
      </div>
      {projectSettingsFolder ? (
        <ProjectSettingsDialog
          key={projectSettingsFolder.id}
          folder={projectSettingsFolder}
          models={status.models}
          mcpServers={mcpServers}
          onSave={(patch) => {
            studio.organize({ type: "update-settings", id: projectSettingsFolder.id, ...patch });
            notify(`Saved project settings for "${projectSettingsFolder.name}".`);
          }}
          onClose={() => setProjectSettingsFolderId(null)}
        />
      ) : null}
      {personaDialogOpen ? (
        <PersonaDialog
          onApply={(persona) => {
            studio.updateThread(activeThread.id, { systemPrompt: persona.systemPrompt });
            notify(`Applied "${persona.name}" persona to this chat.`);
          }}
          onChange={() => setPersonaVersion((v) => v + 1)}
          onClose={() => setPersonaDialogOpen(false)}
        />
      ) : null}
    </section>
  );
}
