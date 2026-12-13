import { getConfig } from "@/shared/config";
import { mediaFromDataUrl } from "@/shared/lib/messages";
import { bytesToDataUrl } from "@/shared/lib/fileContent";
import { inferContentTypeFromPath } from "@/shared/lib/fileTypes";
import { getFileName } from "@/shared/lib/utils";
import { resolveVisionModel } from "@/shared/lib/modelSelection";
import { completeIsolated, getModel } from "./llmCommand";
import type { BridgeRequestOptions } from "./workerHost";

const DEFAULT_PROMPT =
  "Transcribe all text in this image verbatim, preserving the layout where possible. " +
  "If the image contains no text, describe its content in detail instead.";

export async function runVision(
  bytes: Uint8Array,
  path: string,
  prompt?: string,
  requestOptions: BridgeRequestOptions = {},
): Promise<string> {
  const config = getConfig();
  if (bytes.length === 0) {
    throw new Error(`vision: file is empty: ${path}`);
  }

  const name = getFileName(path);
  const type = inferContentTypeFromPath(name);
  if (!type?.startsWith("image/")) {
    throw new Error(`vision: not an image: ${name} — use a known image extension like .png or .jpg`);
  }
  if (config.vision.files.length > 0 && !config.vision.files.includes(type)) {
    throw new Error(`vision: unsupported image type ${type} — supported: ${config.vision.files.join(", ")}`);
  }

  // Configured vision model, or the chat's model when it can see images.
  const model = await resolveVisionModel([requestOptions.context?.model, getModel()]).catch((error: Error) => {
    throw new Error(`vision: ${error.message}`);
  });
  const text = await completeIsolated(
    model,
    [
      mediaFromDataUrl(bytesToDataUrl(bytes, type), name, "image"),
      { type: "text", content: prompt?.trim() || DEFAULT_PROMPT },
    ],
    {},
    requestOptions,
  );
  console.debug(`vision: ${path} (${type}, ${bytes.length} bytes) → ${text.length} chars`);
  return text;
}
