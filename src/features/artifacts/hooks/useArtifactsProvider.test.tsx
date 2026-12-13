// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactsProvider } from "../context/ArtifactsProvider";
import type { ArtifactsContextType } from "../context/ArtifactsContext";
import { FileSystemManager } from "../lib/fs";
import type { Tool, ToolContext, ToolProvider } from "@/shared/types/chat";
import { useArtifacts } from "./useArtifacts";
import { useArtifactsProvider } from "./useArtifactsProvider";

const fixture = vi.hoisted(() => ({
  config: { artifacts: { bridge: false, duckdb: false } as { bridge: boolean; duckdb: boolean } | undefined },
  files: new Map<string, string>(),
  getArtifactNativeFile: vi.fn(),
  readArtifact: vi.fn(),
  writeArtifact: vi.fn(),
  listArtifactEntries: vi.fn(),
  archiveArtifactRevision: vi.fn(),
}));
vi.mock("@/shared/config", () => ({ getConfig: () => fixture.config }));
vi.mock("@/shared/lib/opfs", () => ({
  getArtifactNativeFile: fixture.getArtifactNativeFile,
  readArtifact: fixture.readArtifact,
  writeArtifact: fixture.writeArtifact,
  listArtifactEntries: fixture.listArtifactEntries,
  archiveArtifactRevision: fixture.archiveArtifactRevision,
}));
// Opening files does not execute interpreters, SQL or content validation.
vi.mock("../lib/executeScript", () => ({ executeScript: vi.fn() }));
vi.mock("../lib/duckdbWorkspace", () => ({ queryableMountNames: () => [] }));
vi.mock("../lib/artifactValidators", () => ({ ARTIFACT_VALIDATORS: [] }));

