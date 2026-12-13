import { DISCOVERY_TOOL_NAME } from "@tanstack/ai";
import { FolderOpen } from "lucide-react";
import { describe, expect, it } from "vitest";
import { createFileTools, type WritableFileSource } from "@/shared/lib/file-tools";
import { ASK_QUESTIONS_TOOL } from "@/features/chat/lib/questionsTool";
import { findTool, resolveToolHeader, resolveToolInput, resolveToolOutput } from "./toolDisplay";

it("shows MCP progress text and optional percentages only while running", () => {
  const progress = { progress: 2, total: 4, message: "Reading sources" };
  expect(resolveToolHeader(undefined, "research", "{}", { running: true, progress }).preview).toBe(
    "Reading sources · 50%",
  );
  expect(
    resolveToolHeader(undefined, "research", "{}", { running: true, progress: { progress: 1, message: "Searching" } })
      .preview,
  ).toBe("Searching");
  expect(resolveToolHeader(undefined, "research", "{}", { progress }).preview).toBeNull();
});

const source: WritableFileSource = {
  list: async () => [],
  read: async () => undefined,
  write: async () => {},
  writeBatch: async () => {},
  remove: async () => false,
  move: async () => false,
};
const tools = createFileTools(source, { namespace: "artifacts" });
it.each(["project_read", "project_grep", "project_glob", "project_copy"])(
  "keeps a project icon for saved %s calls without an active provider",
  (name) => {
    for (const state of [{}, { running: true }, { error: true }]) {
      const header = resolveToolHeader(undefined, name, '{"path":"/report.txt","pattern":"revenue"}', state);
      expect(header.Icon).toBe(FolderOpen);
      expect(header.label.toLowerCase()).toContain("project");
    }
  },
);
const tool = (operation: string) => tools.find((item) => item.name === `artifacts_${operation}`)!;

it("resolves provider questions before the built-in fallback, preserving their display and approval definition", () => {
  const providerTool = { ...tool("read"), name: "ask_questions", title: "Survey questions", display: undefined };
  const providers = [{ id: "survey", name: "Survey", tools: [providerTool] }];
  const resolved = findTool(providers, "ask_questions");
  expect(resolved).toBe(providerTool);
  expect(resolveToolInput(resolved, "ask_questions", '{"survey":"customer"}')).toEqual([
    { name: "Arguments", code: '{\n  "survey": "customer"\n}', language: "json" },
  ]);
  expect(resolveToolOutput(resolved, [{ type: "text", content: "Survey complete" }])).toEqual({
    name: "Result",
    code: "Survey complete",
    language: "text",
  });
  expect(resolveToolHeader(resolved, "ask_questions", "{}", {}).label).toBe("Survey questions");
  expect(findTool([], "ask_questions")).toBe(ASK_QUESTIONS_TOOL);
  expect(findTool(providers, "missing")).toBeUndefined();
});

