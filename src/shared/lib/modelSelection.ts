import { getConfig } from "@/shared/config";
import { fetchModelCatalog, getModelCatalogSnapshot } from "@/shared/lib/modelCatalog";
import { findModel, isSongModel, isVideoRenderer, modelSupportsVision } from "@/shared/lib/models";
import type { Model, ModelType } from "@/shared/types/chat";

/** What a helper service needs a model for; each role is available when the catalog has a model for it. */
export type ModelRole = "image" | "speech" | "transcription" | "voice";

const ROLES: Record<ModelRole, { type: ModelType; label: string; fits: (model: Model) => boolean }> = {
  image: { type: "renderer", label: "image", fits: (model) => !isVideoRenderer(model) },
  // Music models are synthesizers that would sing a message instead of reading it.
  speech: { type: "synthesizer", label: "speech", fits: (model) => !isSongModel(model) },
  transcription: { type: "transcriber", label: "transcription", fits: () => true },
  voice: { type: "realtime", label: "voice", fits: isConversational },
};

// Live transcribers (gpt-live-transcribe, gemini-transcribe-live-1) and live
// translators (gpt-realtime-translate) are typed "realtime" but cannot hold a
// voice conversation.
function isConversational(model: Model): boolean {
  return !/transcri|translat/i.test(model.id);
}

/** The deployment's default for a role, from config; optional. */
export function configuredModel(role: ModelRole): string | undefined {
  const config = getConfig();
  const configured = {
    image: config.renderer.model,
    speech: config.tts.model,
    transcription: config.stt.model,
    voice: config.voice.model,
  }[role];
  return configured?.trim() || undefined;
}

/**
 * The one selection rule for helper services: the configured model when the
 * catalog lists it with the role's type, otherwise the first fitting model. A
 * configured model the catalog lacks is not replaced by another one: the role
 * is unavailable, like a role without any model. A configured model of another
 * kind, such as a video renderer as Canvas's default, leaves the role to the
 * first fitting model.
 */
export function selectModel(
  models: readonly Model[],
  role: ModelRole,
  configured: string | undefined = configuredModel(role),
): Model | undefined {
  const { type, fits } = ROLES[role];
  if (configured) {
    const model = findModel(models, configured);
    if (model?.type !== type) return undefined;
    if (fits(model)) return model;
  }
  return models.find((model) => model.type === type && fits(model));
}

/** Canvas creates images, videos and songs: it needs at least one model for them. */
export function hasCreativeModels(models: readonly Model[]): boolean {
  return models.some((model) => model.type === "renderer" || isSongModel(model));
}

/**
 * A model that can look at images, for the vision helper: the configured one,
 * else the first of `preferred` (the chat's models) that accepts images, else
 * the first such chat model in the catalog.
 */
export async function resolveVisionModel(preferred: readonly (string | null | undefined)[]): Promise<string> {
  const config = getConfig();
  if (config.vision.model) return config.vision.model;
  const models = await fetchModelCatalog(config).catch(() => getModelCatalogSnapshot(config) ?? []);
  const candidates = preferred.filter((id): id is string => !!id);
  const chosen =
    candidates.find((id) => modelSupportsVision(findModel(models, id) ?? { id, name: id })) ??
    models.find((model) => (model.type ?? "completer") === "completer" && !model.hidden && modelSupportsVision(model))
      ?.id;
  if (!chosen) throw new Error("No model that accepts images is available.");
  return chosen;
}

/**
 * `selectModel` against the shared catalog, for calls made outside React.
 * When the catalog cannot be loaded, the last successful list decides; without
 * one, a configured model is tried as is. Throws when the role has no model.
 */
export async function resolveModel(role: ModelRole): Promise<string> {
  const config = getConfig();
  const configured = configuredModel(role);
  let models: readonly Model[] | null;
  try {
    models = await fetchModelCatalog(config);
  } catch (error) {
    console.warn(`Failed to list models for ${ROLES[role].label}:`, error);
    models = getModelCatalogSnapshot(config);
    if (!models && configured) return configured;
  }
  const model = models && selectModel(models, role, configured);
  if (model) return model.id;
  const { label } = ROLES[role];
  throw new Error(
    configured ? `The configured ${label} model "${configured}" is not available.` : `No ${label} model is available.`,
  );
}
