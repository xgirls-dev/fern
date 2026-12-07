import type {
  FluxStatusResponse,
  GenerationPayload,
  ImageRequestJob,
  StorageMutationResponse,
  StorageStatus,
  DeviceId,
} from "./types";
import { IMAGE_REQUEST_TIMEOUT_MS, type PendingImageRequest } from "./threads";
import { repairMojibake, repairMojibakeDeep } from "./text";
import {
  assertDeveloperServerStatus,
  assertHardwareInventory,
  assertMcpServersPayload,
  assertModelDeckSnapshot,
  assertStorageStatus,
  assertSttRuntimeStatus,
} from "./apiGuards";
import type { ChatModelLoadSettings, GeneratedChatImage, GgufLoadOptions, TextDevice, TextJob, TextModel, TextModelRemoval, TextPromptMessage, TextRuntimeStatus, TextRuntimeTiming, TextSamplingOverrides } from "./textThreads";
import type { ChatImageOverrides } from "./chatImageSettings";
import type { ChatDocument, ChatDocumentPreview, ChatDocumentReference } from "./chatDocuments";

let apiBaseUrl = "";
const apiBaseUrlListeners = new Set<() => void>();
let cachedImages: FluxStatusResponse["images"] = [];
let imagesFetchedAt = 0;
export function invalidateImages() {
  imagesFetchedAt = 0;
}

export function setApiBaseUrl(url: string): void {
  const next = url.replace(/\/$/, "");
  if (apiBaseUrl === next) return;
  apiBaseUrl = next;
  cachedImages = [];
  invalidateImages();
  for (const listener of apiBaseUrlListeners) listener();
}

export function getApiBaseUrl(): string {
  return apiBaseUrl;
}

export function subscribeToApiBaseUrl(listener: () => void): () => void {
  apiBaseUrlListeners.add(listener);
  return () => { apiBaseUrlListeners.delete(listener); };
}

export function resolveAssetUrl(
  path: string,
  cacheKey?: string | number,
): string {
  if (
    path.startsWith("http://") ||
    path.startsWith("https://") ||
    path.startsWith("data:")
  ) {
    if (cacheKey == null || path.startsWith("data:")) return path;
    return `${path}${path.includes("?") ? "&" : "?"}v=${encodeURIComponent(String(cacheKey))}`;
  }
  const resolved = `${apiBaseUrl}${path.startsWith("/") ? path : `/${path}`}`;
  return cacheKey == null
    ? resolved
    : `${resolved}${resolved.includes("?") ? "&" : "?"}v=${encodeURIComponent(String(cacheKey))}`;
}

export async function fetchStatus(
  device: DeviceId,
  model: string | undefined,
  pollImages: boolean,
  request: PendingImageRequest | null,
  connection: AbortSignal,
  recheck = false,
): Promise<FluxStatusResponse> {
  const includeImages = recheck || (pollImages && Date.now() - imagesFetchedAt > 3000);
  const query = new URLSearchParams({ device, model: model ?? "9b", images: includeImages ? "1" : "0" });
  if (recheck) query.set("recheck", "1");
  if (request) {
    query.set("requestId", request.id);
    query.set("threadId", request.threadId);
  }
  const base = apiBaseUrl;
  const response = await fetch(`${base}/api/flux2/status?${query}`, {
    signal: AbortSignal.any([connection, AbortSignal.timeout(15_000)]),
  });
  const data = repairMojibakeDeep(await response.json());
  connection.throwIfAborted();
  if (!response.ok) {
    throw new Error(data.error || "Failed to fetch status");
  }
  if (apiBaseUrl !== base) throw new DOMException("The local service changed.", "AbortError");
  if (Array.isArray(data.images)) {
    cachedImages = data.images;
    imagesFetchedAt = Date.now();
  }
  for (const output of [data.job?.output, data.requestJob?.output]) {
    if (output && !cachedImages.some((image) => image.name === output.name)) cachedImages = [output, ...cachedImages];
  }
  data.images = cachedImages;
  return data;
}

export async function startGeneration(
  payload: GenerationPayload,
  connection: AbortSignal,
): Promise<ImageRequestJob | undefined> {
  const response = await fetch(`${apiBaseUrl}/api/flux2/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.any([connection, AbortSignal.timeout(IMAGE_REQUEST_TIMEOUT_MS)]),
  });
  if (!response.ok) {
    const data = repairMojibakeDeep(await response.json().catch(() => ({})));
    throw new ApiResponseError(data.error || "Generation request failed", response.status);
  }
  return repairMojibakeDeep(await response.json()).job;
}

export async function stopGeneration(jobId: string, connection: AbortSignal): Promise<void> {
  const response = await fetch(`${apiBaseUrl}/api/flux2/stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jobId }),
    signal: AbortSignal.any([connection, AbortSignal.timeout(15_000)]),
  });
  const data = repairMojibakeDeep(await response.json().catch(() => ({})));
  if (!response.ok) {
    // The job can finish between the button click and this request. Treat
    // that race as success; the next status refresh will show the result.
    if (response.status === 409 && (data?.job?.status !== "running" || data.job.id !== jobId)) return;
    throw new Error(data?.error || "Could not stop generation");
  }
}

