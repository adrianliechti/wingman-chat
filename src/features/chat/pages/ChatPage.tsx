import { ConversationUiProvider } from "@/shared/ui/inlineUi/UiRenderer";
import { MarkdownNavigationContext } from "@/shared/ui/MarkdownNavigationContext";
import { submissionText } from "@/shared/lib/inlineUi/diagnostics";
import type { UiSubmission } from "@/shared/lib/inlineUi/runtime";
import { userMessage } from "@/shared/lib/messages";
import { ChatInterrupts } from "../components/ChatInterrupts";
import { useLocation, useMatch, useNavigate } from "@tanstack/react-router";
import { AppWindow, ArrowDown, Info, Plus as PlusIcon, Shapes } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentDrawer } from "@/features/agent/components/AgentDrawer";
import { LibraryDialog } from "@/features/agent/components/LibraryDialog";
import { useAgents } from "@/features/agent/hooks/useAgents";
import { ArtifactsDrawer } from "@/features/artifacts/components/ArtifactsDrawer";
import { useArtifacts } from "@/features/artifacts/hooks/useArtifacts";
import { EdgeLatch } from "@/features/chat/components/EdgeLatch";
import { PanelShell } from "@/features/chat/components/PanelShell";
import { AgentButton } from "@/features/chat/components/AgentButton";
import { ChatConsentBackdrop, ChatConsentBanner } from "@/features/chat/components/ChatConsentOverlay";
import { ChatInput } from "@/features/chat/components/ChatInput";
import { ChatMessage } from "@/features/chat/components/ChatMessage";
import { ChatAnnouncement } from "@/features/chat/components/ChatAnnouncement";
import { ChatSidebar } from "@/features/chat/components/ChatSidebar";
import { ChatToolGroup } from "@/features/chat/components/ChatToolGroup";
import { groupRenderUnits, isToolOnlyMessage } from "@/features/chat/components/chatMessageUtils";
import { useChat } from "@/features/chat/hooks/useChat";
import { useChatNavigate } from "@/features/chat/hooks/useChatNavigate";
import { useSearchMessage } from "@/features/chat/hooks/useSearchMessage";
import { useChangeHighlight } from "@/features/chat/hooks/useChangeHighlight";
import { useDrawerExclusivity } from "@/features/chat/hooks/useDrawerExclusivity";
import { useDrawerResize } from "@/features/chat/hooks/useDrawerResize";
import { useSkills } from "@/features/skills/hooks/useSkills";
import type { Skill } from "@/features/skills/lib/skillParser";
import { useVoice } from "@/features/voice/hooks/useVoice";
import { getConfig } from "@/shared/config";
import { useChatScroll } from "@/shared/hooks/useChatScroll";
import { useBreakpoint } from "@/shared/hooks/useMediaQuery";
import { cn } from "@/shared/lib/cn";
import { navButtonClassName } from "@/shared/ui/actionButton";
import { sanitizeHtmlToReact } from "@/shared/lib/htmlToReact";
import { AppDrawer } from "@/shell/components/AppDrawer";
import { BackgroundImage } from "@/shell/components/BackgroundImage";
import { useApp } from "@/shell/hooks/useApp";
import { useBackground } from "@/shell/hooks/useBackground";
import { useLayout } from "@/shell/hooks/useLayout";
import { useNavigation } from "@/shell/hooks/useNavigation";
import { useSidebar } from "@/shell/hooks/useSidebar";
import { useProjects } from "@/features/projects/context/ProjectsContext";
import { ProjectSettings } from "@/features/projects/components/ProjectSettings";

function loadDisclaimer() {
  try {
    const config = getConfig();
    return config.disclaimer?.trim() ? sanitizeHtmlToReact(config.disclaimer, { keyPrefix: "chat-disclaimer" }) : null;
  } catch {
    return null;
  }
}

// Memoized disclaimer component to avoid re-computing on every render
const Disclaimer = () => {
  const disclaimer = useMemo(() => loadDisclaimer(), []);

  if (!disclaimer) return null;

  return (
    <div className="mb-6 mx-auto max-w-2xl">
      <div className="flex items-start justify-center gap-2 px-4 py-3">
        <Info size={16} className="text-neutral-500 dark:text-neutral-400 shrink-0" />
        <div className="text-xs text-neutral-600 dark:text-neutral-400 text-left">{disclaimer}</div>
      </div>
    </div>
  );
};

