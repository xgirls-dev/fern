import { describe, expect, it } from "vitest";
import {
  createTextThread,
  createTextWorkspace,
  finishTextReply,
  formatTextModelDownloadSize,
  isTextModelInstalling,
  removeTextMessage,
  restoreTextMessages,
  showReplyVersion,
  type TextMessage,
} from "../textThreads";

describe("textThreads core state reducers", () => {
  it("creates threads with valid defaults and removes + restores a user/assistant turn cleanly", () => {
    const base = createTextThread();
    const userMsg: TextMessage = {
      id: "u1",
      role: "user",
      content: "Explain WebGPU.",
      createdAt: 1000,
    };
    const asstMsg: TextMessage = {
      id: "a1",
      role: "assistant",
      content: "WebGPU exposes modern GPU pipelines.",
      status: "complete",
      createdAt: 1001,
    };
    const populated = { ...base, messages: [userMsg, asstMsg] };

    const removed = removeTextMessage(populated, "u1", 2000);
    expect(removed).toBeDefined();
    expect(removed!.thread.messages).toHaveLength(0);
    expect(removed!.deletion.messages).toHaveLength(2);

    const restored = restoreTextMessages(removed!.thread, removed!.deletion, 3000);
    expect(restored.messages).toHaveLength(2);
    expect(restored.messages[0].content).toBe("Explain WebGPU.");
    expect(restored.messages[1].content).toBe("WebGPU exposes modern GPU pipelines.");
  });

  it("tracks retry reply versions via finishTextReply and switches versions via showReplyVersion", () => {
    const base = createTextThread();
    const v1: TextMessage = {
      id: "a1",
      role: "assistant",
      content: "First answer",
      status: "complete",
      createdAt: 1001,
    };
    const thread = {
      ...base,
      messages: [
        { id: "u1", role: "user" as const, content: "Hi", createdAt: 1000 },
        v1,
      ],
    };
    const v2: TextMessage = {
      id: "a2",
      role: "assistant",
      content: "Better second answer",
      status: "complete",
      createdAt: 2000,
    };

    const nextMessages = finishTextReply(thread, v2);
    expect(nextMessages).toHaveLength(2);
    const activeReply = nextMessages[1];
    expect(activeReply.id).toBe("a2");
    expect(activeReply.alternatives).toHaveLength(1);
    expect(activeReply.alternatives![0].id).toBe("a1");

    const switched = showReplyVersion(activeReply, "a1");
    expect(switched.id).toBe("a1");
    expect(switched.content).toBe("First answer");
    expect(switched.alternatives?.some((alt) => alt.id === "a2")).toBe(true);
  });

  it("recognizes active model install statuses and formats sizes cleanly", () => {
    expect(isTextModelInstalling({ id: "1", modelId: "m", status: "downloading", phase: null, error: null })).toBe(true);
    expect(isTextModelInstalling({ id: "1", modelId: "m", status: "preparing", phase: null, error: null })).toBe(true);
    expect(isTextModelInstalling({ id: "1", modelId: "m", status: "paused", phase: null, error: null })).toBe(false);
    expect(isTextModelInstalling({ id: "1", modelId: "m", status: "complete", phase: null, error: null })).toBe(false);
    expect(isTextModelInstalling(undefined)).toBe(false);

    expect(formatTextModelDownloadSize(2_500_000_000)).toContain("GB");
    const ws = createTextWorkspace();
    expect(ws.threads.length).toBe(1);
    expect(ws.activeId).toBe(ws.threads[0].id);
  });
});