export class ApiResponseError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  if (!apiBaseUrl && typeof window !== "undefined" && typeof window.studio?.getApiBaseUrl === "function") {
    try {
      const resolved = await window.studio.getApiBaseUrl();
      if (resolved) setApiBaseUrl(resolved);
    } catch {
      // Fall through in browser-only fixtures.
    }
  }
  const response = await fetch(`${apiBaseUrl}${path}`, init);
  const data = repairMojibakeDeep(
    await response.json().catch(() => ({ error: "Request failed" })),
  );
  if (!response.ok) {
    throw new ApiResponseError(data.error || "Request failed.", response.status,
      typeof data.errorCode === "string" ? data.errorCode : undefined);
  }
  return data as T;
}

export async function fetchStorageStatus(): Promise<StorageStatus> {
  return assertStorageStatus(await requestJson("/api/storage/status"));
}

export function dismissImageRecord(name: string, recordOnly: boolean): Promise<{ ok: boolean }> {
  return requestJson("/api/flux2/gallery/dismiss", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, recordOnly }),
    signal: AbortSignal.timeout(15_000),
  });
}

export function clearGenerationCache(): Promise<StorageMutationResponse> {
  return requestJson<StorageMutationResponse>("/api/storage/cleanup-cache", {
    method: "POST",
  });
}

export async function clearLocalData(): Promise<StorageMutationResponse> {
  const result = await requestJson<StorageMutationResponse>(
    "/api/storage/clear-local-data",
    {
      method: "POST",
    },
  );
  cachedImages = [];
  invalidateImages();
  return result;
}

export function fetchTextStatus(): Promise<TextRuntimeStatus> {
  return requestJson<TextRuntimeStatus>("/api/text/status", { signal: AbortSignal.timeout(15_000) });
}

export function fetchTextJob(): Promise<TextJob> {
  return requestJson<TextJob>("/api/text/job", { signal: AbortSignal.timeout(4_000) });
}

type TextJobFrame = { job: TextJob | null } | { heartbeat: true } | {
  append: Pick<TextJob, "phase" | "image" | "images"> & { text: string; reasoning: string };
};

export function subscribeToTextJob(threadId: string, jobId: string, onJob: (job: TextJob) => void, onLost: () => void) {
  const query = new URLSearchParams({ threadId, jobId });
  const events = new EventSource(`${apiBaseUrl}/api/text/job/events?${query}`);
  let latest: TextJob | null = null;
  let timeout: number;
  let appendFrame: number | undefined;
  let appendFallback: number | undefined;
  let lastAppendAt = -Infinity;
  let closed = false;
  function clearAppend() {
    if (appendFrame !== undefined) window.cancelAnimationFrame(appendFrame);
    window.clearTimeout(appendFallback);
    appendFrame = undefined;
    appendFallback = undefined;
  }
  function publishAppend() {
    clearAppend();
    if (latest?.status !== "running") return;
    onJob({ ...latest });
    lastAppendAt = performance.now();
  }
  function close() {
    if (closed) return;
    closed = true;
    events.close();
    window.clearTimeout(timeout);
    clearAppend();
  }
  function lost() {
    if (closed) return;
    if (appendFrame !== undefined) publishAppend();
    close();
    onLost();
  }
  function expectFrame() {
    window.clearTimeout(timeout);
    timeout = window.setTimeout(lost, 15_000);
  }
  expectFrame();
  events.onerror = lost;
  events.onmessage = ({ data }) => {
    if (closed) return;
    expectFrame();
    try {
      const frame: TextJobFrame = JSON.parse(data);
      if ("heartbeat" in frame) return;
      if ("job" in frame && frame.job?.id === jobId && frame.job.threadId === threadId && frame.job.status !== "idle") {
        if (appendFrame !== undefined) publishAppend();
        latest = repairMojibakeDeep(frame.job);
        if (latest.status !== "running") close();
        onJob(latest);
        return;
      }
      if ("append" in frame && latest?.status === "running") {
        const { text, reasoning, phase, images, image } = frame.append;
        const cleanText = text ? repairMojibake(text) : "";
        const cleanReasoning = reasoning ? repairMojibake(reasoning) : "";
        const cleanPhase = typeof phase === "string" ? repairMojibake(phase) : phase;
        const immediate = cleanPhase !== latest.phase || images !== undefined ||
          (!!cleanText && !latest.partialText) || (!!cleanReasoning && !latest.partialReasoning);
        if (!immediate && !cleanText && !cleanReasoning) return;
        latest = {
          ...latest,
          phase: cleanPhase,
          partialText: latest.partialText + cleanText,
          partialReasoning: (latest.partialReasoning ?? "") + cleanReasoning,
          ...(images ? { image: repairMojibakeDeep(image), images: repairMojibakeDeep(images) } : {}),
        };
        // A paced update needn't wait for a frame. Batch only deltas that
        // follow another publication within a frame's worth of time.
        if (immediate || (appendFrame === undefined && performance.now() - lastAppendAt >= 16)) publishAppend();
        else if (appendFrame === undefined) {
          // Several deltas can arrive together after the UI was busy. Publish
          // the accumulated text once and keep background checkpoints moving.
          appendFrame = window.requestAnimationFrame(publishAppend);
          appendFallback = window.setTimeout(publishAppend, 50);
        }
        return;
      }
    } catch { /* Polling can recover if the stream fails to decode. */ }
    lost();
  };
  return close;
}

