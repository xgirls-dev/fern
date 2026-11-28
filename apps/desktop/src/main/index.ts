import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  screen,
  shell,
  type OpenDialogOptions,
} from "electron";
import { PythonBackend } from "./python-backend";
import { resolveDataProfile } from "./data-profile";
import { installEditorContextMenu } from "./editor-context-menu";
import { ensureFirstRunSetup, RuntimeSetupCancelled } from "./first-run-setup";
import { registerWorkspaceIpc } from "./workspace-backup";
import { WorkspaceProfiles } from "./workspace-profiles";
import { publishWallpaperConnection } from "./wallpaper-connection";
import { getAppIconPath, getOutputsDir, resolveProjectRoot } from "./paths";
import type { BackendFailure, BackendFailureStage } from "../preload/types";

const isDev = !app.isPackaged;
let mainWindow: BrowserWindow | null = null;
let backend: PythonBackend | null = null;
let backendReady = false;
let backendFailure: BackendFailure | null = null;
let backendStartup: Promise<void> | null = null;
let isShuttingDown = false;
let workspaces: WorkspaceProfiles;
let removeWallpaperConnection: (() => void) | undefined;

async function allocatePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolve());
  });
  const address = probe.address();
  if (!address || typeof address === "string") {
    probe.close();
    throw new Error("Could not allocate a local backend port.");
  }
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    probe.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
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
      await backend?.stop();
      const port = await allocatePort();
      if (isShuttingDown) return;
      const current = new PythonBackend(port, () => {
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
          removeWallpaperConnection = publishWallpaperConnection(port, getOutputsDir());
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
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#212121" : "#fafafa",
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
      sandbox: false,
      devTools: isDev,
      spellcheck: true,
    },
  });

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
    if (apiBaseUrl && !window.isDestroyed()) {
      window.webContents.send("studio:api-base-url", apiBaseUrl);
    }
  };

  window.webContents.on("did-finish-load", () => {
    if (apiBaseUrl && !window.isDestroyed()) {
      window.webContents.send("studio:api-base-url", apiBaseUrl);
    }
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
    void shell.openExternal(url);
    return { action: "deny" };
  });

  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  return window;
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

  ipcMain.handle("studio:get-theme", () => {
    return nativeTheme.shouldUseDarkColors ? "dark" : "light";
  });

  ipcMain.handle(
    "studio:set-theme",
    (_event, theme: "light" | "dark" | "system") => {
      nativeTheme.themeSource = theme;
      return nativeTheme.shouldUseDarkColors ? "dark" : "light";
    },
  );

  ipcMain.handle("studio:window-minimize", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipcMain.handle("studio:window-is-maximized", (event) =>
    BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false,
  );

  ipcMain.handle("studio:window-toggle-maximize", (event) => {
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
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  ipcMain.handle("studio:open-application-menu", (event, left: number, bottom: number) => {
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

  ipcMain.handle("studio:copy-text", (_event, text: string) => {
    clipboard.writeText(text);
  });

  ipcMain.handle("studio:save-chat-transcript", async (event, title: unknown, markdown: unknown) => {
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
    await Promise.all([
      event.sender.session.clearCache(),
      event.sender.session.clearStorageData({
        storages: ["serviceworkers", "cachestorage"],
      }),
    ]);
  });

  ipcMain.handle("studio:open-outputs-folder", async () => {
    const error = await shell.openPath(getOutputsDir());
    if (error) throw new Error(error);
    return "";
  });

  ipcMain.handle("studio:open-path", async (_event, filePath: string) => {
    return shell.openPath(filePath);
  });

  ipcMain.handle(
    "studio:open-output-image",
    async (_event, imageName: string) => {
      if (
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
    async (_event, imageName: string) => {
      if (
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

  ipcMain.handle("studio:open-output-audio", async (_event, audioName: unknown) => {
    const error = await shell.openPath(audioOutputPath(audioName));
    if (error) throw new Error(error);
    return "";
  });

  ipcMain.handle("studio:reveal-output-audio", (_event, audioName: unknown) => {
    shell.showItemInFolder(audioOutputPath(audioName));
  });

  ipcMain.handle("studio:delete-output-audio", async (_event, audioName: unknown) => {
    const path = audioOutputPath(audioName);
    if (existsSync(path)) await shell.trashItem(path);
  });

  ipcMain.handle("studio:save-output-audio", async (event, audioName: unknown) => {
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

  ipcMain.handle(
    "studio:show-image-in-folder",
    async (_event, filePath: string) => {
      shell.showItemInFolder(filePath);
    },
  );

  ipcMain.handle("studio:pick-reference-image", async (event) => {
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

    return result.filePaths[0];
  });

  ipcMain.handle("studio:pick-lora-files", async (event) => {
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
    async (_event, filePath: string) => {
      const { readFile } = await import("node:fs/promises");
      const { extname } = await import("node:path");
      const data = await readFile(filePath);
      const ext = extname(filePath).toLowerCase();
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
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const result = window
      ? await dialog.showSaveDialog(window, {
          title: "Save generated image",
          defaultPath: defaultName,
          filters: [{ name: "PNG Image", extensions: ["png"] }],
        })
      : await dialog.showSaveDialog({
          title: "Save generated image",
          defaultPath: defaultName,
          filters: [{ name: "PNG Image", extensions: ["png"] }],
        });

    if (result.canceled || !result.filePath) {
      return null;
    }

    return result.filePath;
  });

  ipcMain.handle(
    "studio:write-image-file",
    async (_event, targetPath: string, sourceUrl: string) => {
      const response = await fetch(sourceUrl);
      if (!response.ok) {
        throw new Error(`Could not download image (${response.status}).`);
      }
      const { writeFile } = await import("node:fs/promises");
      const buffer = Buffer.from(await response.arrayBuffer());
      await writeFile(targetPath, buffer);
      return targetPath;
    },
  );

  nativeTheme.on("updated", () => {
    const theme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send("studio:theme-changed", theme);
      window.setBackgroundColor(theme === "dark" ? "#212121" : "#fafafa");
      if (process.platform === "win32") {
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
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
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

  mainWindow = createWindow();
  if (setupWindow && !setupWindow.isDestroyed()) setupWindow.close();
  const allowWallpaperConnection = app.isPackaged && !profileOverride;
  ipcMain.handle("studio:retry-backend", () => startBackend(allowWallpaperConnection));
  void startBackend(allowWallpaperConnection);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && backend) {
      mainWindow = createWindow(backendReady ? backend.baseUrl : undefined);
    }
  });
}

async function shutdown(): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  removeWallpaperConnection?.();
  backendReady = false;
  if (backend) {
    await backend.stop();
    backend = null;
  }
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    void shutdown().finally(() => app.quit());
  }
});

app.on("before-quit", (event) => {
  if (!isShuttingDown) {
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
