/**
 * Pyodide interpreter worker — runs all Python off the main thread so CPU-bound
 * code can't freeze the UI. Main-thread counterpart is `interpreter.ts`; the
 * llm/ocr/vision/render/synthesize/transcribe globals proxy back over RPC.
 */

import { type PyodideInterface, version as pyodideVersion } from "pyodide";
import type { PyProxy } from "pyodide/ffi";
import type { ImageRenderOptions } from "@/shared/lib/client";
import type { RasterizedPage } from "@/shared/lib/pdf";
import { resolveSandboxFile, workspacePath } from "@/shared/lib/sandbox";
import ASYNCIO_SHIM from "./asyncioShim.py?raw";
import DUCKDB_SCOPE from "./duckdbScope.py?raw";
import { BoundedOutput, DEFAULT_CODE_EXECUTION_LIMITS, resolveCodeExecutionLimits } from "./executionLimits";
import type {
  CodeExecutionRequest,
  CodeExecutionResult,
  ExecuteMessage,
  ExecuteReply,
  LlmCallOptions,
  RenderInput,
  WorkerToMainMessage,
} from "./interpreterProtocol";
import { NO_OUTPUT_MESSAGE } from "./interpreterProtocol";
import { callMainThread, describeError, scriptToolClient } from "./interpreterRpc";
import { formatPythonTraceback } from "./pythonTraceback";
import { loadPythonPackages } from "./pythonPackages";
import LLM_SHIM from "./llmShim.py?raw";
import OCR_SHIM from "./ocrShim.py?raw";
import PDF_RASTERIZE_SHIM from "./pdfRasterizeShim.py?raw";
import PYTHON_SCRIPTS from "./pythonScripts.py?raw";
import RENDER_SHIM from "./renderShim.py?raw";
import SQL_SHIM from "./sqlShim.py?raw";
import { mountFiles } from "./runtimeFiles";
import { clearStrayEntries, collectPythonFiles, loadPythonRuntime, resetPythonFiles, rootEntries } from "./pythonFiles";
import SYNTHESIZE_SHIM from "./synthesizeShim.py?raw";
import TOOLS_SHIM from "./toolsShim.py?raw";
import TRANSCRIBE_SHIM from "./transcribeShim.py?raw";
import TRANSLATE_SHIM from "./translateShim.py?raw";
import VISION_SHIM from "./visionShim.py?raw";

// Typed view of the worker global scope (project compiles against the DOM lib, not webworker).
const ctx = self as unknown as {
  postMessage(message: WorkerToMainMessage, transfer: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<ExecuteMessage>) => void): void;
};

const workerGlobal = self as unknown as Record<string, unknown>;
const nativeFetch =
  typeof workerGlobal.fetch === "function" ? (workerGlobal.fetch as typeof fetch).bind(self) : undefined;
const NETWORK_DISABLED = "Direct network access is disabled in the Python sandbox";
const blockedNetwork = () => {
  throw new TypeError(NETWORK_DISABLED);
};

/** Keep Pyodide's package loader online only while it reads same-origin bundled assets. */
async function withRuntimeFetch<T>(run: () => Promise<T>): Promise<T> {
  if (nativeFetch) workerGlobal.fetch = nativeFetch;
  try {
    return await run();
  } finally {
    lockDownUserNetwork();
  }
}

function lockDownUserNetwork(): void {
  workerGlobal.fetch = blockedNetwork;
  for (const name of [
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "importScripts",
    "WebTransport",
    "RTCPeerConnection",
    "Worker",
    "SharedWorker",
    "BroadcastChannel",
    "indexedDB",
    "caches",
  ]) {
    try {
      Object.defineProperty(workerGlobal, name, { configurable: true, value: blockedNetwork });
    } catch {
      try {
        workerGlobal[name] = blockedNetwork;
      } catch {
        // Best effort for non-writable worker globals.
      }
    }
  }
  try {
    const nav = (workerGlobal.navigator ?? {}) as Record<string, unknown>;
    for (const name of ["sendBeacon", "storage", "locks", "serviceWorker", "credentials"]) {
      try {
        Object.defineProperty(nav, name, { configurable: true, value: blockedNetwork });
      } catch {
        // navigator may expose non-configurable properties.
      }
    }
  } catch {
    // navigator may expose read-only properties.
  }
}

// This chunk is content-hashed, the bundle it loads is not — so the bundle path
// carries the version the glue was built against (see bundle-pyodide-packages.mjs).
// Sharing one path across versions let a cached older runtime pair with a freshly
// deployed glue: "Pyodide version does not match: '<js>' <==> '<wasm>'".
const PYODIDE_INDEX_URL = `${import.meta.env.BASE_URL.replace(/\/?$/, "/")}pyodide/${pyodideVersion}/`;