export function recoverChatImage(threadId: string, jobId: string, cancel: AbortSignal): Promise<{ image: GeneratedChatImage | null; images?: GeneratedChatImage[] }> {
  const query = new URLSearchParams({ threadId, jobId });
  return requestJson(`/api/text/recover-image?${query}`, { signal: AbortSignal.any([cancel, AbortSignal.timeout(4_000)]) });
}

export type TextJobAcceptance = { textJob: TextJob } | { job: TextRuntimeStatus };

function submitTextJob(path: string, payload: object): Promise<TextJobAcceptance> {
  const timeout = 30_000;
  return requestJson(path, {
    method: "POST",
    signal: AbortSignal.timeout(timeout),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, admitBefore: Date.now() + timeout, jobOnly: true }),
  });
}

export function inspectChatImage(payload: {
  requestId: string;
  threadId: string;
  modelId: string;
  image: string;
  imageThreadId?: string;
  device: "AUTO" | "GPU" | "CPU";
  contextSize?: number;
  loadOptions?: GgufLoadOptions;
}): Promise<TextJobAcceptance> {
  return submitTextJob("/api/text/inspect-image", payload);
}

export function addTextModel(source: string | string[], relinkModelId?: string):
  Promise<Pick<TextRuntimeStatus, "models" | "recommendedModels" | "residentModel" | "residentModels"> & { model: TextModel }> {
  return requestJson("/api/text/models/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(typeof source === "string" ? { path: source } : { ggufPaths: source, relinkModelId }),
  });
}

export function uploadChatImage(image: string, cancel?: AbortSignal): Promise<{ image: string }> {
  return requestJson("/api/text/images", {
    method: "POST",
    signal: cancel ? AbortSignal.any([cancel, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image }),
  });
}

export async function uploadChatDocument(file: File): Promise<{ document: ChatDocument }> {
  try {
    return await requestJson("/api/text/documents", {
      method: "POST",
      signal: AbortSignal.timeout(120_000),
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Fern-Document-Name": encodeURIComponent(file.name),
      },
      body: file,
    });
  } catch (error) {
    if (error instanceof TypeError) throw new Error("Fern could not upload the document. Try attaching it again.", { cause: error });
    throw error;
  }
}

export async function fetchChatDocumentSource(reference: ChatDocumentReference, cancel: AbortSignal): Promise<ChatDocumentPreview> {
  const query = new URLSearchParams({ documentId: reference.documentId, passageIndex: String(reference.passageIndex),
    quotedCharacters: String(reference.quotedCharacters), fingerprint: reference.fingerprint });
  // The preview must preserve the exact text that was sent to the model.
  const response = await fetch(`${apiBaseUrl}/api/text/documents/source?${query}`, {
    signal: AbortSignal.any([cancel, AbortSignal.timeout(8_000)]), cache: "no-store",
  });
  if (!response.ok) throw new Error("The local passage is unavailable.");
  return response.json();
}

export function installTextModel(modelId: string, repair = false): Promise<TextRuntimeStatus> {
  return requestJson("/api/text/models/install", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(repair ? { modelId, repair } : { modelId }),
  });
}

export function pauseTextModelDownload(jobId: string): Promise<{ modelInstall: NonNullable<TextRuntimeStatus["modelInstall"]> }> {
  return requestJson("/api/text/models/install/pause", {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jobId }),
  });
}

export function removeTextModel(modelId: string, action: TextModelRemoval):
  Promise<Pick<TextRuntimeStatus, "models" | "recommendedModels">> {
  return requestJson("/api/text/models/remove", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelId, action }),
  });
}

