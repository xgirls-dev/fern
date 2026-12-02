import { app, BrowserWindow } from "electron";
import { logMain } from "./logger";

export interface UpdateState {
  status: "idle" | "checking" | "available" | "downloading" | "downloaded" | "up-to-date" | "error";
  version?: string;
  progress?: number;
  message?: string;
}

let currentState: UpdateState = { status: "idle" };
let updaterInitialized = false;

function isAutoUpdateSupported(): boolean {
  if (!app.isPackaged || process.env.FERN_E2E_HEADLESS === "1") return false;
  // On Linux, electron-updater only supports AppImage; distro packages (e.g. pacman) update via the package manager.
  if (process.platform === "linux" && !process.env.APPIMAGE) return false;
  // macOS preview zips are ad-hoc signed ("identity": "-"), which Squirrel.Mac rejects during update validation.
  if (process.platform === "darwin") return false;
  return true;
}

function broadcast(state: UpdateState): void {
  currentState = state;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("studio:update-status", state);
    }
  }
}

export function getUpdateState(): UpdateState {
  return currentState;
}

export async function initAutoUpdater(): Promise<void> {
  if (updaterInitialized || !isAutoUpdateSupported()) {
    return;
  }
  try {
    const { autoUpdater } = await import("electron-updater");
    autoUpdater.logger = {
      info: (...args: unknown[]) => logMain("info", `[updater] ${args.map(String).join(" ")}`),
      warn: (...args: unknown[]) => logMain("warn", `[updater] ${args.map(String).join(" ")}`),
      error: (...args: unknown[]) => logMain("error", `[updater] ${args.map(String).join(" ")}`),
      debug: () => {},
    };
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on("checking-for-update", () => broadcast({ status: "checking" }));
    autoUpdater.on("update-available", (info) =>
      broadcast({ status: "available", version: info?.version }),
    );
    autoUpdater.on("update-not-available", (info) =>
      broadcast({ status: "up-to-date", version: info?.version }),
    );
    autoUpdater.on("download-progress", (prog) =>
      broadcast({
        status: "downloading",
        version: currentState.version,
        progress: Math.round(prog?.percent ?? 0),
      }),
    );
    autoUpdater.on("update-downloaded", (info) =>
      broadcast({ status: "downloaded", version: info?.version }),
    );
    autoUpdater.on("error", (err) =>
      broadcast({
        status: "error",
        message: err instanceof Error ? err.message : "Could not check for updates.",
      }),
    );
    updaterInitialized = true;
  } catch (error) {
    logMain("warn", "Auto-updater could not be initialized.", error);
  }
}

export async function checkForAppUpdates(options: { downloadIfAvailable?: boolean } = {}): Promise<UpdateState> {
  const downloadIfAvailable = options.downloadIfAvailable ?? true;
  if (!app.isPackaged) {
    const state: UpdateState = {
      status: "up-to-date",
      version: app.getVersion(),
      message: "Development build — automatic updates apply to packaged releases.",
    };
    broadcast(state);
    return state;
  }
  if (process.platform === "linux" && !process.env.APPIMAGE) {
    const state: UpdateState = {
      status: "up-to-date",
      version: app.getVersion(),
      message: "Installed via system package manager — update Fern using pacman/your package manager.",
    };
    broadcast(state);
    return state;
  }
  if (process.platform === "darwin") {
    const state: UpdateState = {
      status: "up-to-date",
      version: app.getVersion(),
      message: "macOS preview builds update manually from GitHub Releases.",
    };
    broadcast(state);
    return state;
  }
  await initAutoUpdater();
  if (!updaterInitialized) {
    const state: UpdateState = {
      status: "error",
      message: "Automatic updater is unavailable in this build.",
    };
    broadcast(state);
    return state;
  }
  try {
    const { autoUpdater } = await import("electron-updater");
    if (currentState.status === "available") {
      if (!downloadIfAvailable) return currentState;
      broadcast({ status: "downloading", version: currentState.version, progress: 0 });
      await autoUpdater.downloadUpdate();
      return currentState;
    }
    if (currentState.status === "downloading" || currentState.status === "downloaded") {
      return currentState;
    }
    await autoUpdater.checkForUpdates();
    return currentState;
  } catch (error) {
    const state: UpdateState = {
      status: "error",
      message: error instanceof Error ? error.message : "Update check failed.",
    };
    broadcast(state);
    return state;
  }
}

export async function installAppUpdate(onBeforeInstall?: () => void, onError?: () => void): Promise<void> {
  if (!isAutoUpdateSupported()) return;
  if (currentState.status !== "downloaded") {
    broadcast({ status: "error", message: "No downloaded update is ready to install yet." });
    return;
  }
  try {
    const { autoUpdater } = await import("electron-updater");
    onBeforeInstall?.();
    autoUpdater.quitAndInstall();
  } catch (error) {
    onError?.();
    broadcast({
      status: "error",
      message: error instanceof Error ? error.message : "Could not launch update installer.",
    });
  }
}