let pyodideReady: Promise<PyodideInterface> | null = null;

// `_wingman_rewrite_async` from asyncioShim.py rewrites blocking asyncio
// entrypoints (asyncio.run, ...) into top-level await; sync blocking would need
// JSPI, which Safari lacks. Cached as a callable proxy at load time.
let rewriteAsyncEntrypoints: ((code: string) => string) | null = null;

type PythonValue = string | number | bigint | boolean | null | undefined | PyProxy;
type PythonScope = {
  namespace: PyodideInterface["globals"];
  close(): void;
  destroy(): void;
};
let scriptSources: ((code: string, filename?: string) => { toJs(): string[]; destroy(): void }) | undefined;
let scriptScope: ((filename: string | undefined, argsJson: string) => PythonScope) | undefined;
let runScript:
  | ((
      code: string,
      namespace: PyodideInterface["globals"],
      filename?: string,
    ) => PromiseLike<PythonValue> & { destroy(): void })
  | undefined;

/**
 * Load everything the code needs from the offline lock in the bundle. The bundler
 * injects the bundled PyPI wheels into pyodide-lock.json alongside the built-ins,
 * so Pyodide's own lock-driven loader resolves them all by import name — no
 * micropip or dep bookkeeping. (sqlite3/ssl/lzma ship in the base interpreter.)
 */
async function ensurePackagesLoaded(pyodide: PyodideInterface, code: string, filename?: string): Promise<void> {
  const warn = (msg: string) => console.warn(`package load: ${msg}`);
  const discovered = scriptSources!(code, filename);
  let sources: string[];
  try {
    sources = discovered.toJs();
  } finally {
    discovered.destroy();
  }

  await withRuntimeFetch(() => loadPythonPackages(pyodide, sources, warn));
}

/** Python tracebacks without runtime frames; anything else keeps its JavaScript stack. */
function describeExecutionError(error: unknown): string {
  if (error instanceof Error && error.name === "PythonError") return formatPythonTraceback(error.message);
  return describeError(error);
}

async function runPythonCode(
  pyodide: PyodideInterface,
  code: string,
  globals: PyodideInterface["globals"],
  output: BoundedOutput,
  maxOutputBytes: number,
  filename?: string,
): Promise<string> {
  const collect = (text: string) => {
    output.append(`${text}\n`);
  };

  pyodide.setStdout({ batched: collect });
  pyodide.setStderr({ batched: collect });

  const pending = runScript!(code, globals, filename);
  let result: PythonValue;
  try {
    result = await pending;
    const captured = output.value();
    if (result !== undefined && result !== null && !captured.trim()) {
      const value = new BoundedOutput(maxOutputBytes);
      value.append(String(result));
      return value.value();
    }
    return captured.trim() || NO_OUTPUT_MESSAGE;
  } finally {
    pending.destroy();
    if (result instanceof pyodide.ffi.PyProxy) {
      result.destroy();
    }
  }
}

const USER_SHIMS = [
  LLM_SHIM,
  OCR_SHIM,
  VISION_SHIM,
  RENDER_SHIM,
  SYNTHESIZE_SHIM,
  TRANSCRIBE_SHIM,
  TRANSLATE_SHIM,
  PDF_RASTERIZE_SHIM,
  SQL_SHIM,
  TOOLS_SHIM,
];

async function installExecutionHelpers(
  pyodide: PyodideInterface,
  signal: AbortSignal,
  globals: PyodideInterface["globals"],
  port: MessagePort,
): Promise<void> {
  // Python tasks can retain their globals after runPythonAsync returns. Bind
  // bridges to this execution so delayed work cannot borrow the next run's
  // model, budget, or workspace through the reused worker's active RPC slot.
  const setBridge = <Args extends unknown[], Result>(name: string, fn: (...args: Args) => Result) => {
    globals.set(name, (...args: Args) => {
      signal.throwIfAborted();
      return fn(...args);
    });
  };
  setBridge("_wingman_llm", requestLlm);
  const tools = scriptToolClient(port, signal);
  setBridge("_wingman_list_tools", async () => JSON.stringify(await tools.list()));
  setBridge("_wingman_call_tool", async (name: string, args: string) =>
    JSON.stringify(await tools.call(name, JSON.parse(args))),
  );
  setBridge("_wingman_ocr", (path: string) => requestOcr(pyodide, path));
  setBridge("_wingman_vision", (path: string, prompt: string | null) => requestVision(pyodide, path, prompt));
  setBridge("_wingman_render", (prompt: string, output: string, inputsJson: string, optionsJson: string | null) =>
    requestRenderImage(pyodide, prompt, output, inputsJson, optionsJson),
  );
  setBridge("_wingman_synthesize", (text: string, output: string, voice: string | null) =>
    requestSynthesize(pyodide, text, output, voice),
  );
  setBridge("_wingman_transcribe", (path: string) => requestTranscribe(pyodide, path));
  setBridge("_wingman_translate_text", (lang: string, text: string) => requestTranslateText(lang, text));
  setBridge("_wingman_sql", (query: string, paramsJson: string | null) => requestSql(query, paramsJson));
  setBridge("_wingman_translate_file", (lang: string, output: string, input: string) =>
    requestTranslateFile(pyodide, lang, output, input),
  );
  setBridge("_wingman_rasterize_pdf", (path: string, optionsJson: string | null) =>
    requestRasterizePdf(pyodide, path, optionsJson),
  );
  for (const shim of USER_SHIMS) await pyodide.runPythonAsync(shim, { globals, filename: "<wingman-shim>" });
}

