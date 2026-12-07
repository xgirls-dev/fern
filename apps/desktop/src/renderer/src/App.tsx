import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from "react";
import { SlidersHorizontalIcon as SlidersHorizontal } from "@phosphor-icons/react/dist/csr/SlidersHorizontal";
import type { ImageRecord } from "./lib/types";
import { indexChatImageSources, type ChatImageSource, type ChatImageSourceRequest } from "./lib/chatImageSource";
import { PromptComposer } from "./components/PromptComposer";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { fetchDeveloperServer, fetchModelDeck, resolveAssetUrl } from "./lib/api";
import { useStudio } from "./hooks/useStudio";
import { useVideo } from "./hooks/useVideo";
import { readReference } from "./lib/reference";
import { useQwen3Tts } from "./hooks/useQwen3Tts";
import { useTextChat } from "./hooks/useTextChat";
import { createThreadSearchSession } from "./hooks/useThreadSearch";
import { useSidebarLayout } from "./hooks/useSidebarLayout";
import { useComputePreference } from "./hooks/useComputePreference";
import { useFontPreference } from "./hooks/useFontPreference";
import { ActivityTerminal } from "./components/ActivityTerminal";
import { ImageGenerationStatus } from "./components/ImageGenerationStatus";
import { useGenerationActivity } from "./hooks/useGenerationActivity";
import { CommandPalette } from "./components/CommandPalette";
import { ChatModelLoader, type ChatModelLoaderOptions } from "./components/ChatModelLoader";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ShortcutSheet } from "./components/ShortcutSheet";
import { GenerationControls } from "./components/GenerationControls";
import { PreviewMetadataHud } from "./components/PreviewMetadataHud";
import { Lightbox } from "./components/Lightbox";
import { OutputWorkspace } from "./components/OutputWorkspace";
import { LibraryView } from "./components/LibraryView";
import { RuntimeLoadingDialog } from "./components/RuntimeLoadingDialog";
import { SettingsView, type SettingsTab } from "./components/SettingsView";
import { StudioSidebar } from "./components/StudioSidebar";
import { TitleBar } from "./components/TitleBar";
import { WorkspaceThreadTitle } from "./components/WorkspaceThreadTitle";
import { ThreadBrowser, type ThreadBrowserScope } from "./components/ThreadBrowser";
import { Button, IconButton } from "./components/ui/controls";
import type { AppUpdateState } from "../../preload/types";
import { ProgressLabel } from "./components/ui/ProgressLabel";

import { Notifications } from "./components/Notifications";
import { useExternalDownloads } from "./lib/downloadActivity";
import { notify } from "./lib/notifications";
import { validateReference } from "./lib/reference";
import { loadModelSetup, saveModelSetup, type SetupSelection, type SetupTask } from "./lib/modelSetup";
import { hasTextThreadWork, isTextModelInstalling, metalChatDeviceLabel, residentTextModel, resolveTextModel, textModelTransferPercent, textRuntimeIssue,
  type ChatModelLoadSettings } from "./lib/textThreads";
import { hasAudioThreadWork } from "./lib/ttsThreads";
import { chatModelShortcut, loadLastWorkspace, matchesShortcut, saveLastWorkspace, shortcuts } from "./lib/workspaceNavigation";
import { fixedImagePreset, isKleinLoraModel, kleinLoraLabel, maxReferenceImages } from "./lib/imageModels";
import { chatFolderPath } from "./lib/chatFolders";

import {
  loadChatWorkspace,
  loadDeveloperView,
  loadModelsView,
  loadPreferencesView,
  loadQwen3TtsWorkspace,
  loadStorageView,
  loadVideoWorkspace,
  scheduleIdleRouteWarmup,
} from "./lib/routePrefetch";

const StorageView = lazy(() => loadStorageView().then((module) => ({ default: module.StorageView })));
const PreferencesView = lazy(() => loadPreferencesView().then((module) => ({ default: module.PreferencesView })));
const Qwen3TtsWorkspace = lazy(() => loadQwen3TtsWorkspace().then((module) => ({ default: module.Qwen3TtsWorkspace })));
const VideoWorkspace = lazy(() => loadVideoWorkspace().then((module) => ({ default: module.VideoWorkspace })));
const ChatWorkspace = lazy(() => loadChatWorkspace().then((module) => ({ default: module.ChatWorkspace })));
const ModelsView = lazy(() => loadModelsView().then((module) => ({ default: module.ModelsView })));
const DeveloperView = lazy(() => loadDeveloperView().then((module) => ({ default: module.DeveloperView })));