let root: Root;
let artifacts: ArtifactsContextType;
let provider: ToolProvider | null;
let unregisterPanel: () => void;
function Harness() {
  artifacts = useArtifacts();
  provider = useArtifactsProvider();
  return null;
}
async function render(key = "initial") {
  await act(async () =>
    root.render(
      <ArtifactsProvider key={key}>
        <Harness />
      </ArtifactsProvider>,
    ),
  );
}
beforeEach(async () => {
  vi.resetAllMocks();
  fixture.config.artifacts = { bridge: false, duckdb: false };
  fixture.files.clear();
  fixture.files.set("/note.md", "Original sentence.");
  fixture.listArtifactEntries.mockResolvedValue([]);
  fixture.getArtifactNativeFile.mockImplementation(async (_chatId: string, path: string) =>
    fixture.files.has(path) ? new File([], path) : undefined,
  );
  fixture.readArtifact.mockImplementation(async (_chatId: string, path: string) => {
    const content = fixture.files.get(path);
    return content === undefined ? undefined : { path, content, contentType: "text/markdown" };
  });
  fixture.writeArtifact.mockImplementation(async (_chatId: string, path: string, content: string) => {
    fixture.files.set(path, content);
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  await render();
  unregisterPanel = artifacts.registerArtifactPanel();
  await act(async () => artifacts.setFileSystem(new FileSystemManager("chat-a")));
});
afterEach(async () => {
  unregisterPanel();
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
function openTool(): Tool {
  const tool = provider?.tools.find((candidate) => candidate.name === "artifacts_open");
  expect(tool).toBeDefined();
  return tool!;
}
function execution(context: ToolContext = { chatId: "chat-a" }) {
  return { context, emitCustomEvent() {} };
}
async function open(path = "/note.md", context: ToolContext = { chatId: "chat-a" }) {
  let result;
  await act(async () => {
    result = await openTool().execute({ path }, execution(context));
  });
  return result;
}
function expectClosed() {
  expect(artifacts.showArtifactsDrawer).toBe(false);
  expect(artifacts.activeFile).toBeNull();
}
function holdFileLookup() {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let release!: () => void;
  const result = new Promise<File>((resolve) => {
    release = () => resolve(new File([], "note.md"));
  });
  fixture.getArtifactNativeFile.mockImplementationOnce(() => {
    markStarted();
    return result;
  });
  return { started, release };
}

describe("artifacts_open", () => {
  it("is available whenever artifacts are enabled and preserves manual controls", async () => {
    openTool();
    // The tool owns its trigger rule, so agents that are not offered the tool never read it.
    expect(openTool().description).toContain("on the finished file after saving and before replying");
    expect(openTool().description).toContain("files without a preview only when the user asks");
    expect(provider?.instructions).not.toContain("artifacts_open");
    expect(provider?.runtimeContext).toContain("panel_open: false");
    expectClosed();
    await act(async () => {
      artifacts.openFile("/note.md");
      artifacts.setShowArtifactsDrawer(true);
    });
    expect(artifacts.activeFile).toBe("/note.md");
    expect(artifacts.showArtifactsDrawer).toBe(true);
    expect(provider?.runtimeContext).toContain("panel_open: true");
  });
  it("is not offered when artifacts are disabled", async () => {
    fixture.config.artifacts = undefined;
    await render("disabled");
    expect(provider).toBeNull();
  });
  it("opens a normalized existing path explicitly and repeated calls do not toggle or write", async () => {
    expectClosed();
    expect(await open(" /home/user/./note.md ")).toEqual([
      { type: "text", content: "Opened artifact: /home/user/note.md." },
    ]);
    await open();
    expect(artifacts.activeFile).toBe("/note.md");
    expect(artifacts.showArtifactsDrawer).toBe(true);
    expect(provider?.runtimeContext).toContain("panel_open: true");
    expect(fixture.getArtifactNativeFile).toHaveBeenCalledWith("chat-a", "/note.md");
    expect(fixture.readArtifact).not.toHaveBeenCalled();
    expect(fixture.writeArtifact).not.toHaveBeenCalled();
    expect(fixture.archiveArtifactRevision).not.toHaveBeenCalled();
  });
  it.each([
    ["/../note.md", "A valid artifact file path is required."],
    ["/missing.md", "Artifact file not found. Create it before opening the panel."],
  ])("rejects unavailable file paths (%s) without altering an existing selection", async (path, error) => {
    await open();
    expect(await open(path)).toEqual([{ type: "text", content: JSON.stringify({ error }) }]);
    expect(artifacts.activeFile).toBe("/note.md");
    expect(artifacts.showArtifactsDrawer).toBe(true);
    expect(fixture.writeArtifact).not.toHaveBeenCalled();
  });
  it("rejects another chat and background sub-agents without inspecting storage", async () => {
    expect(await open("/note.md", { chatId: "chat-b" })).toEqual([
      { type: "text", content: JSON.stringify({ error: "The originating chat is no longer active." }) },
    ]);
    expect(await open("/note.md", { chatId: "chat-a", invocationContext: { subagentRunId: "child" } })).toEqual([
      {
        type: "text",
        content: JSON.stringify({ error: "Only the conversation's assistant can open the artifact panel." }),
      },
    ]);
    expect(openTool().script).toBeUndefined();
    expect(fixture.getArtifactNativeFile).not.toHaveBeenCalled();
    expectClosed();
  });
  it("rejects an open before looking up a file when no panel host is mounted", async () => {
    unregisterPanel();
    expect(await open()).toEqual([
      { type: "text", content: JSON.stringify({ error: "The originating chat is no longer active." }) },
    ]);
    expect(fixture.getArtifactNativeFile).not.toHaveBeenCalled();
    expectClosed();
  });
  it("does not open after the panel unmounts and remounts in the same workspace", async () => {
    const { started, release } = holdFileLookup();
    const pending = openTool().execute({ path: "/note.md" }, execution());
    await started;
    unregisterPanel();
    unregisterPanel = artifacts.registerArtifactPanel();
    release();
    expect(await pending).toEqual([
      { type: "text", content: JSON.stringify({ error: "The originating chat is no longer active." }) },
    ]);
    expectClosed();
    expect(await open()).toEqual([{ type: "text", content: "Opened artifact: /home/user/note.md." }]);
  });
  it("does not open after navigation away and back during a file check", async () => {
    const original = artifacts.fs;
    const { started, release } = holdFileLookup();
    const pending = openTool().execute({ path: "/note.md" }, execution());
    await started;
    await act(async () => {
      artifacts.setFileSystem(new FileSystemManager("chat-b"));
      artifacts.setFileSystem(original);
    });
    release();
    expect(await pending).toEqual([
      { type: "text", content: JSON.stringify({ error: "The originating chat is no longer active." }) },
    ]);
    expectClosed();
  });
  it("cancels promptly while storage is pending without opening the panel", async () => {
    const { started, release } = holdFileLookup();
    const controller = new AbortController();
    const pending = openTool().execute({ path: "/note.md" }, { ...execution(), abortSignal: controller.signal });
    const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await started;
    controller.abort();
    await rejection;
    release();
    expectClosed();
  });
  it("reports storage failures safely and leaves the panel unchanged", async () => {
    fixture.getArtifactNativeFile.mockRejectedValueOnce(new Error("private storage details"));
    const setError = vi.fn();
    const message = "Could not check the artifact file. The panel was not opened.";
    expect(await open("/note.md", { chatId: "chat-a", setError })).toEqual([
      { type: "text", content: JSON.stringify({ error: message }) },
    ]);
    expect(setError).toHaveBeenCalledWith({ code: "ARTIFACT_OPEN_ERROR", message });
    expectClosed();
  });
  it("does not automatically open when existing create/edit tools are used", async () => {
    const create = provider!.tools.find((tool) => tool.name === "artifacts_create")!;
    const edit = provider!.tools.find((tool) => tool.name === "artifacts_edit")!;
    await act(async () => {
      await create.execute({ path: "/new.md", content: "Original sentence." }, execution());
      await edit.execute({ edits: [{ path: "/new.md", old_string: "Original", new_string: "Revised" }] }, execution());
    });
    expect(fixture.files.get("/new.md")).toBe("Revised sentence.");
    expectClosed();
  });
});
