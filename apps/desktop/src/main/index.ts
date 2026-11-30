import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeTheme,
  screen,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
  type Session,
} from "electron";
import { PythonBackend } from "./python-backend";
import { resolveDataProfile } from "./data-profile";
import { installEditorContextMenu } from "./editor-context-menu";
import { ensureFirstRunSetup, RuntimeSetupCancelled } from "./first-run-setup";
import { registerWorkspaceIpc } from "./workspace-backup";
import { WorkspaceProfiles } from "./workspace-profiles";
import { publishWallpaperConnection } from "./wallpaper-connection";
import { getAppIconPath, getOutputsDir, resolveProjectRoot } from "./paths";
import { checkForAppUpdates, getUpdateState, initAutoUpdater, installAppUpdate } from "./updater";
import type { BackendFailure, BackendFailureStage } from "../preload/types";

const isDev = !app.isPackaged;
let mainWindow: BrowserWindow | null = null;
let quickChatWindow: BrowserWindow | null = null;
let appTray: Tray | null = null;
let keepInTray = false;

function getDesktopPrefsPath(): string {
  return join(app.getPath("userData"), "fern-prefs.json");
}

function loadDesktopPrefs(): void {
  try {
    const file = getDesktopPrefsPath();
    if (!existsSync(file)) return;
    const data = JSON.parse(readFileSync(file, "utf8")) as { keepInTray?: boolean };
    keepInTray = Boolean(data?.keepInTray);
  } catch {
    keepInTray = false;
  }
}

function saveDesktopPrefs(): void {
  try {
    writeFileSync(getDesktopPrefsPath(), JSON.stringify({ keepInTray }, null, 2) + "\n", "utf8");
  } catch {
    // Ignore disk write issues on read-only profiles.
  }
}
let backend: PythonBackend | null = null;
let backendReady = false;
let backendFailure: BackendFailure | null = null;
let backendStartup: Promise<void> | null = null;
let isShuttingDown = false;
let shutdownPromise: Promise<void> | null = null;
let shutdownComplete = false;
let workspaces: WorkspaceProfiles;
let removeWallpaperConnection: (() => void) | undefined;
const authenticatedSessions = new WeakSet<Session>();
const approvedReferenceFiles = new Set<string>();
const approvedSaveImageTargets = new Set<string>();
const MAX_REFERENCE_FILE_BYTES = 25 * 1024 * 1024;
const ALLOWED_REFERENCE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

function assertMainFrame(event: IpcMainInvokeEvent): void {
  if (event.senderFrame !== event.sender.mainFrame) {
    throw new Error("IPC calls are only allowed from the main Fern window.");
  }
}

function attachBackendAuth(session: Session): void {
  if (authenticatedSessions.has(session)) return;
  authenticatedSessions.add(session);
  session.webRequest.onBeforeSendHeaders(
    { urls: ["http://127.0.0.1:*/*"] },
    (details, callback) => {
      if (backend && backend.port > 0 && details.url.startsWith(`${backend.baseUrl}/`)) {
        details.requestHeaders["Authorization"] = `Bearer ${backend.authToken}`;
      }
      callback({ requestHeaders: details.requestHeaders });
    },
  );
}

function publishBackendState(channel: "studio:backend-starting" | "studio:api-base-url" | "studio:backend-error", message?: string, stage?: BackendFailureStage) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, message, stage);
  }
}

function startBackend(allowWallpaperConnection: boolean): Promise<void> {
  if (isShuttingDown || backendReady) return Promise.resolve();
  if (backendStartup) return backendStartup;
  backendFailure = null;
  publishBackendState("studio:backend-starting");
  backendStartup = (async () => {
    try {
      if (backend) await backend.stop();
      if (isShuttingDown) return;
      const current = new PythonBackend(true, () => {
        if (isShuttingDown || backend !== current || !backendReady) return;
        backendReady = false;
        removeWallpaperConnection?.();
        removeWallpaperConnection = undefined;
        backendFailure = { message: "Fern’s local service stopped unexpectedly.", stage: "running" };
        publishBackendState("studio:backend-error", backendFailure.message, backendFailure.stage);
      });
      backend = current;
      await current.start();
      if (isShuttingDown) return;
      backendReady = true;
      if (allowWallpaperConnection) {
        try {
          removeWallpaperConnection = publishWallpaperConnection(current.port, getOutputsDir(), current.authToken);
        } catch (error) {
          console.warn("Could not connect the Omarchy wallpaper panel:", error);
        }
      }
      publishBackendState("studio:api-base-url", current.baseUrl);
    } catch (error) {
      if (isShuttingDown) return;
      backendFailure = { message: error instanceof Error ? error.message : "Could not start Fern’s local service.", stage: "startup" };
      publishBackendState("studio:backend-error", backendFailure.message, backendFailure.stage);
    } finally {
      backendStartup = null;
    }
  })();
  return backendStartup;
}

