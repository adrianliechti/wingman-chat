import type {
  ImageBackground,
  ImageComplexity,
  ImageFormat,
  ImageQuality,
  ImageResolution,
  RenderResolution,
  RenderFormat,
  Model,
  ModelType,
  ReasoningEffort,
} from "@/shared/types/chat";

/**
 * Resolve an ID to an available model, preferring explicit replacements even
 * while the old model is available. Conflicting or cyclic rules fall back to
 * the original ID; they must not choose a model based on inventory ordering.
 */
export function findModel(models: readonly Model[], id?: string | null): Model | undefined {
  if (!id) return undefined;
  let current = id;
  const visited = new Set<string>();
  while (!visited.has(current)) {
    visited.add(current);
    const replacements = models.filter((model) => model.id !== current && model.replaces?.includes(current));
    if (replacements.length > 1) break;
    if (!replacements.length) return models.find((model) => model.id === current);
    current = replacements[0].id;
  }
  return models.find((model) => model.id === id);
}

/**
 * Model id a fresh selection should default to: the saved app default when it's
 * available (or replaced), otherwise the first visible model. Used by new
 * agents and other "no model chosen yet" spots to inherit the chosen default.
 */
/** Whether two selections share model, effective effort and verbosity. */
export function sameModelSettings(a: Model, b: Model) {
  return (
    a.id === b.id && (a.effort ?? a.defaultEffort) === (b.effort ?? b.defaultEffort) && a.verbosity === b.verbosity
  );
}

export function defaultModelId(models: Model[], savedId?: string | null): string {
  const fallback = models.find((model) => !model.hidden) ?? models[0];
  return findModel(models, savedId)?.id ?? findModel(models, fallback?.id)?.id ?? "";
}

