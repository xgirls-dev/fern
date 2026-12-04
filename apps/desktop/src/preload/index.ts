import { contextBridge, ipcRenderer } from "electron";
import type { BackendFailure, BackendFailureStage, QuickChatHandoff, StudioApi } from "./types";

let cachedApiBaseUrl: string | null = null;
let cachedBackendError: BackendFailure | null = null;
const apiUrlWaiters = new Set<{ resolve: (url: string) => void; reject: (error: Error) => void }>();
let pendingQuickChatHandoff: { payload?: string | QuickChatHandoff } | null = null;
const quickChatHandoffListeners = new Set<(payload?: string | QuickChatHandoff) => void>();

ipcRenderer.on("studio:quick-chat-handoff", (_event, payload?: string | QuickChatHandoff) => {
  if (quickChatHandoffListeners.size === 0) {
    pendingQuickChatHandoff = { payload };
    return;
  }
  for (const listener of quickChatHandoffListeners) listener(payload);
});

ipcRenderer.on("studio:backend-starting", () => {
  cachedApiBaseUrl = null;
  cachedBackendError = null;
});

ipcRenderer.on("studio:api-base-url", (_event, url: string) => {
  cachedApiBaseUrl = url;
  cachedBackendError = null;
  for (const waiter of apiUrlWaiters) waiter.resolve(url);
  apiUrlWaiters.clear();
});

ipcRenderer.on("studio:backend-error", (_event, message: string, stage: BackendFailureStage) => {
  cachedBackendError = { message, stage };
  cachedApiBaseUrl = null;
  for (const waiter of apiUrlWaiters) waiter.reject(new Error(message));
  apiUrlWaiters.clear();
});

function waitForApiBaseUrl(timeoutMs = 90_000): Promise<string> {
  if (cachedApiBaseUrl) {
    return Promise.resolve(cachedApiBaseUrl);
  }
  if (cachedBackendError) return Promise.reject(new Error(cachedBackendError.message));

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      apiUrlWaiters.delete(waiter);
      reject(new Error("Timed out waiting for Fern’s local service."));
    }, timeoutMs);

    const waiter = {
      resolve: (url: string) => { clearTimeout(timer); resolve(url); },
      reject: (error: Error) => { clearTimeout(timer); reject(error); },
    };
    apiUrlWaiters.add(waiter);

    ipcRenderer.send("studio:request-api-base-url");
  });
}