export function unloadTextModel(modelId: string): Promise<
  Required<Pick<TextRuntimeStatus, "residentModel">> & Pick<TextRuntimeStatus, "residentModels">
> {
  return requestJson("/api/text/models/unload", {
    method: "POST",
    signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelId }),
  });
}

export function loadTextModel(payload: {
  requestId: string;
  threadId: string;
  modelId: string;
  device: "AUTO" | "CPU";
  contextSize: number;
  loadOptions?: GgufLoadOptions;
  loadSlotId?: "slot-b";
}): Promise<TextJobAcceptance> {
  return submitTextJob("/api/text/models/load", payload);
}

export function installTextRuntime(payload: { modelId?: string; backend?: string } = {}): Promise<TextRuntimeStatus> {
  return requestJson("/api/text/runtime/install", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
}

export function enhanceImagePrompt(
  prompt: string,
  systemPrompt?: string,
): Promise<{ prompt: string; source: "llm" | "craft"; modelName?: string }> {
  return requestJson("/api/enhance-prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt,
      ...(systemPrompt?.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
    }),
    signal: AbortSignal.timeout(45_000),
  });
}

export function startTextGeneration(payload: {
  requestId: string;
  threadId: string;
  modelId: string;
  device: "AUTO" | "GPU" | "CPU";
  documentIds?: string[];
  messages: TextPromptMessage[];
  mode?: "instant" | "reasoning";
  imageModel?: string;
  imageSettings?: ChatImageOverrides;
  contextSize?: number;
  loadOptions?: GgufLoadOptions;
  systemPrompt: string;
  temperature: number;
  topP: number;
  sampling?: TextSamplingOverrides;
  maxNewTokens: number;
  seed: number;
  mcpServers?: string[];
  mcpAutoApprove?: boolean;
  jsonSchema?: Record<string, unknown>;
  recentImageNames?: string[];
}): Promise<TextJobAcceptance> {
  return submitTextJob("/api/text/generate", payload);
}

export function approveChatToolCall(
  jobId: string,
  callId: string,
  decision: "allow" | "always" | "deny",
): Promise<{ ok: boolean }> {
  return requestJson("/api/text/tool-approval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jobId, callId, decision }),
    signal: AbortSignal.timeout(8_000),
  });
}

export function stopTextGeneration(requestId: string, threadId?: string): Promise<{ textJob?: TextJob; cancelledBeforeStart?: boolean }> {
  return requestJson("/api/text/stop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId, threadId, jobOnly: true }),
    signal: AbortSignal.timeout(15_000),
  });
}

export async function deleteThreadAssets(
  threadId: string,
  imageNames: string[],
): Promise<string[]> {
  const result = await requestJson<{ deleted: string[] }>(
    "/api/threads/delete",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thread_id: threadId, image_names: imageNames }),
    },
  );
  cachedImages = cachedImages.filter(
    (image) => !result.deleted.includes(image.name),
  );
  invalidateImages();
  return result.deleted;
}

export interface VideoClip {
  id: string;
  threadId?: string | null;
  name: string;
  unavailable?: boolean;
  url: string;
  posterUrl: string;
  posterFromClip?: boolean;
  prompt: string;
  seed: number;
  width: number;
  height: number;
  fps?: number;
  frames?: number;
  duration: number;
  steps?: number;
  enableAudio?: boolean;
  format?: string;
  generationTime: number;
  runtimeTiming?: {
    weightLoadMs?: number;
    promptEncodingMs?: number;
    samplingMs?: number;
    videoDecodeMs?: number;
    audioDecodeMs?: number;
    mp4EncodeMs?: number;
    posterExtractionMs?: number;
  };
  modelLabel: string;
  createdAt?: number;
  mtime?: number;
}

export interface VideoJob {
  id: string | null;
  threadId?: string | null;
  startedAt?: number | null;
  status: "idle" | "running" | "stopping" | "complete" | "cancelled" | "failed";
  phase: string | null;
  logs?: string[];
  output: VideoClip | null;
  error: string | null;
}

export interface VideoModelStatus {
  id?: string;
  selectedModel?: string;
  label?: string;
  installed?: boolean;
  runtimeReady: boolean;
  runtimeNote: string;
  platformSupported: boolean;
  setupUnavailableReason?: string | null;
  download?: {
    bytes: number;
    minimumFreeBytes: number;
    downloadIncludes: string[];
    state: string;
    downloaded: number;
    phase?: string | null;
    error?: string | null;
  };
  videoFormat?: {
    width: number;
    height: number;
    fps: number;
    defaultFrames: number;
    frameOptions: number[];
    defaultSteps?: number;
    requiresReferenceImage?: boolean;
    supportsAudio?: boolean;
    dimensionStep?: number;
    qualityPresets?: Array<{
      id: string;
      label: string;
      steps: number;
      targetPixels?: number;
      width?: number;
      height?: number;
    }>;
  };
}

