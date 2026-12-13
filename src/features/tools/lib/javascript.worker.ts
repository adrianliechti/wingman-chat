/**
 * JavaScript interpreter worker: runs LLM-authored JS off the main thread,
 * isolated from the app's DOM/origin globals. Main-thread counterpart is
 * `javascript.ts`; shared lifecycle in `workerHost.ts`; protocol in
 * `interpreterProtocol.ts`.
 */

import type { ImageRenderOptions } from "@/shared/lib/client";
import type { RasterizedPage } from "@/shared/lib/pdf";
import { SANDBOX_HOME, workspacePath } from "@/shared/lib/sandbox";
import { createJavaScriptFiles, toBytes, type JavaScriptFiles } from "./javascriptFiles";
import { BoundedOutput, resolveCodeExecutionLimits } from "./executionLimits";
import type {
  CodeExecutionRequest,
  CodeExecutionResult,
  ExecuteMessage,
  ExecuteReply,
  LlmCallOptions,
  WorkerToMainMessage,
} from "./interpreterProtocol";
import { NO_OUTPUT_MESSAGE } from "./interpreterProtocol";
import { callMainThread, describeError, scriptToolClient } from "./interpreterRpc";

// Typed view of the worker global scope (project compiles against the DOM lib,
// not the webworker lib).
const ctx = self as unknown as {
  postMessage(message: WorkerToMainMessage, transfer: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<ExecuteMessage>) => void): void;
};

const NETWORK_DISABLED = "Network access is disabled in the JavaScript sandbox";

const decoder = new TextDecoder();
let currentStdout: ((text: string) => void) | null = null;

const workerGlobal = self as unknown as Record<string, unknown>;
const nativeFetch =
  typeof workerGlobal.fetch === "function" ? (workerGlobal.fetch as typeof fetch).bind(self) : undefined;

function patchNetwork(files: JavaScriptFiles): void {
  const g = workerGlobal;

  const isRemote = (url: string) => /^(https?|wss?|ftp|ftps|ws|file):/i.test(url) || url.startsWith("//");
  const isLocalScheme = (url: string) => /^(blob|data):/i.test(url);

  const sandboxFetch = async (input: unknown, init?: unknown): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : typeof (input as { url?: string })?.url === "string"
            ? (input as { url: string }).url
            : String(input);

    if (isRemote(url)) throw new TypeError(NETWORK_DISABLED);
    // data:/blob: URLs never hit the network — serve them with the native fetch.
    if (isLocalScheme(url) && nativeFetch) return nativeFetch(url, init as RequestInit);

    let entry;
    try {
      entry = files.lookup(url);
    } catch {
      // Invalid local paths are missing resources.
    }
    if (!entry) {
      return new Response(null, { status: 404, statusText: "Not Found" });
    }
    return new Response(entry.bytes as BufferSource, {
      status: 200,
      headers: { "Content-Type": entry.contentType ?? "application/octet-stream" },
    });
  };

  const blocked = () => {
    throw new TypeError(NETWORK_DISABLED);
  };

  try {
    g.fetch = sandboxFetch;
  } catch {
    // Some engines mark `fetch` non-writable on the global — best effort.
  }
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
      Object.defineProperty(g, name, { configurable: true, value: blocked });
    } catch {
      try {
        g[name] = blocked;
      } catch {
        // Non-writable global — leave it; the worker still can't reach the page.
      }
    }
  }
  try {
    const nav = (g.navigator ?? {}) as Record<string, unknown>;
    for (const name of ["sendBeacon", "storage", "locks", "serviceWorker", "credentials"]) {
      try {
        Object.defineProperty(nav, name, { configurable: true, value: blocked });
      } catch {
        // navigator may expose non-configurable properties.
      }
    }
  } catch {
    // navigator may expose read-only properties — ignore.
  }
}

const callMain = <T>(build: (port: MessagePort) => WorkerToMainMessage): Promise<T> =>
  callMainThread<T>((message, transfer) => ctx.postMessage(message, transfer), build);

/** Behind the `llm(prompt, options?)` helper; resolved by the main thread. */
function llm(prompt: string, options?: LlmCallOptions): Promise<string> {
  return callMain<string>((port) => ({ type: "llm-request", prompt, options, port }));
}

