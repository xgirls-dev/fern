import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import {
  addTextModel,
  fetchTextJob,
  subscribeToTextJob,
  fetchTextStatus,
  inspectChatImage,
  installTextModel,
  installTextRuntime,
  loadTextModel,
  pauseTextModelDownload,
  recoverChatImage,
  removeTextModel,
  startTextGeneration,
  stopTextGeneration,
  unloadTextModel,
  uploadChatImage,
  uploadChatDocument,
  type TextJobAcceptance,
} from "../lib/api";
import { readReference } from "../lib/reference";
import { chatImageErrors, chatImageSettings } from "../lib/chatImageSettings";
import { clearChatReadingPositions, saveChatReadingPosition } from "../lib/chatReadingPositions";
import { EMPTY_CHAT_FOLDERS, organizeChats, revealChatFolder, type ChatOrganizationAction } from "../lib/chatFolders";
import { isChatDocument, MAX_CHAT_DOCUMENTS, validateChatDocument } from "../lib/chatDocuments";

import { notify } from "../lib/notifications";
import { clearStreamingJob, publishStreamingJob } from "../lib/streamingStore";
import { reuseUnchangedStatus } from "../lib/statusSnapshot";
import { createTextThreadStorage } from "../lib/textThreadStorage";
import { formatTextTranscript, type TranscriptDestination } from "../lib/textTranscript";
import { captureTextFailure, textFailureCode } from "../lib/textFailure";
import {
  chatTokenLimits, closeChatPane, compareChatThread, ggufLoadOptions, ggufLoadSettingsIssue, modelDefaultsFromThread, normalizeChatSplit,
  chatPresetSettings, showChatThread, snapshotTextVersion, textSamplingOverrides, visibleChatPane, type ChatPane,
  TEXT_MESSAGE_CHARACTER_LIMIT,
  canContinueTextReply,
  createTextThread,
  createTextWorkspace,
  checkpointTextReply,
  copyTextHistory,
  draftContextImageOwner,
  findChatImage,
  finishTextReply,
  hasTextThreadWork,
  isChatImage,
  isTextModelInstalling,
  keepStreamedText,
  latestTextPrompt,
  pendingTextReply,
  removeTextMessage,
  replaceLatestPromptVersion,
  residentTextModel,
  resolveTextModel,
  restoreTextMessages,
  sameGgufLoadOptions,
  showReplyVersion,
  textRuntimeIssue,
  textModelDefaultFields,
  textPromptHistory,
  textPromptExceedsLimit,
  textResponseMetrics,
  type ChatModelLoadSettings,
  type ChatWebSource,
  type TextDevice,
  type TextJob,
  type TextMessage,
  type TextMessageDeletion,
  type TextModelRemoval,
  type TextPromptVersion,
  type TextRuntimeStatus,
  type TextThread,
  type TextThreadWorkspace,
} from "../lib/textThreads";

const idleStatus: TextRuntimeStatus = {
  models: [], runtimeAvailable: false, runtimeError: null,
  devices: ["AUTO", "GPU", "CPU"],
  job: { id: null, threadId: null, modelId: null, status: "idle", phase: null, partialText: "", startedAt: null, finishedAt: null, result: null, error: null },
};
const UNLOADING_MODEL = "Unloading model…";
const QUIET_JOB_POLL_INTERVAL_MS = 2_000;
type TextErrorRecovery = "image-settings" | "model-settings" | "model-load" | "model-unload";

interface TextSubmission {
  id: string;
  threadId: string;
  modelLoad?: boolean;
}

interface ModelLoadAttempt extends TextSubmission {
  settings: ChatModelLoadSettings;
  loadSlotId?: "slot-b";
  failure?: { message: string; code: string | null; device?: "AUTO" | "CPU" | "GPU"; restoredModelId?: string };
}

function setModelLoadAttempt(
  attempts: Map<string, ModelLoadAttempt>, threadId: string, attempt?: ModelLoadAttempt,
) {
  if (!attempt && !attempts.has(threadId)) return attempts;
  const next = new Map(attempts);
  if (attempt) next.set(threadId, attempt);
  else next.delete(threadId);
  return next;
}

interface TextJobWatch {
  jobId: string;
  threadId: string;
  jobOnly: boolean;
  checkTerminalAt?: number;
  checkTerminal: () => Promise<void>;
  close: () => void;
}

type DraftAttachment =
  | { status: "saving"; filename: string }
  | { status: "failed"; message: string; retryFile?: File };

export type TextSidebarRow = Pick<TextThread, "id" | "title" | "folderId"> & {
  archived: boolean;
  hasWork: boolean;
  hasTranscript: boolean;
};

const EMPTY_SIDEBAR_ROWS: readonly TextSidebarRow[] = [];

function confirmsSubmission(job: TextJob | null | undefined, submission: TextSubmission) {
  return job?.id === submission.id && job.threadId === submission.threadId && job.status !== "idle"
    && !!job.modelLoad === !!submission.modelLoad;
}

function sameTextJob(current: TextJob, next: TextJob) {
  return current.id === next.id && current.status === next.status && current.phase === next.phase
    && current.partialText === next.partialText && current.partialReasoning === next.partialReasoning
    && current.image?.name === next.image?.name && current.images?.length === next.images?.length
    && current.toolEvents === next.toolEvents && current.finishedAt === next.finishedAt;
}

function isTerminalTextJob(job: TextJob) {
  return job.status === "complete" || job.status === "failed" || job.status === "stopped";
}

function reconcileRunningTextJob(current: TextJob, next: TextJob): TextJob {
  if (next.status !== "running" || next.id !== current.id || next.threadId !== current.threadId) return next;
  // Status polling may have captured the job before the stream delivered its final update.
  if (isTerminalTextJob(current)) return current;
  if (current.status !== "running") return next;
  return {
    ...next,
    partialText: keepStreamedText(current.partialText, next.partialText) ?? "",
    partialReasoning: keepStreamedText(current.partialReasoning, next.partialReasoning),
    image: next.image ?? current.image,
    images: next.images ?? current.images,
    toolEvents: next.toolEvents ?? current.toolEvents,
  };
}

function applyTextJobStatus(current: TextRuntimeStatus, job: TextJob): TextRuntimeStatus {
  const next = reconcileRunningTextJob(current.job, job);
  if (sameTextJob(current.job, next)) return current;
  // Job-only responses carry the residency observed when that job settled.
  // Full status reads can see later evictions and remain authoritative.
  if (isTerminalTextJob(next) && next.residentModels) {
    const primary = next.residentModels.find(({ slotId }) => slotId === "slot-a") ?? null;
    return { ...current, job: next, residentModel: primary, residentModels: next.residentModels };
  }
  return {
    ...current, job: next,
    ...(isTerminalTextJob(next) && next.residentModel !== undefined ? { residentModel: next.residentModel } : {}),
  };
}

function settleTextJob(workspace: TextThreadWorkspace, job: TextJob, lastRunningJob: TextJob,
  models: TextRuntimeStatus["models"], observedAt: number): TextThreadWorkspace {
  const { id: jobId, threadId, status: outcome } = job;
  if (job.modelLoad || !jobId || !threadId || (outcome !== "complete" && outcome !== "failed" && outcome !== "stopped")) return workspace;
  const thread = workspace.threads.find((item) => item.id === threadId && item.pendingJobId === jobId);
  if (!thread) return workspace;

  const preview = pendingTextReply(thread, lastRunningJob);
  const image = job.image ?? job.images?.[0] ?? preview?.generatedImage;
  const finalText = job.partialText?.trim() ? job.partialText : "";
  const empty = outcome === "complete" && !finalText && !image;
  const content = outcome === "complete" && finalText ? finalText : keepStreamedText(preview?.content, finalText) ?? "";
  const emptyError = job.result?.finishReason === "length"
    ? "The model reached the output limit before finishing an answer. Increase Maximum output in Chat settings or try a shorter prompt."
    : content ? "The model finished without a final answer. The partial response was kept."
    : "The model returned no answer. Retry, edit your message, or send a new one.";
  const model = models.find((item) => item.id === job.modelId);
  const failureDiagnostics = empty ? captureTextFailure({
    stage: "checking-reply", runtime: model && (model.format === "gguf" ? "gguf" : "openvino"),
    device: job.result?.device === "CPU" || job.result?.device === "GPU" ? job.result.device : undefined,
  })
    : outcome === "failed" ? captureTextFailure(job.failureDiagnostics ?? undefined) : undefined;
  const assistant: TextMessage = {
    id: `response-${jobId}`, jobId, role: "assistant", content,
    status: empty ? "failed" : outcome,
    error: empty ? emptyError : job.error,
    errorCode: empty ? "empty-response" : textFailureCode(job.errorCode, outcome === "failed" ? job.error : undefined),
    failureDiagnostics,
    reasoning: outcome === "complete" && job.partialReasoning?.trim() ? job.partialReasoning
      : keepStreamedText(preview?.reasoning, job.partialReasoning),
    toolEvents: job.toolEvents ?? preview?.toolEvents,
    webSources: thread.pendingWebSources?.length ? thread.pendingWebSources : undefined,
    generatedImage: image,
    generatedImages: job.images ?? preview?.generatedImages,
    modelName: job.result?.modelName ?? model?.name ?? "Unavailable model",
    createdAt: job.finishedAt ? job.finishedAt * 1000 : observedAt,
    metrics: textResponseMetrics(job.result),
    requestContext: thread.pendingContext,
  };
  const inspectionTarget = thread.messages.find((message) => message.inspectionJobId === jobId);
  const messages = inspectionTarget
    ? thread.messages.map((message) => message === inspectionTarget ? {
      ...message, inspectionJobId: undefined,
      content: job.result?.visionChecked ? assistant.content : message.content,
      metrics: job.result?.visionChecked ? assistant.metrics : message.metrics,
      status: assistant.status, error: assistant.error, errorCode: assistant.errorCode, failureDiagnostics,
    } : message)
    : thread.messages.some((message) => message.jobId === jobId) ? thread.messages : finishTextReply(thread, assistant);
  const unavailable = job.unavailableDocumentIds ?? [];
  const checkedDocuments = unavailable.length > 0 || (outcome === "complete" && !job.inspection);
  const documents = checkedDocuments && thread.documents?.some((document) =>
    !!document.unavailable !== unavailable.includes(document.id))
    ? thread.documents.map((document) => ({ ...document, unavailable: unavailable.includes(document.id) || undefined }))
    : thread.documents;
  return { ...workspace, threads: workspace.threads.map((item) => item === thread
    ? { ...thread, pendingJobId: null, pendingPreview: undefined, pendingContext: undefined, pendingWebSources: undefined, documents, messages, updatedAt: observedAt }
    : item) };
}

function useTextReplyPause(job: TextJob | null) {
  const id = job?.status === "running" ? job.id : null;
  const phase = job?.phase;
  const text = job?.partialText?.trimEnd();
  const reasoning = job?.partialReasoning?.trimEnd();
  const delay = text || reasoning ? 8_000 : phase?.startsWith("Waiting for") ? 12_000 : 25_000;
  // Each change in generation output or phase starts a fresh wait. Repeated status polls share it.
  const progress = useMemo(() => id ? { delay } : null, [id, phase, text, reasoning, delay]);
  const [pausedProgress, setPausedProgress] = useState<typeof progress>(null);
  useEffect(() => {
    if (!progress) return;
    const timer = window.setTimeout(() => setPausedProgress(progress), progress.delay);
    return () => window.clearTimeout(timer);
  }, [progress]);
  return progress !== null && progress === pausedProgress;
}

