import type { StudioSettings } from "./types";
import { normalizeQwenDimension } from "./imageDimensions";
import { fixedImagePreset, isKleinLoraModel } from "./imageModels";
import type { ReferenceAttachment } from "./reference";

const THREADS_KEY = "fern-threads:v1";
const PENDING_IMAGE_KEY = "fern-image-pending:v1";
export const IMAGE_REQUEST_TIMEOUT_MS = 30_000;
const REFERENCES_DB = "fern-thread-references";

// Retired model IDs can remain in old threads and gallery metadata.
export function normalizeImageSettings(settings: StudioSettings): StudioSettings {
  const intel = fixedImagePreset(settings.model);
  if (intel) {
    const size = settings.width === settings.height && intel.sizes?.includes(settings.width) ? settings.width : 512;
    return {
      ...settings,
      ...(intel.sizes ? { width: size, height: size } : {}),
      steps: intel.maximumSteps ? settings.steps : intel.steps,
      guidance: intel.guidance, batchSize: 1, device: "AUTO",
    };
  }
  if (settings.model === "tame-pony-v25-sdxl" || settings.model === "tame-pony-v25-sdxl-int8") {
    const dimension = (value: number) =>
      Number.isFinite(value) ? Math.max(512, Math.min(1536, Math.round(value / 8) * 8)) : 1024;
    return {
      ...settings,
      model: settings.model,
      width: dimension(settings.width),
      height: dimension(settings.height),
      steps: Number.isFinite(settings.steps) ? Math.max(1, Math.min(50, Math.round(settings.steps))) : 30,
      guidance: Number.isFinite(settings.guidance) ? Math.max(0, Math.min(10, settings.guidance)) : 7,
      batchSize: Number.isFinite(settings.batchSize) ? Math.max(1, Math.min(4, Math.round(settings.batchSize))) : 1,
      device: ["AUTO", "INTEL_GPU", "NVIDIA_GPU", "CPU"].includes(settings.device) ? settings.device : "AUTO",
    };
  }
  if (settings.model === "qwen21-turbo") {
    const device: StudioSettings["device"] = ["AUTO", "INTEL_GPU", "CPU"].includes(settings.device) ? settings.device : "AUTO";
    return { ...settings, model: "qwen21-turbo", width: normalizeQwenDimension(settings.width), height: normalizeQwenDimension(settings.height), steps: 8, guidance: 1, batchSize: 1, device };
  }
  if (settings.model?.startsWith("custom-")) {
    // Preserve valid SDXL 8-pixel sizes; the loaded family's limits validate
    // stricter 16/32-pixel models before generation.
    const dimension = (value: number) => Number.isFinite(value) ? Math.max(256, Math.min(1920, Math.round(value / 8) * 8)) : 1024;
    return { ...settings, model: settings.model, width: dimension(settings.width), height: dimension(settings.height), steps: Number.isFinite(settings.steps) ? Math.max(1, Math.min(50, Math.round(settings.steps))) : 30, guidance: Number.isFinite(settings.guidance) ? Math.max(0, Math.min(20, settings.guidance)) : 7, batchSize: Number.isFinite(settings.batchSize) ? Math.max(1, Math.min(4, Math.round(settings.batchSize))) : 1, device: ["AUTO", "INTEL_GPU", "CPU"].includes(settings.device) ? settings.device : "AUTO" };
  }
  if (isKleinLoraModel(settings.model)) return { ...settings, guidance: 1 };
  if (settings.model === "9b" || settings.model === "4b") return settings;
  const dimension = (value: number) =>
    Number.isFinite(value) ? Math.max(256, Math.min(1920, Math.round(value / 16) * 16)) : 1024;
  return { ...settings, model: "9b", width: dimension(settings.width),
    height: dimension(settings.height), steps: 4, guidance: 1 };
}

export interface ImageThread {
  archived?: boolean;
  id: string;
  title: string;
  renamed: boolean;
  configured?: boolean;
  updatedAt: number;
  settings: StudioSettings;
  previewName: string | null;
  imageNames: string[];
  referenceLabel: string;
  referenceLabels?: string[];
}

export interface ThreadWorkspace {
  activeId: string;
  threads: ImageThread[];
}

export interface PendingImageRequest {
  id: string;
  threadId: string;
  admitBefore: number;
}

export function loadPendingImageRequest(): PendingImageRequest | null {
  try {
    const request = JSON.parse(localStorage.getItem(PENDING_IMAGE_KEY) ?? "null");
    if (request && typeof request.id === "string" && /^\d{13}-[a-f0-9]{8}$/.test(request.id) &&
        typeof request.threadId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(request.threadId) &&
        Number.isSafeInteger(request.admitBefore)) return request;
  } catch { /* Keep the saved thread available if the request record is unreadable. */ }
  return null;
}

export function savePendingImageRequest(request: PendingImageRequest | null): void {
  if (request) localStorage.setItem(PENDING_IMAGE_KEY, JSON.stringify(request));
  else localStorage.removeItem(PENDING_IMAGE_KEY);
}

export function createImageThread(settings: StudioSettings): ImageThread {
  return {
    id: `thread-${crypto.randomUUID()}`,
    title: "New thread",
    renamed: false,
    updatedAt: Date.now(),
    settings: { ...settings, prompt: "" },
    previewName: null,
    imageNames: [],
    referenceLabel: "No reference image.",
  };
}

