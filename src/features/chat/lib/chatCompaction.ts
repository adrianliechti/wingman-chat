import instructions from "../prompts/summarize-history.txt?raw";
import {
  chat,
  MetadataCapability,
  provideMetadata,
  type ChatMiddleware,
  type MetadataStore,
  type ModelMessage,
} from "@tanstack/ai";
import {
  clearToolResults,
  estimateMessageTokens,
  summarizeOldest,
  withCompaction,
  type CompactionStrategy,
} from "@tanstack/ai-compaction";
import { followAbortSignal } from "@/shared/lib/abortSignals";
import type { Client } from "@/shared/lib/client";
import { aiTelemetry } from "@/shared/lib/otel";
import { describeToolMessages } from "@/shared/lib/messages";
import { preservedSkillMessages, stripMediaContent } from "./chatHistory";

/**
 * composeStrategies as of @tanstack/ai-compaction 1.1.1, which needs an
 * unpublished @tanstack/ai: the strategies run in order until one changes the
 * list and the estimate fits. 1.1.0 runs none while the estimate already fits,
 * so neither a provider count over the budget nor the retry after a context
 * overflow compacted anything. Replace with composeStrategies once 1.1.1
 * installs.
 */
function escalate(...strategies: CompactionStrategy[]): CompactionStrategy {
  return async (messages, context) => {
    let current = messages;
    let result: ModelMessage[] | null = null;
    for (const strategy of strategies) {
      const next = await strategy(current, context);
      if (!next) continue;
      current = result = next;
      if (next.reduce((total, message) => total + context.estimate(message), 0) <= context.maxTokens) break;
    }
    return result;
  };
}

/** Native provider-context compaction; saved messages and tool results stay complete. */
export function chatCompaction(
  client: Client,
  maxTokens: number,
  model: string,
  signal?: AbortSignal,
  metadata?: MetadataStore,
): ChatMiddleware {
  const strategy = escalate(
    clearToolResults(),
    summarizeOldest({
      summarize: async (messages, input) => {
        const { controller: abortController, cleanup } = followAbortSignal(signal, input.signal);
        try {
          const telemetry = aiTelemetry("summarize_history");
          const result = await chat({
            threadId: `${input.threadId}:compaction`,
            adapter: client.textAdapter(model, signal, telemetry.requestContext),
            // A compacted prefix often ends with an assistant/tool turn.
            // Request a new summary instead of an assistant prefill, which
            // several gateway providers reject.
            messages: [
              // Compaction sees canonical storage references, so the prefix
              // still points at chat blobs the gateway cannot resolve.
              ...stripMediaContent(describeToolMessages(messages)),
              { role: "user", content: "Summarize the preceding conversation." },
            ],
            systemPrompts: [instructions],
            ...client.chatOptions(model),
            middleware: [telemetry],
            stream: false,
            abortController,
          });
          return result.text;
        } finally {
          cleanup();
        }
      },
    }),
  );
  const counted = withCompaction({
    maxTokens,
    // The budget is in provider tokens. The estimate leaves out instructions and
    // tool definitions and drifts on code, JSON and non-English text, so each
    // check starts from the usage of the last model call and estimates only
    // what came after it.
    countTokens: "usage",
    strategyKey: `wingman-summary-v3:${model}:${instructions}`,
    // The provider reads descriptions of tool media; their bytes are not prompt tokens.
    estimateTokens: (message) => estimateMessageTokens(describeToolMessages([message])[0]),
    strategy: async (messages, context) => {
      const compacted = await strategy(messages, context);
      // Checkpoints are provider views. Keep binary tool output in the transcript,
      // outside middleware state, so persisted checkpoints cannot duplicate its bytes.
      return compacted ? describeToolMessages(compacted) : null;
    },
  });
  const compaction: ChatMiddleware = {
    ...counted,
    // A route that reports no input usage would anchor the count at zero and
    // switch compaction off; without an anchor the estimate applies.
    onUsage: (ctx, usage) => (usage.promptTokens > 0 ? counted.onUsage?.(ctx, usage) : undefined),
  };
  return metadata
    ? {
        ...compaction,
        provides: [MetadataCapability],
        setup: (ctx) => provideMetadata(ctx, metadata),
      }
    : compaction;
}

/** withSkills deduplicates activation within a run, so cleared instructions must remain available. */
export function preserveSkillContext(): ChatMiddleware {
  return {
    name: "wingman-skill-context",
    onConfig(ctx, config) {
      if (ctx.phase !== "beforeModel" || !config.providerMessages) return;
      const canonical = describeToolMessages([...ctx.messages]);
      const retained = new Set(
        describeToolMessages(config.providerMessages)
          .filter((message) => message.role === "tool")
          .map((message) => message.content),
      );
      const missing = new Set(
        canonical
          .filter((message) => message.role === "tool" && !retained.has(message.content))
          .flatMap((message) => (message.toolCallId ? [message.toolCallId] : [])),
      );
      const skills = preservedSkillMessages(canonical, missing);
      if (!skills.length) return;
      return { providerMessages: [...skills, ...config.providerMessages] };
    },
  };
}
