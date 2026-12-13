import { convertFileToText, extractsDocumentText } from "@/shared/lib/convert";
import { dataUrlToBytes } from "@/shared/lib/fileContent";
import { artifactRevision } from "@/shared/types/artifact";
import type { File as ArtifactFile } from "@/shared/types/file";

interface DocumentReaderOptions {
  /** Whether a file name and content type name a document the converter reads. */
  accepts?: (name: string, contentType: string) => boolean;
  convert?: (file: globalThis.File, signal?: AbortSignal) => Promise<string>;
  /** Converted documents kept for paging through them. */
  cacheSize?: number;
}

/**
 * Reads stored PDF and Office artifacts as Markdown for artifacts_read, with
 * the converters attachments use. Paging through a document reads it once per
 * revision.
 */
export function createDocumentReader({
  accepts = extractsDocumentText,
  convert = (file, signal) => convertFileToText(file, { signal }),
  cacheSize = 8,
}: DocumentReaderOptions = {}) {
  const cache = new Map<string, Promise<string>>();
  return async (file: ArtifactFile, signal?: AbortSignal): Promise<string | undefined> => {
    const decoded = dataUrlToBytes(file.content);
    if (!decoded) return undefined;
    const name = file.path.slice(file.path.lastIndexOf("/") + 1);
    const type = file.contentType ?? decoded.mimeType;
    if (type.startsWith("image/") || !accepts(name, type)) return undefined;

    const key = `${await artifactRevision(file.content, file.contentType)}:${name.toLowerCase()}`;
    let text = cache.get(key);
    if (!text) {
      text = convert(new globalThis.File([decoded.bytes], name, { type }), signal);
      cache.set(key, text);
      // A failed or cancelled conversion is tried again on the next read.
      text.catch(() => cache.delete(key));
      if (cache.size > cacheSize) cache.delete(cache.keys().next().value!);
    } else {
      cache.delete(key);
      cache.set(key, text);
    }
    return text;
  };
}

export const readArtifactDocument = createDocumentReader();