const studioApi: StudioApi = {
  platform: process.platform,
  hasWorkspaceSeed: process.argv.includes("--fern-workspace-seed"),
  architecture: process.arch,
  appVersion: process.argv.find((argument) => argument.startsWith("--fern-app-version="))?.slice("--fern-app-version=".length),
  getApiBaseUrl: () => waitForApiBaseUrl(),
  retryBackend: () => ipcRenderer.invoke("studio:retry-backend"),
  adjustZoom: (action) => ipcRenderer.invoke("studio:adjust-zoom", action),

  onApiBaseUrl: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, url: string) =>
      listener(url);
    ipcRenderer.on("studio:api-base-url", handler);
    if (cachedApiBaseUrl) {
      listener(cachedApiBaseUrl);
    }
    return () => ipcRenderer.off("studio:api-base-url", handler);
  },

  onBackendError: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, message: string, stage: BackendFailureStage) =>
      listener(message, stage);
    ipcRenderer.on("studio:backend-error", handler);
    if (cachedBackendError) {
      listener(cachedBackendError.message, cachedBackendError.stage);
    }
    return () => ipcRenderer.off("studio:backend-error", handler);
  },

  getTheme: () => ipcRenderer.invoke("studio:get-theme"),
  setTheme: (theme) => ipcRenderer.invoke("studio:set-theme", theme),
  onThemeChanged: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      theme: "light" | "dark",
    ) => listener(theme);
    ipcRenderer.on("studio:theme-changed", handler);
    return () => ipcRenderer.off("studio:theme-changed", handler);
  },

  minimizeWindow: () => ipcRenderer.invoke("studio:window-minimize"),
  ...(process.platform === "linux" ? {
    openApplicationMenu: (left, bottom) => ipcRenderer.invoke("studio:open-application-menu", left, bottom),
  } : {}),
  toggleMaximizeWindow: () =>
    ipcRenderer.invoke("studio:window-toggle-maximize"),
  onWindowMaximizedChanged: (listener) => {
    let receivedUpdate = false;
    const handler = (_event: Electron.IpcRendererEvent, maximized: boolean) => {
      receivedUpdate = true;
      listener(maximized);
    };
    ipcRenderer.on("studio:window-maximized-changed", handler);
    void ipcRenderer.invoke("studio:window-is-maximized").then((maximized: boolean) => {
      if (!receivedUpdate) listener(maximized);
    }).catch(() => {});
    return () => {
      receivedUpdate = true;
      ipcRenderer.off("studio:window-maximized-changed", handler);
    };
  },
  closeWindow: () => ipcRenderer.invoke("studio:window-close"),

  openOutputsFolder: () => ipcRenderer.invoke("studio:open-outputs-folder"),
  openOutputImage: (imageName) =>
    ipcRenderer.invoke("studio:open-output-image", imageName),
  deleteOutputImage: (imageName) =>
    ipcRenderer.invoke("studio:delete-output-image", imageName),
  openOutputAudio: (audioName) =>
    ipcRenderer.invoke("studio:open-output-audio", audioName),
  revealOutputAudio: (audioName) =>
    ipcRenderer.invoke("studio:reveal-output-audio", audioName),
  deleteOutputAudio: (audioName) =>
    ipcRenderer.invoke("studio:delete-output-audio", audioName),
  saveOutputVideo: (name) => ipcRenderer.invoke("studio:save-output-video", name),
  saveOutputAudio: (audioName) =>
    ipcRenderer.invoke("studio:save-output-audio", audioName),
  pickReferenceImage: () => ipcRenderer.invoke("studio:pick-reference-image"),
  pickLoraFiles: () => ipcRenderer.invoke("studio:pick-lora-files"),
  pickTextModelFolder: () => ipcRenderer.invoke("studio:pick-text-model-folder"),
  pickGgufFiles: (purpose) => ipcRenderer.invoke("studio:pick-gguf-files", purpose),
  pickCustomImageModel: (kind) => ipcRenderer.invoke("studio:pick-custom-image-model", kind),
  saveImageAs: (defaultName) =>
    ipcRenderer.invoke("studio:save-image-as", defaultName),
  writeImageFile: (targetPath, sourceUrl) =>
    ipcRenderer.invoke("studio:write-image-file", targetPath, sourceUrl),
  saveChatTranscript: (title, markdown) => ipcRenderer.invoke("studio:save-chat-transcript", title, markdown),
  copyText: (text) => ipcRenderer.invoke("studio:copy-text", text),
  readFileAsDataUrl: (filePath) =>
    ipcRenderer.invoke("studio:read-file-as-data-url", filePath),
  saveWorkspaceBackup: (snapshot) => ipcRenderer.invoke("studio:save-workspace-backup", snapshot),
  listWorkspaces: () => ipcRenderer.invoke("studio:list-workspaces"),
  chooseWorkspaceBackup: () => ipcRenderer.invoke("studio:choose-workspace-backup"),
  restoreWorkspaceBackup: (token) => ipcRenderer.invoke("studio:restore-workspace-backup", token),
  switchWorkspace: (id) => ipcRenderer.invoke("studio:switch-workspace", id),
  readWorkspaceSeed: () => ipcRenderer.invoke("studio:read-workspace-seed"),
  finishWorkspaceSeed: () => ipcRenderer.invoke("studio:finish-workspace-seed"),
  returnFromFailedRestore: () => ipcRenderer.invoke("studio:return-from-failed-restore"),
  clearWebCache: () => ipcRenderer.invoke("studio:clear-web-cache"),
  toggleQuickChat: () => ipcRenderer.invoke("studio:quick-chat-toggle"),
  hideQuickChat: () => ipcRenderer.invoke("studio:quick-chat-hide"),
  openQuickChatInMain: (payload) => ipcRenderer.invoke("studio:quick-chat-open-main", payload),
  onQuickChatHandoff: (listener) => {
    quickChatHandoffListeners.add(listener);
    if (pendingQuickChatHandoff) {
      const queued = pendingQuickChatHandoff;
      pendingQuickChatHandoff = null;
      listener(queued.payload);
    }
    return () => {
      quickChatHandoffListeners.delete(listener);
    };
  },
  getTrayPreference: () => ipcRenderer.invoke("studio:get-tray-pref"),
  setTrayPreference: (enabled) => ipcRenderer.invoke("studio:set-tray-pref", enabled),
  checkForUpdates: () => ipcRenderer.invoke("studio:check-updates"),
  installUpdate: () => ipcRenderer.invoke("studio:install-update"),
  getUpdateState: () => ipcRenderer.invoke("studio:get-update-state"),
  onUpdateStatus: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, state: import("./types").AppUpdateState) => listener(state);
    ipcRenderer.on("studio:update-status", handler);
    return () => ipcRenderer.off("studio:update-status", handler);
  },
};

contextBridge.exposeInMainWorld("studio", studioApi);
