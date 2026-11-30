import { type ReactNode, useEffect, useState } from "react";
import { CubeIcon as Box } from "@phosphor-icons/react/dist/csr/Cube";
import { HardDriveIcon as HardDrive } from "@phosphor-icons/react/dist/csr/HardDrive";
import { SlidersHorizontalIcon as Settings2 } from "@phosphor-icons/react/dist/csr/SlidersHorizontal";
import { TerminalWindowIcon as Terminal } from "@phosphor-icons/react/dist/csr/TerminalWindow";
import { NavigationButton } from "./ui/controls";
import { prefetchRoute, type PrefetchableRoute } from "../lib/routePrefetch";
import "./SettingsView.css";

export type SettingsTab = "general" | "models" | "developer" | "storage";

const TAB_PREFETCH: Record<SettingsTab, PrefetchableRoute> = {
  general: "preferences",
  models: "models",
  developer: "developer",
  storage: "storage",
};

interface SettingsViewProps {
  active: boolean;
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  deckLoadedCount: number;
  developerServerRunning: boolean;
  renderGeneral: (tabActive: boolean) => ReactNode;
  renderModels: (tabActive: boolean) => ReactNode;
  renderDeveloper: (tabActive: boolean) => ReactNode;
  renderStorage: (tabActive: boolean) => ReactNode;
}

const SETTINGS_NAV: Array<{
  id: SettingsTab;
  label: string;
  description: string;
}> = [
  { id: "general", label: "General", description: "Appearance, compute & shortcuts" },
  { id: "models", label: "Models", description: "Library, GPU slots & Hub" },
  { id: "developer", label: "Developer & MCP", description: "Local API server & tools" },
  { id: "storage", label: "Local data", description: "Backups, cache & disk" },
];

export function SettingsView({
  active,
  tab,
  onTabChange,
  deckLoadedCount,
  developerServerRunning,
  renderGeneral,
  renderModels,
  renderDeveloper,
  renderStorage,
}: SettingsViewProps) {
  const [visited, setVisited] = useState<Set<SettingsTab>>(() => new Set([tab]));

  useEffect(() => {
    setVisited((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  }, [tab]);

  const isMounted = (id: SettingsTab) => tab === id || visited.has(id);

  const renderIcon = (id: SettingsTab, selected: boolean) => {
    const weight = selected ? "fill" : "regular";
    switch (id) {
      case "general":
        return <Settings2 size={15} weight={weight} aria-hidden="true" />;
      case "models":
        return <Box size={15} weight={weight} aria-hidden="true" />;
      case "developer":
        return <Terminal size={15} weight={weight} aria-hidden="true" />;
      case "storage":
        return <HardDrive size={15} weight={weight} aria-hidden="true" />;
    }
  };

  return (
    <section
      className="settings-hub"
      hidden={!active}
      aria-label="Settings"
    >
      <aside className="settings-rail" aria-label="Settings navigation">
        <div className="settings-rail-header">
          <h2>Settings</h2>
        </div>
        <nav className="settings-rail-nav" aria-label="Settings sections">
          {SETTINGS_NAV.map((item) => {
            const selected = tab === item.id;
            return (
              <NavigationButton
                key={item.id}
                className="settings-rail-button"
                selected={selected}
                aria-current={selected ? "page" : undefined}
                onPointerEnter={() => prefetchRoute(TAB_PREFETCH[item.id])}
                onFocus={() => prefetchRoute(TAB_PREFETCH[item.id])}
                onClick={() => onTabChange(item.id)}
              >
                {renderIcon(item.id, selected)}
                <span className="settings-rail-label">{item.label}</span>
                {item.id === "models" && deckLoadedCount > 0 ? (
                  <span className="ui-mono-badge settings-rail-badge" aria-label={`${deckLoadedCount} of 2 model slots loaded`}>
                    {deckLoadedCount}/2
                  </span>
                ) : null}
                {item.id === "developer" && developerServerRunning ? (
                  <span className="sidebar-live-dot" aria-label="Local API server running" />
                ) : null}
              </NavigationButton>
            );
          })}
        </nav>
      </aside>

      <div className="settings-pane">
        {isMounted("general") ? (
          <div className="settings-tab-panel" hidden={tab !== "general"} aria-hidden={tab !== "general" || undefined}>
            {renderGeneral(active && tab === "general")}
          </div>
        ) : null}
        {isMounted("models") ? (
          <div className="settings-tab-panel" hidden={tab !== "models"} aria-hidden={tab !== "models" || undefined}>
            {renderModels(active && tab === "models")}
          </div>
        ) : null}
        {isMounted("developer") ? (
          <div className="settings-tab-panel" hidden={tab !== "developer"} aria-hidden={tab !== "developer" || undefined}>
            {renderDeveloper(active && tab === "developer")}
          </div>
        ) : null}
        {isMounted("storage") ? (
          <div className="settings-tab-panel" hidden={tab !== "storage"} aria-hidden={tab !== "storage" || undefined}>
            {renderStorage(active && tab === "storage")}
          </div>
        ) : null}
      </div>
    </section>
  );
}
