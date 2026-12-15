import { useDebouncedValue } from "@tanstack/react-pacer";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Folder,
  FolderInput,
  GitBranch,
  MoreVertical,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Search,
  Trash,
  X,
} from "lucide-react";
import { ProjectPicker, MoveChatDialog } from "@/features/projects/components/ProjectPicker";
import { useProjects } from "@/features/projects/context/ProjectsContext";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useChatActions, useChatList } from "@/features/chat/hooks/useChat";
import { useChatNavigate } from "@/features/chat/hooks/useChatNavigate";
import { createAttachmentLoader } from "../lib/chatAttachments";
import { notify } from "@/shared/lib/notify";
import { cn } from "@/shared/lib/cn";
import { type ChatEntry } from "@/shared/types/chat";
import { DropdownMenu, DropdownMenuItem, MenuButton } from "@/shared/ui/DropdownMenu";
import { useSidebar } from "@/shell/hooks/useSidebar";
import type { ChatSearchMatch } from "../lib/chatSearch";
import { SearchHighlight } from "./SearchHighlight";

type SidebarGroup = { category: string; chats: ChatEntry[] };
type FlatSidebarItem = { type: "header"; group: SidebarGroup; groupIndex: number } | { type: "item"; chat: ChatEntry };

export function ChatSidebar() {
  const { selectedProjectId, projects } = useProjects();
  const [movingChat, setMovingChat] = useState<string | null>(null);
  const { chats, chatId } = useChatList();
  const { deleteChat, createChat, updateChat, loadChat, searchChats } = useChatActions();
  const { setShowSidebar, showSidebar } = useSidebar();
  const { newChat, openChat } = useChatNavigate();
  const [searchQuery, setSearchQuery] = useState("");
  const [showSearch, setShowSearch] = useState(false);
  const [renamingChatId, setRenamingChatId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState<{ id: string; position: "before" | "after" } | null>(null);
  const dragItemId = useRef<string | null>(null);

  useEffect(() => {
    if (showSearch) {
      searchInputRef.current?.focus();
    }
  }, [showSearch]);

  useEffect(() => {
    if (renamingChatId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renamingChatId]);

  const startRename = useCallback((chatItem: ChatEntry) => {
    setRenamingChatId(chatItem.id);
    setRenameValue(chatItem.customTitle ?? chatItem.title ?? "");
  }, []);

  const confirmRename = useCallback(() => {
    if (renamingChatId) {
      const trimmed = renameValue.trim();
      updateChat(renamingChatId, () => ({
        customTitle: trimmed || undefined,
      }));
      setRenamingChatId(null);
    }
  }, [renamingChatId, renameValue, updateChat]);

  const cancelRename = useCallback(() => {
    setRenamingChatId(null);
  }, []);

  const pinChat = useCallback(
    (chatItem: ChatEntry) => {
      const maxPin = chats.reduce((max, c) => Math.max(max, c.customIndex ?? 0), 0);
      updateChat(chatItem.id, () => ({ customIndex: maxPin + 1 }));
    },
    [chats, updateChat],
  );

  const unpinChat = useCallback(
    (chatItem: ChatEntry) => {
      updateChat(chatItem.id, () => ({ customIndex: undefined }));
    },
    [updateChat],
  );

  // sort once per chats change
  const sortedChats = useMemo(
    () =>
      chats
        .filter((chat) => !projects.some((p) => p.id === selectedProjectId) || chat.projectId === selectedProjectId)
        .sort(
          (a, b) => new Date(b.updated || b.created || 0).getTime() - new Date(a.updated || a.created || 0).getTime(),
        ),
    [chats, selectedProjectId, projects],
  );

  const query = searchQuery.trim();
  const [searchResult, setSearchResult] = useState<{ query: string; matches: Map<string, ChatSearchMatch> } | null>(
    null,
  );
  // Full-text search waits for typing to pause; title filtering below stays immediate.
  const [debouncedQuery] = useDebouncedValue(query, { wait: 250 });
  useEffect(() => {
    if (!debouncedQuery.trim()) return;
    const controller = new AbortController();
    void searchChats(debouncedQuery, controller.signal)
      .then((matches) => {
        if (!controller.signal.aborted) setSearchResult({ query: debouncedQuery, matches });
      })
      .catch((error) => {
        if (!controller.signal.aborted) notify.error("Couldn't search saved chats", error);
      });
    return () => controller.abort();
  }, [debouncedQuery, chats, searchChats]);

  const filteredChats = useMemo(() => {
    if (!query) return sortedChats;
    const normalized = query.toLowerCase();
    return sortedChats.filter(
      (entry) =>
        entry.customTitle?.toLowerCase().includes(normalized) ||
        entry.title?.toLowerCase().includes(normalized) ||
        (searchResult?.query === query && searchResult.matches.has(entry.id)),
    );
  }, [sortedChats, query, searchResult]);

  // Helper function to get date category
  const getDateCategory = useCallback((date: Date): string => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    const chatDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());

    // Today
    if (chatDate.getTime() === today.getTime()) {
      return "Today";
    }

    // Yesterday
    if (chatDate.getTime() === yesterday.getTime()) {
      return "Yesterday";
    }

    // This week (within last 7 days)
    const weekAgo = new Date(today);
    weekAgo.setDate(weekAgo.getDate() - 7);
    if (chatDate > weekAgo) {
      return "This Week";
    }

    // Last week (7-14 days ago)
    const twoWeeksAgo = new Date(today);
    twoWeeksAgo.setDate(twoWeeksAgo.getDate() - 14);
    if (chatDate > twoWeeksAgo) {
      return "Last Week";
    }

    // Last month (within 30 days)
    const monthAgo = new Date(today);
    monthAgo.setDate(monthAgo.getDate() - 30);
    if (chatDate > monthAgo) {
      return "Last Month";
    }

    // Older
    return "Older";
  }, []);

  // Split pinned and unpinned chats
  const { pinnedChats, unpinnedChats } = useMemo(() => {
    const pinned = filteredChats.filter((c) => c.customIndex != null);
    const unpinned = filteredChats.filter((c) => c.customIndex == null);

    // Sort pinned by customIndex, then by updated date as tiebreaker
    pinned.sort((a, b) => {
      const diff = (a.customIndex ?? 0) - (b.customIndex ?? 0);
      if (diff !== 0) return diff;
      return new Date(b.updated || b.created || 0).getTime() - new Date(a.updated || a.created || 0).getTime();
    });

    return { pinnedChats: pinned, unpinnedChats: unpinned };
  }, [filteredChats]);

  // Group unpinned chats by date category (pinned rendered separately)
  const groupedChats = useMemo(() => {
    const groups: { category: string; chats: typeof unpinnedChats }[] = [];
    const categoryOrder = ["Today", "Yesterday", "This Week", "Last Week", "Last Month", "Older"];
    const categoryMap = new Map<string, typeof unpinnedChats>();

    unpinnedChats.forEach((chatItem) => {
      const date = new Date(chatItem.updated || chatItem.created || 0);
      const category = getDateCategory(date);

      if (!categoryMap.has(category)) {
        categoryMap.set(category, []);
      }
      const categoryChats = categoryMap.get(category);
      if (categoryChats) {
        categoryChats.push(chatItem);
      }
    });

    categoryOrder.forEach((category) => {
      const chats = categoryMap.get(category);
      if (chats && chats.length > 0) {
        groups.push({ category, chats });
      }
    });

    return groups;
  }, [unpinnedChats, getDateCategory]);

  // Flatten grouped chats into a single list for virtualization (unpinned only)
  const flatSidebarItems = useMemo<FlatSidebarItem[]>(() => {
    const items: FlatSidebarItem[] = [];
    groupedChats.forEach((group, groupIndex) => {
      items.push({ type: "header", group, groupIndex });
      group.chats.forEach((chatItem) => {
        items.push({ type: "item", chat: chatItem });
      });
    });
    return items;
  }, [groupedChats]);

  // Function to fork a chat (create a new chat with copied messages)
  const forkChat = useCallback(
    async (entry: ChatEntry) => {
      const chatToFork = await loadChat(entry.id);
      const messages = await createAttachmentLoader(entry.id)(chatToFork.messages);
      const newChat = await createChat();

      // Copy all the properties from the original chat
      const forkSuffix = " (Fork)";
      updateChat(newChat.id, () => ({
        title: chatToFork.title ? `${chatToFork.title}${forkSuffix}` : "Forked Chat",
        customTitle: chatToFork.customTitle ? `${chatToFork.customTitle}${forkSuffix}` : undefined,
        model: chatToFork.model,
        projectId: chatToFork.projectId,
        agentId: chatToFork.agentId,
        messages,
      }));

      // Navigate to the new forked chat
      openChat(newChat.id);

      requestAnimationFrame(() => {
        if (window.innerWidth < 768) {
          setShowSidebar(false);
        }
      });
    },
    [createChat, loadChat, updateChat, openChat, setShowSidebar],
  );

  // Drag-and-drop handlers for pinned chats
  const handleDragStart = useCallback((chatId: string) => {
    dragItemId.current = chatId;
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent, chatId: string) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const position = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
    setDragOver((prev) => (prev?.id === chatId && prev.position === position ? prev : { id: chatId, position }));
  }, []);

  const handleDragEnd = useCallback(() => {
    dragItemId.current = null;
    setDragOver(null);
  }, []);

  const handleDrop = useCallback(
    (targetId: string) => {
      const sourceId = dragItemId.current;
      const position = dragOver?.position ?? "before";
      if (!sourceId || sourceId === targetId) {
        setDragOver(null);
        return;
      }

      const reordered = [...pinnedChats];
      const sourceIdx = reordered.findIndex((c) => c.id === sourceId);
      let targetIdx = reordered.findIndex((c) => c.id === targetId);
      if (sourceIdx === -1 || targetIdx === -1) return;

      const [moved] = reordered.splice(sourceIdx, 1);
      // Adjust target index after removal
      if (sourceIdx < targetIdx) targetIdx--;
      const insertIdx = position === "after" ? targetIdx + 1 : targetIdx;
      reordered.splice(insertIdx, 0, moved);

      reordered.forEach((c, i) => {
        updateChat(c.id, () => ({ customIndex: i + 1 }));
      });

      setDragOver(null);
      dragItemId.current = null;
    },
    [pinnedChats, dragOver, updateChat],
  );

  // Shared chat item row renderer
  const renderChatItem = (chatItem: ChatEntry, options?: { draggable?: boolean }) => {
    const displayTitle = chatItem.customTitle ?? chatItem.title ?? "Untitled";
    const project = !projects.some((p) => p.id === selectedProjectId)
      ? projects.find((p) => p.id === chatItem.projectId)
      : undefined;
    const match = query && searchResult?.query === query ? searchResult.matches.get(chatItem.id) : undefined;
    const showExcerpt = match && (match.messageId || match.excerpt !== displayTitle);
    const isActive = chatItem.id === chatId;
    const dragBorder =
      dragOver?.id === chatItem.id
        ? dragOver.position === "before"
          ? "border-t-2 border-neutral-400 dark:border-neutral-500"
          : "border-b-2 border-neutral-400 dark:border-neutral-500"
        : "";

    return (
      <div
        className={`flex cursor-pointer relative shrink-0 group rounded-lg transition-colors duration-200 max-md:min-h-12 max-md:rounded-xl max-md:active:bg-neutral-200/60 max-md:dark:active:bg-white/10 ${
          isActive
            ? "bg-neutral-200/70 text-neutral-900 dark:bg-white/10 dark:text-neutral-100"
            : "hover:bg-neutral-200/40 dark:hover:bg-white/5"
        }`}
      >
        {renamingChatId === chatItem.id ? (
          <input
            ref={renameInputRef}
            type="text"
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") confirmRename();
              if (e.key === "Escape") cancelRename();
            }}
            onBlur={confirmRename}
            onClick={(e) => e.stopPropagation()}
            className="flex-1 min-w-0 self-center my-2 ml-3 mr-1 md:my-1.5 md:mr-0.5 max-md:ml-4 px-1 py-0 text-base md:text-sm bg-white dark:bg-neutral-800 text-neutral-800 dark:text-neutral-200 border border-neutral-300 dark:border-neutral-600 rounded outline-none focus:border-neutral-500 dark:focus:border-neutral-400"
          />
        ) : (
          <button
            type="button"
            draggable={options?.draggable}
            onDragStart={options?.draggable ? () => handleDragStart(chatItem.id) : undefined}
            onDragOver={options?.draggable ? (e) => handleDragOver(e, chatItem.id) : undefined}
            onDragEnd={options?.draggable ? handleDragEnd : undefined}
            onDrop={options?.draggable ? () => handleDrop(chatItem.id) : undefined}
            onClick={() => {
              openChat(chatItem.id, match?.messageId ? { messageId: match.messageId, query } : undefined);
              if (window.innerWidth < 768) {
                setShowSidebar(false);
              }
            }}
            className={`flex flex-1 min-w-0 flex-col justify-center rounded-[inherit] py-2 md:py-1.5 pl-3 pr-1 md:pr-0.5 max-md:pl-4 text-left text-base md:text-sm ${dragBorder} ${isActive ? "font-medium" : "text-neutral-700 dark:text-neutral-300"}`}
            title={displayTitle}
            aria-label={displayTitle}
            aria-describedby={
              [project && `chat-project-${chatItem.id}`, showExcerpt && `search-excerpt-${chatItem.id}`]
                .filter(Boolean)
                .join(" ") || undefined
            }
          >
            <span className="flex items-center gap-1.5 pr-12 md:pr-0 md:group-hover:pr-8 md:group-focus-within:pr-8">
              {project && (
                <span title={`Project: ${project.name}`} className="shrink-0 text-neutral-500 dark:text-neutral-400">
                  <Folder size={14} aria-hidden="true" />
                  <span id={`chat-project-${chatItem.id}`} className="sr-only">
                    Project: {project.name}
                  </span>
                </span>
              )}
              <span className="chat-title-viewport min-w-0 flex-1">
                <span className="chat-title-scroll block truncate">
                  <SearchHighlight text={displayTitle} query={query} />
                </span>
              </span>
            </span>
            {showExcerpt && (
              <span
                id={`search-excerpt-${chatItem.id}`}
                className="mt-1 mr-12 md:mr-8 line-clamp-3 whitespace-normal break-words text-xs font-normal text-neutral-500 dark:text-neutral-400"
              >
                <SearchHighlight text={match.excerpt} query={query} />
              </span>
            )}
          </button>
        )}
        {renamingChatId !== chatItem.id && (
          <DropdownMenu
            anchor="bottom end"
            trigger={
              <MenuButton
                aria-label={`Chat options for ${displayTitle}`}
                className="absolute right-1.5 top-2 md:top-1.5 opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 shrink-0 text-neutral-600 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-200 p-2 -m-1 rounded hover:bg-neutral-200/60 dark:hover:bg-white/10 max-md:top-1/2 max-md:m-0 max-md:flex max-md:size-10 max-md:-translate-y-1/2 max-md:items-center max-md:justify-center max-md:rounded-full max-md:p-0"
                onClick={(e) => e.stopPropagation()}
              >
                <MoreVertical size={16} />
              </MenuButton>
            }
          >
            <DropdownMenuItem icon={<Pencil size={14} />} onClick={() => startRename(chatItem)}>
              Rename
            </DropdownMenuItem>
            <DropdownMenuItem
              icon={chatItem.customIndex != null ? <PinOff size={14} /> : <Pin size={14} />}
              onClick={() => (chatItem.customIndex != null ? unpinChat(chatItem) : pinChat(chatItem))}
            >
              {chatItem.customIndex != null ? "Unpin" : "Pin"}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon={<GitBranch size={14} />}
              onClick={() => {
                void forkChat(chatItem).catch((error) => notify.error("Couldn't fork chat", error));
              }}
            >
              Fork
            </DropdownMenuItem>
            <DropdownMenuItem icon={<FolderInput size={14} />} onClick={() => setMovingChat(chatItem.id)}>
              Move to project
            </DropdownMenuItem>
            <DropdownMenuItem
              icon={<Trash size={14} />}
              destructive
              onClick={() => {
                const wasActive = chatItem.id === chatId;
                deleteChat(chatItem.id);
                if (wasActive) newChat();
              }}
            >
              Delete
            </DropdownMenuItem>
          </DropdownMenu>
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col h-full w-full">
      {/* Static header with buttons */}
      {/* Same height as the app top bar (py-2 + the 42px tab pill + 1px), so the close button
          here shares a baseline with the open button there when the sidebar toggles. */}
      <div className="flex items-center px-2 py-2 md:px-1.5 md:py-1 shrink-0 h-14 md:h-[3.6875rem] gap-1 max-md:px-3">
        {showSearch ? (
          // Inline field on the same inset as the rows; the header line below frames it.
          <div className="mx-1.5 flex flex-1 items-center gap-1">
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search…"
              aria-label="Search chats"
              className="w-full min-w-0 px-3 py-1 text-sm bg-transparent text-neutral-800 dark:text-neutral-200 placeholder-neutral-500 dark:placeholder-neutral-400 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                setShowSearch(false);
                setSearchQuery("");
              }}
              className="p-2 md:p-1.5 text-neutral-500 dark:text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors"
              aria-label="Close search"
            >
              <X size={20} />
            </button>
          </div>
        ) : (
          <>
            <ProjectPicker />
            <div className="ml-auto flex items-center gap-2 md:gap-1 shrink-0">
              {/* Phones keep a search field below the header instead of a toggle. */}
              <button
                type="button"
                onClick={() => setShowSearch(true)}
                className="hidden md:block p-2 md:p-1.5 text-neutral-600 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-200 hover:bg-neutral-200/60 dark:hover:bg-white/10 rounded transition-all duration-200"
                aria-label="Search chats"
              >
                <Search size={20} />
              </button>
              <button
                type="button"
                onClick={() => setShowSidebar(false)}
                className="p-2 md:p-1.5 text-neutral-600 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-200 hover:bg-neutral-200/60 dark:hover:bg-white/10 rounded transition-all duration-200 max-md:press max-md:flex max-md:size-10 max-md:items-center max-md:justify-center max-md:rounded-full max-md:bg-black/6 max-md:p-0 max-md:text-neutral-800 max-md:dark:bg-white/10 max-md:dark:text-neutral-100"
                aria-label="Close sidebar"
              >
                <PanelRightOpen size={20} className="hidden md:block" />
                <X size={20} className="md:hidden" />
              </button>
            </div>
          </>
        )}
      </div>

      {movingChat && <MoveChatDialog chatId={movingChat} onClose={() => setMovingChat(null)} />}
      {/* Scrollable content area */}
      <VirtualChatList
        items={flatSidebarItems}
        hasPinned={pinnedChats.length > 0}
        tuckHeader={showSidebar}
        header={
          // Phones: the search field hides above the list and a pull down reveals it, as in iOS lists.
          <div className="px-3 pt-1 pb-2 md:hidden">
            <div className="flex h-10 items-center gap-2 rounded-xl bg-black/6 px-3 dark:bg-white/10">
              <Search size={17} className="shrink-0 text-neutral-500 dark:text-neutral-400" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search"
                aria-label="Search chats"
                enterKeyHint="search"
                className="min-w-0 flex-1 bg-transparent text-base text-neutral-800 placeholder-neutral-500 focus:outline-none dark:text-neutral-100 dark:placeholder-neutral-400 [&::-webkit-search-cancel-button]:hidden"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Clear search"
                  className="flex size-7 items-center justify-center rounded-full bg-neutral-400/60 text-white dark:bg-neutral-500/70"
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </div>
        }
        renderItem={(item) => {
          if (item.type === "item") return renderChatItem(item.chat);
          const group = item.group;
          return (
            <div className="flex items-center justify-between pl-3 pr-0.5 py-1 text-xs font-medium text-neutral-400 dark:text-neutral-500 uppercase tracking-wide group/section max-md:pl-4 max-md:text-[13px]">
              <span>{group.category}</span>
              <DropdownMenu
                anchor="bottom end"
                trigger={
                  <MenuButton
                    className="opacity-0 group-hover/section:opacity-100 transition-opacity duration-200 shrink-0 text-neutral-500 dark:text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 p-0 rounded hover:bg-neutral-200/60 dark:hover:bg-white/10"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <MoreVertical size={16} />
                  </MenuButton>
                }
              >
                <DropdownMenuItem
                  icon={<Trash size={14} />}
                  destructive
                  onClick={() => {
                    const hasActive = group.chats.some((c) => c.id === chatId);
                    group.chats.forEach((chatItem) => deleteChat(chatItem.id));
                    if (hasActive) newChat();
                  }}
                >
                  Delete All
                </DropdownMenuItem>
              </DropdownMenu>
            </div>
          );
        }}
      >
        {/* Pinned chats section (non-virtualized, drag-and-drop) */}
        {pinnedChats.length > 0 && (
          <div className="px-3 pt-2">
            <div className="flex items-center justify-between pl-3 pr-0.5 py-1 text-xs font-medium text-neutral-400 dark:text-neutral-500 uppercase tracking-wide group/section max-md:pl-4 max-md:text-[13px]">
              <span>Pinned</span>
              <DropdownMenu
                anchor="bottom end"
                trigger={
                  <MenuButton
                    className="opacity-0 group-hover/section:opacity-100 transition-opacity duration-200 shrink-0 text-neutral-500 dark:text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 p-0 rounded hover:bg-neutral-200/60 dark:hover:bg-white/10"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <MoreVertical size={16} />
                  </MenuButton>
                }
              >
                <DropdownMenuItem
                  icon={<PinOff size={14} />}
                  onClick={() => {
                    pinnedChats.forEach((c) => {
                      unpinChat(c);
                    });
                  }}
                >
                  Unpin All
                </DropdownMenuItem>
              </DropdownMenu>
            </div>
            {pinnedChats.map((chatItem) => (
              <div key={chatItem.id}>{renderChatItem(chatItem, { draggable: true })}</div>
            ))}
          </div>
        )}
      </VirtualChatList>
    </div>
  );
}

