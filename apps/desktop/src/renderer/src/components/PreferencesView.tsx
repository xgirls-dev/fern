import { useEffect, useRef, useState } from "react";
import { ArrowsClockwiseIcon as RefreshCw } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CommandIcon as Command } from "@phosphor-icons/react/dist/csr/Command";
import { CpuIcon as Cpu } from "@phosphor-icons/react/dist/csr/Cpu";
import { MoonIcon as Moon } from "@phosphor-icons/react/dist/csr/Moon";
import { SidebarSimpleIcon as PanelLeft } from "@phosphor-icons/react/dist/csr/SidebarSimple";
import { SparkleIcon as Sparkle } from "@phosphor-icons/react/dist/csr/Sparkle";
import { SunIcon as Sun } from "@phosphor-icons/react/dist/csr/Sun";
import type { AppUpdateState } from "../../../preload/types";
import { fetchSttStatus, installLocalWhisper, type SttRuntimeStatus } from "../lib/api";
import type { ModelStatus } from "../lib/types";
import type { ComputePreference } from "../hooks/useComputePreference";
import type { UiFontPreference } from "../hooks/useFontPreference";
import { metalChatDeviceLabel, resolveTextModel, textModelReadiness, type TextRuntimeStatus, type TextThread } from "../lib/textThreads";
import { Button, ChoiceCard, PageHeader, Select, ToggleRow } from "./ui/controls";
import { chatModelShortcut, chatUndoShortcut, shortcutLabel, shortcuts } from "../lib/workspaceNavigation";

interface PreferencesViewProps {
  active: boolean;
  computeFocusRequest: number;
  onReturnFromCompute?: () => void;
  returnFromComputeLabel?: string;
  theme: "light" | "dark";
  uiFont: UiFontPreference;
  onUiFontChange: (font: UiFontPreference) => void;
  sidebarCollapsed: boolean;
  compactLayout: boolean;
  modelStatus: ModelStatus | null;
  chatRuntime: { status: TextRuntimeStatus; thread: TextThread; loaded: boolean; error: string | null };
  onRefreshChatModels: () => Promise<void>;
  onOpenTextModels: () => void;
  computeDevice: ComputePreference;
  onComputeDeviceChange: (device: ComputePreference) => void;
  onToggleTheme: () => void;
  onToggleSidebar: () => void;
}

function deviceLabel(device: string | undefined): string {
  switch (device) {
    case "INTEL_GPU":
      return "Intel GPU";
    case "APPLE_GPU":
      return "Apple GPU";
    case "NVIDIA_GPU":
      return "NVIDIA GPU";
    case "CPU":
      return "CPU";
    default:
      return "Available GPU";
  }
}

function adapterState(
  adapter: NonNullable<ModelStatus["adapters"]>[number],
): string {
  if (!adapter.available) return "Unavailable";
  if (!adapter.runtimeReady) return "Setup required";
  return "Ready";
}

function chatEngineLabel(resident: NonNullable<TextRuntimeStatus["residentModel"]>): string {
  const device = resident.device === "CPU" ? "CPU"
    : resident.backend === "metal" ? metalChatDeviceLabel(window.studio.architecture) : "Intel GPU";
  const backend = { openvino: "OpenVINO", metal: "Metal", vulkan: "Vulkan" }[resident.backend];
  return backend && device !== "Metal GPU" ? `${device} · ${backend}` : device;
}

