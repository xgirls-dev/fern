import { app, BrowserWindow } from "electron";

export interface UpdateState {
  status: "idle" | "checking" | "available" | "downloading" | "downloaded" | "up-to-date" | "error";
  version?: string;
  progress?: number;
  message?: string;
}

let currentState: UpdateState = { status: "idle" };
let updaterInitialized = false;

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
  if (updaterInitialized || !app.isPackaged || process.env.FERN_E2E_HEADLESS === "1") {
    return;
  }
  updaterInitialized = true;
  try {
    const { autoUpdater } = await import("electron-updater");
    autoUpdater.autoDownload = true;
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
  } catch {
    // Graceful no-op when updater is unavailable in unpackaged builds.
  }
}

export async function checkForAppUpdates(): Promise<UpdateState> {
  if (!app.isPackaged) {
    const state: UpdateState = {
      status: "up-to-date",
      version: app.getVersion(),
      message: "Development build — automatic updates apply to packaged releases.",
    };
    broadcast(state);
    return state;
  }
  await initAutoUpdater();
  try {
    const { autoUpdater } = await import("electron-updater");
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

export async function installAppUpdate(onBeforeInstall?: () => void): Promise<void> {
  if (!app.isPackaged) return;
  if (currentState.status !== "downloaded") {
    broadcast({ status: "error", message: "No downloaded update is ready to install yet." });
    return;
  }
  try {
    const { autoUpdater } = await import("electron-updater");
    onBeforeInstall?.();
    autoUpdater.quitAndInstall();
  } catch (error) {
    broadcast({
      status: "error",
      message: error instanceof Error ? error.message : "Could not launch update installer.",
    });
  }
}
