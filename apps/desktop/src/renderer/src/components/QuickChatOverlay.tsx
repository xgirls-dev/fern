import { ArrowSquareOutIcon as OpenExternal } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { SparkleIcon as Sparkle } from "@phosphor-icons/react/dist/csr/Sparkle";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchTextStatus,
  setApiBaseUrl,
  startTextGeneration,
  stopTextGeneration,
  subscribeToTextJob,
} from "../lib/api";
import type { TextJob, TextModel, TextRuntimeStatus } from "../lib/textThreads";
import { TextMarkdown } from "./TextMarkdown";
import {
  ComposerActionButton,
  ComposerEditor,
  ComposerSurface,
  ComposerToolbar,
} from "./ui/Composer";
import { Button, IconButton } from "./ui/controls";
import "./QuickChatOverlay.css";

export function QuickChatOverlay() {
  const [draft, setDraft] = useState("");
  const [lastPrompt, setLastPrompt] = useState("");
  const [models, setModels] = useState<TextModel[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const [reply, setReply] = useState("");
  const [phase, setPhase] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const activeJobRef = useRef<{ jobId: string; threadId: string; unsub?: () => void } | null>(null);
  const runningRef = useRef(false);
  runningRef.current = running;

  const refreshRuntime = useCallback(() => {
    setError(null);
    return window.studio
      .getApiBaseUrl()
      .then((url) => {
        if (typeof url === "string" && url) setApiBaseUrl(url);
        return fetchTextStatus();
      })
      .then((status: TextRuntimeStatus) => {
        const installed = Array.isArray(status?.models) ? status.models.filter((m: TextModel) => m.installed) : [];
        setModels(installed);
        const preferred = status?.residentModel?.modelId || installed[0]?.id || "";
        setSelectedModelId(preferred);
      })
      .catch(() => {
        setError("Waiting for Fern’s local runtime. Retry once Fern finishes starting.");
      });
  }, []);

  useEffect(() => {
    const applySafeTheme = (value: unknown) => {
      if (value === "dark" || value === "light") {
        document.documentElement.dataset.theme = value;
      }
    };
    if (document.documentElement.dataset.theme !== "dark" && document.documentElement.dataset.theme !== "light") {
      applySafeTheme(window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    }
    void window.studio.getTheme?.().then(applySafeTheme).catch(() => {});
    const unsubTheme = window.studio.onThemeChanged?.((theme) => applySafeTheme(theme));
    void refreshRuntime();

    const handleWindowFocus = () => {
      requestAnimationFrame(() => inputRef.current?.focus());
      if (!runningRef.current) {
        void refreshRuntime();
      }
    };
    requestAnimationFrame(() => inputRef.current?.focus());
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      if (typeof unsubTheme === "function") unsubTheme();
      window.removeEventListener("focus", handleWindowFocus);
      activeJobRef.current?.unsub?.();
    };
  }, [refreshRuntime]);

  const stop = useCallback(() => {
    const active = activeJobRef.current;
    if (!active) return;
    void stopTextGeneration(active.jobId, active.threadId);
  }, []);

  const hideOverlay = useCallback(() => {
    void window.studio.hideQuickChat?.();
  }, []);

  const openInMain = useCallback(() => {
    const handoff =
      draft.trim() ||
      (lastPrompt && reply.trim() ? `${lastPrompt}\n\n---\n${reply.trim()}` : lastPrompt) ||
      undefined;
    void window.studio.openQuickChatInMain?.(handoff);
  }, [draft, lastPrompt, reply]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (runningRef.current) {
          stop();
        } else {
          hideOverlay();
        }
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "o") {
        event.preventDefault();
        openInMain();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hideOverlay, openInMain, stop]);

  const send = useCallback(async () => {
    const prompt = draft.trim();
    if (!prompt || running) return;
    if (!selectedModelId) {
      setError("Install or select a local text model in Fern first.");
      return;
    }
    setLastPrompt(prompt);
    setDraft("");
    setError(null);
    setReply("");
    setPhase("Thinking…");
    setRunning(true);
    const requestId = crypto.randomUUID();
    const threadId = `text-thread-quick-${requestId.slice(0, 8)}`;
    try {
      const accepted = await startTextGeneration({
        requestId,
        threadId,
        modelId: selectedModelId,
        device: "AUTO",
        messages: [{ role: "user", content: prompt }],
        systemPrompt: "Be concise, clear, and direct.",
        temperature: 0.7,
        topP: 0.9,
        maxNewTokens: 1024,
        seed: Math.floor(Math.random() * 2_147_483_647),
      });
      const jobId = ("textJob" in accepted ? accepted.textJob?.id : accepted.job?.job?.id) ?? requestId;
      const unsub = subscribeToTextJob(
        threadId,
        jobId,
        (job: TextJob) => {
          if (job.partialText) setReply(job.partialText);
          if (job.phase) setPhase(job.phase);
          if (job.status === "complete" || job.status === "failed" || job.status === "stopped") {
            setRunning(false);
            setPhase(null);
            if (job.status === "failed" && job.error) setError(job.error);
            unsub();
            activeJobRef.current = null;
          }
        },
        () => {
          setRunning(false);
          setPhase(null);
        },
      );
      activeJobRef.current = { jobId, threadId, unsub };
    } catch (err) {
      setRunning(false);
      setPhase(null);
      setError(err instanceof Error ? err.message : "Could not run Quick-Chat.");
    }
  }, [draft, running, selectedModelId]);

  const activeModel = models.find((m) => m.id === selectedModelId);

  return (
    <div className="quick-chat-shell">
      <header className="quick-chat-header">
        <div className="quick-chat-brand">
          <Sparkle size={14} aria-hidden="true" />
          <span>Fern Quick-Chat</span>
          {activeModel ? <span className="quick-chat-model">{activeModel.name}</span> : null}
        </div>
        <div className="quick-chat-header-actions">
          <Button variant="ghost" className="ui-button--sm" onClick={openInMain}>
            <OpenExternal size={13} aria-hidden="true" />
            Open in Fern
          </Button>
          <IconButton aria-label="Hide Quick-Chat" onClick={hideOverlay}>
            <X size={15} aria-hidden="true" />
          </IconButton>
        </div>
      </header>

      <div className="quick-chat-body">
        {error ? (
          <div className="quick-chat-error" role="alert">
            <span>{error}</span>
            <Button variant="ghost" className="ui-button--sm" onClick={() => void refreshRuntime()}>
              Retry
            </Button>
          </div>
        ) : null}
        {reply ? (
          <div className="quick-chat-answer">
            <TextMarkdown content={reply} streaming={running} />
          </div>
        ) : (
          <div className="quick-chat-placeholder">
            {phase ? phase : "Ask anything locally. Press Enter to send, Ctrl+O to continue in Fern, or Esc to dismiss."}
          </div>
        )}
      </div>

      <footer className="quick-chat-footer">
        <ComposerSurface
          variant="embedded"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <ComposerEditor
            ref={inputRef}
            aria-label="Quick-Chat prompt"
            placeholder="Ask Fern locally…"
            value={draft}
            rows={1}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <ComposerToolbar
            left={<span className="quick-chat-hint">Enter to send · Ctrl+O open in Fern · Esc close</span>}
            right={
              <ComposerActionButton
                mode={running ? "stop" : "submit"}
                disabled={running ? false : !draft.trim()}
                ariaLabel={running ? "Stop reply" : "Send quick prompt"}
                tooltip={running ? "Stop · Esc" : "Send · Enter"}
                onStop={stop}
              />
            }
          />
        </ComposerSurface>
      </footer>
    </div>
  );
}