function resolvePreloadPath(): string {
  const candidates = [
    join(__dirname, "../preload/index.mjs"),
    join(__dirname, "../preload/index.js"),
  ];
  const match = candidates.find((candidate) => existsSync(candidate));
  if (!match) {
    throw new Error(
      "Preload script not found. Run `npm run build` or `npm run dev` first.",
    );
  }
  return match;
}

function createWindow(apiBaseUrl?: string): BrowserWindow {
  const preferredWidth = 1440;
  const preferredHeight = 920;
  let width = preferredWidth;
  let height = preferredHeight;
  let maximizeOnShow = false;
  if (process.platform === "linux") {
    // Wayland can report the full output as its work area even when a panel
    // takes up space. Leave room for the compositor to place a floating window.
    const { workAreaSize: workArea, scaleFactor } = screen.getPrimaryDisplay();
    width = Math.min(width, Math.floor(workArea.width * 7 / 8));
    height = Math.min(height, Math.floor(workArea.height * 7 / 8));
    const ozone = app.commandLine.getSwitchValue("ozone-platform");
    const wayland = ozone === "wayland" || (!ozone && Boolean(process.env.WAYLAND_DISPLAY || process.env.WAYLAND_SOCKET));
    // A scaled floating surface can be placed before the compositor assigns
    // its final scale. On compact outputs let Wayland place the first window.
    maximizeOnShow = wayland && scaleFactor > 1 && (width < preferredWidth || height < preferredHeight);
  }
  const window = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(800, width),
    minHeight: Math.min(520, height),
    show: false,
    icon: getAppIconPath(),
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#161616" : "#ffffff",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    ...(process.platform === "win32"
      ? {
          titleBarOverlay: {
            color: "#00000000",
            symbolColor: nativeTheme.shouldUseDarkColors
              ? "#ededed"
              : "#171717",
            height: 44,
          },
        }
      : {}),
    webPreferences: {
      preload: resolvePreloadPath(),
      ...(workspaces.active ? { partition: `persist:fern-workspace-${workspaces.active.id}` } : {}),
      additionalArguments: [
        `--fern-app-version=${app.getVersion()}`,
        ...(workspaces.active?.previous ? ["--fern-workspace-seed"] : []),
      ],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: isDev,
      spellcheck: true,
    },
  });

  attachBackendAuth(window.webContents.session);

  const publishMaximized = () => {
    window.webContents.send("studio:window-maximized-changed", window.isMaximized());
  };
  window.on("maximize", publishMaximized);
  window.on("unmaximize", publishMaximized);

  const showWindow = () => {
    if (process.env.FERN_E2E_HEADLESS === "1") return;
    if (maximizeOnShow) window.maximize();
    window.show();
  };
  // A hidden Wayland surface may never receive the frame that fires ready-to-show.
  if (process.platform === "linux") {
    window.webContents.once("did-finish-load", showWindow);
  } else {
    window.once("ready-to-show", showWindow);
  }

  window.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || !(input.control || input.meta) || input.alt) {
      return;
    }

    const key = input.key.toLowerCase();
    const zoomIn =
      input.code === "Equal" ||
      input.code === "NumpadAdd" ||
      key === "+" ||
      key === "=";
    const zoomOut =
      input.code === "Minus" ||
      input.code === "NumpadSubtract" ||
      key === "-" ||
      key === "_";
    const resetZoom =
      input.code === "Digit0" || input.code === "Numpad0" || key === "0";

    if (!zoomIn && !zoomOut && !resetZoom) return;

    event.preventDefault();
    if (resetZoom) {
      window.webContents.setZoomLevel(0);
      return;
    }

    const currentLevel = window.webContents.getZoomLevel();
    window.webContents.setZoomLevel(currentLevel + (zoomIn ? 0.5 : -0.5));
  });

  installEditorContextMenu(window);

  const loadApp = async () => {
    if (isDev && process.env.ELECTRON_RENDERER_URL) {
      await window.loadURL(process.env.ELECTRON_RENDERER_URL);
    } else {
      await window.loadFile(join(__dirname, "../renderer/index.html"));
    }
    const currentApiBase = backendReady && backend ? backend.baseUrl : apiBaseUrl;
    if (currentApiBase && !window.isDestroyed()) {
      window.webContents.send("studio:api-base-url", currentApiBase);
    }
  };

  window.webContents.on("did-finish-load", () => {
    const currentApiBase = backendReady && backend ? backend.baseUrl : apiBaseUrl;
    if (currentApiBase && !window.isDestroyed()) {
      window.webContents.send("studio:api-base-url", currentApiBase);
    }
  });

  window.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  window.webContents.on("will-navigate", (event, targetUrl) => {
    if (isDev && process.env.ELECTRON_RENDERER_URL && targetUrl.startsWith(process.env.ELECTRON_RENDERER_URL)) {
      return;
    }
    const allowedRendererUrl = new URL(`file://${join(__dirname, "../renderer/index.html").replace(/\\/g, "/")}`).href.toLowerCase();
    if (targetUrl.toLowerCase().split("#")[0].split("?")[0] === allowedRendererUrl) {
      return;
    }
    event.preventDefault();
  });

  let lastRendererRecovery = -Infinity;
  const openRenderer = () => {
    void loadApp().catch((error) => {
      if (!window.isDestroyed()) console.error("Could not open Fern's window:", error);
    });
  };
  window.webContents.on("render-process-gone", (_event, details) => {
    if (isShuttingDown || window.isDestroyed() || details.reason === "clean-exit") return;
    console.error(`Fern's window process exited (${details.reason}, code ${details.exitCode}).`);
    const now = performance.now();
    if (now - lastRendererRecovery < 30_000) return;
    lastRendererRecovery = now;
    openRenderer();
  });
  openRenderer();

  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        void shell.openExternal(parsed.toString());
      }
    } catch {
      // Ignore malformed external URLs.
    }
    return { action: "deny" };
  });

  window.on("close", (event) => {
    if (keepInTray && !isShuttingDown && process.env.FERN_E2E_HEADLESS !== "1") {
      event.preventDefault();
      window.hide();
    }
  });

  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
      if (!keepInTray && process.platform !== "darwin" && quickChatWindow && !quickChatWindow.isDestroyed()) {
        quickChatWindow.destroy();
        quickChatWindow = null;
      }
    }
  });

  return window;
}

