import mime from "mime";

// Parse a data URL to extract mimeType and base64 data
export function parseDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (match) {
    return { mimeType: match[1], data: match[2] };
  }
  return null;
}

/**
 * Serialize tool result content for API transmission.
 * Strips binary data (images, audio, files) and replaces with text descriptions
 * to avoid sending large base64 data URLs to the model which it cannot process.
 */
export function lookupContentType(ext: string): string | undefined {
  const normalizedExt = ext.startsWith(".") ? ext : `.${ext}`;
  return mime.getType(normalizedExt) ?? undefined;
}

export function readAsDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => {
      const base64String = reader.result as string;
      resolve(base64String);
    };

    reader.onerror = (error) => {
      reject(error);
    };

    reader.readAsDataURL(blob);
  });
}

export function encodeBase64(bytes: Uint8Array): string {
  // Native support avoids materializing a second copy as a binary string.
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof native === "function") return native.call(bytes);

  // Keep the argument count below browser limits for large payloads.
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(""));
}

/** Web Crypto and Blob accept ArrayBuffer-backed views but not SharedArrayBuffer views. */
export function arrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return new Uint8Array(bytes);
}

export function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  // Native path (Safari 18.2+, Edge/Chrome 140+) — skips the intermediate
  // binary string entirely.
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  if (typeof fromBase64 === "function") {
    return fromBase64(base64);
  }

  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function decodeDataURL(dataURL: string): Blob {
  const [header, base64] = dataURL.split(",");
  const mimeType = header.match(/:(.*?);/)?.[1] || "application/octet-stream";
  return new Blob([decodeBase64(base64)], { type: mimeType });
}

// Camera photos (JPEG, and HEIC/HEIF from iPhones), re-encoded as JPEG.
const PHOTO_TYPES = /^image\/(?:jpeg|jpg|pjpeg|heic|heif|heic-sequence|heif-sequence)$/i;

/**
 * Downscale an image to fit `maxWidth` × `maxHeight` and encode it as JPEG or
 * PNG, the two types every image model accepts: MAI Image rejects the rest,
 * and GPT Image takes only WebP besides. Photos become JPEG; other types
 * become PNG so transparency survives. The source's own type is never used:
 * Safari's canvas returns null for HEIC and AVIF, and keeps GIF and TIFF.
 */
export async function resizeImageBlob(blob: Blob, maxWidth: number, maxHeight: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.src = URL.createObjectURL(blob);

    img.onload = () => {
      URL.revokeObjectURL(img.src);

      let newWidth = img.width;
      let newHeight = img.height;

      if (newWidth > maxWidth) {
        newHeight = Math.round((maxWidth * newHeight) / newWidth);
        newWidth = maxWidth;
      }

      if (newHeight > maxHeight) {
        newWidth = Math.round((maxHeight * newWidth) / newHeight);
        newHeight = maxHeight;
      }

      const canvas = document.createElement("canvas");
      canvas.width = newWidth;
      canvas.height = newHeight;

      const ctx = canvas.getContext("2d");

      if (!ctx) {
        reject(new Error("Could not get canvas context"));
        return;
      }

      const outputType = PHOTO_TYPES.test(blob.type) ? "image/jpeg" : "image/png";
      if (outputType === "image/jpeg") {
        // JPEG has no alpha: a rare transparent HEIC gets white, not black.
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, newWidth, newHeight);
      }
      ctx.drawImage(img, 0, 0, newWidth, newHeight);

      canvas.toBlob(
        (resizedBlob) => {
          if (resizedBlob) {
            resolve(resizedBlob);
          } else {
            reject(new Error("Failed to create blob from canvas"));
          }
        },
        outputType,
        0.9,
      );
    };

    img.onerror = () => {
      URL.revokeObjectURL(img.src);
      reject(new Error("Failed to load image"));
    };
  });
}

/**
 * `blob` itself when it is JPEG or PNG; otherwise a JPEG or PNG copy at most
 * `maxEdge` on its longest side (see resizeImageBlob). An image this browser
 * cannot decode, such as HEIC outside Safari, is returned unchanged.
 */
export async function portableImageBlob(blob: Blob, maxEdge = 4096): Promise<Blob> {
  const type = blob.type.toLowerCase();
  if (type === "image/jpeg" || type === "image/png") return blob;
  return resizeImageBlob(blob, maxEdge, maxEdge).catch(() => blob);
}

const HEIC_TYPES = new Set(["image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence"]);

/**
 * An iPhone photo (HEIC or HEIF, as `type` says) as a JPEG of at most
 * `maxEdge` px, renamed to .jpg: no model reads HEIC, and Safari's canvas
 * fails beyond about 16.7 megapixels. Any other file, or a HEIC photo this
 * browser cannot decode (everywhere but Safari), is returned unchanged.
 */
export async function heicToJpeg(file: File, type: string, maxEdge = 4096): Promise<File> {
  if (!HEIC_TYPES.has(type.toLowerCase())) return file;
  try {
    const jpeg = await resizeImageBlob(new Blob([file], { type: "image/heic" }), maxEdge, maxEdge);
    const name = `${file.name.replace(/\.(?:heic|heif|hif)$/i, "") || "photo"}.jpg`;
    return new File([jpeg], name, { type: jpeg.type, lastModified: file.lastModified });
  } catch {
    return file;
  }
}

export function getFileName(path: string): string {
  return path.split("/").pop() || path;
}

/** Lowercase file extension without the leading dot, or "" if there is none. */
export function fileExtension(pathOrName: string): string {
  const name = getFileName(pathOrName);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";

  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return `${parseFloat((bytes / k ** i).toFixed(1))} ${sizes[i]}`;
}

export function getToolDisplayName(toolName: string): string {
  return toolName
    .split("_")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function downloadFromUrl(url: string, filename: string = ""): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = filename || filenameFromUrl(url);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

/** Everyday downloads follow the user's browser download settings. */
export async function downloadBlob(blob: Blob, filename: string): Promise<void> {
  const url = URL.createObjectURL(blob);
  downloadFromUrl(url, filename);
  // Revoking synchronously can truncate large downloads (corrupt ZIPs) because
  // the browser may still be reading the blob when click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function downloadMarkdownAsDocx(markdown: string, filename: string): Promise<void> {
  const { markdownToDocx } = await import("@/shared/lib/markdownToDocx");
  await downloadBlob(await markdownToDocx(markdown), filename);
}

// Internal to downloadFromUrl — derives a filename for data URLs. Not exported.
function filenameFromUrl(src: string): string {
  // If it's a data URL, extract the MIME type and derive a simple filename
  if (src.startsWith("data:")) {
    const mimeMatch = src.match(/^data:([^;]+)[;,]/);
    if (mimeMatch) {
      const mimeType = mimeMatch[1];
      const ext = mime.getExtension(mimeType);
      if (ext) {
        const base = mimeType.startsWith("image/") ? "image" : "file";
        const cleanExt = ext.startsWith(".") ? ext.slice(1) : ext;
        return `${base}.${cleanExt}`;
      }
    }
    // No recognized extension
    return "";
  }
  // For non-data URLs, don't attempt to infer; let the browser decide
  return "";
}