function loadPyodide(): Promise<PyodideInterface> {
  if (!pyodideReady) {
    pyodideReady = loadPythonRuntime(PYODIDE_INDEX_URL)
      .then(async (p) => {
        await p.runPythonAsync(ASYNCIO_SHIM, { filename: "<wingman-asyncio>" });
        rewriteAsyncEntrypoints = p.globals.get("_wingman_rewrite_async") as (code: string) => string;
        // Internal code runs under "<wingman-*" filenames so "<exec>" means user code only.
        p.runPython(PYTHON_SCRIPTS, { filename: "<wingman-scripts>" });
        scriptSources = p.globals.get("_wingman_script_sources") as typeof scriptSources;
        scriptScope = p.globals.get("_wingman_script_scope") as typeof scriptScope;
        runScript = p.globals.get("_wingman_run_script") as typeof runScript;
        lockDownUserNetwork();
        console.log("Pyodide loaded successfully");
        return p;
      })
      .catch((error) => {
        console.error("Failed to load Pyodide:", error);
        pyodideReady = null; // allow retry on next call
        throw error;
      });
  }
  return pyodideReady;
}

async function executeCode(
  request: CodeExecutionRequest,
  port: MessagePort,
  onStarted?: () => void,
): Promise<CodeExecutionResult> {
  let maxOutputBytes = DEFAULT_CODE_EXECUTION_LIMITS.maxOutputBytes;
  // Declared outside the try so a failed run still returns what it printed.
  let captured: BoundedOutput | undefined;

  try {
    const limits = resolveCodeExecutionLimits(request.limits);
    maxOutputBytes = limits.maxOutputBytes;
    captured = new BoundedOutput(maxOutputBytes);
    const mounted = mountFiles(request.files ?? {}, limits);
    const pyodide = await loadPyodide();

    let code = request.code.replace(/^\uFEFF/, "");
    if (rewriteAsyncEntrypoints) {
      try {
        code = rewriteAsyncEntrypoints(code);
      } catch (error) {
        // A rewrite failure must never block execution — run the original.
        console.error("asyncio entrypoint rewrite failed; running original code:", error);
      }
    }

    resetPythonFiles(pyodide, mounted);
    const filename = request.path ? workspacePath(request.path) : undefined;
    await ensurePackagesLoaded(pyodide, code, filename);

    const rootBefore = rootEntries(pyodide.FS);
    const executionController = new AbortController();
    activeRpcSignal = executionController.signal;
    let globals: PyodideInterface["globals"] | undefined;
    let scope: PythonScope | undefined;
    let closeDuckDb: ((() => void) & { destroy(): void }) | undefined;

    try {
      scope = scriptScope!(filename, JSON.stringify(request.args ?? []));
      globals = scope.namespace;
      // Attribute proxies are borrowed from scope; retain their owner until cleanup.
      await installExecutionHelpers(pyodide, executionController.signal, globals, port);
      if (pyodide.loadedPackages.duckdb) {
        closeDuckDb = pyodide.runPython(DUCKDB_SCOPE, { globals, filename: "<wingman-duckdb>" }) as typeof closeDuckDb;
      }
      onStarted?.();

      const output = await runPythonCode(pyodide, code, globals, captured, limits.maxOutputBytes, filename);

      // Flush database files and discard SQL state before capturing the run.
      closeDuckDb?.();
      return collectPythonFiles(pyodide, mounted, limits, rootBefore, output);
    } finally {
      executionController.abort();
      activeRpcSignal = undefined;
      try {
        closeDuckDb?.();
      } finally {
        try {
          scope?.close();
        } finally {
          closeDuckDb?.destroy();
          scope?.destroy();
          lockDownUserNetwork();
          // A failed run leaves nothing behind for the next one to adopt.
          clearStrayEntries(pyodide.FS, rootBefore);
        }
      }
    }
  } catch (error) {
    console.error("Code execution error:", error);
    const boundedError = new BoundedOutput(maxOutputBytes);
    boundedError.append(describeExecutionError(error));
    return {
      success: false,
      output: captured?.value().trim() ?? "",
      error: boundedError.value(),
    };
  }
}