/** Behind the `sql(query, params?)` helper: DuckDB over the run's workspace, on the main thread. */
function sql(query: string, params?: unknown[]): Promise<unknown> {
  return callMain<unknown>((port) => ({ type: "duckdb-query-request", sql: query, params, port }));
}

/**
 * File-backed AI helpers (mirroring the Python globals): inputs read from the
 * VFS, outputs written back, proxied to the main thread. Built per-run so they
 * bind to that run's VFS.
 */
function buildBridges({ readFile, prepareOutput, writeFile }: JavaScriptFiles) {
  return {
    ocr: (path: string): Promise<string> =>
      callMain<string>((port) => ({ type: "ocr-request", ...readFile(path), port })),
    vision: (path: string, prompt?: string): Promise<string> =>
      callMain<string>((port) => ({ type: "vision-request", ...readFile(path), prompt, port })),
    transcribe: (path: string): Promise<string> =>
      callMain<string>((port) => ({ type: "transcribe-request", ...readFile(path), port })),
    // Arg order mirrors the Python helpers: translate(text, lang) and
    // translateFile(input, lang, output).
    translate: (text: string, lang: string): Promise<string> =>
      callMain<string>((port) => ({ type: "translate-text-request", lang, text, port })),
    translateFile: async (input: string, lang: string, output: string): Promise<string> => {
      const file = readFile(input);
      const destination = prepareOutput(output);
      const data = await callMain<Uint8Array>((port) => ({
        type: "translate-file-request",
        lang,
        ...file,
        port,
      }));
      return writeFile(destination, data);
    },
    synthesize: async (text: string, output: string, voice?: string): Promise<string> => {
      const destination = prepareOutput(output);
      const data = await callMain<Uint8Array>((port) => ({ type: "synthesize-request", text, voice, port }));
      return writeFile(destination, data);
    },
    render: async (
      prompt: string,
      output: string,
      inputs?: string | string[] | null,
      options?: ImageRenderOptions,
    ): Promise<string> => {
      const renderInputs = (typeof inputs === "string" ? [inputs] : (inputs ?? [])).map(readFile);
      const destination = prepareOutput(output);
      const data = await callMain<Uint8Array>((port) => ({
        type: "render-request",
        prompt,
        inputs: renderInputs,
        options,
        port,
      }));
      return writeFile(destination, data);
    },
    // Render PDF pages to PNG via pdf.js on the main thread; returns the written
    // paths. The runtime has no in-process rasterizer, so this is the only path
    // from a PDF page to pixels.
    rasterizePdf: async (path: string, options?: { scale?: number; pages?: number[] }): Promise<string[]> => {
      const file = readFile(path);
      const rendered = await callMain<RasterizedPage[]>((port) => ({
        type: "pdf-rasterize-request",
        data: file.data,
        pages: options?.pages,
        scale: options?.scale,
        port,
      }));
      const stem = file.path.replace(/\.pdf$/i, "");
      return rendered.map(({ page, data }) => writeFile(`${stem}-${page}.png`, data));
    },
  };
}

/** Rasterize an SVG string to PNG bytes on the main thread — workers cannot
 * decode SVG (WebKit and Firefox reject SVG blobs in createImageBitmap). */