export interface VideoSnapshot {
  job: VideoJob;
  model: VideoModelStatus;
  models?: VideoModelStatus[];
  clips: VideoClip[];
}

export function fetchVideoStatus(jobOnly: boolean): Promise<Omit<VideoSnapshot, "clips"> & { clips: VideoClip[] | null }> {
  return requestJson(jobOnly ? "/api/video/status?job=1" : "/api/video/status", { signal: AbortSignal.timeout(5000) });
}

export function videoPosterUrl(clip: VideoClip) {
  return resolveAssetUrl(clip.posterUrl, clip.posterFromClip ? "frame" : undefined);
}

export function cacheVideoPoster(id: string, jpeg: Blob): Promise<{ ok: boolean }> {
  return requestJson(`/api/video/poster?id=${encodeURIComponent(id)}`, {
    method: "POST", body: jpeg, signal: AbortSignal.timeout(5000),
  });
}

export const VIDEO_REQUEST_TIMEOUT_MS = 30_000;

export function mutateVideo(action: "generate" | "stop" | "remove", payload?: object): Promise<Pick<VideoSnapshot, "job"> & Partial<Pick<VideoSnapshot, "clips">>> {
  return requestJson(`/api/video/${action}`, {
    method: "POST",
    signal: AbortSignal.timeout(VIDEO_REQUEST_TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export interface HardwareGpu {
  id?: string;
  vendor: "intel" | "nvidia" | "apple" | string;
  deviceType: string;
  name: string;
  driverVersion?: string | null;
  dedicatedBytes?: number | null;
  sharedBytes?: number | null;
  totalMemoryBytes?: number | null;
  availableMemoryBytes?: number | null;
  usedMemoryBytes?: number | null;
  backends?: string[];
  integrated?: boolean;
}

export interface HardwareInventory {
  platform: string;
  arch: string;
  cpu: { logicalCores: number; model: string | null };
  memory: { totalBytes: number; availableBytes: number };
  gpus: HardwareGpu[];
  primaryGpu: HardwareGpu | null;
  npu: { available: boolean; device: string | null; name: string | null; backend: string | null };
  residentModel?: { modelId: string; device?: string; backend?: string } | null;
  idleTtlSeconds?: number;
  timestamp?: number;
}

export interface ModelFitEstimate {
  verdict: "full-gpu" | "partial-offload" | "cpu-only" | "too-large";
  label: string;
  estimatedTotalBytes: number;
  modelBytes: number;
  kvCacheBytes: number;
  availableGpuBytes: number | null;
  availableRamBytes: number | null;
  recommendedDevice: string;
  utilizationPct: number;
}

export interface DeveloperRequestEntry {
  id: string;
  timestamp: number;
  method: string;
  path: string;
  model?: string | null;
  status: number;
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
  tokensPerSecond?: number;
  stream?: boolean;
  error?: string;
}

export interface DeveloperServerStatus {
  running: boolean;
  host: string;
  port: number;
  baseUrl: string | null;
  openaiBaseUrl: string | null;
  anthropicBaseUrl: string | null;
  cors: boolean;
  authEnabled?: boolean;
  requireAuth?: boolean;
  startedAt: number | null;
  requestCount: number;
  recentRequests: DeveloperRequestEntry[];
  idleTtlSeconds: number;
}

export interface HubModelSearchResult {
  repoId: string;
  author: string;
  name: string;
  downloads: number;
  likes: number;
  lastModified: string | null;
  gated: boolean;
  supportsVision: boolean;
  supportsReasoning: boolean;
  tags: string[];
}

export interface HubGgufFile {
  path: string;
  filename: string;
  quant: string;
  bytes: number;
  splitShards?: number;
  sharded: boolean;
  fit: ModelFitEstimate;
}

export interface HubProjectorFile {
  path: string;
  filename: string;
  bytes: number;
}

export interface HubRepoInspection {
  repoId: string;
  contextSize: number;
  recommendedFile: string | null;
  recommendedProjector: string | null;
  files: HubGgufFile[];
  projectors: HubProjectorFile[];
}

export interface HubDownloadState {
  id?: string;
  status: "idle" | "downloading" | "registering" | "complete" | "cancelled" | "failed";
  repoId?: string;
  filename?: string;
  projectorFilename?: string | null;
  phase?: string;
  downloaded?: number;
  bytes?: number;
  bytesPerSecond?: number;
  error?: string | null;
  modelId?: string | null;
}

export interface McpServerSummary {
  name: string;
  transport: string;
  command: string;
  args: string[];
  envKeys: string[];
  enabled: boolean;
  requiresReview?: boolean;
}

export interface McpProbeResult {
  ok: boolean;
  name: string;
  latencyMs?: number;
  serverInfo?: { name?: string; version?: string };
  tools?: Array<{ name: string; description?: string }>;
  error?: string;
}

export async function fetchHardwareInventory(refresh = false, openvino = false): Promise<HardwareInventory> {
  const qs = `?refresh=${refresh ? "1" : "0"}&openvino=${openvino ? "1" : "0"}`;
  return assertHardwareInventory(await requestJson(`/api/hardware${qs}`, { signal: AbortSignal.timeout(10_000) }));
}

export async function fetchDeveloperServer(): Promise<DeveloperServerStatus> {
  return assertDeveloperServerStatus(await requestJson("/api/developer/server", { signal: AbortSignal.timeout(5000) }));
}

export function startDeveloperServer(config: { host: string; port: number; cors: boolean; apiKey?: string }): Promise<DeveloperServerStatus> {
  return requestJson("/api/developer/server/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
    signal: AbortSignal.timeout(10_000),
  });
}

export function stopDeveloperServer(): Promise<DeveloperServerStatus> {
  return requestJson("/api/developer/server/stop", { method: "POST", signal: AbortSignal.timeout(10_000) });
}

export function clearDeveloperLogs(): Promise<DeveloperServerStatus> {
  return requestJson("/api/developer/server/clear-logs", { method: "POST", signal: AbortSignal.timeout(5000) });
}

export function setModelIdleTtl(seconds: number): Promise<{ idleTtlSeconds: number }> {
  return requestJson("/api/developer/ttl", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seconds }),
    signal: AbortSignal.timeout(5000),
  });
}