export function ChatPage() {
  const {
    messages,
    selectChat,
    loadChat,
    chat,
    chatId: selectedChatId,
    chatLoading,
    chatError,
    chats,
    chatsLoaded,
    isResponding,
    pendingElicitation,
    interruptState,
    sendMessage,
  } = useChat();
  const handleUiSubmission = useCallback(
    async (submission: UiSubmission) => {
      await sendMessage(userMessage(submissionText(submission), { metadata: { a2ui: submission } }));
    },
    [sendMessage],
  );
  const { isListening, stopVoice } = useVoice();

  const navigate = useNavigate();
  const { newChat } = useChatNavigate();
  const { editingProjectId } = useProjects();
  // Each click applies once, even if the draft is already open or later remounts.
  const [focusRequest, setFocusRequest] = useState(0);
  const handledFocusRequest = useRef(0);
  const takeFocusRequest = useCallback(() => {
    if (handledFocusRequest.current === focusRequest) return false;
    handledFocusRequest.current = focusRequest;
    return true;
  }, [focusRequest]);

  // selectChat(null) already leaves realtime for a new chat without touching
  // the model stored on the chat being left.
  const handleNewChat = useCallback(() => {
    if (isListening) {
      void stopVoice();
    }
    setFocusRequest((request) => request + 1);
    newChat();
  }, [isListening, stopVoice, newChat]);

  const chatIdMatch = useMatch({ from: "/app/chat/$chatId", shouldThrow: false });
  const messageMatch = useMatch({ from: "/app/chat/$chatId/$messageId", shouldThrow: false });
  const routeChatId = messageMatch?.params.chatId ?? chatIdMatch?.params.chatId;
  const searchQuery = useLocation({ select: (location) => location.state.chatSearchQuery });
  const navigationKey = useLocation({
    select: (location) => location.state.chatSearchNavigationId ?? location.state.__TSR_key,
  });

  const showChatLoading = !chats.some((c) => c.id === selectedChatId);

  // Sync URL → state for deep links and browser back/forward navigation.
  // User-initiated actions (plus button, sidebar clicks) go through useChatNavigate
  // which sets both state and URL directly, so this only catches external URL changes.
  useEffect(() => {
    const activeChatId = selectedChatId;

    if (routeChatId && routeChatId !== activeChatId) {
      // Only select the chat once chats have loaded from storage — otherwise we might
      // redirect away from a valid chat that hasn't been read from OPFS yet.
      if (!chatsLoaded) return;

      const chatExists = chats.some((c) => c.id === routeChatId);
      if (chatExists) {
        selectChat(routeChatId);
      } else {
        // The chat ID in the URL doesn't exist — redirect to new chat
        void navigate({ to: "/chat", replace: true });
      }
    } else if (!routeChatId && activeChatId) {
      // Only reset when the route previously had a chatId (explicit navigation away).
      // If undefined, this is a transient render during implicit chat creation.
      if (previousRouteChatIdRef.current !== undefined) {
        selectChat(null);
      }
    }

    previousRouteChatIdRef.current = routeChatId;
  }, [routeChatId, selectedChatId, selectChat, chats, chatsLoaded, navigate]);

  // Sync state → URL when a chat is implicitly created during message send.
  // The URL is still /chat but chatId just appeared — update to /chat/$chatId.
  useEffect(() => {
    const previousChatId = previousChatIdRef.current;
    const currentChatId = chat?.id ?? null;

    if (currentChatId && !routeChatId && previousChatId === null) {
      void navigate({ to: "/chat/$chatId", params: { chatId: currentChatId }, replace: true });
    }

    previousChatIdRef.current = currentChatId;
  }, [chat?.id, navigate, routeChatId]);

  const { layoutMode } = useLayout();
  const { showArtifactsDrawer, toggleArtifactsDrawer, setShowArtifactsDrawer, registerArtifactPanel } = useArtifacts();
  useLayoutEffect(registerArtifactPanel, [registerArtifactPanel]);
  const { agents, currentAgent, updateAgent, showAgentDrawer, setShowAgentDrawer } = useAgents();
  const { showSkillCatalog, skillCatalogTarget, skillCatalogSection, closeSkillCatalog } = useSkills();

  const agentSkillIds = useMemo(() => new Set(currentAgent?.skills ?? []), [currentAgent]);
  const agentPluginIds = useMemo(() => new Set(currentAgent?.plugins ?? []), [currentAgent]);

  const handlePluginToggle = useCallback(
    (pluginId: string) => {
      if (!currentAgent) return;
      const current = currentAgent.plugins ?? [];
      const next = current.includes(pluginId) ? current.filter((id) => id !== pluginId) : [...current, pluginId];
      updateAgent(currentAgent.id, { plugins: next });
    },
    [currentAgent, updateAgent],
  );

  const handleSkillToggle = useCallback(
    (skillName: string) => {
      if (!currentAgent) return;
      const current = currentAgent.skills ?? [];
      const next = current.includes(skillName) ? current.filter((n) => n !== skillName) : [...current, skillName];
      updateAgent(currentAgent.id, { skills: next });
    },
    [currentAgent, updateAgent],
  );

  const handleSkillSaved = useCallback(
    (skill: Skill, isNew: boolean, oldName?: string) => {
      if (isNew && currentAgent) {
        updateAgent(currentAgent.id, { skills: [...(currentAgent.skills ?? []), skill.name] });
      } else if (oldName) {
        for (const a of agents) {
          if (a.skills?.includes(oldName)) {
            updateAgent(a.id, { skills: a.skills.map((n) => (n === oldName ? skill.name : n)) });
          }
        }
      }
    },
    [currentAgent, agents, updateAgent],
  );

  const handleSkillImported = useCallback(
    (names: string[]) => {
      if (!currentAgent) return;
      updateAgent(currentAgent.id, { skills: [...(currentAgent.skills ?? []), ...names] });
    },
    [currentAgent, updateAgent],
  );
  const { showAppDrawer, hasAppContent, activeApp, toggleAppDrawer, setShowAppDrawer } = useApp();

  // Only need backgroundImage to check if background should be shown
  const { backgroundImage } = useBackground();

  // Track if we're on mobile for drawer positioning
  const isMobile = !useBreakpoint("md");

  const APP_MIN_PX = 360;
  const ARTIFACTS_MIN_PX = 360;

  // Drawer resize state — each hook owns widthVw + isResizing + the mousedown handler.
  const {
    widthVw: agentWidthVw,
    setWidthVw: setAgentWidthVw,
    isResizing: isAgentResizing,
    handleMouseDown: handleAgentResizeMouseDown,
  } = useDrawerResize({
    defaultWidthVw: 22,
    closeThresholdPx: 200,
    minPanelPx: 280,
    maxPanelPx: 500,
    anchoredAtRight: true,
    getSiblingOffsetPx: () =>
      showArtifactsDrawer
        ? (artifactsWidthVw / 100) * window.innerWidth
        : showAppDrawer
          ? (appWidthVw / 100) * window.innerWidth
          : 0,
    setSiblingWidthVw: (widthVw) =>
      showArtifactsDrawer ? setArtifactsWidthVw(widthVw) : showAppDrawer ? setAppWidthVw(widthVw) : undefined,
    siblingMinPx: showArtifactsDrawer ? ARTIFACTS_MIN_PX : showAppDrawer ? APP_MIN_PX : 0,
    show: showAgentDrawer,
    setShow: setShowAgentDrawer,
  });

  const {
    widthVw: appWidthVw,
    setWidthVw: setAppWidthVw,
    isResizing: isAppResizing,
    handleMouseDown: handleAppResizeMouseDown,
  } = useDrawerResize({
    defaultWidthVw: 50,
    closeThresholdPx: 120,
    minPanelPx: APP_MIN_PX,
    getSiblingOffsetPx: () => (showAgentDrawer ? (agentWidthVw / 100) * window.innerWidth : 0),
    setSiblingWidthVw: (widthVw) => (showAgentDrawer ? setAgentWidthVw(widthVw) : undefined),
    siblingMinPx: 280,
    show: showAppDrawer,
    setShow: setShowAppDrawer,
  });

  const {
    widthVw: artifactsWidthVw,
    setWidthVw: setArtifactsWidthVw,
    isResizing: isArtifactsResizing,
    handleMouseDown: handleArtifactsResizeMouseDown,
  } = useDrawerResize({
    defaultWidthVw: 50,
    closeThresholdPx: 220,
    minPanelPx: ARTIFACTS_MIN_PX,
    getSiblingOffsetPx: () => (showAgentDrawer ? (agentWidthVw / 100) * window.innerWidth : 0),
    setSiblingWidthVw: (widthVw) => (showAgentDrawer ? setAgentWidthVw(widthVw) : undefined),
    siblingMinPx: 280,
    show: showArtifactsDrawer,
    setShow: setShowArtifactsDrawer,
  });

  // Mutual exclusivity: closing one drawer when another opens
  const isSwapping = useDrawerExclusivity({
    showApp: showAppDrawer,
    setShowApp: setShowAppDrawer,
    appWidthVw,
    setAppWidthVw,
    showArtifacts: showArtifactsDrawer,
    setShowArtifacts: setShowArtifactsDrawer,
    artifactsWidthVw,
    setArtifactsWidthVw,
    showAgent: showAgentDrawer,
    setShowAgent: setShowAgentDrawer,
  });

  // When the agent drawer and a sibling drawer (artifacts or app) are both open on
  // desktop, their combined width can squeeze the chat column below its 400px
  // minimum. Shrink the agent toward its minimum first (it's the secondary config
  // panel), then take any remaining overflow out of the larger sibling.
  // Skipped while a drawer is actively being resized — the drag handler already
  // enforces the chat minimum live, and running this in parallel causes a
  // setState ping-pong (flicker) that fights the drag.
  useEffect(() => {
    const siblingOpen = showArtifactsDrawer || showAppDrawer;
    if (!showAgentDrawer || !siblingOpen || window.innerWidth < 768) return;
    if (isAgentResizing || isAppResizing || isArtifactsResizing) return;

    const vw = window.innerWidth;
    const MIN_CHAT_PX = 400;
    const MIN_AGENT_PX = 280;
    const MAX_AGENT_PX = 500;
    const GAP_PX = 24; // 0.75rem (agent) + 0.75rem (sibling) ≈ 24px
    const budget = vw - MIN_CHAT_PX - GAP_PX; // width shared by agent + sibling

    const siblingWidthVw = showAppDrawer ? appWidthVw : artifactsWidthVw;
    const setSiblingWidthVw = showAppDrawer ? setAppWidthVw : setArtifactsWidthVw;
    const agentPx = (agentWidthVw / 100) * vw;
    const siblingPx = (siblingWidthVw / 100) * vw;

    let nextAgentPx = Math.min(agentPx, MAX_AGENT_PX);
    let nextSiblingPx = siblingPx;
    if (nextAgentPx + nextSiblingPx > budget) {
      nextAgentPx = Math.max(MIN_AGENT_PX, budget - siblingPx);
      nextSiblingPx = Math.min(siblingPx, Math.max(0, budget - nextAgentPx));
    }

    if (nextAgentPx !== agentPx) setAgentWidthVw((nextAgentPx / vw) * 100);
    if (nextSiblingPx !== siblingPx) setSiblingWidthVw((nextSiblingPx / vw) * 100);
  }, [
    showArtifactsDrawer,
    showAppDrawer,
    showAgentDrawer,
    isAgentResizing,
    isAppResizing,
    isArtifactsResizing,
    agentWidthVw,
    artifactsWidthVw,
    appWidthVw,
    setAgentWidthVw,
    setArtifactsWidthVw,
    setAppWidthVw,
  ]);

  // Right-edge offset for content (chat column + footer) that must clear the open
  // right-side drawer(s). Both the main margin and the fixed footer use this, so it
  // lives in one place to stay in sync. `null` when nothing needs offsetting.
  const drawerSiblingVw = showAppDrawer ? appWidthVw : showArtifactsDrawer ? artifactsWidthVw : null;
  const contentRightOffset = isMobile
    ? undefined
    : drawerSiblingVw !== null
      ? `calc(${drawerSiblingVw}vw + ${showAgentDrawer ? `${agentWidthVw}vw + 1.5rem` : "0.75rem"})`
      : showAgentDrawer
        ? `calc(${agentWidthVw}vw + 0.75rem)`
        : undefined;
  // Right-side panel shells make room for the open agent drawer by this much.
  const agentOffsetVw = !isMobile && showAgentDrawer ? agentWidthVw : 0;
  // Whether the drawer driving that offset is mid-drag (so the footer tracks instantly).
  const isContentOffsetResizing =
    isAgentResizing || (showAppDrawer && isAppResizing) || (showArtifactsDrawer && isArtifactsResizing);

  // Sidebar integration (now only controls visibility)
  const { setSidebarContent, showSidebar, sidebarWidth, isSidebarResizing } = useSidebar();
  const { setRightActions } = useNavigation();

  // Ref to track chat input height for dynamic padding
  const [chatInputHeight, setChatInputHeight] = useState(112); // Default to pb-28 (7rem = 112px)
  const previousChatIdRef = useRef<string | null>(null);
  // Tracks the previous *route* chatId (from the URL). Used to distinguish a
  // genuine user navigation away from a chat from a transient router render
  // that occurs while an implicit chat creation navigates to /chat/$chatId.
  // Previous route chatId — distinguishes real navigation from implicit-creation renders
  const previousRouteChatIdRef = useRef<string | undefined>(undefined);

  // Persisted IDs survive streaming, edits and reloads. Scope legacy fallbacks
  // to the chat without mutating refs during a potentially interrupted render.
  const messageScope = chat?.id ?? routeChatId ?? "__draft__";
  const messageRenderKeys = messages.map((message, index) => `${messageScope}:${message.id ?? index}`);

  // Fold runs of consecutive tool results into collapsible groups so tool-heavy
  // turns read as one tidy "Used N tools" row instead of a scattered stack.
  const renderUnits = useMemo(
    () => groupRenderUnits(messages, isResponding, pendingElicitation?.toolCallId ?? null),
    [messages, isResponding, pendingElicitation?.toolCallId],
  );

  const { handleScrollContainerRef, handleSpacerRef, isAtBottom, goToLatest, goToTarget, scrollElement } =
    useChatScroll({
      resetKey: chat?.id ?? routeChatId ?? "__draft__",
      messages,
      isResponding,
      requestKey:
        pendingElicitation?.elicitation ?? interruptState?.interrupts.map((interrupt) => interrupt.id).join(","),
    });
  useSearchMessage(
    scrollElement,
    chat?.id === routeChatId ? messageMatch?.params.messageId : undefined,
    searchQuery,
    navigationKey,
    goToTarget,
  );
  useChangeHighlight(scrollElement, isResponding, chat?.id ?? routeChatId ?? "__draft__");

  // Set up navigation actions. Phones have no edge latches; the artifact and app
  // panels open from the composer's plus sheet instead.
  useEffect(() => {
    setRightActions(
      <div className="flex items-center gap-2 max-md:gap-0">
        {!editingProjectId && <AgentButton />}
        <button type="button" className={navButtonClassName} onClick={handleNewChat} aria-label="New chat">
          <PlusIcon size={20} />
        </button>
      </div>,
    );

    return () => {
      setRightActions(null);
    };
  }, [setRightActions, handleNewChat, editingProjectId]);

  // Create sidebar content with useMemo to avoid infinite re-renders
  const sidebarContent = useMemo(() => {
    return <ChatSidebar />;
  }, []);

  // Set up sidebar content when it changes
  useEffect(() => {
    setSidebarContent(sidebarContent);
    return () => setSidebarContent(null);
  }, [sidebarContent, setSidebarContent]);

  const measureFooter = useCallback((footer: HTMLElement | null) => {
    if (!footer) return;
    // Measure during attachment, before the initial scroll-to-bottom. The
    // observer also catches font loading, attachments and viewport changes.
    const measure = () => setChatInputHeight(footer.getBoundingClientRect().height + 24);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(footer);
    return () => observer.disconnect();
  }, []);

  if (editingProjectId) return <ProjectSettings key={editingProjectId} projectId={editingProjectId} />;

  return (
    <div className="h-full w-full flex overflow-hidden relative">
      <BackgroundImage opacity={messages.length === 0 && !showArtifactsDrawer ? 80 : 0} />

      <div
        className={`flex-1 flex flex-col overflow-hidden relative ${isArtifactsResizing || isAppResizing || isAgentResizing ? "" : "transition-all duration-500 ease-in-out"}`}
        style={contentRightOffset ? { marginRight: contentRightOffset } : undefined}
      >
        <main className="flex-1 flex flex-col overflow-hidden relative">
          {chatError ? (
            <div className="m-auto p-6 text-sm text-neutral-500" role="alert">
              {chatError}
              {selectedChatId && (
                <button
                  type="button"
                  className="ml-3 underline"
                  onClick={() => {
                    void loadChat(selectedChatId).catch(console.error);
                  }}
                >
                  Retry
                </button>
              )}
            </div>
          ) : chatLoading && (showChatLoading || messages.length === 0) ? null : messages.length === 0 ? (
            <div className="flex-1 flex items-center justify-center pt-16 relative">
              <div className="flex flex-col items-center text-center relative z-10 w-full max-w-4xl px-4 mb-16 md:mb-32">
                {/* Logo - only show if no background image is available */}
                {!backgroundImage && (
                  <div className="mb-8">
                    <img src="/icon.svg" alt="Wingman Chat" className="h-24 w-24 opacity-70" />
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div
              className="flex-1 overflow-auto [overflow-anchor:none] transition-opacity duration-300 relative"
              ref={handleScrollContainerRef}
              onTouchStart={() => {
                if (document.activeElement instanceof HTMLElement) {
                  document.activeElement.blur();
                }
              }}
            >
              <div
                className={cn(
                  "px-3 md:pt-[calc(var(--safe-top)+4.5rem)] transition-[max-width] duration-150 ease-out max-md:px-4 max-md:pt-[calc(var(--app-topbar)+0.5rem)]",
                  layoutMode === "wide" ? "max-w-full md:max-w-[80vw] mx-auto" : "max-content-width",
                )}
                style={{ paddingBottom: chatInputHeight }}
              >
                <Disclaimer />

                <MarkdownNavigationContext value={goToTarget}>
                  <ConversationUiProvider
                    owner={chat?.id ?? selectedChatId ?? "new-chat"}
                    messages={messages}
                    streaming={isResponding}
                    onSubmit={handleUiSubmission}
                  >
                    {renderUnits.map((unit) => {
                      if (unit.kind === "toolGroup") {
                        // Key off the first tool-call id — stable as the group grows and across restarts.
                        const first = messages[unit.indices[0]].parts.find((part) => part.type === "tool-call");
                        const groupKey = first ? `group:${first.id}` : `group:${messageRenderKeys[unit.indices[0]]}`;
                        return (
                          <div key={groupKey} className="flow-root" data-role="tool-group">
                            <ChatToolGroup messages={messages} indices={unit.indices} reply={unit.reply} />
                          </div>
                        );
                      }
                      const index = unit.index;
                      const message = messages[index];
                      // Tool-only turns are tagged so the scroll pin anchors to prompts and replies.
                      const dataRole = isToolOnlyMessage(message) ? "tool" : message.role;
                      return (
                        <div
                          key={messageRenderKeys[index]}
                          className="flow-root"
                          data-role={dataRole}
                          data-message-id={message.id}
                          data-markdown-document
                        >
                          <ChatMessage
                            index={index}
                            message={message}
                            isLast={index === messages.length - 1}
                            isResponding={isResponding}
                            foldedReasoning={unit.foldedReasoning}
                          />
                        </div>
                      );
                    })}
                    <ChatInterrupts />
                  </ConversationUiProvider>
                </MarkdownNavigationContext>
                {/* Spacer — allows the last user message to scroll to the top */}
                <div ref={handleSpacerRef} aria-hidden="true" />
              </div>
            </div>
          )}

          {messages.length > 0 && (
            <div
              aria-hidden="true"
              className="scroll-edge-bottom absolute inset-x-0 bottom-0 z-10 md:hidden"
              style={{ height: chatInputHeight }}
            />
          )}

          {messages.length > 0 && !isAtBottom && (
            <button
              type="button"
              onClick={goToLatest}
              className="glass press absolute left-1/2 z-10 flex h-10 -translate-x-1/2 items-center gap-2 rounded-full px-4 text-sm font-medium text-neutral-800 md:h-auto md:px-3 md:py-2 md:text-neutral-700 md:hover:text-neutral-900 dark:text-neutral-100 md:dark:text-neutral-200 md:dark:hover:text-neutral-50"
              style={{ bottom: chatInputHeight + 16 }}
              title="Follow latest response"
            >
              <ArrowDown size={16} />
              <span>Latest</span>
            </button>
          )}
        </main>
        <ChatConsentBackdrop />
      </div>

      <footer
        ref={measureFooter}
        className={cn(
          "fixed bottom-(--app-keyboard) left-0 pl-[max(var(--safe-left),0.75rem)] pr-[max(var(--safe-right),0.75rem)] pb-[calc(var(--safe-bottom)+0.5rem)] md:pb-[calc(var(--safe-bottom)+1rem)] pointer-events-none z-20 transition-[left,right] duration-500 ease-in-out",
          "right-0",
        )}
        style={{
          // Offset past the (resizable) sidebar so the input never sits under it.
          ...(!isMobile && showSidebar && !showAgentDrawer && !showAppDrawer && !showArtifactsDrawer
            ? { left: sidebarWidth + 12 }
            : {}),
          // Offset past the open right-side drawer(s); track the edge instantly while dragging.
          ...(contentRightOffset
            ? {
                right: contentRightOffset,
                ...(isContentOffsetResizing ? { transition: "right 50ms ease-out" } : {}),
              }
            : {}),
          // While dragging the sidebar, track its edge instantly instead of the 500ms ease.
          ...(isSidebarResizing ? { transition: "left 50ms ease-out" } : {}),
        }}
      >
        <div
          className={cn(
            "relative md:max-w-4xl mx-auto transition-transform duration-500 ease-in-out",
            messages.length === 0 &&
              !showAppDrawer &&
              !showAgentDrawer &&
              !showArtifactsDrawer &&
              "md:translate-y-[min(0px,calc(50%-var(--app-height)/3))]",
          )}
        >
          <div className="pointer-events-auto">
            <ChatInput takeFocusRequest={selectedChatId ? undefined : takeFocusRequest} />
          </div>
        </div>
      </footer>

      <ChatAnnouncement />
      <ChatConsentBanner />

      {/* Right-side panels. Each shell is always mounted and slides with `translate`
          (see PanelShell); the artifact and app shells also carry their edge latch. */}
      <PanelShell
        open={showArtifactsDrawer}
        widthVw={artifactsWidthVw}
        offsetVw={agentOffsetVw}
        resizing={isArtifactsResizing || isAgentResizing || isSwapping}
        compact={isMobile}
        className="z-20"
        resizeLabel="Resize artifacts panel"
        onResizeStart={handleArtifactsResizeMouseDown}
        onClose={toggleArtifactsDrawer}
        ownsHeader={isMobile}
        latch={
          <EdgeLatch
            label="Artifacts"
            icon={<Shapes size={16} className="-rotate-90" />}
            open={showArtifactsDrawer}
            hidden={isMobile}
            shiftVw={showAppDrawer ? appWidthVw : 0}
            resizing={isAppResizing || isSwapping}
            compact={isMobile}
            onClick={toggleArtifactsDrawer}
          />
        }
      >
        <ArtifactsDrawer />
      </PanelShell>
      <PanelShell
        open={showAgentDrawer}
        preserveState
        widthVw={agentWidthVw}
        resizing={isAgentResizing}
        compact={isMobile}
        className="z-25"
        resizeLabel="Resize agent panel"
        onResizeStart={handleAgentResizeMouseDown}
      >
        <AgentDrawer key={selectedChatId ?? "__draft__"} />
      </PanelShell>
      {/* App drawer for MCP tool UIs stays mounted so its iframe survives closing. */}
      <PanelShell
        open={showAppDrawer}
        widthVw={appWidthVw}
        offsetVw={agentOffsetVw}
        resizing={isAppResizing || isAgentResizing || isSwapping}
        compact={isMobile}
        keepMounted
        className="z-20"
        resizeLabel="Resize app panel"
        onResizeStart={handleAppResizeMouseDown}
        onClose={toggleAppDrawer}
        latch={
          hasAppContent && (
            <EdgeLatch
              label={activeApp?.title ?? "App"}
              name={activeApp?.title ?? "app"}
              icon={<AppWindow size={16} className="-rotate-90" />}
              open={showAppDrawer}
              hidden={isMobile}
              shiftVw={showArtifactsDrawer ? artifactsWidthVw : 0}
              resizing={isArtifactsResizing || isSwapping}
              compact={isMobile}
              slot={1}
              onClick={toggleAppDrawer}
            />
          )
        }
      >
        <AppDrawer />
      </PanelShell>
      <LibraryDialog
        isOpen={showSkillCatalog}
        onClose={closeSkillCatalog}
        enabledSkillNames={agentSkillIds}
        onToggle={currentAgent ? handleSkillToggle : undefined}
        enabledPluginIds={agentPluginIds}
        onTogglePlugin={currentAgent ? handlePluginToggle : undefined}
        onSkillSaved={handleSkillSaved}
        onImported={handleSkillImported}
        initialSkillName={skillCatalogTarget ?? undefined}
        initialSection={skillCatalogSection}
      />
    </div>
  );
}
