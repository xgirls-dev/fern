import { FilmSlateIcon as Clapperboard } from "@phosphor-icons/react/dist/csr/FilmSlate";
import { CubeIcon as Cube } from "@phosphor-icons/react/dist/csr/Cube";
import { trashName } from "../lib/trash";
import { shortcutLabel, shortcuts } from "../lib/workspaceNavigation";
import { ImagesIcon as Images } from "@phosphor-icons/react/dist/csr/Images";
import { PlusIcon as Plus } from "@phosphor-icons/react/dist/csr/Plus";
import { SlidersHorizontalIcon as Settings2 } from "@phosphor-icons/react/dist/csr/SlidersHorizontal";
import { ChatCircleIcon as MessageSquare } from "@phosphor-icons/react/dist/csr/ChatCircle";
import { MagnifyingGlassIcon as Search } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { WaveformIcon as AudioLines } from "@phosphor-icons/react/dist/csr/Waveform";
import { CaretDownIcon as ChevronDown } from "@phosphor-icons/react/dist/csr/CaretDown";
import { DotsThreeIcon as MoreHorizontal } from "@phosphor-icons/react/dist/csr/DotsThree";
import { CaretRightIcon as ChevronRight } from "@phosphor-icons/react/dist/csr/CaretRight";
import { FolderIcon as Folder } from "@phosphor-icons/react/dist/csr/Folder";
import { FolderOpenIcon as FolderOpen } from "@phosphor-icons/react/dist/csr/FolderOpen";
import { FolderPlusIcon as FolderPlus } from "@phosphor-icons/react/dist/csr/FolderPlus";
import { memo, useRef, useState, type DragEvent, type RefObject } from "react";
import { Button, IconButton, InlineConfirmation, Input, NavigationButton } from "./ui/controls";
import { Dropdown, DropdownItem, DropdownSeparator, useDropdownActions } from "./ui/Dropdown";
import { Tooltip, TooltipIconButton, TooltipScope } from "./ui/Tooltip";
import type { ImageThread } from "../lib/threads";
import { hasAudioThreadWork, type AudioThread } from "../lib/ttsThreads";
import { PREVIOUS_VIDEO_THREAD, type VideoThread } from "../lib/videoThreads";
import type { TextSidebarRow } from "../hooks/useTextChat";
import type { TranscriptDestination } from "../lib/textTranscript";
import { canMoveChatFolder, CHAT_NAV_DRAG, chatFolderPath, chatFolderRows, type ChatFolder, type ChatOrganizationAction } from "../lib/chatFolders";
import { prefetchRoute } from "../lib/routePrefetch";
import { ChatFolderDialog, type ChatFolderDialogRequest } from "./ChatFolderDialog";

type DraggedChatRow = { type: "move-chat" | "move-folder"; id: string; parentId?: string };

function ThreadActions({
  title,
  kind,
  archived,
  archiveDisabled = false,
  deleteDisabled = false,
  onRename,
  onDuplicate,
  onExport,
  onArchive,
  onDelete,
  onMove,
  onNewChat,
  onNewFolder,
  onProjectSettings,
}: {
  title: string;
  kind: "image" | "text" | "audio" | "video" | "folder";
  archived?: boolean;
  archiveDisabled?: boolean;
  deleteDisabled?: boolean;
  onRename: () => void;
  onDuplicate?: () => void;
  onExport?: (destination: TranscriptDestination) => void;
  onArchive?: () => void;
  onDelete: () => void;
  onMove?: () => void;
  onNewChat?: () => void;
  onNewFolder?: () => void;
  onProjectSettings?: () => void;
}) {
  const { trigger, choose, menuProps } = useDropdownActions();
  return <div className="sidebar-thread-actions">
    <Dropdown label={`Actions for ${title}`} align="end" className="sidebar-thread-actions-menu"
      triggerTooltip={kind === "folder" ? "Folder actions" : "Thread actions"}
      {...menuProps}
      trigger={<IconButton ref={trigger} className="sidebar-thread-actions-trigger"
        aria-label={kind === "folder" ? `Actions for folder ${title}` : `Actions for ${kind} thread ${title}`}>
        <MoreHorizontal size={16} aria-hidden="true" />
      </IconButton>}>
      <DropdownItem onClick={() => choose(onRename)}>Rename</DropdownItem>
      {onProjectSettings && <DropdownItem onClick={() => choose(onProjectSettings)}>Project settings…</DropdownItem>}
      {onDuplicate && <DropdownItem onClick={() => choose(onDuplicate)}>Duplicate</DropdownItem>}
      {onExport && <>
        <DropdownItem onClick={() => choose(() => onExport("clipboard"))}>Copy transcript</DropdownItem>
        <DropdownItem onClick={() => choose(() => onExport("file"))}>Save Markdown…</DropdownItem>
      </>}
      {onNewChat && <DropdownItem onClick={() => choose(onNewChat)}>New chat here</DropdownItem>}
      {onNewFolder && <DropdownItem onClick={() => choose(onNewFolder)}>New subfolder</DropdownItem>}
      {onMove && <DropdownItem onClick={() => choose(onMove)}>Move to folder…</DropdownItem>}
      <DropdownSeparator />
      {onArchive && <DropdownItem disabled={archiveDisabled} onClick={() => choose(onArchive)}>
        {archived ? "Restore" : "Archive"}
      </DropdownItem>}
      <DropdownItem destructive disabled={deleteDisabled} onClick={() => choose(onDelete)}>
        {kind === "folder" ? "Delete folder" : "Delete"}
      </DropdownItem>
    </Dropdown>
  </div>;
}

