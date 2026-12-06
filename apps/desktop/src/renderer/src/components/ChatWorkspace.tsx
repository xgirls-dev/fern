import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from "react";
import { BroadcastIcon as Broadcast } from "@phosphor-icons/react/dist/csr/Broadcast";
import { TrophyIcon as Trophy } from "@phosphor-icons/react/dist/csr/Trophy";
import {
  fetchArenaSnapshot,
  startParallelArena,
  stopParallelArena,
  type ArenaLaneState,
  type ArenaRunSnapshot,
} from "../lib/api";
import { CHAT_NAV_DRAG, chatFolderPath } from "../lib/chatFolders";
import { clearAllCodeHighlights } from "../lib/textCodeHighlight";
import { formatTextTokenRate, resolveTextModel, textModelReadiness, textResponseMetrics, type ChatPane, type TextMessage, type TextRuntimeStatus, type TextThread } from "../lib/textThreads";
import { notify } from "../lib/notifications";
import { TextWorkspace, type TextWorkspaceProps } from "./TextWorkspace";
import { ThreadBrowser } from "./ThreadBrowser";
import { ComposerActionButton, ComposerEditor, ComposerSurface, ComposerToolbar } from "./ui/Composer";
import { Button, SegmentedControl } from "./ui/controls";
import { ResizeHandle } from "./ui/ResizeHandle";
import { TooltipScope } from "./ui/Tooltip";
import "./ChatArenaBar.css";

type WorkspaceProps = Omit<TextWorkspaceProps,
  "thread" | "pane" | "focused" | "split" | "replyAnnouncementRoot" | "onChooseChat" | "onClosePane" | "onOpenRunningChat" | "onToggleArena"
> & {
  storagePlaceholder: ReactNode;
};

function formatArenaTelemetry(lane: ArenaLaneState | null | undefined, fallback?: TextMessage["metrics"]): string {
  if (lane?.status === "failed") return "Failed";
  if (lane?.status === "stopped") return "Stopped";
  const ttft = lane?.ttftMs != null ? `${Math.round(lane.ttftMs)} ms TTFT` : undefined;
  if (lane?.status === "running") {
    const estimate = lane.tokensPerSecond;
    const progress = estimate ? `~${formatTextTokenRate(estimate)} tok/s` : lane.phase || "Streaming…";
    return [progress, ttft].filter(Boolean).join(" · ");
  }
  const metrics = lane ? lane.metrics : fallback;
  if (metrics?.outputTokens) {
    const decodeRate = metrics.runtimeTiming?.decodeTokensPerSecond;
    const rate = `${formatTextTokenRate(decodeRate ?? metrics.tokensPerSecond)} tok/s ${decodeRate === undefined ? "avg" : "decode"}`;
    const latency = lane ? ttft : `${metrics.generationSeconds.toFixed(1)} s`;
    return [rate, latency].filter(Boolean).join(" · ");
  }
  return ttft ?? "—";
}

function readyComparisonModel(status: TextRuntimeStatus, thread: TextThread) {
  const modelId = resolveTextModel(status, thread);
  const model = status.models.find(item => item.id === modelId);
  return model && textModelReadiness(status, model).usable ? model.id : undefined;
}

function comparisonReplyId(runId: string, pane: ChatPane) {
  return `arena-asst-${pane === "primary" ? "l" : "r"}-${runId}`;
}

function comparisonReplyFields(lane: ArenaLaneState) {
  return {
    content: lane.partialText,
    reasoning: lane.partialReasoning || undefined,
    modelName: lane.modelName,
    status: lane.status === "running" ? undefined : lane.status,
    error: lane.error ?? undefined,
    metrics: textResponseMetrics(lane.metrics),
  };
}