function svgToPng(svg: string, options?: { width?: number; height?: number }): Promise<Uint8Array> {
  return callMain<Uint8Array>((port) => ({
    type: "svg-rasterize-request",
    svg,
    width: options?.width,
    height: options?.height,
    port,
  }));
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function") return value.toString();
  if (typeof value === "symbol") return value.toString();
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
  if (typeof value === "object") {
    try {
      // JSON.stringify only returns undefined here for the rare object whose
      // toJSON() yields undefined; fall back to the object tag in that case.
      return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}n` : v), 2) ?? "[object Object]";
    } catch {
      // Circular references throw — use the explicit object tag as a last resort.
      return Object.prototype.toString.call(value);
    }
  }
  // Everything else (string/null/undefined/bigint/function/symbol/object) is
  // handled above; only number and boolean reach here.
  return String(value as number | boolean);
}

function makeConsole(append: (line: string) => void) {
  const write = (args: unknown[]) => append(args.map((a) => formatValue(a)).join(" "));
  return {
    log: (...args: unknown[]) => write(args),
    info: (...args: unknown[]) => write(args),
    debug: (...args: unknown[]) => write(args),
    warn: (...args: unknown[]) => write(args),
    error: (...args: unknown[]) => write(args),
    table: (data: unknown) => append(formatValue(data)),
    dir: (data: unknown) => append(formatValue(data)),
    trace: (...args: unknown[]) => write(args),
    assert: (cond: unknown, ...args: unknown[]) => {
      if (!cond) append(`Assertion failed${args.length ? `: ${args.map((a) => formatValue(a)).join(" ")}` : ""}`);
    },
    group: (...args: unknown[]) => write(args),
    groupEnd: () => {},
  };
}

// LLM-authored JS reaches for Node globals a Worker lacks. Added on `globalThis`
// (not as function params) so user code can still `const Buffer = …` without a
// duplicate-declaration error, and `process`/`Buffer` only when referenced so
// the bundled libraries' environment detection stays untouched otherwise.

// CommonJS `require` isn't supported (no npm in the sandbox). Provide it anyway
// so the failure is a clear, actionable message instead of a bare ReferenceError.
function sandboxRequire(name: unknown): never {
  throw new Error(
    `require(${JSON.stringify(name)}) is not available — the sandbox has no npm or CommonJS. ` +
      "Use the provided globals (vfs, llm, sql, arrow, Buffer, mediabunny, echarts, echartsSource, threeSource, lucideSource, jsPDF) and browser APIs.",
  );
}

function makeProcessStub(files: JavaScriptFiles, filename: string, args: string[] = []) {
  const write = (chunk: unknown): boolean => {
    currentStdout?.(typeof chunk === "string" ? chunk : decoder.decode(toBytes(chunk)));
    return true;
  };
  const noop = () => {};
  return {
    browser: true,
    env: { HOME: SANDBOX_HOME, PWD: SANDBOX_HOME },
    argv: ["node", filename, ...args],
    platform: "browser",
    arch: "wasm32",
    pid: 1,
    title: "wingman-sandbox",
    version: "",
    versions: {} as Record<string, string>,
    cwd: files.cwd,
    chdir: files.chdir,
    exit: noop,
    nextTick: (cb: (...a: unknown[]) => void, ...args: unknown[]) => queueMicrotask(() => cb(...args)),
    stdout: { write, isTTY: false },
    stderr: { write, isTTY: false },
    on: noop,
    once: noop,
    off: noop,
    emit: () => false,
  };
}

async function ensureRuntimeCompat(request: CodeExecutionRequest, files: JavaScriptFiles): Promise<void> {
  const { code } = request;
  const g = globalThis as Record<string, unknown>;
  const filename = workspacePath(request.path ?? "/sandbox.js");
  g.__filename = filename;
  g.__dirname = filename.slice(0, filename.lastIndexOf("/")) || "/";
  // echarts and Node snippets read the Node-only `global` when `window` is
  // absent; a Worker has neither, so point it at globalThis.
  g.global ??= globalThis;
  g.setImmediate ??= (cb: (...a: unknown[]) => void, ...args: unknown[]) => setTimeout(cb, 0, ...args);
  // Fresh `process` each run so `process.env` writes don't leak between runs.
  if (/\bprocess\b/.test(code)) g.process = makeProcessStub(files, filename, request.args);
  if (/\bBuffer\b/.test(code) && !g.Buffer) {
    try {
      g.Buffer = (await import("buffer")).Buffer;
    } catch (error) {
      console.error("Failed to load Buffer polyfill:", error);
    }
  }
}

// `new AsyncFunction(...)` lets user code use top-level await and `return` a
// value; the parameter helpers stay lexically scoped to it.
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

// Bundled libraries injected as globals only when the code references them, so a
// run that doesn't use one pays neither download nor parse cost. `name` is both
// the global handed to user code and the token matched against the source.
const LAZY_GLOBALS: { name: string; test: RegExp; load: () => Promise<unknown> }[] = [
  { name: "arrow", test: /\barrow\b/, load: () => import("apache-arrow") },
  { name: "mediabunny", test: /\bmediabunny\b/, load: () => import("mediabunny") },
  // echarts reads the Node-only `global` when `window` is absent;
  // `ensureRuntimeCompat` defines it before any library loads.
  { name: "echarts", test: /\becharts\b/, load: () => import("echarts") },
  {
    name: "echartsSource",
    test: /\bechartsSource\b/,
    load: async () => (await import("echarts/dist/echarts.min.js?raw")).default,
  },
  {
    name: "threeSource",
    test: /\bthreeSource\b/,
    load: async () => (await import("virtual:artifact-library-source/three")).default,
  },
  {
    name: "lucideSource",
    test: /\blucideSource\b/,
    load: async () => (await import("virtual:artifact-library-source/lucide")).default,
  },
  { name: "jsPDF", test: /\bjsPDF\b/, load: async () => (await import("jspdf")).jsPDF },
];

async function executeJs(
  request: CodeExecutionRequest,
  port: MessagePort,
  onStarted?: () => void,
): Promise<CodeExecutionResult> {
  // Function bodies do not accept a file's hashbang. Keep its newline so error
  // locations still match the script selected by execute_script.
  const code = request.code.replace(/^\uFEFF?#![^\r\n]*/, "");

  // `import()` invokes the browser module loader directly and would bypass the
  // fetch shim. Libraries supported by this runtime are injected explicitly.
  if (/\bimport\s*\(/.test(code)) {
    return { success: false, output: "", error: "Dynamic import is disabled in the JavaScript sandbox" };
  }

  const limits = resolveCodeExecutionLimits(request.limits);
  const output = new BoundedOutput(limits.maxOutputBytes);
  try {
    const files = createJavaScriptFiles(request.files ?? {}, limits);
    patchNetwork(files);

    currentStdout = (text) => {
      output.append(text);
    };
    const sandboxConsole = makeConsole((line) => {
      output.append(`${line}\n`);
    });

    // Bind helpers on the worker global so scripts can shadow them with local declarations.
    const g = globalThis as Record<string, unknown>;
    const bridges: Record<string, unknown> = { llm, sql, tools: scriptToolClient(port), ...buildBridges(files) };
    Object.assign(g, bridges);

    await ensureRuntimeCompat(request, files);

    const lazyValues = await Promise.all(
      LAZY_GLOBALS.map(async (lib) => {
        if (!lib.test.test(code)) return undefined;
        try {
          return await lib.load();
        } catch (error) {
          console.error(`Failed to load ${lib.name}:`, error);
          return undefined;
        }
      }),
    );

    // `console` must be a parameter to shadow the worker console for capture
    // without globally replacing it. Keep aligned with the argument list below.
    const paramNames = ["vfs", "console", "svgToPng", "require", ...LAZY_GLOBALS.map((lib) => lib.name)];
    const fn = new AsyncFunction(...paramNames, code);

    onStarted?.();

    const value = await fn(files.vfs, sandboxConsole, svgToPng, sandboxRequire, ...lazyValues);

    const trimmed = output.value().trim();
    const returned = new BoundedOutput(limits.maxOutputBytes);
    if (value !== undefined && value !== null) returned.append(formatValue(value));
    const resolvedOutput = trimmed || returned.value() || NO_OUTPUT_MESSAGE;

    const resultFiles = files.snapshot();
    return { success: true, output: resolvedOutput, files: resultFiles };
  } catch (error) {
    const boundedError = new BoundedOutput(limits.maxOutputBytes);
    boundedError.append(describeError(error));
    return {
      success: false,
      output: output.value().trim(),
      error: boundedError.value(),
    };
  } finally {
    // The host disposes this worker after the reply, so no user-observable
    // state can cross an execution boundary.
    currentStdout = null;
  }
}

// Serialize changes to worker globals. RPC replies use their own ports.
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
    // executeJs never throws — errors come back as { success: false }.
    const result = await executeJs(request, port, signalStarted);
    try {
      port.postMessage({ type: "result", result } satisfies ExecuteReply);
    } catch (error) {
      // A non-cloneable result must not break the chain — report the failure on
      // the same port instead.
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