// Ordered profiles for known models, not predictions about future versions.
// Sources and gateway limitations are recorded in docs/model-catalog.md.
// Config can replace these levels, including [] to hide the effort picker.
type ModelProfile = [
  pattern: RegExp,
  efforts?: ReasoningEffort[],
  defaultEffort?: ReasoningEffort,
  maxOutputTokens?: number,
];
// Small 4 by version or by its dated API ID; also sets its compaction budget.
const MISTRAL_SMALL_4 = /\bmistral-small-(?:4(?:\.0)?|2603)(?=$|[/:]|-\d)/;
const MODEL_PROFILES: ModelProfile[] = [
  [/\bgpt-?6\.3-astra(?=$|[/:]|-\d{4})/, ["low", "medium", "high", "xhigh", "max"], "medium", 128_000],
  [/\bgpt-?6\.2-(?:astra|sol)(?=$|[/:]|-\d{4})/, ["low", "medium", "high", "xhigh", "max"], "medium", 128_000],
  [/\bgpt-?6\.1-sol(?=$|[/:]|-\d{4})/, ["low", "medium", "high", "xhigh", "max"], "medium", 128_000],
  [/\bgpt-?6\.1-terra(?=$|[/:]|-\d{4})/, ["none", "low", "medium", "high", "xhigh", "max"], "medium", 128_000],
  [/\bgpt-?6-astra\b/, ["low", "medium", "high", "xhigh", "max"], undefined, 128_000],
  [/\bgpt-?6-(?:sol|luna)(?=$|[/:]|-\d{4})/, ["none", "low", "medium", "high", "xhigh", "max"], "medium", 128_000],
  [
    /\bgpt-?5\.6(?:-(?:sol|terra|luna))?(?=$|[/:]|-\d{4})/,
    ["none", "low", "medium", "high", "xhigh", "max"],
    "medium",
    128_000,
  ],
  [/\bgpt-?5\.4-pro\b/, ["medium", "high", "xhigh"], "medium", 128_000],
  [/\bgpt-?5\.5(?=$|[/:]|-\d{4})/, ["none", "low", "medium", "high", "xhigh"], "medium", 128_000],
  [/\bgpt-?5\.1-codex-max\b/, ["low", "medium", "high", "xhigh"], undefined, 128_000],
  [/\bgpt-?5\.[23]-codex\b/, ["low", "medium", "high", "xhigh"], undefined, 128_000],
  [/\bgpt-?5(?:\.1)?-codex\b/, ["low", "medium", "high"], undefined, 128_000],
  [
    /\bgpt-?5\.[234](?:-(?:mini|nano))?(?=$|[/:]|-\d{4})/,
    ["none", "low", "medium", "high", "xhigh"],
    undefined,
    128_000,
  ],
  [/\bgpt-?5\.1(?=$|[/:]|-\d{4})/, ["none", "low", "medium", "high"], undefined, 128_000],
  [/\bgpt-?5(?:-(?:mini|nano))?(?=$|[/:]|-\d{4})/, ["minimal", "low", "medium", "high"], undefined, 128_000],
  [/\bgpt-oss\b|\bo[13](?:-mini)?(?=$|[/:]|-\d{4})|\bo4-mini\b/, ["low", "medium", "high"]],

  [/\b(?:fable|mythos)-5(?:\.[12])?(?=$|[-/:])/, ["low", "medium", "high", "xhigh", "max"], "high", 128_000],
  // Opus and Sonnet 5.6 always think (Sonnet 5.6 rejects between_tools) and
  // both default to medium.
  [/\b(?:opus|sonnet)-5\.6(?=$|[-/:])/, ["low", "medium", "high", "xhigh", "max"], "medium", 128_000],
  // Unlike Opus 5, Opus 5.5 documents medium as its default effort.
  [/\bopus-5\.5(?=$|[-/:])/, ["low", "medium", "high", "xhigh", "max"], "medium", 128_000],
  // Sonnet 5.5 can turn off up-front thinking (between_tools), unlike Opus 5.5.
  [/\bsonnet-5\.5(?=$|[-/:])/, ["none", "low", "medium", "high", "xhigh", "max"], "high", 128_000],
  // Haiku 5.5 supports adaptive thinking, or disabled thinking via gateway none.
  [/\bhaiku-5\.5(?=$|[-/:])/, ["none", "low", "medium", "high", "xhigh", "max"], "medium", 128_000],
  [/\b(?:opus-4\.[78]|(?:opus|sonnet)-5)(?=$|[-/:])/, ["low", "medium", "high", "xhigh", "max"], "high", 128_000],
  [/\banthropic\.claude-sonnet-4\.6(?=$|[-/:])/, ["low", "medium", "high", "max"], "high", 64_000],
  [/\b(?:(?:opus|sonnet)-4\.6|mythos-preview)(?=$|[-/:])/, ["low", "medium", "high", "max"], "high", 128_000],
  [/\bopus-4\.5(?=$|[-/:])/, ["low", "medium", "high"], "high", 64_000],
  [/\b(?:sonnet-4(?:\.[05])?|haiku-4\.5)(?=$|[-/:])/, undefined, undefined, 64_000],
  [/\bopus-4\.1(?=$|[-/:])/, undefined, undefined, 32_000],

  // Helium (listed as gemini-helium and gemini-4-helium) adds minimal, its near-off level.
  [/\bgemini-(?:4-)?helium(?=$|[/:]|-\d{4})/, ["minimal", "low", "medium", "high", "xhigh"], "high", 65_536],
  [/\bgemini-?4-(?:hydrogen|neon)(?=$|[/:]|-\d{4})/, ["low", "medium", "high", "xhigh"], "high", 65_536],
  [/\bgemini-?4-(?:carbon|argon)(?=$|[/:]|-\d{4})/, ["low", "medium", "high"], "medium", 65_536],
  [/\bgemini-?3\.[78]-flash\b/, ["low", "medium", "high"], "medium", 65_536],
  [/\bgemini-?3\.1-pro\b/, ["low", "medium", "high"], "high", 65_536],
  [/\bgemini-?3-pro\b/, ["low", "high"], "high", 65_536],
  [/\bgemini-?3(?:\.[156])?-flash\b/, ["minimal", "low", "medium", "high"], undefined, 65_536],
  [/\bgemini-?2\.5-(?:pro|flash)\b/, ["low", "medium", "high"], undefined, 65_536],
  [/\bgemini-?2\.0-flash(?:-lite)?(?=$|[/:]|-001$)/, undefined, undefined, 8_192],

  [/\bgpt-?4\.1(?:-(?:mini|nano))?(?=$|[/:]|-\d{4})/, undefined, undefined, 32_768],
  // Only known newer GPT-4o snapshots support this output capacity.
  [/\bgpt-?4o(?:-mini)?(?=$|[/:]|-2024[.-](?:07|08|11)-)/, undefined, undefined, 16_384],

  // Mistral Large 4 always reasons. Small 4 only turns reasoning on or off, and
  // Mistral documents no default for it. Neither has a published output limit.
  [/\bmistral-large-4(?:\.0)?(?=$|[/:]|-\d{4})/, ["low", "medium", "high"], "high"],
  [MISTRAL_SMALL_4, ["none", "high"]],

  // Inkling 2 Small always reasons; Mini can turn reasoning off. No documented default or output limit.
  [/\binkling-2-small(?=$|[/:]|-\d{4})/, ["low", "medium", "high"]],
  [/\binkling-2-mini(?=$|[/:]|-\d{4})/, ["none", "low", "medium", "high"]],

  [/\bqwen-?3\.8(?:-|$)/, ["none", "low", "medium", "xhigh"], "xhigh"],
  [/\bdeepseek-?v4-(?:flash|pro)\b/, ["none", "low", "high", "max"], "high"],
];

