import { createFileTools, type FileToolsOptions, type WritableFileSource } from "@/shared/lib/file-tools";
import { normalizeArtifactPath, workspacePath } from "@/shared/lib/sandbox";
import { artifactRevision, type ArtifactMutation, type RevisionOrigin } from "@/shared/types/artifact";
import type { Tool, ToolContext, AgentRunContext } from "@/shared/types/chat";
import type { ArtifactWorkspaceAccess, FileSystemManager } from "./fs";

/** Per-actor observations: another agent's reads/writes must never refresh our baseline. */
export class ArtifactReadWriteManager {
  private readonly conversations = new Map<string, Map<string, string | undefined>>();
  private readonly children = new WeakMap<AgentRunContext, Map<string, Map<string, string | undefined>>>();
  private readonly listeners = new Set<(chatId: string) => void>();

  /** Notifies `listener` with the chat id whenever the assistant reads or writes a file. */
  subscribe(listener: (chatId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private observed(chatId: string) {
    for (const listener of this.listeners) listener(chatId);
  }

  /**
   * Files the conversation's assistant read or wrote that changed afterwards
   * without it: edited or restored by the user, re-uploaded, or written by a
   * page through the bridge. Its earlier reads of them are out of date.
   */
  async changedSinceObserved(fs: FileSystemManager): Promise<string[]> {
    const seen = this.conversations.get(fs.chatId);
    if (!seen) return [];
    const changed: string[] = [];
    for (const [path, revision] of seen) {
      if ((await fs.getRevision(path)) !== revision) changed.push(path);
    }
    return changed.sort();
  }

  private session(chatId: string, context?: ToolContext): Map<string, string | undefined> {
    // Child observations live only as long as their existing invocation object.
    // Many child runs must not evict the active conversation's baseline.
    const invocation = context?.invocationContext;
    let sessions = this.conversations;
    if (invocation?.subagentRunId) {
      sessions = this.children.get(invocation) ?? new Map();
      this.children.set(invocation, sessions);
    }
    const seen = sessions.get(chatId) ?? new Map<string, string | undefined>();
    sessions.delete(chatId);
    sessions.set(chatId, seen);
    if (sessions.size > 64) sessions.delete(sessions.keys().next().value!);
    return seen;
  }

  private async revision(access: ArtifactWorkspaceAccess, path: string): Promise<string | undefined> {
    const file = await access.getFile(path);
    return file ? artifactRevision(file.content, file.contentType) : undefined;
  }

  async record(
    access: ArtifactWorkspaceAccess,
    chatId: string,
    context: ToolContext | undefined,
    mutations: ArtifactMutation[],
  ) {
    const seen = this.session(chatId, context);
    for (const mutation of mutations) {
      if (mutation.from) seen.set(mutation.from, undefined);
      // OPFS may infer a different MIME type when reading back stored bytes;
      // observe that canonical state instead of trusting the pre-write revision.
      seen.set(mutation.path, mutation.operation === "delete" ? undefined : await this.revision(access, mutation.path));
    }
    this.observed(chatId);
  }

  createTools(getFs: (context?: ToolContext) => FileSystemManager | null, settings: FileToolsOptions): Tool[] {
    const options = { ...settings, displayPath: workspacePath };
    const requireFs = (context?: ToolContext) => {
      const fs = getFs(context);
      if (!fs) throw new Error("File system not available");
      return fs;
    };
    // Only the schemas/presentation escape; each invocation binds one locked workspace.
    return createFileTools(this.source(requireFs), options).map((definition) => ({
      ...definition,
      execute: async (args, execution) => {
        const context = execution?.context;
        const fs = requireFs(context);
        return fs.withExclusiveAccess(async (access) => {
          context?.signal?.throwIfAborted();
          const seen = this.session(fs.chatId, context);
          const source = this.source(() => access, {
            actor: "assistant",
            runId: context?.runId,
            reason: mutationReason(definition.name),
          });
          const read = source.read.bind(source);
          if (definition.name === `${options.namespace}_read`) {
            source.read = async (path) => {
              const file = await read(path);
              const normalized = normalizeArtifactPath(path);
              if (normalized) {
                seen.set(normalized, file ? await artifactRevision(file.content, file.contentType) : undefined);
                this.observed(fs.chatId);
              }
              return file;
            };
          }
          const assertFresh = async (paths: readonly string[]) => {
            for (const path of paths) {
              const normalized = normalizeArtifactPath(path);
              if (!normalized) continue;
              // Include tracked descendants when deleting/moving a folder.
              for (const [tracked, revision] of seen) {
                if (tracked !== normalized && !tracked.startsWith(`${normalized}/`)) continue;
                if (revision !== (await this.revision(access, tracked))) {
                  throw new Error(
                    `${workspacePath(tracked)} changed since you last read or wrote it. Use ${options.namespace}_read and retry with the current content.`,
                  );
                }
              }
            }
            context?.signal?.throwIfAborted();
          };
          const write = source.write.bind(source);
          source.write = async (path, content, type) => {
            await assertFresh([path]);
            const mutations = await write(path, content, type);
            await this.record(access, fs.chatId, context, mutations ?? []);
            return mutations;
          };
          const writeBatch = source.writeBatch.bind(source);
          source.writeBatch = async (files) => {
            await assertFresh(files.map((file) => file.path));
            const mutations = await writeBatch(files);
            await this.record(access, fs.chatId, context, mutations ?? []);
            return mutations;
          };
          const remove = source.remove.bind(source);
          source.remove = async (path) => {
            await assertFresh([path]);
            const mutations = await remove(path);
            if (Array.isArray(mutations)) await this.record(access, fs.chatId, context, mutations);
            return mutations;
          };
          const move = source.move.bind(source);
          source.move = async (from, to) => {
            await assertFresh([from, to]);
            const mutations = await move(from, to);
            if (Array.isArray(mutations)) await this.record(access, fs.chatId, context, mutations);
            return mutations;
          };
          const tool = createFileTools(source, options).find((candidate) => candidate.name === definition.name)!;
          return tool.execute(args, execution);
        });
      },
    }));
  }

  private source(getAccess: () => ArtifactWorkspaceAccess, origin?: RevisionOrigin): WritableFileSource {
    const options = origin ? { origin } : undefined;
    return {
      list: () => getAccess().listEntries(),
      read: (path) => getAccess().getFile(path),
      write: async (path, content, contentType) =>
        (
          await getAccess().applyOverlayDelta(
            {
              upserts: { [path]: { content, contentType } },
              deletes: [],
            },
            options,
          )
        ).mutations,
      writeBatch: async (files) =>
        (
          await getAccess().applyOverlayDelta(
            {
              upserts: Object.fromEntries(
                files.map((file) => [file.path, { content: file.content, contentType: file.contentType }]),
              ),
              deletes: [],
            },
            options,
          )
        ).mutations,
      remove: async (path) =>
        (await getAccess().applyOverlayDelta({ upserts: {}, deletes: [path] }, options)).mutations,
      // An edit that moves a file is still a rename in the revision log.
      move: (from, to) =>
        getAccess().renameFileWithDelta(from, to, origin && { origin: { ...origin, reason: "rename" } }),
    };
  }
}

/** Revision-log reason for a namespaced file tool such as `artifacts_edit`. */
function mutationReason(toolName: string): RevisionOrigin["reason"] {
  const operation = toolName.slice(toolName.lastIndexOf("_") + 1);
  if (operation === "edit") return "edit";
  if (operation === "delete") return "delete";
  return undefined;
}