interface StudioSidebarProps {
  sidebarRef: RefObject<HTMLElement | null>;
  onNavigate: () => void;
  onExpandForNew?: () => void;
  threads: Array<Pick<ImageThread, "id" | "title" | "archived"> & { hasWork: boolean }>;
  audioThreads: Array<Pick<AudioThread, "id" | "title" | "archived" | "outputs" | "text" | "renamed" | "designInstruction" | "instruction" | "referenceText">>;
  videoThreads: VideoThread[];
  activeVideoThreadId: string;
  runningVideoThreadId: string | null;
  videoPending: boolean;
  hasPreviousVideoClips: boolean;
  onSelectVideoThread: (id: string) => void;
  onRenameVideoThread: (id: string, title: string) => void;
  onDeleteVideoThread: (id: string) => void;
  textThreads: readonly TextSidebarRow[];
  chatFolders: readonly ChatFolder[];
  onOrganizeChats: (action: ChatOrganizationAction) => void;
  activeThreadId: string;
  activeAudioThreadId: string;
  activeTextThreadId: string;
  runningAudioThreadId: string | null;
  runningTextThreadId: string | null;
  runningThreadId: string | null;
  onSelectThread: (id: string) => void;
  onNewThread: () => void;
  onSelectAudioThread: (id: string) => void;
  onNewAudioThread: () => void;
  onSelectTextThread: (id: string) => void;
  onNewTextThread: (folderId?: string) => void;
  onRenameTextThread: (id: string, title: string) => void;
  onDuplicateTextThread: (id: string) => void;
  onExportTextThread: (id: string, destination: TranscriptDestination) => void;
  onArchiveTextThread: (id: string) => void;
  onDeleteTextThread: (id: string) => void;
  onRenameAudioThread: (id: string, title: string) => void;
  onArchiveAudioThread: (id: string) => void;
  onDeleteAudioThread: (id: string) => Promise<void>;
  onRenameThread: (id: string, title: string) => void;
  onDeleteThread: (id: string) => Promise<boolean>;
  onArchiveThread: (id: string) => void;
  onOpenSearch: () => void;
  submitting: boolean;
  collapsed: boolean;
  onNewVideoThread: () => void;
  onOpenModels: () => void;
  activeSection: "create" | "tts" | "text" | "video" | "library" | "models" | "settings";
  onOpenLibrary: () => void;
  onOpenSettings: () => void;
  developerServerRunning?: boolean;
}