export function searchHubModels(
  query: string,
  limit = 12,
  format: "gguf" | "openvino" | "mlx" = "gguf",
): Promise<{ query: string; format?: string; models: HubModelSearchResult[] }> {
  return requestJson(`/api/hub/search?q=${encodeURIComponent(query)}&limit=${limit}&format=${encodeURIComponent(format)}`, {
    signal: AbortSignal.timeout(15_000),
  });
}

export function inspectHubRepo(repo: string, context = 8192): Promise<HubRepoInspection> {
  return requestJson(`/api/hub/repo?repo=${encodeURIComponent(repo)}&context=${context}`, { signal: AbortSignal.timeout(15_000) });
}

export function fetchHubDownload(): Promise<{ download: HubDownloadState }> {
  return requestJson("/api/hub/download", { signal: AbortSignal.timeout(5000) });
}

export function startHubDownload(repoId: string, filename: string, projectorFilename?: string | null): Promise<{ download: HubDownloadState }> {
  return requestJson("/api/hub/download", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repoId, filename, projectorFilename: projectorFilename || null }),
    signal: AbortSignal.timeout(15_000),
  });
}

export function cancelHubDownload(): Promise<{ download: HubDownloadState }> {
  return requestJson("/api/hub/download/cancel", { method: "POST", signal: AbortSignal.timeout(5000) });
}

export async function fetchMcpServers(): Promise<{ servers: McpServerSummary[] }> {
  return assertMcpServersPayload(await requestJson("/api/mcp/servers", { signal: AbortSignal.timeout(5000) }));
}

export function saveMcpServer(payload: { name: string; command: string; args: string[]; enabled?: boolean }): Promise<{ server: McpServerSummary; servers: McpServerSummary[] }> {
  return requestJson("/api/mcp/servers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
}

export function toggleMcpServer(name: string, enabled: boolean, reviewedImport = false): Promise<{ server: McpServerSummary; servers: McpServerSummary[] }> {
  return requestJson("/api/mcp/servers/toggle", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, enabled, reviewedImport }),
    signal: AbortSignal.timeout(5000),
  });
}

export function removeMcpServer(name: string): Promise<{ servers: McpServerSummary[] }> {
  return requestJson("/api/mcp/servers/remove", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(5000),
  });
}

export function testMcpServer(name: string): Promise<McpProbeResult> {
  return requestJson("/api/mcp/servers/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(15_000),
  });
}

export interface McpToolCallResult {
  ok: boolean;
  server: string;
  tool: string;
  text?: string;
  isError?: boolean;
  error?: string;
  latencyMs?: number;
}

export interface McpRecipe {
  id: string;
  name: string;
  title: string;
  description: string;
  command: string;
  args: string[];
}

export function fetchMcpRecipes(): Promise<{ recipes: McpRecipe[] }> {
  return requestJson("/api/mcp/recipes", { signal: AbortSignal.timeout(5000) });
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export function searchWebLocal(query: string, maxResults = 5): Promise<{ query: string; results: WebSearchResultItem[] }> {
  return requestJson("/api/text/web-search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, maxResults }),
    signal: AbortSignal.timeout(12_000),
  });
}