function untouchedNewChat(thread: TextThread) {
  return !thread.archived && !thread.renamed &&
    !thread.messages.length && !thread.draft && !thread.draftImage && !thread.draftContextImage && !thread.pendingJobId && !thread.systemPrompt &&
    !thread.documents?.length && !thread.promptEdit && !thread.modelId && !thread.sampling && !thread.loadOptions &&
    !thread.imageRenderSettings && thread.title === "New text thread" &&
    thread.contextSize === 8192 && thread.temperature === 0.7 && thread.topP === 0.9 && (thread.maxNewTokens === 0 || thread.maxNewTokens === 512);
}

function newChatModelSettings(workspace: TextThreadWorkspace, status: TextRuntimeStatus): Partial<TextThread> | undefined {
  if (!workspace.modelDefaults || !Object.keys(workspace.modelDefaults).length) return;
  const modelId = resolveTextModel(status, { modelId: null });
  if (!modelId) return { pendingModelDefaults: [] };
  const defaults = workspace.modelDefaults[modelId];
  return defaults ? { ...defaults, modelId } : undefined;
}

function applyPendingModelDefaults(workspace: TextThreadWorkspace, status: TextRuntimeStatus): TextThreadWorkspace {
  if (!workspace.threads.some((thread) => thread.pendingModelDefaults)) return workspace;
  const settings = newChatModelSettings(workspace, status);
  if (settings?.pendingModelDefaults) return workspace;
  return { ...workspace, threads: workspace.threads.map((thread) => {
    if (!thread.pendingModelDefaults) return thread;
    const inherited = { ...settings };
    for (const key of thread.pendingModelDefaults) delete inherited[key];
    return { ...thread, ...inherited, pendingModelDefaults: undefined };
  }) };
}

function openNewChat(workspace: TextThreadWorkspace, status: TextRuntimeStatus): TextThreadWorkspace {
  const untouched = workspace.threads.find(untouchedNewChat);
  const settings = newChatModelSettings(workspace, status);
  if (untouched) {
    const next = showChatThread(workspace, untouched.id);
    return settings ? { ...next, threads: workspace.threads.map((thread) =>
      thread === untouched ? { ...thread, ...settings } : thread) } : next;
  }
  const thread = { ...createTextThread(), ...settings };
  return { ...showChatThread(workspace, thread.id), threads: [thread, ...workspace.threads] };
}

function copyChat(source: TextThread, messageId?: string, revision?: string, fork = false): TextThread | undefined {
  const index = messageId === undefined ? undefined : source.messages.findIndex((message) =>
    message.id === messageId || message.alternatives?.some((version) => version.id === messageId));
  if (index === -1) return;
  const message = index === undefined ? undefined : source.messages[index];
  const editing = revision !== undefined;
  if (editing && message?.role !== "user") return;
  const prefix = index === undefined ? source.messages : source.messages.slice(0, index + (editing ? 0 : 1));
  if (!editing && index !== undefined && message) prefix[index] = showReplyVersion(message, messageId);
  const suffix = messageId === undefined ? " (copy)" : fork ? " (fork)" : " (branch)";
  const draftContextImage = editing ? message?.includedImage : messageId === undefined ? source.draftContextImage : undefined;
  const imageOwner = editing ? message?.includedImageThreadId ?? findChatImage(source, draftContextImage)?.originThreadId : draftContextImageOwner(source);
  return {
    ...source, id: createTextThread().id, title: source.title.slice(0, 80 - suffix.length) + suffix,
    archived: false, renamed: true, updatedAt: Date.now(), pendingJobId: null, pendingPreview: undefined, pendingContext: undefined,
    messages: copyTextHistory(source, prefix),
    versions: messageId === undefined ? source.versions?.map((version) => ({
      ...version, messages: copyTextHistory({ id: source.id, messages: version.messages }),
    })) : undefined,
    sourceThreadId: messageId === undefined ? undefined : source.id,
    promptEdit: undefined,
    draft: revision ?? (messageId === undefined ? source.draft : ""),
    draftImage: editing ? message?.image : messageId === undefined ? source.draftImage : undefined,
    draftContextImage,
    draftContextImageThreadId: draftContextImage ? imageOwner ?? source.id : undefined,
  };
}

function addEditedChat(workspace: TextThreadWorkspace, sourceId: string, branch: TextThread): TextThreadWorkspace {
  return {
    ...showChatThread(workspace, branch.id, workspace.secondaryId === sourceId ? "secondary" : "primary"),
    threads: [branch, ...workspace.threads.map((thread) => thread.id === sourceId ? { ...thread, promptEdit: undefined } : thread)],
  };
}

