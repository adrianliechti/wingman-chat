import { describe, expect, it } from "vitest";
import {
  compactThreshold,
  configureModels,
  defaultEffort,
  defaultModelId,
  findModel,
  isKnownChatModel,
  isSongModel,
  isVideoRenderer,
  modelFromAPI,
  modelMaxOutputTokens,
  outputTokenAllowance,
  minimalEffort,
  modelName,
  modelSupportsVision,
  modelType,
  sameModelSettings,
  rendererCapabilities,
  shortModelName,
  supportedEfforts,
  withRendererFallback,
} from "./models";
import type { Model } from "@/shared/types/chat";

describe("model replacements", () => {
  const old: Model = { id: "gpt-4o", name: "GPT-4o" };
  const replacement: Model = { id: "gpt-6-sol", name: "GPT-6 Sol", replaces: ["gpt-4o", "gpt-4-turbo"] };

  it("redirects retired IDs even when the original is still available", () => {
    for (const models of [[replacement], [old, replacement], [replacement, old]]) {
      expect(findModel(models, "gpt-4o")).toBe(replacement);
      expect(findModel(models, "gpt-4-turbo")).toBe(replacement);
      expect(defaultModelId(models, "gpt-4o")).toBe(replacement.id);
      expect(defaultModelId(models)).toBe(replacement.id);
    }
  });

  it("uses only available replacement targets and preserves ordinary fallback selection", () => {
    const models = configureModels([old], [replacement]);
    expect(findModel(models, old.id)?.id).toBe(old.id);
    expect(findModel(models, "gpt-4-turbo")).toBeUndefined();
    expect(defaultModelId(models, "missing")).toBe(old.id);
    expect(defaultModelId([], old.id)).toBe("");
  });

  it("follows replacement chains to their current available target", () => {
    const latest: Model = { id: "current", name: "Current", replaces: [replacement.id] };
    expect(findModel([old, replacement, latest], old.id)).toBe(latest);
    expect(findModel([latest, replacement, old], old.id)).toBe(latest);
    expect(findModel([latest, replacement, old], latest.id)).toBe(latest);
  });

  it("ignores conflicting rules instead of depending on inventory order", () => {
    const conflict: Model = { id: "another", name: "Another", replaces: [old.id] };
    expect(findModel([replacement, old, conflict], old.id)).toBe(old);
    expect(findModel([conflict, old, replacement], old.id)).toBe(old);
    expect(findModel([replacement, conflict], old.id)).toBeUndefined();
  });

  it("ignores cycles and self references without hanging or alternating models", () => {
    const cyclic = { ...old, replaces: [replacement.id] };
    expect(findModel([cyclic, replacement], old.id)).toBe(cyclic);
    expect(findModel([cyclic, replacement], replacement.id)).toBe(replacement);
    expect(findModel([cyclic, replacement], "gpt-4-turbo")).toBeUndefined();
    const self = { ...replacement, replaces: [old.id, replacement.id] };
    expect(findModel([self], old.id)).toBe(self);
  });
});

describe("model endpoint detection", () => {
  it.each([
    ["gpt-realtime-2.1", "realtime"],
    ["openai/gpt-4o-realtime-preview", "realtime"],
    ["gpt-live-transcribe", "realtime"],
    ["voxtral-mini-transcribe-live", "realtime"],
    ["gemini-3.1-flash-live-preview", "realtime"],
    ["gemini-live-2.5-flash-preview", "realtime"],
    ["gemini-3.8-live", "realtime"],
    ["gemini-3.8-live-extended-thinking", "realtime"],
    ["gemini-2.5-flash-native-audio-preview", "realtime"],
    ["amazon.nova-2-sonic-v1:0", "realtime"],
    ["gpt-transcribe", "transcriber"],
    ["gpt-4o-mini-transcribe", "transcriber"],
    ["mai-transcribe-1.5", "transcriber"],
    ["voxtral-mini-transcribe", "transcriber"],
    ["audio-whisper-large-v3", "transcriber"],
    ["speech-stt", "transcriber"],
    ["gpt-4o-mini-tts", "synthesizer"],
    ["voxtral-mini-tts", "synthesizer"],
    ["mai-voice-2", "synthesizer"],
    ["eleven_multilingual_v2", "synthesizer"],
    ["gemini-2.5-flash-preview-tts", "synthesizer"],
    ["lyria-3.5", "synthesizer"],
    ["models/lyria-3.5", "synthesizer"],
    ["gpt-audio", "completer"],
    ["gpt-4o-audio-preview", "completer"],
    ["Qwen/Qwen2.5-Omni-7B", "completer"],
    ["auto", "completer"],
    ["my-custom-deployment", "completer"],
    ["claude-fable-5-1", "completer"],
    ["claude-mythos-5-1", "completer"],
    ["claude-opus-5-5", "completer"],
    ["gpt-6-astra", "completer"],
    ["gpt-6.1-sol", "completer"],
    ["gpt-6.1-terra", "completer"],
    ["gpt-6-sol", "completer"],
    ["gpt-6-luna", "completer"],
    ["budget-chat", "completer"],
    ["eclipse-chat", "completer"],
    ["BGE-reranker-v2-m3", "reranker"],
    ["jina-reranker-v2-base-multilingual", "reranker"],
    ["cohere.rerank-v3-5:0", "reranker"],
    ["bge-m3", "embedder"],
    ["sentence-transformers/all-MiniLM-L6-v2", "embedder"],
    ["openai/clip-vit-large-patch14", "embedder"],
    ["text-embedding-3-large", "embedder"],
    ["mistral-embed", "embedder"],
    ["gemini-embedding-2", "embedder"],
    ["gpt-image-2", "renderer"],
    ["gpt-image-2.6-flare", "renderer"],
    ["gemini-3.1-flash-image", "renderer"],
    ["imagen-4", "renderer"],
    ["dall-e-3", "renderer"],
    ["black-forest-labs/FLUX.1-schnell", "renderer"],
  ])("routes %s to %s", (id, expected) => {
    expect(modelType(id)).toBe(expected);
  });
});

