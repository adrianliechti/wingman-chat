import { inferContentTypeFromPath } from "@/shared/lib/fileTypes";
import {
  resolveSandboxFile,
  resolveSandboxPath,
  runtimeArtifactKey,
  SANDBOX_HOME,
  SANDBOX_TMP,
} from "@/shared/lib/sandbox";
import { CodeExecutionLimitError, validateArtifactFiles } from "./executionLimits";
import type { ArtifactFile, ArtifactFiles, CodeExecutionLimits } from "./interpreterProtocol";
import { mountFiles, storedFile } from "./runtimeFiles";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface VfsEntry {
  bytes: Uint8Array;
  contentType?: string;
  original?: ArtifactFile;
}

type Vfs = Map<string, VfsEntry>;

export function toBytes(data: unknown): Uint8Array {
  if (typeof data === "string") return encoder.encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new Error("write: data must be a string, Uint8Array, ArrayBuffer, or typed array");
}

/** The process shim, fetch, vfs and helpers use one cwd and one filesystem per run. */
export function createJavaScriptFiles(inputs: ArtifactFiles, limits: Required<CodeExecutionLimits>) {
  const vfs: Vfs = mountFiles(inputs, limits);
  let cwd = SANDBOX_HOME;
  const resolve = (path: string) => resolveSandboxFile(path, cwd);
  const chdir = (path: string) => {
    const next = resolveSandboxPath(path, cwd);
    if (next !== SANDBOX_HOME && next !== SANDBOX_TMP && ![...vfs.keys()].some((key) => key.startsWith(`${next}/`))) {
      throw new Error(`Directory not found: ${path}`);
    }
    cwd = next;
  };
  const readFile = (path: string) => {
    const key = resolve(path);
    const entry = vfs.get(key);
    if (!entry) throw new Error(`file not found: ${path}`);
    return { path: key, data: entry.bytes };
  };
  const checkOutput = (key: string): string => {
    for (const existing of vfs.keys()) {
      if (existing.startsWith(`${key}/`)) throw new Error(`Output path is a directory: ${key}`);
      if (key.startsWith(`${existing}/`)) throw new Error(`Output parent is a file: ${existing}`);
    }
    return key;
  };
  const writeFile = (key: string, data: unknown, contentType?: string): string => {
    checkOutput(key);
    const bytes = toBytes(data);
    if (!vfs.has(key) && vfs.size + 1 > limits.maxFiles) {
      throw new CodeExecutionLimitError(`Interpreter filesystem has more than ${limits.maxFiles} files`);
    }
    if (bytes.byteLength > limits.maxFileBytes) {
      throw new CodeExecutionLimitError(
        `${key} is ${bytes.byteLength} bytes; per-file limit is ${limits.maxFileBytes}`,
      );
    }
    const previousBytes = vfs.get(key)?.bytes.byteLength ?? 0;
    let totalBytes = bytes.byteLength - previousBytes;
    for (const entry of vfs.values()) totalBytes += entry.bytes.byteLength;
    if (totalBytes > limits.maxTotalFileBytes) {
      throw new CodeExecutionLimitError(
        `Interpreter filesystem is over the ${limits.maxTotalFileBytes}-byte total limit`,
      );
    }
    const ct = contentType ?? inferContentTypeFromPath(key) ?? (typeof data === "string" ? "text/plain" : undefined);
    vfs.set(key, { bytes, contentType: ct });
    return key;
  };
  const readBytes = (path: string): Uint8Array => readFile(path).data;
  const writeBytes = (path: string, data: unknown, contentType?: string): string =>
    writeFile(resolve(path), data, contentType);
  const api = {
    list: (): string[] => [...vfs.keys()].sort(),
    exists: (path: string): boolean => vfs.has(resolve(path)),
    readBytes,
    readText: (path: string): string => decoder.decode(readBytes(path)),
    read: (path: string): string => decoder.decode(readBytes(path)),
    readJSON: (path: string): unknown => JSON.parse(decoder.decode(readBytes(path))),
    write: (path: string, data: unknown, contentType?: string): string => writeBytes(path, data, contentType),
    writeBytes: (path: string, data: unknown, contentType?: string): string => writeBytes(path, data, contentType),
    writeText: (path: string, text: string, contentType?: string): string =>
      writeBytes(path, String(text), contentType ?? "text/plain"),
    writeJSON: (path: string, value: unknown): string =>
      writeBytes(path, JSON.stringify(value, null, 2), "application/json"),
    remove: (path: string): boolean => vfs.delete(resolve(path)),
  };

  return {
    cwd: () => cwd,
    chdir,
    vfs: api,
    lookup: (path: string) => vfs.get(resolve(path)),
    readFile,
    prepareOutput: (path: string) => checkOutput(resolve(path)),
    writeFile,
    snapshot() {
      const files: ArtifactFiles = {};
      for (const [path, entry] of vfs) {
        const key = runtimeArtifactKey(path);
        if (key) files[key] = entry.original ?? storedFile(path, entry.bytes, entry.contentType);
      }
      validateArtifactFiles(files, limits);
      return files;
    },
  };
}

export type JavaScriptFiles = ReturnType<typeof createJavaScriptFiles>;