function createQuickChatWindow(): BrowserWindow {
  const workArea = screen.getPrimaryDisplay().workArea;
  const width = 660;
  const height = 430;
  const x = Math.round(workArea.x + (workArea.width - width) / 2);
  const y = Math.round(workArea.y + Math.min(140, workArea.height * 0.14));

  const win = new BrowserWindow({
    width,
    height,
    x,
    y,
    show: false,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1c1c" : "#ffffff",
    icon: getAppIconPath(),
    webPreferences: {
      preload: resolvePreloadPath(),
      ...(workspaces?.active ? { partition: `persist:fern-workspace-${workspaces.active.id}` } : {}),
      additionalArguments: [`--fern-app-version=${app.getVersion()}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: isDev,
      spellcheck: true,
    },
  });

  attachBackendAuth(win.webContents.session);

  win.webContents.on("will-navigate", (event, targetUrl) => {
    if (isDev && process.env.ELECTRON_RENDERER_URL && targetUrl.startsWith(process.env.ELECTRON_RENDERER_URL)) {
      return;
    }
    const allowedRendererUrl = new URL(`file://${join(__dirname, "../renderer/index.html").replace(/\\/g, "/")}`).href.toLowerCase();
    if (targetUrl.toLowerCase().split("#")[0].split("?")[0] === allowedRendererUrl) {
      return;
    }
    event.preventDefault();
  });

  win.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        void shell.openExternal(parsed.toString());
      }
    } catch {
      // Ignore malformed external URLs.
    }
    return { action: "deny" };
  });

  const loadQuickChat = async () => {
    if (isDev && process.env.ELECTRON_RENDERER_URL) {
      const sep = process.env.ELECTRON_RENDERER_URL.includes("?") ? "&" : "?";
      await win.loadURL(`${process.env.ELECTRON_RENDERER_URL}${sep}mode=quick-chat`);
    } else {
      await win.loadFile(join(__dirname, "../renderer/index.html"), { query: { mode: "quick-chat" } });
    }
    if (backendReady && backend && !win.isDestroyed()) {
      win.webContents.send("studio:api-base-url", backend.baseUrl);
    }
  };
  void loadQuickChat().catch(() => {});

  win.webContents.on("did-finish-load", () => {
    if (backendReady && backend && !win.isDestroyed()) {
      win.webContents.send("studio:api-base-url", backend.baseUrl);
    }
  });

  win.on("blur", () => {
    if (!win.isDestroyed() && win.isVisible()) win.hide();
  });
  win.on("closed", () => {
    if (quickChatWindow === win) quickChatWindow = null;
  });
  return win;
}