// RPC to the main thread — each call ships its own reply port, so responses
// need no correlation or routing.

let activeRpcSignal: AbortSignal | undefined;
const callMain = <T>(build: (port: MessagePort) => WorkerToMainMessage): Promise<T> =>
  callMainThread<T>((message, transfer) => ctx.postMessage(message, transfer), build, activeRpcSignal);

/**
 * Bridge behind the Python `llm` helper (llmShim.py), resolved by the main thread.
 * Options arrive as a JSON string because Pyodide doesn't forward Python kwargs.
 */
function requestLlm(prompt: string, optionsJson?: string | null): Promise<string> {
  let options: LlmCallOptions | undefined;
  if (optionsJson) {
    try {
      options = JSON.parse(optionsJson) as LlmCallOptions;
    } catch {
      // Malformed options — proceed with defaults rather than failing the call.
    }
  }
  return callMain<string>((port) => ({ type: "llm-request", prompt, options, port }));
}

function readWorkerFile(pyodide: PyodideInterface, path: string, helper: string): RenderInput {
  const resolved = resolveSandboxFile(path, pyodide.FS.cwd());
  try {
    return { path: resolved, data: pyodide.FS.readFile(resolved) as Uint8Array };
  } catch {
    throw new Error(`${helper}: cannot read file: ${path}`);
  }
}

function prepareWorkerOutput(pyodide: PyodideInterface, path: string): string {
  const output = resolveSandboxFile(path, pyodide.FS.cwd());
  if (pyodide.FS.analyzePath(output).exists && pyodide.FS.isDir(pyodide.FS.stat(output).mode)) {
    throw new Error(`Output path is a directory: ${output}`);
  }
  const parent = output.slice(0, output.lastIndexOf("/"));
  try {
    pyodide.FS.mkdirTree(parent);
    if (pyodide.FS.isDir(pyodide.FS.stat(parent).mode)) return output;
  } catch {
    // A file earlier in the path can prevent the directory from being created.
  }
  throw new Error(`Cannot create the parent directory for output: ${output}`);
}

/** Bridge behind the Python `ocr` helper (ocrShim.py); reads file bytes from the FS, runs the backend extractor on the main thread. */
async function requestOcr(pyodide: PyodideInterface, path: string): Promise<string> {
  const file = readWorkerFile(pyodide, path, "ocr");
  return callMain<string>((port) => ({ type: "ocr-request", ...file, port }));
}

/** Bridge behind the Python `vision` helper (visionShim.py); reads image bytes from the FS, runs a vision model on the main thread. */
async function requestVision(pyodide: PyodideInterface, path: string, prompt: string | null): Promise<string> {
  const file = readWorkerFile(pyodide, path, "vision");
  return callMain<string>((port) => ({ type: "vision-request", ...file, prompt: prompt ?? undefined, port }));
}

/** Bridge behind the Python `render` helper (renderShim.py); reads inputs from the FS, writes the rendered image back to `output`. */
async function requestRenderImage(
  pyodide: PyodideInterface,
  prompt: string,
  output: string,
  inputsJson: string,
  optionsJson?: string | null,
): Promise<string> {
  const inputs = (JSON.parse(inputsJson) as string[]).map((path) => readWorkerFile(pyodide, path, "render"));
  const destination = prepareWorkerOutput(pyodide, output);

  let options: ImageRenderOptions | undefined;
  if (optionsJson) {
    try {
      options = JSON.parse(optionsJson) as ImageRenderOptions;
    } catch {
      // Malformed options — proceed with defaults rather than failing the call.
    }
  }

  const data = await callMain<Uint8Array>((port) => ({ type: "render-request", prompt, inputs, options, port }));
  pyodide.FS.writeFile(destination, data);
  return destination;
}

/** Bridge behind the Python `synthesize` helper (synthesizeShim.py); writes the backend's WAV audio back to `output`. */
async function requestSynthesize(
  pyodide: PyodideInterface,
  text: string,
  output: string,
  voice: string | null,
): Promise<string> {
  const destination = prepareWorkerOutput(pyodide, output);
  const data = await callMain<Uint8Array>((port) => ({
    type: "synthesize-request",
    text,
    voice: voice ?? undefined,
    port,
  }));
  pyodide.FS.writeFile(destination, data);
  return destination;
}

