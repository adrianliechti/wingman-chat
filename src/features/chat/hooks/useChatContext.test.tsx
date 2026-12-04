import { z } from "zod";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Model, Tool, ToolProvider } from "@/shared/types/chat";
import { createSkillsProvider } from "@/features/skills/lib/skillsProvider";
import { useChatContext, type ChatContext } from "./useChatContext";
import inlineUiInstructions from "../prompts/inline-ui.txt?raw";
import { createMcpAgentChat } from "@/features/tools/lib/mcpAgent";

const state = vi.hoisted(() => ({
  client: { listModels: vi.fn(async () => []) },
  activeFile: "/first.md",
  artifactTools: [] as Tool[],
  providers: [] as ToolProvider[],
  coreProviders: [] as ToolProvider[],
  renderer: undefined as { model: string } | undefined,
  agent: null as { model: string } | null,
}));
vi.mock("@/features/agent/hooks/useAgents", () => ({ useAgents: () => ({ currentAgent: state.agent }) }));
vi.mock("@/features/settings/hooks/useProfile", () => ({
  useProfile: () => ({ generateInstructions: () => "Profile instructions" }),
}));
vi.mock("@/features/tools/lib/llmCommand", () => ({ setModel: vi.fn() }));
vi.mock("@/shared/config", () => ({
  getConfig: () => ({ client: state.client, chat: {}, renderer: state.renderer, models: [] }),
}));
vi.mock("@/features/artifacts/hooks/useArtifacts", () => ({ useArtifacts: () => ({ fs: null }) }));
vi.mock("@/features/tools/hooks/useToolsContext", () => ({
  useToolsContext: () => ({
    providers: state.providers,
    coreProviders: state.coreProviders,
    getProviderState: () => "connected",
  }),
}));
vi.mock("@/features/artifacts/hooks/useArtifactsProvider", () => ({
  useArtifactsProvider: (): ToolProvider => ({
    id: "artifacts",
    name: "Artifacts",
    instructions: "Static artifact instructions",
    tools: state.artifactTools,
    runtimeContext: `active_file: ${state.activeFile}`,
  }),
}));

function context(
  model: Model = { id: "test", name: "Test" },
  mode: "chat" | "voice" = "chat",
  models: Model[] = [],
): ChatContext {
  let result!: ChatContext;
  function Harness() {
    result = useChatContext(mode, model, models);
    return null;
  }
  renderToString(<Harness />);
  return result;
}

