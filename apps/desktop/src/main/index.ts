import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  powerMonitor,
  screen,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
  type Session,
  type WebContents,
} from "electron";
import { PythonBackend } from "./python-backend";
import { resolveDataProfile } from "./data-profile";
import { installEditorContextMenu } from "./editor-context-menu";
import { ensureFirstRunSetup, RuntimeSetupCancelled } from "./first-run-setup";
import { initMainLogging, logMain } from "./logger";
import { registerWorkspaceIpc } from "./workspace-backup";
import { WorkspaceProfiles } from "./workspace-profiles";
import { publishWallpaperConnection } from "./wallpaper-connection";
import { getAppIconPath, getOutputsDir, resolveProjectRoot } from "./paths";
import { checkForAppUpdates, getUpdateState, initAutoUpdater, installAppUpdate } from "./updater";
import type { BackendFailure, BackendFailureStage, QuickChatHandoff } from "../preload/types";

const isDev = !app.isPackaged;
const isCaseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";
const MIN_ZOOM_LEVEL = -3;
const MAX_ZOOM_LEVEL = 4;
const QUICK_CHAT_WIDTH = 660;
const QUICK_CHAT_HEIGHT = 430;
let mainWindow: BrowserWindow | null = null;
let quickChatWindow: BrowserWindow | null = null;
let appTray: Tray | null = null;
let keepInTray = false;
let appInitialized = false;
let pendingSecondInstance = false;

function clampZoomLevel(level: number): number {
  return Math.min(MAX_ZOOM_LEVEL, Math.max(MIN_ZOOM_LEVEL, level));
}

function isUncPath(filePath: string): boolean {
  return filePath.startsWith("\\\\") || filePath.startsWith("//");
}

function assertNotUncPath(filePath: string, label: string): string {
  if (isUncPath(filePath)) {
    throw new Error(`Network paths cannot be used for ${label}.`);
  }
  return filePath;
}

function isPathWithin(childPath: string, parentPath: string): boolean {
  const sep = process.platform === "win32" ? "\\" : "/";
  const prefix = parentPath.endsWith(sep) ? parentPath : parentPath + sep;
  if (isCaseInsensitiveFs) {
    return childPath.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return childPath.startsWith(prefix);
}

function pathsEqual(a: string, b: string): boolean {
  return isCaseInsensitiveFs ? a.toLowerCase() === b.toLowerCase() : a === b;
}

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
const MAX_APPROVED_REFERENCE_FILES = 256;
const MAX_APPROVED_SAVE_TARGETS = 64;
const MAX_SAVE_IMAGE_BYTES = 64 * 1024 * 1024;
const ALLOWED_REFERENCE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const ALLOWED_SESSION_PERMISSIONS = new Set(["media", "microphone", "clipboard-sanitized-write"]);

function trackCappedSet(set: Set<string>, value: string, maxEntries: number): void {
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > maxEntries) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function assertMainFrame(event: IpcMainInvokeEvent): void {
  if (event.senderFrame !== event.sender.mainFrame) {
    throw new Error("IPC calls are only allowed from the main Fern frame.");
  }
}

function assertMainWindow(event: IpcMainInvokeEvent): void {
  assertMainFrame(event);
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error("This action is only allowed from the main Fern window.");
  }
}

function getPackagedRendererUrl(filename: "index.html" | "artifact-sandbox.html"): string {
  return pathToFileURL(join(__dirname, "../renderer", filename)).href;
}

function stripUrlSuffix(rawUrl: string): string {
  return rawUrl.split("#")[0].split("?")[0];
}

