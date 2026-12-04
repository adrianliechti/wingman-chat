import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FileSystemManager } from "@/features/artifacts/lib/fs";
import { ArtifactReadWriteManager } from "@/features/artifacts/lib/artifactFileTools";
import type { ArtifactEditRequest } from "@/features/artifacts/lib/editRequest";
import { getConfig } from "@/shared/config";
import { normalizeArtifactPath } from "@/shared/lib/sandbox";
import { withAbort } from "@/shared/lib/abortSignals";
import { ArtifactsContext } from "./ArtifactsContext";

interface ArtifactsProviderProps {
  children: ReactNode;
}

export function ArtifactsProvider({ children }: ArtifactsProviderProps) {
  const [{ fs, activeFile }, setWorkspace] = useState<{
    fs: FileSystemManager | null;
    activeFile: string | null;
  }>({ fs: null, activeFile: null });
  const [showArtifactsDrawer, setShowArtifactsDrawer] = useState(false);
  // Tool callbacks outlive render snapshots. Track navigation synchronously,
  // including A -> B -> A while an asynchronous file check is in flight.
  const activeWorkspace = useRef<{ fs: FileSystemManager | null }>({ fs: null });
  const panelHost = useRef<symbol | null>(null);
  const registerArtifactPanel = useCallback(() => {
    const host = Symbol();
    panelHost.current = host;
    return () => {
      if (panelHost.current === host) panelHost.current = null;
    };
  }, []);
  useEffect(
    () => () => {
      activeWorkspace.current = { fs: null };
    },
    [],
  );
  const [readWriteManager] = useState(() => new ArtifactReadWriteManager());
  const isAvailable = !!getConfig().artifacts;
  // Injected by the host that owns the conversation (the chat feature); artifacts
  // only knows that a passage plus an instruction can be handed somewhere.
  const [requestEdit, setRequestEdit] = useState<((request: ArtifactEditRequest) => void) | null>(null);
  const setEditRequestHandler = useCallback(
    (handler: ((request: ArtifactEditRequest) => void) | null) => setRequestEdit(() => handler),
    [],
  );

  // Externally-injected filesystem setter. The chat feature calls this
  // whenever the active chat changes; artifacts owns no chat knowledge.
  const setFileSystem = useCallback((next: FileSystemManager | null) => {
    if (activeWorkspace.current.fs !== next) {
      activeWorkspace.current = { fs: next };
    }
    // A path belongs to its workspace, even when another chat has the same path.
    // Change both together so no render can pair new storage with old selection.
    setWorkspace((current) =>
      current.fs === next
        ? current
        : { fs: next, activeFile: next && current.fs?.chatId === next.chatId ? current.activeFile : null },
    );
  }, []);

  // Subscribe to filesystem events for UI state changes
  useEffect(() => {
    if (!fs) return undefined;

    const unsubscribeDeleted = fs.subscribe("fileDeleted", (path: string) => {
      // Clear active file if it was the deleted one.
      setWorkspace((current) =>
        current.fs === fs && current.activeFile === path ? { ...current, activeFile: null } : current,
      );
    });

    const unsubscribeRenamed = fs.subscribe("fileRenamed", (oldPath: string, newPath: string) => {
      setWorkspace((current) =>
        current.fs === fs && current.activeFile === oldPath ? { ...current, activeFile: newPath } : current,
      );
    });

    // Cleanup function
    return () => {
      unsubscribeDeleted();
      unsubscribeRenamed();
    };
  }, [fs]);

  const openFile = useCallback((path: string, origin?: FileSystemManager) => {
    // Normalize so `activeFile` is always canonical and matches paths emitted
    // by the filesystem (see FileSystemManager.createFile/deleteFile/renameFile).
    const normalized = normalizeArtifactPath(path);
    if (!normalized) return;
    setWorkspace((current) => {
      if (!current.fs || (origin && origin.chatId !== current.fs.chatId)) return current;
      return current.activeFile === normalized ? current : { ...current, activeFile: normalized };
    });
  }, []);

  const clearActiveFile = useCallback(() => {
    setWorkspace((current) => (current.activeFile === null ? current : { ...current, activeFile: null }));
  }, []);

  const openArtifact = useCallback(
    async (path: string, chatId: string, signal?: AbortSignal): Promise<string> => {
      signal?.throwIfAborted();
      const normalized = normalizeArtifactPath(path);
      if (!normalized || normalized === "/") throw new Error("A valid artifact file path is required.");
      const host = panelHost.current;
      const origin = activeWorkspace.current;
      const originFs = origin.fs;
      if (host === null || !chatId || !originFs || originFs.chatId !== chatId) {
        throw new Error("The originating chat is no longer active.");
      }
      let exists: boolean;
      try {
        exists = signal
          ? await withAbort(signal, () => originFs.fileExists(normalized))
          : await originFs.fileExists(normalized);
      } catch {
        signal?.throwIfAborted();
        throw new Error("Could not check the artifact file. The panel was not opened.");
      }
      signal?.throwIfAborted();
      if (panelHost.current !== host || activeWorkspace.current !== origin)
        throw new Error("The originating chat is no longer active.");
      if (!exists) throw new Error("Artifact file not found. Create it before opening the panel.");
      // No await between the final ownership check and the UI updates. Never toggle:
      // repeated explicit opens select the same file and keep the drawer visible.
      openFile(normalized, originFs);
      setShowArtifactsDrawer(true);
      return normalized;
    },
    [openFile],
  );

  const toggleArtifactsDrawer = useCallback(() => {
    setShowArtifactsDrawer((prev) => !prev);
  }, []);

  const value = {
    isAvailable,
    fs,
    readWriteManager,
    activeFile,
    showArtifactsDrawer,
    openFile,
    registerArtifactPanel,
    openArtifact,
    clearActiveFile,
    setShowArtifactsDrawer,
    toggleArtifactsDrawer,
    setFileSystem,
    requestEdit,
    setEditRequestHandler,
  };

  return <ArtifactsContext value={value}>{children}</ArtifactsContext>;
}
