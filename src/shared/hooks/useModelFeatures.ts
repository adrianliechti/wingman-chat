import { useMemo } from "react";
import { useModelCatalog } from "@/shared/hooks/useModelCatalog";
import { hasCreativeModels, selectModel } from "@/shared/lib/modelSelection";
import type { Model } from "@/shared/types/chat";

export interface ModelFeatures {
  /** Image generation in chat and the render helper. */
  image?: Model;
  /** Read-aloud and the synthesize helper. */
  speech?: Model;
  /** Dictation, file transcription and the transcribe helper. */
  transcription?: Model;
  /** Voice conversations. */
  voice?: Model;
  /** The Canvas page: images, videos or songs. */
  canvas: boolean;
}

/**
 * Which model-backed features the live catalog supports. Nothing is available
 * before the first catalog load; a failed refresh keeps the last list.
 */
export function useModelFeatures(): ModelFeatures {
  const models = useModelCatalog();
  return useMemo(
    () => ({
      image: selectModel(models, "image"),
      speech: selectModel(models, "speech"),
      transcription: selectModel(models, "transcription"),
      voice: selectModel(models, "voice"),
      canvas: hasCreativeModels(models),
    }),
    [models],
  );
}
