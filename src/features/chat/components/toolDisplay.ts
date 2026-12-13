import { retiredFileToolDisplay } from "@/shared/lib/file-tools";
import { tryParseToolArguments } from "@/shared/lib/toolArguments";
import { getToolDisplayName } from "@/shared/lib/utils";
import type { ContentPart } from "@tanstack/ai";
import { outputText } from "@/shared/lib/messages";
import type { Tool, ToolDisplayBlock, ToolDisplayIcon, ToolDisplayState, ToolProvider } from "@/shared/types/chat";
import { getToolCallPreview, toolPreviewList, toolPreviewText } from "@/shared/lib/toolPreview";
import { memoryFileHeader } from "@/features/agent/lib/memoryFileDisplay";
import { projectToolHeader } from "@/features/projects/lib/projectToolDisplay";
import { DISCOVERY_TOOL_NAME } from "@tanstack/ai";
import { Search } from "lucide-react";
import { ASK_QUESTIONS_TOOL } from "../lib/questionsTool";

export interface ResolvedToolHeader {
  Icon?: ToolDisplayIcon;
  label: string;
  mono: boolean;
  /** Short preview shown beside the label, or null when there's nothing useful / it's suppressed. */
  preview: string | null;
}

/** Find a tool definition by name across the active providers. */
export function findTool(providers: readonly ToolProvider[], name: string | undefined): Tool | undefined {
  if (!name) return undefined;
  const find = (tools: readonly Tool[]): Tool | undefined => {
    for (const tool of tools) {
      if (tool.name === name) return tool;
      const nested = tool.subagent && find(tool.subagent.tools);
      if (nested) return nested;
    }
    return undefined;
  };
  for (const provider of providers) {
    const tool = (provider.chat && find(provider.chat.tools)) || find(provider.tools);
    if (tool) return tool;
  }
  // Chat injects this tool only when no provider supplies the same name.
  return name === ASK_QUESTIONS_TOOL.name ? ASK_QUESTIONS_TOOL : undefined;
}

/**
 * Collapsed/running header for a tool call: the tool's own `display.header` if it
 * has one, otherwise a generic name-cased label plus an argument preview.
 */
export function resolveToolHeader(
  tool: Tool | undefined,
  name: string,
  rawArgs: string | undefined,
  state: ToolDisplayState,
): ResolvedToolHeader {
  // TanStack supplies the same partial JSON parsing used by its streaming UI.
  const args = tryParseToolArguments(rawArgs ?? "");
  if (name === DISCOVERY_TOOL_NAME) {
    return {
      Icon: Search,
      label: state.error ? "Tool discovery failed" : "Find tools",
      mono: false,
      preview: toolPreviewText(
        toolPreviewList(
          Array.isArray(args?.toolNames)
            ? args.toolNames.filter((item): item is string => typeof item === "string").map(getToolDisplayName)
            : null,
          "tools",
        ),
      ),
    };
  }
  const h =
    memoryFileHeader(name, args, state) ??
    projectToolHeader(name, args, state) ??
    (tool?.display ?? retiredFileToolDisplay(name))?.header?.(args, state);
  const label = tool?.title ?? getToolDisplayName(name);
  const progress = state.running ? state.progress : undefined;
  const percentage =
    progress?.total && progress.total > 0
      ? `${Math.min(100, Math.max(0, Math.floor((progress.progress / progress.total) * 100)))}%`
      : undefined;
  const progressPreview = progress ? [progress.message, percentage].filter(Boolean).join(" · ") : undefined;
  return {
    Icon: h?.icon,
    label: h?.label ?? (state.error ? `${label} failed` : label),
    mono: h?.mono ?? false,
    preview: progressPreview
      ? toolPreviewText(progressPreview)
      : h?.suppressPreview
        ? null
        : toolPreviewText(h?.preview !== undefined ? h.preview : getToolCallPreview(args)),
  };
}

/** Expanded input blocks: the tool's `display.input`, else a best-effort arguments block. */
export function resolveToolInput(
  tool: Tool | undefined,
  name: string,
  rawArgs: string | undefined,
): ToolDisplayBlock[] {
  const input = (tool?.display ?? retiredFileToolDisplay(name))?.input;
  return input?.(tryParseToolArguments(rawArgs ?? "")) ?? defaultInputBlocks(rawArgs);
}

/**
 * Expanded success output block: the tool's `display.output`, else a best-effort
 * block of the textual result. Media (images/audio/files) renders separately, so
 * a pure-media result yields null.
 */
export function resolveToolOutput(
  tool: Tool | undefined,
  result: ContentPart[],
  rawArgs?: string,
): ToolDisplayBlock | null {
  const output = tool?.display?.output;
  return output ? output(result, tryParseToolArguments(rawArgs ?? "")) : defaultOutputBlock(result);
}

// ── Best-effort default formatting ──────────────────────────────────────────

/** Replace data: URLs with a short placeholder so the raw view stays readable. */
function sanitize(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.startsWith("data:")) {
      const match = value.match(/^data:([^;,]+)/);
      return `[${match ? match[1] : "data"} data]`;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) out[key] = sanitize(val);
    return out;
  }
  return value;
}

/** Pretty-printed JSON if the text parses, otherwise the raw text. */
function jsonOrText(text: string): { code: string; language: string } {
  try {
    return { code: JSON.stringify(sanitize(JSON.parse(text)), null, 2), language: "json" };
  } catch {
    return { code: text, language: "text" };
  }
}

function defaultInputBlocks(rawArgs: string | undefined): ToolDisplayBlock[] {
  const trimmed = rawArgs?.trim();
  if (!trimmed) return [];
  return [{ ...jsonOrText(trimmed), name: "Arguments" }];
}

function defaultOutputBlock(result: ContentPart[]): ToolDisplayBlock | null {
  if (!result.some((part) => part.type === "text")) return null; // pure media — rendered separately
  return { ...jsonOrText(outputText(result)), name: "Result" };
}