describe("vision support", () => {
  it("refuses images only for known text-only families unless config decides", () => {
    expect(modelSupportsVision({ id: "gpt-oss-120b", name: "OSS" })).toBe(false);
    expect(modelSupportsVision({ id: "openai/o3-mini", name: "o3 mini" })).toBe(false);
    expect(modelSupportsVision({ id: "poppy", name: "Poppy" })).toBe(true);
    expect(modelSupportsVision({ id: "gpt-oss-120b", name: "OSS", supportsVision: true })).toBe(true);
    expect(modelSupportsVision({ id: "poppy", name: "Poppy", supportsVision: false })).toBe(false);
    expect(modelSupportsVision(null)).toBe(true);
  });
});

describe("model display names", () => {
  it("omits Anthropic and OpenAI from compact chat labels", () => {
    expect(shortModelName("anthropic.claude-sonnet-4-5")).toBe("Claude Sonnet 4.5");
    expect(shortModelName("openai.gpt-5-2")).toBe("GPT 5.2");
    expect(shortModelName("eu.anthropic.claude-sonnet-4-5-20251001")).toBe("Claude Sonnet 4.5");
  });

  it("keeps full names and unrelated vendors unchanged", () => {
    expect(modelName("anthropic.claude-sonnet-4-5")).toBe("Anthropic Claude Sonnet 4.5");
    expect(shortModelName("google.gemini-3-pro")).toBe("Google Gemini 3 Pro");
  });

  it("sets the version apart from the Qwen family name", () => {
    expect(modelName("qwen3.8")).toBe("Qwen 3.8");
    expect(modelName("qwen3.8-max")).toBe("Qwen 3.8 Max");
    expect(modelName("qwen3.8-omni-flash")).toBe("Qwen 3.8 Omni Flash");
    expect(modelName("qwen-plus")).toBe("Qwen Plus");
  });

  it("spells vendor names, acronyms and parameter counts the usual way", () => {
    expect(modelName("deepseek-v4-pro")).toBe("DeepSeek V4 Pro");
    expect(modelName("nemotron-3.5-super-vl")).toBe("Nemotron 3.5 Super VL");
    expect(modelName("qwen3.8-27b")).toBe("Qwen 3.8 27B");
    expect(modelName("nemotron-3-ultra-550b-a55b")).toBe("Nemotron 3 Ultra 550B A55B");
    // A trailing letter that is not a size unit stays as it is.
    expect(modelName("gpt-4o")).toBe("GPT 4o");
  });
});

