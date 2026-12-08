import type { Agent } from "@/features/agent/types/agent";
import { reconcileRepositoryFilePaths } from "@/features/repository/lib/repository-paths";
import type { RepositoryFile } from "@/features/repository/types/repository";
import * as opfs from "@/shared/lib/opfs";
import { writeFileChanges } from "@/shared/lib/opfs-transaction";
import { withPersistenceLock } from "@/shared/lib/persistence";
import { publishPeerStorageChanges } from "@/shared/lib/storageChanges";
const COLLECTION = "agents";

// Stored file metadata (without text/vectors - they're stored separately)
interface StoredFileMeta {
  id: string;
  name: string;
  path?: string;
  status: "pending" | "processing" | "completed" | "error";
  progress: number;
  error?: string;
  uploadedAt: string;
  embeddingRequestModel?: string;
  embeddingModel?: string;
}

// Agent-specific OPFS operations using folder structure:
// /agents/{id}/AGENTS.md - YAML frontmatter (metadata) + markdown body (instructions)
// /agents/{id}/files/{fileId}/metadata.json - file metadata
// /agents/{id}/files/{fileId}/content.txt - extracted text
// /agents/{id}/files/{fileId}/embeddings.bin - embedding vectors as Float32Array
// /agents/{id}/files/{fileId}/segments.json - segment texts

import { parseAgentMd, serializeAgentMd } from "./agentMarkdown";
export { parseAgentMd, serializeAgentMd } from "./agentMarkdown";

export async function storeAgent(agent: Agent): Promise<void> {
  await withPersistenceLock("collection:agents", () => writeAgent(agent));
  publishPeerStorageChanges([`${COLLECTION}/${agent.id}/AGENTS.md`]);
}

type IsAgentFileActive = (agentId: string, fileId: string) => boolean;

export async function updateStoredAgent(
  id: string,
  edit: (agent: Agent) => Agent,
  isFileActive?: IsAgentFileActive,
): Promise<Agent | undefined> {
  const saved = await withPersistenceLock("collection:agents", async () => {
    const current = await readAgent(id);
    if (!current) return undefined;
    const next = edit(current);
    await writeAgent(next, current);
    return recoverInterruptedFiles(next, isFileActive);
  });
  if (saved) publishPeerStorageChanges([`${COLLECTION}/${id}/AGENTS.md`]);
  return saved;
}

async function writeAgent(agent: Agent, previous?: Agent): Promise<void> {
  const agentPath = `${COLLECTION}/${agent.id}`;
  const files = agent.files ?? [];
  const desiredIds = new Set(files.map((file) => file.id));
  const previousFiles = new Map(previous?.files?.map((file) => [file.id, file]));
  const previousIds = previous ? [...previousFiles.keys()] : await opfs.listDirectories(`${agentPath}/files`);
  const removedIds = new Set(previousIds.filter((id) => !desiredIds.has(id)));
  const changes = new Map<string, Blob | undefined>();
  const json = (value: unknown) => jsonBlob(JSON.stringify(value));
  changes.set(`${agentPath}/servers.json`, undefined);
  changes.set(`${agentPath}/agent.json`, undefined);
  for (const file of files) {
    const saved = previousFiles.get(file.id);
    if (file !== saved) addAgentFileChanges(changes, `${agentPath}/files/${file.id}`, file, saved);
  }
  const fileIds = [...desiredIds];
  if (!previous || fileIds.length !== previousIds.length || fileIds.some((id, index) => id !== previousIds[index])) {
    if (previous) {
      // The index may contain files whose metadata is still being restored.
      for (const id of await readAgentFileIds(agent.id)) if (!removedIds.has(id)) desiredIds.add(id);
    }
    changes.set(`${agentPath}/files/index.json`, json([...desiredIds]));
  }
  // A failed directory cleanup must not make an explicitly removed file visible
  // again if a peer still has its ID in an older membership list.
  for (const id of removedIds) changes.set(`${agentPath}/files/${id}/metadata.json`, undefined);
  const definition = serializeAgentMd(agent);
  if (!previous || definition !== serializeAgentMd(previous) || !(await opfs.fileExists(`${agentPath}/AGENTS.md`))) {
    changes.set(`${agentPath}/AGENTS.md`, new Blob([definition]));
  }
  await withPersistenceLock("index:agents", async () => {
    const index = await opfs.readIndex(COLLECTION);
    changes.set(
      "agents/index.json",
      json([
        ...index.filter((entry) => entry.id !== agent.id),
        {
          id: agent.id,
          title: agent.name,
          updated: new Date().toISOString(),
        },
      ]),
    );
    await writeFileChanges(changes);
  });
  // Committed membership excludes these folders even if cleanup is interrupted.
  for (const id of removedIds) {
    await opfs
      .deleteDirectory(`${agentPath}/files/${id}`)
      .catch((error) => console.warn("Agent file cleanup failed:", error));
  }
}