export function fetchUrlMarkdown(url: string): Promise<{ url: string; title: string; markdown: string; chars: number }> {
  return requestJson("/api/text/fetch-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
    signal: AbortSignal.timeout(15_000),
  });
}

export interface SttRuntimeStatus {
  ready: boolean;
  engine: string | null;
  installing: boolean;
  installStatus: "idle" | "installing" | "complete" | "failed";
  installPhase: string | null;
  installError: string | null;
}

export async function fetchSttStatus(): Promise<SttRuntimeStatus> {
  return assertSttRuntimeStatus(await requestJson("/api/stt/status", { signal: AbortSignal.timeout(5000) }));
}

export function installLocalWhisper(): Promise<SttRuntimeStatus> {
  return requestJson("/api/stt/install", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(10_000),
  });
}

export function transcribeVoiceAudio(audioBase64: string, mimeType = "audio/webm"): Promise<{ text: string; engine: string; durationMs?: number }> {
  return requestJson("/api/stt/transcribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ audioBase64, mimeType }),
    signal: AbortSignal.timeout(300_000),
  });
}

export function callMcpTool(server: string, tool: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
  return requestJson("/api/mcp/call", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server, tool, arguments: args }),
    signal: AbortSignal.timeout(20_000),
  });
}

export interface BenchmarkResult {
  modelId: string;
  modelName: string;
  format: string;
  device: string;
  gpuName: string;
  backend?: string | null;
  ttftMs: number;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
  tokensPerSecond: number;
  decodeTokensPerSecond?: number;
}

export function runModelBenchmark(modelId?: string, maxTokens = 128, device: TextDevice = "AUTO"): Promise<BenchmarkResult> {
  return requestJson("/api/developer/benchmark", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelId: modelId || "", maxTokens, device }),
    signal: AbortSignal.timeout(180_000),
  });
}

export type DeckSlotId = "slot-a" | "slot-b";

export interface DeckSlotState {
  slotId: DeckSlotId;
  label: string;
  status: "empty" | "loading" | "loaded" | "error";
  modelId: string | null;
  modelName: string | null;
  format: string | null;
  device: string | null;
  backend: string | null;
  contextSize: number;
  loadOptions?: GgufLoadOptions;
  weightsBytes: number;
  kvCacheBytes: number;
  estimatedTotalBytes: number;
  estimatedGpuBytes?: number | null;
  estimatedRamBytes?: number | null;
  phase: string | null;
  error: string | null;
  loadedAt: number | null;
}

export interface DeckBudget {
  gpuName: string;
  gpuVendor: string;
  gpuDeviceType: string;
  gpuIntegrated?: boolean;
  gpuTotalBytes: number;
  gpuAvailableBytes: number;
  ramTotalBytes: number;
  ramAvailableBytes: number;
  slotABytes: number;
  slotBBytes: number;
  usedByModelsBytes: number;
  remainingGpuBytes: number;
  utilizationPct: number;
  overBudget: boolean;
  loadedCount: number;
}

export interface DeckCatalogModel {
  id: string;
  name: string;
  format: string;
  architecture?: string | null;
  supportsVision: boolean;
  supportsReasoning: boolean;
  weightsBytes: number;
  kvCacheBytes: number;
  estimatedTotalBytes: number;
  contextEstimates: Record<string, number>;
  loadedSlot: DeckSlotId | null;
  remainingFit: {
    verdict: "loaded" | "fits-remaining" | "partial-offload" | "needs-eject" | "cpu-only" | "too-large" | "unknown";
    label: string;
  };
}

export interface DeckSpeculativeState {
  enabled: boolean;
  draftModelId: string | null;
  draftModelName: string | null;
  draftMax: number;
}

export interface ResidentImageModel {
  modelId: string;
  modelName: string;
  device: string;
  backend: string;
  estimatedTotalBytes: number;
}

export interface ModelDeckSnapshot {
  budget: DeckBudget;
  slots: [DeckSlotState, DeckSlotState];
  residentImageModel?: ResidentImageModel | null;
  installedModels: DeckCatalogModel[];
  idleTtlSeconds: number;
  speculative?: DeckSpeculativeState;
  timestamp: number;
}