describe("model output budgets", () => {
  it.each([
    ["openai/gpt-6-astra", 64_000],
    ["gpt-6.1-sol", 64_000],
    ["gpt-6.1-terra", 64_000],
    ["gpt-6-sol", 64_000],
    ["gpt-6-luna", 64_000],
    ["gpt-5.6-terra", 64_000],
    ["gpt-5.4-mini", 64_000],
    ["gpt-5.2-2025-12-11", 64_000],
    ["gpt-5.3-codex", 64_000],
    ["eu.anthropic.claude-sonnet-4-5-20250929-v1:0", 64_000],
    ["anthropic.claude-sonnet-4-6", 64_000],
    ["claude-sonnet-4-20250514", 64_000],
    ["claude-opus-4-6", 64_000],
    ["claude-fable-5-1", 64_000],
    ["claude-opus-5-5", 64_000],
    ["claude-sonnet-5-5", 64_000],
    ["claude-haiku-4.5", 64_000],
    ["claude-haiku-5-5", 64_000],
    ["eu.anthropic.claude-haiku-5-5", 64_000],
    ["google/gemini-3.1-pro-preview", 64_000],
    ["gemini-4-argon", 64_000],
    ["gemini-4-carbon", 64_000],
    ["gemini-4-hydrogen", 64_000],
    ["gemini-4-neon", 64_000],
    ["gemini-3.8-flash", 64_000],
    ["gemini-2.5-flash-lite", 64_000],
    ["gpt-4.1-mini", 32_768],
    ["anthropic.claude-opus-4-1-20250805-v1:0", 32_000],
    ["GPT-4o", 16_384],
    ["gpt-4o-2024-08-06", 16_384],
    ["gpt-4o-mini-2024-07-18", 16_384],
    ["gemini-2.0-flash", 8_192],
    ["gemini-2.0-flash-lite-001", 8_192],
  ])("caps the default budget by %s's capacity", (id, tokens) => {
    expect(outputTokenAllowance(modelMaxOutputTokens(id))).toBe(tokens);
  });

  it.each([
    "team-chat",
    "gpt-7",
    "gpt-5.99",
    "gpt-5-chat-latest",
    "gpt-4o-2024-05-13",
    "gpt-4o-audio-preview",
    "claude-opus-4.9",
    "claude-3-opus-20240229",
    "gemini-4-pro",
    "gemini-3.1-flash-image-preview",
    "gemini-2.5-flash-native-audio-preview",
  ])("keeps provider defaults for unrecognized or non-chat variants: %s", (id) => {
    expect(modelMaxOutputTokens(id)).toBeUndefined();
  });

  it.each([
    [128_000, undefined, 64_000],
    [65_536, undefined, 64_000],
    [31_999, undefined, 31_999],
    [4_096, undefined, 4_096],
    [128_000, 96_000, 96_000],
    [32_768, 96_000, 32_768],
    [128_000, 8_000, 8_000],
    [128_000, 0, undefined],
    [undefined, undefined, undefined],
    [undefined, 16_000, 16_000],
  ])("uses capacity %s and requested budget %s to allow %s", (capacity, requested, expected) => {
    expect(outputTokenAllowance(capacity, requested)).toBe(expected);
  });

  it("keeps utility defaults smaller while respecting low-capacity models", () => {
    expect(outputTokenAllowance(128_000, undefined, 8_000)).toBe(8_000);
    expect(outputTokenAllowance(4_096, undefined, 8_000)).toBe(4_096);
  });

  it("keeps capacity metadata on resolved models with deployment overrides taking precedence", () => {
    const models = configureModels(
      [
        { id: "gpt-6-astra", name: "Astra" },
        { id: "alias", name: "Alias", maxOutputTokens: 20_000 },
      ],
      [{ id: "alias", name: "Hosted", maxOutputTokens: 10_000, outputTokenBudget: 9_000 }],
    );
    expect(models[0].maxOutputTokens).toBe(128_000);
    expect(models[1]).toMatchObject({ maxOutputTokens: 10_000, outputTokenBudget: 9_000 });
  });
});

describe("known chat models", () => {
  it("recognises models with a profile, including provider-qualified aliases", () => {
    for (const id of [
      "gpt-6.2-sol",
      "claude-sonnet-5-5",
      "bedrock-haiku-5-5",
      "gemini-4-neon",
      "qwen3.8-max",
      "mistral-large-4",
      "mistral-small-4",
    ]) {
      expect(isKnownChatModel(id)).toBe(true);
    }
  });

  it("does not recognise opaque aliases, routers or other endpoint types", () => {
    for (const id of ["poppy", "claude-auto", "gpt-auto", "auto", "grok-4.7", "text-embedding-3-large"]) {
      expect(isKnownChatModel(id)).toBe(false);
    }
  });
});

describe("Inkling 2 profiles", () => {
  it("offers Small's levels without none, since its reasoning is mandatory", () => {
    for (const id of ["inkling-2-small", "thinkingmachines/inkling-2-small"]) {
      expect(supportedEfforts(id)).toEqual(["low", "medium", "high"]);
      expect(defaultEffort(id)).toBeUndefined();
      expect(minimalEffort(id)).toBe("low");
      expect(isKnownChatModel(id)).toBe(true);
    }
  });

  it("lets Mini turn reasoning off", () => {
    for (const id of ["inkling-2-mini", "thinkingmachines/inkling-2-mini"]) {
      expect(supportedEfforts(id)).toEqual(["none", "low", "medium", "high"]);
      expect(defaultEffort(id)).toBeUndefined();
      expect(minimalEffort(id)).toBe("none");
      expect(isKnownChatModel(id)).toBe(true);
    }
  });

  it("names them and does not extend to the first Inkling generation or other sizes", () => {
    expect(modelName("inkling-2-small")).toBe("Inkling 2 Small");
    expect(modelName("inkling-2-mini")).toBe("Inkling 2 Mini");
    expect(modelMaxOutputTokens("inkling-2-mini")).toBeUndefined();
    expect(compactThreshold("inkling-2-small")).toBe(272_000);
    for (const id of ["inkling", "inkling-small", "inkling-2", "inkling-2-small-pro", "inkling-3-small"]) {
      expect(supportedEfforts(id)).toBeUndefined();
    }
  });
});