function normalizedModelId(id: string): string {
  return id
    .toLowerCase()
    .replaceAll("_", "-")
    .replace(/-(\d+)-(\d{1,2})(?=-|$|:)/g, "-$1.$2");
}

function modelProfile(id: string): ModelProfile | undefined {
  if (modelType(id) !== "completer") return undefined;
  const normalized = normalizedModelId(id);
  return MODEL_PROFILES.find(([pattern]) => pattern.test(normalized));
}

// Chat families documented as text-only. Unknown models and deployment aliases
// are assumed to accept images; config's supportsVision decides for those.
const TEXT_ONLY_MODELS = /\bgpt-oss\b|\bo[13]-mini\b|\bdeepseek-(?:r1|v3)\b/;

/** Whether a chat model accepts image input; no model means no restriction yet. */
export function modelSupportsVision(model: Model | null | undefined): boolean {
  if (!model) return true;
  return model.supportsVision ?? !TEXT_ONLY_MODELS.test(normalizedModelId(model.id));
}

/** Whether a chat model has a profile here, as opposed to an opaque deployment alias. */
export function isKnownChatModel(id: string): boolean {
  return modelProfile(id) !== undefined;
}

/** Supported effort choices where known; unknown models use the backend default. */
export function supportedEfforts(id: string): ReasoningEffort[] | undefined {
  return modelProfile(id)?.[1]?.slice();
}

/** Documented baseline, independent of a per-chat effort override. */
export function defaultEffort(id: string): ReasoningEffort | undefined {
  return modelProfile(id)?.[2];
}

/** Output capacity from the shared model profile, independent of request budgets. */
export function modelMaxOutputTokens(id: string): number | undefined {
  return modelProfile(id)?.[3];
}

/** Default to 64k, with every explicit budget capped by the known model maximum. */
export function outputTokenAllowance(
  maxOutputTokens: number | undefined,
  requested?: number,
  defaultBudget = 64_000,
): number | undefined {
  for (const value of [maxOutputTokens, requested, defaultBudget]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new RangeError("Output token limits must be non-negative safe integers (0 uses the provider default).");
    }
  }
  if (requested === 0) return undefined;
  if (!maxOutputTokens) return requested;
  return Math.min(requested ?? defaultBudget, maxOutputTokens);
}

/** Resolve chat capabilities once, after applying deployment overrides. */
function withChatFallback(model: Model): Model {
  const supported = model.supportedEfforts ?? supportedEfforts(model.id);
  const baseline = model.effort ?? model.defaultEffort ?? defaultEffort(model.id);
  return {
    ...model,
    supportedEfforts: supported,
    defaultEffort: baseline && (!supported || supported.includes(baseline)) ? baseline : undefined,
    maxOutputTokens: model.maxOutputTokens ?? modelMaxOutputTokens(model.id),
  };
}