export const StudioSidebar = memo(function StudioSidebar({
  sidebarRef,
  onNavigate,
  onExpandForNew,
  threads,
  audioThreads,
  videoThreads,
  activeVideoThreadId,
  runningVideoThreadId,
  videoPending,
  hasPreviousVideoClips,
  onSelectVideoThread,
  onRenameVideoThread,
  onDeleteVideoThread,
  textThreads,
  chatFolders,
  onOrganizeChats,
  activeThreadId,
  activeAudioThreadId,
  activeTextThreadId,
  runningAudioThreadId,
  runningTextThreadId,
  runningThreadId,
  onSelectThread,
  onNewThread,
  onSelectAudioThread,
  onNewAudioThread,
  onSelectTextThread,
  onNewTextThread,
  onRenameTextThread,
  onDuplicateTextThread,
  onExportTextThread,
  onArchiveTextThread,
  onDeleteTextThread,
  onRenameAudioThread,
  onArchiveAudioThread,
  onDeleteAudioThread,
  onRenameThread,
  onDeleteThread,
  onArchiveThread,
  onOpenSearch,
  submitting,
  collapsed,
  activeSection,
  onOpenLibrary,
  onOpenModels,
  onOpenSettings,
  developerServerRunning,
  onNewVideoThread,
}: StudioSidebarProps) {
  const newThreadButton = useRef<HTMLButtonElement>(null);
  const pendingCreation = useRef<(() => void) | null>(null);
  const [limit, setLimit] = useState(60);
  const [audioLimit, setAudioLimit] = useState(30);
  const [videoDeletingId, setVideoDeletingId] = useState<string | null>(null);
  const [textLimit, setTextLimit] = useState(30);
  const [textDeleteId, setTextDeleteId] = useState<string | null>(null);
  const [textDeletingBusy, setTextDeletingBusy] = useState(false);
  const [textDeleteError, setTextDeleteError] = useState<string | null>(null);
  const [folderDialog, setFolderDialog] = useState<ChatFolderDialogRequest | null>(null);
  const [draggedChat, setDraggedChat] = useState<DraggedChatRow | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const folderIndex = new Map(chatFolders.map((folder) => [folder.id, folder]));
  const filtered = threads.filter((thread) => !thread.archived && (
    (activeSection === "create" && thread.id === activeThreadId) || thread.id === runningThreadId || thread.hasWork
  ));
  const visibleAudioThreads = audioThreads.filter((thread) =>
    (activeSection === "tts" && thread.id === activeAudioThreadId) || (!thread.archived && (
      thread.id === runningAudioThreadId || hasAudioThreadWork(thread)
    ))
  );
  const visibleVideoThreads = videoThreads.filter((thread) => thread.id !== PREVIOUS_VIDEO_THREAD
    || (activeSection === "video" && thread.id === activeVideoThreadId) || runningVideoThreadId === thread.id
    || hasPreviousVideoClips || thread.renamed || thread.prompt.trim());
  const visibleTextThreads = textThreads.filter((thread) =>
    (activeSection === "text" && thread.id === activeTextThreadId)
    || (!thread.archived && (thread.id === runningTextThreadId || thread.hasWork))
  );
  const chatRows = chatFolderRows(chatFolders, visibleTextThreads);
  const showMoreChats = chatRows.filter((row) => row.kind === "chat").length > textLimit;
  let chatCount = 0;
  const displayedChatRows = chatRows.filter((row) => row.kind === "folder" || ++chatCount <= textLimit || row.item.id === activeTextThreadId);
  const stopDrag = () => { setDraggedChat(null); setDropTarget(null); };
  const startDrag = (event: DragEvent, row: DraggedChatRow) => {
    event.dataTransfer.setData(CHAT_NAV_DRAG, row.id);
    event.dataTransfer.effectAllowed = "move";
    setDraggedChat(row);
  };
  const dropHandlers = (folderId?: string) => {
    const target = folderId ?? "root";
    const validDrop = (event: DragEvent) => draggedChat && draggedChat.parentId !== folderId
      && event.dataTransfer.types.includes(CHAT_NAV_DRAG)
      && (draggedChat.type === "move-chat" || canMoveChatFolder(folderIndex, draggedChat.id, folderId));
    return {
      "data-chat-drop": dropTarget === target ? "active" : undefined,
      onDragOver: (event: DragEvent) => {
        if (!validDrop(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDropTarget(target);
      },
      onDragLeave: (event: DragEvent) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        setDropTarget((current) => current === target ? null : current);
      },
      onDrop: (event: DragEvent) => {
        if (!draggedChat || !validDrop(event)) return;
        event.preventDefault();
        onOrganizeChats({ ...draggedChat, parentId: folderId });
        stopDrag();
      },
    };
  };
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [threadName, setThreadName] = useState("");
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [audioDeletingId, setAudioDeletingId] = useState<string | null>(null);
  const [audioDeleteError, setAudioDeleteError] = useState<string | null>(null);
  const cancelRename = useRef(false);
  const navigate = (action: () => void) => {
    onNavigate();
    action();
  };
  const focusThread = (id?: string) =>
    requestAnimationFrame(() => {
      const buttons = sidebarRef.current?.querySelectorAll<HTMLButtonElement>(
        ".sidebar-thread-button",
      );
      const target =
        Array.from(buttons ?? []).find((button) =>
          id
            ? button.dataset.threadId === id
            : button.getAttribute("aria-current") === "page",
        ) ?? buttons?.[0];
      target?.focus();
    });
  return (
    <TooltipScope><aside
      id="studio-sidebar"
      ref={sidebarRef}
      className={`studio-sidebar${collapsed ? " is-collapsed" : ""}`}
      aria-label="Fern navigation"
    >
      <div className="sidebar-brand">
        <svg
          className="sidebar-mark"
          width="28"
          height="28"
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <rect x="1" y="1" width="22" height="22" rx="7" fill="black" />
          <path
            d="M6 20c5.8-3.7 6.8-9.7 8.7-15.3"
            stroke="#2DD4A3"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <path d="m8.3 17.1-3.5-2.8.1 3.4 2.6 1.4Z" fill="#2DD4A3" />
          <path d="m10.7 13.4-3.6-2.5.2 3.4 2.7 1.2Z" fill="#42D77D" />
          <path d="m12.3 9.6-2.9-2.2.1 2.8 2.2 1.1Z" fill="#8EEA3B" />
          <path d="m12 16.8 4.7-.6-1.2 3.2-4.1.2Z" fill="#2DD4A3" />
          <path d="m13.2 12.7 4.1-1-1 3.3-3.7.6Z" fill="#55DC67" />
          <path d="m14.2 8.7 3.1-1-.7 2.8-2.8.7Z" fill="#A3E635" />
          <path d="m15 4.6 2.4-1.7v2.7l-2.5 1.5Z" fill="#FF715B" />
        </svg>
        <div className="sidebar-brand-copy">
          <strong translate="no">Fern</strong>
          <span>Your local AI studio</span>
        </div>
        <TooltipIconButton
          className="sidebar-search-button"
          aria-label="Search threads"
          tooltip="Search threads"
          onClick={onOpenSearch}
        >
          <Search size={16} aria-hidden="true" />
        </TooltipIconButton>
      </div>

      <div className="sidebar-new-menu">
        <Dropdown label="Create type" className="sidebar-new-options" triggerTooltip="Create"
          onOpenChange={(open) => { if (open) onExpandForNew?.(); }}
          onOpenChangeComplete={(open) => {
            if (open || !pendingCreation.current) return;
            const create = pendingCreation.current;
            pendingCreation.current = null;
            // Let the menu return focus before the new workspace focuses its composer.
            requestAnimationFrame(() => navigate(create));
          }}
          trigger={<Button ref={newThreadButton} variant="ghost" className="sidebar-new-button" aria-label="Create">
            <Plus size={16} aria-hidden="true" /><span>Create</span>
            <ChevronDown size={14} className="sidebar-new-chevron" aria-hidden="true" />
          </Button>}
        >
          {[
            { label: shortcuts.chat.label, Icon: MessageSquare, create: onNewTextThread },
            { label: shortcuts.image.label, Icon: Images, create: onNewThread },
            { label: shortcuts.video.label, Icon: Clapperboard, create: onNewVideoThread },
            { label: shortcuts.speech.label, Icon: AudioLines, create: onNewAudioThread },
          ].map(({ label, Icon, create }) => <DropdownItem key={label} onClick={() => { pendingCreation.current = create; }}>
            <Icon size={16} aria-hidden="true" /><span>{label}</span>
          </DropdownItem>)}
          <DropdownItem onClick={() => {
            newThreadButton.current?.focus();
            setFolderDialog({ type: "create" });
          }}><FolderPlus size={16} aria-hidden="true" /><span>Chat folder</span></DropdownItem>
        </Dropdown>
      </div>

      <div className="sidebar-new-divider" />
      <nav className="sidebar-nav" aria-label="Studio">
        <Tooltip content="Models · G then M" side="right"><NavigationButton
          className="sidebar-nav-button"
          selected={activeSection === "models"}
          onPointerEnter={() => prefetchRoute("models")}
          onFocus={() => prefetchRoute("models")}
          onClick={() => navigate(onOpenModels)}
          aria-label="Models"
        >
          <Cube size={16} weight={activeSection === "models" ? "fill" : "regular"} aria-hidden="true" />
          <span>Models</span>
        </NavigationButton></Tooltip>
        <Tooltip content={`Library · ${shortcutLabel(shortcuts.images)}`} side="right"><NavigationButton
          className="sidebar-nav-button"
          selected={activeSection === "library"}
          onClick={() => navigate(onOpenLibrary)}
          aria-label="Library"
        >
          <Images size={16} weight={activeSection === "library" ? "fill" : "regular"} aria-hidden="true" />
          <span>Library</span>
        </NavigationButton></Tooltip>

      </nav>

      {!collapsed && <div className="sidebar-scroll-area" role="group" aria-label="Threads">
        {(visibleTextThreads.length > 0 || chatFolders.length > 0) && <section className="sidebar-threads sidebar-text-threads" aria-label="Chats">
          <div className="sidebar-threads-heading sidebar-chat-heading" {...dropHandlers()}>
            <span>Chats</span>
            <TooltipIconButton className="sidebar-chat-add-folder" aria-label="New chat folder" tooltip="New chat folder"
              onClick={() => setFolderDialog({ type: "create" })}><FolderPlus size={14} aria-hidden="true" /></TooltipIconButton>
          </div>
          {displayedChatRows.map((row) => {
            const style = row.depth > 0 ? { marginInlineStart: Math.min(row.depth, 7) * 12 } : undefined;
            if (row.kind === "folder") {
              const folder = row.item;
              const FolderIcon = folder.collapsed ? Folder : FolderOpen;
              const movable = folder.parentId || chatFolders.some((target) =>
                target.id !== folder.id && canMoveChatFolder(folderIndex, folder.id, target.id));
              return <div className="sidebar-thread-row sidebar-chat-folder" key={folder.id} style={style} {...dropHandlers(folder.id)}>
                <button type="button" className="sidebar-thread-button" title={chatFolderPath(folderIndex, folder.id)}
                  aria-expanded={!folder.collapsed}
                  draggable onDragStart={(event) => startDrag(event, { type: "move-folder", id: folder.id, parentId: folder.parentId })}
                  onDragEnd={stopDrag} onClick={() => onOrganizeChats({ type: "toggle", id: folder.id })}>
                  <ChevronRight size={14} className="ui-caret" data-open={!folder.collapsed || undefined} aria-hidden="true" /><FolderIcon size={14} aria-hidden="true" /><span>{folder.name}</span>
                </button>
                <ThreadActions kind="folder" title={folder.name}
                  onNewChat={() => navigate(() => onNewTextThread(folder.id))}
                  onNewFolder={() => setFolderDialog({ type: "create", parentId: folder.id })}
                  onProjectSettings={() => {
                    const win = window as unknown as { __fernPendingProjectSettingsFolderId?: string | null };
                    win.__fernPendingProjectSettingsFolderId = folder.id;
                    if (activeSection !== "text") {
                      navigate(() => onSelectTextThread(activeTextThreadId));
                    }
                    window.dispatchEvent(
                      new CustomEvent("fern-open-project-settings", { detail: { folderId: folder.id } }),
                    );
                  }}
                  onRename={() => setFolderDialog({ type: "rename", id: folder.id, name: folder.name })}
                  onMove={movable ? () => setFolderDialog({ type: "move-folder", id: folder.id, name: folder.name, parentId: folder.parentId }) : undefined}
                  onDelete={() => setFolderDialog({ type: "delete", id: folder.id, name: folder.name })} />
              </div>;
            }
            const thread = row.item;
            return <div className={`sidebar-thread-row${row.depth ? " sidebar-chat-nested" : ""}${activeSection === "text" && thread.id === activeTextThreadId ? " is-active" : ""}`} key={thread.id} style={style}>
              {renamingId === thread.id ? <Input className="thread-name-input" aria-label="Chat name" autoFocus maxLength={80} value={threadName} onChange={(event) => setThreadName(event.target.value)} onFocus={(event) => event.target.select()} onBlur={() => { if (!cancelRename.current) onRenameTextThread(thread.id, threadName); setRenamingId(null); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); cancelRename.current = true; onRenameTextThread(thread.id, threadName); setRenamingId(null); focusThread(thread.id); } if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelRename.current = true; setRenamingId(null); focusThread(thread.id); } }} /> : <>
                <button type="button" className="sidebar-thread-button" data-thread-id={thread.id} title={thread.title} aria-label={`Chat: ${thread.title}${thread.archived ? " (archived)" : ""}`} aria-current={activeSection === "text" && thread.id === activeTextThreadId ? "page" : undefined} aria-description={runningTextThreadId === thread.id ? "Chat response running" : undefined}
                  draggable
                  onDragStart={(event) => startDrag(event, { type: "move-chat", id: thread.id, parentId: thread.folderId })}
                  onDragEnd={stopDrag} onClick={() => navigate(() => onSelectTextThread(thread.id))}>
                  <MessageSquare size={14} aria-hidden="true" /><span>{thread.title}</span>{runningTextThreadId === thread.id ? <span className="thread-running-spinner spinner" aria-label="Chat response running" /> : null}
                </button>
                <ThreadActions
                  kind="text"
                  title={thread.title}
                  archived={thread.archived === true}
                  deleteDisabled={
                    textDeletingBusy || runningTextThreadId === thread.id
                  }
                  onRename={() => {
                    cancelRename.current = false;
                    setThreadName(thread.title);
                    setRenamingId(thread.id);
                  }}
                  onArchive={() => onArchiveTextThread(thread.id)}
                  onMove={chatFolders.length ? () => setFolderDialog({ type: "move-chat", id: thread.id, name: thread.title, parentId: thread.folderId }) : undefined}
                  onDuplicate={() => navigate(() => onDuplicateTextThread(thread.id))}
                  onExport={thread.hasTranscript ? (destination) => onExportTextThread(thread.id, destination) : undefined}
                  onDelete={() => {
                    setTextDeleteError(null);
                    setTextDeleteId(textDeleteId === thread.id ? null : thread.id);
                  }}
                />
                {textDeleteId === thread.id ? <div className="thread-delete-confirm" role="group" aria-label={`Confirm deletion of chat ${thread.title}`} onKeyDown={(event) => { if (event.key === "Escape" && !textDeletingBusy) { event.preventDefault(); event.stopPropagation(); setTextDeleteId(null); setTextDeleteError(null); focusThread(thread.id); } }}><p>Delete this chat?</p><small>The conversation and its settings will be removed.</small>{textDeleteError && <small role="alert">{textDeleteError}</small>}<div><Button variant="secondary" autoFocus disabled={textDeletingBusy} onClick={() => { setTextDeleteId(null); setTextDeleteError(null); focusThread(thread.id); }}>Cancel</Button><Button variant="danger" loading={textDeletingBusy} disabled={textDeletingBusy || runningTextThreadId === thread.id} onClick={async () => { setTextDeletingBusy(true); setTextDeleteError(null); try { await onDeleteTextThread(thread.id); setTextDeleteId(null); focusThread(); } catch (cause) { setTextDeleteError(cause instanceof Error ? cause.message : "Could not delete this chat."); } finally { setTextDeletingBusy(false); } }}>{textDeletingBusy ? "Deleting…" : "Delete chat"}</Button></div></div> : null}
              </>}
            </div>;
          })}
          {showMoreChats ? <Button variant="ghost" className="text-action" onClick={() => setTextLimit((value) => value + 60)}>Show more chats</Button> : null}
        </section>}

        {filtered.length > 0 && <section className="sidebar-threads" aria-label="Image threads">
          <div className="sidebar-threads-heading">Image threads</div>
          {filtered.slice(0, limit).map((thread) => (
            <div
              className={`sidebar-thread-row${activeSection === "create" && thread.id === activeThreadId ? " is-active" : ""}`}
              key={thread.id}
            >
              {renamingId === thread.id ? (
                <Input
                  className="thread-name-input"
                  aria-label="Thread name"
                  autoFocus
                  maxLength={80}
                  value={threadName}
                  onChange={(event) => setThreadName(event.target.value)}
                  onFocus={(event) => event.target.select()}
                  onBlur={() => {
                    if (!cancelRename.current)
                      onRenameThread(thread.id, threadName);
                    setRenamingId(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      cancelRename.current = true;
                      onRenameThread(thread.id, threadName);
                      setRenamingId(null);
                      focusThread(thread.id);
                    }
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelRename.current = true;
                      setRenamingId(null);
                      focusThread(thread.id);
                    }
                  }}
                />
              ) : (
                <>
                  <button
                    type="button"
                    className="sidebar-thread-button"
                    data-thread-id={thread.id}
                    aria-label={thread.title}
                    aria-description={
                      runningThreadId === thread.id ? "Rendering" : undefined
                    }
                    onClick={() => {
                      setDeletingId(null);
                      navigate(() => onSelectThread(thread.id));
                    }}
                    aria-current={
                      activeSection === "create" && thread.id === activeThreadId
                        ? "page"
                        : undefined
                    }
                    title={thread.title}
                  >
                    <Images size={14} aria-hidden="true" />
                    <span>{thread.title}</span>
                    {runningThreadId === thread.id ? (
                      <span
                        className="thread-running-spinner spinner"
                        aria-label="Rendering"
                      />
                    ) : null}
                  </button>
                  <ThreadActions
                    kind="image"
                    title={thread.title}
                    archived={thread.archived === true}
                    archiveDisabled={
                      deletingBusy || submitting || runningThreadId === thread.id
                    }
                    deleteDisabled={
                      deletingBusy || submitting || runningThreadId === thread.id
                    }
                    onRename={() => {
                      cancelRename.current = false;
                      setDeletingId(null);
                      setThreadName(thread.title);
                      setRenamingId(thread.id);
                    }}
                    onArchive={() => onArchiveThread(thread.id)}
                    onDelete={() =>
                      setDeletingId(deletingId === thread.id ? null : thread.id)
                    }
                  />
                  {deletingId === thread.id ? (
                    <div
                      className="thread-delete-confirm"
                      role="group"
                      aria-label={`Confirm deletion of ${thread.title}`}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          setDeletingId(null);
                          focusThread(thread.id);
                        }
                      }}
                    >
                      <p>Delete this thread?</p>
                      <small>
                        Its generated images, prompts, settings, and references
                        will be permanently deleted. Images owned by other threads
                        stay in Library.
                      </small>
                      <div>
                        <Button
                          variant="secondary"
                          autoFocus
                          onClick={() => {
                            setDeletingId(null);
                            focusThread(thread.id);
                          }}
                        >
                          Cancel
                        </Button>
                        <Button
                          variant="danger"
                          loading={deletingBusy}
                          disabled={
                            deletingBusy ||
                            submitting ||
                            runningThreadId === thread.id
                          }
                          onClick={async () => {
                            if (deletingBusy) return;
                            setDeletingBusy(true);
                            try {
                              if (await onDeleteThread(thread.id)) {
                                setDeletingId(null);
                                focusThread();
                              }
                            } finally {
                              setDeletingBusy(false);
                            }
                          }}
                        >
                          {deletingBusy ? "Deleting…" : "Delete thread"}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ))}
          {filtered.length > limit ? (
            <Button
              variant="ghost"
              className="text-action"
              onClick={() => setLimit((value) => value + 60)}
            >
              Show more threads
            </Button>
          ) : null}
        </section>}

        {visibleVideoThreads.length > 0 && <section className="sidebar-threads" aria-label="Video threads">
          <div className="sidebar-threads-heading">Video threads</div>
          {visibleVideoThreads.map((thread) => {
            const active = activeSection === "video" && thread.id === activeVideoThreadId;
            const running = runningVideoThreadId === thread.id;
            const deleteDisabled = videoPending || running;
            const cancelDelete = () => { setVideoDeletingId(null); focusThread(thread.id); };
            const commitRename = () => { onRenameVideoThread(thread.id, threadName); setRenamingId(null); };
            return <div className={`sidebar-thread-row${active ? " is-active" : ""}`} key={thread.id}>
              {renamingId === thread.id ? (
                <Input className="thread-name-input" aria-label="Video thread name" autoFocus maxLength={80}
                  value={threadName} onChange={(event) => setThreadName(event.target.value)}
                  onFocus={(event) => event.target.select()}
                  onBlur={() => { if (!cancelRename.current) commitRename(); }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== "Escape") return;
                    event.preventDefault();
                    event.stopPropagation();
                    cancelRename.current = true;
                    if (event.key === "Enter") commitRename();
                    else setRenamingId(null);
                    focusThread(thread.id);
                  }} />
              ) : <>
                <button type="button" className="sidebar-thread-button" data-thread-id={thread.id}
                  title={thread.title} aria-label={`Video thread: ${thread.title}`}
                  aria-description={running ? "Video job running" : undefined} aria-current={active ? "page" : undefined}
                  onClick={() => navigate(() => onSelectVideoThread(thread.id))}>
                  <Clapperboard size={14} aria-hidden="true" /><span>{thread.title}</span>
                  {running && <span className="thread-running-spinner spinner" aria-hidden="true" />}
                </button>
                <ThreadActions kind="video" title={thread.title} deleteDisabled={deleteDisabled}
                  onRename={() => {
                    cancelRename.current = false;
                    setThreadName(thread.title);
                    setRenamingId(thread.id);
                  }}
                  onDelete={() => setVideoDeletingId(thread.id)} />
                {videoDeletingId === thread.id && <InlineConfirmation className="thread-delete-confirm"
                  label={`Delete video thread ${thread.title}?`} confirmLabel="Delete thread" disabled={deleteDisabled}
                  onCancel={cancelDelete} onConfirm={() => {
                    onDeleteVideoThread(thread.id);
                    setVideoDeletingId(null);
                    focusThread();
                  }}>
                  Delete this draft? Its saved clips will still be in Library.
                </InlineConfirmation>}
              </>}
            </div>;
          })}
        </section>}

        {visibleAudioThreads.length > 0 && <section className="sidebar-threads sidebar-audio-threads" aria-label="Speech threads">
          <div className="sidebar-threads-heading">Speech threads</div>
          {visibleAudioThreads.slice(0, audioLimit).map((thread) => (
            <div className={`sidebar-thread-row${activeSection === "tts" && thread.id === activeAudioThreadId ? " is-active" : ""}`} key={thread.id}>
              {renamingId === thread.id ? <Input className="thread-name-input" aria-label="Speech thread name" autoFocus maxLength={80} value={threadName} onChange={(event) => setThreadName(event.target.value)} onFocus={(event) => event.target.select()} onBlur={() => { if (!cancelRename.current) onRenameAudioThread(thread.id, threadName); setRenamingId(null); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); cancelRename.current = true; onRenameAudioThread(thread.id, threadName); setRenamingId(null); focusThread(thread.id); } if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelRename.current = true; setRenamingId(null); focusThread(thread.id); } }} /> : <>
                <button type="button" className="sidebar-thread-button" data-thread-id={thread.id} title={thread.title} aria-label={`Speech thread: ${thread.title}${thread.archived ? " (archived)" : ""}`} aria-description={runningAudioThreadId === thread.id ? "Speech job running" : undefined} aria-current={activeSection === "tts" && thread.id === activeAudioThreadId ? "page" : undefined} onClick={() => navigate(() => onSelectAudioThread(thread.id))}>
                  <AudioLines size={14} aria-hidden="true" /><span>{thread.title}</span>{runningAudioThreadId === thread.id ? <span className="thread-running-spinner spinner" aria-label="Speech job running" /> : null}
                </button>
                <ThreadActions
                  kind="audio"
                  title={thread.title}
                  archived={thread.archived === true}
                  deleteDisabled={deletingBusy || runningAudioThreadId === thread.id}
                  onRename={() => {
                    cancelRename.current = false;
                    setThreadName(thread.title);
                    setRenamingId(thread.id);
                  }}
                  onArchive={() => onArchiveAudioThread(thread.id)}
                  onDelete={() => {
                    setAudioDeleteError(null);
                    setAudioDeletingId(audioDeletingId === thread.id ? null : thread.id);
                  }}
                />
                {audioDeletingId === thread.id ? <div className="thread-delete-confirm" role="group" aria-label={`Confirm deletion of speech thread ${thread.title}`} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setAudioDeletingId(null); focusThread(thread.id); } }}>
                  <p>Delete this speech thread?</p><small>{thread.outputs.length ? `Up to ${thread.outputs.length} WAV ${thread.outputs.length === 1 ? "take" : "takes"} will move to ${trashName}. ` : "No WAV files are attached. "}The thread and its settings will be removed.{thread.outputs.length ? " Restoring WAV files later will not restore their cards." : ""}</small>
                  {audioDeleteError ? <small role="alert">{audioDeleteError}</small> : null}
                  <div><Button variant="secondary" autoFocus disabled={deletingBusy} onClick={() => { setAudioDeletingId(null); focusThread(thread.id); }}>Cancel</Button><Button variant="danger" loading={deletingBusy} disabled={deletingBusy || runningAudioThreadId === thread.id} onClick={async () => { setDeletingBusy(true); setAudioDeleteError(null); try { await onDeleteAudioThread(thread.id); setAudioDeletingId(null); focusThread(); } catch (cause) { setAudioDeleteError(cause instanceof Error ? cause.message : "Could not delete this thread."); } finally { setDeletingBusy(false); } }}>{deletingBusy ? "Deleting…" : "Delete thread"}</Button></div>
                </div> : null}
              </>}
            </div>
          ))}
          {visibleAudioThreads.length > audioLimit ? <Button variant="ghost" className="text-action" onClick={() => setAudioLimit((value) => value + 60)}>Show more speech threads</Button> : null}
        </section>}

      </div>}
      {folderDialog && <ChatFolderDialog request={folderDialog} folders={chatFolders}
        onSubmit={onOrganizeChats} onClose={() => setFolderDialog(null)} />}
      <div className="sidebar-spacer" />

      <nav
        className="sidebar-nav sidebar-nav--secondary"
        aria-label="Application"
      >
        <Tooltip content={developerServerRunning ? `Settings · ${window.studio.platform === "darwin" ? "Cmd ," : "Ctrl ,"} · Local API running` : `Settings · ${window.studio.platform === "darwin" ? "Cmd ," : "Ctrl ,"}`} side="right"><NavigationButton
          className="sidebar-nav-button"
          selected={activeSection === "settings"}
          onPointerEnter={() => { prefetchRoute("preferences"); prefetchRoute("developer"); }}
          onFocus={() => { prefetchRoute("preferences"); prefetchRoute("developer"); }}
          onClick={() => navigate(onOpenSettings)}
          aria-label="Settings"
        >
          <Settings2 size={16} weight={activeSection === "settings" ? "fill" : "regular"} aria-hidden="true" />
          <span>Settings</span>
          {developerServerRunning ? <span className="sidebar-live-dot" aria-label="Local API server running" /> : null}
        </NavigationButton></Tooltip>
      </nav>

    </aside></TooltipScope>
  );
});
