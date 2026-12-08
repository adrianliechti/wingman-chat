import { createSHA256 } from "hash-wasm";
import { loadAgents, storeAgent } from "../../../src/features/agent/lib/agentStorage";
import { storeChat } from "../../../src/features/chat/lib/chatStorage";
import { readLocalMirror } from "../../../src/shared/lib/localChats";
import { artifactRefPart, text, userMessage } from "../../../src/shared/lib/messages";
import { storeChatBlob } from "../../../src/shared/lib/opfs-chat";
import { createBlobRef, deleteFile, getDirectory, parsePath, readBlob } from "../../../src/shared/lib/opfs-core";

/** Generate actual CSV rows directly in OPFS without allocating the whole document. */
export async function writeCsv(path: string, size: number) {
  const rowBytes = 64;
  const rowsPerChunk = 16_384;
  if (size % rowBytes !== 0) throw new Error("The CSV size must be a whole number of rows.");
  const { dir, name } = parsePath(path);
  const folder = await getDirectory(dir, { create: true });
  const file = await folder.getFileHandle(name, { create: true });
  const writer = await file.createWritable();
  const hash = await createSHA256();
  const encoder = new TextEncoder();
  const row = (value: string) => value.padEnd(rowBytes - 1) + "\n";
  const rowCount = size / rowBytes;
  try {
    for (let offset = 0; offset < rowCount; offset += rowsPerChunk) {
      const count = Math.min(rowsPerChunk, rowCount - offset);
      const record = row(`${offset},Workshop records in ${name}`);
      const firstRow = offset === 0 ? row("record,description") : record;
      const bytes = encoder.encode(firstRow + record.repeat(count - 1));
      await writer.write(bytes);
      hash.update(bytes);
    }
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
  return { size, sha256: hash.digest() };
}

export async function csvDigest(path: string) {
  const blob = await readBlob(path);
  if (!blob) return null;
  const hash = await createSHA256();
  const chunks = blob.stream().getReader();
  for (;;) {
    const { done, value } = await chunks.read();
    if (done) return { size: blob.size, sha256: hash.digest() };
    hash.update(value);
  }
}

export async function seedArchive(chatCount: number, agentCount: number, artifactNames: string[] = []) {
  for (let index = 0; index < agentCount; index++) {
    await storeAgent({
      id: `archive-agent-${index}`,
      name: `Research agent ${index}`,
      instructions: `Keep source references for research topic ${index}.`,
      skills: [],
      plugins: [],
      tools: [],
    });
  }
  const created = new Date();
  for (let index = 0; index < chatCount; index++) {
    const id = `archive-${index}`;
    const messages = Array.from({ length: 16 }, (_, turn) => {
      const content = `Research notes for chat ${index}, turn ${turn}. `.repeat(48);
      const parts = [text(content)];
      if (turn === 0 && artifactNames[index]) parts.push(artifactRefPart({ path: `/${artifactNames[index]}` }));
      return userMessage(parts, { id: `${id}-message-${turn}`, createdAt: created });
    });
    await storeChat({
      id,
      title: `Research chat ${index}`,
      agentId: `archive-agent-${index % agentCount}`,
      model: null,
      created,
      updated: created,
      messages,
    });
  }
}

export async function archiveSnapshot() {
  const hash = await createSHA256();
  const chats = (await readLocalMirror(false)).sort((a, b) => a.id.localeCompare(b.id));
  const agents = (await loadAgents()).sort((a, b) => a.id.localeCompare(b.id));
  for (const { id, title, agentId, messages } of chats) hash.update(JSON.stringify([id, title, agentId, messages]));
  for (const { id, name, instructions } of agents) hash.update(JSON.stringify([id, name, instructions]));
  return { chats: chats.length, agents: agents.length, sha256: hash.digest() };
}

export async function seedDocumentAttachment(chatId: string, filename: string, size: number) {
  // Use the app's native blob representation so a large attachment never
  // needs to be materialized as a Base64 string during fixture creation.
  const path = `_sync/test-documents/${filename}`;
  const digest = await writeCsv(path, size);
  const file = await readBlob(path);
  if (!file) throw new Error(`Missing CSV fixture ${filename}`);
  const blobId = await storeChatBlob(chatId, file);
  await deleteFile(path);
  const created = new Date();
  await storeChat({
    id: chatId,
    title: "Research document",
    model: null,
    created,
    updated: created,
    messages: [
      userMessage([
        text("Review the attached research document."),
        {
          type: "document",
          source: { type: "url", value: createBlobRef(blobId), mimeType: "text/csv" },
          metadata: { filename },
        },
      ]),
    ],
  });
  return { blobId, digest, path: `chats/${chatId}/blobs/${blobId}.bin` };
}