/** Lowest-cost reasoning effort known to be supported by a model. */
export function minimalEffort(model: string | Model): ReasoningEffort | undefined {
  const supported =
    typeof model === "string" ? supportedEfforts(model) : (model.supportedEfforts ?? supportedEfforts(model.id));
  if (!supported) return undefined;

  const ordered: ReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
  return ordered.find((effort) => supported.includes(effort));
}

/**
 * Operational compaction budget, not the model's advertised context window.
 * Keep room for output and recovery and avoid expensive long-input tiers.
 * Deployments with smaller windows should set compactThreshold explicitly;
 * config, including 0 to disable compaction, wins at the call site.
 */
export function compactThreshold(id: string): number {
  const lowerId = normalizedModelId(id);
  // Haiku 5.5 has 1M context, but its higher input-price tier starts above 100k.
  if (/\bhaiku-5\.5(?=$|[-/:])/.test(lowerId)) return 90_000;
  if (/\bgpt-?4o\b|\bgpt-?4-turbo\b|\bo1\b/.test(lowerId)) return 100_000;
  if (/\bo[34]\b|\bhaiku\b|\bclaude-?[123]\b/.test(lowerId)) return 176_000;
  if (/\b(opus|sonnet)-?4(?:\.[0-5])?(?=$|[-/:])/.test(lowerId)) return 176_000;
  if (/\bgemini\b/.test(lowerId)) return 200_000;
  // Mistral Small 4 has a 256k window, below the general budget.
  if (MISTRAL_SMALL_4.test(lowerId)) return 176_000;
  return 272_000;
}

export interface RendererCapabilities {
  qualities?: ImageQuality[];
  aspectRatios?: string[];
  resolutions?: RenderResolution[];
  backgrounds?: ImageBackground[];
  formats?: RenderFormat[];
  durations?: number[];
  complexities?: ImageComplexity[];
}

// A broad set of aspect ratios most image models can approximate; the backend
// snaps each request to the nearest the target model actually supports.
const GENERIC_ASPECTS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"];

/**
 * Best-guess image-generation capabilities for a renderer model id, the fallback
 * when config omits them (the renderer analogue of {@link supportedEfforts}).
 * Config always wins; an unknown id falls back to a permissive generic profile so
 * the Canvas pickers still work — the backend silently drops anything the target
 * model can't honor.
 */