function urlsEqual(a: string, b: string): boolean {
  return isCaseInsensitiveFs ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isKnownStudioWebContents(wc: WebContents | null | undefined): boolean {
  if (!wc || wc.isDestroyed()) return false;
  return Boolean(
    (mainWindow && !mainWindow.isDestroyed() && wc === mainWindow.webContents)
    || (quickChatWindow && !quickChatWindow.isDestroyed() && wc === quickChatWindow.webContents),
  );
}

function isAllowedAppOrigin(rawUrl: string | undefined): boolean {
  if (!rawUrl || rawUrl === "null") return false;
  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    try {
      return new URL(rawUrl).origin === new URL(process.env.ELECTRON_RENDERER_URL).origin;
    } catch {
      return false;
    }
  }
  return urlsEqual(stripUrlSuffix(rawUrl), getPackagedRendererUrl("index.html"));
}

function isAllowedNavigationTarget(targetUrl: string): boolean {
  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    try {
      return new URL(targetUrl).origin === new URL(process.env.ELECTRON_RENDERER_URL).origin;
    } catch {
      return false;
    }
  }
  return urlsEqual(stripUrlSuffix(targetUrl), getPackagedRendererUrl("index.html"));
}

function isAllowedSubframeNavigationTarget(targetUrl: string): boolean {
  if (targetUrl === "about:blank") return true;
  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    try {
      return new URL(targetUrl).origin === new URL(process.env.ELECTRON_RENDERER_URL).origin;
    } catch {
      return false;
    }
  }
  const base = stripUrlSuffix(targetUrl);
  return urlsEqual(base, getPackagedRendererUrl("artifact-sandbox.html"))
    || urlsEqual(base, getPackagedRendererUrl("index.html"));
}

async function resolveContainedOutputFile(name: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  const outputsDir = resolve(getOutputsDir());
  const target = resolve(outputsDir, name);
  const realOutputs = await realpath(outputsDir).catch(() => outputsDir);
  const realTarget = await realpath(target);
  if (!isPathWithin(realTarget, realOutputs)) {
    throw new Error("File is outside Fern’s outputs directory.");
  }
  return realTarget;
}