export function ChatWorkspace({ active = true, storagePlaceholder, ...props }: WorkspaceProps & { active?: boolean }) {
  const { studio } = props;
  const { primaryThread, secondaryThread, activePane } = studio;
  const split = Boolean(secondaryThread);
  const layout = useRef<HTMLDivElement>(null);
  const divider = useRef<HTMLDivElement>(null);
  const restoreRunningChatFocus = useRef<string | null>(null);
  const primaryPaneId = useId();
  const [replyAnnouncementRoot, setReplyAnnouncementRoot] = useState<HTMLDivElement | null>(null);
  const [picker, setPicker] = useState<ChatPane | null>(null);
  const [dragSize, setDragSize] = useState<number | null>(null);
  const [dropPane, setDropPane] = useState<ChatPane | null>(null);
  const [arenaMode, setArenaMode] = useState(false);
  const arenaInput = useRef<HTMLTextAreaElement>(null);
  const arenaSetupId = useId();
  const toggleArena = () => setArenaMode(mode => !mode);
  const [arenaDraft, setArenaDraft] = useState("");
  const [arenaRun, setArenaRun] = useState<ArenaRunSnapshot | null>(null);
  const pendingArenaStart = useRef<{ draft: string } | null>(null);
  const pendingSecondaryBroadcast = useRef<{ threadId: string; prompt: string } | null>(null);
  const arenaPollTimer = useRef<number | null>(null);
  const activeArenaIdRef = useRef<string | null>(null);
  const arenaThreadIds = useRef<{ leftId: string; rightId: string; leftMsgId: string; rightMsgId: string } | null>(null);

  const [arenaStarting, setArenaStarting] = useState(false);
  const arenaRunning = arenaRun?.status === "running";
  const arenaBusy = studio.busy || arenaRunning;
  const showArena = split && arenaMode;
  const leftModelId = showArena ? readyComparisonModel(studio.status, primaryThread) : undefined;
  const rightModelId = showArena && secondaryThread ? readyComparisonModel(studio.status, secondaryThread) : undefined;
  const arenaSetup = !leftModelId && !rightModelId ? "Choose a ready model in both chats."
    : !leftModelId ? "Choose a ready model in the left chat."
      : !rightModelId ? "Choose a ready model in the right chat." : null;

  useEffect(() => {
    if (!active) clearAllCodeHighlights();
  }, [active]);

  useLayoutEffect(() => {
    if (arenaMode) arenaInput.current?.focus({ preventScroll: true });
  }, [arenaMode]);

  const applyArenaLaneToThread = (threadId: string, msgId: string, lane: ArenaLaneState) => {
    const snap = studio.workspaceSnapshot();
    const target = snap.threads.find((t) => t.id === threadId);
    if (!target) return;
    const messages = target.messages.map(message => message.id === msgId
      ? { ...message, ...comparisonReplyFields(lane) }
      : message);
    studio.updateThread(threadId, { messages });
  };

  const finalizeAbandonedArenaMessages = (status: "stopped" | "failed", errorMessage?: string) => {
    const refs = arenaThreadIds.current;
    if (!refs) return;
    const snap = studio.workspaceSnapshot();
    for (const [tid, mid] of [
      [refs.leftId, refs.leftMsgId],
      [refs.rightId, refs.rightMsgId],
    ] as const) {
      const target = snap.threads.find((t) => t.id === tid);
      if (!target) continue;
      const msg = target.messages.find((m) => m.id === mid);
      if (!msg || msg.status !== undefined) continue;
      const messages = target.messages.map((m) =>
        m.id === mid ? { ...m, status, error: errorMessage ?? m.error } : m,
      );
      studio.updateThread(tid, { messages });
    }
    arenaThreadIds.current = null;
  };

  const stopActiveArena = (clearState = true) => {
    const pending = pendingArenaStart.current;
    pendingArenaStart.current = null;
    if (arenaPollTimer.current !== null) {
      window.clearInterval(arenaPollTimer.current);
      arenaPollTimer.current = null;
    }
    const runId = activeArenaIdRef.current;
    activeArenaIdRef.current = null;
    if (runId) {
      void stopParallelArena(runId).catch(() => {});
      finalizeAbandonedArenaMessages("stopped");
    }
    if (clearState) {
      if (pending) {
        setArenaDraft(draft => draft || pending.draft);
        setArenaStarting(false);
      }
      setArenaRun((prev) => (prev && prev.status === "running" ? { ...prev, status: "stopped" } : prev));
    }
  };

  useEffect(() => {
    if (!split) {
      stopActiveArena();
      setArenaMode(false);
      setArenaRun(null);
      pendingSecondaryBroadcast.current = null;
    }
  }, [split]);

  useEffect(() => () => {
    stopActiveArena(false);
  }, []);

  // Automatically dispatch the queued right-pane Arena prompt when falling back to sequential mode.
  useEffect(() => {
    const queued = pendingSecondaryBroadcast.current;
    if (!queued || studio.busy) return;
    pendingSecondaryBroadcast.current = null;
    void studio.send(queued.threadId, queued.prompt);
  }, [studio]);

  const sendArenaBroadcast = async () => {
    const prompt = arenaDraft.trim();
    if (!prompt || !secondaryThread || !leftModelId || !rightModelId || arenaBusy || pendingArenaStart.current) return;
    const start = { draft: arenaDraft };
    pendingArenaStart.current = start;
    setArenaDraft("");
    setArenaRun(null);
    setArenaStarting(true);
    try {
      const toApiMessages = (msgs: TextMessage[], nextPrompt: string) => [
        ...msgs
          .filter((m) => m.content.trim().length > 0 && (m.role === "user" || m.status === "complete"))
          .map((m) => ({ role: m.role, content: m.content })),
        { role: "user" as const, content: nextPrompt },
      ];
      const folderById = new Map(studio.folders.map((folder) => [folder.id, folder]));
      const buildSystemPrompt = (t: typeof primaryThread) => {
        const folderPrompt = t.folderId ? folderById.get(t.folderId)?.systemPrompt?.trim() : "";
        return [folderPrompt, t.systemPrompt.trim()].filter(Boolean).join("\n\n");
      };
      const buildLaneReq = (t: typeof primaryThread, modelId: string) => ({
        modelId,
        device: t.device,
        messages: toApiMessages(t.messages, prompt),
        systemPrompt: buildSystemPrompt(t),
        temperature: t.temperature,
        topP: t.topP,
        maxNewTokens: t.maxNewTokens,
        contextSize: t.contextSize,
        mode: (t.mode === "reasoning" ? "thinking" : "instant") as "instant" | "thinking",
        ...(t.sampling ? { sampling: t.sampling as Record<string, unknown> } : {}),
        ...(t.loadOptions ? { loadOptions: t.loadOptions as Record<string, unknown> } : {}),
      });
      try {
        const { arena } = await startParallelArena(
          buildLaneReq(primaryThread, leftModelId),
          buildLaneReq(secondaryThread, rightModelId),
        );
        if (pendingArenaStart.current !== start) {
          if (arena.status === "running") void stopParallelArena(arena.id).catch(() => {});
          return;
        }
        const now = Date.now();
        const leftMsgId = comparisonReplyId(arena.id, "primary");
        const rightMsgId = comparisonReplyId(arena.id, "secondary");
        studio.updateThread(primaryThread.id, {
          messages: [
            ...primaryThread.messages,
            { id: `arena-user-l-${arena.id}`, role: "user", content: prompt, createdAt: now },
            { id: leftMsgId, role: "assistant", createdAt: now + 1, ...comparisonReplyFields(arena.left) },
          ],
        });
        studio.updateThread(secondaryThread.id, {
          messages: [
            ...secondaryThread.messages,
            { id: `arena-user-r-${arena.id}`, role: "user", content: prompt, createdAt: now },
            { id: rightMsgId, role: "assistant", createdAt: now + 1, ...comparisonReplyFields(arena.right) },
          ],
        });
        setArenaRun(arena);
        if (arena.status !== "running") return;
        notify("Streaming Left & Right models in parallel.");

        activeArenaIdRef.current = arena.id;
        arenaThreadIds.current = { leftId: primaryThread.id, rightId: secondaryThread.id, leftMsgId, rightMsgId };
        if (arenaPollTimer.current !== null) window.clearInterval(arenaPollTimer.current);
        let pollInFlight = false;
        let failures = 0;
        let lastCommitAt = now;
        let previous = arena;
        arenaPollTimer.current = window.setInterval(async () => {
          if (document.hidden || activeArenaIdRef.current !== arena.id || pollInFlight) return;
          pollInFlight = true;
          try {
            const { arena: next } = await fetchArenaSnapshot(arena.id);
            if (activeArenaIdRef.current !== arena.id) return;
            failures = 0;
            setArenaRun(next);
            const refs = arenaThreadIds.current;
            const settled = next.status !== "running";
            const laneFinished = next.left.status !== previous.left.status || next.right.status !== previous.right.status;
            previous = next;
            const nowMs = Date.now();
            if (refs && (settled || laneFinished || nowMs - lastCommitAt >= 450)) {
              lastCommitAt = nowMs;
              applyArenaLaneToThread(refs.leftId, refs.leftMsgId, next.left);
              applyArenaLaneToThread(refs.rightId, refs.rightMsgId, next.right);
            }
            if (settled) {
              activeArenaIdRef.current = null;
              arenaThreadIds.current = null;
              if (arenaPollTimer.current !== null) {
                window.clearInterval(arenaPollTimer.current);
                arenaPollTimer.current = null;
              }
            }
          } catch {
            if (activeArenaIdRef.current !== arena.id) return;
            failures += 1;
            if (failures >= 4) {
              if (arenaPollTimer.current !== null) {
                window.clearInterval(arenaPollTimer.current);
                arenaPollTimer.current = null;
              }
              activeArenaIdRef.current = null;
              finalizeAbandonedArenaMessages("failed", "Lost connection to parallel Arena stream.");
              setArenaRun((prev) => (prev ? { ...prev, status: "stopped" } : null));
              notify("Arena stream disconnected.", "error");
            }
          } finally {
            pollInFlight = false;
          }
        }, 200);
        return;
      } catch {
        // Fall through cleanly to sequential dual-pane dispatch if parallel arena endpoint is unavailable.
      }
      if (pendingArenaStart.current !== start) return;
      pendingSecondaryBroadcast.current = { threadId: secondaryThread.id, prompt };
      void studio.send(primaryThread.id, prompt);
      notify("Broadcasting prompt to Left & Right chat panes.");
    } finally {
      if (pendingArenaStart.current === start) {
        pendingArenaStart.current = null;
        setArenaStarting(false);
      }
    }
  };

  const stopArenaBroadcast = () => {
    pendingSecondaryBroadcast.current = null;
    if (arenaRunning) {
      stopActiveArena();
    } else {
      void studio.stop(studio.status.job.threadId ?? primaryThread.id);
    }
  };

  const leftLast = showArena ? primaryThread.messages.findLast(message => message.role === "assistant" && message.metrics) : undefined;
  const rightLast = showArena ? secondaryThread?.messages.findLast(message => message.role === "assistant" && message.metrics) : undefined;
  const visibleThreadId = activePane === "primary" ? primaryThread.id : secondaryThread?.id;
  useLayoutEffect(() => {
    if (restoreRunningChatFocus.current !== visibleThreadId) return;
    restoreRunningChatFocus.current = null;
    layout.current?.querySelector<HTMLTextAreaElement>(`[data-chat-pane="${activePane}"] textarea[name="message"]`)
      ?.focus({ preventScroll: true });
  }, [activePane, visibleThreadId]);
  // Keep the composer unmounted until the saved draft is ready.
  if (!studio.storageReady) return storagePlaceholder;

  const ratio = dragSize ?? studio.splitPercent;
  const folderIndex = new Map(studio.folders.map((folder) => [folder.id, folder]));
  const otherThread = picker === "primary" ? secondaryThread : primaryThread;
  const pickerThreads = picker ? studio.threads
    .filter((thread) => !thread.archived && thread.id !== otherThread?.id)
    .map((thread) => ({
      id: thread.id, title: thread.title, archived: false,
      excerpt: thread.messages.find(({ role }) => role === "user")?.content || thread.draft,
      folderPath: chatFolderPath(folderIndex, thread.folderId),
    })) : [];

  const focusComposer = (pane: ChatPane) => requestAnimationFrame(() => {
    layout.current?.querySelector<HTMLTextAreaElement>(`[data-chat-pane="${pane}"] textarea[name="message"]`)?.focus();
  });
  const closeChatPane = (pane: ChatPane) => {
    stopActiveArena();
    studio.closePane(pane);
    focusComposer("primary");
  };
  const select = (id: string, pane: ChatPane) => {
    studio.compareThread(id, pane);
    focusComposer(pane);
  };
  const openRunningChat = (id: string) => {
    restoreRunningChatFocus.current = id;
    studio.selectThread(id);
  };
  const percentAt = (clientX: number) => {
    const bounds = layout.current?.getBoundingClientRect();
    return bounds?.width ? (clientX - bounds.left) / bounds.width * 100 : studio.splitPercent;
  };
  const destination = (event: DragEvent): ChatPane => {
    if (split && !divider.current?.getClientRects().length) return activePane;
    return percentAt(event.clientX) < (split ? ratio : 50) ? "primary" : "secondary";
  };
  const handlesChat = (event: DragEvent) => event.dataTransfer.types.includes(CHAT_NAV_DRAG);

  return <TooltipScope><div className="chat-split-shell">
    <div className="sr-only" ref={setReplyAnnouncementRoot} />
    {showArena ? <div className="chat-arena-bar" role="region" aria-label="Split arena controls">
      {(arenaRun || leftLast?.metrics || rightLast?.metrics) ? <div className="chat-arena-telemetry">
        <span>Left: {formatArenaTelemetry(arenaRun?.left, leftLast?.metrics)}</span>
        <span className="chat-arena-telemetry-sep">vs</span>
        <span>Right: {formatArenaTelemetry(arenaRun?.right, rightLast?.metrics)}</span>
      </div> : null}
      <div className="chat-arena-right">
        <Button
          variant="ghost"
          className="ui-button--sm"
          onClick={() => {
            closeChatPane("secondary");
            setArenaMode(false);
            notify("Kept Left chat as winner.");
          }}
        >
          <Trophy size={13} aria-hidden="true" />
          Keep Left
        </Button>
        <Button
          variant="ghost"
          className="ui-button--sm"
          onClick={() => {
            closeChatPane("primary");
            setArenaMode(false);
            notify("Kept Right chat as winner.");
          }}
        >
          <Trophy size={13} aria-hidden="true" />
          Keep Right
        </Button>
      </div>
    </div> : null}
    {split && <div className="chat-pane-switcher">
      <SegmentedControl label="Chat panes" value={activePane} options={[
        { value: "primary", label: "Left chat" },
        { value: "secondary", label: "Right chat" },
      ]} onChange={studio.focusPane} />
    </div>}
    <div className={`chat-split-layout${split ? " is-split" : ""}`} ref={layout}
      style={{ "--chat-split-width": `${ratio}%` } as CSSProperties}
      onDragOver={(event) => {
        if (!handlesChat(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDropPane(destination(event));
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropPane(null);
      }}
      onDrop={(event) => {
        if (!handlesChat(event)) return;
        event.preventDefault();
        const id = event.dataTransfer.getData(CHAT_NAV_DRAG);
        setDropPane(null);
        if (studio.threads.some((thread) => thread.id === id)) select(id, destination(event));
      }}>
      <div id={primaryPaneId} className="chat-pane" data-chat-pane="primary" data-focused={activePane === "primary"}
        onPointerDownCapture={() => studio.focusPane("primary")} onFocusCapture={() => studio.focusPane("primary")}>
        <TextWorkspace {...props} active={active} thread={primaryThread} pane="primary" focused={active && activePane === "primary"} split={split}
          arenaActive={showArena} arenaRunning={Boolean(arenaRunning || arenaStarting)}
          arenaReplyId={arenaRun ? comparisonReplyId(arenaRun.id, "primary") : undefined}
          arenaReplyPhase={arenaRun?.left.phase}
          onToggleArena={split ? toggleArena : undefined}
          replyAnnouncementRoot={replyAnnouncementRoot} onOpenRunningChat={openRunningChat}
          onChooseChat={() => setPicker(split ? "primary" : "secondary")}
          onClosePane={() => closeChatPane("primary")} />
      </div>
      {secondaryThread && <>
        <ResizeHandle className="chat-split-divider" ref={divider} label="Resize chat panes" controls={primaryPaneId}
          orientation="vertical" value={studio.splitPercent} min={35} max={65} step={5} resetValue={50}
          measurePixelsPerUnit={() => (layout.current?.getBoundingClientRect().width ?? 0) / 100}
          formatValue={(size) => `${size}%`} onPreview={setDragSize} onCancel={() => setDragSize(null)}
          onCommit={(size) => { studio.resizePanes(size); setDragSize(null); }} />
        <div className="chat-pane" data-chat-pane="secondary" data-focused={activePane === "secondary"}
          onPointerDownCapture={() => studio.focusPane("secondary")} onFocusCapture={() => studio.focusPane("secondary")}>
          <TextWorkspace {...props} active={active} thread={secondaryThread} pane="secondary" focused={active && activePane === "secondary"} split
            arenaActive={showArena} arenaRunning={Boolean(arenaRunning || arenaStarting)}
            arenaReplyId={arenaRun ? comparisonReplyId(arenaRun.id, "secondary") : undefined}
            arenaReplyPhase={arenaRun?.right.phase}
            onToggleArena={toggleArena}
            replyAnnouncementRoot={replyAnnouncementRoot} onOpenRunningChat={openRunningChat}
            onChooseChat={() => setPicker("secondary")}
            onClosePane={() => closeChatPane("secondary")} />
        </div>
      </>}
      {dropPane && <div className="chat-drop-preview" data-pane={dropPane} aria-hidden="true" />}
    </div>
    {showArena && (
      <div className="chat-arena-composer-dock">
        <ComposerSurface
          variant="dock"
          onSubmit={(event) => {
            event.preventDefault();
            sendArenaBroadcast();
          }}
        >
          <ComposerEditor
            ref={arenaInput}
            aria-label="Arena broadcast prompt"
            aria-describedby={arenaSetup ? arenaSetupId : undefined}
            placeholder="Broadcast one prompt to both Left & Right models… (Enter to compare)"
            value={arenaDraft}
            rows={1}
            onChange={(event) => setArenaDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape" && arenaBusy && !arenaStarting && !event.repeat
                && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
                event.preventDefault();
                stopArenaBroadcast();
              } else if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                sendArenaBroadcast();
              }
            }}
          />
          <ComposerToolbar
            left={
              arenaSetup
                ? <span id={arenaSetupId} className="chat-arena-badge">{arenaSetup}</span>
                : <span className="chat-arena-badge">
                  <Broadcast size={13} aria-hidden="true" />
                  Broadcasting to {primaryThread.title} &amp; {secondaryThread?.title}
                </span>
            }
            right={
              <ComposerActionButton
                mode={arenaBusy ? "stop" : "submit"}
                loading={arenaStarting}
                disabled={arenaStarting || (!arenaBusy && (Boolean(arenaSetup) || !arenaDraft.trim()))}
                ariaLabel={arenaBusy ? "Stop arena run" : "Broadcast prompt to both panes"}
                tooltip={arenaBusy ? "Stop arena run" : "Broadcast to both panes · Enter"}
                onStop={stopArenaBroadcast}
              />
            }
          />
        </ComposerSurface>
      </div>
    )}
    {picker && <ThreadBrowser threads={pickerThreads} initialQuery="" onClose={() => setPicker(null)}
      onOpen={(id) => select(id, picker)} onNewChat={() => {
        studio.newThread(undefined, picker);
        focusComposer(picker);
      }} />}
  </div></TooltipScope>;
}