export function useTextChat(ready: boolean, computeDevice: "GPU" | "CPU" = "GPU", imageGpuAvailable?: boolean) {
  const [{ workspace, messageDeletions, status, lastRunningJob, modelLoadAttempts }, setChatState] = useState(() => ({
    workspace: createTextWorkspace(),
    messageDeletions: new Map<string, TextMessageDeletion[]>(),
    status: idleStatus,
    lastRunningJob: idleStatus.job,
    modelLoadAttempts: new Map<string, ModelLoadAttempt>(),
  }));
  const liveJobRef = useRef(lastRunningJob);
  const committedRunningJob = useRef(lastRunningJob);
  // The stream can publish text between workspace renders. Only merge a new
  // committed snapshot so a draft edit cannot restore an older live reply.
  if (committedRunningJob.current !== lastRunningJob) {
    committedRunningJob.current = lastRunningJob;
    liveJobRef.current = reconcileRunningTextJob(liveJobRef.current, lastRunningJob);
  }
  const setWorkspace = useCallback((update: SetStateAction<TextThreadWorkspace>) => {
    setChatState((current) => {
      const workspace = typeof update === "function" ? update(current.workspace) : update;
      return workspace === current.workspace ? current : { ...current, workspace };
    });
  }, []);
  const setStatus = useCallback((update: SetStateAction<TextRuntimeStatus>, checkMissingLoads = false) => {
    const observedAt = Date.now();
    const live = liveJobRef.current;
    setChatState((current) => {
      const status = typeof update === "function" ? update(current.status) : update;
      if (status === current.status && !checkMissingLoads) return current;
      const job = status.job;
      const attempt = job.threadId ? current.modelLoadAttempts.get(job.threadId) : undefined;
      const loadSettled = attempt && !attempt.failure && isTerminalTextJob(job) && confirmsSubmission(job, attempt);
      // Commit the terminal status and transcript together so a completed reply
      // never renders once more as a pending response.
      const lastRunning = (job.status === "stopped" || job.status === "failed") &&
        live.status === "running" && live.id === job.id && live.threadId === job.threadId
        ? reconcileRunningTextJob(current.lastRunningJob, live) : current.lastRunningJob;
      let settled = job === current.status.job ? current.workspace
        : settleTextJob(current.workspace, job, lastRunning, status.models, observedAt);
      if (loadSettled && job.status === "complete") {
        settled = {
          ...settled,
          threads: settled.threads.map((thread) => thread.id === attempt.threadId
            ? { ...thread, ...attempt.settings, pendingModelDefaults: undefined, updatedAt: observedAt }
            : thread),
        };
      }
      const catalogChanged = status.models !== current.status.models || status.defaultModelId !== current.status.defaultModelId ||
        status.ggufAvailable !== current.status.ggufAvailable || status.runtimeAvailable !== current.status.runtimeAvailable;
      const workspace = catalogChanged ? applyPendingModelDefaults(settled, status) : settled;
      let modelLoadAttempts = loadSettled ? setModelLoadAttempt(current.modelLoadAttempts, attempt.threadId,
        job.status === "failed" ? {
          ...attempt, failure: { message: job.error || "Could not load this model.",
            code: textFailureCode(job.errorCode, job.error), device: job.failureDiagnostics?.device,
            restoredModelId: job.restoredModelId ?? undefined },
        } : undefined) : current.modelLoadAttempts;
      if (checkMissingLoads) {
        for (const [threadId, attempt] of modelLoadAttempts) {
          if (attempt.failure || confirmsSubmission(job, attempt)) continue;
          modelLoadAttempts = setModelLoadAttempt(modelLoadAttempts, threadId, {
            ...attempt, failure: { message: "The text runtime lost this load. Review the settings and try again.", code: null },
          });
        }
      }
      if (status === current.status && modelLoadAttempts === current.modelLoadAttempts) return current;
      return { ...current, status, workspace, modelLoadAttempts,
        lastRunningJob: job.status === "running" ? job : current.lastRunningJob };
    });
  }, []);
  const clearModelLoadAttempt = useCallback((threadId: string, id?: string) => {
    setChatState((current) => {
      const attempt = current.modelLoadAttempts.get(threadId);
      if (!attempt || (id && attempt.id !== id)) return current;
      return { ...current, modelLoadAttempts: setModelLoadAttempt(current.modelLoadAttempts, threadId) };
    });
  }, []);
  const [conversationStore] = useState(createTextThreadStorage);
  const [storageReady, setStorageReady] = useState(false);
  const [storageAttempt, setStorageAttempt] = useState(0);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const statusRef = useRef(status);
  useLayoutEffect(() => { statusRef.current = status; }, [status]);
  const savingTranscript = useRef(false);
  const scheduledWorkspace = useRef<TextThreadWorkspace>(workspace);
  const queuedNewChat = useRef(false);
  const resettingStorage = useRef(false);
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [modelAction, setModelAction] = useState<string | null>(null);
  const [attachmentStates, setAttachmentStates] = useState(() => new Map<string, DraftAttachment>());
  const attachmentRequests = useRef(new Map<string, AbortController>());
  const [attachingDocument, setAttachingDocument] = useState(false);
  const documentUpload = useRef(false);
  const modelActionRef = useRef(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const replyPaused = useTextReplyPause(status.job);
  const [actionError, setError] = useState<{
    message: string; threadId?: string; recovery?: TextErrorRecovery; modelId?: string; code?: string | null;
  } | null>(null);
  const setActionError = useCallback((message: string | null, threadId?: string, recovery?: TextErrorRecovery, modelId?: string, code?: string | null) => {
    setError(message ? { message, threadId, recovery, modelId, code } : null);
  }, []);
  const dismissActionError = useCallback((shown: NonNullable<typeof actionError>) => {
    setError((current) => current === shown ? null : current);
  }, []);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [stopFailure, setStopFailure] = useState<{ id: string; message: string } | null>(null);
  const dismissStopFailure = useCallback((id: string) => {
    setStopFailure((current) => current?.id === id ? null : current);
  }, []);
  const stopDispatched = useRef<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const submission = useRef<TextSubmission | null>(null);
  const activePoll = useRef<symbol | null>(null);
  const jobWatch = useRef<TextJobWatch | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const invalidatePoll = useCallback(() => {
    activePoll.current = null;
  }, []);
  const beginSubmission = useCallback((id: string, threadId: string, modelLoad = false) => {
    const pending = { id, threadId, modelLoad };
    submission.current = pending;
    invalidatePoll();
    setSubmitting(true);
    return pending;
  }, [invalidatePoll]);
  const finishSubmission = useCallback((pending: TextSubmission) => {
    if (submission.current !== pending) return;
    submission.current = null;
    setSubmitting(false);
  }, []);
  useLayoutEffect(() => {
    if (ready) return;
    jobWatch.current?.close();
    invalidatePoll();
    if (submission.current) finishSubmission(submission.current);
    const interrupted = liveJobRef.current;
    setWorkspace((current) => checkpointTextReply(current, interrupted));
    setStatus((current) => current.residentModel || current.residentModels?.length
      ? { ...current, residentModel: null, residentModels: undefined }
      : current);
    setStatusLoaded(false);
    setStatusError(null);
    stopDispatched.current = null;
    setStoppingId(null);
    setStopFailure(null);
  }, [finishSubmission, invalidatePoll, ready, setStatus, setWorkspace]);
  const submissionIsMissing = useCallback(async (pending: TextSubmission) => {
    if (submission.current !== pending) return false;
    try {
      const latest = await fetchTextStatus();
      if (submission.current !== pending) return false;
      if (!latest.job || typeof latest.job.status !== "string") throw new Error("Invalid text job status.");
      invalidatePoll();
      setStatus(latest);
      setStatusError(null);
      return !confirmsSubmission(latest.job, pending);
    } catch {
      if (submission.current === pending) setStatusError("Lost the connection to the text runtime.");
      return false;
    }
  }, [invalidatePoll, setStatus]);
  const primaryThread = useMemo(
    () => workspace.threads.find((thread) => thread.id === workspace.activeId) ?? workspace.threads[0]!,
    [workspace],
  );
  const secondaryThread = workspace.threads.find((thread) => thread.id === workspace.secondaryId);
  const activePane = visibleChatPane(workspace);
  const activeThread = activePane === "secondary" && secondaryThread ? secondaryThread : primaryThread;
  const getThread = useCallback((id: string) => workspaceRef.current.threads.find((thread) => thread.id === id), []);
  const threads = workspace.threads;
  // Draft edits and reply checkpoints do not change a navigation row.
  const sidebarCache = useRef(EMPTY_SIDEBAR_ROWS);
  const sidebarThreads = useMemo(() => {
    if (!storageReady) return EMPTY_SIDEBAR_ROWS;
    const previous = sidebarCache.current;
    const rows = threads.map((thread, index) => {
      const { id, title, folderId } = thread;
      const archived = thread.archived === true;
      const hasTranscript = thread.messages.length > 0;
      const hasWork = hasTextThreadWork(thread);
      const row = previous[index];
      if (row?.id === id && row.title === title && row.folderId === folderId && row.archived === archived
        && row.hasWork === hasWork && row.hasTranscript === hasTranscript) return row;
      return { id, title, folderId, archived, hasWork, hasTranscript };
    });
    if (rows.length === previous.length && rows.every((row, index) => row === previous[index])) return previous;
    sidebarCache.current = rows;
    return rows;
  }, [storageReady, threads]);
  const hasPendingReply = threads.some((thread) => !!thread.pendingJobId);
  const runtimeJobId = status.job.id;
  const responding = status.job.status === "running" || hasPendingReply;
  const supportsJobPolling = status.supportsJobPolling === true;
  const useJobPoll = responding && supportsJobPolling;
  const watchedJobId = status.supportsJobEvents && status.job.status === "running" ? status.job.id : null;
  const watchedThreadId = watchedJobId ? status.job.threadId : null;
  const attachmentReady = ready && storageReady;
  const savingAttachment = [...attachmentStates.values()].some((attachment) => attachment.status === "saving");
  const busy = !!modelAction || attachingDocument || submitting || responding
    || isTextModelInstalling(status.modelInstall) || status.runtimeInstall?.status === "installing";

  useEffect(() => {
    let mounted = true;
    void conversationStore.load().then((saved) => {
      if (!mounted || resettingStorage.current) return;
      scheduledWorkspace.current = saved;
      const newChatRequested = queuedNewChat.current;
      queuedNewChat.current = false;
      const observedAt = Date.now();
      setChatState((current) => {
        const next = newChatRequested ? openNewChat(saved, current.status) : saved;
        const settled = settleTextJob(next, current.status.job, current.lastRunningJob, current.status.models, observedAt);
        return { ...current, workspace: applyPendingModelDefaults(settled, current.status) };
      });
      setStorageReady(true);
      setStorageError(null);
    }).catch(() => {
      if (mounted) setStorageError("Chat history could not be opened.");
    });
    return () => { mounted = false; };
  }, [conversationStore, storageAttempt]);

  const persist = useCallback((checkpoint?: TextThreadWorkspace) => {
    if (!storageReady || resettingStorage.current) return;
    const snapshot = checkpoint ?? checkpointTextReply(workspaceRef.current, liveJobRef.current);
    void conversationStore.save(snapshot).then(() => setStorageError(null)).catch(() => {
      setStorageError("Chat changes could not be saved. Keep Fern open and retry to save your changes.");
    });
  }, [conversationStore, storageReady]);

  const retryStorage = useCallback(() => {
    if (storageReady) persist();
    else { setStorageError(null); setStorageAttempt((value) => value + 1); }
  }, [persist, storageReady]);

  useEffect(() => {
    if (!storageReady) return;
    const previous = scheduledWorkspace.current;
    scheduledWorkspace.current = workspace;
    const saveImmediately = previous.activeId !== workspace.activeId || previous.modelDefaults !== workspace.modelDefaults ||
      previous.threads.length !== workspace.threads.length ||
      workspace.threads.some((thread, index) => {
        const before = previous.threads[index];
        return !before || before.id !== thread.id || before.messages !== thread.messages ||
          before.versions !== thread.versions || before.pendingJobId !== thread.pendingJobId ||
          before.documents !== thread.documents;
      });
    if (saveImmediately) { persist(); return; }
    const timer = window.setTimeout(persist, 180);
    return () => window.clearTimeout(timer);
  }, [persist, storageReady, workspace]);

  useEffect(() => {
    if (!storageReady) return;
    const flush = () => {
      if (resettingStorage.current) return;
      const snapshot = checkpointTextReply(workspaceRef.current, liveJobRef.current);
      conversationStore.checkpointOnExit(snapshot);
      persist(snapshot);
    };
    window.addEventListener("pagehide", flush);
    const flushWhenHidden = () => { if (document.hidden) flush(); };
    document.addEventListener("visibilitychange", flushWhenHidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", flushWhenHidden);
    };
  }, [conversationStore, persist, storageReady]);

  useEffect(() => {
    if (!hasPendingReply || status.job.status !== "running") return;
    const timer = window.setInterval(() => {
      setWorkspace((current) => checkpointTextReply(current, liveJobRef.current));
    }, 1500);
    return () => window.clearInterval(timer);
  }, [hasPendingReply, status.job.status]);

  const pollStatus = useCallback(async (jobOnly: boolean) => {
    if (!ready || activePoll.current) return;
    const poll = Symbol();
    activePoll.current = poll;
    try {
      let snapshot = jobOnly ? undefined : await fetchTextStatus();
      let job = snapshot ? snapshot.job : await fetchTextJob();
      if (activePoll.current !== poll) return;
      const currentJob = statusRef.current.job;
      if (jobOnly && job && currentJob.status === "running" && currentJob.modelLoad && job.id !== currentJob.id) {
        // A missing load can mean the runtime restarted and lost all residency.
        snapshot = await fetchTextStatus();
        if (activePoll.current !== poll) return;
        job = snapshot.job;
      }
      if (!job || typeof job.status !== "string") throw new Error("The text runtime returned an invalid status.");
      const pending = submission.current;
      const confirmed = !pending || confirmsSubmission(job, pending);
      // A matching live job can confirm a send before its HTTP receipt arrives.
      if (pending && confirmed) finishSubmission(pending);
      if (snapshot) {
        setStatus((current) => reuseUnchangedStatus(current, {
          ...snapshot, job: confirmed ? reconcileRunningTextJob(current.job, job) : current.job,
        }), confirmed);
        setStatusLoaded(true);
      } else if (confirmed) {
        setStatus((current) => applyTextJobStatus(current, job));
      }
      setStatusError(null);
    } catch (error) {
      if (activePoll.current === poll) setStatusError(jobOnly ? "Lost the connection to the text runtime."
        : error instanceof Error ? error.message : "Could not check text models.");
    } finally {
      if (activePoll.current === poll) activePoll.current = null;
    }
  }, [finishSubmission, ready, setStatus]);

  const refresh = useCallback(() => pollStatus(useJobPoll), [pollStatus, useJobPoll]);
  const refreshModels = useCallback(() => pollStatus(false), [pollStatus]);
  const checkingStarterGpu = computeDevice === "GPU" && status.checkingStarterGpu;
  useEffect(() => { void pollStatus(false); }, [pollStatus, refreshKey]);
  useEffect(() => {
    if (!ready) return;
    const timer = window.setInterval(() => {
      if (document.hidden && !busy && !useJobPoll && !stoppingId) return;
      const watch = jobWatch.current;
      // A live stream can miss the terminal update after Stop.
      if (!useJobPoll || watch?.checkTerminalAt === undefined || stoppingId) void refresh();
      else if (performance.now() >= watch.checkTerminalAt && !activePoll.current) {
        // A connection can stay open without delivering the final job update.
        void watch.checkTerminal();
      }
    }, useJobPoll ? 150 : busy || checkingStarterGpu ? 500 : 4000);
    return () => window.clearInterval(timer);
  }, [ready, busy, checkingStarterGpu, refresh, stoppingId, useJobPoll]);

  const watchTextJob = useCallback((jobId: string, threadId: string, jobOnly: boolean) => {
    const existing = jobWatch.current;
    if (existing?.jobId === jobId && existing.threadId === threadId && existing.jobOnly === jobOnly) return existing;
    existing?.close();
    const retryInterval = 500;
    let retryDelay = retryInterval;
    let retryTimer: number | undefined;
    let unsubscribe: (() => void) | undefined;
    let checkingTerminal = false;
    let lastRootCommitAt = 0;
    const onJob = (job: TextJob) => {
      if (jobWatch.current !== watch) return;
      const pending = submission.current;
      if (pending && !confirmsSubmission(job, pending)) return;
      if (pending) finishSubmission(pending);
      retryDelay = retryInterval;
      const terminal = isTerminalTextJob(job);
      // Publish every SSE delta to the atomic streaming store (rAF-batched) so
      // active leaf messages stream at 60-120 Hz without reconciling the App tree.
      if (terminal) {
        clearStreamingJob(job.id);
        window.clearTimeout(retryTimer);
        unsubscribe?.();
      } else {
        publishStreamingJob(job);
      }
      if (watch.checkTerminalAt === undefined || terminal) invalidatePoll();
      watch.checkTerminalAt = terminal ? Infinity : performance.now() + QUIET_JOB_POLL_INTERVAL_MS;
      const prev = liveJobRef.current;
      const lifecycleChanged =
        terminal ||
        prev.id !== job.id ||
        prev.status !== job.status ||
        prev.phase !== job.phase ||
        prev.image?.name !== job.image?.name ||
        (prev.images?.length ?? 0) !== (job.images?.length ?? 0) ||
        prev.toolEvents !== job.toolEvents;
      const reconciled =
        terminal && prev.id === job.id && prev.threadId === job.threadId && prev.status === "running"
          ? {
              ...job,
              partialText: keepStreamedText(prev.partialText, job.partialText) ?? job.partialText,
              partialReasoning: keepStreamedText(prev.partialReasoning, job.partialReasoning),
            }
          : reconcileRunningTextJob(prev, job);
      liveJobRef.current = reconciled;
      const now = performance.now();
      if (lifecycleChanged || now - lastRootCommitAt >= 320) {
        lastRootCommitAt = now;
        setStatus((current) => {
          if (current.job.id !== jobId || current.job.threadId !== threadId || current.job.status !== "running") return current;
          return applyTextJobStatus(current, reconciled);
        });
      }
      setStatusError(null);
    };
    const onLost = () => {
      if (jobWatch.current !== watch) return;
      watch.checkTerminalAt = undefined;
      void pollStatus(jobOnly);
      retryTimer = window.setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 4000);
    };
    const connect = () => {
      if (jobWatch.current === watch) unsubscribe = subscribeToTextJob(threadId, jobId, onJob, onLost);
    };
    const checkTerminal = async () => {
      if (checkingTerminal) return;
      checkingTerminal = true;
      watch.checkTerminalAt = performance.now() + QUIET_JOB_POLL_INTERVAL_MS;
      try {
        const job = await fetchTextJob();
        // The stream owns live progress, but a restarted runtime may lose the open load.
        if (job?.id === jobId && job.threadId === threadId && isTerminalTextJob(job)) onJob(job);
        else if (job && job.id !== jobId && statusRef.current.job.id === jobId && statusRef.current.job.modelLoad) {
          void pollStatus(false);
        }
      } catch { /* The regular recovery path still handles connection failures. */ }
      finally { checkingTerminal = false; }
    };
    const watch: TextJobWatch = { jobId, threadId, jobOnly, checkTerminal, close: () => {
      if (jobWatch.current !== watch) return;
      jobWatch.current = null;
      window.clearTimeout(retryTimer);
      unsubscribe?.();
    } };
    jobWatch.current = watch;
    connect();
    return watch;
  }, [finishSubmission, invalidatePoll, pollStatus, setStatus]);

  useEffect(() => () => jobWatch.current?.close(), []);
  useEffect(() => {
    if (!ready || !watchedThreadId || !watchedJobId) return;
    return watchTextJob(watchedJobId, watchedThreadId, supportsJobPolling).close;
  }, [ready, supportsJobPolling, watchTextJob, watchedJobId, watchedThreadId]);

  const acceptJob = useCallback((accepted: TextJobAcceptance, pending: TextSubmission) => {
    if (submission.current !== pending) return;
    const job = "textJob" in accepted ? accepted.textJob : accepted.job?.job;
    if (!confirmsSubmission(job, pending)) throw new Error("Fern did not receive confirmation for this response.");
    invalidatePoll();
    setStatus((current) => "textJob" in accepted ? applyTextJobStatus(current, accepted.textJob) : accepted.job);
    setStatusError(null);
    // The runtime has accepted the job. Start listening while React commits its status.
    const status = "textJob" in accepted ? statusRef.current : accepted.job;
    if (status.supportsJobEvents && job?.status === "running") {
      watchTextJob(pending.id, pending.threadId, status.supportsJobPolling === true);
    }
  }, [invalidatePoll, setStatus, watchTextJob]);

  const requestStop = useCallback((requestId: string, awaiting?: { threadId: string; modelId: string | null; modelLoad?: true }) => {
    if (stopDispatched.current === requestId) return;
    stopDispatched.current = requestId;
    void stopTextGeneration(requestId, awaiting?.threadId).then((receipt) => {
      if (stopDispatched.current !== requestId) return;
      const job = receipt?.textJob;
      if (job?.id === requestId && isTerminalTextJob(job)) {
        setStatus((current) => current.job.status === "running" && current.job.id === requestId && current.job.threadId === job.threadId
          ? applyTextJobStatus(current, job) : current);
        return;
      }
      if (!receipt?.cancelledBeforeStart || !awaiting) return;
      const pending = submission.current;
      if (pending?.id === requestId) finishSubmission(pending);
      if (awaiting.modelLoad) {
        clearModelLoadAttempt(awaiting.threadId, requestId);
        stopDispatched.current = null;
        setStoppingId((current) => current === requestId ? null : current);
        return;
      }
      const observedAt = Date.now();
      const stoppedJob: TextJob = { ...idleStatus.job, id: requestId, threadId: awaiting.threadId, modelId: awaiting.modelId,
        status: "stopped", finishedAt: observedAt / 1000 };
      setChatState((current) => {
        const workspace = settleTextJob(current.workspace, stoppedJob, current.lastRunningJob, current.status.models, observedAt);
        return workspace === current.workspace ? current : { ...current, workspace };
      });
    }).catch((error: unknown) => {
      if (stopDispatched.current !== requestId) return;
      stopDispatched.current = null;
      setStoppingId((current) => current === requestId ? null : current);
      setStopFailure({ id: requestId, message: error instanceof Error ? error.message : "Could not stop text generation." });
    });
  }, [clearModelLoadAttempt, finishSubmission, setStatus]);

  useEffect(() => {
    if (!ready || !statusLoaded || !stoppingId) return;
    const running = status.job.status === "running" && status.job.id === stoppingId;
    const thread = threads.find((item) => item.pendingJobId === stoppingId);
    const sending = submission.current;
    const pendingLoad = sending?.modelLoad && sending.id === stoppingId ? sending : null;
    if (!running && !thread && !pendingLoad) {
      stopDispatched.current = null;
      setStoppingId(null);
      return;
    }
    if (statusError) return;
    if (running) {
      if (status.job.phase !== "Stopping generation…") requestStop(stoppingId);
    } else if (status.supportsPendingStop) {
      if (pendingLoad) requestStop(stoppingId, { threadId: pendingLoad.threadId, modelId: null, modelLoad: true });
      else if (thread) requestStop(stoppingId, { threadId: thread.id, modelId: thread.modelId });
    }
  }, [ready, requestStop, status.job, status.supportsPendingStop, statusError, statusLoaded, stoppingId, threads]);

  // The model process may be gone while its last render is already on disk.
  useEffect(() => {
    if (!ready || !storageReady || !statusLoaded || submitting || statusError || !hasPendingReply) return;
    const controller = new AbortController();
    const timers = new Set<number>();
    const recover = async (threadId: string, jobId: string, attempt = 1) => {
      if (!workspaceRef.current.threads.some((thread) => thread.id === threadId && thread.pendingJobId === jobId)) return;
      let recovered: Awaited<ReturnType<typeof recoverChatImage>> | undefined;
      try {
        recovered = await recoverChatImage(threadId, jobId, controller.signal);
      } catch {
        if (controller.signal.aborted) return;
        if (attempt < 3) {
          // Unchanged idle snapshots do not re-render the hook, so retry on a timer.
          const timer = window.setTimeout(() => {
            timers.delete(timer);
            void recover(threadId, jobId, attempt + 1);
          }, 500 * attempt);
          timers.add(timer);
          return;
        }
      }
      if (controller.signal.aborted) return;
      const observedAt = Date.now();
      const { image, images } = recovered ?? {};
      setChatState((current) => {
        // A status poll may have found the response while the disk lookup was in flight.
        if (current.status.job.id === jobId) return current;
        const { workspace, lastRunningJob, status } = current;
        const thread = workspace.threads.find((item) => item.id === threadId && item.pendingJobId === jobId);
        if (!thread) return current;
        const preview = pendingTextReply(thread, lastRunningJob);
        const checkingImage = thread.messages.some((message) => message.inspectionJobId === jobId);
        let error = "The backend restarted before this response was saved. Retry the response.";
        if (checkingImage) error = "The backend restarted during the image check.";
        else if (!recovered) error = "The response stopped, and Fern couldn’t check for saved images. You can retry the response.";
        else if (image || images?.length || preview?.generatedImage) error = "The image was saved before the backend restarted.";
        else if (preview?.content || preview?.reasoning) error = "The backend restarted. The partial response was recovered.";
        const failed: TextJob = { ...idleStatus.job, id: jobId, threadId, modelId: thread.modelId,
          status: "failed", error, errorCode: "backend-restarted", failureDiagnostics: { stage: "connection-lost" },
          image, images: images?.length ? images : undefined };
        return { ...current, workspace: settleTextJob(workspace, failed, lastRunningJob, status.models, observedAt) };
      });
    };
    for (const { id, pendingJobId } of workspaceRef.current.threads) {
      if (pendingJobId && pendingJobId !== runtimeJobId) void recover(id, pendingJobId);
    }
    return () => {
      controller.abort();
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [hasPendingReply, ready, runtimeJobId, statusError, statusLoaded, storageReady, submitting]);

  const updateThread = useCallback((id: string, patch: Partial<TextThread>, versionChange?: {
    savedId: string; restoredId?: string;
  }) => {
    const updatedAt = Date.now();
    setChatState((current) => {
      const workspace = {
        ...current.workspace,
        threads: current.workspace.threads.map((thread) => {
          if (thread.id !== id) return thread;
          const updated = { ...thread, ...patch, updatedAt };
          const pending = thread.pendingModelDefaults;
          if (!pending) return updated;
          if ("modelId" in patch) return { ...updated, pendingModelDefaults: undefined };
          const overrides = textModelDefaultFields.filter((key) => key in patch && !pending.includes(key));
          return overrides.length ? { ...updated, pendingModelDefaults: [...pending, ...overrides] } : updated;
        }),
      };
      const deletions = versionChange && current.messageDeletions.get(id);
      if (!versionChange || !deletions?.length) return { ...current, workspace };
      // An Undo belongs to the transcript it changed, even while another version is open.
      const scoped = deletions.map((deletion) => !deletion.snapshotId ? { ...deletion, snapshotId: versionChange.savedId }
        : deletion.snapshotId === versionChange.restoredId ? { ...deletion, snapshotId: undefined } : deletion);
      return { ...current, workspace, messageDeletions: new Map(current.messageDeletions).set(id, scoped) };
    });
  }, []);

  const organize = useCallback((action: ChatOrganizationAction) => {
    setWorkspace((current) => organizeChats(current, action));
  }, []);

  const newThread = useCallback((requestedFolder?: string, comparisonPane?: ChatPane) => {
    if (!storageReady) { queuedNewChat.current = true; return; }
    const current = workspaceRef.current;
    const folders = current.folders ?? EMPTY_CHAT_FOLDERS;
    const folderId = folders.some((folder) => folder.id === requestedFolder) ? requestedFolder : undefined;
    const untouched = current.threads.find((thread) =>
      (!(comparisonPane || current.secondaryId) || (thread.id !== current.activeId && thread.id !== current.secondaryId)) &&
      thread.folderId === folderId && !attachmentStates.has(thread.id) && untouchedNewChat(thread));
    const folderObj = folderId ? folders.find((folder) => folder.id === folderId) : undefined;
    const thread = untouched ?? {
      ...createTextThread(),
      folderId,
      ...(folderObj?.defaultModelId ? { modelId: folderObj.defaultModelId } : {}),
    };
    setChatState((current) => {
      const { workspace, status } = current;
      const settings = newChatModelSettings(workspace, status);
      const placed = comparisonPane ? compareChatThread(workspace, thread.id, comparisonPane) : showChatThread(workspace, thread.id);
      const conversations = !untouched ? [{ ...thread, ...settings }, ...workspace.threads]
        : settings ? workspace.threads.map((item) => item.id === thread.id && untouchedNewChat(item) ? { ...item, ...settings } : item)
          : workspace.threads;
      return { ...current, workspace: { ...placed, threads: conversations,
        folders: revealChatFolder(workspace.folders ?? EMPTY_CHAT_FOLDERS, folderId) } };
    });
    setActionError(null);
    return thread.id;
  }, [attachmentStates, setActionError, storageReady]);

  const selectThread = useCallback((id: string) => {
    setWorkspace((current) => {
      const thread = current.threads.find((item) => item.id === id);
      return thread ? { ...showChatThread(current, id),
        folders: revealChatFolder(current.folders ?? EMPTY_CHAT_FOLDERS, thread.folderId) } : current;
    });
    setActionError(null);
  }, [setActionError]);

  const compareThread = useCallback((id: string, pane: ChatPane) => {
    setWorkspace((current) => {
      const thread = current.threads.find((item) => item.id === id);
      return thread ? { ...compareChatThread(current, id, pane),
        folders: revealChatFolder(current.folders ?? EMPTY_CHAT_FOLDERS, thread.folderId) } : current;
    });
  }, []);

  const focusPane = useCallback((pane: ChatPane) => {
    setWorkspace((current) => visibleChatPane(current) === pane || (pane === "secondary" && !current.secondaryId)
      ? current : { ...current, activePane: pane });
  }, []);

  const closePane = useCallback((pane: ChatPane) => setWorkspace((current) => closeChatPane(current, pane)), []);
  const resizePanes = useCallback((percent: number) => setWorkspace((current) => ({
    ...current, splitPercent: normalizeChatSplit(percent),
  })), []);

  const copyThread = useCallback((id: string, messageId?: string, fork = false) => {
    const source = workspaceRef.current.threads.find((thread) => thread.id === id);
    if (!source) return;
    const thread = copyChat(source, messageId, undefined, fork);
    if (!thread) return;
    setWorkspace((current) => ({ ...showChatThread(current, thread.id, current.secondaryId === id ? "secondary" : "primary"), threads: [thread, ...current.threads] }));
    setActionError(null);
    return thread.id;
  }, []);

  const selectReply = useCallback((threadId: string, messageId: string, versionId: string) => {
    if (submission.current) return;
    const thread = getThread(threadId);
    if (!thread || thread.pendingJobId) return;
    const current = thread.messages.at(-1);
    if (current?.id !== messageId || current.role !== "assistant") return;
    const selected = showReplyVersion(current, versionId);
    if (selected !== current) updateThread(thread.id, {
      messages: [...thread.messages.slice(0, -1), selected],
    });
  }, [getThread, updateThread]);

  const deleteMessage = useCallback((threadId: string, messageId: string, versionId?: string) => {
    const updatedAt = Date.now();
    setChatState((current) => {
      const threads = current.workspace.threads;
      const thread = threads.find((item) => item.id === threadId);
      const removed = thread && removeTextMessage(thread, messageId, updatedAt, versionId);
      if (!removed) return current;
      const deletions = current.messageDeletions.get(threadId) ?? [];
      return {
        ...current,
        workspace: { ...current.workspace, threads: threads.map((item) => item === thread ? removed.thread : item) },
        messageDeletions: new Map(current.messageDeletions).set(threadId, [...deletions, removed.deletion]),
      };
    });
  }, []);

  const undoMessageDeletion = useCallback((threadId: string) => {
    const updatedAt = Date.now();
    setChatState((current) => {
      const deletions = current.messageDeletions.get(threadId);
      const deletion = deletions?.at(-1);
      const threads = current.workspace.threads;
      const thread = threads.find((item) => item.id === threadId);
      if (!deletions || !deletion || !thread || thread.pendingJobId) return current;
      const restored = restoreTextMessages(thread, deletion, updatedAt);
      const messageDeletions = new Map(current.messageDeletions);
      if (deletions.length > 1) messageDeletions.set(threadId, deletions.slice(0, -1));
      else messageDeletions.delete(threadId);
      return {
        ...current,
        workspace: { ...current.workspace, threads: threads.map((item) => item === thread ? restored : item) },
        messageDeletions,
      };
    });
  }, []);

  const dismissMessageDeletion = useCallback((threadId: string) => {
    setChatState((current) => {
      if (!current.messageDeletions.has(threadId)) return current;
      const messageDeletions = new Map(current.messageDeletions);
      messageDeletions.delete(threadId);
      return { ...current, messageDeletions };
    });
  }, []);

  const updateAttachment = useCallback((threadId: string, attachment?: DraftAttachment) => {
    setAttachmentStates((current) => {
      if (!attachment && !current.has(threadId)) return current;
      const next = new Map(current);
      if (attachment) next.set(threadId, attachment);
      else next.delete(threadId);
      return next;
    });
  }, []);

  const clearAttachment = useCallback((threadId: string) => {
    attachmentRequests.current.get(threadId)?.abort();
    attachmentRequests.current.delete(threadId);
    updateAttachment(threadId);
  }, [updateAttachment]);

  const resetWorkspace = useCallback(async () => {
    const fresh = createTextWorkspace();
    resettingStorage.current = true;
    for (const upload of attachmentRequests.current.values()) upload.abort();
    attachmentRequests.current.clear();
    setAttachmentStates(new Map());
    try {
      await conversationStore.load();
      await conversationStore.save(fresh);
      conversationStore.clearLegacy();
      clearChatReadingPositions();
      workspaceRef.current = fresh;
      scheduledWorkspace.current = fresh;
      setChatState({ workspace: fresh, messageDeletions: new Map(), status: idleStatus, lastRunningJob: idleStatus.job,
        modelLoadAttempts: new Map() });
      setStorageReady(true);
      setStorageError(null);
    } finally { resettingStorage.current = false; }
    if (submission.current) finishSubmission(submission.current);
    invalidatePoll();
    setStatusLoaded(false);
    setRefreshKey((value) => value + 1);
    setActionError(null);
    setStoppingId(null);
    stopDispatched.current = null;
  }, [conversationStore, finishSubmission, invalidatePoll]);

  const renameThread = useCallback((id: string, title: string) => {
    const clean = title.trim().replace(/\s+/g, " ").slice(0, 80);
    if (clean) updateThread(id, { title: clean, renamed: true });
  }, [updateThread]);

  const archiveThread = useCallback((id: string) => {
    const updatedAt = Date.now();
    setWorkspace((current) => {
      const index = current.threads.findIndex((thread) => thread.id === id);
      if (index < 0) return current;
      const thread = current.threads[index];
      const threads = [...current.threads];
      threads[index] = { ...thread, archived: !thread.archived, updatedAt };
      return { ...current, threads };
    });
  }, [setWorkspace]);

  const deleteThread = useCallback((id: string) => {
    if (getThread(id)?.pendingJobId || (busy && status.job.threadId === id)) {
      setActionError("Stop the response before deleting this text thread.", id);
      return;
    }
    setWorkspace((current) => {
      const remaining = current.threads.filter((thread) => thread.id !== id);
      if (!remaining.length) {
        const fresh = createTextThread();
        return { ...current, activeId: fresh.id, secondaryId: undefined, activePane: "primary", threads: [fresh] };
      }
      if (current.secondaryId && (current.activeId === id || current.secondaryId === id))
        return { ...closeChatPane(current, current.activeId === id ? "primary" : "secondary"), threads: remaining };
      return { ...current, activeId: current.activeId === id ? remaining[0].id : current.activeId, threads: remaining };
    });
    saveChatReadingPosition(id);
    dismissMessageDeletion(id);
    clearAttachment(id);
    clearModelLoadAttempt(id);
  }, [busy, clearAttachment, clearModelLoadAttempt, dismissMessageDeletion, getThread, setActionError, setWorkspace, status.job.threadId]);

  const importModel = useCallback(async (format: "openvino" | "gguf" = "openvino", relinkModelId?: string) => {
    if (busy || modelActionRef.current || submission.current) return false;
    modelActionRef.current = true;
    setModelAction(relinkModelId ? "Locating model files…" : "Adding model…");
    setActionError(null);
    try {
      const source = format === "gguf" ? await window.studio.pickGgufFiles(relinkModelId ? "relink" : undefined)
        : await window.studio.pickTextModelFolder();
      if (!source?.length) return false;
      const result = await addTextModel(source, relinkModelId);
      activePoll.current = null;
      setStatus((current) => ({ ...current, models: result.models,
        recommendedModels: result.recommendedModels ?? current.recommendedModels,
        residentModel: result.residentModel === undefined ? current.residentModel : result.residentModel,
        residentModels: result.residentModels ?? current.residentModels }));
      setRefreshKey((value) => value + 1);
      return true;
    } catch (error) {
      setActionError(error instanceof Error ? error.message : relinkModelId ? "Could not locate this model." : "Could not add this model.");
      return false;
    } finally {
      modelActionRef.current = false;
      setModelAction(null);
    }
  }, [busy, setStatus]);

  const attachImages = useCallback(async (threadId: string, files: File[]) => {
    const activeThread = getThread(threadId);
    if (!activeThread) return;
    if (!attachmentReady || resettingStorage.current || !files.length || attachmentRequests.current.has(threadId)) return;
    if (activeThread.draftContextImage || files.length > 1) {
      updateAttachment(threadId, { status: "failed", message: activeThread.draftContextImage
        ? "Remove the selected conversation image before attaching a new file."
        : "Attach one image per message." });
      return;
    }
    const [file] = files;
    const upload = new AbortController();
    attachmentRequests.current.set(threadId, upload);
    updateAttachment(threadId, { status: "saving", filename: file.name });
    let readable = false;
    try {
      const data = await readReference(file);
      if (upload.signal.aborted) return;
      readable = true;
      const { image } = await uploadChatImage(data, upload.signal);
      if (upload.signal.aborted) return;
      if (!isChatImage(image)) throw new Error("Fern could not save this chat image.");
      setWorkspace((current) => {
        const target = current.threads.find((thread) => thread.id === threadId);
        if (!target || target.draftContextImage) return current;
        return { ...current, threads: current.threads.map((thread) => thread === target
          ? { ...thread, draftImage: image, updatedAt: Date.now() } : thread) };
      });
      updateAttachment(threadId);
    } catch (error) {
      if (!upload.signal.aborted) updateAttachment(threadId, {
        status: "failed", message: error instanceof Error && error.name !== "TimeoutError" && !(error instanceof TypeError)
          ? error.message : "Could not attach this image. Try again.",
        retryFile: readable ? file : undefined,
      });
    } finally {
      if (attachmentRequests.current.get(threadId) === upload) attachmentRequests.current.delete(threadId);
    }
  }, [attachmentReady, getThread, setWorkspace, updateAttachment]);

  const attachDocuments = useCallback(async (threadId: string, files: File[], replacementId?: string): Promise<boolean> => {
    const activeThread = getThread(threadId);
    if (!activeThread || !files.length || busy || documentUpload.current) return false;
    setActionError(null);
    if (replacementId && (files.length !== 1 || !activeThread.documents?.some((item) => item.id === replacementId && item.unavailable))) return false;
    if (!replacementId && files.length + (activeThread.documents?.length ?? 0) > MAX_CHAT_DOCUMENTS) {
      setActionError(`Attach up to ${MAX_CHAT_DOCUMENTS} documents per chat.`, threadId);
      return false;
    }
    documentUpload.current = true;
    setAttachingDocument(true);
    try {
      files.forEach(validateChatDocument);
      for (const file of files) {
        const { document } = await uploadChatDocument(file);
        if (!isChatDocument(document)) throw new Error("Fern could not save this document.");
        setWorkspace((current) => ({ ...current, threads: current.threads.map((thread) => {
          if (thread.id !== threadId) return thread;
          const documents = thread.documents ?? [];
          const targetId = replacementId ?? document.id;
          const target = documents.find((item) => item.id === targetId);
          if (!target) {
            return replacementId ? thread : { ...thread, documents: [...documents, document], updatedAt: Date.now() };
          }
          if (!target.unavailable) return thread;
          const alreadyAttached = documents.some((item) => item.id === document.id);
          const updated = documents.flatMap((item) => {
            if (item.id === document.id) return [document];
            if (item.id !== targetId) return [item];
            return alreadyAttached ? [] : [document];
          });
          return { ...thread, documents: updated, updatedAt: Date.now() };
        }) }));
      }
      return true;
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not attach this document.", threadId);
      return false;
    } finally {
      documentUpload.current = false;
      setAttachingDocument(false);
    }
  }, [busy, getThread, setActionError, setWorkspace]);

  const removeDocument = (threadId: string, id: string) => {
    const activeThread = getThread(threadId);
    if (!busy && activeThread) {
      updateThread(activeThread.id, { documents: activeThread.documents?.filter((item) => item.id !== id) });
      setActionError(null);
    }
  };

  const deleteModel = useCallback(async (id: string, action: TextModelRemoval) => {
    if (modelActionRef.current) return false;
    modelActionRef.current = true;
    setModelAction(action === "remove-download" ? "Removing download…" : "Unlinking model…");
    setActionError(null);
    try {
      const result = await removeTextModel(id, action);
      activePoll.current = null;
      setStatus((current) => ({ ...current, models: result.models,
        recommendedModels: result.recommendedModels ?? current.recommendedModels }));
      setRefreshKey((value) => value + 1);
      return true;
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not remove this model from Fern.");
      setRefreshKey((value) => value + 1);
      return false;
    } finally {
      modelActionRef.current = false;
      setModelAction(null);
    }
  }, [setStatus]);

  const unloadModel = useCallback(async (modelId: string, threadId?: string) => {
    if (busy || modelActionRef.current || submission.current || !residentTextModel(statusRef.current, modelId)) return;
    modelActionRef.current = true;
    setModelAction(UNLOADING_MODEL);
    setActionError(null);
    try {
      const { residentModel, residentModels } = await unloadTextModel(modelId);
      invalidatePoll();
      setStatus((current) => ({ ...current, residentModel,
        residentModels: residentModels ?? current.residentModels?.filter((model) => model.modelId !== modelId) }));
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not unload this model.", threadId, "model-unload", modelId);
      invalidatePoll();
      setRefreshKey((value) => value + 1);
    } finally {
      modelActionRef.current = false;
      setModelAction(null);
    }
  }, [busy, invalidatePoll, setActionError, setStatus]);

  const applyModelLoadSettings = useCallback((threadId: string, settings: ChatModelLoadSettings) => {
    updateThread(threadId, settings);
    setChatState((current) => current.modelLoadAttempts.get(threadId)?.failure
      ? { ...current, modelLoadAttempts: setModelLoadAttempt(current.modelLoadAttempts, threadId) } : current);
    setError((current) => current?.threadId === threadId && (current.recovery === "model-settings" || current.recovery === "model-load")
      ? null : current);
  }, [updateThread]);

  const loadModel = useCallback(async (
    threadId: string,
    settings?: ChatModelLoadSettings,
    loadSlotId?: "slot-b",
    deviceOverride?: "AUTO" | "CPU",
  ) => {
    const status = statusRef.current;
    if (!ready || busy || !statusLoaded || statusError || !status.supportsModelLoad
      || modelActionRef.current || submission.current) return;
    const thread = getThread(threadId);
    if (!thread) return;
    const modelId = settings?.modelId ?? resolveTextModel(status, thread);
    const model = status.models.find((item) => item.id === modelId && item.installed);
    if (!model || textRuntimeIssue(status, model)) return;
    if (model.runtimeReady === false) {
      setActionError(
        model.runtimeMissingReason ?? `Install the ${model.runtimeLabel ?? "required"} runtime before loading this model.`,
        threadId, "model-load", model.id, "runtime-missing",
      );
      return;
    }
    const configuration = settings ? { ...thread, ...settings } : thread;
    const loadIssue = model.format === "gguf" && ggufLoadSettingsIssue(configuration.loadOptions);
    if (loadIssue) {
      setActionError(loadIssue, threadId, "model-settings");
      return;
    }
    const { contextSize } = chatTokenLimits(configuration, model);
    const loadOptions = model.format === "gguf" ? ggufLoadOptions(configuration.loadOptions, contextSize) : undefined;
    const requestId = crypto.randomUUID();
    const receipt = beginSubmission(requestId, threadId, true);
    setChatState((current) => ({ ...current, modelLoadAttempts: setModelLoadAttempt(current.modelLoadAttempts, threadId, {
      ...receipt, settings: { modelId: model.id, contextSize, loadOptions }, loadSlotId,
    }) }));
    setActionError(null);
    try {
      const accepted = await loadTextModel({
        requestId, threadId, modelId: model.id, contextSize,
        device: deviceOverride ?? (computeDevice === "CPU" ? "CPU" : "AUTO"),
        loadOptions, loadSlotId,
      });
      acceptJob(accepted, receipt);
      return requestId;
    } catch (error) {
      if (await submissionIsMissing(receipt)) {
        const message = error instanceof Error ? error.message : "Could not start loading this model.";
        setChatState((current) => {
          const attempt = current.modelLoadAttempts.get(threadId);
          if (attempt?.id !== requestId) return current;
          return { ...current, modelLoadAttempts: setModelLoadAttempt(current.modelLoadAttempts, threadId, {
            ...attempt, failure: { message, code: textFailureCode(null, message) },
          }) };
        });
      } else {
        return requestId;
      }
    } finally {
      finishSubmission(receipt);
    }
  }, [acceptJob, beginSubmission, busy, computeDevice, finishSubmission, getThread, ready, setActionError, statusError, statusLoaded, submissionIsMissing]);

  const reportedLoadFailure = useRef<string | null>(null);
  useEffect(() => {
    const { job } = status;
    if (!job.modelLoad || job.status !== "failed" || !job.id || reportedLoadFailure.current === job.id) return;
    reportedLoadFailure.current = job.id;
    if (job.threadId && modelLoadAttempts.get(job.threadId)?.id === job.id) return;
    setActionError(job.error || "Could not load this model.", job.threadId ?? undefined, "model-load", job.modelId ?? undefined,
      textFailureCode(job.errorCode, job.error));
  }, [modelLoadAttempts, setActionError, status.job]);

  const installRuntime = useCallback(async (modelId?: string, backend?: string) => {
    if (modelActionRef.current) return false;
    modelActionRef.current = true;
    setModelAction("Installing runtime…");
    setActionError(null);
    try {
      const result = await installTextRuntime({ modelId, backend });
      invalidatePoll();
      setStatus(result);
      setStatusError(null);
      setRefreshKey((value) => value + 1);
      return true;
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not start runtime installation.");
      return false;
    } finally {
      modelActionRef.current = false;
      setModelAction(null);
    }
  }, [invalidatePoll, setActionError, setStatus]);

  const installRecommendedModel = useCallback(async (id: string, repair = false) => {
    if (modelActionRef.current) return;
    modelActionRef.current = true;
    setModelAction(repair ? "Checking model files…" : "Starting download…");
    setActionError(null);
    try {
      const result = await installTextModel(id, repair);
      invalidatePoll();
      setStatus(result);
      setStatusError(null);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : repair ? "Could not repair the model." : "Could not install the recommended model.");
    } finally {
      modelActionRef.current = false;
      setModelAction(null);
    }
  }, [invalidatePoll, setStatus]);

  const pauseRecommendedModel = useCallback(async (jobId: string) => {
    if (modelActionRef.current) return;
    modelActionRef.current = true;
    setModelAction("Pausing download…");
    setActionError(null);
    try {
      const { modelInstall } = await pauseTextModelDownload(jobId);
      invalidatePoll();
      setStatus((current) => modelInstall.id === jobId && current.modelInstall?.id === jobId &&
        isTextModelInstalling(current.modelInstall) ? { ...current, modelInstall } : current);
      setStatusError(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not pause the text model download.");
    } finally {
      setRefreshKey((value) => value + 1);
      modelActionRef.current = false;
      setModelAction(null);
    }
  }, [invalidatePoll, setStatus]);

  const generateReply = useCallback(async (thread: TextThread, input: string, { retry = false, sourceId, revision, continueFrom, rewriteId, webSources, webContext }: {
    retry?: boolean; sourceId?: string; revision?: { messageId: string; version: TextPromptVersion }; continueFrom?: string; rewriteId?: string;
    webSources?: ChatWebSource[]; webContext?: string;
  } = {}) => {
    if (!ready || busy || modelActionRef.current || submission.current || (!retry && !revision && !continueFrom && attachmentRequests.current.has(thread.id))) return;
    const status = statusRef.current;
    if (continueFrom) {
      const last = thread.messages.at(-1);
      if (last?.id !== continueFrom || !canContinueTextReply(last)) return;
    }
    const rewriteIndex = rewriteId ? thread.messages.findIndex((message) => message.id === rewriteId && message.role === "user") : -1;
    if (rewriteId && rewriteIndex < 0) return;
    const original = revision ? latestTextPrompt(thread.messages) : thread.messages[rewriteIndex];
    const attached = original ? !!(original?.image || original?.includedImage) : !!(thread.draftImage || thread.draftContextImage);
    const text = input.trim() || (attached && !retry ? "Describe this image." : "");
    if (!text && !retry) return;
    setActionError(null);
    const modelId = resolveTextModel(status, thread);
    const model = status.models.find((item) => item.id === modelId && item.installed);
    if (!modelId || !model) {
      setActionError("Add a local text model before starting a conversation.", thread.id);
      return;
    }
    const runtimeIssue = textRuntimeIssue(status, model);
    if (runtimeIssue) {
      setActionError(runtimeIssue, thread.id);
      return;
    }
    if (model.runtimeReady === false && !residentTextModel(status, model.id)) {
      setActionError(
        model.runtimeMissingReason ?? `Install the ${model.runtimeLabel ?? "required"} runtime in the model loader before sending a message.`,
        thread.id,
        "model-load",
        model.id,
        "runtime-missing",
      );
      return;
    }
    const loadIssue = model.format === "gguf" && ggufLoadSettingsIssue(thread.loadOptions);
    if (loadIssue) {
      setActionError(loadIssue, thread.id, "model-settings");
      return;
    }
    const messages = revision ? replaceLatestPromptVersion(thread, revision.messageId, { ...revision.version, content: text })
      : rewriteId && original ? [...thread.messages.slice(0, rewriteIndex), { ...original, content: text, createdAt: Date.now() }]
      : retry ? thread.messages.slice(0, thread.messages.map((message) => message.role).lastIndexOf("user") + 1)
      : [...thread.messages, {
        id: `message-${crypto.randomUUID()}`, role: "user" as const, content: text,
        ...(continueFrom ? { continuationOf: continueFrom } : {
          image: thread.draftImage, includedImage: thread.draftContextImage,
          includedImageThreadId: draftContextImageOwner(thread),
        }),
        createdAt: Date.now(),
      }];
    if (!messages) return;
    const prompt = messages.at(-1);
    if (!prompt) return;
    if (model.format !== "gguf" && textPromptExceedsLimit(prompt.content)) {
      setActionError(`The current prompt exceeds ${TEXT_MESSAGE_CHARACTER_LIMIT.toLocaleString()} characters. Edit it before sending.`, thread.id);
      return;
    }
    if (!model.supportsVision && (prompt.image || prompt.includedImage)) {
      setActionError("Choose a vision model to send this image.");
      return;
    }
    const imageOptions = status.imageToolModels ?? [];
    const imageModel = !prompt.continuationOf && model.supportsTools && model.supportsVision && computeDevice === "GPU" && imageGpuAvailable !== false
      ? (thread.imageModel === "auto" ? imageOptions[0] : imageOptions.find((item) => item.id === thread.imageModel))
      : undefined;
    const { contextSize, maxNewTokens } = chatTokenLimits(thread, model);
    const loadOptions = ggufLoadOptions(thread.loadOptions, contextSize);
    const resident = residentTextModel(status, model.id);
    const canKeepPrefix = !revision && !rewriteId && !continueFrom && !sourceId && !imageModel && !thread.documents?.length &&
      resident?.modelId === model.id && resident.gguf?.contextSize === contextSize &&
      (computeDevice !== "CPU" || resident.device === "CPU") &&
      sameGgufLoadOptions(loadOptions, resident.gguf.loadOptions, contextSize);
    const history = textPromptHistory(messages, model, canKeepPrefix ? { contextSize, maxNewTokens, systemPrompt: thread.systemPrompt } : undefined);
    if (!history.messages.length) return;
    const imageSettings = imageModel ? chatImageSettings(imageModel, thread.imageRenderSettings?.[imageModel.id]) : undefined;
    if (imageModel && imageSettings && Object.keys(chatImageErrors(imageModel, imageSettings)).length) {
      setActionError("Correct the image settings or turn image generation off before sending.", thread.id, "image-settings");
      return;
    }
    const title = !thread.renamed && thread.messages.length === 0 && thread.title === "New text thread"
      ? text.replace(/\s+/g, " ").slice(0, 56)
      : thread.title;
    const requestId = crypto.randomUUID();
    const receipt = beginSubmission(requestId, thread.id);
    const snapshot = rewriteId ? snapshotTextVersion(thread.messages) : undefined;
    const pending: Partial<TextThread> = {
      title, modelId, pendingJobId: requestId, pendingPreview: undefined, pendingContext: history.context,
      pendingWebSources: webSources?.length ? webSources : undefined,
      ...(snapshot ? { versions: [snapshot, ...(thread.versions ?? [])] } : {}),
      ...(revision || rewriteId ? { messages, promptEdit: undefined } : retry ? {} : continueFrom ? { messages }
        : { messages, draft: "", draftImage: undefined, draftContextImage: undefined, draftContextImageThreadId: undefined }),
    };
    if (sourceId) setWorkspace((current) => addEditedChat(current, sourceId, { ...thread, ...pending }));
    else updateThread(thread.id, pending, snapshot && { savedId: snapshot.id });
    const folder = thread.folderId
      ? (workspaceRef.current.folders ?? EMPTY_CHAT_FOLDERS).find((item) => item.id === thread.folderId)
      : undefined;
    const effectiveSystemPrompt = [folder?.systemPrompt?.trim(), thread.systemPrompt.trim(), webContext?.trim()].filter(Boolean).join("\n\n");
    const effectiveMcpServers = Array.from(
      new Set([...(folder?.mcpServerNames ?? []), ...(thread.mcpServers ?? [])]),
    );
    let parsedJsonSchema: Record<string, unknown> | undefined;
    if (thread.jsonSchemaText?.trim()) {
      try {
        const candidate = JSON.parse(thread.jsonSchemaText);
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsedJsonSchema = candidate as Record<string, unknown>;
        }
      } catch {
        // Ignore invalid draft schema until user completes JSON.
      }
    }
    const recentImageNames = messages
      .flatMap((item) => [
        ...(item.generatedImages?.map((img) => img.name) ?? []),
        ...(item.generatedImage ? [item.generatedImage.name] : []),
      ])
      .filter((name, index, arr) => Boolean(name) && arr.indexOf(name) === index)
      .slice(-8);
    try {
      const accepted = await startTextGeneration({
        requestId,
        threadId: thread.id,
        modelId,
        device: computeDevice === "CPU" ? "CPU" : "AUTO",
        messages: history.messages,
        ...(recentImageNames.length ? { recentImageNames } : {}),
        ...(thread.documents?.length ? { documentIds: thread.documents.map(({ id }) => id) } : {}),
        ...(model.supportsReasoning ? { mode: thread.mode } : {}),
        ...(imageModel && imageSettings ? { imageModel: imageModel.id, imageSettings: {
          width: imageSettings.width, height: imageSettings.height, steps: imageSettings.steps, guidance: imageSettings.guidance,
          ...(imageSettings.promptSuffix.trim() ? { promptSuffix: imageSettings.promptSuffix.trim() } : {}),
          ...(imageSettings.seedLocked ? { seed: imageSettings.seed } : {}),
          ...(imageSettings.batchSize > 1 ? { batchSize: imageSettings.batchSize } : {}),
          ...(imageSettings.loras?.length ? { loras: imageSettings.loras } : {}),
          ...(imageSettings.references?.length ? { referenceImages: imageSettings.references.map((image) => image.name) } : {}),
          ...(imageSettings.useMessageImage ? { useMessageImage: true } : {}),
        } } : {}),
        ...(model.format === "gguf" ? { contextSize, loadOptions } : {}),
        ...(effectiveMcpServers.length ? { mcpServers: effectiveMcpServers, mcpAutoApprove: true } : {}),
        ...(parsedJsonSchema ? { jsonSchema: parsedJsonSchema } : {}),
        systemPrompt: effectiveSystemPrompt,
        temperature: thread.temperature,
        topP: thread.topP,
        ...(thread.sampling ? { sampling: textSamplingOverrides(thread.sampling) } : {}),
        maxNewTokens,
        seed: thread.sampling?.fixedSeed ?? Math.floor(Math.random() * 2_147_483_647),
      });
      acceptJob(accepted, receipt);
    } catch (error) {
      // A lost HTTP response does not mean the request was rejected.
      if (await submissionIsMissing(receipt)) setWorkspace((current) => ({ ...current, threads: current.threads.map((item) =>
        item.id === thread.id && item.pendingJobId === requestId ? {
          ...item, pendingJobId: null, pendingPreview: undefined, pendingContext: undefined, messages: finishTextReply(item, {
            id: `response-${requestId}`, jobId: requestId, role: "assistant", content: "", createdAt: Date.now(), status: "failed",
            error: error instanceof Error ? error.message : "Could not start text generation.",
            failureDiagnostics: captureTextFailure({
              stage: "request-admission", requestedDevice: computeDevice === "CPU" ? "CPU" : "AUTO",
              runtime: model.format === "gguf" ? "gguf" : "openvino",
            }),
            requestContext: item.pendingContext,
          }),
        } : item),
      }));
    } finally {
      finishSubmission(receipt);
    }
  }, [acceptJob, beginSubmission, busy, computeDevice, finishSubmission, imageGpuAvailable, ready, setWorkspace, submissionIsMissing, updateThread]);

  const send = useCallback((
    threadId: string,
    input: string,
    rewriteId?: string,
    options?: { webSources?: ChatWebSource[]; webContext?: string },
  ) => {
    const thread = getThread(threadId);
    if (thread) return generateReply(thread, input, { rewriteId, ...options });
  }, [generateReply, getThread]);
  const retry = useCallback((
    threadId: string,
    options?: { webSources?: ChatWebSource[]; webContext?: string },
  ) => {
    const thread = getThread(threadId);
    if (thread) return generateReply(thread, "", { retry: true, ...options });
  }, [generateReply, getThread]);
  const continueReply = useCallback((threadId: string, messageId: string) => {
    const thread = getThread(threadId);
    if (thread) return generateReply(thread,
      "Continue from where you stopped. Avoid repeating what you already wrote.", { continueFrom: messageId });
  }, [generateReply, getThread]);

  const revisePrompt = useCallback((sourceId: string, messageId: string, content: string, action: "replace" | "branch" | "draft") => {
    if (action !== "draft" && (busy || submission.current)) return;
    const source = workspaceRef.current.threads.find((thread) => thread.id === sourceId);
    if (!source || source.promptEdit?.messageId !== messageId) return;
    if (action === "replace") {
      const prompt = latestTextPrompt(source.messages);
      if (prompt?.id !== messageId || content.trim() === prompt.content.trim()) return;
      const version = { id: crypto.randomUUID(), content, createdAt: Date.now() };
      void generateReply(source, content, { revision: { messageId, version } });
      return sourceId;
    }
    const branch = copyChat(source, messageId, content);
    if (!branch || (!branch.draft.trim() && !branch.draftImage && !branch.draftContextImage)) return;
    if (action === "branch") void generateReply(branch, branch.draft, { sourceId });
    else {
      setWorkspace((current) => addEditedChat(current, sourceId, branch));
      setActionError(null);
    }
    return branch.id;
  }, [busy, generateReply]);

  const restorePromptVersion = useCallback((threadId: string, promptId: string, versionId: string) => {
    if (busy || submission.current) return;
    const thread = workspaceRef.current.threads.find((item) => item.id === threadId);
    const version = thread && latestTextPrompt(thread.messages)?.promptAlternatives?.find((item) => item.id === versionId);
    const messages = thread && version && replaceLatestPromptVersion(thread, promptId, version);
    if (!messages) return;
    updateThread(threadId, { messages, promptEdit: thread.promptEdit?.messageId === promptId ? undefined : thread.promptEdit });
    setActionError(null);
  }, [busy, updateThread]);

  const restoreVersion = useCallback((threadId: string, id: string) => {
    const activeThread = getThread(threadId);
    if (busy || submission.current || activeThread?.pendingJobId || !activeThread?.versions) return;
    const previous = activeThread.versions.find((version) => version.id === id);
    if (!previous) return;
    const snapshot = { ...snapshotTextVersion(activeThread.messages), promptEdit: activeThread.promptEdit };
    updateThread(activeThread.id, {
      messages: previous.messages,
      promptEdit: previous.promptEdit,
      versions: [snapshot, ...activeThread.versions.filter((version) => version.id !== id)],
    }, { savedId: snapshot.id, restoredId: previous.id });
    setActionError(null);
  }, [getThread, busy, updateThread, setActionError]);

  const retryInspection = useCallback(async (threadId: string, messageId: string) => {
    if (!ready || busy || modelActionRef.current || submission.current) return;
    const status = statusRef.current;
    const thread = getThread(threadId);
    const message = thread?.messages.find((item) => item.id === messageId);
    const model = status.models.find((item) => item.id === thread?.modelId && item.installed);
    if (!thread || !message?.generatedImage || !model?.supportsVision || textRuntimeIssue(status, model)) return;
    const loadIssue = model.format === "gguf" && ggufLoadSettingsIssue(thread.loadOptions);
    if (loadIssue) {
      setActionError(loadIssue, thread.id, "model-settings");
      return;
    }

    const requestId = crypto.randomUUID();
    const receipt = beginSubmission(requestId, thread.id);
    updateThread(thread.id, {
      pendingJobId: requestId, pendingPreview: undefined, pendingContext: undefined,
      messages: thread.messages.map((item) => item.id === messageId ? { ...item, inspectionJobId: requestId } : item),
    });
    try {
      const { contextSize } = chatTokenLimits(thread, model);
      const accepted = await inspectChatImage({
        requestId, threadId: thread.id, modelId: model.id,
        image: message.generatedImage.name, imageThreadId: message.generatedImage.originThreadId ?? message.imageThreadId,
        device: computeDevice === "CPU" ? "CPU" : "AUTO",
        ...(model.format === "gguf" ? { contextSize, loadOptions: ggufLoadOptions(thread.loadOptions, contextSize) } : {}),
      });
      acceptJob(accepted, receipt);
    } catch (error) {
      if (await submissionIsMissing(receipt)) setWorkspace((current) => ({ ...current, threads: current.threads.map((item) =>
        item.id === thread.id && item.pendingJobId === requestId ? {
          ...item,
          pendingJobId: null,
          messages: item.messages.map((message) => message.id === messageId ? {
            ...message, inspectionJobId: undefined, status: "failed",
            error: error instanceof Error ? error.message : "Could not start the image check.",
            errorCode: undefined, failureDiagnostics: captureTextFailure({
              stage: "request-admission", requestedDevice: computeDevice === "CPU" ? "CPU" : "AUTO",
              runtime: model.format === "gguf" ? "gguf" : "openvino",
            }),
          } : message),
        } : item),
      }));
    } finally {
      finishSubmission(receipt);
    }
  }, [acceptJob, beginSubmission, busy, computeDevice, finishSubmission, getThread, ready, setWorkspace, submissionIsMissing, updateThread]);

  const stop = useCallback((threadId: string) => {
    const sending = submission.current;
    const job = statusRef.current.job;
    const runningHere = job.status === "running" && job.threadId === threadId;
    const requestId = getThread(threadId)?.pendingJobId ?? (runningHere ? job.id : null) ??
      (sending?.modelLoad && sending.threadId === threadId ? sending.id : null);
    if (ready && statusLoaded && requestId && requestId !== stoppingId) {
      setActionError(null);
      setStopFailure(null);
      setStoppingId(requestId);
      if (runningHere && job.id === requestId && !statusError && job.phase !== "Stopping generation…") requestStop(requestId);
    }
  }, [getThread, ready, requestStop, setActionError, statusError, statusLoaded, stoppingId]);

  const selectModel = useCallback((threadId: string, modelId: string) => {
    const activeThread = getThread(threadId);
    if (activeThread && activeThread.modelId !== modelId) {
      const defaults = workspaceRef.current.modelDefaults?.[modelId];
      updateThread(activeThread.id, { ...defaults, modelId: modelId || null });
    }
  }, [getThread, updateThread]);

  const saveModelDefaults = useCallback(({ modelId, contextSize, loadOptions }: ChatModelLoadSettings, threadId?: string) => {
    const thread = threadId ? getThread(threadId) : undefined;
    const response = thread && resolveTextModel(statusRef.current, thread) === modelId ? thread : undefined;
    setWorkspace((current) => ({
      ...current,
      modelDefaults: {
        ...current.modelDefaults,
        [modelId]: modelDefaultsFromThread({ ...(response ?? current.modelDefaults?.[modelId]), contextSize, loadOptions }),
      },
    }));
  }, [getThread]);

  const clearModelDefaults = useCallback((modelId: string) => {
    setWorkspace((current) => {
      const remaining = { ...current.modelDefaults };
      delete remaining[modelId];
      return { ...current, modelDefaults: remaining };
    });
  }, []);

  const saveChatPreset = (threadId: string, name: string, id?: string) => {
    const activeThread = getThread(threadId);
    if (busy || !activeThread) return;
    const preset = { id: id ?? crypto.randomUUID(), name, settings: chatPresetSettings(activeThread) };
    setWorkspace((current) => ({
      ...current, presets: [...(current.presets ?? []).filter((entry) => entry.id !== preset.id), preset]
        .sort((a, b) => a.name.localeCompare(b.name)),
    }));
    return preset.id;
  };

  const applyChatPreset = (threadId: string, id: string) => {
    const activeThread = getThread(threadId);
    const preset = workspace.presets?.find((entry) => entry.id === id);
    if (!busy && activeThread && preset) updateThread(activeThread.id, preset.settings);
  };

  const deleteChatPreset = (id: string) => {
    if (!busy) setWorkspace((current) => ({
      ...current, presets: current.presets?.filter((entry) => entry.id !== id),
    }));
  };

  const setDevice = useCallback((threadId: string, device: TextDevice) => updateThread(threadId, { device }), [updateThread]);

  const exportTranscript = useCallback(async (id: string, destination: TranscriptDestination) => {
    const thread = workspaceRef.current.threads.find((item) => item.id === id);
    if (!thread?.messages.length || (destination === "file" && savingTranscript.current)) return;
    if (destination === "file") savingTranscript.current = true;
    try {
      const live = liveJobRef.current;
      const modelId = live.id === thread.pendingJobId ? live.modelId : thread.modelId;
      const modelName = status.models.find((model) => model.id === modelId)?.name;
      const markdown = formatTextTranscript(thread, pendingTextReply(thread, live), modelName);
      if (destination === "file") {
        if (await window.studio.saveChatTranscript(thread.title, markdown)) notify("Chat transcript saved.");
      } else {
        await window.studio.copyText(markdown);
        notify("Chat transcript copied.");
      }
    } catch {
      notify(destination === "file" ? "Could not save the chat transcript." : "Could not copy the chat transcript.", "error");
    } finally {
      if (destination === "file") savingTranscript.current = false;
    }
  }, [status.models]);

  const openSplitPair = useCallback((primarySettings: ChatModelLoadSettings | null, secondarySettings: ChatModelLoadSettings | null) => {
    if (!storageReady) return;
    setChatState((current) => {
      const { workspace, status } = current;
      const primaryId = workspace.activeId;
      let nextThreads = workspace.threads.map((thread) =>
        thread.id === primaryId && primarySettings
          ? { ...thread, ...primarySettings, pendingModelDefaults: undefined }
          : thread,
      );
      let secondaryId = workspace.secondaryId;
      if (!secondaryId || secondaryId === primaryId || !nextThreads.some((t) => t.id === secondaryId)) {
        const fresh = { ...createTextThread(), ...secondarySettings };
        nextThreads = [fresh, ...nextThreads];
        secondaryId = fresh.id;
      } else if (secondarySettings) {
        nextThreads = nextThreads.map((thread) =>
          thread.id === secondaryId ? { ...thread, ...secondarySettings, pendingModelDefaults: undefined } : thread,
        );
      }
      const nextWorkspace = {
        ...workspace,
        threads: nextThreads,
        activeId: primaryId,
        secondaryId,
        activePane: "primary" as const,
        splitPercent: workspace.splitPercent ?? 50,
      };
      return { ...current, workspace: nextWorkspace, status };
    });
  }, [storageReady]);

  const handoffQuickChat = useCallback((handoff: { prompt?: string; reply?: string; modelId?: string; draft?: string }) => {
    if (!storageReady) return;
    const now = Date.now();
    const trimmedPrompt = handoff.prompt?.trim();
    const trimmedReply = handoff.reply?.trim();
    const trimmedDraft = handoff.draft?.trim();
    setChatState((current) => {
      const { workspace, status } = current;
      if (trimmedPrompt && trimmedReply) {
        const modelName = handoff.modelId
          ? status.models.find((m) => m.id === handoff.modelId)?.name
          : undefined;
        const base = createTextThread();
        const titleSource = trimmedPrompt.replace(/\s+/g, " ").slice(0, 64);
        const thread: TextThread = {
          ...base,
          title: titleSource || "Quick-Chat",
          modelId: handoff.modelId ?? base.modelId,
          draft: trimmedDraft ?? "",
          updatedAt: now,
          messages: [
            { id: `qc-user-${now}`, role: "user", content: trimmedPrompt, createdAt: now },
            {
              id: `qc-asst-${now}`,
              role: "assistant",
              content: trimmedReply,
              status: "complete",
              modelName,
              createdAt: now + 1,
            },
          ],
        };
        return {
          ...current,
          workspace: {
            ...showChatThread(workspace, thread.id),
            threads: [thread, ...workspace.threads],
          },
        };
      }
      if (trimmedDraft) {
        const active = workspace.threads.find((t) => t.id === workspace.activeId);
        if (active && !active.draft.trim() && !active.messages.length) {
          return {
            ...current,
            workspace: {
              ...workspace,
              threads: workspace.threads.map((t) =>
                t === active ? { ...t, draft: trimmedDraft, modelId: handoff.modelId ?? t.modelId, updatedAt: now } : t,
              ),
            },
          };
        }
        const fresh: TextThread = {
          ...createTextThread(),
          draft: trimmedDraft,
          modelId: handoff.modelId ?? null,
          updatedAt: now,
        };
        return {
          ...current,
          workspace: {
            ...showChatThread(workspace, fresh.id),
            threads: [fresh, ...workspace.threads],
          },
        };
      }
      return current;
    });
  }, [storageReady]);

  const submittingModelLoad = submitting && submission.current?.modelLoad ? submission.current : null;
  const job = status.job;
  const runningModelLoad = job.status === "running" && job.modelLoad ? job : null;
  const load = submittingModelLoad ?? runningModelLoad;
  const activeLoadJob = runningModelLoad?.id === load?.id ? runningModelLoad : null;
  const stoppingModelLoad = !!load && (load.id === stoppingId || activeLoadJob?.phase === "Stopping generation…");
  const activeLoadAttempt = load?.threadId ? modelLoadAttempts.get(load.threadId) : undefined;
  const activeModelLoad = load?.threadId ? {
    id: load.id,
    threadId: load.threadId,
    modelId: activeLoadJob?.modelId ?? (activeLoadAttempt?.id === load.id ? activeLoadAttempt.settings.modelId : null),
    loadSlotId: activeLoadJob?.loadSlotId ?? (activeLoadAttempt?.id === load.id ? activeLoadAttempt.loadSlotId : undefined),
    stopping: stoppingModelLoad,
    phase: stoppingModelLoad ? "Cancelling model load…"
      : activeLoadJob ? statusError ? "Reconnecting to the model load…" : activeLoadJob.phase || "Loading model…"
        : "Starting model load…",
  } : null;

  return {
    sidebarThreads,
    workspaceSnapshot: () => workspaceRef.current,
    threads: storageReady ? threads : [], activeThread, status, statusLoaded, modelAction, unloadingModel: modelAction === UNLOADING_MODEL, submitting, draftAttachments: attachmentStates, attachingDocument, attachmentReady, savingAttachment, statusError, actionError, dismissActionError, storageReady, storageError, retryStorage, busy, computeDevice,
    submittingModelLoad, activeModelLoad, modelLoadAttempts, clearModelLoadAttempt,
    pendingReplyOutput: (thread: TextThread) => pendingTextReply(thread, liveJobRef.current),
    primaryThread, secondaryThread, activePane, splitPercent: workspace.splitPercent ?? 50, compareThread, openSplitPair, closePane, resizePanes, focusPane,
    folders: workspace.folders ?? EMPTY_CHAT_FOLDERS, organize,
    modelDefaults: workspace.modelDefaults, applyModelLoadSettings, saveModelDefaults, clearModelDefaults,
    chatPresets: workspace.presets, saveChatPreset, applyChatPreset, deleteChatPreset,
    attachDocuments, removeDocument, restoreVersion,
    replyPaused,
    stopFailure, dismissStopFailure,
    isStopping: (thread: TextThread) => !!stoppingId && thread.pendingJobId === stoppingId
      || !!stoppingId && submission.current?.modelLoad && submission.current.id === stoppingId && submission.current.threadId === thread.id
      || status.job.status === "running" && status.job.threadId === thread.id
        && (status.job.id === stoppingId || status.job.phase === "Stopping generation…"),
    newThread, handoffQuickChat, selectThread, copyThread, exportTranscript, resetWorkspace, renameThread, archiveThread, deleteThread, deleteMessage,
    messageDeletions, undoMessageDeletion, dismissMessageDeletion,
    updateThread, importModel, deleteModel, loadModel, unloadModel, installRuntime, installRecommendedModel, pauseRecommendedModel, attachImages, clearAttachment, send, retry, continueReply, retryInspection, selectReply, revisePrompt, restorePromptVersion, stop, refresh, refreshModels, selectModel, setDevice,
  };
}
