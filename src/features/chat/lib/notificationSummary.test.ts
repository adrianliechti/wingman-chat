import { expect, it, vi } from "vitest";
import { Client } from "@/shared/lib/client";
import { assistantMessage, text, userMessage } from "@/shared/lib/messages";
import type { Model } from "@/shared/types/chat";
import { notificationSummary } from "./notificationSummary";

const signal = new AbortController().signal;

it("summarizes only the final answer with a small budget and the lowest supported effort", async () => {
  const client = new Client();
  const parse = vi.spyOn(client, "parse").mockResolvedValue({ summary: "  Report\n ready. " });
  const reply = assistantMessage([
    text("Progress update", { phase: "commentary" }),
    text(`Report for token=example123. ${"a".repeat(4000)} Conclusion.`, { phase: "final_answer" }),
  ]);
  const model: Model = { id: "cheap", name: "Cheap", supportedEfforts: ["high", "low"] };
  expect(await notificationSummary(client, model, reply, signal)).toBe("Report ready.");
  const [id, , input, , , options] = parse.mock.calls[0];
  expect(id).toBe("cheap");
  expect(options).toMatchObject({ effort: "low", maxOutputTokens: 256, signal });
  expect(input).toContain("Report");
  expect(input).toContain("Conclusion");
  expect(input).not.toContain("Progress update");
  expect(input).not.toContain("example123");
  expect(input.length).toBeLessThan(3100);
});

it("does not send user messages or commentary to the summarizer", async () => {
  const client = new Client();
  const parse = vi.spyOn(client, "parse");
  const progress = assistantMessage([text("Working", { phase: "commentary" })]);
  for (const message of [undefined, userMessage("Prompt"), progress]) {
    expect(await notificationSummary(client, "cheap", message, signal)).toBeNull();
  }
  expect(parse).not.toHaveBeenCalled();
});

it.each([" ", "a".repeat(121), "See https://example.org", "Email user@example.org", "password=example123"])(
  "discards unsuitable notification text %s",
  async (summary) => {
    const client = new Client();
    vi.spyOn(client, "parse").mockResolvedValue({ summary });
    expect(await notificationSummary(client, "cheap", assistantMessage("Done"), signal)).toBeNull();
  },
);