describe("chat prompt context", () => {
  beforeEach(() => {
    state.activeFile = "/first.md";
    state.artifactTools = [];
    state.providers = [];
    state.coreProviders = [];
    state.renderer = undefined;
    state.agent = null;
  });

  it("uses one selected skill provider consistently for the parent and delegated runs", () => {
    const oldMiddleware = { name: "old-skills" };
    const selectedMiddleware = { name: "selected-skills" };
    state.providers = [
      {
        id: "skills",
        name: "Skills",
        tools: [],
        chat: { tools: [], instructions: "Automatic only", middleware: [oldMiddleware] },
      },
    ];
    const selected: ToolProvider = {
      id: "skills",
      name: "Skills",
      tools: [],
      chat: { tools: [], instructions: "Selected skill instructions", middleware: [selectedMiddleware] },
    };
    const value = context();
    expect(value.middleware(selected)).toEqual([selectedMiddleware]);
    expect(value.instructions(selected)).toContain("Selected skill instructions");
    expect(value.instructions(selected)).not.toContain("Automatic only");
    const child = value.tools(selected).find((tool) => tool.subagent)!.subagent!;
    expect(child.middleware).toEqual([selectedMiddleware]);
    expect(child.instructions).toContain("Selected skill instructions");
    const restricted = context({ id: "restricted", name: "Restricted", tools: { enabled: [], disabled: ["skills"] } });
    expect(restricted.middleware(selected)).toEqual([]);
  });

  it("gives the main chat and generic delegates only the per-prompt agent entry point", () => {
    const search = {
      name: "private_search",
      description: "Search",
      inputSchema: z.strictObject({}),
      execute: async () => [],
    };
    const chat = createMcpAgentChat({ id: "internet", name: "Web Search", tools: [search] });
    const research = chat.tools[0];
    state.providers = [{ id: "internet", name: "Web Search", tools: [search], chat }];
    const available = context().tools();
    expect(available).toContain(research);
    expect(available).not.toContain(search);
    const delegate = available.find((tool) => tool.name === "agent")!;
    expect(delegate.subagent?.tools).toContain(research);
    expect(delegate.subagent?.tools).not.toContain(search);
  });

  it.each(["chat", "voice"] as const)("limits artifact opening to the parent in %s", (mode) => {
    const artifactTool = (name: string): Tool => ({
      name,
      description: name,
      inputSchema: z.object({}),
      execute: async () => [],
    });
    const read = artifactTool("artifacts_read");
    const open = artifactTool("artifacts_open");
    state.artifactTools = [read, open];
    const model = { id: "test", name: "Test" };
    const tools = context(model, mode, [model]).tools();
    expect(tools).toContain(open);
    const delegate = tools.find((tool) => tool.name === "agent")!;
    const delegatedNames = delegate.subagent?.tools.map((tool) => tool.name);
    expect(delegatedNames).toContain(read.name);
    expect(delegatedNames).not.toContain(open.name);
  });

  it("uses a retired agent model's replacement tool policy in voice mode", () => {
    state.agent = { model: "legacy" };
    const voice = context({ id: "realtime", name: "Voice" }, "voice", [
      {
        id: "replacement",
        name: "Replacement",
        replaces: ["legacy"],
        tools: { enabled: [], disabled: ["artifacts"] },
      },
    ]);
    expect(voice.instructions()).not.toContain("Static artifact instructions");
    expect(voice.runtimeContext()).toBe("");
  });

  it("changing the active file leaves the complete static system instructions unchanged", () => {
    const first = context();
    const firstInstructions = first.instructions();
    const firstRuntime = first.runtimeContext();
    state.activeFile = "/second.md";
    const second = context();
    expect(second.instructions()).toBe(firstInstructions);
    expect(firstInstructions).toContain("Static artifact instructions");
    expect(firstInstructions).not.toContain("active_file");
    expect(firstRuntime).toContain("/first.md");
    expect(second.runtimeContext()).toContain("/second.md");
  });

  it("includes only the compact UI discovery prompt in chat and omits it in voice", () => {
    expect(inlineUiInstructions.length).toBeLessThanOrEqual(1200);
    expect(context().instructions()).toContain(inlineUiInstructions);
    expect(context(undefined, "voice").instructions()).not.toContain(inlineUiInstructions);
    expect(context().instructions()).not.toContain("A2UI-CATALOG:START");
  });

  it("selects native chat middleware and realtime tools under the same provider policy", async () => {
    state.providers = [
      createSkillsProvider(
        [{ name: "reports", description: "Create reports", loadContent: () => "Verify every report." }],
        { id: "skills", name: "Skills", description: "Fixture" },
      )!,
    ];
    const chat = context();
    expect(chat.middleware()).toHaveLength(1);
    expect(chat.instructions()).not.toContain("Create reports"); // Native middleware supplies the catalog.
    expect(chat.tools().map((tool) => tool.name)).toEqual(["ask_questions", "agent"]);
    const voice = context(undefined, "voice");
    expect(voice.middleware()).toEqual([]);
    expect(voice.instructions()).toContain("Create reports");
    expect(voice.tools().map((tool) => tool.name)).toContain("load_skill");
    const disabled = context({ id: "test", name: "Test", tools: { enabled: [], disabled: ["skills"] } });
    expect(disabled.middleware()).toEqual([]);
    expect(disabled.tools().map((tool) => tool.name)).toEqual(["ask_questions"]);
    expect(disabled.instructions()).not.toContain("Create reports");
  });

  it("does not expose editor context when the model excludes artifact tools", () => {
    const disabled = context({
      id: "test",
      name: "Test",
      tools: { enabled: [], disabled: ["artifacts"] },
    });
    expect(disabled.instructions()).not.toContain("Static artifact instructions");
    expect(disabled.runtimeContext()).toBe("");
  });

  it("keeps Skill Builder available when the model excludes it", async () => {
    state.coreProviders = [
      {
        id: "skill-builder",
        name: "Skill Builder",
        instructions: "Skill Builder instructions",
        tools: [
          {
            name: "list_skills",
            description: "List skills",
            inputSchema: z.looseObject({}),
            execute: async () => [],
          },
        ],
      },
    ];

    const disabled = context({
      id: "test",
      name: "Test",
      tools: { enabled: [], disabled: ["skill-builder"] },
    });
    expect(disabled.instructions()).toContain("Skill Builder instructions");
    expect(disabled.tools()).toEqual(expect.arrayContaining([expect.objectContaining({ name: "list_skills" })]));
  });

  it.each(["chat", "voice"] as const)(
    "makes structured questions available in %s without optional capabilities",
    async (mode) => {
      const tools = context(undefined, mode).tools();
      expect(tools.map((tool) => tool.name)).toEqual(["ask_questions"]);
      const questions = tools.find((tool) => tool.name === "ask_questions")!;
      const elicit = vi.fn().mockResolvedValue({ action: "accept", content: { format: "html" } });
      const result = await questions.execute(
        {
          questions: [
            {
              id: "format",
              label: "Which format?",
              type: "select",
              options: [{ value: "html", label: "Interactive HTML" }],
            },
          ],
        },
        { context: { elicit }, emitCustomEvent() {} },
      );
      expect(elicit).toHaveBeenCalledExactlyOnceWith({
        message: "",
        presentation: {
          kind: "questions",
          fieldOrder: ["format"],
          fields: { format: { allowOther: true, options: [{ value: "html", label: "Interactive HTML" }] } },
        },
        requestedSchema: {
          type: "object",
          properties: {
            format: {
              type: "string",
              title: "Which format?",
            },
          },
        },
      });
      expect(result).toEqual([
        { type: "text", content: JSON.stringify({ answered: true, answers: { format: "html" } }) },
      ]);
    },
  );

  it.each([
    { enabled: ["repository"], disabled: [] },
    { enabled: [], disabled: ["skills", "artifacts"] },
  ])("keeps default tools available with model provider filters %j", async (tools) => {
    state.renderer = { model: "image" };
    const available = context({ id: "test", name: "Test", tools }).tools();
    expect(available.map((tool) => tool.name)).toEqual(["create_image", "ask_questions", "agent"]);
    expect(new Set(available.map((tool) => tool.name)).size).toBe(available.length);
  });

  it.each(["chat", "voice"] as const)("does not shadow a provider's ask_questions tool in %s", (mode) => {
    const providerTool = {
      name: "ask_questions",
      description: "External survey",
      inputSchema: z.strictObject({ survey: z.string() }),
      execute: async () => [],
    };
    state.providers = [{ id: "survey", name: "Survey", tools: [providerTool] }];
    const available = context(undefined, mode).tools();
    expect(available.filter((tool) => tool.name === "ask_questions")).toEqual([providerTool]);
    const disabled = context({ id: "test", name: "Test", tools: { enabled: [], disabled: ["survey"] } }, mode);
    const fallback = disabled.tools().filter((tool) => tool.name === "ask_questions");
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).not.toBe(providerTool);
  });
});
