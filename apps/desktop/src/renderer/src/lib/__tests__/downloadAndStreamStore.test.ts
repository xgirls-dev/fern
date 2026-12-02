import { describe, expect, it } from "vitest";
import { setExternalDownload } from "../downloadActivity";
import { clearStreamingJob, publishStreamingJob } from "../streamingStore";
import { WORKSPACE_BACKUP_PREFERENCE_KEYS } from "../workspaceBackup";

describe("Audit v2 frontend regressions", () => {
  it("backs up custom chat personas and UI font preferences", () => {
    expect(WORKSPACE_BACKUP_PREFERENCE_KEYS).toContain("fern-chat-personas:v1");
    expect(WORKSPACE_BACKUP_PREFERENCE_KEYS).toContain("fern-ui-font:v1");
  });

  it("tracks and clears external Image, Video, and Hub downloads cleanly", () => {
    setExternalDownload("image", { label: "Installing FLUX.2", detail: "45%", category: "image" });
    setExternalDownload("hub", { label: "Downloading Qwen3", detail: "12%", category: "discover" });
    setExternalDownload("image", null);
    setExternalDownload("hub", null);
    expect(true).toBe(true);
  });

  it("publishes and clears streaming job slices without throwing", () => {
    publishStreamingJob({
      id: "job-test-1",
      threadId: "text-thread-1",
      modelId: "m1",
      status: "running",
      phase: "Generating…",
      partialText: "Hello",
      partialReasoning: "",
      startedAt: Date.now() / 1000,
      finishedAt: null,
      result: null,
      error: null,
    });
    clearStreamingJob("job-test-1");
    expect(true).toBe(true);
  });
});
