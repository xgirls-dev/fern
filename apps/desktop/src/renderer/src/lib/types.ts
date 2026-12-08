export interface ImageRecord {
  unavailable?: boolean;
  loras?: { name: string; strength: number }[];
  model?: string;
  modelLabel?: string;
  modelFamily?: string | null;
  modelRevision?: string;
  referenceUsed?: boolean;
  referenceUrl?: string;
  referenceUrls?: string[];
  threadId?: string;
  imageJobId?: string;
  batchIndex?: number;
  name: string;
  url: string;
  thumbnailUrl?: string;
  mtime: number;
  prompt?: string;
  seed?: number;
  width?: number;
  height?: number;
  steps?: number;
  guidance?: number;
  device?: string;
  modelPath?: string;
  generationTime?: number;
  textEncoder?: "default" | "uncensored-qwen3-4b-int4-ov";
}

export interface ModelStatus {
  selectedModel?: string;
  memoryBytes?: number | null;
  compatibility?: string;
  checking?: boolean;
  runtimeReady: boolean;
  runtimeNote?: string;
  modelId?: string;
  modelDir?: string;
  pipelineClass?: string;
  runtimeBackend?: string;
  supportsReferenceImage?: boolean;
  editAddonMissing?: boolean;
  supportsKvCache?: boolean;
  family?: string;
  familyLabel?: string;
  minimumDimension?: number;
  maximumDimension?: number;
  dimensionMultiple?: number;
  defaultSteps?: number;
  defaultGuidance?: number;
  defaultWidth?: number;
  defaultHeight?: number;
  requestedDevice?: DeviceId;
  selectedDevice?: Exclude<DeviceId, "AUTO">;
  adapters?: DeviceAdapter[];
}

export type DeviceId = "AUTO" | "INTEL_GPU" | "NVIDIA_GPU" | "APPLE_GPU" | "CPU";

export interface DeviceAdapter {
  id: Exclude<DeviceId, "AUTO">;
  label: string;
  available: boolean;
  runtimeReady: boolean;
  modelId?: string;
  modelDir?: string;
  runtimeBackend?: string;
  note?: string;
  hardwareNote?: string;
  supportsReferenceImage?: boolean;
}

export interface FluxJob {
  model?: string;
  threadId?: string | null;
  id: string | null;
  status: "idle" | "running" | "complete" | "cancelled" | "failed";
  logs: string[];
  startedAt: number | null;
  finishedAt: number | null;
  output: ImageRecord | null;
  error: string | null;
}

export interface RuntimeStatus {
  status: "idle" | "pending" | "loading" | "ready" | "blocked" | "failed";
  message: string;
  device: string | null;
  logs: string[];
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
}

export type ImageRequestJob = Omit<FluxJob, "status"> & {
  status: FluxJob["status"] | "interrupted";
  savedCount?: number;
};

export interface FluxStatusResponse {
  installedModels?: { id: string; label: string; family?: string; familyLabel?: string; defaultSteps?: number; defaultGuidance?: number; defaultWidth?: number; defaultHeight?: number; installed?: boolean }[];
  job: FluxJob;
  requestJob?: ImageRequestJob | null;
  images: ImageRecord[];
  model: ModelStatus;
  runtime: RuntimeStatus;
  defaults: {
    device: string;
    width: number;
    height: number;
    steps: number;
    guidance: number;
  };
}

export interface GenerationPayload {
  requestId?: string;
  admitBefore?: number;
  loras?: { path: string; strength: number; enabled: boolean }[];
  model?: string;
  thread_id?: string;
  prompt: string;
  device: DeviceId;
  width: number;
  height: number;
  steps: number;
  guidance: number;
  seed: number;
  batch_size?: number;
  reference_image?: string;
  reference_images?: string[];
}

export type KleinLoraModel = "4b-lora" | "9b-lora";
export type LoraImageModel = KleinLoraModel | "z-image-turbo" | "moss-hades" | "kromoss-opd-dmd2" | `custom-gguf-${string}`;

export interface LoraSelection {
  path: string;
  strength: number;
  enabled: boolean;
  label?: string;
}

export interface StudioSettings {
  loras?: LoraSelection[];
  lorasByModel?: Partial<Record<LoraImageModel, LoraSelection[]>>;
  model?: string;
  prompt: string;
  device: DeviceId;
  width: number;
  height: number;
  steps: number;
  guidance: number;
  seed: number;
  batchSize: number;
  seedLocked: boolean;
  enhancerSystemPrompt?: string;
  theme: "light" | "dark";
}

export interface StorageStatus {
  cache: {
    bytes: number;
    fileCount: number;
    retentionDays: number;
    maxBytes: number;
  };
  outputs: {
    bytes: number;
    fileCount: number;
  };
  images: { bytes: number; fileCount: number };
  audio: { bytes: number; fileCount: number };
  video?: { bytes: number; fileCount: number };
  metadata: {
    bytes: number;
  };
  models: {
    bytes: number;
    preservedOnReset: boolean;
  };
  disk: {
    freeBytes: number;
    totalBytes: number;
    reserveBytes: number;
  };
  managedBytes: number;
}

export interface StorageMutationResponse {
  storage: StorageStatus;
  cleanup?: {
    removedBytes?: number;
    removedFiles?: number;
  };
  removed?: {
    cacheBytes: number;
    outputBytes: number;
    outputFiles: number;
    metadataBytes: number;
    metadataFiles: number;
  };
}