describe("Mistral 4 profiles", () => {
  it("offers Large 4's three levels with high as the default", () => {
    for (const id of ["mistral-large-4", "mistral-large-4-0", "mistralai/mistral-large-4-0"]) {
      expect(supportedEfforts(id)).toEqual(["low", "medium", "high"]);
      expect(defaultEffort(id)).toBe("high");
      expect(minimalEffort(id)).toBe("low");
      expect(compactThreshold(id)).toBe(272_000);
    }
  });

  it("offers Small 4 reasoning on or off, without a default, inside its 256k window", () => {
    for (const id of ["mistral-small-4", "mistral-small-2603", "mistralai/mistral-small-2603"]) {
      expect(supportedEfforts(id)).toEqual(["none", "high"]);
      expect(defaultEffort(id)).toBeUndefined();
      expect(minimalEffort(id)).toBe("none");
      expect(compactThreshold(id)).toBe(176_000);
    }
  });

  it("states no output limit, so the provider default applies", () => {
    expect(modelMaxOutputTokens("mistral-large-4")).toBeUndefined();
    expect(modelMaxOutputTokens("mistral-small-4")).toBeUndefined();
  });

  it("does not extend to other Mistral versions, aliases or endpoints", () => {
    for (const id of ["mistral-large-latest", "mistral-large-3", "mistral-large-4-1", "mistral-small-2503"]) {
      expect(supportedEfforts(id)).toBeUndefined();
      expect(isKnownChatModel(id)).toBe(false);
    }
    expect(isKnownChatModel("mistral-embed")).toBe(false);
  });
});