export function rendererCapabilities(id: string): RendererCapabilities {
  const lowerId = id.toLowerCase();

  if (/gemini-omni-1[.-]2-flash/.test(lowerId)) {
    return {
      formats: ["mp4"],
      resolutions: ["360p", "720p", "1080p", "4K"],
      aspectRatios: ["16:9", "9:16"],
      durations: Array.from({ length: 13 }, (_, i) => i + 3),
    };
  }
  // Other video families use upstream defaults unless configuration supplies capabilities.
  if (/(?:gemini-omni|veo-|sora-|seedance-|hailuo-|wan-)/.test(lowerId)) return { formats: ["mp4"] };

  // Image 2.5 adds higher quality tiers, custom sizes, and transparent output
  // through the gateway for both Sunburst and Flare. Image 2.6 keeps those and
  // adds a complexity lever plus SVG and animated GIF generation.
  const sunburstFlare = /\bgpt-?image-?2[.-]([56])-(?:sunburst|flare)(?=$|[/:]|-\d{4})/.exec(lowerId);
  if (sunburstFlare) {
    return {
      qualities: ["low", "medium", "high", "xhigh", "max"],
      aspectRatios: GENERIC_ASPECTS,
      resolutions: ["1K", "2K", "4K"],
      backgrounds: ["opaque", "transparent"],
      ...(sunburstFlare[1] === "6" && {
        formats: ["svg", "gif"] satisfies ImageFormat[],
        complexities: ["low", "medium", "high"] satisfies ImageComplexity[],
      }),
    };
  }

  // GPT Image 2 has upstream transparent output in preview, but the gateway
  // does not forward it for that version.
  if (/\bgpt-?image-?2\b/.test(lowerId)) {
    return { qualities: ["low", "medium", "high"], aspectRatios: ["1:1", "3:2", "2:3", "16:9", "9:16"] };
  }
  if (/\bgpt-?image-?1\b/.test(lowerId)) {
    return {
      qualities: ["low", "medium", "high"],
      aspectRatios: ["1:1", "3:2", "2:3"],
      backgrounds: ["opaque", "transparent"],
    };
  }

  // ── Microsoft MAI Image 2.7 and 2.7 Flash ── a fixed set of aspect ratios and
  // transparent output; the image API they are served through has no quality or
  // resolution lever. Earlier MAI Image versions keep the generic profile.
  if (/\bmai-image-2[.-]7(?=$|[/:-])/.test(lowerId)) {
    return {
      aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
      backgrounds: ["opaque", "transparent"],
    };
  }

  // ── OpenAI DALL·E 3 ── standard/hd quality, three fixed sizes, no transparency.
  if (/dall-?e-?3/.test(lowerId)) {
    return { qualities: ["medium", "high"], aspectRatios: ["1:1", "16:9", "9:16"] };
  }

  // ── Google Gemini image ("nano-banana") ── no quality tiers; the size lever is
  // a 1K/2K/4K output resolution instead. Nano Banana 3 adds 8K, transparent
  // output and layered SVG.
  const nanoBanana3 = /nano-?banana-3(?=$|[/:-])/.test(lowerId);
  if (/gemini.*image|nano-?banana/.test(lowerId)) {
    const extendedAspects = nanoBanana3 || /nano-?banana-2[.-]1|gemini-?3[.-]1-flash-(?:lite-)?image/.test(lowerId);
    const resolutions: ImageResolution[] = nanoBanana3
      ? ["1K", "2K", "4K", "8K"]
      : /gemini-?3[.-]1-flash-image/.test(lowerId)
        ? ["512", "1K", "2K", "4K"]
        : /gemini-?3(?:[.-]1)?-(?:pro|flash)-image|nano-?banana-pro|nano-?banana-2[.-]1/.test(lowerId)
          ? ["1K", "2K", "4K"]
          : ["1K"];
    return {
      aspectRatios: [
        "1:1",
        "3:2",
        "2:3",
        "3:4",
        "4:3",
        "4:5",
        "5:4",
        "9:16",
        "16:9",
        "21:9",
        ...(extendedAspects ? ["1:4", "4:1", "1:8", "8:1"] : []),
      ],
      resolutions,
      ...(nanoBanana3 && {
        backgrounds: ["opaque", "transparent"] satisfies ImageBackground[],
        formats: ["svg"] satisfies ImageFormat[],
      }),
    };
  }

  // ── Google Imagen ── aspect only.
  if (lowerId.includes("imagen")) {
    return { aspectRatios: ["1:1", "3:4", "4:3", "9:16", "16:9"] };
  }

  // ── Black Forest Labs FLUX ── aspect only, no quality tiers or transparency.
  if (lowerId.includes("flux")) {
    return { aspectRatios: GENERIC_ASPECTS };
  }

  // Unknown renderer: permissive generic profile (quality + common aspects, no
  // background) so the pickers stay useful.
  return { qualities: ["low", "medium", "high"], aspectRatios: GENERIC_ASPECTS };
}

/**
 * Fill in heuristic renderer capabilities a model's config didn't specify. An
 * explicit config value (including `[]` to hide a picker) is kept, exactly like
 * `withChatFallback` does for chat capabilities.
 */
/** A renderer whose default output is a video. */
export function isVideoRenderer(model: Model | null | undefined): boolean {
  return model?.supportedFormats?.length === 1 && model.supportedFormats[0] === "mp4";
}

