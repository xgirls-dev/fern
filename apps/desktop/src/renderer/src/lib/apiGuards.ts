import type { StorageStatus } from "./types";
import type {
  DeveloperServerStatus,
  HardwareInventory,
  McpServerSummary,
  ModelDeckSnapshot,
  SttRuntimeStatus,
} from "./api";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function assertStorageStatus(value: unknown): StorageStatus {
  if (
    !isRecord(value) ||
    !isRecord(value.disk) ||
    typeof value.disk.totalBytes !== "number" ||
    !isRecord(value.cache) ||
    !isRecord(value.models)
  ) {
    throw new Error("Local storage telemetry returned an incomplete status payload.");
  }
  return value as unknown as StorageStatus;
}

export function assertModelDeckSnapshot(value: unknown): ModelDeckSnapshot {
  if (
    !isRecord(value) ||
    !isRecord(value.budget) ||
    !Array.isArray(value.slots) ||
    value.slots.length < 2 ||
    !Array.isArray(value.installedModels)
  ) {
    throw new Error("Model Deck returned an incomplete status snapshot.");
  }
  return value as unknown as ModelDeckSnapshot;
}

export function assertHardwareInventory(value: unknown): HardwareInventory {
  if (!isRecord(value) || !isRecord(value.cpu) || !isRecord(value.memory) || !Array.isArray(value.gpus)) {
    throw new Error("Hardware telemetry returned an incomplete inventory.");
  }
  return value as unknown as HardwareInventory;
}

export function assertDeveloperServerStatus(value: unknown): DeveloperServerStatus {
  if (!isRecord(value) || typeof value.running !== "boolean" || typeof value.port !== "number") {
    throw new Error("Local AI server returned an invalid status payload.");
  }
  return value as unknown as DeveloperServerStatus;
}

export function assertMcpServersPayload(value: unknown): { servers: McpServerSummary[] } {
  if (!isRecord(value) || !Array.isArray(value.servers)) {
    return { servers: [] };
  }
  return {
    servers: value.servers.filter(
      (srv): srv is McpServerSummary =>
        isRecord(srv) && typeof srv.name === "string" && typeof srv.command === "string",
    ),
  };
}

export function assertSttRuntimeStatus(value: unknown): SttRuntimeStatus {
  if (!isRecord(value) || typeof value.ready !== "boolean") {
    throw new Error("Local Whisper STT returned an invalid status payload.");
  }
  return value as unknown as SttRuntimeStatus;
}