export function expectedImageReferences(thread: ImageThread): string[] {
  if (Array.isArray(thread.referenceLabels)) return thread.referenceLabels.slice(0, 4).map((label, index) =>
    typeof label === "string" && label ? label : `Reference ${index + 1}`);
  const label = thread.referenceLabel;
  if (typeof label !== "string" || !label || label.startsWith("No reference image")) return [];
  const match = label.match(/^(?:Original render · )?([1-4]) references?(?: images?)?$/);
  return match ? Array.from({ length: Number(match[1]) }, (_, index) => `Reference ${index + 1}`) : [label];
}

export function hasImageThreadWork(thread: ImageThread): boolean {
  return Boolean(thread.renamed || thread.configured || thread.title !== "New thread" ||
    thread.settings.prompt.trim() || thread.previewName || thread.imageNames.length ||
    (thread.referenceLabel && !thread.referenceLabel.startsWith("No reference image")) ||
    thread.settings.model?.startsWith("custom-"));
}

export function threadTitle(prompt: string): string {
  const text = prompt.trim().replace(/\s+/g, " ");
  return text ? text.slice(0, 60) : "New thread";
}

export function loadThreadWorkspace(settings: StudioSettings): ThreadWorkspace {
  try {
    const value = JSON.parse(
      localStorage.getItem(THREADS_KEY) ?? "null",
    ) as ThreadWorkspace | null;
    if (value && Array.isArray(value.threads)) {
      const threads = value.threads.filter(
        (thread) =>
          thread &&
          typeof thread.id === "string" &&
          typeof thread.title === "string" &&
          typeof thread.settings?.prompt === "string",
      );
      if (threads.length) {
        const workspace: ThreadWorkspace = {
          activeId: threads.some((thread) => thread.id === value.activeId)
            ? value.activeId
            : threads[0].id,
          threads: threads.map((thread) => ({
            ...thread,
            settings: normalizeImageSettings({
              ...settings,
              ...thread.settings,
            }),
            imageNames: thread.imageNames ?? [],
            referenceLabel: thread.referenceLabel ?? "No reference image.",
          })),
        };
        if (threads.some((thread) => !["9b", "4b", "4b-lora", "9b-lora", "qwen21-turbo", "flux3-klein", "tame-pony-v25-sdxl", "tame-pony-v25-sdxl-int8"].includes(thread.settings.model ?? "9b") && !thread.settings.model?.startsWith("custom-") && !fixedImagePreset(thread.settings.model))) {
          try { saveThreadWorkspace(workspace); } catch {
            // Keep the migrated draft usable even if local storage is full.
          }
        }
        return workspace;
      }
    }
  } catch {
    // Keep the previous global draft available if thread storage is unreadable.
  }
  const thread = createImageThread(settings);
  thread.settings = settings;
  thread.title = threadTitle(settings.prompt);
  return { activeId: thread.id, threads: [thread] };
}

export function saveThreadWorkspace(workspace: ThreadWorkspace): void {
  localStorage.setItem(THREADS_KEY, JSON.stringify(workspace));
}

// Image attachments live in IndexedDB, outside localStorage's small text quota.
function referencesDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(REFERENCES_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("images");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function restoreReferences(value: unknown): ReferenceAttachment[] {
  if (typeof value === "string") return value ? [{ dataUrl: value, label: "Reference image" }] : [];
  return Array.isArray(value)
    ? Array.from(value.slice(0, 4), (item) => ({
        dataUrl: typeof item?.dataUrl === "string" ? item.dataUrl : "",
        label: typeof item?.label === "string" ? item.label : "",
      }))
    : [];
}

export async function readWorkspaceReferences(ids: readonly string[]): Promise<Map<string, ReferenceAttachment[]>> {
  if (!ids.length) return new Map();
  await referenceWrites.catch(() => undefined);
  const db = await referencesDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("images", "readonly");
    const store = transaction.objectStore("images");
    const requests = ids.map((id) => store.get(id));
    transaction.oncomplete = () => {
      db.close();
      resolve(new Map(requests.flatMap((request, index) => {
        const references = restoreReferences(request.result);
        return references.length ? [[ids[index], references]] : [];
      })));
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error ?? new Error("Could not read image references."));
    };
  });
}

export async function readThreadReferences(id: string): Promise<ReferenceAttachment[]> {
  return (await readWorkspaceReferences([id])).get(id) ?? [];
}

async function persistReference(
  id: string | null,
  image: string | ReferenceAttachment[],
): Promise<void> {
  const db = await referencesDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("images", "readwrite");
    const store = transaction.objectStore("images");
    if (id === null) store.clear();
    else if (typeof image === "string" ? Boolean(image) : image.length > 0) store.put(image, id);
    else store.delete(id);
    transaction.oncomplete = () => {
      db.close();
      resolve();
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

let referenceWrites: Promise<void> = Promise.resolve();
export function writeThreadReference(
  id: string | null,
  image: string | ReferenceAttachment[],
): Promise<void> {
  const next = referenceWrites
    .catch(() => undefined)
    .then(() => persistReference(id, image));
  referenceWrites = next;
  return next;
}