/** Bridge behind the Python `transcribe` helper (transcribeShim.py); reads audio bytes from the FS, runs backend speech-to-text. */
async function requestTranscribe(pyodide: PyodideInterface, path: string): Promise<string> {
  const file = readWorkerFile(pyodide, path, "transcribe");
  return callMain<string>((port) => ({ type: "transcribe-request", ...file, port }));
}

/** Bridge behind the Python `translate` helper (translateShim.py), resolved by the main thread. */
/** Bridge behind the Python `sql` helper (sqlShim.py); the result is JSON so Pyodide needs no proxy conversion. */
async function requestSql(query: string, paramsJson?: string | null): Promise<string> {
  let params: unknown[] | undefined;
  if (paramsJson) {
    try {
      const parsed: unknown = JSON.parse(paramsJson);
      if (Array.isArray(parsed)) params = parsed;
    } catch {
      // Malformed parameters — run without them rather than failing the call.
    }
  }
  const result = await callMain<unknown>((port) => ({ type: "duckdb-query-request", sql: query, params, port }));
  return JSON.stringify(result);
}

function requestTranslateText(lang: string, text: string): Promise<string> {
  return callMain<string>((port) => ({ type: "translate-text-request", lang, text, port }));
}

/** Bridge behind the Python `translate_file` helper (translateShim.py); reads input from the FS, writes the translated file back to `output`. */
async function requestTranslateFile(
  pyodide: PyodideInterface,
  lang: string,
  output: string,
  input: string,
): Promise<string> {
  const file = readWorkerFile(pyodide, input, "translate_file");
  const destination = prepareWorkerOutput(pyodide, output);
  const result = await callMain<Uint8Array>((port) => ({
    type: "translate-file-request",
    lang,
    ...file,
    port,
  }));
  pyodide.FS.writeFile(destination, result);
  return destination;
}

/**
 * Bridge behind the Python `rasterize_pdf` helper (pdfRasterizeShim.py); reads
 * the PDF from the FS, renders the requested pages to PNG on the main thread via
 * pdf.js, writes each `{stem}-{page}.png` back, and returns the paths as JSON.
 */
async function requestRasterizePdf(
  pyodide: PyodideInterface,
  path: string,
  optionsJson: string | null,
): Promise<string> {
  const file = readWorkerFile(pyodide, path, "rasterize_pdf");
  let pages: number[] | undefined;
  let scale: number | undefined;
  if (optionsJson) {
    try {
      const opts = JSON.parse(optionsJson) as { pages?: number[] | null; scale?: number };
      if (Array.isArray(opts.pages)) pages = opts.pages;
      if (typeof opts.scale === "number") scale = opts.scale;
    } catch {
      // Malformed options — render every page at the default scale.
    }
  }
  const rendered = await callMain<RasterizedPage[]>((port) => ({
    type: "pdf-rasterize-request",
    data: file.data,
    pages,
    scale,
    port,
  }));
  const stem = file.path.replace(/\.pdf$/i, "");
  const paths = rendered.map(({ page, data: png }) => {
    const output = prepareWorkerOutput(pyodide, `${stem}-${page}.png`);
    pyodide.FS.writeFile(output, png);
    return output;
  });
  return JSON.stringify(paths);
}

// Executions are serialized: the Pyodide FS and sync bookkeeping are shared
// state, so concurrent runs would interleave at await points. RPC replies arrive
// on their own ports and bypass the chain, unblocking the running execution.
let executionChain: Promise<void> = Promise.resolve();

ctx.addEventListener("message", (event) => {
  const { request, port } = event.data;
  executionChain = executionChain.then(async () => {
    const signalStarted = () => {
      try {
        port.postMessage({ type: "started" } satisfies ExecuteReply);
      } catch {
        // best-effort
      }
    };
    // executeCode never throws — errors come back as { success: false }.
    const result = await executeCode(request, port, signalStarted);
    try {
      port.postMessage({ type: "result", result } satisfies ExecuteReply);
    } catch (error) {
      // A non-cloneable result must not break the chain (every subsequent run
      // would hang) — report the failure on the same port instead.
      port.postMessage({
        type: "result",
        result: {
          success: false,
          output: "",
          error: `Failed to serialize execution result: ${error instanceof Error ? error.message : String(error)}`,
        },
      } satisfies ExecuteReply);
    }
    port.close();
  });
});