export function withRendererFallback(model: Model): Model {
  const caps = rendererCapabilities(model.id);
  return {
    ...model,
    supportedQualities: model.supportedQualities ?? caps.qualities,
    supportedAspectRatios: model.supportedAspectRatios ?? caps.aspectRatios,
    supportedResolutions: model.supportedResolutions ?? caps.resolutions,
    supportedBackgrounds: model.supportedBackgrounds ?? caps.backgrounds,
    supportedFormats: model.supportedFormats ?? caps.formats,
    supportedDurations: model.supportedDurations ?? caps.durations,
    supportedComplexities: model.supportedComplexities ?? caps.complexities,
  };
}

/**
 * A synthesizer that composes music from a prompt instead of reading text
 * aloud. Canvas offers these for songs; speech helpers never default to one.
 */
export function isSongModel(model: Model | null | undefined): boolean {
  return model?.supportedFormats?.length === 1 && model.supportedFormats[0] === "mp3";
}

/**
 * Mark Google Lyria as a music model unless config says otherwise. Lyria has
 * no length parameter: the lengths offered are asked for in the prompt. Lyria
 * 3.5's documentation gives "a couple of minutes" without an exact maximum;
 * Lyria 4 makes songs of about 45 seconds to 5 minutes. Other versions keep
 * their own default length.
 */
export function withSynthesizerFallback(model: Model): Model {
  const lowerId = model.id.toLowerCase();
  if (!/(?:^|[^a-z0-9])lyria(?:$|[^a-z0-9])/.test(lowerId)) return model;
  const lengths = /(?:^|[^a-z0-9])lyria-4(?:$|[^a-z0-9.])/.test(lowerId)
    ? [60, 120, 180, 240, 300]
    : /(?:^|[^a-z0-9])lyria-3[.-]5(?:$|[^a-z0-9])/.test(lowerId)
      ? [30, 60, 120, 180]
      : undefined;
  return {
    ...model,
    supportedFormats: model.supportedFormats ?? ["mp3"],
    supportedDurations: model.supportedDurations ?? lengths,
  };
}

// Endpoint cues, in precedence order. A live transcriber needs WebSocket, and a
// BGE reranker is not an embedder. Token boundaries avoid reading "clip" inside
// an unrelated deployment alias. Generic "audio" does not imply TTS: audio chat
// models also accept ordinary completion requests.
const MODEL_TYPE_CUES: [ModelType, RegExp][] = [
  // A standalone "live" token marks Live API models, including
  // gemini-3.8-live and gemini-3.8-live-extended-thinking.
  ["realtime", /(?:^|[^a-z0-9])(?:realtime|sonic|live|native-audio)(?:$|[^a-z0-9])/],
  ["reranker", /(?:^|[^a-z0-9])(?:rerank|reranker)(?:$|[^a-z0-9])/],
  ["embedder", /(?:^|[^a-z0-9])(?:embedding|embeddings|embed|bge|clip|gte|minilm)(?:$|[^a-z0-9])/],
  ["transcriber", /(?:^|[^a-z0-9])(?:stt|transcribe|whisper)(?:$|[^a-z0-9])/],
  ["synthesizer", /(?:^|[^a-z0-9])(?:tts|eleven|elevenlabs|lyria|mai-voice|stable-audio|speech)(?:$|[^a-z0-9])/],
  [
    "renderer",
    /(?:^|[^a-z0-9])(?:gemini-omni|veo|sora|seedance|hailuo|wan|image|imagen|flux|dall-e|stable-diffusion|midjourney|nano-banana)(?:$|[^a-z0-9])/,
  ],
];

function isModelType(value: unknown): value is ModelType {
  return value === "completer" || MODEL_TYPE_CUES.some(([type]) => type === value);
}

/** Best effort for APIs without type metadata; opaque aliases remain usable in chat. */
export function modelType(id: string): ModelType {
  const normalized = id.toLowerCase().replaceAll("_", "-");
  return MODEL_TYPE_CUES.find(([, pattern]) => pattern.test(normalized))?.[0] ?? "completer";
}

