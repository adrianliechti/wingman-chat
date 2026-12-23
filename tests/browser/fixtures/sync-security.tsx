import { createRoot } from "react-dom/client";
import { SyncSection } from "../../../src/features/settings/components/SyncSection";
import { ConfirmHost } from "../../../src/shell/components/ConfirmHost";
import { Toaster } from "sonner";
import { forgetBackup } from "../../../src/shared/lib/rememberedBackup";
import { initSession } from "../../../src/shared/lib/storeSession";
import { loadConfig } from "../../../src/shared/config";
import { PersistenceQueue, registerPersistenceQueue } from "../../../src/shared/lib/persistence";
import { clearAll, deleteDirectory, deleteFile, readText, writeText } from "../../../src/shared/lib/opfs-core";
import { loadAgents, removeAgent, storeAgent } from "../../../src/features/agent/lib/agentStorage";
import type { Agent } from "../../../src/features/agent/types/agent";
import { syncedChatStorage } from "../../../src/features/chat/lib/syncedChatStorage";
import { readLocalChat } from "../../../src/shared/lib/localChats";
import { mediaFromDataUrl, text, userMessage } from "../../../src/shared/lib/messages";
import type { Chat } from "../../../src/shared/types/chat";
import "../../../src/index.css";

declare global {
  interface Window {
    syncSecurityE2E: {
      forgetUnlock(): Promise<void>;
      save(path: string, value: string): Promise<void>;
      read(path: string): Promise<string | undefined>;
      clear(): Promise<void>;
      sessionStatus(): Promise<string>;
      saveChat(text: string, id?: string, options?: { updated?: string; customTitle?: string }): Promise<void>;
      queueChat(text: string, id: string): void;
      appendChat(text: string, attachment: string, id?: string): Promise<void>;
      readChat(id?: string): Promise<Chat | undefined>;
      removeChat(id: string): Promise<void>;
      saveAgent(agent: Agent): Promise<void>;
      readAgents(): Promise<Agent[]>;
      removeAgent(id: string): Promise<void>;
      removeFile(path: string): Promise<void>;
      removeDirectory(path: string): Promise<void>;
    };
  }
}
const queue = new PersistenceQueue((error) => console.error("Persistence failed:", error));
registerPersistenceQueue(queue);
window.syncSecurityE2E = {
  forgetUnlock: forgetBackup,
  save: writeText,
  read: readText,
  clear: clearAll,
  sessionStatus: async () => (await initSession()).status,
  saveChat: (text, id = "reset-chat", options) =>
    syncedChatStorage.store({
      id,
      customTitle: options?.customTitle,
      created: new Date(options?.updated ?? "2026-01-01"),
      updated: options?.updated ? new Date(options.updated) : new Date(),
      model: null,
      messages: [userMessage(text)],
    }),
  queueChat: (text, id) => queue.schedule(id, () => window.syncSecurityE2E.saveChat(text, id)),
  readChat: (id = "reset-chat") => readLocalChat(id, false),
  appendChat: async (message, attachment, id = "reset-chat") => {
    const chat = await readLocalChat(id);
    if (!chat) throw new Error("Expected an existing backup chat");
    await syncedChatStorage.store({
      ...chat,
      updated: new Date(),
      messages: [...chat.messages, userMessage([text(message), mediaFromDataUrl(attachment, `${message}.png`)])],
    });
  },
  removeChat: syncedChatStorage.remove,
  saveAgent: storeAgent,
  readAgents: loadAgents,
  removeAgent,
  removeFile: deleteFile,
  removeDirectory: deleteDirectory,
};
await loadConfig();
createRoot(document.getElementById("root")!).render(
  <>
    <main aria-label="Sync and security settings" className="h-full overflow-y-auto p-6">
      <div className="flex min-h-full flex-col">
        <SyncSection />
      </div>
    </main>
    <ConfirmHost />
    <Toaster />
  </>,
);