export function App() {
  const compute = useComputePreference();
  const uiFont = useFontPreference();
  const [modelSetup, setModelSetup] = useState(loadModelSetup);
  const [activeSection, setActiveSection] = useState<
    "create" | "tts" | "text" | "video" | "library" | "models" | "settings"
  >(() => modelSetup && modelSetup.viewing !== false ? "models" : loadLastWorkspace());
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const studio = useStudio(compute.device);
  const imageActivity = useGenerationActivity("image", studio.status?.job, studio.resetRevision);
  const imageGpu = window.studio.platform === "darwin" ? "APPLE_GPU" : "INTEL_GPU";
  const imageGpuAvailable = studio.status?.model.adapters?.find((adapter) => adapter.id === imageGpu)?.available;
  const tts = useQwen3Tts(
    studio.ready,
    compute.device,
    activeSection === "tts" || activeSection === "models" || activeSection === "library" ||
      (activeSection === "settings" && settingsTab === "general"),
  );
  const speechActivity = useGenerationActivity("speech", tts.status, studio.resetRevision);
  const text = useTextChat(studio.ready, compute.device, imageGpuAvailable);
  const [modelLoader, setModelLoader] = useState<ChatModelLoaderOptions & { threadId: string }>();
  const [threadSearchSession] = useState(createThreadSearchSession);
  useEffect(() => threadSearchSession.clear, [threadSearchSession]);
  const [threadSearch, setThreadSearch] = useState<{ query: string; scope?: ThreadBrowserScope } | null>(null);
  const [inspectorView, setInspectorView] = useState<
    "settings" | "info" | null
  >(null);
  const inspectorOpen = inspectorView === "settings";
  const renderInfoOpen = inspectorView === "info";
  const setInspectorOpen = (value: boolean | ((open: boolean) => boolean)) =>
    setInspectorView((current) =>
      (typeof value === "function" ? value(current === "settings") : value)
        ? "settings"
        : null,
    );
  const setRenderInfoOpen = (value: boolean | ((open: boolean) => boolean)) =>
    setInspectorView((current) =>
      (typeof value === "function" ? value(current === "info") : value)
        ? "info"
        : null,
    );
  const [lightboxImage, setLightboxImage] = useState<ImageRecord | null>(null);
  const [viewerImages, setViewerImages] = useState<ImageRecord[]>([]);
  const inspectorRef = useRef<HTMLElement>(null);
  const [runtimeDismissed, setRuntimeDismissed] = useState(true);
  const [referenceBusy, setReferenceBusy] = useState(false);
  const attachReference = (dataUrl: string, label: string) => {
    if (studio.referenceLoading) throw new Error("Wait for Fern to finish restoring the references.");
    const limit = maxReferenceImages(studio.settings.model);
    if (limit > 1) {
      const missing = studio.referenceImages.findIndex((reference) => !reference.dataUrl);
      if (missing >= 0) return studio.setReferenceImages(studio.referenceImages.map((reference, index) => index === missing ? { dataUrl, label } : reference));
      if (studio.referenceImages.length >= limit) throw new Error(`Klein accepts up to ${limit} references. Remove an attachment in the composer first.`);
      return studio.setReferenceImages([...studio.referenceImages, { dataUrl, label }]);
    }
    return studio.setReferenceImages([{ dataUrl, label }]);
  };
  const lightboxOpen = Boolean(lightboxImage);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const commandPaletteOrigin = useRef<HTMLElement | null>(null);
  const [shortcutSheetOpen, setShortcutSheetOpen] = useState(false);
  const [developerServerPort, setDeveloperServerPort] = useState<number | null>(null);
  const [deckLoadedCount, setDeckLoadedCount] = useState<number>(0);
  const [visitedSections, setVisitedSections] = useState<Set<typeof activeSection>>(
    () => new Set([activeSection]),
  );
  useEffect(() => {
    setVisitedSections((prev) => {
      if (prev.has(activeSection)) return prev;
      const next = new Set(prev);
      next.add(activeSection);
      return next;
    });
  }, [activeSection]);
  const isMounted = (section: typeof activeSection) => activeSection === section || visitedSections.has(section);
  useEffect(() => {
    if (!studio.ready) return;
    let cancelled = false;
    void fetchModelDeck()
      .then((snap) => { if (!cancelled) setDeckLoadedCount(snap.budget.loadedCount); })
      .catch(() => {});
    void fetchDeveloperServer()
      .then((srv) => { if (!cancelled) setDeveloperServerPort(srv.running ? srv.port : null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [studio.ready, text.status.residentModel?.modelId]);
  const video = useVideo(studio.ready, activeSection === "video" || activeSection === "library", compute.device);
  const videoActivity = useGenerationActivity("video", video.job, studio.resetRevision);
  const [libraryFilter, setLibraryFilter] = useState<"all" | "images" | "videos" | "audio">("all");
  const [updateState, setUpdateState] = useState<AppUpdateState>({ status: "idle" });
  useEffect(() => {
    let active = true;
    void window.studio.getUpdateState?.().then((state) => {
      if (active && state) setUpdateState(state);
    }).catch(() => {});
    const unsubscribe = window.studio.onUpdateStatus?.((state) => {
      if (active) setUpdateState(state);
    });
    return () => {
      active = false;
      if (typeof unsubscribe === "function") unsubscribe();
    };
  }, []);
  const handleCheckUpdates = useCallback(async () => {
    if (!window.studio.checkForUpdates) return;
    try {
      const next = await window.studio.checkForUpdates();
      setUpdateState(next);
      if (next.status === "up-to-date") {
        notify(next.message || `Fern ${next.version ?? ""} is up to date.`);
      } else if (next.status === "error") {
        notify(next.message || "Could not check for updates.", "error");
      } else if (next.status === "available") {
        notify(`Update v${next.version ?? ""} is available — click the update badge to download.`);
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not check for updates.", "error");
    }
  }, []);
  const handleInstallUpdate = useCallback(() => {
    void window.studio.installUpdate?.();
  }, []);
  const libraryAudioTakes = useMemo(() => {
    if (!tts.statusLoaded) return [];
    const existing = tts.availableOutputs;
    return tts.threads
      .flatMap((thread) =>
        thread.outputs.map((out) => ({
          ...out, threadId: thread.id, threadTitle: thread.title,
          unavailable: existing !== null && !existing.has(out.name),
        })),
      )
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }, [tts.availableOutputs, tts.statusLoaded, tts.threads]);
  const audioBusy = tts.jobRunning;
  const [modelCategory, setModelCategory] = useState<"deck" | "text" | "image" | "video" | "audio" | "discover">(
    modelSetup ? (modelSetup.task !== "image" ? "text" : "image") : "deck",
  );
  const [chatFocusRequested, setChatFocusRequested] = useState(false);
  const clearChatFocusRequest = useCallback(() => setChatFocusRequested(false), []);
  const [chatFindRequest, setChatFindRequest] = useState<{ threadId: string; query: string } | null>(null);
  const clearChatFindRequest = useCallback(() => setChatFindRequest(null), []);
  const [chatImageSourceRequest, setChatImageSourceRequest] = useState<ChatImageSourceRequest | null>(null);
  const clearChatImageSourceRequest = useCallback(() => setChatImageSourceRequest(null), []);
  const [imageReveal, setImageReveal] = useState<{ threadId: string; name: string } | null>(null);
  const clearImageReveal = useCallback(() => setImageReveal(null), []);
  const [computeFocusRequest, setComputeFocusRequest] = useState(0);
  const [computeReturnSection, setComputeReturnSection] = useState<"text" | "video" | "tts">("text");
  useEffect(() => { saveLastWorkspace(activeSection); }, [activeSection]);
  useEffect(() => scheduleIdleRouteWarmup(), []);
  const textRef = useRef(text);
  textRef.current = text;
  const pendingHandoffRef = useRef<import("../../preload/types").QuickChatHandoff | null>(null);
  const [pendingHandoffTick, setPendingHandoffTick] = useState(0);
  useEffect(() => {
    const cleanup = window.studio.onQuickChatHandoff?.((payload) => {
      if (payload && typeof payload === "object" && payload.openModels) {
        setModelCategory("text");
        setActiveSection("models");
        return;
      }
      setActiveSection("text");
      let normalized: import("../../preload/types").QuickChatHandoff | null = null;
      if (typeof payload === "string" && payload.trim()) {
        normalized = { draft: payload.trim() };
      } else if (payload && typeof payload === "object") {
        normalized = payload;
      }
      if (normalized) {
        if (textRef.current.storageReady) {
          textRef.current.handoffQuickChat(normalized);
        } else {
          pendingHandoffRef.current = normalized;
          setPendingHandoffTick((tick) => tick + 1);
        }
      }
      setChatFocusRequested(true);
    });
    return typeof cleanup === "function" ? cleanup : undefined;
  }, []);
  useEffect(() => {
    if (!text.storageReady || !pendingHandoffRef.current) return;
    const queued = pendingHandoffRef.current;
    pendingHandoffRef.current = null;
    text.handoffQuickChat(queued);
    setChatFocusRequested(true);
  }, [pendingHandoffTick, text.handoffQuickChat, text.storageReady]);
  const handleDeckChanged = useCallback((snap: { budget: { loadedCount: number } }) => {
    setDeckLoadedCount(snap.budget.loadedCount);
  }, []);
  const handleOpenSplitChat = useCallback((primary: ChatModelLoadSettings | null, secondary: ChatModelLoadSettings | null) => {
    textRef.current.openSplitPair(primary, secondary);
    setActiveSection("text");
  }, []);
  const handleServerStatusChange = useCallback((srv: { running: boolean; port: number }) => {
    setDeveloperServerPort(srv.running ? srv.port : null);
  }, []);
  useEffect(() => {
    if (modelSetup) saveModelSetup({ ...modelSetup, viewing: activeSection === "models" });
  }, [activeSection, modelSetup]);
  const chatFolderIndex = useMemo(() => new Map(text.folders.map((folder) => [folder.id, folder])), [text.folders]);
  const searchingThreads = threadSearch !== null;
  const searchKind = commandPaletteOpen ? undefined : threadSearch?.scope?.kind;
  const searchableThreads = useMemo(() => {
    if (!commandPaletteOpen && !searchingThreads) return [];
    return [
      ...(!searchKind || searchKind === "Image" ? studio.searchThreads() : []),
      ...(!searchKind || searchKind === "Speech" ? tts.threads.map((thread) => ({
        ...thread, excerpt: thread.text, hasWork: hasAudioThreadWork(thread),
      })) : []),
      ...(!searchKind || searchKind === "Chat" ? text.threads.map((thread) => ({
        ...thread,
        hasWork: hasTextThreadWork(thread),
        excerpt: thread.messages.find((message) => message.role === "user")?.content || thread.draft,
        folderPath: chatFolderPath(chatFolderIndex, thread.folderId),
      })) : []),
    ];
  }, [chatFolderIndex, commandPaletteOpen, searchKind, searchingThreads, studio.searchThreads, text.threads, tts.threads]);
  const imageSetupNeeded = studio.status?.installedModels !== undefined && !studio.modelInstalled &&
    !studio.status.installedModels.some((model) => model.installed !== false);
  useEffect(() => {
    if (!studio.ready) return;
    const imageActive = activeSection === "create" || activeSection === "library";
    studio.setImagePollingActive(imageActive);
    if (imageActive) void studio.refresh();
  }, [activeSection, studio.ready, studio.refresh, studio.setImagePollingActive]);
  const [promptFocusRequest, setPromptFocusRequest] = useState(0);
  const handledPromptFocusRequest = useRef(0);
  const {
    compactLayout,
    sidebarIsCollapsed,
    wideSidebarCollapsed,
    sidebarOverlayOpen,
    sidebarRef,
    sidebarToggleRef,
    toggleSidebar,
    toggleWideSidebar,
    closeSidebarOverlay,
  } = useSidebarLayout(activeSection === "settings");
  const openCommands = useCallback(() => {
    if (sidebarOverlayOpen) {
      sidebarToggleRef.current?.focus();
      closeSidebarOverlay("current");
    }
    const origin = document.activeElement;
    commandPaletteOrigin.current = origin instanceof HTMLElement && origin !== document.body ? origin : null;
    setCommandPaletteOpen(true);
  }, [sidebarOverlayOpen, sidebarToggleRef, closeSidebarOverlay]);
  const theme = studio.settings.theme;
  const toggleTheme = useCallback(() => {
    studio.updateSettings({ theme: theme === "dark" ? "light" : "dark" });
  }, [studio.updateSettings, theme]);

  const onSidebarNavigate = useCallback(() => {
    if (sidebarOverlayOpen) closeSidebarOverlay("workspace");
  }, [sidebarOverlayOpen, closeSidebarOverlay]);

  useEffect(() => {
    const onGeneral = activeSection === "settings" && settingsTab === "general";
    if (!onGeneral && computeFocusRequest) setComputeFocusRequest(0);
    if (onGeneral && computeFocusRequest) return;
    if (activeSection !== "settings") return;
    const focusHeading = () =>
      document.querySelector<HTMLElement>(".settings-tab-panel:not([hidden]) .shell-page h2")?.focus();
    if (!focusHeading()) {
      const frame = requestAnimationFrame(() => { focusHeading(); });
      return () => cancelAnimationFrame(frame);
    }
    return undefined;
  }, [activeSection, computeFocusRequest, settingsTab]);

  const searchThreadsByQuery = useCallback((query: string) => setThreadSearch({ query }), []);
  const openThreadSearch = useCallback(() => setThreadSearch({ query: "" }), []);
  const openChatThreadSearch = useCallback(() => {
    setThreadSearch({ query: "", scope: { kind: "Chat", currentId: text.activeThread.id } });
  }, [text.activeThread.id]);
  const openImageThreadSearch = useCallback(() => {
    setThreadSearch({ query: "", scope: { kind: "Image", currentId: studio.activeThread.id } });
  }, [studio.activeThread.id]);
  const openAudioThreadSearch = useCallback(() => {
    setThreadSearch({ query: "", scope: { kind: "Speech", currentId: tts.activeThread.id } });
  }, [tts.activeThread.id]);
  const openSettings = useCallback((tab?: SettingsTab) => {
    if (tab) setSettingsTab(tab);
    setActiveSection("settings");
  }, []);
  const openStorage = useCallback(() => openSettings("storage"), [openSettings]);
  const openVideo = useCallback(() => setActiveSection("video"), []);
  const { newThread: createVideoThread, selectThread: selectVideoDraft, setSelectedClipId } = video;
  const videoThreadIds = useMemo(() => new Set(video.workspace.threads.map((thread) => thread.id)), [video.workspace.threads]);
  const newVideoThread = useCallback(() => {
    createVideoThread();
    openVideo();
  }, [createVideoThread, openVideo]);
  const selectVideoThread = useCallback((id: string) => {
    selectVideoDraft(id);
    openVideo();
  }, [selectVideoDraft, openVideo]);
  const openVideoClip = useCallback((threadId: string, clipId: string) => {
    setSelectedClipId(clipId);
    selectVideoThread(threadId);
  }, [selectVideoThread, setSelectedClipId]);
  const imageThreadIds = useMemo(() => new Set(studio.threads.map((thread) => thread.id)), [studio.threads]);
  const galleryImages = studio.status?.images;
  const libraryChatImageSources = useMemo(() => {
    const sources = new Map<string, ChatImageSource>();
    if (activeSection !== "library" || !galleryImages?.length) return sources;
    const chats = new Map(text.threads.map((thread) => [thread.id, thread]));
    const indexedChats = new Map<string, ReturnType<typeof indexChatImageSources>>();
    for (const image of galleryImages) {
      const chat = image.threadId ? chats.get(image.threadId) : undefined;
      if (!chat) continue;
      let index = indexedChats.get(chat.id);
      if (!index) {
        index = indexChatImageSources(chat);
        indexedChats.set(chat.id, index);
      }
      const source = index.get(image.name);
      if (source) sources.set(image.name, source);
    }
    return sources;
  }, [activeSection, galleryImages, text.threads]);
  const openChatImageSource = useCallback((request: ChatImageSourceRequest) => {
    text.selectThread(request.source.threadId);
    setChatFindRequest(null);
    setChatFocusRequested(false);
    setChatImageSourceRequest(request);
    setActiveSection("text");
  }, [text.selectThread]);
  const openImageThread = useCallback((image: ImageRecord) => {
    const { threadId } = image;
    if (!threadId || !imageThreadIds.has(threadId)) return;
    studio.selectThread(threadId, image);
    setImageReveal({ threadId, name: image.name });
    setActiveSection("create");
  }, [imageThreadIds, studio.selectThread]);
  const openVideoModels = useCallback(() => { setModelCategory("video"); setActiveSection("models"); }, []);
  const openTextModels = useCallback(() => { setModelCategory("text"); setActiveSection("models"); }, []);
  const animateImage = async (image: ImageRecord) => {
    try {
      const response = await fetch(resolveAssetUrl(image.url), { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("The saved image could not be opened.");
      const file = new File([await response.blob()], image.name, { type: "image/png" });
      const dataUrl = await readReference(file);
      video.setReference({ dataUrl, label: image.name }, createVideoThread(), video.referenceVersion);
      openVideo();
    } catch (error) {
      notify(error instanceof Error ? error.message : "The saved image could not be opened.", "error");
    }
  };
  const openModels = useCallback(() => setActiveSection("models"), []);
  const openDeck = useCallback(() => { setModelCategory("deck"); setActiveSection("models"); }, []);
  const openChatModelLoader = useCallback((threadId = text.activeThread.id, options?: ChatModelLoaderOptions) => {
    setModelLoader({ threadId, ...options });
    void text.refreshModels();
  }, [text.activeThread.id, text.refreshModels]);
  const loadThreadId = text.activeModelLoad?.threadId;
  const loadModelId = text.activeModelLoad?.modelId;
  const currentLoadAttempt = text.modelLoadAttempts.get(text.activeThread.id);
  const failedLoadModelId = currentLoadAttempt?.failure ? currentLoadAttempt.settings.modelId : undefined;
  const openTitleModelLoader = useCallback((returnFocus?: HTMLElement | null) => {
    const loadingThread = loadThreadId && text.threads.some(({ id }) => id === loadThreadId) ? loadThreadId : undefined;
    const modelId = loadingThread ? loadModelId ?? undefined : failedLoadModelId;
    openChatModelLoader(loadingThread, { anchored: true, modelId, returnFocus });
  }, [failedLoadModelId, loadModelId, loadThreadId, openChatModelLoader, text.threads]);
  const openDeveloper = useCallback(() => openSettings("developer"), [openSettings]);
  const openPreferences = useCallback(() => openSettings("general"), [openSettings]);
  const openComputePreferences = useCallback((returnSection: "text" | "video" | "tts") => {
    setComputeReturnSection(returnSection);
    setComputeFocusRequest((value) => value + 1);
    openSettings("general");
  }, [openSettings]);
  const openChatCompute = useCallback(() => openComputePreferences("text"), [openComputePreferences]);
  const [, startImagesNavigation] = useTransition();
  const openLibrary = useCallback(() => {
    startImagesNavigation(() => setActiveSection("library"));
  }, [startImagesNavigation]);

  const focusPrompt = useCallback(() => {
    setActiveSection("create");
    setPromptFocusRequest((value) => value + 1);
  }, []);

  const newThread = useCallback(() => {
    studio.newThread();
    focusPrompt();
  }, [studio.newThread, focusPrompt]);

  const newAudioThread = useCallback(() => {
    tts.newThread();
    setActiveSection("tts");
  }, [tts.newThread]);

  const resumeChat = useCallback(() => {
    setActiveSection("text");
    setChatFocusRequested(true);
  }, []);

  const newTextThread = useCallback((folderId?: string) => {
    text.newThread(folderId);
    resumeChat();
  }, [resumeChat, text.newThread]);

  const duplicateTextThread = useCallback((id: string) => {
    text.copyThread(id);
    resumeChat();
  }, [resumeChat, text.copyThread]);

  const selectTextThread = useCallback((id: string) => {
    text.selectThread(id);
    setActiveSection("text");
  }, [text.selectThread]);

  const selectAudioThread = useCallback((id: string) => {
    tts.selectThread(id);
    setActiveSection("tts");
  }, [tts.selectThread]);
  const openAudioTake = useCallback((threadId: string, name: string) => {
    tts.revealTake(threadId, name);
    selectAudioThread(threadId);
  }, [selectAudioThread, tts.revealTake]);

  const openThread = useCallback(
    (id: string) => {
      if (id.startsWith("text-thread-")) {
        text.selectThread(id);
        setActiveSection("text");
        setLightboxImage(null);
        return;
      }
      if (id.startsWith("audio-thread-")) {
        tts.selectThread(id);
        setActiveSection("tts");
        setLightboxImage(null);
        return;
      }
      studio.selectThread(id);
      setActiveSection("create");
      setLightboxImage(null);
    },
    [studio.selectThread, tts.selectThread, text.selectThread],
  );

  const imageThreadId = studio.activeThread.id;
  const textThreadId = text.activeThread?.id;
  const { models: textModels, ggufAvailable, ggufUnavailableReason, runtimeAvailable, runtimeError } = text.status;
  const openModelSetup = useCallback((task: SetupTask, chatId?: string) => {
    const threadId = task === "image" ? imageThreadId : chatId ?? textThreadId;
    if (!threadId) return;
    const setup = { task, threadId };
    setModelSetup(setup);
    const runtime = { ggufAvailable, ggufUnavailableReason, runtimeAvailable, runtimeError };
    const hasVisionModel = task === "chat-image" && textModels.some((model) =>
      model.installed && model.supportsTools && model.supportsVision && !textRuntimeIssue(runtime, model));
    setModelCategory(task === "image" || (task === "chat-image" && hasVisionModel) ? "image" : "text");
    setActiveSection("models");
  }, [ggufAvailable, ggufUnavailableReason, imageThreadId, runtimeAvailable, runtimeError, textModels, textThreadId]);

  const returnToDraft = (selection?: SetupSelection) => {
    if (!modelSetup) return;
    const { task, threadId } = modelSetup;
    saveModelSetup(null);
    setModelSetup(null);
    if (task === "image") {
      const thread = studio.threads.find((item) => item.id === threadId);
      if (thread && !thread.archived) {
        if (selection?.imageModelId) {
          const preset = fixedImagePreset(selection.imageModelId);
          studio.updateSettings({
            model: selection.imageModelId,
            ...(preset ? { width: 512, height: 512, steps: preset.steps, guidance: preset.guidance, batchSize: 1, device: "AUTO" as const } : {}),
          }, threadId);
        }
        studio.selectThread(threadId);
      }
      focusPrompt();
    } else {
      const thread = text.threads.find((item) => item.id === threadId);
      if (thread && !thread.archived) {
        if (selection?.textModelId) {
          text.selectModel(threadId, selection.textModelId);
          if (selection.imageModelId) text.updateThread(threadId, { imageModel: selection.imageModelId });
        }
        text.selectThread(threadId);
      }
      resumeChat();
    }
  };

  const remixImage = (image: ImageRecord) => {
    const threadId = studio.activeThread.id;
    const previousPrompt = studio.settings.prompt;
    studio.setPreview(image);
    setTimeout(() => window.dispatchEvent(new Event("fern-show-preview")), 0);
    studio.updateSettings({ prompt: image.prompt ?? "" }, threadId);
    setLightboxImage(null);
    focusPrompt();
    notify("Image selected. Prompt restored to composer.", "info", {
      label: "Undo",
      run: () => studio.updateSettings({ prompt: previousPrompt }, threadId),
    });
  };
  const remixInNewThread = (image: ImageRecord) => {
    setLightboxImage(null);
    void studio
      .remixImage(image)
      .then(focusPrompt)
      .catch((error) => notify(String(error), "error"));
  };
  const openImage = useCallback((image: ImageRecord, images: ImageRecord[]) => {
    if (image.unavailable) return;
    setViewerImages(images.filter((item) => !item.unavailable));
    setLightboxImage(image);
  }, []);
  const deleteImage = async (image: ImageRecord, recordOnly?: boolean) => {
    await studio.deleteImage(image, recordOnly);
    const remaining = viewerImages.filter((item) => item.name !== image.name);
    setViewerImages(remaining);
    if (lightboxImage?.name === image.name)
      setLightboxImage(remaining[0] ?? null);
    setTimeout(() => {
      if (!document.querySelector('[aria-modal="true"]') && document.activeElement === document.body) {
        document
          .querySelector<HTMLElement>('[aria-label="Filter library"], [aria-label="Filter images"], #prompt')
          ?.focus();
      }
    }, 50);
  };
  useEffect(() => {
    const open = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (id) openThread(id);
    };
    const invalid = (event: Event) => {
      setInspectorOpen(true);
      setTimeout(() => {
        const key = (event as CustomEvent<string>).detail;
        const field = document.getElementById(
          key === "batchSize" ? "batch-size" : key,
        );
        field?.closest("details")?.setAttribute("open", "");
        field?.focus();
        field?.scrollIntoView({ block: "center" });
      }, 30);
    };
    const models = (event: Event) => {
      const category = (event as CustomEvent<string>).detail;
      setModelCategory(
        category === "text" || category === "audio" || category === "video" || category === "deck" || category === "discover"
          ? category
          : "image",
      );
      setActiveSection("models");
    };
    const developer = () => openSettings("developer");
    window.addEventListener("fern-models", models);
    window.addEventListener("fern-developer", developer);
    window.addEventListener("fern-open-thread", open);
    window.addEventListener("fern-validation", invalid);
    return () => {
      window.removeEventListener("fern-models", models);
      window.removeEventListener("fern-developer", developer);
      window.removeEventListener("fern-open-thread", open);
      window.removeEventListener("fern-validation", invalid);
    };
  }, [openSettings, openThread]);
  useEffect(() => {
    if (!inspectorView || activeSection !== "create") return;
    const opener = document.activeElement as HTMLElement;
    const timer = setTimeout(
      () =>
        inspectorRef.current
          ?.querySelector<HTMLButtonElement>("button")
          ?.focus(),
      0,
    );
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !document.querySelector('[aria-modal="true"]')
      ) {
        setInspectorOpen(false);
        opener?.focus();
      }
    };
    window.addEventListener("keydown", escape);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", escape);
    };
  }, [activeSection, inspectorView]);
  useEffect(() => {
    if (studio.notice) {
      notify(studio.notice, "info");
      studio.dismissNotice();
    }
  }, [studio.notice, studio.dismissNotice]);

  // Native OS desktop notification when long Image / Speech / Video renders finish in the background.
  const prevBusyRef = useRef({ image: false, audio: false, video: false });
  useEffect(() => {
    const prev = prevBusyRef.current;
    const fireDesktopNotice = (title: string, body: string) => {
      if (!document.hidden || typeof Notification === "undefined") return;
      if (Notification.permission === "granted") {
        new Notification(title, { body, silent: false });
      }
    };
    if (prev.image && !studio.running && studio.status?.job.status === "complete") {
      fireDesktopNotice("Fern — Image ready", "Your local image generation finished.");
    }
    if (prev.audio && !audioBusy && tts.status.status === "complete") {
      fireDesktopNotice("Fern — Speech ready", "Your local Qwen3-TTS audio finished.");
    }
    if (prev.video && !video.running && video.job?.status === "complete") {
      fireDesktopNotice("Fern — Video ready", "Your local video render finished.");
    }
    prevBusyRef.current = { image: studio.running, audio: audioBusy, video: video.running };
  }, [audioBusy, studio.running, studio.status?.job.status, tts.status.status, video.job?.status, video.running]);

  useLayoutEffect(() => {
    if (activeSection !== "create" || promptFocusRequest === handledPromptFocusRequest.current) return;
    const prompt = document.getElementById("prompt");
    if (!prompt) return;
    handledPromptFocusRequest.current = promptFocusRequest;
    prompt.focus({ preventScroll: true });
    prompt.scrollIntoView({ block: "nearest" });
  }, [activeSection, promptFocusRequest]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key === "Enter" &&
        !event.isComposing &&
        !document.querySelector('[aria-modal="true"]') &&
        activeSection === "create" &&
        !lightboxOpen &&
        !commandPaletteOpen &&
        studio.modelInstalled &&
        !studio.runtimeLoading &&
        !studio.runtimeNeedsAttention &&
        !studio.running
      ) {
        event.preventDefault();
        void studio.generate();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    studio.generate,
    studio.running,
    studio.modelInstalled,
    studio.runtimeLoading,
    studio.runtimeNeedsAttention,
    activeSection,
    lightboxOpen,
    commandPaletteOpen,
  ]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented || !(event.metaKey || event.ctrlKey) ||
        document.querySelector('[aria-modal="true"]')
      )
        return;
      if (!event.repeat && matchesShortcut(event, chatModelShortcut)) {
        event.preventDefault();
        openTitleModelLoader();
        return;
      }
      const actions = {
        commands: openCommands,
        image: activeSection === "text" ? newTextThread : activeSection === "tts" ? newAudioThread : activeSection === "video" ? newVideoThread : newThread,
        speech: newAudioThread,
        chat: newTextThread,
        images: openLibrary,
        video: newVideoThread,
        sidebar: toggleSidebar,
      };
      const match = (Object.keys(shortcuts) as Array<keyof typeof shortcuts>).find((key) => matchesShortcut(event, shortcuts[key]));
      if (!match) return;
      event.preventDefault();
      if (match !== "commands" && match !== "sidebar") onSidebarNavigate();
      actions[match]();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeSection, newThread, newAudioThread, newTextThread, newVideoThread, openLibrary, openCommands, openTitleModelLoader, toggleSidebar, onSidebarNavigate]);

  // Codex / Linear keyboard ergonomics: Ctrl+/ shortcut sheet, G-chords, Ctrl+Shift+C copy latest reply, J/K turn jump.
  const chordAtRef = useRef(0);
  useEffect(() => {
    const isEditable = (target: EventTarget | null) =>
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT");

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const modalOpen = Boolean(document.querySelector('[aria-modal="true"]'));

      if ((event.metaKey || event.ctrlKey) && event.key === "/" && !event.altKey) {
        if (modalOpen && !shortcutSheetOpen) return;
        event.preventDefault();
        setShortcutSheetOpen((open) => !open);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "," && !event.altKey && !event.shiftKey) {
        if (modalOpen) return;
        event.preventDefault();
        onSidebarNavigate();
        openSettings("general");
        return;
      }
      if (modalOpen) return;

      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "c" &&
        activeSection === "text" &&
        !window.getSelection()?.toString()
      ) {
        const lastReply = [...textRef.current.activeThread.messages]
          .reverse()
          .find((m) => m.role === "assistant" && m.content.trim());
        if (lastReply) {
          event.preventDefault();
          void navigator.clipboard?.writeText(lastReply.content).then(
            () => notify("Copied latest reply", "info"),
            () => notify("Could not copy reply.", "error"),
          );
        }
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey || isEditable(event.target)) return;
      const key = event.key.toLowerCase();

      if (key === "?" && event.shiftKey) {
        event.preventDefault();
        setShortcutSheetOpen(true);
        return;
      }

      const now = performance.now();
      if (chordAtRef.current && now - chordAtRef.current <= 700) {
        chordAtRef.current = 0;
        const routes: Record<string, () => void> = {
          c: resumeChat,
          i: focusPrompt,
          s: () => setActiveSection("tts"),
          v: openVideo,
          l: openLibrary,
          m: openModels,
          d: openDeck,
          x: openDeveloper,
          p: openPreferences,
        };
        const go = routes[key];
        if (go) {
          event.preventDefault();
          onSidebarNavigate();
          go();
          return;
        }
      }
      if (key === "g" && !event.shiftKey) {
        chordAtRef.current = now;
        return;
      }

      if ((key === "j" || key === "k") && activeSection === "text") {
        const focusedPane = document.querySelector<HTMLElement>('[data-chat-pane][data-focused="true"]');
        const rows = Array.from((focusedPane ?? document).querySelectorAll<HTMLElement>("[data-chat-message]"));
        if (!rows.length) return;
        const viewportMid = window.innerHeight * 0.35;
        let currentIdx = rows.findIndex((el) => el.getBoundingClientRect().bottom > viewportMid);
        if (currentIdx === -1) currentIdx = rows.length - 1;
        const nextIdx = Math.max(0, Math.min(rows.length - 1, currentIdx + (key === "j" ? 1 : -1)));
        rows[nextIdx]?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeSection,
    focusPrompt,
    onSidebarNavigate,
    openDeck,
    openDeveloper,
    openLibrary,
    openModels,
    openPreferences,
    openSettings,
    openVideo,
    resumeChat,
    shortcutSheetOpen,
  ]);

  const previewUrl = studio.preview
    ? resolveAssetUrl(studio.preview.url, studio.preview.mtime)
    : null;
  const canReuseRenderSettings = !!studio.preview?.width && !!studio.preview.height &&
    (!studio.preview.model || studio.preview.model === studio.settings.model ||
      studio.status?.installedModels?.some((model) => model.id === studio.preview?.model && model.installed !== false));
  const reuseRenderSettings = () => {
    const image = studio.preview;
    if (!image || !canReuseRenderSettings || !image.width || !image.height) return;
    studio.updateSettings({
      width: image.width,
      height: image.height,
      ...(image.model ? { model: image.model } : {}),
      ...(image.steps !== undefined ? { steps: image.steps } : {}),
      ...(image.guidance !== undefined ? { guidance: image.guidance } : {}),
      ...(image.seed !== undefined ? { seed: image.seed, seedLocked: true } : {}),
    }, studio.activeThread.id);
    setInspectorView("settings");
    notify("Render settings applied to the next image.");
  };
  const startupDialogOpen = !runtimeDismissed;
  const connectionPending = studio.connecting || !studio.status;
  const connectionError = studio.backendFailure?.message ?? studio.connectionError ??
    (studio.ready && !studio.status && !studio.connecting ? studio.error : null);
  const showImageRuntimeStatus = activeSection === "create" &&
    (connectionPending || studio.runtimeNeedsAttention ||
      (!imageSetupNeeded && (studio.status?.model.checking || studio.runtimeLoading)));
  const connectionStatus = studio.connecting
    ? "Connecting to Fern…"
    : connectionError
      ? "Fern’s local service is unavailable."
      : !studio.status ? "Connecting to Fern…" : null;
  const restartLabel = studio.backendFailure && studio.restartBackend
    ? studio.backendFailure.stage === "running" ? "Restart local service" : "Retry starting Fern"
    : null;
  const restartFromConnectionDetails = () => {
    setRuntimeDismissed(true);
    if (activeSection === "create") requestAnimationFrame(() => document.getElementById("prompt")?.focus());
    void studio.restartBackend?.();
  };
  const chatPlaceholder = activeSection === "text" ? <div className="dashboard-loading">
    {!text.storageReady && text.storageError ? <>
      <span role="alert">{text.storageError}</span>
      <Button variant="secondary" onClick={text.retryStorage}>Retry opening chats</Button>
    </> : <span role="status">
      <ProgressLabel>{text.storageReady ? "Opening chat…" : "Opening chats…"}</ProgressLabel>
    </span>}
  </div> : null;
  const residentModel = !text.statusError ? (text.status.residentModel ?? text.status.residentModels?.[0]) : undefined;
  const residentEntry = residentModel
    ? text.status.models.find((item) => item.id === residentModel.modelId)
    : undefined;
  const currentChatModel = resolveTextModel(text.status, text.activeThread);
  const currentChatModelEntry = text.status.models.find((model) => model.id === currentChatModel);
  const chatResidency = text.statusError ? undefined : residentTextModel(text.status, currentChatModel);
  const residentBackend = chatResidency
    ? chatResidency.device === "CPU"
      ? "CPU"
      : chatResidency.backend === "metal"
        ? metalChatDeviceLabel(window.studio.architecture)
        : chatResidency.backend === "vulkan"
          ? "Vulkan"
          : chatResidency.backend === "openvino"
            ? "OpenVINO"
            : "GPU"
    : undefined;
  const modelLoaderThread = modelLoader && text.threads.find((thread) => thread.id === modelLoader.threadId);
  const loadingChatModel = text.activeModelLoad;
  const modelIsResident = !!chatResidency;
  const { job: chatJob } = text.status;
  const chatModelInUse = chatJob.status === "running" && chatJob.modelId === currentChatModel;
  const chatModelPreparing = /^(Preparing model|Preparing (Apple|Metal) GPU|Checking model memory|Loading model|Warming up model)\b/i
    .test(chatJob.phase ?? "");
  const replyStarting = text.submitting && !!text.activeThread.pendingJobId;
  const replyModelDetail = chatModelInUse
    ? text.statusError ? "Reconnecting" : chatModelPreparing ? "Loading" : "In use"
    : replyStarting ? "Starting"
      : currentChatModelEntry?.runtimeReady === false ? "Runtime missing"
        : currentChatModel ? "Not loaded" : undefined;
  const titleModelId = loadingChatModel ? loadModelId : failedLoadModelId ?? currentChatModel;
  const ejectableModelId = chatResidency?.modelId ?? residentModel?.modelId;
  const runtimePill = {
    label: text.status.models.find((model) => model.id === titleModelId)?.name
      ?? (loadingChatModel ? "Loading model" : "Select a model to load"),
    detail: loadingChatModel ? loadingChatModel.stopping ? "Cancelling" : text.statusError ? "Reconnecting" : "Loading"
      : failedLoadModelId ? "Load failed" : modelIsResident ? deckLoadedCount > 1 ? `${deckLoadedCount}/2 slots` : residentBackend
        : replyModelDetail,
    phase: loadingChatModel?.phase,
    state: loadingChatModel ? "busy" as const : modelIsResident && !failedLoadModelId ? "ready" as const : "idle" as const,
    open: !!modelLoaderThread,
    onClick: openTitleModelLoader,
    ...(text.status.supportsModelUnload && ejectableModelId && !loadingChatModel ? {
      onEject: () => void text.unloadModel(ejectableModelId),
      ejectDisabled: text.busy,
    } : {}),
  };
  const toggleComputeDevice = useCallback(() => {
    compute.updatePreference({ device: compute.device === "GPU" ? "CPU" : "GPU" });
  }, [compute]);
  // Navigation to Chat / Image / Video / Speech happens through the Create dropdown and thread lists.
  const handleOpenSettings = useCallback(() => {
    setActiveSection("settings");
  }, []);
  const onCheckUpdatesCallback = useMemo(
    () => (window.studio.checkForUpdates ? () => { void handleCheckUpdates(); } : undefined),
    [handleCheckUpdates],
  );
  const externalDownloads = useExternalDownloads();
  const downloadPill = useMemo(() => {
    const install = text.status.modelInstall;
    if (install && isTextModelInstalling(install)) {
      const modelName =
        text.status.recommendedModels?.find((m) => m.id === install.modelId)?.name ??
        install.modelId ??
        "Chat model";
      const percent = install.status === "downloading" ? textModelTransferPercent(install) : undefined;
      const action = install.status === "preparing" ? "Preparing" : install.status === "pausing" ? "Pausing"
        : install.phase?.startsWith("Verifying ") ? "Verifying" : install.operation === "repair" ? "Repairing" : "Downloading";
      return {
        label: `${action} ${modelName}`,
        detail: percent === undefined ? install.phase ?? undefined : `${percent}%`,
        onClick: () => {
          setModelCategory("text");
          setActiveSection("models");
        },
      };
    }
    if (tts.status.status === "setting_up") {
      return {
        label: "Installing Speech",
        detail: tts.status.phase ?? undefined,
        onClick: () => {
          setModelCategory("audio");
          setActiveSection("models");
        },
      };
    }
    const ext = externalDownloads[0];
    if (ext) {
      return {
        label: ext.label,
        detail: ext.detail,
        onClick: () => {
          setModelCategory(ext.category);
          setActiveSection("models");
        },
      };
    }
    return undefined;
  }, [externalDownloads, text.status.modelInstall, text.status.recommendedModels, tts.status.phase, tts.status.status]);
  const serverPill = useMemo(
    () => (developerServerPort ? { port: developerServerPort, onClick: openDeveloper } : undefined),
    [developerServerPort, openDeveloper],
  );

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to workspace
      </a>
      <TitleBar
        sidebarCollapsed={sidebarIsCollapsed}
        sidebarToggleRef={sidebarToggleRef}
        onToggleSidebar={toggleSidebar}
        theme={theme}
        onToggleTheme={toggleTheme}
        onOpenCommands={openCommands}
        updateState={updateState}
        onCheckUpdates={onCheckUpdatesCallback}
        onInstallUpdate={window.studio.installUpdate ? handleInstallUpdate : undefined}
        runtimePill={runtimePill}
        downloadPill={downloadPill}
        serverPill={serverPill}
      />

      <div
        className={`app-body${sidebarIsCollapsed ? " is-sidebar-collapsed" : ""}${sidebarOverlayOpen ? " has-sidebar-overlay" : ""}`}
      >
        {sidebarOverlayOpen ? (
          <div className="sidebar-overlay-scrim" aria-hidden="true" onClick={() => closeSidebarOverlay("opener")} />
        ) : null}
        <StudioSidebar
          sidebarRef={sidebarRef}
          onNavigate={onSidebarNavigate}
          onExpandForNew={compactLayout && !sidebarOverlayOpen ? toggleSidebar : undefined}
          threads={studio.threads}
          audioThreads={tts.threads}
          videoThreads={video.threads}
          activeVideoThreadId={video.activeThread.id}
          runningVideoThreadId={video.running ? video.jobThreadId : null}
          videoPending={video.pending}
          hasPreviousVideoClips={video.hasPreviousClips === true}
          onSelectVideoThread={selectVideoThread}
          onRenameVideoThread={video.renameThread}
          onDeleteVideoThread={video.deleteThread}
          textThreads={text.sidebarThreads}
          chatFolders={text.folders}
          onOrganizeChats={text.organize}
          onArchiveThread={studio.archiveThread}
          onOpenSearch={openThreadSearch}
          activeThreadId={studio.activeThread.id}
          activeAudioThreadId={tts.activeThread.id}
          activeTextThreadId={text.activeThread.id}
          runningAudioThreadId={
            tts.status.status === "running" || tts.status.status === "setting_up" || tts.status.status === "stopping"
              ? tts.status.threadId
              : null
          }
          runningTextThreadId={text.status.job.status === "running" ? text.status.job.threadId : text.threads.find((thread) => !!thread.pendingJobId)?.id ?? null}
          runningThreadId={
            studio.running ? (studio.status?.job.threadId ?? null) : null
          }
          onSelectThread={openThread}
          onNewThread={newThread}
          onSelectAudioThread={selectAudioThread}
          onNewAudioThread={newAudioThread}
          onSelectTextThread={selectTextThread}
          onNewTextThread={newTextThread}
          onRenameTextThread={text.renameThread}
          onDuplicateTextThread={duplicateTextThread}
          onExportTextThread={text.exportTranscript}
          onArchiveTextThread={text.archiveThread}
          onDeleteTextThread={text.deleteThread}
          onRenameAudioThread={tts.renameThread}
          onArchiveAudioThread={tts.archiveThread}
          onDeleteAudioThread={tts.deleteThread}
          onRenameThread={studio.renameThread}
          onDeleteThread={studio.deleteThread}
          submitting={studio.submitting}
          collapsed={sidebarIsCollapsed}
          activeSection={activeSection}
          onOpenLibrary={openLibrary}
          onOpenModels={openModels}
          onNewVideoThread={newVideoThread}
          onOpenSettings={handleOpenSettings}
          developerServerRunning={developerServerPort !== null}
        />

        <main
          id="main-content"
          tabIndex={-1}
          className={`dashboard dashboard--${activeSection}`}
        >
          <h1 className="sr-only">Fern workspace</h1>
          <Notifications inChat={activeSection === "text"} />
          {isMounted("models") ? (
            <div className="workspace-keepalive" hidden={activeSection !== "models"} aria-hidden={activeSection !== "models" || undefined}>
              <ErrorBoundary scope="models">
                <Suspense fallback={<section className="shell-page" aria-busy="true"><div className="dashboard-loading" role="status">Opening models…</div></section>}>
                  <ModelsView
                    active={activeSection === "models"}
                    category={modelCategory}
                    onCategoryChange={setModelCategory}
                    text={text}
                    audio={tts}
                    setup={modelSetup}
                    onReturnToDraft={returnToDraft}
                    imageGpuAvailable={imageGpuAvailable}
                    onDeckChanged={handleDeckChanged}
                    onOpenSplitChat={handleOpenSplitChat}
                    onEditLoadDefaults={(modelId, returnFocus) => openChatModelLoader(text.activeThread.id, { modelId, editDefaults: true, returnFocus })}
                  />
                </Suspense>
              </ErrorBoundary>
            </div>
          ) : null}
          {isMounted("settings") ? (
            <div className="workspace-keepalive" hidden={activeSection !== "settings"} aria-hidden={activeSection !== "settings" || undefined}>
              <SettingsView
                active={activeSection === "settings"}
                tab={settingsTab}
                onTabChange={setSettingsTab}
                developerServerRunning={developerServerPort !== null}
                renderGeneral={(tabActive) => (
                  <ErrorBoundary scope="preferences">
                    <Suspense fallback={<section className="shell-page" aria-busy="true"><div className="dashboard-loading" role="status">Opening preferences…</div></section>}>
                      <PreferencesView
                        active={tabActive}
                        computeFocusRequest={computeFocusRequest}
                        onReturnFromCompute={computeFocusRequest ? () => {
                          setComputeFocusRequest(0);
                          if (computeReturnSection === "text") resumeChat();
                          else setActiveSection(computeReturnSection);
                        } : undefined}
                        returnFromComputeLabel={{ text: "Return to chat", video: "Return to video", tts: "Return to speech" }[computeReturnSection]}
                        theme={studio.settings.theme}
                        uiFont={uiFont.font}
                        onUiFontChange={uiFont.updateFont}
                        sidebarCollapsed={wideSidebarCollapsed}
                        compactLayout={compactLayout}
                        modelStatus={studio.status?.model ?? null}
                        chatRuntime={{ status: text.status, thread: text.activeThread, loaded: text.statusLoaded, error: text.statusError }}
                        onRefreshChatModels={text.refreshModels}
                        onOpenTextModels={() => {
                          if (textThreadId) openModelSetup("chat");
                          else openTextModels();
                        }}
                        computeDevice={compute.device}
                        onComputeDeviceChange={(device) => compute.updatePreference({ device, allowCpu: device === "CPU" })}
                        onToggleTheme={() =>
                          studio.updateSettings({
                            theme: studio.settings.theme === "dark" ? "light" : "dark",
                          })
                        }
                        onToggleSidebar={toggleWideSidebar}
                      />
                    </Suspense>
                  </ErrorBoundary>
                )}
                renderDeveloper={(tabActive) => (
                  <ErrorBoundary scope="developer">
                    <Suspense fallback={<section className="shell-page" aria-busy="true"><div className="dashboard-loading" role="status">Opening developer tools…</div></section>}>
                      <DeveloperView
                        active={tabActive}
                        onServerStatusChange={handleServerStatusChange}
                      />
                    </Suspense>
                  </ErrorBoundary>
                )}
                renderStorage={(tabActive) => (
                  <ErrorBoundary scope="storage">
                    <Suspense fallback={<section className="shell-page" aria-busy="true"><div className="dashboard-loading" role="status">Opening storage…</div></section>}>
                      <StorageView
                        active={tabActive}
                        running={studio.running || audioBusy || text.busy || text.savingAttachment || video.running}
                        backupReady={text.storageReady && !studio.submitting && !text.attachingDocument && !video.pending}
                        captureBackup={() => ({
                          chats: text.workspaceSnapshot(), images: studio.workspaceSnapshot(),
                          speech: tts.workspace, videos: video.workspace, settings: studio.settings,
                        })}
                        onOpenModels={openModels}
                        onResetLocalData={async () => {
                          await studio.resetLocalData();
                          await text.resetWorkspace();
                          threadSearchSession.clear();
                          tts.resetWorkspace();
                          video.reset();
                          saveModelSetup(null);
                          setModelSetup(null);
                        }}
                      />
                    </Suspense>
                  </ErrorBoundary>
                )}
              />
            </div>
          ) : null}
          {isMounted("text") ? (
            <div className="workspace-keepalive" hidden={activeSection !== "text"} aria-hidden={activeSection !== "text" || undefined}>
              <ErrorBoundary scope="text">
                <Suspense fallback={chatPlaceholder}>
                  <ChatWorkspace
                    active={activeSection === "text"}
                    studio={text}
                    storagePlaceholder={chatPlaceholder}
                    backendFailure={studio.backendFailure}
                    backendRestarting={!studio.ready && studio.connecting}
                    onRestartBackend={studio.restartBackend}
                    sidebarCollapsed={sidebarIsCollapsed}
                    onOpenThreadSearch={openChatThreadSearch}
                    onSetupModels={openModelSetup}
                    onOpenModelLoader={openChatModelLoader}
                    focusRequested={chatFocusRequested}
                    onFocusRequestHandled={clearChatFocusRequest}
                    findRequest={chatFindRequest}
                    onFindRequestHandled={clearChatFindRequest}
                    imageSourceRequest={chatImageSourceRequest}
                    onImageSourceRequestHandled={clearChatImageSourceRequest}
                    imageGpuAvailable={imageGpuAvailable}
                    onOpenImage={openImage}
                    onNewChat={newTextThread}
                    onOpenDeveloper={openDeveloper}
                    onCreateImage={newThread}
                    onCreateSpeech={newAudioThread}
                    onOpenCompute={openChatCompute}
                  />
                </Suspense>
              </ErrorBoundary>
            </div>
          ) : null}
          {activeSection === "video" ? (
            <ErrorBoundary scope="video">
              <Suspense fallback={<section className="shell-page" aria-busy="true"><div className="dashboard-loading" role="status">Opening video workspace…</div></section>}>
                <VideoWorkspace active video={video} device={compute.device} busyElsewhere={studio.running || studio.submitting || audioBusy || text.busy || (video.running && !video.activeRunning)}
                  backendFailure={studio.backendFailure} backendConnecting={!studio.ready && studio.connecting} onRestartBackend={studio.restartBackend}
                  openModels={openVideoModels} openCompute={() => openComputePreferences("video")}
                  activity={<ActivityTerminal jobs={videoActivity} running={video.available && video.running} scrollbackLabel="Video activity scrollback" />} />
              </Suspense>
            </ErrorBoundary>
          ) : null}
          {activeSection === "tts" ? (
            <ErrorBoundary scope="tts">
              <Suspense fallback={<section className="shell-page" aria-busy="true"><div className="dashboard-loading" role="status">Opening audio workspace…</div></section>}>
                <Qwen3TtsWorkspace studio={tts} sidebarCollapsed={sidebarIsCollapsed} onOpenThreadSearch={openAudioThreadSearch}
                  onOpenCompute={() => openComputePreferences("tts")}
                  backendFailure={studio.backendFailure} backendConnecting={!studio.ready && studio.connecting} onRestartBackend={studio.restartBackend}
                  activity={<ActivityTerminal jobs={speechActivity} running={audioBusy} scrollbackLabel="Speech activity scrollback" />} />
              </Suspense>
            </ErrorBoundary>
          ) : null}
          {activeSection === "create" ? (
            <ErrorBoundary scope="create">
              <section
                className={`create-view${inspectorView ? " has-inspector" : ""}`}
                aria-labelledby="create-heading"
              >
                  <header className="workspace-header" data-generating={studio.activeThreadRunning || undefined}>
                    <div className="workspace-heading">
                      <WorkspaceThreadTitle
                        id="create-heading"
                        title={studio.activeThread.title}
                        switchLabel="Open thread"
                        sidebarCollapsed={sidebarIsCollapsed}
                        onOpen={openImageThreadSearch}
                      />
                      <span
                        className="workspace-heading-divider"
                        aria-hidden="true"
                      >
                        /
                      </span>
                      <span>
                        {!studio.status ? "Checking models…" : imageSetupNeeded ? "No image model" : studio.status.model.selectedModel === "qwen21-turbo"
                          ? "Qwen Image 2.1 Turbo"
                          : studio.status?.model.selectedModel === "tame-pony-v25-sdxl" || studio.status?.model.selectedModel === "tame-pony-v25-sdxl-int8"
                            ? studio.status?.model.selectedModel.endsWith("-int8") ? "Tame Pony · SDXL INT8" : "Tame Pony · SDXL"
                          : studio.status?.model.selectedModel?.startsWith("custom-") || fixedImagePreset(studio.status?.model.selectedModel)
                            ? studio.status?.installedModels?.find((model) => model.id === studio.status?.model.selectedModel)?.label ?? "Custom image model"
                          : studio.status?.model.selectedModel
                          ? isKleinLoraModel(studio.status.model.selectedModel)
                            ? kleinLoraLabel(studio.status.model.selectedModel)
                            : `FLUX.2 Klein ${studio.status.model.selectedModel.toUpperCase()}`
                          : "FLUX.2 Klein"}
                      </span>
                    </div>
                    {studio.activeThreadRunning && <ImageGenerationStatus
                      logs={studio.status?.job.logs ?? []}
                      phase={studio.runtimeLoading ? studio.runtimeStatus?.message : undefined}
                      startedAt={studio.startedAt}
                      stopping={studio.stopping}
                      onStop={() => void studio.stopGeneration()}
                    />}
                    <div className="workspace-header-actions">
                      {studio.running && !studio.activeThreadRunning && studio.status?.job.threadId ? (
                        <Button
                          variant="secondary"
                          className="workspace-settings-button"
                          onClick={() => openThread(studio.status!.job.threadId!)}
                        >
                          View rendering thread
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        className="workspace-settings-button"
                        aria-label="Image settings"
                        aria-expanded={inspectorOpen}
                        aria-controls="generation-inspector"
                        onClick={() => setInspectorOpen((open) => !open)}
                      >
                        <SlidersHorizontal size={16} aria-hidden="true" />
                        <span>Image settings</span>
                      </Button>
                    </div>
                  </header>
                  <div className="create-layout">
                    <section
                      className="creation-canvas"
                      aria-label="Image workspace"
                    >
                      <OutputWorkspace
                        key={`outputs-${studio.activeThread.id}-${studio.resetRevision}`}
                        stateKey={`${studio.activeThread.id}-${studio.resetRevision}`}
                        onDelete={deleteImage}
                        onOpenImage={openImage}
                        mode="create"
                        revealImage={activeSection === "create" && imageReveal?.threadId === studio.activeThread.id ? imageReveal.name : undefined}
                        onImageRevealed={clearImageReveal}
                        onSetupModel={imageSetupNeeded ? () => openModelSetup("image") : undefined}
                        preview={studio.preview}
                        referenceImage={studio.referenceImage || undefined}
                        images={studio.threadImages}
                        running={studio.activeThreadRunning}
                        onSelectPreview={studio.setPreview}
                        onRecheckImages={studio.recheckImages}
                        onRemix={remixImage}
                        onRemixInNewThread={remixInNewThread}
                        onOpenLightbox={() => {
                          if (studio.preview)
                            openImage(studio.preview, studio.threadImages);
                        }}
                        onToggleRenderInfo={() =>
                          setRenderInfoOpen((open) => !open)
                        }
                        onAnimate={!video.running ? (image) => void animateImage(image) : undefined}
                      />
                      <PromptComposer
                        onManageModels={() => openModelSetup("image")}
                        installedModels={studio.status?.installedModels}
                        hasTextModel={text.status.models.some((model) => model.installed)}
                        hasLoadedTextModel={Boolean(residentModel)}
                        loadedTextModelName={residentEntry?.name}
                        onOpenModelLoader={() => openTitleModelLoader()}
                        onReferenceBusy={setReferenceBusy}
                        key={`composer-${studio.activeThread.id}`}
                        busyElsewhere={
                          (studio.running && !studio.activeThreadRunning) || video.running
                        }
                        settings={studio.settings}
                        referenceImages={studio.referenceImages}
                        restoringReferences={studio.referenceLoading}
                        running={studio.activeThreadRunning}
                        submitting={studio.submitting}
                        checkingPreviousRender={studio.checkingPreviousRender}
                        ready={
                          studio.ready &&
                          studio.modelInstalled &&
                          !studio.connecting &&
                          !studio.referenceLoading &&
                          !referenceBusy
                        }
                        inspectorOpen={inspectorOpen}
                        onSettingsChange={(patch) =>
                          studio.updateSettings(patch, studio.activeThread.id)
                        }
                        onReferencesChange={studio.setReferenceImages}
                        onToggleInspector={() => setInspectorOpen((open) => !open)}
                        onGenerate={() => void studio.generate()}
                      />
                      <ActivityTerminal
                        jobs={imageActivity}
                        running={studio.running}
                        scrollbackLabel="Image activity scrollback"
                      />
                    </section>
                    <aside
                      ref={inspectorRef}
                      id="generation-inspector"
                      className="generation-inspector"
                      aria-label={renderInfoOpen ? "Selected image" : "Next image"}
                      hidden={!inspectorView}
                      data-view={inspectorView ?? undefined}
                    >
                      <div className="inspector-heading">
                        <div
                          className="inspector-tabs"
                          role="group"
                          aria-label="Inspector view"
                        >
                          <Button
                            variant="ghost"
                            aria-pressed={inspectorOpen}
                            onClick={() => setInspectorView("settings")}
                          >
                            Next image
                          </Button>
                          <Button
                            variant="ghost"
                            aria-pressed={renderInfoOpen}
                            disabled={!studio.preview}
                            onClick={() => setInspectorView("info")}
                          >
                            Selected image
                          </Button>
                        </div>
                        <IconButton
                          aria-label={
                            renderInfoOpen
                              ? "Close render info"
                              : "Close image settings"
                          }
                          onClick={() => setInspectorView(null)}
                        >
                          <X size={16} />
                        </IconButton>
                      </div>
                      <div hidden={!inspectorOpen}>
                        <GenerationControls
                          errors={studio.fieldErrors}
                          onReferenceBusy={setReferenceBusy}
                          key={`controls-${studio.activeThread.id}-${studio.resetRevision}`}
                          settings={studio.settings}
                          modelStatus={studio.status?.model ?? null}
                          computeDevice={compute.device}
                          referenceImage={studio.referenceImage}
                          referenceCount={studio.referenceImages.length}
                          missingReferenceCount={studio.referenceImages.filter((reference) => !reference.dataUrl).length}
                          restoringReferences={studio.referenceLoading}
                          referenceLabel={studio.referenceLabel}
                          onSettingsChange={(patch) =>
                            studio.updateSettings(patch, studio.activeThread.id)
                          }
                          onReferenceChange={(dataUrl, label) => {
                            attachReference(dataUrl, label);
                          }}
                          onClearReference={() => {
                            void studio.setReferenceImages([]);
                          }}
                          onUseOutputAsReference={async () => {
                            if (!previewUrl || !studio.preview || studio.preview.unavailable) return;
                            setReferenceBusy(true);
                            try {
                              const response = await fetch(previewUrl);
                              if (!response.ok)
                                throw new Error(
                                  "Image unavailable. Retry the preview or choose another reference.",
                                );
                              const blob = await response.blob();
                              const dataUrl = await new Promise<string>(
                                (resolve, reject) => {
                                  const reader = new FileReader();
                                  reader.onload = () =>
                                    resolve(String(reader.result));
                                  reader.onerror = reject;
                                  reader.readAsDataURL(blob);
                                },
                              );
                              await validateReference(dataUrl);
                              await attachReference(dataUrl, studio.preview.name);
                            } finally {
                              setReferenceBusy(false);
                            }
                          }}
                          canUseOutput={Boolean(studio.preview && !studio.preview.unavailable)}
                        />
                      </div>
                      {renderInfoOpen && studio.preview ? (
                        <div className="selected-render-details">
                          <PreviewMetadataHud image={studio.preview} />
                          {canReuseRenderSettings ? <Button variant="secondary" onClick={reuseRenderSettings}>Use render settings</Button> : null}
                        </div>
                      ) : null}
                    </aside>
                  </div>
                </section>
              </ErrorBoundary>
          ) : null}
          {activeSection === "library" ? (
            <ErrorBoundary scope="library">
              <LibraryView
                filter={libraryFilter}
                onFilterChange={setLibraryFilter}
                images={galleryImages ?? []}
                imageThreadIds={imageThreadIds}
                chatImageSources={libraryChatImageSources}
                videos={video.clips ?? []}
                videoThreadIds={videoThreadIds}
                audioTakes={libraryAudioTakes}
                onOpenImage={openImage}
                onOpenImageThread={openImageThread}
                onOpenChatImageSource={openChatImageSource}
                onOpenVideoClip={openVideoClip}
                onOpenAudioTake={openAudioTake}
                onRecheckAudio={tts.retryStatus}
                onRecheckImages={studio.recheckImages}
                onRemixImage={remixImage}
                onRemixImageInNewThread={remixInNewThread}
                onDeleteImage={deleteImage}
                onDeleteVideo={async (id) => {
                  const ok = await video.update("remove", { id });
                  if (!ok) throw new Error("Could not delete video.");
                }}
                onDeleteAudio={tts.deleteOutput}
                onCreateImage={newThread}
                onCreateVideo={newVideoThread}
                onCreateAudio={newAudioThread}
              />
            </ErrorBoundary>
          ) : null}

          {studio.error && activeSection !== "tts" && activeSection !== "text" && activeSection !== "video" && !startupDialogOpen && (
            <div className="dashboard-error" role="alert">
              {studio.error}
              {studio.status?.job.model === "9b" &&
              /memory|allocation|out of resources/i.test(studio.error) ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    studio.updateSettings({ model: "4b" });
                    studio.dismissError();
                  }}
                >
                  Use FLUX.2 Klein 4B for retry
                </Button>
              ) : null}
              <IconButton onClick={studio.dismissError} aria-label="Dismiss error">
                <X size={14} aria-hidden="true" />
              </IconButton>
            </div>
          )}
        </main>
      </div>

      {startupDialogOpen ? (
        <RuntimeLoadingDialog
          onDismiss={() => setRuntimeDismissed(true)}
          runtime={studio.runtimeStatus}
          connecting={studio.connecting || !studio.ready || !studio.status}
          connectionError={connectionError}
          retryLabel={restartLabel ?? undefined}
          onRetry={restartLabel ? restartFromConnectionDetails : () => void studio.retryRuntime()}
          onOpenPreferences={() => {
            setRuntimeDismissed(true);
            openPreferences();
          }}
        />
      ) : null}

      {lightboxImage && (
        <Lightbox
          image={studio.status?.images.find((image) => image.name === lightboxImage.name) ?? lightboxImage}
          images={viewerImages}
          onSelect={setLightboxImage}
          onRemix={activeSection === "text" ? remixInNewThread : remixImage}
          onRemixInNewThread={remixInNewThread}
          onDelete={deleteImage}
          onRecheckImages={studio.recheckImages}
          onClose={() => setLightboxImage(null)}
        />
      )}
      {threadSearch ? <ThreadBrowser
        threads={searchableThreads}
        searchSession={threadSearchSession}
        initialQuery={threadSearch.query}
        scope={threadSearch.scope}
        onOpen={(id, query) => {
          onSidebarNavigate();
          openThread(id);
          setChatFindRequest(query && id.startsWith("text-thread-") ? { threadId: id, query } : null);
        }}
        onClose={() => setThreadSearch(null)}
      /> : null}
      <div className="runtime-banner-stack">
        {runtimeDismissed && !studio.running && (connectionError || showImageRuntimeStatus) ? (
          <div className="runtime-banner" role="status">
            <span>
              {activeSection === "create" && restartLabel ? "Local service unavailable." : connectionStatus ?? (studio.status?.model.checking
                ? studio.status.model.runtimeNote
                : studio.runtimeStatus?.message ?? "Generation is unavailable.")}
            </span>
            {activeSection === "create" && restartLabel ? (
              <Button variant="secondary" className="ui-button--sm" onClick={restartFromConnectionDetails}>{restartLabel}</Button>
            ) : null}
            <Button variant="secondary" className="ui-button--sm" onClick={() => setRuntimeDismissed(false)}>
              {connectionError || connectionPending ? "Connection details" : "Generation status"}
            </Button>
          </div>
        ) : null}
        {studio.running && activeSection !== "create" ? (
          <div className="runtime-banner">
            <span>
              {studio.runtimeLoading
                ? "Loading model for generation"
                : "Rendering in another view"}
            </span>
            <Button
              variant="secondary"
              className="ui-button--sm"
              disabled={studio.stopping}
              onClick={() => void studio.stopGeneration()}
            >
              Stop generation
            </Button>
            <Button
              variant="secondary"
              className="ui-button--sm"
              onClick={() => {
                if (studio.status?.job.threadId)
                  openThread(studio.status.job.threadId);
              }}
            >
              View thread
            </Button>
          </div>
        ) : null}
        {modelSetup && activeSection !== "models" && !studio.running && !text.busy &&
          (modelSetup.task === "image"
            ? activeSection !== "create" || studio.activeThread.id !== modelSetup.threadId
            : activeSection !== "text" || text.activeThread.id !== modelSetup.threadId) ? (
          <div className="runtime-banner model-setup-return">
            <span>Model setup</span>
            <Button variant="secondary" className="ui-button--sm" onClick={() => returnToDraft()}>Return to draft</Button>
          </div>
        ) : null}
      </div>
      {commandPaletteOpen && <CommandPalette
        threads={searchableThreads}
        onOpenThread={openThread}
        onOpenThreadSearch={searchThreadsByQuery}
        running={studio.running}
        audioRunning={tts.status.status === "running" || tts.status.status === "setting_up" || tts.status.status === "stopping"}
        textRunning={!!loadingChatModel || text.status.job.status === "running" || text.threads.some((thread) => !!thread.pendingJobId)}
        textModelLoading={!!loadingChatModel}
        sidebarCollapsed={sidebarIsCollapsed}
        onClose={() => setCommandPaletteOpen(false)}
        onNewRender={newThread}
        onNewAudio={newAudioThread}
        onNewText={newTextThread}
        onOpenAudio={() => setActiveSection("tts")}
        onOpenVideo={openVideo}
        videoRunning={video.running}
        onStopVideo={() => void video.update("stop")}
        onOpenText={resumeChat}
        onExportChat={activeSection === "text" && text.activeThread.messages.length
          ? (destination) => void text.exportTranscript(text.activeThread.id, destination) : undefined}
        onOpenLibrary={openLibrary}
        onOpenChatModels={() => openTitleModelLoader(commandPaletteOrigin.current)}
        onOpenDeck={openDeck}
        onOpenDeveloper={openDeveloper}
        onOpenData={openStorage}
        onOpenPreferences={openPreferences}
        onToggleTheme={toggleTheme}
        onToggleSidebar={toggleSidebar}
        onStop={() => void studio.stopGeneration()}
        onStopAudio={() => void tts.stopJob()}
        onStopText={() => void text.stop(loadThreadId ?? text.status.job.threadId ?? text.activeThread.id)}
        residentModelName={residentEntry?.name}
        onUnloadTextModel={text.status.supportsModelUnload && residentModel ? () => void text.unloadModel(residentModel.modelId) : undefined}
        computeDevice={compute.device}
        onToggleComputeDevice={toggleComputeDevice}
        uiFont={uiFont.font}
        onToggleFont={() => uiFont.updateFont(uiFont.font === "geist" ? "inter" : "geist")}
        onOpenShortcuts={() => setShortcutSheetOpen(true)}
      />}
      {modelLoader && modelLoaderThread && <ChatModelLoader key={`${modelLoader.threadId}:${modelLoader.editDefaults ? "defaults" : "chat"}:${modelLoader.modelId ?? ""}`} studio={text} thread={modelLoaderThread}
        initialModelId={modelLoader.modelId ?? (modelLoader.focusContext ? resolveTextModel(text.status, modelLoaderThread) : undefined)}
        focusContext={modelLoader.focusContext} returnFocus={modelLoader.returnFocus} editDefaults={modelLoader.editDefaults}
        anchored={modelLoader.anchored} initialTab={modelLoader.initialTab}
        busyElsewhere={studio.running || studio.submitting || audioBusy || video.running}
        onClose={() => setModelLoader(undefined)}
        onOpenCompute={() => { text.selectThread(modelLoaderThread.id); openChatCompute(); }}
        onBrowse={() => {
          setModelLoader(undefined);
          openModelSetup(modelLoaderThread.draftImage || modelLoaderThread.draftContextImage ? "chat-vision" : "chat", modelLoaderThread.id);
        }} />}
      <ShortcutSheet open={shortcutSheetOpen} onClose={() => setShortcutSheetOpen(false)} />
    </div>
  );
}
