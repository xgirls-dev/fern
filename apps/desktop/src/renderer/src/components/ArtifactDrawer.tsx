import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { DownloadSimpleIcon as Download } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { MagnifyingGlassMinusIcon as ZoomOut } from "@phosphor-icons/react/dist/csr/MagnifyingGlassMinus";
import { MagnifyingGlassPlusIcon as ZoomIn } from "@phosphor-icons/react/dist/csr/MagnifyingGlassPlus";
import { TerminalWindowIcon as Terminal } from "@phosphor-icons/react/dist/csr/TerminalWindow";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { useCallback, useEffect, useRef, useState } from "react";
import { useClipboardCopy } from "../hooks/useClipboardCopy";
import { IconButton, SegmentedControl } from "./ui/controls";
import "./ArtifactDrawer.css";

export interface ChatArtifact {
  language: "html" | "htm" | "svg" | "javascript" | "js";
  source: string;
}

interface ConsoleEntry {
  level: "log" | "warn" | "error";
  text: string;
}

export function ArtifactDrawer({
  artifact,
  onClose,
}: {
  artifact: ChatArtifact;
  onClose: () => void;
}) {
  const [view, setView] = useState<"preview" | "source">("preview");
  const [zoom, setZoom] = useState(100);
  const [logs, setLogs] = useState<ConsoleEntry[]>([]);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const { copied, copy } = useClipboardCopy(artifact.source, "Could not copy artifact source.");

  const mode =
    artifact.language === "svg"
      ? "svg"
      : artifact.language === "js" || artifact.language === "javascript"
        ? "js"
        : "html";

  const frameKey = `${artifact.language}:${artifact.source.length}:${artifact.source.slice(0, 64)}`;

  useEffect(() => {
    setLogs([]);
    setZoom(100);
    setFrameReady(false);
    setConsoleOpen(mode === "js");
  }, [artifact.source, mode]);

  const postToSandbox = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const dark = document.documentElement.dataset.theme === "dark";
    win.postMessage(
      {
        __fernArtifactRender: true,
        mode,
        source: artifact.source,
        dark,
        zoom,
      },
      "*",
    );
  }, [artifact.source, mode, zoom]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as {
        __fernArtifactReady?: boolean;
        __fernArtifactEscape?: boolean;
        __fernArtifactLog?: boolean;
        level?: string;
        text?: string;
      } | null;
      if (!data) return;
      if (data.__fernArtifactEscape) {
        onClose();
        return;
      }
      if (data.__fernArtifactReady) {
        setFrameReady(true);
        postToSandbox();
        return;
      }
      if (data.__fernArtifactLog && typeof data.text === "string") {
        const level = data.level === "error" || data.level === "warn" ? data.level : "log";
        setLogs((prev) => [...prev.slice(-49), { level, text: data.text! }]);
        if (level === "error") setConsoleOpen(true);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onClose, postToSandbox]);

  useEffect(() => {
    if (view === "preview" && frameReady) {
      postToSandbox();
    }
  }, [frameReady, postToSandbox, view]);

  useEffect(() => {
    if (view !== "preview") return;
    const observer = new MutationObserver(() => {
      if (frameReady) postToSandbox();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, [frameReady, postToSandbox, view]);

  const badgeLabel =
    artifact.language === "svg"
      ? "SVG"
      : artifact.language === "js" || artifact.language === "javascript"
        ? "JS"
        : "HTML";

  const downloadFile = () => {
    const extMap: Record<ChatArtifact["language"], string> = {
      svg: "svg",
      html: "html",
      htm: "html",
      js: "js",
      javascript: "js",
    };
    const ext = extMap[artifact.language] ?? "txt";
    const mime = artifact.language === "svg" ? "image/svg+xml" : ext === "html" ? "text/html" : "text/plain";
    const blob = new Blob([artifact.source], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `fern-artifact.${ext}`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector('[aria-modal="true"]')) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <aside
      className="artifact-drawer"
      tabIndex={-1}
      aria-label="Interactive artifact canvas"
    >
      <div className="artifact-drawer-header">
        <div className="artifact-drawer-title">
          <span className="artifact-drawer-badge">{badgeLabel}</span>
          <SegmentedControl
            label="Artifact view mode"
            value={view}
            options={[
              { value: "preview", label: "Preview" },
              { value: "source", label: "Source" },
            ]}
            onChange={(next) => {
              if (next === "preview") setFrameReady(false);
              setView(next);
            }}
          />
        </div>
        <div className="artifact-drawer-actions">
          {artifact.language === "svg" && view === "preview" ? (
            <div className="artifact-zoom-controls">
              <IconButton aria-label="Zoom out" onClick={() => setZoom((z) => Math.max(50, z - 25))}>
                <ZoomOut size={14} aria-hidden="true" />
              </IconButton>
              <span className="artifact-zoom-value">{zoom}%</span>
              <IconButton aria-label="Zoom in" onClick={() => setZoom((z) => Math.min(250, z + 25))}>
                <ZoomIn size={14} aria-hidden="true" />
              </IconButton>
            </div>
          ) : null}
          {artifact.language !== "svg" ? (
            <IconButton
              aria-label="Toggle artifact console"
              aria-pressed={consoleOpen}
              onClick={() => setConsoleOpen((v) => !v)}
            >
              <Terminal size={14} aria-hidden="true" />
            </IconButton>
          ) : null}
          <IconButton aria-label={copied ? "Artifact copied" : "Copy artifact source"} onClick={() => void copy(artifact.source)}>
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          </IconButton>
          <IconButton aria-label="Download artifact" onClick={downloadFile}>
            <Download size={14} aria-hidden="true" />
          </IconButton>
          <IconButton aria-label="Close artifact preview" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </IconButton>
        </div>
      </div>
      <div className="artifact-drawer-body">
        {view === "preview" ? (
          <iframe
            key={frameKey}
            ref={iframeRef}
            className="artifact-drawer-iframe"
            title="Interactive artifact preview"
            sandbox="allow-scripts"
            src="./artifact-sandbox.html"
            onLoad={() => {
              setFrameReady(true);
              postToSandbox();
            }}
          />
        ) : (
          <pre className="artifact-drawer-source">{artifact.source}</pre>
        )}
        {consoleOpen && artifact.language !== "svg" ? (
          <div className="artifact-console" role="region" aria-label="Artifact console output">
            <div className="artifact-console-header">
              <span>Console ({logs.length})</span>
              {logs.length > 0 ? (
                <button type="button" className="artifact-console-clear" onClick={() => setLogs([])}>
                  Clear
                </button>
              ) : null}
            </div>
            <div className="artifact-console-list">
              {logs.length === 0 ? (
                <div className="artifact-console-empty">No console output yet.</div>
              ) : (
                logs.map((entry, idx) => (
                  <div key={idx} className={`artifact-console-line artifact-console-line--${entry.level}`}>
                    <span className="artifact-console-level">{entry.level}</span>
                    <span>{entry.text}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}
      </div>
    </aside>
  );
}