function jsonBlob(serialized: string): Blob {
  return new Blob([serialized], { type: "application/json" });
}

function fileMetadata(file: RepositoryFile): StoredFileMeta {
  const { id, name, path, status, progress, error, uploadedAt, embeddingRequestModel, embeddingModel } = file;
  return {
    id,
    name,
    path,
    status,
    progress,
    error,
    uploadedAt: new Date(uploadedAt).toISOString(),
    embeddingRequestModel,
    embeddingModel,
  };
}

function addAgentFileChanges(
  changes: Map<string, Blob | undefined>,
  path: string,
  file: RepositoryFile,
  previous?: RepositoryFile,
): void {
  // Restore writes these components independently. An unchanged missing field
  // can mean its download is still in progress.
  if (!previous || file.text !== previous.text) {
    changes.set(`${path}/content.txt`, file.text === undefined ? undefined : new Blob([file.text]));
  }
  if (!previous || file.segments !== previous.segments) addAgentSegmentChanges(changes, path, file);
  const metadata = JSON.stringify(fileMetadata(file));
  if (!previous || metadata !== JSON.stringify(fileMetadata(previous))) {
    changes.set(`${path}/metadata.json`, jsonBlob(metadata));
  }
}

function addAgentSegmentChanges(
  changes: Map<string, Blob | undefined>,
  path: string,
  { name, segments }: RepositoryFile,
): void {
  if (!segments?.length) {
    changes.set(`${path}/segments.json`, undefined);
    changes.set(`${path}/embeddings.bin`, undefined);
    return;
  }
  const dimension = segments[0].vector.length;
  for (const segment of segments) {
    if (!dimension || segment.vector.length !== dimension) throw new Error(`Invalid embedding vectors for ${name}`);
    for (const value of segment.vector) {
      if (typeof value !== "number" || !Number.isFinite(Math.fround(value)))
        throw new Error(`Invalid embedding vectors for ${name}`);
    }
  }
  const buffer = new Float32Array(1 + segments.length * dimension);
  buffer[0] = dimension;
  segments.forEach((segment, index) => buffer.set(segment.vector, 1 + index * dimension));
  changes.set(`${path}/segments.json`, jsonBlob(JSON.stringify(segments.map((segment) => segment.text))));
  changes.set(`${path}/embeddings.bin`, new Blob([buffer.buffer]));
}

async function readAgentFileIds(id: string): Promise<string[]> {
  const path = `${COLLECTION}/${id}/files`;
  const ids = (await opfs.readJson<unknown>(`${path}/index.json`)) ?? (await opfs.listDirectories(path));
  if (
    !Array.isArray(ids) ||
    ids.some((file) => typeof file !== "string" || !file || /[\\/]/.test(file) || file === "." || file === "..")
  )
    throw new Error(`Invalid file index for agent ${id}`);
  return ids;
}

export async function loadAgent(id: string, isFileActive?: IsAgentFileActive): Promise<Agent | undefined> {
  const agent = await readAgent(id);
  return agent && recoverInterruptedFiles(agent, isFileActive);
}

function recoverInterruptedFiles(agent: Agent, isFileActive?: IsAgentFileActive): Agent {
  if (!agent.files) return agent;
  const files = agent.files.map<RepositoryFile>((file) => {
    if ((file.status !== "processing" && file.status !== "pending") || isFileActive?.(agent.id, file.id)) return file;
    // No local ingestion job survived the reload. Keep recovered text available for retry.
    return {
      ...file,
      status: "error",
      progress: 0,
      error: "File processing was interrupted. Retry indexing or upload the file again.",
    };
  });
  return { ...agent, files };
}

