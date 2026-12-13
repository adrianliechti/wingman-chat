import { bytesToDataUrl, dataUrlToBytes } from "@/shared/lib/fileContent";
import { inferContentTypeFromPath, isTextContentType } from "@/shared/lib/fileTypes";
import { runtimeArtifactKey, SANDBOX_TMP, workspacePath } from "@/shared/lib/sandbox";
import { BoundedOutput, CodeExecutionLimitError, validateArtifactFiles } from "./executionLimits";
import {
  NO_OUTPUT_MESSAGE,
  type ArtifactFile,
  type ArtifactFiles,
  type CodeExecutionLimits,
} from "./interpreterProtocol";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type Limits = Required<CodeExecutionLimits>;

/** First path segment: "docs" for /docs/a.md. */
export function rootName(path: string): string {
  return path.split("/", 2)[1] ?? "";
}

/** Ignore the runtime's own directories and temporary storage. */
export function isStrayRoot(name: string, before: ReadonlySet<string>): boolean {
  return name !== "" && name !== rootName(SANDBOX_TMP) && !before.has(name);
}

export function mountFiles(files: ArtifactFiles, limits: Limits) {
  validateArtifactFiles(files, limits, "Interpreter input filesystem");
  const mounted = new Map<string, { bytes: Uint8Array; original: ArtifactFile; contentType?: string }>();
  for (const [key, original] of Object.entries(files)) {
    const data = dataUrlToBytes(original.content);
    const bytes = data?.bytes ?? encoder.encode(original.content);
    mounted.set(workspacePath(key), { bytes, original, contentType: original.contentType ?? data?.mimeType });
  }
  return mounted;
}

export function storedFile(
  path: string,
  bytes: Uint8Array,
  contentType = inferContentTypeFromPath(path),
): ArtifactFile {
  if (isTextContentType(contentType)) {
    try {
      return { content: decoder.decode(bytes), contentType };
    } catch {
      // Preserve binary outputs even when the filename suggests UTF-8.
      contentType = "application/octet-stream";
    }
  }
  contentType ??= "application/octet-stream";
  return { content: bytesToDataUrl(bytes, contentType), contentType };
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Collect regular files from a native filesystem without trusting timestamps or following links. */
export function createSnapshot(mounted: ReturnType<typeof mountFiles>, limits: Limits) {
  const files: ArtifactFiles = {};
  let firstRecovered: string | undefined;
  let count = 0;
  let totalBytes = 0;

  function add(path: string, size: number, read: () => Uint8Array) {
    const key = runtimeArtifactKey(path);
    if (!key) return;
    if (++count > limits.maxFiles) {
      throw new CodeExecutionLimitError(`Interpreter filesystem has more than ${limits.maxFiles} files`);
    }
    if (size > limits.maxFileBytes) {
      throw new CodeExecutionLimitError(`${path} is over the ${limits.maxFileBytes}-byte per-file limit`);
    }
    totalBytes += size;
    if (totalBytes > limits.maxTotalFileBytes) {
      throw new CodeExecutionLimitError(
        `Interpreter filesystem is over the ${limits.maxTotalFileBytes}-byte total limit`,
      );
    }

    const bytes = read();
    const input = mounted.get(path);
    // copy2(), utime() and renames can all leave changed bytes with an old mtime.
    files[key] = input && equalBytes(input.bytes, bytes) ? input.original : storedFile(path, bytes, input?.contentType);
  }

  // Older scripts sometimes create /out.txt instead of /home/user/out.txt.
  // Recover new outputs only, after collecting the real mount. Never guess
  // which write should win or replace a file that the script tried to append to.
  function recover(path: string, size: number, read: () => Uint8Array) {
    const target = workspacePath(path);
    if (mounted.has(target) || path in files || runtimeArtifactKey(target) !== path) {
      throw new Error(`Conflicting write outside the workspace at ${path}. Use ${target} and run again.`);
    }
    add(target, size, read);
    firstRecovered ??= target;
  }

  return {
    add,
    recover,
    finish(output: string) {
      validateArtifactFiles(files, limits);
      if (firstRecovered) {
        const message = new BoundedOutput(limits.maxOutputBytes);
        if (output && output !== NO_OUTPUT_MESSAGE) message.append(output + "\n");
        message.append(
          `Recovered output written outside the workspace. Use workspace paths such as ${firstRecovered} for subsequent runs.`,
        );
        output = message.value();
      }
      return { success: true, output, files };
    },
  };
}