/** Keep the mutable virtualizer outside the compiler's memoized sidebar. */
function VirtualChatList({
  items,
  hasPinned,
  header,
  tuckHeader,
  renderItem,
  children,
}: {
  items: FlatSidebarItem[];
  hasPinned: boolean;
  /** Rendered above the list inside the scroll area and scrolled out of view at first. */
  header?: ReactNode;
  /** Each time this turns true (the drawer opens), the header is scrolled out of view again. */
  tuckHeader?: boolean;
  renderItem: (item: FlatSidebarItem) => ReactNode;
  children: ReactNode;
}) {
  "use no memo";
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  // Tuck the header away whenever the drawer opens; it has no height on desktop, so
  // this is a no-op there. The list body is at least a viewport tall so the header can
  // always scroll out, even above a short list.
  useLayoutEffect(() => {
    if (!tuckHeader) return;
    const scroller = scrollRef.current;
    const head = headerRef.current;
    if (scroller && head) scroller.scrollTop = head.offsetHeight;
  }, [tuckHeader]);

  // Pull-to-reveal with resistance. From the tucked position a downward drag
  // reveals the header at a damped rate and needs a deliberate pull to commit;
  // a short pull springs back. A scroll that comes to rest over the header
  // settles to the nearer edge, so it is never left half shown. Settling runs
  // on its own short ease-out so it feels the same in every browser.
  useEffect(() => {
    const scroller = scrollRef.current;
    const head = headerRef.current;
    if (!scroller || !head) return;
    const height = () => head.offsetHeight;
    let frame = 0;
    const settle = (to: number) => {
      cancelAnimationFrame(frame);
      const from = scroller.scrollTop;
      if (Math.abs(to - from) < 0.5) return;
      const start = performance.now();
      const duration = 220;
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / duration);
        const eased = 1 - (1 - t) ** 3;
        scroller.scrollTop = from + (to - from) * eased;
        if (t < 1) frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    };

    let touching = false;
    let pulling = false;
    let startY = 0;
    let pull = 0;
    let idle = 0;
    const onStart = (event: TouchEvent) => {
      cancelAnimationFrame(frame);
      touching = true;
      pulling = false;
      pull = 0;
      if (height() > 0 && Math.abs(scroller.scrollTop - height()) < 1) {
        startY = event.touches[0].clientY;
        pulling = true;
      }
    };
    const onMove = (event: TouchEvent) => {
      if (!pulling) return;
      const delta = event.touches[0].clientY - startY;
      if (delta <= 0) {
        pulling = false;
        return;
      }
      event.preventDefault();
      pull = delta;
      // Resistance: the header follows at under half the finger's travel.
      scroller.scrollTop = height() - Math.min(height(), delta * 0.45);
    };
    const onEnd = () => {
      touching = false;
      if (!pulling) return;
      pulling = false;
      settle(pull > 70 ? 0 : height());
    };
    // Once a free scroll comes to rest over the header, snap to the nearer edge.
    const onScroll = () => {
      clearTimeout(idle);
      idle = window.setTimeout(() => {
        const top = scroller.scrollTop;
        if (!touching && top > 0 && top < height()) settle(top < height() / 2 ? 0 : height());
      }, 90);
    };
    scroller.addEventListener("touchstart", onStart, { passive: true });
    scroller.addEventListener("touchmove", onMove, { passive: false });
    scroller.addEventListener("touchend", onEnd);
    scroller.addEventListener("touchcancel", onEnd);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(idle);
      scroller.removeEventListener("touchstart", onStart);
      scroller.removeEventListener("touchmove", onMove);
      scroller.removeEventListener("touchend", onEnd);
      scroller.removeEventListener("touchcancel", onEnd);
      scroller.removeEventListener("scroll", onScroll);
    };
  }, []);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => {
      const item = items[index];
      return item.type === "header" ? `group:${item.group.category}` : item.chat.id;
    },
    estimateSize: (index) => (items[index].type === "header" ? 28 : 34),
    overscan: 15,
  });
  const rows = virtualizer.getVirtualItems();
  return (
    <div className="flex-1 overflow-y-auto overflow-x-hidden" ref={scrollRef}>
      {header && <div ref={headerRef}>{header}</div>}
      <div className="max-md:min-h-full">
        {children}
        <div
          className={cn("relative pb-1 max-md:pb-3", hasPinned ? "pt-3" : "pt-2")}
          style={{ height: virtualizer.getTotalSize() }}
        >
          <div className="absolute inset-x-0 top-0 px-3" style={{ transform: `translateY(${rows[0]?.start ?? 0}px)` }}>
            {rows.map((row) => {
              const item = items[row.index];
              return (
                <div
                  key={row.key}
                  data-index={row.index}
                  ref={virtualizer.measureElement}
                  className={cn(item.type === "header" && "pt-3")}
                >
                  {renderItem(item)}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
