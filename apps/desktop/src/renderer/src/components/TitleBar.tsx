import { memo, useEffect, useState, type MouseEvent, type RefObject } from "react";
import { SidebarSimpleIcon as PanelLeft } from "@phosphor-icons/react/dist/csr/SidebarSimple";
import { MagnifyingGlassIcon as Search } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { ListIcon as Menu } from "@phosphor-icons/react/dist/csr/List";
import { MinusIcon as Minus } from "@phosphor-icons/react/dist/csr/Minus";
import { MoonIcon as Moon } from "@phosphor-icons/react/dist/csr/Moon";
import { SquareIcon as Square } from "@phosphor-icons/react/dist/csr/Square";
import { SunIcon as Sun } from "@phosphor-icons/react/dist/csr/Sun";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { Button } from "./ui/controls";
import { Tooltip, TooltipIconButton, TooltipScope } from "./ui/Tooltip";
import { shortcutLabel, shortcuts } from "../lib/workspaceNavigation";

interface TitleBarProps {
  sidebarCollapsed: boolean;
  sidebarToggleRef: RefObject<HTMLButtonElement | null>;
  onToggleSidebar: () => void;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onOpenCommands: () => void;
  runtimePill?: {
    label: string;
    detail?: string;
    state: "ready" | "busy";
    onClick: () => void;
  };
  serverPill?: {
    port: number;
    onClick: () => void;
  };
}

const useNativeWindowControls =
  window.studio.platform === "win32" || window.studio.platform === "darwin";

export const TitleBar = memo(function TitleBar({
  sidebarCollapsed,
  sidebarToggleRef,
  onToggleSidebar,
  theme,
  onToggleTheme,
  onOpenCommands,
  runtimePill,
  serverPill,
}: TitleBarProps) {
  const commandShortcut = shortcutLabel(shortcuts.commands);
  const [maximized, setMaximized] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!useNativeWindowControls) return window.studio.onWindowMaximizedChanged(setMaximized);
  }, []);
  const resizeLabel = maximized ? "Restore window" : "Maximize";
  const openApplicationMenu = async (event: MouseEvent<HTMLButtonElement>) => {
    const { left, bottom } = event.currentTarget.getBoundingClientRect();
    setMenuOpen(true);
    try {
      await window.studio.openApplicationMenu?.(left, bottom);
    } finally {
      setMenuOpen(false);
    }
  };
  return (
    <TooltipScope><header
      className={`titlebar${useNativeWindowControls ? " titlebar--native-controls" : ""}`}
    >
      <TooltipIconButton
        ref={sidebarToggleRef}
        className="titlebar-sidebar-toggle"
        onClick={onToggleSidebar}
        aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
        aria-expanded={!sidebarCollapsed}
        aria-controls="studio-sidebar"
        tooltip={`Toggle sidebar · ${shortcutLabel(shortcuts.sidebar)}`}
        tooltipSide="bottom"
      >
        <PanelLeft size={16} aria-hidden="true" />
      </TooltipIconButton>

      {runtimePill ? (
        <Tooltip
          content={runtimePill.detail ? `${runtimePill.label} · ${runtimePill.detail}` : runtimePill.label}
          side="bottom"
        >
          <button
            type="button"
            className={`titlebar-runtime-pill titlebar-runtime-pill--${runtimePill.state}`}
            onClick={runtimePill.onClick}
            aria-label={`Loaded model: ${runtimePill.label}${runtimePill.detail ? `, ${runtimePill.detail}` : ""}`}
          >
            <span className="titlebar-runtime-dot" aria-hidden="true" />
            <span className="titlebar-runtime-name">{runtimePill.label}</span>
            {runtimePill.detail ? <span className="titlebar-runtime-detail">{runtimePill.detail}</span> : null}
          </button>
        </Tooltip>
      ) : null}

      {serverPill ? (
        <Tooltip content={`Local AI API listening on port ${serverPill.port}`} side="bottom">
          <button
            type="button"
            className="titlebar-runtime-pill titlebar-runtime-pill--ready"
            onClick={serverPill.onClick}
            aria-label={`Local API server running on port ${serverPill.port}`}
          >
            <span className="titlebar-runtime-dot" aria-hidden="true" />
            <span className="titlebar-runtime-name">API</span>
            <span className="titlebar-runtime-detail">:{serverPill.port}</span>
          </button>
        </Tooltip>
      ) : null}

      <div className="titlebar-actions">
        <Tooltip content={`Open command palette · ${commandShortcut}`} side="bottom"><Button
          variant="ghost"
          className="titlebar-command-button"
          onClick={onOpenCommands}
          aria-label={`Commands ${commandShortcut}`}
        >
          <Search size={14} aria-hidden="true" />
          <span>Commands</span>{" "}
          <span className="titlebar-command-shortcut" aria-hidden="true">{commandShortcut}</span>
        </Button></Tooltip>
        <TooltipIconButton
          onClick={onToggleTheme}
          tooltip={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          tooltipSide="bottom"
          aria-label="Toggle theme"
        >
          {theme === "dark" ? (
            <Sun size={14} aria-hidden="true" />
          ) : (
            <Moon size={14} aria-hidden="true" />
          )}
        </TooltipIconButton>
        {window.studio.openApplicationMenu && (
          <TooltipIconButton aria-label="Application menu" aria-haspopup="menu" aria-expanded={menuOpen}
            tooltip="Application menu" tooltipSide="bottom" onClick={openApplicationMenu}>
            <Menu size={16} aria-hidden="true" />
          </TooltipIconButton>
        )}

        {!useNativeWindowControls ? (
          <div className="titlebar-window-controls">
            <Tooltip content="Minimize" side="bottom"><button
              type="button"
              onClick={() => void window.studio.minimizeWindow()}
              aria-label="Minimize"
            >
              <Minus size={14} aria-hidden="true" />
            </button></Tooltip>
            <Tooltip content={resizeLabel} side="bottom"><button
              type="button"
              onClick={() => void window.studio.toggleMaximizeWindow()}
              aria-label={resizeLabel}
            >
              {maximized ? <Copy size={14} aria-hidden="true" /> : <Square size={14} aria-hidden="true" />}
            </button></Tooltip>
            <Tooltip content="Close window" side="bottom"><button
              type="button"
              className="close"
              onClick={() => void window.studio.closeWindow()}
              aria-label="Close"
            >
              <X size={14} aria-hidden="true" />
            </button></Tooltip>
          </div>
        ) : null}
      </div>
    </header></TooltipScope>
  );
});