export function PreferencesView({
  active,
  computeFocusRequest,
  onReturnFromCompute,
  returnFromComputeLabel = "Return to chat",
  theme,
  uiFont,
  onUiFontChange,
  sidebarCollapsed,
  compactLayout,
  modelStatus,
  chatRuntime,
  onRefreshChatModels,
  onOpenTextModels,
  computeDevice,
  onComputeDeviceChange,
  onToggleTheme,
  onToggleSidebar,
}: PreferencesViewProps) {
  const device = useRef<HTMLButtonElement>(null);
  const [requestingNotification, setRequestingNotification] = useState(false);
  const [startingWhisper, setStartingWhisper] = useState(false);
  const [restartingUpdate, setRestartingUpdate] = useState(false);
  const [keepInTray, setKeepInTray] = useState(false);
  const [updateState, setUpdateState] = useState<AppUpdateState>({ status: "idle" });
  const [sttStatus, setSttStatus] = useState<SttRuntimeStatus | null>(null);
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | null>(() =>
    typeof Notification !== "undefined" ? Notification.permission : null,
  );
  useEffect(() => {
    if (active && computeFocusRequest) device.current?.focus();
  }, [active, computeFocusRequest]);
  useEffect(() => { if (active) void onRefreshChatModels(); }, [active, onRefreshChatModels]);
  useEffect(() => {
    if (!active) return;
    if (typeof Notification !== "undefined") setNotificationPermission(Notification.permission);
    void window.studio.getTrayPreference?.().then((enabled) => setKeepInTray(Boolean(enabled))).catch(() => {});
    void window.studio.getUpdateState?.().then((state) => { if (state) setUpdateState(state); }).catch(() => {});
    void fetchSttStatus().then((s) => setSttStatus(s)).catch(() => {});
    const cleanup = window.studio.onUpdateStatus?.((state) => setUpdateState(state));
    return typeof cleanup === "function" ? cleanup : undefined;
  }, [active]);
  useEffect(() => {
    if (!active || !sttStatus?.installing) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchSttStatus().then((s) => setSttStatus(s)).catch(() => {});
    }, 1500);
    return () => window.clearInterval(timer);
  }, [active, sttStatus?.installing]);

  const { status, thread, loaded, error } = chatRuntime;
  const chatModelId = resolveTextModel(status, thread);
  const chatModel = status.models.find((model) => model.id === chatModelId);
  const readiness = chatModel && textModelReadiness({
    ...status, runningModelId: status.job.status === "running" ? status.job.modelId : null,
  }, chatModel);
  const catalogError = error ?? status.registryError;
  const chatStatus = catalogError ? "Could not check chat models" : !loaded ? "Checking chat models…"
    : readiness?.label ?? (chatModelId ? "Files unavailable" : "Choose a chat model");
  const resident = readiness?.resident;
  const chatDetail = catalogError ?? readiness?.detail ?? (resident ? chatEngineLabel(resident) : null);

  return (
    <section
      className="shell-page preferences-view"
      hidden={!active}
      aria-labelledby="preferences-view-title"
    >
      <PageHeader className="shell-page-header" id="preferences-view-title" title="Preferences" description="Appearance, workspace, and application settings." />

      <div className="shell-page-body preferences-body">
        <section
          className="preferences-section"
          aria-labelledby="preferences-appearance"
        >
          <div className="preferences-section-heading">
            <div>
              <h3 id="preferences-appearance">Appearance</h3>
              <p>Choose the surface treatment that is easiest to read.</p>
            </div>
            {theme === "dark" ? (
              <Moon size={16} aria-hidden="true" />
            ) : (
              <Sun size={16} aria-hidden="true" />
            )}
          </div>
          <div className="preference-choice-grid">
            <ChoiceCard
              className="preference-choice"
              selected={theme === "dark"}
              onClick={() => {
                if (theme !== "dark") onToggleTheme();
              }}
            >
              <span className="preference-choice-preview preference-choice-preview--dark" />
              <span>
                <strong>Dark</strong>
                <small>Low-glare charcoal surfaces</small>
              </span>
              {theme === "dark" ? <Check size={16} aria-hidden="true" /> : null}
            </ChoiceCard>
            <ChoiceCard
              className="preference-choice"
              selected={theme === "light"}
              onClick={() => {
                if (theme !== "light") onToggleTheme();
              }}
            >
              <span className="preference-choice-preview preference-choice-preview--light" />
              <span>
                <strong>Light</strong>
                <small>Bright neutral surfaces</small>
              </span>
              {theme === "light" ? (
                <Check size={16} aria-hidden="true" />
              ) : null}
            </ChoiceCard>
          </div>
          <label className="field preference-compute-device">
            <span>Interface font</span>
            <Select<UiFontPreference>
              aria-label="Interface font"
              value={uiFont}
              options={[
                { value: "geist", label: "Geist" },
                { value: "inter", label: "Inter" },
              ]}
              onChange={onUiFontChange}
            />
          </label>
        </section>

        <section
          className="preferences-section"
          aria-labelledby="preferences-workspace"
        >
          <div className="preferences-section-heading">
            <div>
              <h3 id="preferences-workspace">Workspace</h3>
              <p>Keep navigation visible or give the canvas more room.</p>
            </div>
            <PanelLeft size={16} aria-hidden="true" />
          </div>
          <ToggleRow
            className="preferences-toggle-row"
            icon={<PanelLeft size={16} />}
            title="Persistent sidebar"
            description={compactLayout
              ? sidebarCollapsed ? "Icon rail on wider windows" : "Expanded on wider windows"
              : sidebarCollapsed ? "Collapsed to an icon rail" : "Showing navigation and threads"}
            pressed={!sidebarCollapsed}
            onClick={onToggleSidebar}
          />
          <ToggleRow
            className="preferences-toggle-row"
            icon={<Sparkle size={16} />}
            title="Keep running in system tray"
            description="Closing the main window hides Fern to the tray so the Local AI Server and loaded models stay warm."
            pressed={keepInTray}
            onClick={() => {
              const next = !keepInTray;
              setKeepInTray(next);
              void window.studio.setTrayPreference?.(next).then((saved) => setKeepInTray(Boolean(saved))).catch(() => {});
            }}
          />
          <div className="preferences-action-rows">
            {window.studio.toggleQuickChat ? (
              <div className="preferences-action-row">
                <div className="preferences-action-copy">
                  <strong>Quick-Chat Spotlight</strong>
                  <small>Summon a floating local prompt bar from anywhere using <span className="kbd">{window.studio.platform === "darwin" ? "Cmd Shift Space" : "Ctrl Shift Space"}</span>.</small>
                </div>
                <Button variant="secondary" onClick={() => void window.studio.toggleQuickChat?.()}>
                  <Sparkle size={14} aria-hidden="true" />
                  Launch
                </Button>
              </div>
            ) : null}
            {typeof Notification !== "undefined" ? (
              <div className="preferences-action-row">
                <div className="preferences-action-copy">
                  <strong>Background completion alerts</strong>
                  <small>Notify when long local Image, Speech, or Video renders finish while Fern is minimized.</small>
                </div>
                <Button
                  variant="secondary"
                  loading={requestingNotification}
                  disabled={notificationPermission === "granted" || requestingNotification}
                  onClick={() => {
                    if (requestingNotification) return;
                    setRequestingNotification(true);
                    void Notification.requestPermission()
                      .then((perm) => setNotificationPermission(perm))
                      .catch(() => {})
                      .finally(() => setRequestingNotification(false));
                  }}
                >
                  {notificationPermission === "granted" ? "Enabled" : requestingNotification ? "Requesting…" : "Allow notifications"}
                </Button>
              </div>
            ) : null}
            <div className="preferences-action-row">
              <div className="preferences-action-copy">
                <strong>Local Voice Dictation (Whisper CPU)</strong>
                <small>
                  {sttStatus?.installing
                    ? sttStatus.installPhase ?? "Installing local Whisper runtime…"
                    : sttStatus?.ready
                      ? `Ready (${sttStatus.engine}) — runs on CPU int8 with 0 GB GPU VRAM.`
                      : sttStatus?.installError
                        ? sttStatus.installError
                        : "1-click install for faster-whisper (CPU int8, zero VRAM) to power Push-to-Talk & Voice Mode."}
                </small>
              </div>
              <Button
                variant="secondary"
                loading={startingWhisper || Boolean(sttStatus?.installing)}
                disabled={Boolean(sttStatus?.ready || sttStatus?.installing || startingWhisper)}
                onClick={() => {
                  if (startingWhisper) return;
                  setStartingWhisper(true);
                  void installLocalWhisper()
                    .then((s) => setSttStatus(s))
                    .catch(() => {})
                    .finally(() => setStartingWhisper(false));
                }}
              >
                {sttStatus?.ready
                  ? "Installed"
                  : sttStatus?.installing
                    ? "Installing…"
                    : startingWhisper
                      ? "Starting…"
                      : "Install Whisper"}
              </Button>
            </div>
            {window.studio.checkForUpdates ? (
              <div className="preferences-action-row">
                <div className="preferences-action-copy">
                  <strong>Software updates</strong>
                  <small>
                    {(() => {
                      const appVer =
                        typeof window.studio.appVersion === "string" && window.studio.appVersion.trim()
                          ? window.studio.appVersion.trim()
                          : null;
                      return updateState.message ??
                        (updateState.status === "downloaded"
                          ? `Fern v${updateState.version} is ready to install.`
                          : updateState.status === "up-to-date"
                            ? `You are running the latest version${updateState.version || appVer ? ` (v${updateState.version ?? appVer})` : ""}.`
                            : appVer ? `Current version v${appVer}.` : "Automatic updates check GitHub Releases.");
                    })()}
                  </small>
                </div>
                {updateState.status === "downloaded" ? (
                  <Button
                    variant="primary"
                    loading={restartingUpdate}
                    onClick={() => {
                      if (restartingUpdate) return;
                      setRestartingUpdate(true);
                      void Promise.resolve(window.studio.installUpdate?.()).finally(() => setRestartingUpdate(false));
                    }}
                  >
                    {restartingUpdate ? "Restarting…" : "Restart to install"}
                  </Button>
                ) : (
                <Button
                  variant="secondary"
                  loading={updateState.status === "checking" || updateState.status === "downloading"}
                  disabled={updateState.status === "checking" || updateState.status === "downloading"}
                  onClick={() => {
                    setUpdateState({ status: "checking" });
                    void window.studio
                      .checkForUpdates?.()
                      .then((res) => {
                        if (res) setUpdateState(res);
                        else setUpdateState({ status: "error", message: "Could not check for updates." });
                      })
                      .catch((err) => {
                        setUpdateState({
                          status: "error",
                          message: err instanceof Error ? err.message : "Could not check for updates.",
                        });
                      });
                  }}
                >
                    {!(updateState.status === "checking" || updateState.status === "downloading") ? (
                      <RefreshCw size={14} aria-hidden="true" />
                    ) : null}
                    {updateState.status === "checking"
                      ? "Checking…"
                      : updateState.status === "downloading"
                        ? `${updateState.progress ?? 0}%`
                        : updateState.status === "available"
                          ? `Download v${updateState.version ?? ""}`
                          : "Check for updates"}
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        </section>

        <section
          className="preferences-section"
          aria-labelledby="preferences-runtime"
        >
          <div className="preferences-section-heading">
            <div>
              <h3 id="preferences-runtime">Compute</h3>
              <p>The compute choice applies to image, text, and audio generation. Image generation in chat requires a compatible {window.studio.platform === "darwin" ? "Apple" : "Intel"} GPU.</p>
            </div>
            <Cpu size={16} aria-hidden="true" />
          </div>
          <label className="field preference-compute-device">
            <span>Generation device</span>
            <Select<ComputePreference> ref={device} aria-label="Generation device" value={computeDevice}
              options={[{ value: "GPU", label: "Available GPU" }, { value: "CPU", label: "CPU" }]}
              onChange={onComputeDeviceChange} />
          </label>
          {computeDevice === "CPU" ? <p className="model-library-note">Image creation in chat is unavailable with CPU selected.</p> : null}
          {onReturnFromCompute && <Button variant="ghost" onClick={onReturnFromCompute}>{returnFromComputeLabel}</Button>}
          <section aria-labelledby="preferences-chat-runtime">
            <h4 id="preferences-chat-runtime">Chat runtime</h4>
            <div className="preferences-runtime-grid">
              <div><span>Current chat model</span><strong title={chatModel?.name}>{chatModel?.name ?? (chatModelId ? "Unavailable model" : "No model selected")}</strong></div>
              <div><span>Status</span><strong role="status">{chatStatus}</strong></div>
            </div>
            {chatDetail ? <p className="model-library-note">{chatDetail}</p> : null}
            <Button variant="ghost" onClick={onOpenTextModels}>Manage text models</Button>
          </section>
          <h4>Image workspace runtime</h4>
          <div className="preferences-runtime-grid">
            <div>
              <span>Model</span>
              <strong>{modelStatus?.modelId ?? "Unknown"}</strong>
            </div>
            <div>
              <span>Device</span>
              <strong>{modelStatus?.selectedDevice ? deviceLabel(modelStatus.selectedDevice) : "Unknown"}</strong>
            </div>
            <div>
              <span>Backend</span>
              <strong>{modelStatus?.runtimeBackend ?? "Unknown"}</strong>
            </div>
            <div>
              <span>Reference images</span>
              <strong>
                {modelStatus?.supportsReferenceImage === undefined
                  ? "Unknown"
                  : modelStatus.supportsReferenceImage ? "Supported" : "Unavailable"}
              </strong>
            </div>
          </div>
          <div
            className="preferences-adapters"
            role="group"
            aria-label="Device availability"
          >
            {(modelStatus?.adapters ?? []).map((adapter) => {
              const state = adapterState(adapter);
              return (
                <div
                  key={adapter.id}
                  className={`preferences-adapter-row${state === "Ready" ? " is-ready" : ""}`}
                >
                  <span
                    className="preferences-adapter-dot"
                    aria-hidden="true"
                  />
                  <span className="preferences-adapter-copy">
                    <strong>{adapter.label}</strong>
                    <small>{adapter.runtimeBackend ?? adapter.note ?? "Runtime details unavailable"}</small>
                  </span>
                  <span className="preferences-adapter-state">{state}</span>
                </div>
              );
            })}
          </div>
        </section>

        <section
          className="preferences-section"
          aria-labelledby="preferences-shortcuts"
        >
          <div className="preferences-section-heading">
            <div>
              <h3 id="preferences-shortcuts">Keyboard shortcuts</h3>
              <p>Navigate Fern and work in chats from the keyboard.</p>
            </div>
            <Command size={16} aria-hidden="true" />
          </div>
          <div className="shortcut-list">
            {[...Object.values(shortcuts), chatModelShortcut, chatUndoShortcut].map((shortcut) => <div key={shortcut.label}>
              <span>{shortcut.label}</span>
              <span className="kbd">{shortcutLabel(shortcut)}</span>
            </div>)}
            <div>
              <span>Open Settings</span>
              <span className="kbd">{window.studio.platform === "darwin" ? "Cmd ," : "Ctrl ,"}</span>
            </div>
            <div>
              <span>Full shortcuts reference</span>
              <span className="kbd">{window.studio.platform === "darwin" ? "Cmd /" : "Ctrl /"}</span>
            </div>
            <div>
              <span>Workspace chords (Chat, Image, Speech, Video, Library, Models)</span>
              <span className="kbd">G then C/I/S/V/L/M</span>
            </div>
            <div>
              <span>Generate image or speech</span>
              <span>
                <span className="kbd">{window.studio.platform === "darwin" ? "Cmd" : "Ctrl"}</span>{" "}
                <span className="kbd">Enter</span>
              </span>
            </div>
          </div>
        </section>

        <footer className="data-dialog-footer preferences-footer">
          Settings are stored locally on this device.
        </footer>
      </div>
    </section>
  );
}