describe("reasoning effort levels", () => {
  it("offers Qwen 3.8's distinct effort levels, excluding the high/max aliases", () => {
    expect(supportedEfforts("qwen3.8-max")).toEqual(["none", "low", "medium", "xhigh"]);
    expect(supportedEfforts("qwen3.8-flash")).toEqual(["none", "low", "medium", "xhigh"]);
    expect(defaultEffort("qwen3.8-max")).toBe("xhigh");
    expect(supportedEfforts("qwen2.5-72b")).toBeUndefined();
  });

  it("uses the documented GPT-6 and GPT-5.6 efforts instead of extrapolating GPT-5.2", () => {
    expect(supportedEfforts("gpt-6-astra")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(minimalEffort("openai/gpt-6-astra")).toBe("low");
    for (const id of ["gpt-6-sol", "gpt-6-luna", "openai/gpt-6-sol-2026-09-23"]) {
      expect(supportedEfforts(id)).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
      expect(defaultEffort(id)).toBe("medium");
      expect(minimalEffort(id)).toBe("none");
      expect(modelMaxOutputTokens(id)).toBe(128_000);
    }
    for (const id of ["gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
      expect(supportedEfforts(id)).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
      expect(defaultEffort(id)).toBe("medium");
    }
  });

  it.each(["gpt-6.1-sol", "openai/gpt-6.1-sol", "openai.gpt-6-1-sol", "gpt-6.1-sol-2026-09-30"])(
    "recognizes %s without offering unsupported none/minimal efforts",
    (id) => {
      const [model] = configureModels([{ id, name: "GPT-6.1 Sol" }], []);
      expect(model).toMatchObject({
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
        maxOutputTokens: 128_000,
      });
      expect(minimalEffort(model)).toBe("low");
      expect(outputTokenAllowance(model.maxOutputTokens, 256_000)).toBe(128_000);
    },
  );

  it.each(["gpt-6.1-terra", "openai/gpt-6.1-terra", "openai.gpt-6-1-terra", "gpt-6.1-terra-2026-10-26"])(
    "recognizes %s with disabled reasoning and the documented output capacity",
    (id) => {
      const [model] = configureModels([{ id, name: "GPT-6.1 Terra" }], []);
      expect(model).toMatchObject({
        supportedEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
        maxOutputTokens: 128_000,
      });
      expect(minimalEffort(model)).toBe("none");
      expect(outputTokenAllowance(model.maxOutputTokens, 256_000)).toBe(128_000);
      expect(compactThreshold(id)).toBe(272_000);
    },
  );

  it.each([
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "openai/gpt-6.2-astra",
    "openai.gpt-6-2-sol",
    "gpt-6.2-sol-2026-11-17",
    "gpt-6.3-astra",
    "openai/gpt-6.3-astra",
    "openai.gpt-6-3-astra",
  ])("configures the GPT-6.2 and GPT-6.3 reasoning and output limits for %s", (id) => {
    const [model] = configureModels([{ id, name: id }], []);
    expect(model).toMatchObject({
      type: "completer",
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
      maxOutputTokens: 128_000,
    });
    expect(minimalEffort(model)).toBe("low");
    expect(compactThreshold(id)).toBe(272_000);
  });

  it.each([
    "gemini-4-hydrogen",
    "google/gemini-4-hydrogen",
    "gemini-4-hydrogen-2026-11-13",
    "gemini-4-neon",
    "google/gemini-4-neon",
    "models/gemini-4-neon",
    "gemini-4-neon-2026-11-18",
  ])("configures Hydrogen's and Neon's fourth thinking level and shared-window output limit: %s", (id) => {
    const [model] = configureModels([{ id, name: id }], []);
    expect(model).toMatchObject({
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      defaultEffort: "high",
      maxOutputTokens: 65_536,
    });
    expect(minimalEffort(model)).toBe("low");
    expect(outputTokenAllowance(model.maxOutputTokens, 128_000)).toBe(65_536);
    expect(compactThreshold(id)).toBe(200_000);
  });

  it.each(["gemini-helium", "gemini-4-helium", "google/gemini-helium", "models/gemini-helium"])(
    "configures Helium's minimal and xhigh thinking levels: %s",
    (id) => {
      const [model] = configureModels([{ id, name: id }], []);
      expect(model).toMatchObject({
        supportedEfforts: ["minimal", "low", "medium", "high", "xhigh"],
        defaultEffort: "high",
        maxOutputTokens: 65_536,
      });
      expect(minimalEffort(model)).toBe("minimal");
      expect(compactThreshold(id)).toBe(200_000);
    },
  );

  it.each(["gemini-4-carbon", "google/gemini-4-carbon", "gemini-4-argon"])(
    "configures the Gemini 4 reasoning models: %s",
    (id) => {
      const [model] = configureModels([{ id, name: id }], []);
      expect(model).toMatchObject({
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "medium",
        maxOutputTokens: 65_536,
      });
      expect(compactThreshold(id)).toBe(200_000);
    },
  );

  it("distinguishes Gemini revisions and never invents effort settings for non-chat or future models", () => {
    expect(supportedEfforts("gemini-4-argon")).toEqual(["low", "medium", "high"]);
    expect(defaultEffort("gemini-4-argon")).toBe("medium");
    expect(supportedEfforts("gemini-3.8-flash")).toEqual(["low", "medium", "high"]);
    expect(supportedEfforts("gemini-3.7-flash")).toEqual(["low", "medium", "high"]);
    expect(supportedEfforts("gemini-3.6-flash")).toEqual(["minimal", "low", "medium", "high"]);
    expect(supportedEfforts("gemini-3-pro-preview")).toEqual(["low", "high"]);
    for (const id of [
      "gemini-4-hydrogen-pro",
      "gemini-4-hydrogen-image",
      "gemini-4-neon-pro",
      "gemini-4-neon-image",
      "gemini-embedding-2",
      "gemini-3.1-flash-image",
      "gemini-3.1-flash-live-preview",
      "gemini-3.8-live",
      "gemini-3.8-live-extended-thinking",
      "gpt-7",
      "gpt-5.99",
      "gpt-6.1-sol-pro",
      "gpt-6.1-terra-pro",
      "gpt-6.1-luna",
      "gpt-6.2-astra-pro",
      "gpt-6.2-sol-pro",
      "gpt-6.2-terra",
      "gpt-6.3-astra-pro",
      "gpt-6.3-sol",
      "claude-opus-8",
      "qwen3-embedding-8b",
      "o3-pro",
    ]) {
      expect(supportedEfforts(id)).toBeUndefined();
      expect(defaultEffort(id)).toBeUndefined();
    }
  });

  it("does not mistake GPT Pro variants for their base models", () => {
    expect(supportedEfforts("gpt-5.4-pro")).toEqual(["medium", "high", "xhigh"]);
    expect(defaultEffort("gpt-5.4-pro")).toBe("medium");
    expect(supportedEfforts("gpt-5.4-mini")).toEqual(["none", "low", "medium", "high", "xhigh"]);
  });

  it("selects the lowest supported effort for inexpensive helper calls", () => {
    expect(minimalEffort("gpt-5.4-nano")).toBe("none");
    expect(minimalEffort("gpt-5-nano")).toBe("minimal");
    expect(minimalEffort("claude-fable-5-1")).toBe("low");
    expect(minimalEffort("claude-haiku-4-5")).toBeUndefined();
    expect(minimalEffort("poppy")).toBeUndefined();
  });

  it("offers xhigh and max only where Anthropic ships both", () => {
    const both: ("low" | "medium" | "high" | "xhigh" | "max")[] = ["low", "medium", "high", "xhigh", "max"];
    expect(supportedEfforts("claude-sonnet-5")).toEqual(both);
    expect(supportedEfforts("claude-opus-5")).toEqual(both);
    expect(supportedEfforts("claude-opus-5-5")).toEqual(both);
    expect(supportedEfforts("anthropic.claude-opus-5-5")).toEqual(both);
    expect(supportedEfforts("claude-opus-4-8")).toEqual(both);
    expect(supportedEfforts("claude-opus-4-7")).toEqual(both);
    expect(supportedEfforts("claude-fable-5")).toEqual(both);
    expect(supportedEfforts("claude-fable-5-1")).toEqual(both);
    expect(supportedEfforts("claude-mythos-5-1")).toEqual(both);
    expect(supportedEfforts("claude-mythos-preview")).toEqual(["low", "medium", "high", "max"]);

    // The 4.6 generation introduced max but not xhigh.
    expect(supportedEfforts("claude-opus-4-6")).toEqual(["low", "medium", "high", "max"]);
    expect(supportedEfforts("eu.anthropic.claude-sonnet-4-6")).toEqual(["low", "medium", "high", "max"]);

    // Opus 4.5 has effort but stops at high; older Claude has no top tiers.
    expect(supportedEfforts("claude-opus-4-5")).toEqual(["low", "medium", "high"]);
    expect(supportedEfforts("claude-haiku-4-5")).toBeUndefined();
  });

  it("badges only vendor-documented defaults", () => {
    expect(defaultEffort("claude-sonnet-5")).toBe("high");
    expect(defaultEffort("claude-opus-4-6")).toBe("high");
    // Opus 5.5 lowers the documented default one level below Opus 5.
    expect(defaultEffort("claude-opus-5")).toBe("high");
    expect(defaultEffort("claude-opus-5-5")).toBe("medium");
    expect(minimalEffort("claude-opus-5-5")).toBe("low");
    expect(modelMaxOutputTokens("claude-opus-5-5")).toBe(128_000);
    // Sonnet 5.5 keeps high as its default and can turn thinking off.
    expect(supportedEfforts("claude-sonnet-5-5")).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(supportedEfforts("anthropic.claude-sonnet-5-5")).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(defaultEffort("claude-sonnet-5-5")).toBe("high");
    expect(minimalEffort("claude-sonnet-5-5")).toBe("none");
    expect(modelMaxOutputTokens("claude-sonnet-5-5")).toBe(128_000);
    // Opus and Sonnet 5.6 always think and both default to medium.
    for (const id of [
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "global.anthropic.claude-sonnet-5-6",
      "claude-opus-5.6",
    ]) {
      expect(supportedEfforts(id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(defaultEffort(id)).toBe("medium");
      expect(minimalEffort(id)).toBe("low");
      expect(modelMaxOutputTokens(id)).toBe(128_000);
      expect(compactThreshold(id)).toBe(272_000);
    }
    expect(supportedEfforts("claude-sonnet-5-60")).toBeUndefined();
    // OpenAI documents medium for gpt-5.5 and gpt-5.6, not the smaller variants.
    expect(defaultEffort("gpt-5.5")).toBe("medium");
    expect(defaultEffort("gpt-5-5")).toBe("medium");
    expect(defaultEffort("gpt-5.6-terra")).toBe("medium");
    expect(defaultEffort("gpt-5.5-mini")).toBeUndefined();
    // Undocumented defaults and aliased ids fall back to config's `effort`.
    expect(defaultEffort("gpt-5.2")).toBeUndefined();
    expect(defaultEffort("gemini-3.1-pro-preview")).toBe("high");
    expect(defaultEffort("poppy")).toBeUndefined();
    expect(supportedEfforts("poppy")).toBeUndefined();
  });

  it.each([
    "claude-fable-5-2",
    "claude-fable-5.2",
    "anthropic.claude-fable-5-2",
    "eu.anthropic.claude-fable-5-2",
    "global.anthropic.claude-fable-5-2-v1:0",
    "claude-mythos-5-2",
  ])("resolves Fable/Mythos 5.2 capabilities for %s", (id) => {
    expect(supportedEfforts(id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(defaultEffort(id)).toBe("high");
    expect(minimalEffort(id)).toBe("low");
    expect(modelMaxOutputTokens(id)).toBe(128_000);
    expect(compactThreshold(id)).toBe(272_000);
    expect(configureModels([{ id, name: "Claude", type: "completer" }], [])[0]).toMatchObject({
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "high",
      maxOutputTokens: 128_000,
    });
  });

  it.each(["claude-fable-5-3", "claude-fable-5-20", "claude-fable-6", "claude-mythos-5-3"])(
    "does not infer capabilities for unrecognized version %s",
    (id) => {
      expect(supportedEfforts(id)).toBeUndefined();
      expect(defaultEffort(id)).toBeUndefined();
      expect(modelMaxOutputTokens(id)).toBeUndefined();
    },
  );

  it.each([
    "claude-haiku-5-5",
    "claude-haiku-5.5",
    "anthropic.claude-haiku-5-5",
    "eu.anthropic.claude-haiku-5-5",
    "global.anthropic.claude-haiku-5-5-v1:0",
  ])("resolves Haiku 5.5 thinking and output capabilities for %s", (id) => {
    expect(supportedEfforts(id)).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(defaultEffort(id)).toBe("medium");
    expect(minimalEffort(id)).toBe("none");
    expect(modelMaxOutputTokens(id)).toBe(128_000);
    expect(compactThreshold(id)).toBe(90_000);
    expect(configureModels([{ id, name: "Haiku", type: "completer" }], [])[0]).toMatchObject({
      supportedEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
      maxOutputTokens: 128_000,
    });
  });

  it.each(["claude-haiku-4-5", "claude-haiku-5", "claude-haiku-5-50", "claude-haiku-6"])(
    "does not give %s Haiku 5.5 capabilities",
    (id) => {
      expect(supportedEfforts(id)).toBeUndefined();
      expect(defaultEffort(id)).toBeUndefined();
      expect(compactThreshold(id)).toBe(176_000);
    },
  );
});

describe("configured model catalogue", () => {
  it("keeps old/new context budgets consistent for dotted and hyphenated model versions", () => {
    for (const id of ["claude-sonnet-4.5", "claude-sonnet-4-5", "bedrock-opus-4", "claude-haiku-4-5"]) {
      expect(compactThreshold(id)).toBe(176_000);
    }
    for (const id of [
      "claude-sonnet-4.6",
      "claude-sonnet-4-6",
      "bedrock-opus-4-8",
      "claude-fable-5-1",
      "claude-opus-5-5",
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6-luna",
    ]) {
      expect(compactThreshold(id)).toBe(272_000);
    }
    expect(compactThreshold("gpt-4o-mini")).toBe(100_000);
  });

  it("resolves config type before capabilities and filtering, retaining API metadata", () => {
    const result = configureModels(
      [
        { id: "opaque", name: "API name", type: "completer", description: "Backend description" },
        { id: "gpt-6-astra", name: "Astra", type: "completer" },
      ],
      [
        { id: "opaque", name: "Studio", type: "renderer", supportedQualities: [] },
        { id: "gpt-6-astra", name: "Custom", supportedEfforts: [], compactThreshold: 0 },
        { id: "unavailable", name: "Not authorized", type: "completer" },
      ],
    );
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      name: "Studio",
      type: "renderer",
      description: "Backend description",
      supportedQualities: [],
    });
    expect(result[0].supportedEfforts).toBeUndefined();
    expect(result[1]).toMatchObject({ supportedEfforts: [], compactThreshold: 0 });
    expect(result[1].defaultEffort).toBeUndefined();
  });

  it("never badges a default effort the configured supported levels exclude", () => {
    const [model] = configureModels(
      [{ id: "claude-fable-5-1", name: "Fable" }],
      [{ id: "claude-fable-5-1", name: "Fable", supportedEfforts: ["low", "medium"] }],
    );
    expect(model.defaultEffort).toBeUndefined();
    expect(model.supportedEfforts).toEqual(["low", "medium"]);
    expect(minimalEffort({ id: "opaque", name: "Alias", supportedEfforts: ["medium", "high"] })).toBe("medium");
    expect(minimalEffort({ ...model, supportedEfforts: [] })).toBeUndefined();
  });

  it("matches the gateway's image controls without claiming unsupported resolutions", () => {
    expect(rendererCapabilities("gpt-image-2").aspectRatios).toEqual(["1:1", "3:2", "2:3", "16:9", "9:16"]);
    expect(rendererCapabilities("gpt-image-2").backgrounds).toBeUndefined(); // gateway does not forward the preview yet
    expect(rendererCapabilities("gemini-2.5-flash-image").resolutions).toEqual(["1K"]);
    expect(rendererCapabilities("gemini-3.1-flash-lite-image").resolutions).toEqual(["1K"]);
    expect(rendererCapabilities("gemini-3.1-flash-image").resolutions).toEqual(["512", "1K", "2K", "4K"]);
    expect(rendererCapabilities("gemini-3-pro-image").resolutions).toEqual(["1K", "2K", "4K"]);
    expect(rendererCapabilities("gpt-image-20").backgrounds).toBeUndefined();
  });

  it.each([
    "mai-image-2-7",
    "mai-image-2.7",
    "mai-image-2.7-flash",
    "MAI-Image-2.7-Flash",
    "microsoft/mai-image-2.7-flash-20261117",
  ])("offers MAI Image 2.7's aspect ratios and transparency, without other levers, for %s", (id) => {
    expect(modelType(id)).toBe("renderer");
    expect(rendererCapabilities(id)).toEqual({
      aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
      backgrounds: ["opaque", "transparent"],
    });
  });

  it("names the MAI Image 2.7 models and leaves other versions on the generic profile", () => {
    expect(modelName("mai-image-2-7")).toBe("MAI Image 2.7");
    expect(modelName("mai-image-2.7-flash")).toBe("MAI Image 2.7 Flash");
    expect(rendererCapabilities("mai-image-2.6").backgrounds).toBeUndefined();
    expect(rendererCapabilities("mai-image-2-70").backgrounds).toBeUndefined();
  });

  it.each([
    ["gemini-nano-banana-2.1", ["1K", "2K", "4K"]],
    ["google/gemini-nano-banana-2.1", ["1K", "2K", "4K"]],
    ["gemini-3.1-flash-lite-image", ["1K"]],
    ["gemini-3.1-flash-image", ["512", "1K", "2K", "4K"]],
  ] as const)("exposes current Gemini image controls for %s", (id, resolutions) => {
    expect(modelType(id)).toBe("renderer");
    const caps = rendererCapabilities(id);
    expect(caps.resolutions).toEqual(resolutions);
    expect(caps.aspectRatios).toEqual(expect.arrayContaining(["1:4", "4:1", "1:8", "8:1"]));
    expect(caps.qualities).toBeUndefined();
    expect(caps.backgrounds).toBeUndefined();
    expect(supportedEfforts(id)).toBeUndefined();
    expect(rendererCapabilities("gemini-3-pro-image").aspectRatios).not.toContain("8:1");
  });

  it("maps Nano Banana 3's 8K, transparent and layered SVG output", () => {
    for (const id of ["gemini-nano-banana-3", "google/gemini-nano-banana-3"]) {
      expect(modelType(id)).toBe("renderer");
      expect(rendererCapabilities(id)).toMatchObject({
        resolutions: ["1K", "2K", "4K", "8K"],
        backgrounds: ["opaque", "transparent"],
        formats: ["svg"],
      });
      expect(rendererCapabilities(id).aspectRatios).toEqual(expect.arrayContaining(["1:8", "8:1"]));
      expect(rendererCapabilities(id).qualities).toBeUndefined();
    }
    expect(rendererCapabilities("gemini-nano-banana-30").formats).toBeUndefined();
  });

  it("maps GPT Image 2.6 vector, animation and complexity output", () => {
    for (const id of ["gpt-image-2.6-flare", "openai/gpt-image-2.6-sunburst", "gpt-image-2-6-flare-2026-10-01"]) {
      expect(rendererCapabilities(id)).toMatchObject({
        qualities: ["low", "medium", "high", "xhigh", "max"],
        backgrounds: ["opaque", "transparent"],
        formats: ["svg", "gif"],
        complexities: ["low", "medium", "high"],
      });
    }
    expect(rendererCapabilities("gpt-image-2.5-flare").formats).toBeUndefined();
    expect(rendererCapabilities("gpt-image-2.5-flare").complexities).toBeUndefined();
    expect(rendererCapabilities("gpt-image-2").formats).toBeUndefined();
    const configured = withRendererFallback({ id: "gpt-image-2.6-flare", name: "Flare", supportedFormats: [] });
    expect(configured.supportedFormats).toEqual([]);
    expect(configured.supportedComplexities).toEqual(["low", "medium", "high"]);
  });
});

describe("sameModelSettings", () => {
  const luna: Model = { id: "luna", name: "Luna", defaultEffort: "medium", verbosity: "medium" };

  it("treats an unset effort as the model default", () => {
    expect(sameModelSettings(luna, { ...luna, effort: "medium" })).toBe(true);
  });

  it("tells apart effort, verbosity and model changes", () => {
    expect(sameModelSettings(luna, { ...luna, effort: "high" })).toBe(false);
    expect(sameModelSettings(luna, { ...luna, verbosity: "low" })).toBe(false);
    expect(sameModelSettings(luna, { ...luna, id: "sol" })).toBe(false);
  });
});

describe("Lyria model mapping", () => {
  const catalog = (id: string, configured: Model[] = []) => configureModels([modelFromAPI({ id })], configured)[0];

  it("lists Lyria 3.5 as a music model with prompt-driven lengths", () => {
    const lyria = catalog("lyria-3.5");
    expect(lyria).toMatchObject({
      name: "Lyria 3.5",
      type: "synthesizer",
      supportedFormats: ["mp3"],
      supportedDurations: [30, 60, 120, 180],
    });
    expect(isSongModel(lyria)).toBe(true);
    expect(isVideoRenderer(lyria)).toBe(false);
  });

  it("offers Lyria 4 lengths up to five minutes", () => {
    const lyria = catalog("lyria-4");
    expect(lyria).toMatchObject({ name: "Lyria 4", supportedDurations: [60, 120, 180, 240, 300] });
    expect(catalog("google/lyria-4").supportedDurations).toEqual([60, 120, 180, 240, 300]);
    expect(isSongModel(lyria)).toBe(true);
  });

  it("does not apply known lengths to other Lyria versions", () => {
    for (const id of ["lyria-5", "lyria-4.5"]) {
      const next = catalog(id);
      expect(isSongModel(next)).toBe(true);
      expect(next.supportedDurations).toBeUndefined();
    }
    expect(catalog("google/lyria-3.5").supportedDurations).toEqual([30, 60, 120, 180]);
  });

  it("lets configuration set the lengths or mark an alias as a music model", () => {
    expect(catalog("lyria-3.5", [{ id: "lyria-3.5", name: "", supportedDurations: [] }]).supportedDurations).toEqual(
      [],
    );
    const alias = catalog("music", [{ id: "music", name: "Music", type: "synthesizer", supportedFormats: ["mp3"] }]);
    expect(isSongModel(alias)).toBe(true);
  });

  it("leaves speech and image models out", () => {
    expect(isSongModel(catalog("gemini-3.8-flash-tts"))).toBe(false);
    expect(isSongModel(catalog("gpt-image-2.6-flare"))).toBe(false);
    expect(isSongModel(catalog("gemini-omni-1.2-flash"))).toBe(false);
    expect(isSongModel(null)).toBe(false);
  });
});

describe("Gemini Omni model mapping", () => {
  it.each(["gemini-omni-1.2-flash", "google/gemini-omni-1.2-flash"])(
    "maps %s to a video renderer with versioned capabilities",
    (id) => {
      expect(modelType(id)).toBe("renderer");
      expect(rendererCapabilities(id)).toEqual({
        formats: ["mp4"],
        resolutions: ["360p", "720p", "1080p", "4K"],
        aspectRatios: ["16:9", "9:16"],
        durations: Array.from({ length: 13 }, (_, i) => i + 3),
      });
    },
  );
  it("does not apply 1.2 duration limits to other Omni versions", () => {
    expect(rendererCapabilities("google/gemini-omni-1.1-flash")).toEqual({ formats: ["mp4"] });
  });
});