/** Optional gateway extensions to the standard /models record. */
export function modelFromAPI(model: {
  id: string;
  type?: unknown;
  name?: unknown;
  description?: unknown;
  max_output_tokens?: unknown;
}): Model {
  return {
    id: model.id,
    type: isModelType(model.type) ? model.type : modelType(model.id),
    name: typeof model.name === "string" && model.name.trim() ? model.name : modelName(model.id),
    ...(typeof model.description === "string" && { description: model.description }),
    ...(typeof model.max_output_tokens === "number" &&
      Number.isSafeInteger(model.max_output_tokens) &&
      model.max_output_tokens > 0 && { maxOutputTokens: model.max_output_tokens }),
  };
}

/** Config overrides API metadata before filtering, so opaque aliases can change endpoint type. */
export function configureModels(models: Model[], configured: Model[]): Model[] {
  const overrides = new Map(configured.map((model) => [model.id, model]));
  return models.map((model) => {
    const override = overrides.get(model.id);
    const resolved: Model = {
      ...model,
      ...override,
      name: override?.name || model.name,
      type: isModelType(override?.type) ? override.type : (model.type ?? modelType(model.id)),
    };
    if (resolved.type === "completer") return withChatFallback(resolved);
    if (resolved.type === "renderer") return withRendererFallback(resolved);
    if (resolved.type === "synthesizer") return withSynthesizerFallback(resolved);
    return resolved;
  });
}

export function modelName(id: string): string {
  const normalizedId = id
    // Provider-qualified ids use dots as namespace separators (for example,
    // `anthropic.claude-…`). Keep decimal version dots such as `4.6` intact.
    .replace(/([a-z])\.([a-z])/gi, "$1-$2")
    .replace(/-(\d+)-(\d+)(?=(?:-|$))/g, "-$1.$2");

  return normalizedId
    .split("-")
    .map((word) => {
      const lowerWord = word.toLowerCase();

      if (lowerWord === "o1" || lowerWord === "o3" || lowerWord === "o4") {
        return lowerWord;
      }

      if (lowerWord === "gpt") {
        return "GPT";
      }

      if (lowerWord === "mai") {
        return "MAI";
      }

      if (lowerWord === "glm") {
        return "GLM";
      }

      if (lowerWord === "aws") {
        return "AWS";
      }

      if (lowerWord === "github") {
        return "GitHub";
      }

      if (lowerWord === "openai") {
        return "OpenAI";
      }

      if (lowerWord === "deepseek") {
        return "DeepSeek";
      }

      if (lowerWord === "vl") {
        return "VL";
      }

      // Parameter counts and context sizes, such as 27B, 2.4T or A55B (active parameters).
      if (/^a?\d+(?:\.\d+)?[bmkt]$/.test(lowerWord)) {
        return lowerWord.toUpperCase();
      }

      // Qwen IDs glue the version to the family ("qwen3.8"); set it apart like the other names.
      if (/^qwen\d/.test(lowerWord)) {
        return `Qwen ${word.slice(4)}`;
      }

      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

const REGION_QUALIFIED_MODEL_ID =
  /^(?:[a-z]{2}|global)\.(?=(?:[a-z0-9-]+\.)?(?:claude|gpt|o[134]|gemini|imagen|dall-e|flux|llama|mistral|magistral|deepseek|glm|kimi|qwen|nemotron|nova|command|jamba|grok|phi|mai|fable)(?:[.-]|$))/i;
const CHAT_MODEL_VENDOR_PREFIX = /^(?:anthropic|openai)[./:-]+/i;

export function shortModelName(id: string): string {
  const unqualifiedId = id
    // Cross-region inference profiles prefix the real model id with a country
    // code (for example `eu.` or `ch.`) or `global.`. Only strip it when the
    // remainder starts with a known model family, avoiding clashes with real
    // two-letter namespaces.
    .replace(REGION_QUALIFIED_MODEL_ID, "")
    // The chat footer already has limited space and the family identifies these
    // models clearly enough. Keep full vendor names elsewhere, such as pickers.
    .replace(CHAT_MODEL_VENDOR_PREFIX, "")
    .replace(/-(\d{4}-\d{2}-\d{2}|\d{8})$/, "");

  return modelName(unqualifiedId);
}
