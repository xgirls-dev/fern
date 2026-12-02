import { ArrowSquareOutIcon as OpenExternal } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { SparkleIcon as Sparkle } from "@phosphor-icons/react/dist/csr/Sparkle";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { Button, IconButton, Select } from "./ui/controls";
import "./QuickChatOverlay.css";

export function QuickChatOverlay() {
  const [draft, setDraft] = useState("");
  const [lastPrompt, setLastPrompt] = useState("");
  const [models, setModels] = useState<TextModel[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const [reply, setReply] = useState("");
  const [copiedReply, setCopiedReply] = useState(false);
  const [phase, setPhase] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const activeJobRef = useRef<{ jobId: string; threadId: string; unsub?: () => void } | null>(null);
  const runningRef = useRef(false);
  runningRef.current = running;
  const copiedTimerRef = useRef<number | null>(null);

  const refreshRuntime = useCallback(() => {
    setError(null);
    setRetrying(true);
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
        setSelectedModelId((current) =>
          current && installed.some((m) => m.id === current) ? current : preferred,
        );
      })
      .catch(() => {
        setError("Waiting for Fern’s local runtime. Retry once Fern finishes starting.");
      })
      .finally(() => {
        setRetrying(false);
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
      activeJobRef.current = null;
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, [refreshRuntime]);

  const stop = useCallback(() => {
    const active = activeJobRef.current;
    if (!active || stopping) return;
    setStopping(true);
    void stopTextGeneration(active.jobId, active.threadId).catch(() => {
      setStopping(false);
    });
  }, [stopping]);

  const hideOverlay = useCallback(() => {
    void window.studio.hideQuickChat?.();
  }, []);

  const openModelsInMain = useCallback(() => {
    void window.studio.openQuickChatInMain?.({ openModels: true });
  }, []);

  const openInMain = useCallback(() => {
    if (runningRef.current) {
      stop();
    }
    if (activeJobRef.current) {
      activeJobRef.current.unsub?.();
      activeJobRef.current = null;
      setRunning(false);
      setStopping(false);
      setPhase(null);
    }
    const trimmedPrompt = lastPrompt.trim();
    const trimmedReply = reply.trim();
    const trimmedDraft = draft.trim();
    if (trimmedPrompt && trimmedReply) {
      void window.studio.openQuickChatInMain?.({
        prompt: trimmedPrompt,
        reply: trimmedReply,
        modelId: selectedModelId || undefined,
        draft: trimmedDraft || undefined,
      });
      setLastPrompt("");
      setReply("");
      setDraft("");
      return;
    }
    void window.studio.openQuickChatInMain?.(
      trimmedDraft || trimmedPrompt
        ? { draft: trimmedDraft || trimmedPrompt, modelId: selectedModelId || undefined }
        : undefined,
    );
  }, [draft, lastPrompt, reply, selectedModelId, stop]);

  const copyReply = useCallback(() => {
    const text = reply.trim();
    if (!text) return;
    const finish = () => {
      setCopiedReply(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopiedReply(false), 1600);
    };
    void window.studio.copyText(text).then(finish).catch(() => {
      void navigator.clipboard?.writeText(text).then(finish).catch(() => {});
    });
  }, [reply]);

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
            setStopping(false);
            setPhase(null);
            if (job.status === "failed" && job.error) setError(job.error);
            unsub();
            activeJobRef.current = null;
          }
        },
        () => {
          setRunning(false);
          setStopping(false);
          setPhase(null);
          setError("Connection to Fern’s local runtime was interrupted.");
        },
      );
      activeJobRef.current = { jobId, threadId, unsub };
    } catch (err) {
      setRunning(false);
      setStopping(false);
      setPhase(null);
      setError(err instanceof Error ? err.message : "Could not run Quick-Chat.");
    }
  }, [draft, running, selectedModelId]);

  const activeModel = models.find((m) => m.id === selectedModelId);
  const modelOptions = useMemo(
    () => models.map((m) => ({ value: m.id, label: m.name })),
    [models],
  );

  return (
    <div className="quick-chat-shell">
      <header className="quick-chat-header">
        <div className="quick-chat-brand">
          <Sparkle size={14} aria-hidden="true" />
          <span>Fern Quick-Chat</span>
          {models.length > 1 ? (
            <Select
              aria-label="Quick-Chat model"
              className="quick-chat-model-select"
              value={selectedModelId || null}
              options={modelOptions}
              disabled={running}
              onChange={(value) => setSelectedModelId(value)}
            />
          ) : activeModel ? (
            <span className="quick-chat-model">{activeModel.name}</span>
          ) : null}
        </div>
        <div className="quick-chat-header-actions">
          {reply.trim() ? (
            <Button variant="ghost" className="ui-button--sm" onClick={copyReply} aria-label="Copy reply">
              {copiedReply ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              {copiedReply ? "Copied" : "Copy"}
            </Button>
          ) : null}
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
            <div className="quick-chat-error-actions">
              {models.length === 0 ? (
                <Button variant="primary" className="ui-button--sm" onClick={openModelsInMain}>
                  Open Models
                </Button>
              ) : null}
              <Button variant="ghost" className="ui-button--sm" loading={retrying} onClick={() => void refreshRuntime()}>
                {retrying ? "Retrying…" : "Retry"}
              </Button>
            </div>
          </div>
        ) : null}
        {reply ? (
          <div className="quick-chat-answer">
            <TextMarkdown content={reply} streaming={running} allowArtifacts={false} />
          </div>
        ) : !retrying && !error && models.length === 0 ? (
          <div className="quick-chat-placeholder quick-chat-placeholder--empty">
            <span>No local text model is installed yet.</span>
            <Button variant="primary" className="ui-button--sm" onClick={openModelsInMain}>
              Open Models in Fern
            </Button>
          </div>
        ) : (
          <div className="quick-chat-placeholder">
            {phase ? phase : `Ask anything locally. Press Enter to send, ${window.studio.platform === "darwin" ? "Cmd+O" : "Ctrl+O"} to continue in Fern, or Esc to dismiss.`}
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
            left={<span className="quick-chat-hint">Enter to send · {window.studio.platform === "darwin" ? "Cmd+O" : "Ctrl+O"} open in Fern · Esc close</span>}
            right={
              <ComposerActionButton
                mode={running ? "stop" : "submit"}
                loading={running && stopping}
                disabled={running ? stopping : !draft.trim()}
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