export function setDeckSpeculative(payload: {
  enabled: boolean;
  draftModelId?: string | null;
  draftMax?: number;
}): Promise<ModelDeckSnapshot> {
  return requestJson("/api/deck/speculative", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
}

export async function fetchModelDeck(refresh = false): Promise<ModelDeckSnapshot> {
  return assertModelDeckSnapshot(
    await requestJson(`/api/deck${refresh ? "?refresh=1" : ""}`, {
      signal: AbortSignal.timeout(8000),
    }),
  );
}

export interface ModelLoadEstimate {
  totalBytes: number;
  gpuBytes: number | null;
  ramBytes: number | null;
  kvCacheBytes: number;
  kvContextTokens?: number;
  gpuBudgetBytes: number | null;
  gpuHeadroomBytes?: number | null;
  gpuFit?: { layers: number; totalLayers: number };
  retainedGpuBytes?: number;
  textSlotImpact?: { slotId: DeckSlotId; replaces?: string; keeps?: string };
  ramAvailableBytes: number | null;
  sharedMemory: boolean;
  mode: "cpu" | "gpu" | "automatic";
  visionProjector?: { bytes: number; device: "CPU" | "GPU" };
}

export async function estimateModelLoad(
  settings: ChatModelLoadSettings, device: "AUTO" | "CPU", signal: AbortSignal, slotId?: DeckSlotId,
): Promise<ModelLoadEstimate> {
  const estimate = await requestJson<ModelLoadEstimate>("/api/deck/estimate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...settings, device, slotId }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (!Number.isFinite(estimate?.totalBytes)) throw new Error("Model Deck returned an incomplete memory estimate.");
  return estimate;
}

export function loadDeckSlot(payload: {
  slotId: DeckSlotId;
  modelId: string;
  device?: "AUTO" | "GPU" | "CPU";
  contextSize?: number;
  loadOptions?: GgufLoadOptions;
}): Promise<ModelDeckSnapshot> {
  return requestJson("/api/deck/load", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
}

export function ejectDeckSlot(slotId: DeckSlotId | "image" | "all"): Promise<ModelDeckSnapshot> {
  return requestJson("/api/deck/eject", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ slotId }),
    signal: AbortSignal.timeout(15_000),
  });
}

export function swapDeckSlots(): Promise<ModelDeckSnapshot> {
  return requestJson("/api/deck/swap", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(8000),
  });
}

export interface ArenaLaneRequest {
  modelId: string;
  device?: "AUTO" | "GPU" | "CPU";
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  systemPrompt?: string;
  temperature?: number;
  topP?: number;
  maxNewTokens?: number;
  contextSize?: number;
  mode?: "instant" | "thinking";
  sampling?: Record<string, unknown>;
  loadOptions?: Record<string, unknown>;
  jsonSchema?: Record<string, unknown>;
}

export interface ArenaLaneState {
  slot: "slot-a" | "slot-b";
  modelId: string;
  modelName: string;
  status: "running" | "complete" | "failed" | "stopped";
  phase: string | null;
  partialText: string;
  partialReasoning: string;
  startedAt: number;
  firstTokenAt: number | null;
  finishedAt: number | null;
  ttftMs: number | null;
  tokensPerSecond: number | null;
  metrics: {
    inputTokens: number;
    outputTokens: number;
    generationSeconds: number;
    tokensPerSecond: number;
    modelName?: string;
    device?: string;
    backend?: string;
    runtimeTiming?: TextRuntimeTiming;
  } | null;
  error: string | null;
}

export interface ArenaRunSnapshot {
  id: string;
  status: "running" | "complete" | "failed" | "stopped";
  startedAt: number;
  left: ArenaLaneState;
  right: ArenaLaneState;
}

export function startParallelArena(
  left: ArenaLaneRequest,
  right: ArenaLaneRequest,
): Promise<{ arena: ArenaRunSnapshot }> {
  return requestJson("/api/text/arena", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ left, right }),
    signal: AbortSignal.timeout(10_000),
  });
}

export function fetchArenaSnapshot(runId: string): Promise<{ arena: ArenaRunSnapshot }> {
  return requestJson(`/api/text/arena/${encodeURIComponent(runId)}`, {
    signal: AbortSignal.timeout(5000),
  });
}

export function stopParallelArena(runId: string): Promise<{ arena: ArenaRunSnapshot | null }> {
  return requestJson("/api/text/arena/stop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ runId }),
    signal: AbortSignal.timeout(8000),
  });
}

export interface ProjectWorkspaceFile {
  path: string;
  size: number;
}

export function listProjectFiles(
  workspacePath: string,
  query = "",
  limit = 25,
): Promise<{ files: ProjectWorkspaceFile[] }> {
  return requestJson("/api/project/list-files", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspacePath, query, limit }),
    signal: AbortSignal.timeout(5000),
  });
}

export function readProjectFile(
  workspacePath: string,
  path: string,
): Promise<{ path: string; name: string; content: string; size: number; truncated: boolean }> {
  return requestJson("/api/project/read-file", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspacePath, path }),
    signal: AbortSignal.timeout(8000),
  });
}
