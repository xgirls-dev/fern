import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { FolderIcon as Folder } from "@phosphor-icons/react/dist/csr/Folder";
import { PlugIcon as Plug } from "@phosphor-icons/react/dist/csr/Plug";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import type { ChatFolder } from "../lib/chatFolders";
import type { McpServerSummary } from "../lib/api";
import type { TextModel } from "../lib/textThreads";
import { Button, IconButton, Input, Select, Textarea } from "./ui/controls";
import "./ShortcutSheet.css";

interface ProjectSettingsDialogProps {
  folder: ChatFolder;
  models: readonly TextModel[];
  mcpServers: readonly McpServerSummary[];
  onSave: (patch: {
    systemPrompt?: string;
    defaultModelId?: string;
    workspacePath?: string;
    mcpServerNames?: string[];
  }) => void;
  onClose: () => void;
}

export function ProjectSettingsDialog({
  folder,
  models,
  mcpServers,
  onSave,
  onClose,
}: ProjectSettingsDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [systemPrompt, setSystemPrompt] = useState(folder.systemPrompt ?? "");
  const [defaultModelId, setDefaultModelId] = useState(folder.defaultModelId ?? "");
  const [workspacePath, setWorkspacePath] = useState(folder.workspacePath ?? "");
  const [selectedMcp, setSelectedMcp] = useState<string[]>(folder.mcpServerNames ?? []);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusableSelector =
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const firstField = dialogRef.current?.querySelector<HTMLElement>(focusableSelector);
    firstField?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (document.querySelector(".ui-popup, [data-popup-open]")) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        const nodes = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(focusableSelector));
        if (!nodes.length) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      previousFocus?.focus?.();
    };
  }, [onClose]);

  const installedModels = models.filter((m) => m.installed);
  const enabledMcp = mcpServers.filter((srv) => srv.enabled);

  const toggleMcp = (name: string) =>
    setSelectedMcp((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]));

  return createPortal(
    <div
      className="shortcut-sheet-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="shortcut-sheet project-settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-settings-title"
      >
        <div className="shortcut-sheet-header">
          <div>
            <h2 id="project-settings-title" className="project-settings-title">
              <Folder size={16} aria-hidden="true" />
              Project: {folder.name}
            </h2>
            <p className="shortcut-sheet-subtitle">
              Threads inside this project inherit its instructions, default model, and MCP tools automatically.
            </p>
          </div>
          <IconButton aria-label="Close project settings" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </IconButton>
        </div>

        <div className="text-settings-grid">
          <div className="field">
            <label htmlFor="project-system-prompt">Project system prompt</label>
            <Textarea
              id="project-system-prompt"
              rows={4}
              maxLength={10_000}
              placeholder="Shared instructions prepended to every thread in this project…"
              value={systemPrompt}
              onChange={(event) => setSystemPrompt(event.currentTarget.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="project-default-model">Default model for new threads</label>
            <Select
              aria-label="Project default model"
              value={defaultModelId}
              options={[
                { value: "", label: "Use global default model" },
                ...installedModels.map((m) => ({ value: m.id, label: m.name })),
              ]}
              onChange={setDefaultModelId}
            />
          </div>

          <div className="field">
            <label htmlFor="project-workspace-path">Local workspace path (optional)</label>
            <Input
              id="project-workspace-path"
              placeholder={window.studio.platform === "win32" ? "e.g. C:\\Users\\dev\\my-project" : "e.g. ~/projects/my-project"}
              value={workspacePath}
              onChange={(event) => setWorkspacePath(event.currentTarget.value)}
            />
          </div>

          <div className="field">
            <label>Default MCP servers</label>
            {enabledMcp.length > 0 ? (
              <div className="ui-composer-quick-chips">
                {enabledMcp.map((srv) => {
                  const active = selectedMcp.includes(srv.name);
                  return (
                    <button
                      key={srv.name}
                      type="button"
                      className="ui-composer-quick-chip"
                      aria-pressed={active}
                      data-applied={active || undefined}
                      onClick={() => toggleMcp(srv.name)}
                    >
                      {active ? <Check size={12} weight="bold" aria-hidden="true" /> : <Plug size={12} aria-hidden="true" />}
                      <span>{srv.name}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="shortcut-sheet-subtitle">No enabled MCP servers configured in Developer yet.</p>
            )}
          </div>

          <div className="project-settings-actions">
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                onSave({
                  systemPrompt: systemPrompt.trim() || undefined,
                  defaultModelId: defaultModelId || undefined,
                  workspacePath: workspacePath.trim() || undefined,
                  mcpServerNames: selectedMcp.length ? selectedMcp : undefined,
                });
                onClose();
              }}
            >
              Save project
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