async function readAgent(id: string): Promise<Agent | undefined> {
  const agentPath = `${COLLECTION}/${id}`;

  // Both formats supply the same settings; preserve them when loading or exporting.
  const mdContent = (await opfs.readText(`${agentPath}/AGENTS.md`)) || (await opfs.readText(`${agentPath}/AGENT.md`));
  const meta = mdContent
    ? parseAgentMd(mdContent)
    : await opfs.readJson<Partial<Agent> & Pick<Agent, "name">>(`${agentPath}/agent.json`);
  if (!meta) {
    if (mdContent) throw new Error(`Invalid agent definition in ${agentPath}/AGENTS.md`);
    return undefined;
  }

  // Load files from subfolders
  const files: RepositoryFile[] = [];
  for (const fileId of await readAgentFileIds(id)) {
    const file = await loadAgentFile(id, fileId);
    if (file) {
      files.push(file);
    }
  }

  // Normalize old records in memory. Loading is read-only; the next explicit
  // save persists these paths through the normal write path.
  const reconciled = reconcileRepositoryFilePaths(files);

  return {
    id,
    name: meta.name,
    instructions: meta.instructions,
    skills: meta.skills ?? [],
    plugins: meta.plugins ?? [],
    tools: (meta.tools ?? []).filter((id) => id !== "studio"),
    model: meta.model,
    effort: meta.effort,
    verbosity: meta.verbosity,
    memory: meta.memory || undefined,
    files: reconciled.length > 0 ? reconciled : undefined,
  };
}

async function loadAgentFile(agentId: string, fileId: string): Promise<RepositoryFile | undefined> {
  const filePath = `${COLLECTION}/${agentId}/files/${fileId}`;

  const meta = await opfs.readJson<StoredFileMeta>(`${filePath}/metadata.json`);
  if (!meta) return undefined;

  // Prefer actual content.txt presence over metadata flags, which can be stale
  // in some migrated/imported data sets.
  const text = await opfs.readText(`${filePath}/content.txt`);

  return {
    id: fileId,
    name: meta.name,
    path: meta.path,
    status: meta.status,
    progress: meta.progress,
    error: meta.error,
    embeddingRequestModel: meta.embeddingRequestModel,
    embeddingModel: meta.embeddingModel,
    uploadedAt: new Date(meta.uploadedAt),
    text,
    segments: await loadAgentSegments(filePath),
  };
}

async function loadAgentSegments(path: string): Promise<RepositoryFile["segments"]> {
  let texts: string[] | undefined;
  let bytes: Uint8Array | undefined;
  try {
    texts = await opfs.readJson<string[]>(`${path}/segments.json`);
    if (!Array.isArray(texts) || texts.some((text) => typeof text !== "string")) return undefined;
    bytes = await opfs.readBytes(`${path}/embeddings.bin`);
  } catch (error) {
    console.warn(`Couldn't read the search index for ${path}:`, error);
    return undefined;
  }
  // Sync restores these files independently. A mixed version can still supply
  // the document text, and the next refresh can adopt its completed index.
  if (!bytes || bytes.byteLength < 4 || bytes.byteLength % 4 !== 0) return undefined;
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const dimension = floats[0];
  if (
    !Number.isInteger(dimension) ||
    dimension <= 0 ||
    floats.length !== 1 + texts.length * dimension ||
    floats.some((value) => !Number.isFinite(value))
  ) {
    return undefined;
  }
  return texts.map((text, i) => ({
    text,
    vector: Array.from(floats.subarray(1 + i * dimension, 1 + (i + 1) * dimension)),
  }));
}

export async function removeAgent(id: string): Promise<void> {
  await withPersistenceLock("collection:agents", async () => {
    await opfs.deleteDirectory(`${COLLECTION}/${id}`);
    await opfs.removeIndexEntry(COLLECTION, id);
  });
  publishPeerStorageChanges([`${COLLECTION}/${id}/AGENTS.md`]);
}

export async function loadAgents(isFileActive?: IsAgentFileActive): Promise<Agent[]> {
  return withPersistenceLock("collection:agents", async () => {
    const agents: Agent[] = [];
    for (const entry of await opfs.readIndex(COLLECTION)) {
      try {
        const agent = await loadAgent(entry.id, isFileActive);
        if (agent) {
          agents.push(agent);
          await removeLegacyAgentServers(entry.id).catch((error) =>
            console.warn(`Could not remove retired MCP settings for agent ${entry.id}:`, error),
          );
        }
      } catch (error) {
        console.error(`Could not load agent ${entry.id}:`, error);
      }
    }
    return agents;
  });
}

/** Called with the agents collection lock held. Preserve all other saved data. */
async function removeLegacyAgentServers(id: string): Promise<void> {
  const path = `${COLLECTION}/${id}`;
  const changes = new Map<string, Blob | undefined>();
  if (await opfs.readBlob(`${path}/servers.json`)) changes.set(`${path}/servers.json`, undefined);
  const legacy = await opfs.readJson<Record<string, unknown>>(`${path}/agent.json`);
  if (legacy && "servers" in legacy) {
    delete legacy.servers;
    changes.set(`${path}/agent.json`, new Blob([JSON.stringify(legacy)], { type: "application/json" }));
  }
  if (changes.size) await writeFileChanges(changes);
}