describe("tool headers", () => {
  it.each(["read", "delete"])("shows the target for %s in every state", (operation) => {
    for (const state of [{}, { running: true }, { error: true }]) {
      for (const key of ["path", "file_path"]) {
        const args = JSON.stringify({ [key]: "/pages/dashboard.html", content: "<html>...</html>" });
        expect(resolveToolHeader(tool(operation), tool(operation).name, args, state).preview).toBe(
          "pages/dashboard.html",
        );
      }
    }
  });

  it("does not flash file content while the path is still streaming", () => {
    const edit = tool("edit");
    const raw = '{"edits":[{"new_string":"<html><body>A dashboard</body></html>","old_string":"","path"';
    for (let length = 0; length <= raw.length; length++) {
      expect(resolveToolHeader(edit, edit.name, raw.slice(0, length), { running: true }).preview).toBeNull();
    }
  });

  it("shows a batch that only creates files as created files, with their content as the input", () => {
    const edit = tool("edit");
    const page = { path: "/index.html", old_string: "", new_string: "<html>...</html>" };
    const one = JSON.stringify({ edits: [page] });
    expect(resolveToolHeader(edit, edit.name, one, { running: true }).label).toBe("Creating file…");
    expect(resolveToolHeader(edit, edit.name, one, {})).toMatchObject({ label: "Created file", preview: "index.html" });
    expect(resolveToolInput(edit, edit.name, one)).toEqual([{ code: "<html>...</html>", language: "html" }]);

    const two = JSON.stringify({ edits: [page, { path: "/style.css", old_string: "", new_string: "body {}" }] });
    expect(resolveToolHeader(edit, edit.name, two, {}).label).toBe("Created files");
    expect(resolveToolInput(edit, edit.name, two)).toEqual([
      { code: "<html>...</html>", language: "html", name: "/index.html" },
      { code: "body {}", language: "css", name: "/style.css" },
    ]);

    // Replacing all of a file is an edit, shown as the content it now has; a replacement keeps its arguments.
    const rewrite = JSON.stringify({ edits: [{ ...page, replace_all: true }] });
    expect(resolveToolHeader(edit, edit.name, rewrite, {}).label).toBe("Edited file");
    expect(resolveToolInput(edit, edit.name, rewrite)).toEqual([{ code: "<html>...</html>", language: "html" }]);
    const replacement = JSON.stringify({ edits: [{ path: "/index.html", old_string: "a", new_string: "b" }, page] });
    expect(resolveToolHeader(edit, edit.name, replacement, {}).label).toBe("Edited file");
    expect(resolveToolInput(edit, edit.name, replacement)).toMatchObject([{ name: "Arguments", language: "json" }]);
  });

  it("shows filenames and a count for batches, deduplicating repeated edits", () => {
    const edit = tool("edit");
    const args = JSON.stringify({
      edits: [{ path: "/a.md" }, { path: "/a.md" }, { path: "/b.md" }, { file_path: "/c.md" }],
    });
    expect(resolveToolHeader(edit, edit.name, args, {})).toMatchObject({
      label: "Edited files",
      preview: "3 files: a.md, b.md",
    });
    expect(resolveToolHeader(edit, edit.name, '{"edits":[{"path":"/budget files"}]}', {}).label).toBe("Edited file");
  });

  it("counts distinct files before shortening long paths", () => {
    const prefix = `/reports/${"long-folder-".repeat(20)}/`;
    const args = JSON.stringify({ edits: [{ path: `${prefix}a.md` }, { path: `${prefix}b.md` }] });
    const edit = tool("edit");
    const header = resolveToolHeader(edit, edit.name, args, {});
    expect(header.label).toBe("Edited files");
    expect(header.preview).toMatch(/^2 files:/);
  });

  it("shows source and destination for moves, including partial arguments", () => {
    const edit = tool("edit");
    const move = (to: string, path = "/old.html") => ({ path, old_string: "", new_string: "", move_to: to });
    const one = JSON.stringify({ edits: [move("/pages/new.html")] });
    expect(resolveToolHeader(edit, edit.name, one, { running: true })).toMatchObject({
      label: "Moving file…",
      preview: "old.html → pages/new.html",
    });
    expect(resolveToolHeader(edit, edit.name, one.slice(0, one.indexOf(',"move_to"')), { running: true }).preview).toBe(
      "old.html",
    );
    const two = JSON.stringify({ edits: [move("/pages/new.html"), move("/pages/b.html", "/b.html")] });
    expect(resolveToolHeader(edit, edit.name, two, {})).toMatchObject({
      label: "Moved files",
      preview: "2 files: old.html, b.html",
    });
    expect(resolveToolInput(edit, edit.name, two)).toMatchObject([{ name: "Arguments" }]);
    expect(resolveToolHeader(tool("delete"), "artifacts_delete", '{"path":"/old.html"}', { running: true }).label).toBe(
      "Deleting file…",
    );
  });

  it("shows search patterns with their scope", () => {
    expect(
      resolveToolHeader(tool("grep"), "artifacts_grep", '{"pattern":"TODO","path":"/src","glob":"*.ts"}', {}).preview,
    ).toBe("TODO in src, *.ts");
    expect(
      resolveToolHeader(tool("glob"), "artifacts_glob", '{"pattern":"*.md","path":"/notes"}', { running: true }),
    ).toMatchObject({ label: "Finding files…", preview: "*.md in notes" });
  });

  it("lets a tool explicitly hide a generic preview and normalizes custom previews", () => {
    const hidden = { ...tool("delete"), display: { header: () => ({ preview: null }) } };
    expect(resolveToolHeader(hidden, hidden.name, '{"prompt":"generic text"}', {}).preview).toBeNull();
    const custom = { ...hidden, display: { header: () => ({ preview: "  one\n two  " }) } };
    expect(resolveToolHeader(custom, custom.name, "{}", {}).preview).toBe("one two");
    const suppressed = { ...hidden, display: { header: () => ({ preview: "detail", suppressPreview: true }) } };
    expect(resolveToolHeader(suppressed, suppressed.name, "{}", {}).preview).toBeNull();
  });

  it("previews actual questions instead of form instructions", () => {
    const args = JSON.stringify({
      message: "Please answer to help me",
      questions: [{ label: "Who is the audience?" }],
    });
    expect(resolveToolHeader(ASK_QUESTIONS_TOOL, "ask_questions", args, {})).toMatchObject({
      label: "Asked a question",
      preview: "Who is the audience?",
    });
    expect(
      resolveToolHeader(
        ASK_QUESTIONS_TOOL,
        "ask_questions",
        JSON.stringify({ questions: [{ label: "Audience?" }, { label: "Tone?" }] }),
        {},
      ),
    ).toMatchObject({ label: "Asked questions", preview: "2 questions: Audience?, Tone?" });
  });

  it("uses compact discovery previews and hides raw content for inactive tools", () => {
    expect(
      resolveToolHeader(undefined, DISCOVERY_TOOL_NAME, '{"toolNames":["artifacts_read"]}', {}).preview,
    ).toBeTruthy();
    expect(resolveToolHeader(undefined, "external_tool", '{"content":"<html>...</html>"}', {}).preview).toBeNull();
  });

  it("keeps create and move calls of saved conversations readable after edit took over both", () => {
    const created = '{"file_path":"/old.html","content":"<html>...</html>"}';
    expect(findTool([{ id: "artifacts", name: "Artifacts", tools }], "artifacts_create")).toBeUndefined();
    expect(resolveToolHeader(undefined, "artifacts_create", created, {})).toMatchObject({
      label: "Created file",
      preview: "old.html",
    });
    expect(resolveToolHeader(undefined, "artifacts_create", created, { error: true }).label).toBe("Create failed");
    expect(resolveToolInput(undefined, "artifacts_create", created)).toEqual([
      { code: "<html>...</html>", language: "html" },
    ]);
    const moved = '{"from":"/old.html","to":"/pages/new.html"}';
    expect(resolveToolHeader(undefined, "artifacts_move", moved, {})).toMatchObject({
      label: "Moved file",
      preview: "old.html → pages/new.html",
    });
    expect(resolveToolInput(undefined, "artifacts_move", moved)).toMatchObject([{ name: "Arguments" }]);
    // Another server's tool of a similar name is not a file tool.
    expect(resolveToolHeader(undefined, "crm_create", created, {}).label).toBe("Crm Create");
  });
});
