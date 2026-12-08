import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../types/agent";
import { MemoryOpfs } from "@/shared/lib/test-support/memoryOpfs";
import { loadAgent, loadAgents, storeAgent, updateStoredAgent, parseAgentMd, serializeAgentMd } from "./agentStorage";

const memory = new MemoryOpfs();
const agent = (): Agent => ({
  id: "agent",
  name: "Agent",
  skills: [],
  plugins: [],
  tools: [],
});
beforeEach(() => {
  memory.reset();
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => memory.root } });
});

describe("agent storage", () => {
  it.each(["AGENTS.md", "AGENT.md", "agent.json"])(
    "removes retired custom MCP definitions from saved %s agents while preserving other data",
    async (definition) => {
      const value = { ...agent(), tools: ["managed"], plugins: ["catalog-plugin"] };
      const legacy = { ...value, servers: [{ id: "custom", url: "https://custom.example.com", enabled: true }] };
      memory.put("agents/index.json", JSON.stringify([{ id: value.id, title: value.name }]));
      memory.put(
        `agents/agent/${definition}`,
        definition === "agent.json" ? JSON.stringify(legacy) : serializeAgentMd(value),
      );
      memory.put("agents/agent/servers.json", JSON.stringify(legacy.servers));
      memory.put("agents/agent/MEMORY.md", "Remember this");
      const loaded = await loadAgents();
      expect(loaded).toHaveLength(1);
      expect(loaded[0]).toMatchObject(value);
      expect(loaded[0]).not.toHaveProperty("servers");
      expect(memory.files.has("agents/agent/servers.json")).toBe(false);
      if (definition === "agent.json") {
        expect(JSON.parse(await memory.files.get("agents/agent/agent.json")!.text())).toEqual(value);
      }
      expect(await memory.files.get("agents/agent/MEMORY.md")!.text()).toBe("Remember this");
      const writes = memory.closed.length;
      await loadAgents();
      expect(memory.closed).toHaveLength(writes);
    },
  );

  it("drops the retired Studio tool when parsing, loading legacy JSON and saving agents", async () => {
    expect(parseAgentMd('---\nname: Shared\ntools: ["studio", "internet"]\n---')!.tools).toEqual(["internet"]);
    const legacy = { ...agent(), tools: ["studio", "internet"] };
    memory.put("agents/agent/agent.json", JSON.stringify(legacy));
    const writes = memory.closed.length;
    expect((await loadAgent("agent"))!.tools).toEqual(["internet"]);
    expect(memory.closed).toHaveLength(writes);
    await storeAgent(legacy);
    expect((await loadAgent("agent"))!.tools).toEqual(["internet"]);
    expect(serializeAgentMd(legacy)).not.toContain('"studio"');
    expect(serializeAgentMd({ ...agent(), tools: ["studio"] })).not.toContain("tools:");
  });

  it("persists requested and resolved embedding models with the file's vectors", async () => {
    const value = {
      ...agent(),
      files: [
        {
          id: "file",
          name: "notes.txt",
          uploadedAt: new Date(),
          status: "completed" as const,
          progress: 100,
          text: "Source",
          segments: [{ text: "Source", vector: [1, 2] }],
          embeddingRequestModel: "",
          embeddingModel: "backend-default-a",
        },
      ],
    };
    await storeAgent(value);
    expect((await loadAgent(value.id))!.files![0]).toMatchObject({
      embeddingRequestModel: "",
      embeddingModel: "backend-default-a",
      segments: [{ text: "Source", vector: [1, 2] }],
    });
  });

  it.each(["processing", "pending"] as const)(
    "loads interrupted %s files as retryable errors without changing stored bytes",
    async (status) => {
      await storeAgent({
        ...agent(),
        files: [
          {
            id: "file",
            name: "notes.txt",
            status,
            progress: 40,
            text: "Extracted",
            uploadedAt: new Date(),
          },
        ],
      });
      const writes = memory.closed.length;
      expect((await loadAgent("agent"))!.files![0]).toMatchObject({
        status: "error",
        error: expect.stringContaining("interrupted"),
        text: "Extracted",
        progress: 0,
      });
      expect(memory.closed).toHaveLength(writes);
    },
  );

  it("rejects finite numbers that overflow the persisted Float32 representation before writing any files", async () => {
    await expect(
      storeAgent({
        ...agent(),
        files: [
          {
            id: "file",
            name: "notes.txt",
            status: "completed",
            progress: 100,
            uploadedAt: new Date(),
            segments: [{ text: "Source", vector: [1e100] }],
          },
        ],
      }),
    ).rejects.toThrow("Invalid embedding");
    expect(memory.closed).toEqual([]);
  });
  it("round-trips quoted names, model IDs, and lists containing punctuation", () => {
    const value = {
      ...agent(),
      name: 'Name: "Quoted"\nline',
      model: "provider:model",
      effort: "high" as const,
      verbosity: "low" as const,
      skills: ["a,b", "it's"],
      tools: ["one,two"],
      memory: true,
      instructions: "Instructions",
    };
    expect(parseAgentMd(serializeAgentMd(value))).toEqual({
      name: value.name,
      model: value.model,
      effort: "high",
      verbosity: "low",
      skills: value.skills,
      plugins: [],
      tools: value.tools,
      memory: true,
      instructions: value.instructions,
    });
    expect(parseAgentMd("---\r\nname: Shared\r\nskills: ['a', 'b']\r\n---\r\nBody")).toMatchObject({
      name: "Shared",
      skills: ["a", "b"],
      instructions: "Body",
    });
    expect(parseAgentMd("---\nname: Shared\neffort: turbo\nverbosity: high\n---")).toMatchObject({
      effort: undefined,
      verbosity: "high",
    });
  });

  it.each(["store", "update"])("%s persists empty text and clears removed segments", async (operation) => {
    const value = agent();
    value.files = [
      {
        id: "file",
        name: "x.txt",
        status: "completed",
        progress: 100,
        uploadedAt: new Date(),
        text: "old",
        segments: [{ text: "chunk", vector: [0.5, 1] }],
      },
    ];
    await storeAgent(value);
    const edit = (current: Agent) => ({ ...current, files: [{ ...current.files![0], text: "", segments: [] }] });
    if (operation === "store") await storeAgent(edit(value));
    else await updateStoredAgent(value.id, edit);
    const file = (await loadAgent(value.id))!.files![0];
    expect(file.text).toBe("");
    expect(file.segments).toBeUndefined();
    expect(memory.files.has("agents/agent/files/file/embeddings.bin")).toBe(false);
  });

  it("removes files from authoritative membership before cleanup and preserves unrelated memory", async () => {
    const value = agent();
    value.files = [
      {
        id: "file",
        name: "x.txt",
        status: "completed",
        progress: 100,
        uploadedAt: new Date(),
        text: "old",
      },
    ];
    await storeAgent(value);
    memory.put("agents/agent/MEMORY.md", "Remember");
    await storeAgent({ ...value, files: [] });
    // Even a leftover folder from interrupted cleanup cannot resurrect a file.
    memory.put("agents/agent/files/leftover/metadata.json", JSON.stringify(value.files[0]));
    expect((await loadAgent(value.id))!.files).toBeUndefined();
    expect(await memory.files.get("agents/agent/MEMORY.md")!.text()).toBe("Remember");
  });

  it("keeps partially restored files when saving an unrelated agent edit", async () => {
    await storeAgent(agent());
    const index = "agents/agent/files/index.json";
    const content = "agents/agent/files/restoring/content.txt";
    memory.put(index, JSON.stringify(["restoring"]));
    memory.put(content, "Already restored bytes");

    await updateStoredAgent("agent", (current) => ({ ...current, name: "Renamed" }));

    expect(await memory.files.get(index)?.text()).toBe('["restoring"]');
    expect(await memory.files.get(content)?.text()).toBe("Already restored bytes");
    memory.put(
      "agents/agent/files/restoring/metadata.json",
      JSON.stringify({
        id: "restoring",
        name: "Restored.txt",
        uploadedAt: "2026-01-01",
        status: "completed",
        progress: 100,
      }),
    );
    expect(await loadAgent("agent")).toMatchObject({ name: "Renamed", files: [{ text: "Already restored bytes" }] });
  });

  it("renames an agent during a partial embedding restore without changing the document", async () => {
    const value = agent();
    await storeAgent({
      ...value,
      files: [
        {
          id: "restoring",
          name: "Document.txt",
          uploadedAt: new Date(),
          status: "completed",
          progress: 100,
          text: "document text",
          segments: [{ text: "old segment", vector: [1] }],
        },
      ],
    });
    const path = "agents/agent/files/restoring";
    const oldVectors = memory.files.get(`${path}/embeddings.bin`);
    const newTexts = '["first segment","second segment"]';
    memory.put(`${path}/segments.json`, newTexts);

    const updated = await updateStoredAgent(value.id, (current) => ({ ...current, name: "Renamed" }));
    expect(updated).toMatchObject({ name: "Renamed", files: [{ text: "document text" }] });
    expect(updated?.files?.[0].segments).toBeUndefined();
    expect(memory.files.get(`${path}/embeddings.bin`)).toBe(oldVectors);
    expect(await memory.files.get(`${path}/segments.json`)?.text()).toBe(newTexts);

    memory.put(`${path}/embeddings.bin`, new Blob([new Float32Array([1, 2, 3]).buffer]));
    expect((await loadAgent(value.id))?.files?.[0].segments).toEqual([
      { text: "first segment", vector: [2] },
      { text: "second segment", vector: [3] },
    ]);
  });

  it.each(["pending", "processing"] as const)("saves progress without interrupting a %s document", async (status) => {
    const value = agent();
    const uploadedAt = new Date();
    await storeAgent({
      ...value,
      files: [
        { id: "active", name: "Active.txt", uploadedAt, status, progress: 10 },
        { id: "interrupted", name: "Interrupted.txt", uploadedAt, status, progress: 10 },
      ],
    });
    const isFileActive = (agentId: string, fileId: string) => agentId === value.id && fileId === "active";

    const updated = await updateStoredAgent(
      value.id,
      (current) => ({
        ...current,
        files: current.files?.map((file) => (file.id === "active" ? { ...file, progress: 20 } : file)),
      }),
      isFileActive,
    );

    expect(updated?.files).toMatchObject([
      { id: "active", status, progress: 20 },
      { id: "interrupted", status: "error", progress: 0 },
    ]);
    const metadata = await memory.files.get("agents/agent/files/active/metadata.json")!.text();
    expect(JSON.parse(metadata)).toMatchObject({ status, progress: 20 });
    expect((await loadAgents(isFileActive))[0].files).toEqual(updated?.files);
    expect((await loadAgent(value.id))?.files?.[0]).toMatchObject({ status: "error", progress: 0 });
  });

  it.each(["agent name", "document progress"])("preserves document bytes restored during a %s edit", async (field) => {
    await storeAgent(agent());
    const directory = "agents/agent/files/restoring";
    const content = `${directory}/content.txt`;
    const segments = `${directory}/segments.json`;
    memory.put("agents/agent/files/index.json", '["restoring"]');
    memory.put(segments, '["Restored segment"]');
    memory.put(
      `${directory}/metadata.json`,
      JSON.stringify({
        id: "restoring",
        name: "Restored.txt",
        uploadedAt: "2026-01-01",
        status: "completed",
        progress: 100,
      }),
    );
    // The document's metadata arrived first. Restore its text after the edit read the missing file.
    memory.beforeSnapshotRead = async (path) => {
      if (path === segments && !memory.files.has(content)) memory.put(content, "Concurrently restored text");
    };

    const updated = await updateStoredAgent("agent", (current) =>
      field === "agent name"
        ? { ...current, name: "Renamed" }
        : { ...current, files: current.files?.map((file) => ({ ...file, progress: 99 })) },
    );

    expect(updated).toMatchObject(field === "agent name" ? { name: "Renamed" } : { files: [{ progress: 99 }] });
    const restored = memory.files.get(content);
    expect(await restored?.text()).toBe("Concurrently restored text");
    expect(await memory.files.get(segments)?.text()).toBe('["Restored segment"]');
  });

  it("does not mutate storage while normalizing older file paths during loading", async () => {
    memory.put("agents/agent/AGENTS.md", serializeAgentMd(agent()));
    memory.put(
      "agents/agent/files/file/metadata.json",
      JSON.stringify({
        id: "file",
        name: "a.txt",
        status: "completed",
        progress: 100,
        uploadedAt: "2026-01-01",
      }),
    );
    const value = await loadAgent("agent");
    expect(value!.files![0].path).toBeTruthy();
    expect(memory.closed).toEqual([]);
  });

  it("keeps the agent visible while excluding truncated vectors from search", async () => {
    const value = agent();
    value.files = [
      {
        id: "file",
        name: "x",
        status: "completed",
        progress: 100,
        uploadedAt: new Date(),
        segments: [{ text: "text", vector: [1, 2] }],
      },
    ];
    await storeAgent(value);
    memory.put("agents/agent/files/file/embeddings.bin", new Blob([new Float32Array([2, 1])]));
    expect(await loadAgent("agent")).toMatchObject({ name: value.name, files: [{ segments: undefined }] });
  });

  it("restores all previous agent files when a later metadata write fails", async () => {
    const value = {
      ...agent(),
      files: [
        {
          id: "file",
          name: "x.txt",
          status: "completed" as const,
          progress: 100,
          uploadedAt: new Date(),
          text: "before",
          segments: [{ text: "old chunk", vector: [1, 2] }],
        },
      ],
    };
    await storeAgent(value);
    const before = new Map(
      await Promise.all([...memory.files].map(async ([path, blob]) => [path, await blob.text()] as const)),
    );
    let failed = false;
    memory.beforeWrite = async (path) => {
      if (path.endsWith("AGENTS.md") && !failed) {
        failed = true;
        throw new Error("quota");
      }
    };
    await expect(
      storeAgent({
        ...value,
        name: "After",
        files: [{ ...value.files[0], text: "after", segments: [{ text: "new chunk", vector: [3, 4] }] }],
      }),
    ).rejects.toThrow("quota");
    const after = new Map(
      await Promise.all([...memory.files].map(async ([path, blob]) => [path, await blob.text()] as const)),
    );
    expect(after).toEqual(before);
    expect((await loadAgent("agent"))!.files![0].text).toBe("before");
  });
});