function attachBackendAuth(session: Session): void {
  if (authenticatedSessions.has(session)) return;
  authenticatedSessions.add(session);
  session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const allowed = ALLOWED_SESSION_PERMISSIONS.has(permission)
      && isKnownStudioWebContents(webContents)
      && details.isMainFrame !== false
      && details.requestingUrl !== "null"
      && isAllowedAppOrigin(details.requestingUrl);
    callback(allowed);
  });
  session.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (!ALLOWED_SESSION_PERMISSIONS.has(permission) || !isKnownStudioWebContents(webContents)) {
      return false;
    }
    if (details?.isMainFrame === false || requestingOrigin === "null") {
      return false;
    }
    if (isDev && process.env.ELECTRON_RENDERER_URL) {
      return isAllowedAppOrigin(requestingOrigin || webContents?.getURL());
    }
    if (requestingOrigin && requestingOrigin !== "file://" && requestingOrigin !== "file:///") {
      return isAllowedAppOrigin(requestingOrigin);
    }
    return isAllowedAppOrigin(webContents?.getURL());
  });
  session.webRequest.onBeforeSendHeaders(
    { urls: ["http://127.0.0.1:*/*"] },
    (details, callback) => {
      const isKnownSender = Boolean(
        (mainWindow && !mainWindow.isDestroyed() && details.webContentsId === mainWindow.webContents.id)
        || (quickChatWindow && !quickChatWindow.isDestroyed() && details.webContentsId === quickChatWindow.webContents.id),
      );
      const isMainFrameRequest = !details.frame || details.frame.top === details.frame;
      if (isKnownSender && isMainFrameRequest && backend && backend.port > 0 && details.url.startsWith(`${backend.baseUrl}/`)) {
        details.requestHeaders["Authorization"] = `Bearer ${backend.authToken}`;
      }
      callback({ requestHeaders: details.requestHeaders });
    },
  );
  session.on("will-download", (_event, item) => {
    const url = item.getURL();
    const fromBackend = Boolean(backend && backend.port > 0 && url.startsWith(`${backend.baseUrl}/`));
    if (!fromBackend && !url.startsWith("blob:")) {
      item.cancel();
    }
  });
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
    window.webContents.setZoomLevel(clampZoomLevel(currentLevel + (zoomIn ? 0.5 : -0.5)));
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
    if (isAllowedNavigationTarget(targetUrl)) return;
    event.preventDefault();
  });

  window.webContents.on("will-frame-navigate", (details) => {
    const allowed = details.isMainFrame
      ? isAllowedNavigationTarget(details.url)
      : isAllowedSubframeNavigationTarget(details.url);
    if (!allowed) details.preventDefault();
  });

  let lastRendererRecovery = -Infinity;
  const openRenderer = () => {
    void loadApp().catch((error) => {
      if (!window.isDestroyed()) logMain("error", "Could not open Fern's window:", error);
    });
  };
  window.webContents.on("render-process-gone", (_event, details) => {
    if (isShuttingDown || window.isDestroyed() || details.reason === "clean-exit") return;
    logMain("error", `Fern's window process exited (${details.reason}, code ${details.exitCode}).`);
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
  const width = QUICK_CHAT_WIDTH;
  const height = QUICK_CHAT_HEIGHT;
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

  if (process.platform === "darwin") {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }

  attachBackendAuth(win.webContents.session);
  installEditorContextMenu(win);

  win.webContents.on("will-navigate", (event, targetUrl) => {
    if (isAllowedNavigationTarget(targetUrl)) return;
    event.preventDefault();
  });

  win.webContents.on("will-frame-navigate", (details) => {
    const allowed = details.isMainFrame
      ? isAllowedNavigationTarget(details.url)
      : isAllowedSubframeNavigationTarget(details.url);
    if (!allowed) details.preventDefault();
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
  let lastQuickChatRecovery = -Infinity;
  const openQuickChat = () => {
    void loadQuickChat().catch((error) => {
      if (!win.isDestroyed()) logMain("error", "Could not load Quick-Chat window:", error);
    });
  };
  win.webContents.on("render-process-gone", (_event, details) => {
    if (isShuttingDown || win.isDestroyed() || details.reason === "clean-exit") return;
    logMain("error", `Quick-Chat renderer exited (${details.reason}, code ${details.exitCode}).`);
    const now = performance.now();
    if (now - lastQuickChatRecovery < 30_000) return;
    lastQuickChatRecovery = now;
    openQuickChat();
  });
  openQuickChat();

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
  let createdNow = false;
  if (!quickChatWindow || quickChatWindow.isDestroyed()) {
    quickChatWindow = createQuickChatWindow();
    createdNow = true;
  }
  const win = quickChatWindow;
  if (!createdNow && win.isVisible()) {
    win.hide();
    return;
  }
  const reveal = () => {
    if (isShuttingDown || win.isDestroyed()) return;
    const cursorPoint = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPoint);
    const x = Math.round(display.workArea.x + (display.workArea.width - QUICK_CHAT_WIDTH) / 2);
    const y = Math.round(display.workArea.y + Math.min(140, display.workArea.height * 0.14));
    win.setBounds({ x, y, width: QUICK_CHAT_WIDTH, height: QUICK_CHAT_HEIGHT }, false);
    win.show();
    win.focus();
  };
  if (createdNow && win.webContents.isLoading()) {
    win.webContents.once("did-finish-load", reveal);
  } else {
    reveal();
  }
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow(backendReady && backend ? backend.baseUrl : undefined);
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
    if (process.platform === "darwin") {
      // Keep the full-color 18x18 mark instead of marking an opaque color PNG as a template image.
      const trayIcon = nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 });
      appTray = new Tray(trayIcon);
    } else {
      appTray = new Tray(iconPath);
    }
    appTray.setToolTip("Fern — Local AI Studio");
    if (process.platform === "win32") {
      appTray.on("double-click", () => showMainWindow());
    } else if (process.platform === "linux") {
      appTray.on("click", () => showMainWindow());
    }
    rebuildTrayMenu();
  } catch {
    appTray = null;
  }
}

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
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
        ...(isDev ? [{ role: "toggleDevTools" as const }] : []),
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
          clampZoomLevel(contents.getZoomLevel() + (action === "in" ? 0.5 : -0.5)),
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
    assertMainWindow(event);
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
    assertMainWindow(event);
    await Promise.all([
      event.sender.session.clearCache(),
      event.sender.session.clearStorageData({
        storages: ["serviceworkers", "cachestorage"],
      }),
    ]);
  });

  ipcMain.handle("studio:open-outputs-folder", async (event) => {
    assertMainWindow(event);
    const error = await shell.openPath(getOutputsDir());
    if (error) throw new Error(error);
    return "";
  });

  ipcMain.handle(
    "studio:open-output-image",
    async (event, imageName: unknown) => {
      assertMainWindow(event);
      if (
        typeof imageName !== "string" ||
        !imageName ||
        /[\\/]/.test(imageName) ||
        !imageName.toLowerCase().endsWith(".png")
      )
        throw new Error("Invalid image name.");
      const filePath = await resolveContainedOutputFile(imageName);
      const error = await shell.openPath(filePath);
      if (error) throw new Error(error);
      return "";
    },
  );

  ipcMain.handle(
    "studio:delete-output-image",
    async (event, imageName: unknown) => {
      assertMainWindow(event);
      if (
        typeof imageName !== "string" ||
        !imageName ||
        /[\\/]/.test(imageName) ||
        !imageName.toLowerCase().endsWith(".png")
      )
        throw new Error("Invalid image name.");
      const filePath = await resolveContainedOutputFile(imageName);
      await shell.trashItem(filePath);
    },
  );

  const audioOutputPath = (audioName: unknown) => {
    if (typeof audioName !== "string" || !/^qwen3-tts-(?:\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.wav$/i.test(audioName))
      throw new Error("Invalid audio output name.");
    return join(getOutputsDir(), audioName);
  };

  ipcMain.handle("studio:open-output-audio", async (event, audioName: unknown) => {
    assertMainWindow(event);
    audioOutputPath(audioName);
    const realPath = await resolveContainedOutputFile(audioName as string);
    const error = await shell.openPath(realPath);
    if (error) throw new Error(error);
    return "";
  });

  ipcMain.handle("studio:reveal-output-audio", async (event, audioName: unknown) => {
    assertMainWindow(event);
    audioOutputPath(audioName);
    shell.showItemInFolder(await resolveContainedOutputFile(audioName as string));
  });

  ipcMain.handle("studio:delete-output-audio", async (event, audioName: unknown) => {
    assertMainWindow(event);
    const path = audioOutputPath(audioName);
    if (existsSync(path)) {
      const realPath = await resolveContainedOutputFile(audioName as string);
      await shell.trashItem(realPath);
    }
  });

  ipcMain.handle("studio:save-output-audio", async (event, audioName: unknown) => {
    assertMainWindow(event);
    audioOutputPath(audioName);
    const sourcePath = await resolveContainedOutputFile(audioName as string);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = {
      title: "Save audio take",
      defaultPath: audioName as string,
      filters: [{ name: "WAV Audio", extensions: ["wav"] }],
    };
    const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    if (!pathsEqual(resolve(result.filePath), resolve(sourcePath))) {
      const { copyFile } = await import("node:fs/promises");
      await copyFile(sourcePath, result.filePath);
    }
    return result.filePath;
  });

  ipcMain.handle("studio:save-output-video", async (event, name: unknown) => {
    assertMainWindow(event);
    if (typeof name !== "string" || !/^wan-\d{13}-[a-f0-9]{8}\.(mp4|webm)$/.test(name)) {
      throw new Error("Invalid video output name.");
    }
    const source = await resolveContainedOutputFile(name);
    const owner = BrowserWindow.fromWebContents(event.sender);
    const isMp4 = name.endsWith(".mp4");
    const options = {
      title: "Save video",
      defaultPath: name,
      filters: [
        isMp4 ? { name: "MP4 Video", extensions: ["mp4"] } : { name: "WebM Video", extensions: ["webm"] },
      ],
    };
    const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    if (!pathsEqual(resolve(result.filePath), resolve(source))) {
      const { copyFile } = await import("node:fs/promises");
      await copyFile(source, result.filePath);
    }
    return result.filePath;
  });

  ipcMain.handle("studio:pick-reference-image", async (event) => {
    assertMainWindow(event);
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

    const rawPicked = assertNotUncPath(result.filePaths[0], "reference images");
    const { realpath } = await import("node:fs/promises");
    const picked = await realpath(resolve(rawPicked)).catch(() => resolve(rawPicked));
    trackCappedSet(approvedReferenceFiles, picked, MAX_APPROVED_REFERENCE_FILES);
    return picked;
  });

  ipcMain.handle("studio:pick-lora-files", async (event) => {
    assertMainWindow(event);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = {
      title: "Choose LoRA files",
      properties: ["openFile", "multiSelections"] as Array<"openFile" | "multiSelections">,
      filters: [{ name: "LoRA safetensors", extensions: ["safetensors"] }],
    };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (result.canceled) return [];
    return result.filePaths.map((p) => assertNotUncPath(p, "LoRA files"));
  });

  ipcMain.handle("studio:pick-text-model-folder", async (event) => {
    assertMainWindow(event);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = {
      title: "Choose an OpenVINO text model folder",
      properties: ["openDirectory"] as Array<"openDirectory">,
    };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return assertNotUncPath(result.filePaths[0], "text model folders");
  });

  ipcMain.handle("studio:pick-gguf-files", async (event, purpose: unknown) => {
    assertMainWindow(event);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = {
      title: purpose === "relink" ? "Locate the model or its vision projector" : "Choose a GGUF model and optional vision projector",
      properties: ["openFile", "multiSelections"] as Array<"openFile" | "multiSelections">,
      filters: [{ name: "GGUF", extensions: ["gguf"] }],
    };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (result.canceled) return [];
    return result.filePaths.map((p) => assertNotUncPath(p, "GGUF files"));
  });

  ipcMain.handle("studio:pick-custom-image-model", async (event, kind: unknown) => {
    assertMainWindow(event);
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options: OpenDialogOptions = kind === "gguf"
      ? { title: "Choose an SDXL GGUF model", properties: ["openFile"], filters: [{ name: "GGUF", extensions: ["gguf"] }] }
      : { title: "Choose an OpenVINO image model export folder", properties: ["openDirectory"] };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return assertNotUncPath(result.filePaths[0], "custom image models");
  });

  ipcMain.on("studio:request-api-base-url", (event) => {
    if (event.senderFrame !== event.sender.mainFrame) return;
    if (backend && backendReady) {
      event.sender.send("studio:api-base-url", backend.baseUrl);
    } else if (backendFailure) {
      event.sender.send("studio:backend-error", backendFailure.message, backendFailure.stage);
    }
  });

  ipcMain.handle(
    "studio:read-file-as-data-url",
    async (event, filePath: string) => {
      assertMainWindow(event);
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
      const inOutputs = isPathWithin(realTarget, realOutputs);
      if (!approvedReferenceFiles.has(realTarget) && !inOutputs) {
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
    assertMainWindow(event);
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
    trackCappedSet(approvedSaveImageTargets, chosen, MAX_APPROVED_SAVE_TARGETS);
    return chosen;
  });

  ipcMain.handle(
    "studio:write-image-file",
    async (event, targetPath: string, sourceUrl: string) => {
      assertMainWindow(event);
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
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`Could not download image (${response.status}).`);
      }
      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      if (!contentType.startsWith("image/")) {
        throw new Error("Local response is not an image.");
      }
      const declaredLength = Number(response.headers.get("content-length") || "0");
      if (Number.isFinite(declaredLength) && declaredLength > MAX_SAVE_IMAGE_BYTES) {
        throw new Error("Image exceeds the 64 MB export limit.");
      }
      const { mkdtemp, open, rename, rm } = await import("node:fs/promises");
      const tempDir = await mkdtemp(join(dirname(normalizedTarget), ".fern-image-"));
      const stagedPath = join(tempDir, "export.img");
      try {
        const handle = await open(stagedPath, "w");
        let totalBytes = 0;
        try {
          if (response.body) {
            const reader = response.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value) continue;
              totalBytes += value.byteLength;
              if (totalBytes > MAX_SAVE_IMAGE_BYTES) {
                await reader.cancel().catch(() => {});
                throw new Error("Image exceeds the 64 MB export limit.");
              }
              await handle.write(value);
            }
          } else {
            const arrayBuf = await response.arrayBuffer();
            if (arrayBuf.byteLength > MAX_SAVE_IMAGE_BYTES) {
              throw new Error("Image exceeds the 64 MB export limit.");
            }
            await handle.write(Buffer.from(arrayBuf));
          }
        } finally {
          await handle.close();
        }
        await rename(stagedPath, normalizedTarget);
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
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
  ipcMain.handle("studio:quick-chat-open-main", (event, rawPayload?: unknown) => {
    assertMainFrame(event);
    if (quickChatWindow && !quickChatWindow.isDestroyed()) quickChatWindow.hide();
    showMainWindow();
    let payload: string | QuickChatHandoff | undefined;
    if (typeof rawPayload === "string") {
      payload = rawPayload;
    } else if (rawPayload && typeof rawPayload === "object") {
      const candidate = rawPayload as Record<string, unknown>;
      const handoff: QuickChatHandoff = {};
      if (typeof candidate.draft === "string") handoff.draft = candidate.draft;
      if (typeof candidate.prompt === "string") handoff.prompt = candidate.prompt;
      if (typeof candidate.reply === "string") handoff.reply = candidate.reply;
      if (typeof candidate.modelId === "string") handoff.modelId = candidate.modelId;
      if (typeof candidate.openModels === "boolean") handoff.openModels = candidate.openModels;
      payload = handoff;
    }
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
    assertMainWindow(event);
    keepInTray = Boolean(enabled);
    saveDesktopPrefs();
    rebuildTrayMenu();
    return keepInTray;
  });
  ipcMain.handle("studio:check-updates", (event) => {
    assertMainWindow(event);
    return checkForAppUpdates();
  });
  ipcMain.handle("studio:install-update", (event) => {
    assertMainWindow(event);
    const prevKeepInTray = keepInTray;
    return installAppUpdate(
      () => {
        // Allow before-quit to run graceful backend shutdown without blocking tray-hide.
        keepInTray = false;
      },
      () => {
        keepInTray = prevKeepInTray;
      },
    );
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
      window.setBackgroundColor(theme === "dark" ? (window === quickChatWindow ? "#1c1c1c" : "#161616") : "#ffffff");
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

  initMainLogging();

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  // This affects Electron's interface. Inference picks its device in the local service.
  if (app.commandLine.hasSwitch("fern-software-rendering")) {
    app.disableHardwareAcceleration();
  }

  app.on("second-instance", () => {
    if (appInitialized) {
      showMainWindow();
    } else {
      pendingSecondInstance = true;
    }
  });

  await app.whenReady();

  let setupWindow: BrowserWindow | null = null;
  try {
    workspaces = new WorkspaceProfiles(app.getPath("userData"));
    try {
      await workspaces.load();
    } catch (error) {
      logMain("warn", "Could not load recovered workspaces:", error);
      workspaces.keepOriginalAvailable();
    }
    await resolveProjectRoot(workspaces.directory);
    // Pacman installs Linux's runtime in place; Windows extracts it per profile.
    if (app.isPackaged && process.platform === "win32") {
      setupWindow = await ensureFirstRunSetup();
    }
  } catch (error) {
    if (error instanceof RuntimeSetupCancelled) { app.quit(); return; }
    logMain("error", "Fern runtime setup failed:", error);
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
  if (process.env.FERN_E2E_HEADLESS !== "1") {
    loadDesktopPrefs();
  }
  void startBackend(allowWallpaperConnection);
  mainWindow = createWindow();
  appInitialized = true;
  if (pendingSecondInstance) {
    pendingSecondInstance = false;
    showMainWindow();
  }
  if (setupWindow && !setupWindow.isDestroyed()) setupWindow.close();

  if (process.env.FERN_E2E_HEADLESS !== "1") {
    ensureTray();
    void initAutoUpdater().then(() => {
      if (app.isPackaged) {
        setTimeout(() => {
          if (!isShuttingDown) void checkForAppUpdates({ downloadIfAvailable: false });
        }, 6000);
      }
    });
    try {
      globalShortcut.register("CommandOrControl+Shift+Space", () => {
        toggleQuickChatWindow();
      });
    } catch {
      // Ignore shortcut conflicts with other desktop utilities.
    }
  }

  let resumeHealthCheckInFlight = false;
  powerMonitor.on("resume", () => {
    if (isShuttingDown || resumeHealthCheckInFlight || !backend || !backendReady) return;
    const current = backend;
    resumeHealthCheckInFlight = true;
    void (async () => {
      let healthy = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (isShuttingDown || backend !== current) return;
        try {
          const res = await fetch(`${current.baseUrl}/api/health`, {
            headers: { Authorization: `Bearer ${current.authToken}` },
            signal: AbortSignal.timeout(5_000),
          });
          if (res.ok) {
            healthy = true;
            break;
          }
        } catch {
          // Loopback sockets or drivers may still be waking from suspend.
        }
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
      }
      if (!healthy && !isShuttingDown && backend === current) {
        logMain("warn", "Fern local service did not answer after system resume; restarting backend.");
        backendReady = false;
        void startBackend(allowWallpaperConnection);
      }
    })().finally(() => {
      resumeHealthCheckInFlight = false;
    });
  });

  let lastGpuRecovery = -Infinity;
  app.on("child-process-gone", (_event, details) => {
    if (isShuttingDown || details.type !== "GPU") return;
    logMain("warn", `Fern's GPU compositor process exited (${details.reason}, code ${details.exitCode}); recovering UI.`);
    const now = performance.now();
    if (now - lastGpuRecovery < 5_000) return;
    lastGpuRecovery = now;
    setTimeout(() => {
      if (isShuttingDown) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.invalidate();
        mainWindow.webContents.reload();
      }
      if (quickChatWindow && !quickChatWindow.isDestroyed()) {
        quickChatWindow.webContents.invalidate();
        quickChatWindow.webContents.reload();
      }
    }, 600);
  });

  app.on("activate", () => {
    if ((!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) && !isShuttingDown) {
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
    } catch (error) {
      logMain("error", "Error during Fern shutdown:", error);
    } finally {
      shutdownComplete = true;
    }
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

process.on("unhandledRejection", (reason) => {
  logMain("error", "Unhandled promise rejection in Fern main process:", reason);
});

process.on("uncaughtException", (error) => {
  logMain("error", "Uncaught exception in Fern main process:", error);
  if (!isShuttingDown) {
    void shutdown().finally(() => process.exit(1));
  } else {
    process.exit(1);
  }
});

void bootstrap().catch(async (error) => {
  logMain("error", "Fern bootstrap failed:", error);
  await dialog.showErrorBox(
    "Fern",
    error instanceof Error ? error.message : "Failed to start the desktop app.",
  );
  app.quit();
});