function toggleQuickChatWindow(): void {
  if (isShuttingDown || process.env.FERN_E2E_HEADLESS === "1") return;
  if (!quickChatWindow || quickChatWindow.isDestroyed()) {
    quickChatWindow = createQuickChatWindow();
  }
  if (quickChatWindow.isVisible()) {
    quickChatWindow.hide();
    return;
  }
  const cursorPoint = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursorPoint);
  const { width } = quickChatWindow.getBounds();
  const x = Math.round(display.workArea.x + (display.workArea.width - width) / 2);
  const y = Math.round(display.workArea.y + Math.min(140, display.workArea.height * 0.14));
  quickChatWindow.setPosition(x, y, false);
  quickChatWindow.show();
  quickChatWindow.focus();
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (backend) mainWindow = createWindow(backendReady ? backend.baseUrl : undefined);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function ejectAllModelsFromTray(): Promise<void> {
  if (!backend || !backendReady) return;
  try {
    await fetch(`${backend.baseUrl}/api/deck/unload-all`, {
      method: "POST",
      headers: { Authorization: `Bearer ${backend.authToken}` },
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // Best-effort tray unload.
  }
}

function rebuildTrayMenu(): void {
  if (!appTray || appTray.isDestroyed()) return;
  const menu = Menu.buildFromTemplate([
    { label: "Open Fern", click: () => showMainWindow() },
    { label: "Quick-Chat Spotlight", accelerator: "CommandOrControl+Shift+Space", click: () => toggleQuickChatWindow() },
    { type: "separator" },
    { label: "Eject All Loaded Models", click: () => { void ejectAllModelsFromTray(); } },
    {
      label: "Keep Running in Tray on Close",
      type: "checkbox",
      checked: keepInTray,
      click: (item) => {
        keepInTray = item.checked;
        saveDesktopPrefs();
        rebuildTrayMenu();
      },
    },
    { type: "separator" },
    {
      label: "Quit Fern",
      click: () => {
        keepInTray = false;
        app.quit();
      },
    },
  ]);
  appTray.setContextMenu(menu);
}

function ensureTray(): void {
  if (appTray || process.env.FERN_E2E_HEADLESS === "1") return;
  const iconPath = getAppIconPath();
  if (!iconPath || !existsSync(iconPath)) return;
  try {
    appTray = new Tray(iconPath);
    appTray.setToolTip("Fern — Local AI Studio");
    appTray.on("double-click", () => showMainWindow());
    rebuildTrayMenu();
  } catch {
    appTray = null;
  }
}

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [
        {
          label: "Open Outputs Folder",
          click: () => {
            void shell.openPath(getOutputsDir());
          },
        },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom", accelerator: "CommandOrControl+0" },
        { role: "zoomIn", accelerator: "CommandOrControl+=" },
        { role: "zoomOut", accelerator: "CommandOrControl+-" },
      ],
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpc(): void {
  ipcMain.handle(
    "studio:adjust-zoom",
    (event, action: "in" | "out" | "reset") => {
      assertMainFrame(event);
      const contents = event.sender;
      if (action === "reset") {
        contents.setZoomLevel(0);
      } else if (action === "in" || action === "out") {
        contents.setZoomLevel(
          contents.getZoomLevel() + (action === "in" ? 0.5 : -0.5),
        );
      } else {
        throw new Error("Invalid zoom action.");
      }
      return contents.getZoomLevel();
    },
  );

  ipcMain.handle("studio:get-theme", (event) => {
    assertMainFrame(event);
    return nativeTheme.shouldUseDarkColors ? "dark" : "light";
  });

  ipcMain.handle(
    "studio:set-theme",
    (event, theme: unknown) => {
      assertMainFrame(event);
      if (theme !== "light" && theme !== "dark" && theme !== "system") {
        throw new Error("Invalid theme preference.");
      }
      nativeTheme.themeSource = theme;
      return nativeTheme.shouldUseDarkColors ? "dark" : "light";
    },
  );

  ipcMain.handle("studio:window-minimize", (event) => {
    assertMainFrame(event);
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipcMain.handle("studio:window-is-maximized", (event) => {
    assertMainFrame(event);
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
  });

  ipcMain.handle("studio:window-toggle-maximize", (event) => {
    assertMainFrame(event);
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return false;
    if (window.isMaximized()) {
      window.unmaximize();
      return false;
    }
    window.maximize();
    return true;
  });

  ipcMain.handle("studio:window-close", (event) => {
    assertMainFrame(event);
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  ipcMain.handle("studio:open-application-menu", (event, left: number, bottom: number) => {
    assertMainFrame(event);
    if (process.platform !== "linux" || !Number.isFinite(left) || !Number.isFinite(bottom)) return;
    const window = BrowserWindow.fromWebContents(event.sender);
    const menu = Menu.getApplicationMenu();
    if (!window || !menu) return;
    const zoom = event.sender.getZoomFactor();
    const { width, height } = window.getContentBounds();
    const x = Math.min(width, Math.max(0, Math.round(left * zoom)));
    const y = Math.min(height, Math.max(0, Math.round(bottom * zoom)));
    return new Promise<void>((resolve) => menu.popup({ window, x, y, callback: resolve }));
  });

  ipcMain.handle("studio:copy-text", (event, text: unknown) => {
    assertMainFrame(event);
    if (typeof text !== "string") throw new Error("Invalid clipboard text.");
    clipboard.writeText(text);
  });

  ipcMain.handle("studio:save-chat-transcript", async (event, title: unknown, markdown: unknown) => {
    assertMainFrame(event);
    if (typeof title !== "string" || typeof markdown !== "string" || !markdown.trim()) throw new Error("Invalid chat transcript.");
    const cleanName = [...title.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim()].slice(0, 80)
      .join("").replace(/^[. ]+|[. ]+$/g, "");
    const options: Electron.SaveDialogOptions = {
      title: "Save chat transcript",
      defaultPath: `${cleanName || "Conversation"} - Fern chat.md`,
      filters: [{ name: "Markdown", extensions: ["md"] }],
      properties: ["showOverwriteConfirmation"],
    };
    const owner = BrowserWindow.fromWebContents(event.sender);
    const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return false;

    const { mkdtemp, rename, rm, writeFile } = await import("node:fs/promises");
    const temporary = await mkdtemp(join(dirname(result.filePath), ".fern-transcript-"));
    try {
      const staged = join(temporary, "chat.md");
      await writeFile(staged, markdown, "utf8");
      await rename(staged, result.filePath);
      return true;
    } finally {
      await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  registerWorkspaceIpc(workspaces, () => mainWindow);

  ipcMain.handle("studio:clear-web-cache", async (event) => {
    assertMainFrame(event);
    await Promise.all([
      event.sender.session.clearCache(),
      event.sender.session.clearStorageData({
        storages: ["serviceworkers", "cachestorage"],
      }),
    ]);
  });

  ipcMain.handle("studio:open-outputs-folder", async (event) => {
    assertMainFrame(event);
    const error = await shell.openPath(getOutputsDir());
    if (error) throw new Error(error);
    return "";
  });

  ipcMain.handle(
    "studio:open-output-image",
    async (event, imageName: unknown) => {
      assertMainFrame(event);
      if (
        typeof imageName !== "string" ||
        !imageName ||
        /[\\/]/.test(imageName) ||
        !imageName.toLowerCase().endsWith(".png")
      )
        throw new Error("Invalid image name.");
      const filePath = join(getOutputsDir(), imageName);
      const error = await shell.openPath(filePath);
      if (error) throw new Error(error);
      return "";
    },
  );

  ipcMain.handle(
    "studio:delete-output-image",
    async (event, imageName: unknown) => {
      assertMainFrame(event);
      if (
        typeof imageName !== "string" ||
        !imageName ||
        /[\\/]/.test(imageName) ||
        !imageName.toLowerCase().endsWith(".png")
      )
        throw new Error("Invalid image name.");
      await shell.trashItem(join(getOutputsDir(), imageName));
    },
  );

  const audioOutputPath = (audioName: unknown) => {
    if (typeof audioName !== "string" || !/^qwen3-tts-(?:\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.wav$/i.test(audioName))
      throw new Error("Invalid audio output name.");
    return join(getOutputsDir(), audioName);
  };

  ipcMain.handle("studio:open-output-audio", async (event, audioName: unknown) => {
    assertMainFrame(event);
    const error = await shell.openPath(audioOutputPath(audioName));
    if (error) throw new Error(error);
    return "";
  });

  ipcMain.handle("studio:reveal-output-audio", (event, audioName: unknown) => {
    assertMainFrame(event);
    shell.showItemInFolder(audioOutputPath(audioName));
  });

  ipcMain.handle("studio:delete-output-audio", async (event, audioName: unknown) => {
    assertMainFrame(event);
    const path = audioOutputPath(audioName);
    if (existsSync(path)) await shell.trashItem(path);
  });

  ipcMain.handle("studio:save-output-audio", async (event, audioName: unknown) => {
    assertMainFrame(event);
    const sourcePath = audioOutputPath(audioName);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = {
      title: "Save audio take",
      defaultPath: audioName as string,
      filters: [{ name: "WAV Audio", extensions: ["wav"] }],
    };
    const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    if (resolve(result.filePath).toLowerCase() !== resolve(sourcePath).toLowerCase()) {
      const { copyFile } = await import("node:fs/promises");
      await copyFile(sourcePath, result.filePath);
    }
    return result.filePath;
  });

  ipcMain.handle("studio:save-output-video", async (event, name: unknown) => {
    assertMainFrame(event);
    if (typeof name !== "string" || !/^wan-\d{13}-[a-f0-9]{8}\.webm$/.test(name)) {
      throw new Error("Invalid video output name.");
    }
    const source = join(getOutputsDir(), name);
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = { title: "Save video", defaultPath: name, filters: [{ name: "WebM Video", extensions: ["webm"] }] };
    const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    if (resolve(result.filePath).toLowerCase() !== resolve(source).toLowerCase()) {
      const { copyFile } = await import("node:fs/promises");
      await copyFile(source, result.filePath);
    }
    return result.filePath;
  });

  ipcMain.handle("studio:pick-reference-image", async (event) => {
    assertMainFrame(event);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const result = window
      ? await dialog.showOpenDialog(window, {
          title: "Choose reference image",
          properties: ["openFile"],
          filters: [
            { name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] },
          ],
        })
      : await dialog.showOpenDialog({
          title: "Choose reference image",
          properties: ["openFile"],
          filters: [
            { name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] },
          ],
        });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    const picked = resolve(result.filePaths[0]);
    approvedReferenceFiles.add(picked);
    return picked;
  });

  ipcMain.handle("studio:pick-lora-files", async (event) => {
    assertMainFrame(event);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = {
      title: "Choose LoRA files",
      properties: ["openFile", "multiSelections"] as Array<"openFile" | "multiSelections">,
      filters: [{ name: "LoRA safetensors", extensions: ["safetensors"] }],
    };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle("studio:pick-text-model-folder", async (event) => {
    assertMainFrame(event);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = {
      title: "Choose an OpenVINO text model folder",
      properties: ["openDirectory"] as Array<"openDirectory">,
    };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  });

  ipcMain.handle("studio:pick-gguf-files", async (event) => {
    assertMainFrame(event);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = {
      title: "Choose a GGUF model and optional vision projector",
      properties: ["openFile", "multiSelections"] as Array<"openFile" | "multiSelections">,
      filters: [{ name: "GGUF", extensions: ["gguf"] }],
    };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle("studio:pick-custom-image-model", async (event, kind: unknown) => {
    assertMainFrame(event);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options: OpenDialogOptions = kind === "gguf"
      ? { title: "Choose an SDXL GGUF model", properties: ["openFile"], filters: [{ name: "GGUF", extensions: ["gguf"] }] }
      : { title: "Choose an OpenVINO image model export folder", properties: ["openDirectory"] };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  });

  ipcMain.on("studio:request-api-base-url", (event) => {
    if (backend && backendReady) {
      event.sender.send("studio:api-base-url", backend.baseUrl);
    } else if (backendFailure) {
      event.sender.send("studio:backend-error", backendFailure.message, backendFailure.stage);
    }
  });

  ipcMain.handle(
    "studio:read-file-as-data-url",
    async (event, filePath: string) => {
      assertMainFrame(event);
      if (typeof filePath !== "string" || !filePath.trim()) {
        throw new Error("Invalid reference image path.");
      }
      const { readFile, realpath, stat } = await import("node:fs/promises");
      const normalized = resolve(filePath);
      const realTarget = await realpath(normalized);
      const outputsDir = resolve(getOutputsDir());
      let realOutputs = outputsDir;
      try {
        realOutputs = await realpath(outputsDir);
      } catch {
        // outputs dir may not exist yet
      }
      const sep = process.platform === "win32" ? "\\" : "/";
      const inOutputs = realTarget.toLowerCase().startsWith((realOutputs + sep).toLowerCase());
      if (!approvedReferenceFiles.has(normalized) && !approvedReferenceFiles.has(realTarget) && !inOutputs) {
        throw new Error("Choose a reference image through the file picker.");
      }
      const ext = extname(realTarget).toLowerCase();
      if (!ALLOWED_REFERENCE_EXTENSIONS.has(ext)) {
        throw new Error("Choose a PNG, JPEG, or WebP reference image.");
      }
      const info = await stat(realTarget);
      if (!info.isFile() || info.size > MAX_REFERENCE_FILE_BYTES) {
        throw new Error("Reference images must be 25 MB or smaller.");
      }
      const data = await readFile(realTarget);
      const mime =
        ext === ".png"
          ? "image/png"
          : ext === ".webp"
            ? "image/webp"
            : "image/jpeg";
      return `data:${mime};base64,${data.toString("base64")}`;
    },
  );

  ipcMain.handle("studio:save-image-as", async (event, defaultName: string) => {
    assertMainFrame(event);
    const safeName = (typeof defaultName === "string" ? defaultName : "fern-image.png")
      .replace(/^.*[\\/]/, "")
      .replace(/[<>:"|?*\x00-\x1f]/g, "")
      .trim() || "fern-image.png";
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const result = window
      ? await dialog.showSaveDialog(window, {
          title: "Save generated image",
          defaultPath: safeName,
          filters: [{ name: "PNG Image", extensions: ["png"] }],
        })
      : await dialog.showSaveDialog({
          title: "Save generated image",
          defaultPath: safeName,
          filters: [{ name: "PNG Image", extensions: ["png"] }],
        });

    if (result.canceled || !result.filePath) {
      return null;
    }

    const chosen = resolve(result.filePath);
    approvedSaveImageTargets.add(chosen);
    return chosen;
  });

  ipcMain.handle(
    "studio:write-image-file",
    async (event, targetPath: string, sourceUrl: string) => {
      assertMainFrame(event);
      if (typeof targetPath !== "string" || typeof sourceUrl !== "string") {
        throw new Error("Invalid image save request.");
      }
      const normalizedTarget = resolve(targetPath);
      if (!approvedSaveImageTargets.delete(normalizedTarget)) {
        throw new Error("Choose a destination with the Save dialog first.");
      }
      if (!backend || !backendReady) {
        throw new Error("Fern’s local service is not ready.");
      }
      const allowedPrefix = `${backend.baseUrl}/`;
      if (!sourceUrl.startsWith(allowedPrefix)) {
        throw new Error("Images can only be saved from Fern’s local service.");
      }
      const parsed = new URL(sourceUrl);
      if (!parsed.pathname.startsWith("/outputs/") && !parsed.pathname.startsWith("/references/")) {
        throw new Error("Unsupported local image source.");
      }
      const response = await fetch(parsed.toString(), {
        headers: { Authorization: `Bearer ${backend.authToken}` },
      });
      if (!response.ok) {
        throw new Error(`Could not download image (${response.status}).`);
      }
      const { writeFile } = await import("node:fs/promises");
      const buffer = Buffer.from(await response.arrayBuffer());
      await writeFile(normalizedTarget, buffer);
      return normalizedTarget;
    },
  );

  ipcMain.handle("studio:quick-chat-toggle", (event) => {
    assertMainFrame(event);
    toggleQuickChatWindow();
  });
  ipcMain.handle("studio:quick-chat-hide", (event) => {
    assertMainFrame(event);
    if (quickChatWindow && !quickChatWindow.isDestroyed()) quickChatWindow.hide();
  });
  ipcMain.handle("studio:quick-chat-open-main", (event, draft?: string) => {
    assertMainFrame(event);
    if (quickChatWindow && !quickChatWindow.isDestroyed()) quickChatWindow.hide();
    showMainWindow();
    const payload = typeof draft === "string" ? draft : undefined;
    if (mainWindow && !mainWindow.isDestroyed()) {
      const target = mainWindow;
      if (target.webContents.isLoading()) {
        target.webContents.once("did-finish-load", () => {
          if (!target.isDestroyed()) {
            target.webContents.send("studio:quick-chat-handoff", payload);
          }
        });
      } else {
        target.webContents.send("studio:quick-chat-handoff", payload);
      }
    }
  });
  ipcMain.handle("studio:get-tray-pref", (event) => {
    assertMainFrame(event);
    return keepInTray;
  });
  ipcMain.handle("studio:set-tray-pref", (event, enabled: boolean) => {
    assertMainFrame(event);
    keepInTray = Boolean(enabled);
    saveDesktopPrefs();
    rebuildTrayMenu();
    return keepInTray;
  });
  ipcMain.handle("studio:check-updates", (event) => {
    assertMainFrame(event);
    return checkForAppUpdates();
  });
  ipcMain.handle("studio:install-update", (event) => {
    assertMainFrame(event);
    return installAppUpdate(() => {
      // Allow before-quit to run graceful backend shutdown without blocking tray-hide.
      keepInTray = false;
    });
  });
  ipcMain.handle("studio:get-update-state", (event) => {
    assertMainFrame(event);
    return getUpdateState();
  });

  nativeTheme.on("updated", () => {
    const theme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue;
      window.webContents.send("studio:theme-changed", theme);
      window.setBackgroundColor(theme === "dark" ? "#161616" : "#ffffff");
      if (process.platform === "win32" && window === mainWindow) {
        window.setTitleBarOverlay({
          color: "#00000000",
          symbolColor: theme === "dark" ? "#ededed" : "#171717",
          height: 44,
        });
      }
    }
  });
}

async function bootstrap(): Promise<void> {
  app.setName("Fern");
  app.setAppUserModelId("ai.intel-iris.studio");

  // Honor an explicit profile for isolated runs; normal upgrades preserve the
  // existing data profile and its models, outputs, and preferences.
  const profileOverride = app.commandLine.getSwitchValue("user-data-dir");
  if (profileOverride) {
    app.setPath("userData", resolve(profileOverride));
  } else if (app.isPackaged) {
    app.setPath("userData", resolveDataProfile(app.getPath("appData")));
  }

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  // This affects Electron's interface. Inference picks its device in the local service.
  if (app.commandLine.hasSwitch("fern-software-rendering")) {
    app.disableHardwareAcceleration();
  }

  app.on("second-instance", () => {
    showMainWindow();
  });

  await app.whenReady();

  let setupWindow: BrowserWindow | null = null;
  try {
    workspaces = new WorkspaceProfiles(app.getPath("userData"));
    try {
      await workspaces.load();
    } catch (error) {
      console.warn("Could not load recovered workspaces:", error);
      workspaces.keepOriginalAvailable();
    }
    await resolveProjectRoot(workspaces.directory);
    // Pacman installs Linux's runtime in place; Windows extracts it per profile.
    if (app.isPackaged && process.platform === "win32") {
      setupWindow = await ensureFirstRunSetup();
    }
  } catch (error) {
    if (error instanceof RuntimeSetupCancelled) { app.quit(); return; }
    console.error("Fern runtime setup failed:", error);
    if (process.env.FERN_E2E_HEADLESS !== "1") dialog.showErrorBox(
      "Fern",
      error instanceof Error
        ? error.message
        : "Could not complete first-run setup.",
    );
    app.quit();
    return;
  }

  buildMenu();
  registerIpc();

  const allowWallpaperConnection = app.isPackaged && !profileOverride;
  ipcMain.handle("studio:retry-backend", (event) => {
    assertMainFrame(event);
    return startBackend(allowWallpaperConnection);
  });
  // Start the Python local service in parallel with BrowserWindow creation.
  void startBackend(allowWallpaperConnection);
  mainWindow = createWindow();
  if (setupWindow && !setupWindow.isDestroyed()) setupWindow.close();

  if (process.env.FERN_E2E_HEADLESS !== "1") {
    loadDesktopPrefs();
    ensureTray();
    void initAutoUpdater();
    setTimeout(() => {
      if (!isShuttingDown && !quickChatWindow && (mainWindow || keepInTray)) {
        quickChatWindow = createQuickChatWindow();
      }
    }, 1500);
    try {
      globalShortcut.register("CommandOrControl+Shift+Space", () => {
        toggleQuickChatWindow();
      });
    } catch {
      // Ignore shortcut conflicts with other desktop utilities.
    }
  }

  app.on("activate", () => {
    if ((!mainWindow || mainWindow.isDestroyed()) && !isShuttingDown) {
      showMainWindow();
    }
  });
}

async function shutdown(): Promise<void> {
  if (shutdownPromise) {
    return shutdownPromise;
  }
  isShuttingDown = true;
  shutdownPromise = (async () => {
    try {
      globalShortcut.unregisterAll();
    } catch {
      // Ignore shutdown errors before app ready.
    }
    if (quickChatWindow && !quickChatWindow.isDestroyed()) {
      quickChatWindow.destroy();
      quickChatWindow = null;
    }
    if (appTray && !appTray.isDestroyed()) {
      appTray.destroy();
      appTray = null;
    }
    removeWallpaperConnection?.();
    backendReady = false;
    if (backend) {
      await backend.stop();
      backend = null;
    }
    shutdownComplete = true;
  })();
  return shutdownPromise;
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    void shutdown().finally(() => app.quit());
  }
});

app.on("before-quit", (event) => {
  if (!shutdownComplete) {
    event.preventDefault();
    void shutdown().finally(() => app.quit());
  }
});

void bootstrap().catch(async (error) => {
  console.error(error);
  await dialog.showErrorBox(
    "Fern",
    error instanceof Error ? error.message : "Failed to start the desktop app.",
  );
  app.quit();
});
