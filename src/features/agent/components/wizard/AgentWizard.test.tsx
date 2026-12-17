// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentWizard } from "./AgentWizard";

const createAgent = vi.fn(async () => ({ id: "created" }));
let voice: boolean;
vi.mock("@/features/agent/hooks/useAgents", () => ({ useAgents: () => ({ createAgent }) }));
vi.mock("@/features/chat/hooks/useChat", () => ({
  useChatModel: () => ({ models: [{ id: "text", name: "Text model" }] }),
}));
vi.mock("@/features/chat/hooks/useModels", () => ({ getSavedModelId: () => "text" }));
vi.mock("@/features/plugins/hooks/usePlugins", () => ({ usePlugins: () => ({ plugins: [] }) }));
vi.mock("@/features/settings/lib/agentImportExport", () => ({ triggerAgentImport: vi.fn() }));
vi.mock("@/shared/config", () => ({ getConfig: () => ({}) }));
vi.mock("@/shared/hooks/useModelFeatures", () => ({ useModelFeatures: () => ({ voice }) }));
vi.mock("./steps/PluginsStep", () => ({ PluginsStep: () => null }));
vi.mock("./steps/SkillsStep", () => ({ SkillsStep: () => <p>Choose skills</p> }));
vi.mock("./steps/ToolsStep", () => ({ ToolsStep: () => <p>Choose tools</p> }));
vi.mock("./steps/KnowledgeStep", () => ({ KnowledgeStep: () => <p>Add knowledge</p> }));

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  createAgent.mockClear();
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function click(label: string, selector = 'button:not([role="menuitemradio"])') {
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).find(
    (element) => (element.title || element.textContent.trim()) === label,
  );
  if (!button || button.disabled) throw new Error(`Missing enabled button: ${label}`);
  await act(async () => button.click());
}

const nameInput = () => document.querySelector<HTMLInputElement>("input[required]");

async function enterName(value: string) {
  const input = nameInput();
  if (!input) throw new Error("Missing agent name input");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it.each([false, true])("collects the required name on Identity with voice available=%s", async (hasVoice) => {
  voice = hasVoice;
  await act(async () => root.render(<AgentWizard isOpen onClose={vi.fn()} />));
  expect(document.querySelector('[title="Type"]')).toBeNull();
  expect(nameInput()).toBeTruthy();
  expect(document.querySelector("textarea")).toBeTruthy();
  await enterName("   ");
  await click("Next");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Name is required");
  await enterName("Alex");
  await click("Next");
  expect(document.body.textContent).toContain("Choose skills");
  await click("Back");
  expect(nameInput()?.value).toBe("Alex");

  for (const panel of ["Choose skills", "Choose tools", "Add knowledge", "Review & create"]) {
    await click("Next");
    expect(document.body.textContent).toContain(panel);
  }
  expect(document.body.textContent).toContain("Alex");
  await click("Identity");
  await enterName("");
  await click("Review");
  expect(nameInput()?.getAttribute("aria-invalid")).toBe("true");
  await enterName("  Sam  ");
  await click("Review");
  await click("Create Agent");
  expect(createAgent).toHaveBeenCalledExactlyOnceWith("Sam", expect.anything());
});

it.each([false, true])("offers only available models on Review with voice available=%s", async (hasVoice) => {
  voice = hasVoice;
  await act(async () => root.render(<AgentWizard isOpen onClose={vi.fn()} />));
  await enterName("Alex");
  for (let i = 0; i < 4; i++) await click("Next");

  const option = '[role="menuitemradio"]';
  await click("Text model");
  if (hasVoice) {
    await click("Real-time Voice", option);
    await click("Real-time Voice");
    await click("Text model", option);
    await click("Text model");
    await click("Real-time Voice", option);
  } else {
    expect(document.body.textContent).not.toContain("Real-time Voice");
    await click("Text model", option);
  }
  await click("Create Agent");
  expect(createAgent).toHaveBeenCalledExactlyOnceWith(
    "Alex",
    expect.objectContaining({ model: hasVoice ? "realtime" : "text" }),
  );
});
